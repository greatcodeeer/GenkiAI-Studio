/**
 * 2026-11-04 自节点 · **自动更新**（Ethan 拍板方案 B：由 Studio 自己推进，不让 watchtower 轮询）。
 *
 * 为什么不用 watchtower `--interval`：它会在任意时刻换掉 studio 容器 —— 正在跑的对话轮 / Auto-Run 被砍掉、队列项回滚成 pending；
 * 它绕过 Studio 这边的 `pre-update` 备份门；镜像私有期间 updater 容器没有仓库凭据，它自己也拉不到。
 *
 * 做法：开关在 kv `node:auto-update`，**缺省开着**（2026-11-30 Ethan：「auto-update 默认开启」）：没写过 ⇒ 开，只有 owner 在管理页关掉（`POST /api/node/auto-update`，
 * kv = "0"）才关。开着时每 `tickMs`（缺省 10 min）一拍：
 *  1. 没配更新器（`cfg.updater`）⇒ 跳过；没有备份层（`hasBackup`）⇒ 跳过（no-backup）：无人值守的换容器必须先有一份 `pre-update` 快照，
 *     没有备份层的节点只能由 owner 按 Update 键手动更新；
 *  2. 问版本块（admin-api `releaseNow`：镜像仓库里 `STUDIO_IMAGE_REF` 那一 tag 的构建 sha，30 min 缓存；私有包 / 没标签 ⇒ unknown ⇒ 跳过）；
 *  3. 与本进程 sha 相同 ⇒ 跳过；同一个 sha 刚试过（`retryMs`，缺省 6 h）⇒ 跳过（backoff）；
 *  4. **空闲判据 = Space 自更新那一条再加会议**（T157 `hub.hostBusy()` + `MeetBotManager.activeCount()` + `MeetingPipeline.processingCount()`，
 *     studio.ts 接线）：有活跃 Auto-Run、席位在途轮（对话 / 引擎 / cron / Staff）、还没走完的 Teams 参会或正在转写 / 归纳的会议 ⇒ 这一拍不动，下一拍再看；
 *  5. 空闲 ⇒ **同一同步段里关准入闸**（直改㉞ 的 `HostDrainGate`，与 Space 自更新同一把：判空闲与关闸之间插不进新轮，四席 + Auto-Run 的准入点都看它），
 *     再给 owner 推一条「正在更新到 <sha>」（换容器时本进程会被停，之后发不出回执），再走与管理页 Update 键完全相同的路
 *     （admin-api `autoNodeUpdate`：`pre-update` 备份 → 失败就不更、成功才打更新器）。备份 / 更新器期间闸一直关着；没起成 ⇒ 开闸放行持有的轮、
 *     记下这个 sha，`retryMs` 之后才再试，失败只推一次。起成 ⇒ 闸留着等换容器；本进程过了 `reopenAfterMs`（缺省 10 min）还活着（拉镜像失败、
 *     同一 sha 没换成）⇒ 开闸、WARN 一行，backoff 挡住立刻重试。慢链路上拉镜像超过这个时长时，开闸后放行的轮会被随后的换容器砍掉：
 *     watchtower 不回完成信号，按设计接受（闸一直关着的话，更新真失败时 cron 一直被跳过、对话一直被持有）。版本查询回来后再核一次开关：查询在途时被关掉 ⇒ 不动。
 * 一拍在跑时到点不叠；`view()` 给管理页读数。只在自节点形态构造（studio.ts：`cfg.node`）。守卫 `smoke:node-admin` D12–D26。
 */
import type { StudioDb } from "./db.js";
import { createLogger } from "./log.js";

const log = createLogger("node-auto-update");

export const NODE_AUTO_UPDATE_KV = "node:auto-update";
export const AUTO_UPDATE_TICK_MS = 10 * 60_000;
export const AUTO_UPDATE_BOOT_DELAY_MS = 5 * 60_000;
export const AUTO_UPDATE_RETRY_MS = 6 * 60 * 60_000;
/** 更新器说已开始之后，本进程还活着多久就把准入闸重新打开（换容器正常几十秒；拉不到镜像时 watchtower 不换、进程一直在） */
export const AUTO_UPDATE_REOPEN_MS = 10 * 60_000;

/** 两个 sha 按较短的那个比（version.json 是 12 位，镜像标签也是 12 位；至少 7 位才算）。admin-api 的版本块也用它。 */
export const sameSha = (a: string, b: string): boolean => {
  const n = Math.min(a.length, b.length, 12);
  return n >= 7 && a.slice(0, n).toLowerCase() === b.slice(0, n).toLowerCase();
};
const shortSha = (sha: string): string => sha.slice(0, 12);

export type AutoUpdateOutcome = "off" | "stopped" | "no-updater" | "no-backup" | "unknown" | "up-to-date" | "backoff" | "busy" | "running" | "started" | "failed";
export interface AutoUpdateAttempt {
  at: number;
  sha: string;
  result: "started" | "backup_failed" | "updater_failed";
  detail: string | null;
}
export interface NodeAutoUpdateView {
  enabled: boolean;
  tickMs: number;
  lastTickAt: number | null;
  lastOutcome: AutoUpdateOutcome | null;
  /** 最近一拍看到的忙碌计数（busy 时页面说得出在等什么） */
  busy: { autoRuns: number; chats: number } | null;
  lastAttempt: AutoUpdateAttempt | null;
  /** 准入闸此刻由自动更新关着（备份 / 更新器在跑，或已开始、等换容器） */
  draining: boolean;
}

export interface NodeAutoUpdateDeps {
  db: Pick<StudioDb, "kvGet" | "kvSet">;
  hasUpdater: () => boolean;
  /** 有没有备份层（`BackupService.enabled()`）：没有 ⇒ 不自动更新（换容器前拿不到 `pre-update` 快照） */
  hasBackup: () => boolean;
  /** 别的更新相关的活在跑：一班备份（cron、立即备份、排着的 pre-update），或 Update 键那一次更新在途 / 刚起成（admin-api `nodeUpdateBusy`）
   *  ⇒ 这一拍按忙算：不和它挤在一起、不借它的快照、不叠第二发。不给 = 不看。 */
  updateWorkRunning?: () => boolean;
  /** 版本块的**现值**（等在途的那次查询回来）：latestSha / available（null = 查不到） */
  release: () => Promise<{ latestSha: string | null; available: boolean | null; error: string | null }>;
  /** 忙碌计数：chats = 席位在途轮 + 还没走完的参会 + 正在处理的会议记录 */
  busy: () => { autoRuns: number; chats: number };
  /** 与管理页 Update 键同一条路（admin-api `autoNodeUpdate`）：备份 → 更新器 */
  update: () => Promise<{ ok: boolean; code?: string; detail: string | null }>;
  notify: (body: string) => void;
  /** 直改㉞ 的切换期准入闸（studio.ts 的 `hostDrain`，与 Space 自更新同一把）。缺席（冒烟旧局）= 无闸。 */
  drain?: { close(reason: string): void; open(): void };
  tickMs?: number;
  bootDelayMs?: number;
  retryMs?: number;
  reopenAfterMs?: number;
  now?: () => number;
}

export class NodeAutoUpdater {
  private timer: NodeJS.Timeout | null = null;
  private boot: NodeJS.Timeout | null = null;
  private running = false;
  private lastTickAt: number | null = null;
  private lastOutcome: AutoUpdateOutcome | null = null;
  private lastBusy: { autoRuns: number; chats: number } | null = null;
  private lastAttempt: AutoUpdateAttempt | null = null;
  /** 没起成只推一次：记下推过失败通知的那个 sha */
  private failNotifiedSha: string | null = null;
  /** 准入闸此刻是否由本机关着（`stop()` 不开 —— 关停中的进程本就不该再收轮） */
  private gateClosed = false;
  private reopenTimer: NodeJS.Timeout | null = null;
  /** review#3 · `stop()` 之后在途的那一拍作废：版本查询回来也不再备份、不再打更新器（关停中的进程不该起更新） */
  private stopped = false;

  constructor(private readonly deps: NodeAutoUpdateDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  enabled(): boolean {
    return this.deps.db.kvGet(NODE_AUTO_UPDATE_KV) !== "0";
  }

  setEnabled(on: boolean, actor: string): void {
    this.deps.db.kvSet(NODE_AUTO_UPDATE_KV, on ? "1" : "0");
    log.info(on ? "node auto-update enabled" : "node auto-update disabled", { actor });
  }

  view(): NodeAutoUpdateView {
    return {
      enabled: this.enabled(),
      tickMs: this.deps.tickMs ?? AUTO_UPDATE_TICK_MS,
      lastTickAt: this.lastTickAt,
      lastOutcome: this.lastOutcome,
      busy: this.lastBusy,
      lastAttempt: this.lastAttempt,
      draining: this.gateClosed,
    };
  }

  start(): void {
    if (this.timer || this.boot) return;
    const interval = this.deps.tickMs ?? AUTO_UPDATE_TICK_MS;
    const delay = this.deps.bootDelayMs ?? AUTO_UPDATE_BOOT_DELAY_MS;
    this.boot = setTimeout(() => {
      this.boot = null;
      void this.tick();
      this.timer = setInterval(() => void this.tick(), interval);
      this.timer.unref();
    }, delay);
    this.boot.unref();
    log.info("node auto-update armed", { intervalMs: interval, firstInMs: delay, enabled: this.enabled() });
  }

  stop(): void {
    this.stopped = true;
    if (this.boot) clearTimeout(this.boot);
    if (this.timer) clearInterval(this.timer);
    if (this.reopenTimer) clearTimeout(this.reopenTimer);
    this.boot = null;
    this.timer = null;
    this.reopenTimer = null;
  }

  private closeGate(reason: string): void {
    if (this.gateClosed) return;
    this.gateClosed = true;
    this.deps.drain?.close(reason);
  }

  private openGate(): void {
    if (!this.gateClosed) return;
    this.gateClosed = false;
    if (this.reopenTimer) clearTimeout(this.reopenTimer);
    this.reopenTimer = null;
    this.deps.drain?.open();
  }

  /** 更新器说已开始 ⇒ 闸留着等换容器；过了 `reopenAfterMs` 本进程还活着 ⇒ 开闸放行持有的轮（backoff 挡住立刻重试）。 */
  private armReopen(sha: string): void {
    if (this.reopenTimer) clearTimeout(this.reopenTimer);
    const afterMs = this.deps.reopenAfterMs ?? AUTO_UPDATE_REOPEN_MS;
    this.reopenTimer = setTimeout(() => {
      this.reopenTimer = null;
      if (!this.gateClosed) return;
      log.warn("node auto-update: still running after the updater accepted the request; reopening seat admission", { sha: shortSha(sha), afterMs });
      this.openGate();
    }, afterMs);
    this.reopenTimer.unref();
  }

  /** 一拍：在跑就跳过（不叠）。返回这一拍的结局（冒烟 / 管理页读数）。永不抛：出错记 WARN、下一拍再来。 */
  async tick(): Promise<AutoUpdateOutcome> {
    if (this.stopped) return "stopped";
    if (this.running) return "running";
    this.running = true;
    const now = this.now();
    this.lastTickAt = now;
    try {
      const outcome = await this.evaluate(now);
      this.lastOutcome = outcome;
      return outcome;
    } catch (err) {
      log.warn("node auto-update tick failed", { err: err instanceof Error ? err.message : String(err) });
      this.openGate();
      this.lastOutcome = "failed";
      return "failed";
    } finally {
      this.running = false;
    }
  }

  private async evaluate(now: number): Promise<AutoUpdateOutcome> {
    if (!this.enabled()) return "off";
    if (!this.deps.hasUpdater()) return "no-updater";
    if (!this.deps.hasBackup()) return "no-backup";
    const rel = await this.deps.release();
    // review#3 · 查询在途时 stop() 了（进程在关停）⇒ 不动；review#1 · 查询在途时开关被关掉 ⇒ 不动
    if (this.stopped) return "stopped";
    if (!this.enabled()) return "off";
    if (!rel.latestSha || rel.available === null) return "unknown";
    if (!rel.available) return "up-to-date";
    const sha = rel.latestSha;
    const retryMs = this.deps.retryMs ?? AUTO_UPDATE_RETRY_MS;
    if (this.lastAttempt && sameSha(this.lastAttempt.sha, sha) && now - this.lastAttempt.at < retryMs) return "backoff";
    const busy = this.deps.busy();
    this.lastBusy = busy;
    if (busy.autoRuns > 0 || busy.chats > 0) {
      log.debug("node auto-update waits: node busy", { sha: shortSha(sha), ...busy });
      return "busy";
    }
    if (this.deps.updateWorkRunning?.()) {
      log.debug("node auto-update waits: a backup or another update is running", { sha: shortSha(sha) });
      return "busy";
    }
    // 直改㉞ 同款：判空闲与关闸在同一同步段（上面的 busy() 到这里没有 await），之后到换容器为止席位不再收新轮
    this.closeGate(`node auto-update: ${shortSha(sha)}`);
    log.info("node auto-update starting", { sha: shortSha(sha) });
    this.deps.notify(`Auto-update: this node is updating to ${shortSha(sha)}. It is back in a minute or two.`);
    const r = await this.deps.update();
    this.lastAttempt = { at: now, sha, result: r.ok ? "started" : r.code === "backup_failed" || r.code === "no_backup" ? "backup_failed" : "updater_failed", detail: r.detail };
    if (r.ok) {
      this.armReopen(sha);
      return "started";
    }
    this.openGate();
    log.warn("node auto-update did not start", { sha: shortSha(sha), code: r.code ?? null, detail: r.detail });
    if (this.failNotifiedSha === null || !sameSha(this.failNotifiedSha, sha)) {
      this.failNotifiedSha = sha;
      const hours = Math.max(1, Math.round(retryMs / 3_600_000));
      this.deps.notify(`Auto-update to ${shortSha(sha)} did not start: ${r.detail ?? r.code ?? "unknown error"}. Studio tries again in ${hours} h; the Update button on the admin page works now.`);
    }
    return "failed";
  }
}
