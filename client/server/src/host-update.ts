/**
 * T157 · 租户机自更新状态机。
 *
 *   idle → checking → building → (waiting ⇄ 每次检测再评估)* → snapshotting → switching → restarting
 *                                         └─ 任一步失败 → update_failed（下一次检测重试）
 *
 * 事实源：S3 `target.json`（publish-tenant-source.mjs 写的目标版本标记，含 force）；relay 的
 * `update.check` 帧只是「现在就检测一次」的推动，不带版本。每小时一次定时检测是兜底。
 *
 * 纪律（item (4)）：
 * - build 在 `releases/<version>.building` 里做，失败现网零改动、上报 update_failed；
 *   build 完（或已有 release 跳过 build）先过 `verifyRelease`（必需件核验），不过 ⇒ update_failed、不切；
 * - 非强制时 busy（活跃 auto-run / 对话 · 引擎 · cron 席 CLI 轮在途）⇒ waiting，**无限等**，每次检测再评估；
 *   强制（target.force 或推动帧 force）⇒ 跳过 busy；
 * - waiting 期间盯着 busy（2026-09-12 直改㉝，`WAITING_IDLE_POLL_MS`）：席位一空就当场再评估（reason `idle`），
 *   不必等下一个整点 —— pioneer 曾在 build 完 4 分钟后空下来、白等 36 分钟。边沿语义：一次空闲只触发一次；
 *   空闲时那次评估若因 target 读失败仍停在 waiting，要再见到一次 busy 才会再触发（防 S3 故障时 15s 一轮刷 WARN），
 *   整点检测照旧兜底；
 * - **切换期准入闸**（2026-09-13 直改㉞，`host-drain.ts`）：进 snapshotting / switching / restarting（`HOST_DRAIN_STATES`，
 *   与客户端 Updating 遮罩同表）即关闸，四席拒新轮（对话 / 引擎 / Assistant 持有、cron 跳过、Auto-Run 拒）；
 *   任何退回非切换态（update_failed / idle …）即开闸并放持有的轮。关闸与 busy 判定同一同步段，判空闲后插不进新轮 ——
 *   从前快照 / apply（最坏约 19 分钟）期间进来的新轮会被重启砍掉（AUDIT 054c9747 [0]）；
 * - 切换前**必定**先调备份层的一次性快照当回退点，快照不 ok 就不切；
 * - 切换 = `current` 软链指向新 release + root 助手装 cron/幂等迁移，然后走既有 MainProjectRestarter
 *   （release 形态：不 build、只重启自己，pm2 拉起的就是新软链指向的 dist）。
 * 所有外部动作都是注入的依赖 —— 冒烟按**事件顺序**断言，不靠真 S3/真 build。
 *
 * 4-4 · 这台状态机只属于**同机形态**的租户机（开不开的判据：host-update-wiring.ts `selfUpdateDecision`）。拆分形态的控制机上一份发布目录、
 * 逐槽位滚动重启由 `client/scripts/host/control/release-switch.sh` 做（会话归接入端，不必等空闲、不必快照），工作机的接入端包由 Studio 经链路
 * 推（agent-update.ts）；槽位自己不拉产物、不构建、不切软链。
 */
import { existsSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { resolve } from "node:path";
import type { HostUpdateInfo, HostUpdateState } from "@genkiai-studio/shared/types";
import { isInsideRoot } from "./fs-contain.js";
import { HOST_DRAIN_STATES } from "./host-drain.js";
import { createLogger } from "./log.js";

const log = createLogger("host-update");

export const UPDATE_CHECK_INTERVAL_MS = 60 * 60_000;
/** waiting 期间看 busy 的节奏：席位空下来最多 15s 内开始切换（busy() 是进程内计数，零 I/O） */
export const WAITING_IDLE_POLL_MS = 15_000;
/** 启动后多久做第一次检测（让 relay 先拨通、别和开机负载撞车） */
export const UPDATE_FIRST_CHECK_DELAY_MS = 90_000;
/** 留几个已 build 的 release（含 current）；更老的在切换前清掉 */
export const KEEP_RELEASES = 3;

export interface TargetMarker {
  version: string;
  sha: string;
  publishedAt: string;
  force: boolean;
  reason?: string;
  /** bucket 内的对象键（prefix/genkiai-<version>.tar.gz —— 带完整版本，每次发布是不可变对象） */
  artifact: string;
}

export interface HostUpdateDeps {
  localVersion: string;
  releasesDir: string;
  currentDir: string;
  fetchTarget(): Promise<TargetMarker | null>;
  fetchArtifact(target: TargetMarker, destTgz: string): Promise<void>;
  build(srcTgz: string, releaseDir: string): Promise<{ ok: boolean; tail: string }>;
  /**
   * 2026-09-29 pluto01 · 切换前核验 release 是否带齐运行必需件（wiring：server / agent dist + unit-helper）。
   * 构建完问一次；已有 release 跳过构建前也问 —— 核验不过的旧 release 当作没建过、重建（别的配方建出的残缺品不许被切上去）。
   * 缺席（冒烟旧局）= 不核。
   */
  verifyRelease?(releaseDir: string): { ok: boolean; detail: string };
  /** 活跃 auto-run 数 + 席位在途轮数（对话 / 引擎 / cron 席；0/0 = 空闲） */
  busy(): { autoRuns: number; chats: number };
  snapshot(): Promise<{ ok: boolean; detail: string }>;
  /** 软链切换 + root 助手（cron / 幂等迁移）。失败 = 现网未动 */
  applyRelease(releaseDir: string): Promise<{ ok: boolean; tail: string }>;
  /** 走既有 MainProjectRestarter（release 形态）。false = 重启状态机正忙 */
  restart(): Promise<boolean>;
  /** 直改㉞ · 切换期准入闸（`HostDrainGate`）：进 `HOST_DRAIN_STATES` 关、退回非切换态开。缺席（冒烟旧局）= 无闸。 */
  drain?: { close(reason: string): void; open(): void };
  /** 状态变化（广播给客户端 + 经 relay 上报） */
  report(info: HostUpdateInfo): void;
  now?: () => number;
  intervalMs?: number;
  firstDelayMs?: number;
  /** waiting 期间 busy 轮询节奏（冒烟用；缺省 WAITING_IDLE_POLL_MS） */
  idlePollMs?: number;
}

export class HostUpdater {
  private info: HostUpdateInfo;
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  private stopped = false;
  /** waiting 态的 busy 看守（只在 waiting 时在场；`edgeReady` = 下一次 0/0 就触发） */
  private idleWatch: { timer: NodeJS.Timeout; edgeReady: boolean } | null = null;
  /** 直改㉞ · 准入闸此刻是否由本状态机关着（= 状态 ∈ HOST_DRAIN_STATES；stop() 不开——关停中的进程本就不该再收轮） */
  private gateClosed = false;
  /** AUDIT 3de86202 #2 · 重启已受理（`restart()` 返回 true，SIGINT 750ms 后到）⇒ 状态机终态：之后任何 check() 都不再评估。
   *  从前「restarting 之后若进程还在允许重新评估」的口子会在 SIGINT 前那 750ms 里把状态改回 checking ⇒ 开闸 ⇒ 持有的轮被放出来起跑、随即被砍，
   *  还会再跑一遍快照 + apply。重启状态机拒绝（返回 false）那一枝照旧 update_failed 开闸、下次检测重试。 */
  private restartScheduled = false;

  constructor(private deps: HostUpdateDeps) {
    this.info = { state: "idle", version: deps.localVersion, targetVersion: null, updatedAt: this.now() };
  }

  current(): HostUpdateInfo {
    return this.info;
  }

  start(): void {
    this.stopped = false;
    const first = setTimeout(() => void this.check({ reason: "startup" }), this.deps.firstDelayMs ?? UPDATE_FIRST_CHECK_DELAY_MS);
    first.unref();
    this.timer = setInterval(() => void this.check({ reason: "interval" }), this.deps.intervalMs ?? UPDATE_CHECK_INTERVAL_MS);
    this.timer.unref();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.disarmIdleWatch();
  }

  /** 冒烟 / 面板：waiting 态的 busy 看守是否在场 */
  idleWatching(): boolean {
    return this.idleWatch !== null;
  }

  /** 冒烟 / 面板：切换期准入闸此刻是否关着（状态 ∈ HOST_DRAIN_STATES）。 */
  draining(): boolean {
    return this.gateClosed;
  }

  /** 冒烟 / 面板：重启是否已受理（终态；之后的 check() 一律忽略）。 */
  restartPending(): boolean {
    return this.restartScheduled;
  }

  /**
   * waiting 期间每 idlePollMs 看一次 busy；见到 0/0 且 `edgeReady` ⇒ 触发一次 `check({ reason: "idle" })`。
   * `edgeReady=false` 起步的看守要先见到一次 busy 才会触发（空闲时评估失败仍留在 waiting 的那一枝）。
   * 任何离开 waiting 的 set() 都会撤掉看守；再次进入 waiting 的两个分支各自重新布。
   */
  private armIdleWatch(edgeReady: boolean): void {
    if (this.stopped) return;
    if (this.idleWatch) {
      this.idleWatch.edgeReady = edgeReady;
      return;
    }
    const timer = setInterval(() => {
      const w = this.idleWatch;
      if (!w || this.stopped) return;
      if (this.running) return; // 整点 / 推动帧的评估正在跑：它自己会看 busy
      const b = this.deps.busy();
      if (b.autoRuns > 0 || b.chats > 0) {
        w.edgeReady = true;
        return;
      }
      if (!w.edgeReady) return;
      w.edgeReady = false;
      log.info("seats idle while waiting — re-evaluating now", { target: this.info.targetVersion });
      void this.check({ reason: "idle" });
    }, this.deps.idlePollMs ?? WAITING_IDLE_POLL_MS);
    timer.unref();
    this.idleWatch = { timer, edgeReady };
  }

  private disarmIdleWatch(): void {
    if (!this.idleWatch) return;
    clearInterval(this.idleWatch.timer);
    this.idleWatch = null;
  }

  /** 一次完整评估（串行：在跑就共享同一个 promise）。`force` 来自 relay 推动帧；target.json 的 force 同样算。 */
  check(opts: { force?: boolean; reason?: string } = {}): Promise<void> {
    if (this.restartScheduled) {
      // AUDIT 3de86202 #2 · 重启已受理：SIGINT 在路上，闸保持关、状态保持 restarting，不再评估
      log.info("update check ignored — restart already scheduled", { reason: opts.reason ?? "check", target: this.info.targetVersion });
      return Promise.resolve();
    }
    if (this.running) return this.running;
    const p = this.evaluate(opts).finally(() => {
      this.running = null;
    });
    this.running = p;
    return p;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private set(state: HostUpdateState, patch: Partial<HostUpdateInfo> = {}): void {
    this.info = { ...this.info, ...patch, state, updatedAt: this.now() };
    if (!("detail" in patch)) delete this.info.detail;
    if (state !== "waiting") this.disarmIdleWatch();
    // 直改㉞ · 准入闸随状态走：进切换态关、退回非切换态开。与 busy 判定同一同步段（evaluate 里
    // busy() → set("snapshotting") 之间无 await），所以「判空闲」与「关闸」之间插不进任何新轮。
    const closing = HOST_DRAIN_STATES.has(state);
    if (closing && !this.gateClosed) {
      this.gateClosed = true;
      this.deps.drain?.close(`${state}${this.info.detail ? `: ${this.info.detail}` : ""}`);
    } else if (!closing && this.gateClosed) {
      this.gateClosed = false;
      this.deps.drain?.open();
    }
    log.info("state", { state, target: this.info.targetVersion, detail: this.info.detail });
    this.deps.report(this.info);
  }

  private async evaluate(opts: { force?: boolean; reason?: string }): Promise<void> {
    if (this.stopped) return;
    const previous = this.info.state;
    // 走到这里 restarting 只可能是「重启状态机拒绝」那一枝（已置 update_failed）；重启受理成功的进程在 check() 入口就被挡住了
    this.set("checking", { detail: opts.reason ?? "check" });
    let target: TargetMarker | null;
    try {
      target = await this.deps.fetchTarget();
    } catch (err) {
      const detail = `target fetch failed: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300);
      log.warn("check failed", { detail });
      this.set(previous === "update_failed" || previous === "waiting" ? previous : "idle", { detail });
      // 仍在 waiting：看守重新布上，但要先再见到一次 busy 才触发（否则 S3 故障 + 空闲 = 每 15s 一次失败评估）
      if (previous === "waiting") this.armIdleWatch(false);
      return;
    }
    if (!target || target.version === this.deps.localVersion) {
      this.set("idle", { targetVersion: null, force: false });
      return;
    }
    const force = !!opts.force || target.force;
    // review#1 F2 · 第二道（与解析那道独立）：拼出来的目录必须真落在 releasesDir **之内**。
    // 状态机不该假设上游解析永远收口 —— 下游那一步是 `rm -rf`，代价不对称。
    const releaseDir = resolve(this.deps.releasesDir, target.version);
    if (!isInsideRoot(this.deps.releasesDir, releaseDir)) {
      this.set("update_failed", { detail: `target version escapes releases dir: ${target.version.slice(0, 80)}` });
      return;
    }
    this.info = { ...this.info, targetVersion: target.version, force };

    // ① build（只在还没有这个 release、或已有的那份核验不过时）
    const built0 = existsSync(resolve(releaseDir, "client/server/dist/main.js"));
    const stale = built0 ? this.deps.verifyRelease?.(releaseDir) : undefined;
    if (stale && !stale.ok) log.warn("existing release fails verification — rebuilding", { release: target.version, detail: stale.detail });
    if (!built0 || (stale && !stale.ok)) {
      this.set("building", { detail: `${target.version} (${target.reason ?? "no reason"})` });
      const tgz = resolve(this.deps.releasesDir, `.download-${target.version}.tar.gz`);
      try {
        await this.deps.fetchArtifact(target, tgz);
      } catch (err) {
        this.set("update_failed", { detail: `artifact fetch failed: ${err instanceof Error ? err.message : String(err)}`.slice(0, 400) });
        return;
      }
      const built = await this.deps.build(tgz, releaseDir);
      await rm(tgz, { force: true }).catch(() => undefined);
      if (!built.ok) {
        this.set("update_failed", { detail: `build failed: ${built.tail}`.slice(0, 1200) });
        return;
      }
    }

    // ①b 切换前核验（2026-09-29 pluto01：旧配方建出的 release 没有 client/agent/dist，切上去接入端就起不来）
    const verified = this.deps.verifyRelease?.(releaseDir);
    if (verified && !verified.ok) {
      this.set("update_failed", { detail: `release ${target.version} is incomplete (${verified.detail}); not switching`.slice(0, 800) });
      return;
    }

    // ② busy 闸（非强制）：无限等，每次检测再评估
    const busy = this.deps.busy();
    if (!force && (busy.autoRuns > 0 || busy.chats > 0)) {
      this.set("waiting", { detail: `busy: ${busy.autoRuns} auto-run(s), ${busy.chats} seat turn(s)` });
      this.armIdleWatch(true); // 刚见过 busy：下一次 0/0 就切
      return;
    }

    // ③ 回退快照（备份 item 的一次性入口）
    this.set("snapshotting", { detail: "pre-update snapshot" });
    const snap = await this.deps.snapshot();
    if (!snap.ok) {
      this.set("update_failed", { detail: `pre-update snapshot failed: ${snap.detail}`.slice(0, 400) });
      return;
    }

    // ④ 切换：清旧 release → 软链 + root 助手（cron / 迁移）
    this.set("switching", { detail: `${this.deps.localVersion} → ${target.version}` });
    await this.pruneReleases(target.version).catch((err) => log.warn("prune releases failed", { err: err instanceof Error ? err.message : String(err) }));
    const applied = await this.deps.applyRelease(releaseDir);
    if (!applied.ok) {
      this.set("update_failed", { detail: `switch failed: ${applied.tail}`.slice(0, 800) });
      return;
    }

    // ⑤ 重启（既有 MainProjectRestarter，release 形态）
    this.set("restarting", { detail: `restarting into ${target.version}` });
    const started = await this.deps.restart();
    if (!started) this.set("update_failed", { detail: "restart state machine busy; will retry next check" });
    else this.restartScheduled = true; // AUDIT 3de86202 #2 · 终态：闸保持关，之后的 check() 不再评估（进程即将被 SIGINT）
  }

  /** 留 KEEP_RELEASES 个：current 指向的 + 目标 + 最近的；其余删掉（目录名 = 版本，含时间戳可排序）。 */
  private async pruneReleases(target: string): Promise<void> {
    let entries: string[];
    try {
      entries = (await readdir(this.deps.releasesDir)).filter((n) => !n.startsWith("."));
    } catch {
      return;
    }
    const keep = new Set<string>([target, this.deps.localVersion]);
    const rest = entries.filter((n) => !keep.has(n) && !n.endsWith(".building")).sort().reverse();
    const extra = rest.slice(Math.max(0, KEEP_RELEASES - keep.size));
    for (const name of extra) await rm(resolve(this.deps.releasesDir, name), { recursive: true, force: true });
    if (extra.length) log.info("pruned releases", { removed: extra });
  }
}
