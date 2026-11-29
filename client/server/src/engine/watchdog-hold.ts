/**
 * T267 · 看门狗到点的**裁决口**（2026-09-28，Ethan 拍板：仅对话席；卡片没人点就一直等）。
 *
 * 从前三根宿主看门狗（cli-session 的静默 / 停滞、codex-session 的 idle_timeout）把「预算到点」直接当成
 * 「判死」：出口只有 SIGKILL 加一条罐头通告。预算是静态估计，真在干活的长任务超过它就被误杀，而宿主自己
 * 分不清「挂死」和「慢但还活着」。这里在到点与判死之间插一个席位回调：
 *
 * - 席位**没给**裁决口（引擎 / staff / 定时任务席）⇒ 会话根本不建这个对象，到点照旧当场判死，一个字节都不变。
 * - 席位给了 ⇒ 到点先 `raise`：两根计时器停摆（由会话负责，和人等窗口同一个做法），调用裁决口。
 *   - `extend`：再等一个延时窗口（缺省 10 分钟，**不是**整份预算）；窗口到点还没恢复就再问一次。
 *   - `abort`：走该看门狗原有的判死路径。
 *   - 裁决口一直不返回（卡片没人点）⇒ 一直等，进程保留。
 *   - 裁决口抛错 ⇒ 按 `abort`（问不出去就回到从前的行为，不能因此让一条真挂死的流永远占着）。
 * - 等裁决 / 延时期间 CLI 自己恢复、轮结束、会话被取消或关闭 ⇒ 会话调 `release`：`signal` abort（席位据此撤卡），
 *   此后迟到的裁决一律作废。
 * - 同一段卡住里**只有一张卡**：已经在 hold 里时再 `raise` 是空操作。
 * - 现场（T329，2026-10-26 巡检：到点 / 恢复两行只有身份，卡在哪条工具 / 子进程读不出）：会话给了 `scene` 口 ⇒ 每次到点先读一次现场
 *   （与判死路径 `turn stalled` 同源：最后工具 / 进程树最深一条 / 上次实质进展多久前 / 后台任务，最多等 {@link WATCHDOG_SCENE_TIMEOUT_MS}），
 *   带着它打 WARN 再问；released 行带**最后一次到点时定格**的那份现场与裁决汇总 `verdicts`。读现场期间恢复 ⇒ 不问。没给 `scene` 口 ⇒ 当场问（同步，与从前一样）。
 * - 链路断着（3-6 review）：延时窗口与四根看门狗一样停表（会话的 `onTransportDown` / `onTransportUp` 调 `transportDown` / `transportUp`，
 *   剩余记在会话那只 `PausedBudgets` 里 —— 没有第二个钟）；接回后按剩余续上，断线那段不算延时窗口的时间，也不会在断着时再问一张卡。
 */
import { createLogger } from "../log.js";
import type { PausedBudgets } from "./attached-seat.js";

const log = createLogger("watchdog-hold");

/** 到点的是哪一根：`idle` = 静默（raw 输出字节），`stall` = 停滞（实质进展）。 */
export type WatchdogKind = "idle" | "stall";
export type WatchdogVerdict = "extend" | "abort";
export type WatchdogReleaseReason = "recovered" | "turn_end" | "cancel" | "closed";

export interface WatchdogExpiry {
  kind: WatchdogKind;
  /** 刚到点的那份预算：第一次是席位预算，续等之后是延时窗口。 */
  budgetMs: number;
  /** 同一段卡住里第几次问（1 起）。 */
  round: number;
  /** 宿主撤回信号：CLI 恢复 / 轮结束 / 取消 / 关闭时 abort，`reason` 是 {@link WatchdogReleaseReason}。 */
  signal: AbortSignal;
}

export type WatchdogArbiter = (expiry: WatchdogExpiry) => Promise<WatchdogVerdict>;

export const DEFAULT_WATCHDOG_EXTEND_MS = 10 * 60 * 1000;

/** T329 · 到点读现场最多等多久（进程树要经接入端一次往返）：到点照问，现场记 `sceneTimedOut`。 */
export const WATCHDOG_SCENE_TIMEOUT_MS = 5_000;

/** `STUDIO_WATCHDOG_EXTEND_MS` 只给冒烟缩秒（与 STUDIO_STALL_MS 同一口径）：无效 / 未设 ⇒ 10 分钟。 */
export function watchdogExtendMs(env: NodeJS.ProcessEnv = process.env): number {
  const v = Number(env["STUDIO_WATCHDOG_EXTEND_MS"]);
  return Number.isFinite(v) && v > 0 ? v : DEFAULT_WATCHDOG_EXTEND_MS;
}

interface HoldState {
  kind: WatchdogKind;
  /** 最初到点的那份席位预算（判死路径的日志 / 错误文案报它，不报延时窗口）。 */
  seatBudgetMs: number;
  budgetMs: number;
  round: number;
  since: number;
  /** 正在问：这一问的撤回口；延时窗口里为 null。 */
  asking: AbortController | null;
  /** 延时窗口的计时器；正在问时、或链路断着停表时为 null。 */
  timer: NodeJS.Timeout | null;
  /** 延时窗口因链路断开停在半路（接回时按 `budgets.resume("extend")` 续上）。 */
  paused: boolean;
  /** T329 · 这一段卡住里每次裁决（released 行的 `verdicts`）。 */
  verdicts: WatchdogVerdict[];
  /** T329 · 最后一次到点时读到的现场（released 行原样带它）；没给 `scene` 口 / 还没读回 ⇒ null。 */
  scene: Record<string, unknown> | null;
}

export interface WatchdogHoldDeps {
  arbiter: WatchdogArbiter;
  extendMs: number;
  /** 会话的那只停表账（链路断开时延时窗口的剩余记在这里，键 `extend`）。 */
  budgets: PausedBudgets;
  /** 裁决为中止：走该看门狗原有的判死路径（会话自己的事实与日志都在那里）。`seatBudgetMs` = 最初到点的那份预算。 */
  abort: (kind: WatchdogKind, seatBudgetMs: number) => void;
  /** 轮是否还在途；裁决回来、延时到点时复查，轮没了就什么都不做。 */
  turnLive: () => boolean;
  /** 日志归属字段（projectId / turnId / pid），打日志时现取。 */
  fields: () => Record<string, unknown>;
  /** T329 · 到点那一刻的现场（与 `turn stalled` 同源的那几格 + 席位的后台任务），每次到点读一次。缺席 ⇒ 不带现场、当场问。 */
  scene?: () => Promise<Record<string, unknown>> | Record<string, unknown>;
}

export class WatchdogHold {
  private state: HoldState | null = null;

  constructor(private readonly deps: WatchdogHoldDeps) {}

  get active(): boolean {
    return this.state !== null;
  }

  get kind(): WatchdogKind | null {
    return this.state?.kind ?? null;
  }

  /** 延时窗口在挂着（计时器在跑，或链路断着停在半路）。 */
  get extending(): boolean {
    return this.state !== null && (this.state.timer !== null || this.state.paused);
  }

  /** 看门狗到点。已经在 hold 里 ⇒ 空操作（同一段卡住只问一张卡）。 */
  raise(kind: WatchdogKind, budgetMs: number): void {
    if (this.state) return;
    this.state = { kind, seatBudgetMs: budgetMs, budgetMs, round: 1, since: Date.now(), asking: null, timer: null, paused: false, verdicts: [], scene: null };
    this.ask(this.state);
  }

  /** 链路断了：延时窗口停表（会话先 `budgets.pause({ extend })` 记下剩余）。正在问的那一问不受影响（卡挂在席位上，人照答）。 */
  transportDown(): void {
    const st = this.state;
    if (!st?.timer) return;
    clearTimeout(st.timer);
    st.timer = null;
    st.paused = true;
  }

  /** 接回：延时窗口按剩余续上。 */
  transportUp(): void {
    const st = this.state;
    if (!st?.paused) return;
    st.paused = false;
    this.armExtend(st, this.deps.budgets.resume("extend", this.deps.extendMs) ?? this.deps.extendMs);
  }

  /** CLI 恢复 / 轮结束 / 取消 / 关闭：撤回在问的那一问、清掉延时窗口。返回是否真有 hold 被解除。 */
  release(reason: WatchdogReleaseReason): boolean {
    const st = this.state;
    if (!st) return false;
    this.state = null;
    if (st.timer) clearTimeout(st.timer);
    st.timer = null;
    const asking = st.asking;
    st.asking = null;
    // T329 · 恢复行答得出卡在哪（最后一次到点时定格的现场）与人怎么裁的（verdicts）
    log.info("watchdog hold released", {
      ...this.deps.fields(),
      watchdog: st.kind,
      reason,
      round: st.round,
      heldMs: Date.now() - st.since,
      asking: asking !== null,
      verdicts: [...st.verdicts],
      ...(st.scene ?? {}),
    });
    asking?.abort(reason);
    return true;
  }

  private ask(st: HoldState): void {
    const asking = new AbortController();
    st.asking = asking;
    if (!this.deps.scene) {
      this.askNow(st, asking, null);
      return;
    }
    void this.readScene().then((scene) => {
      // 读现场期间恢复 / 轮结束 / 取消（release 已清掉这一问）⇒ 不问了
      if (this.state !== st || st.asking !== asking) return;
      this.askNow(st, asking, scene);
    });
  }

  /** T329 · 读一次现场：抛错 / 超时都照问，现场里记一格说明。 */
  private async readScene(): Promise<Record<string, unknown>> {
    let timer: NodeJS.Timeout | undefined;
    try {
      const timeout = new Promise<Record<string, unknown>>((resolve) => {
        timer = setTimeout(() => resolve({ sceneTimedOut: true }), WATCHDOG_SCENE_TIMEOUT_MS);
        timer.unref?.();
      });
      return await Promise.race([Promise.resolve().then(() => this.deps.scene!()), timeout]);
    } catch (err) {
      return { sceneError: String(err).slice(0, 160) };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private askNow(st: HoldState, asking: AbortController, scene: Record<string, unknown> | null): void {
    if (scene) st.scene = scene;
    log.warn("watchdog budget expired — asking the seat instead of killing", { ...this.deps.fields(), watchdog: st.kind, budgetMs: st.budgetMs, round: st.round, ...(scene ?? {}) });
    let verdict: Promise<WatchdogVerdict>;
    try {
      verdict = this.deps.arbiter({ kind: st.kind, budgetMs: st.budgetMs, round: st.round, signal: asking.signal });
    } catch (err) {
      verdict = Promise.reject(err);
    }
    verdict
      .catch((err: unknown): WatchdogVerdict => {
        log.warn("watchdog arbiter failed — falling back to abort", { ...this.deps.fields(), watchdog: st.kind, err: String(err) });
        return "abort";
      })
      .then((v) => this.settle(st, asking, v));
  }

  private settle(st: HoldState, asking: AbortController, verdict: WatchdogVerdict): void {
    // 迟到的裁决：hold 已被解除（恢复 / 轮结束 / 取消），或者这已经不是在问的那一问
    if (this.state !== st || st.asking !== asking) return;
    st.asking = null;
    if (!this.deps.turnLive()) {
      this.state = null;
      return;
    }
    st.verdicts.push(verdict);
    log.info("watchdog verdict", { ...this.deps.fields(), watchdog: st.kind, verdict, round: st.round, heldMs: Date.now() - st.since });
    if (verdict === "abort") {
      this.state = null;
      this.deps.abort(st.kind, st.seatBudgetMs);
      return;
    }
    st.round += 1;
    st.budgetMs = this.deps.extendMs;
    this.armExtend(st, this.deps.budgets.arm("extend", this.deps.extendMs));
  }

  /** 延时窗口：到点再问一次（轮没了就什么都不做）。 */
  private armExtend(st: HoldState, ms: number): void {
    st.timer = setTimeout(() => {
      st.timer = null;
      if (this.state !== st) return;
      if (!this.deps.turnLive()) {
        this.state = null;
        return;
      }
      this.ask(st);
    }, ms);
  }
}
