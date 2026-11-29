/**
 * 设备预览管理器 — 每项目 iOS 模拟器会话的唯一事实源（in-memory，重启后靠
 * ensure 的 --detach 幂等性自然收敛，不落库：端口/PID 重启即失效）。
 *
 * 策略（2026-07-06 拍板）：每项目专属克隆 genkiai-<pid>；并发 booted ≤ 2（LRU 驱逐
 * 无观看者的最久未用会话）；无观看者且 30 分钟未使用自动回收。
 *
 * 人看平面与 AI 平面共用同一会话：proxy（人）与 /internal ensure（AI）都会 touch。
 */
import type { DeviceSessionInfo } from "@genkiai-studio/shared/types";
import type { S2C } from "@genkiai-studio/shared/protocol";
import { platform } from "node:os";
import { createLogger } from "../../log.js";
import { redactForLog } from "@genkiai-studio/shared/redact";
import { DeviceError, stderrTail, toDeviceError } from "./device-errors.js";
import { bootDevice, deleteDevice, ensureProjectDevice, eraseDevice, listDevices, projectDeviceName, shutdownDevice, type SimDevice } from "./sim-devices.js";
import { execServeSim } from "./serve-sim-runner.js";
import { hasIosApp } from "./ios-app-detect.js";
import { killHelpersForDevice } from "./serve-sim-processes.js";
import { startDetachedHelper, waitForStreamReady, type HelperEndpoints } from "./serve-sim-session.js";
import { hideSimulatorApp } from "./simulator-visibility.js";
import { xcodeRemote } from "./xcode-host.js";

/**
 * T90 · 设备会话的**触发方现场**。
 *
 * 病灶：`device session failed to start` 那条 WARN 只有 `{projectId, code, err}` —— 答不出
 * 「是谁在哪个客户端触发的」。同一份日志里 `ws-hub.ts` 的 `DisconnectRecord` 早就做到一格不少，
 * 同仓两套标准。
 *
 * **字段全必填**（不是 `fields: Record<string, unknown>`，也不是可选字段）：漏一格**编译不过**。
 * 松散的 fields 或可选字段会让某一条调用路径静默缺格，而另一条传了 —— 于是"字段名出现在源码里"
 * 的检查照样全绿，日志里那一格却是空的。
 *
 * 内部触发**显式标 `internal`**（Ethan 2026-08-13 拍板）：`user`/`connId` 写 `null` 而不是编一个
 * `"system"` 之类的假身份 —— 把"没人触发"读成"某人触发"，是比缺字段更坏的错。
 *
 * 所以这里是**判别联合**而不是一个四字段的 interface（grade #1 打穿的正是后者）：
 * `{ source: "internal"; user: string | null }` 这种写法允许**将来新增**的内部调用点写
 * `user: "system"`，类型全绿、现有调用点的检查也全绿，而日志从此把"没人触发"记成"某人触发"。
 * 按 `source` 判别之后，`internal` 那一支的 `user`/`connId` **只能是 `null`**，`user` 那一支
 * 则**必须**是真串 —— 两种冒充都成了编译错误，不再依赖任何调用点自觉。
 */
export type DeviceTrigger =
  | {
      /** 宿主内部/CLI 发起 —— 没有人在触发，身份两格**只能**是 null。 */
      source: "internal";
      user: null;
      connId: null;
      /** 具体入口，便于回溯是哪条路（如 `internal:genkiai-sim`）。 */
      via: string;
    }
  | {
      /** 人在客户端上点的 —— 身份两格**必须**给真值，不许 null 兜底。 */
      source: "user";
      user: string;
      connId: string;
      /** 具体入口（如 `http:device-preview/start`）。 */
      via: string;
    };

/**
 * T292 · 会话为什么结束（`device session ended` 的 `reason`）：stop = REST 停；reset = 重置前先停；stream_dead = 复用探测时流已不通
 * （helper 死了 / 机器重启过）；evicted = 满员被 LRU 驱逐；idle = 闲置回收；shutdown = 服务关停；deleted = 项目删除；
 * retry = 上一次启动失败的会话被下一次 ensure 清掉。必填：新加一条结束路径不给原因就编译不过。
 */
export type DeviceEndReason = "stop" | "reset" | "stream_dead" | "evicted" | "idle" | "shutdown" | "deleted" | "retry";

const log = createLogger("device-preview");

/**
 * T270 · exec 失败的定位字段。从前 `device reconcile skipped` 只有 err 原文：远程主机模式下 ssh 带 `-q`，
 * ssh 自己连不上时 stderr 是空的、message 只剩 "Command failed: ssh …"，分不清是 ssh 断了（255）、
 * 远端没有 simctl（72）、还是超时被杀（signal）。退出码 / 信号 / stderr 首行 / 是否 ssh 本身失败各给一格。
 */
function execFailureFields(err: unknown): Record<string, unknown> {
  const e = err as { code?: unknown; signal?: unknown; killed?: unknown; stderr?: unknown } | null;
  const code = typeof e?.code === "number" || typeof e?.code === "string" ? e.code : null;
  const head = typeof e?.stderr === "string" ? e.stderr.split("\n").map((l) => l.trim()).find((l) => l.length > 0) : undefined;
  return {
    err: redactForLog(err instanceof Error ? err.message : String(err), 300),
    code,
    signal: typeof e?.signal === "string" ? e.signal : null,
    ...(e?.killed === true ? { killed: true } : {}),
    stderrHead: head ? redactForLog(head, 200) : null,
    ...(code === 255 && xcodeRemote() ? { sshFailed: true } : {}),
  };
}

const MAX_ACTIVE_SESSIONS = 2;
const IDLE_REAP_MS = 30 * 60_000;
const REAPER_TICK_MS = 60_000;

/** serve-sim 捕获端打出的 wedged boot 签名：Booted 但 framebuffer IO 端口没起来 */
const MISSING_FRAMEBUFFER_RE = /No framebuffer display descriptor found/i;

interface SessionState {
  info: DeviceSessionInfo;
  endpoints: HelperEndpoints | null;
  /** LRU/闲置时钟：proxy 请求、AI ensure、REST start 都会刷新 */
  lastUsedAt: number;
  /** 活跃的代理流数量（stream.mjpeg / ws）；>0 时不参与驱逐与闲置回收 */
  viewers: number;
  /** in-flight ensure 去重（并发 start/ensure 收敛到同一次启动） */
  starting: Promise<DeviceSessionInfo> | null;
}

export interface DevicePreviewDeps {
  serverRoot: string;
  broadcast: (projectId: string, frame: S2C) => void;
  /** 开启门禁：项目必须有 iOS 应用（ios/ 下有 Xcode 工程）才允许 boot */
  getProjectPath: (projectId: string) => string | null;
}

export class DevicePreviewManager {
  private sessions = new Map<string, SessionState>();
  private reaper: NodeJS.Timeout;
  /** T103 · 同项目**连续失败**计数（仅日志归因用的瞬态账，成功 ready 即清零）——
   *  8-14T17:39 那种「两败后自愈」在日志里从此可辨为 attempt=1,2。 */
  private failStreaks = new Map<string, number>();

  constructor(private deps: DevicePreviewDeps) {
    this.reaper = setInterval(() => void this.reapIdle(), REAPER_TICK_MS);
    this.reaper.unref();
  }

  /** 开机对账：上一次进程没走 shutdown（崩溃/SIGKILL）会留下 booted 的 genkiai-* 克隆
   *  和孤儿 helper——内存态已丢，没人会再引用它们，统一杀掉回收 RAM；
   *  客户端/AI 随后 ensure 会重新无头 boot（克隆还在，路径是温启动）。
   *  远程 Xcode 主机模式下无关本机平台（simctl 在远端跑），照常对账。 */
  async reconcileOnBoot(): Promise<void> {
    if (!xcodeRemote() && platform() !== "darwin") return;
    const t0 = Date.now();
    try {
      const stale = (await listDevices()).filter((d) => d.name.startsWith("genkiai-") && d.state === "Booted");
      for (const device of stale) {
        log.info("reconciling stale device session from previous run", { device: device.name });
        await killHelpersForDevice(this.deps.serverRoot, device.udid);
        await shutdownDevice(device.udid).catch(() => {});
      }
    } catch (err) {
      // Xcode 工具链缺失等——不影响服务启动，首次 ensure 时会给出可读错误
      log.warn("device reconcile skipped", { ...execFailureFields(err), ms: Date.now() - t0 });
    }
  }

  // ── 快照 / 广播 ─────────────────────────────────────────────────────────

  sessionInfoOf(projectId: string): DeviceSessionInfo | null {
    return this.sessions.get(projectId)?.info ?? null;
  }

  private broadcastSession(projectId: string): void {
    this.deps.broadcast(projectId, { t: "devicePreview", projectId, session: this.sessionInfoOf(projectId) });
  }

  // ── 会话生命周期 ────────────────────────────────────────────────────────

  /** 找到或启动项目的设备会话（人从 REST、AI 从 /internal 都走这里）。 */
  async ensure(projectId: string, trigger: DeviceTrigger): Promise<DeviceSessionInfo> {
    const existing = this.sessions.get(projectId);
    if (existing) {
      if (existing.starting) return existing.starting;
      if (existing.info.status === "ready") {
        // 复用判定：端点还活着就直接用；死了（helper 被杀/机器重启过）重新启动
        if (existing.endpoints && (await waitForStreamReady(existing.endpoints.streamUrl, 2000))) {
          this.touch(projectId);
          return existing.info;
        }
      }
      // 不复用 = 这个会话到此结束（只出表、不收设备：下面的新启动接着用它）。探测那 2 s 里别的路径已经结束了它 ⇒ 那条路径写过 ended
      if (this.sessions.get(projectId) === existing) this.end(projectId, existing, existing.info.status === "ready" ? "stream_dead" : "retry");
    }

    await this.evictForSlot(projectId);

    const state: SessionState = {
      info: { projectId, status: "starting", udid: "", deviceName: "", runtime: "", startedAt: Date.now() },
      endpoints: null,
      lastUsedAt: Date.now(),
      viewers: 0,
      starting: null,
    };
    this.sessions.set(projectId, state);
    this.broadcastSession(projectId);

    state.starting = this.startSession(projectId, state, trigger)
      .then((info) => {
        state.starting = null;
        this.failStreaks.delete(projectId); // T103 · 成功 ready 清零连败账（无日志无广播，不加噪）
        return info;
      })
      .catch((err) => {
        state.starting = null;
        const derr = toDeviceError(err, "device_helper_failed");
        state.info = { ...state.info, status: "error", error: derr.message, errorCode: derr.code, detail: undefined };
        this.broadcastSession(projectId);
        const attempt = (this.failStreaks.get(projectId) ?? 0) + 1;
        this.failStreaks.set(projectId, attempt);
        // T90 · 现场身份一格不少：谁、哪条连接、从哪个入口来的。
        // T103 · 归因四字段只加在这条失败 WARN：exitCode（取不到显式 null）/ stderr（取尾截断）/
        // durationMs（本次启动尝试耗时）/ attempt（连败序号）——err 文案与广播 error 原样不变瘦。
        log.warn("device session failed to start", { projectId, code: derr.code, err: derr.message, exitCode: derr.exitCode, stderr: stderrTail(derr.stderr), durationMs: Date.now() - state.info.startedAt, attempt, source: trigger.source, user: trigger.user, connId: trigger.connId, via: trigger.via });
        throw derr;
      });
    return state.starting;
  }

  private setDetail(projectId: string, state: SessionState, detail: string): void {
    state.info = { ...state.info, detail };
    this.broadcastSession(projectId);
  }

  private async startSession(projectId: string, state: SessionState, trigger: DeviceTrigger): Promise<DeviceSessionInfo> {
    // T292 · 分段计时（ready 行的 stages）：几秒到几十秒的启动慢在哪一段，一行读得出
    let mark = Date.now();
    const lap = (): number => {
      const now = Date.now();
      const ms = now - mark;
      mark = now;
      return ms;
    };
    // 门禁：没有 iOS 应用 = 没有 Preview 场景，不 boot（人与 AI 两条路径同受约束）
    const projectPath = this.deps.getProjectPath(projectId);
    if (!projectPath || !(await hasIosApp(projectPath))) {
      throw new DeviceError("ios_no_app", "No iOS app in this project yet");
    }

    this.setDetail(projectId, state, "Preparing simulator…");
    const device = await ensureProjectDevice(projectId);
    const prepare = lap();
    state.info = { ...state.info, udid: device.udid, deviceName: device.name, runtime: device.runtime };
    // 温启动两格：克隆早就在（不是这一次建的）/ boot 之前设备已是 Booted（helper 死了重起那一类）
    const warm = { clone: !device.created, booted: device.state === "Booted" };

    this.setDetail(projectId, state, "Booting simulator…");
    await bootDevice(device.udid);
    const boot = lap();

    this.setDetail(projectId, state, "Connecting display…");
    const endpoints = await this.startHelperRecyclingWedgedBoot(device);
    const helper = lap();

    if (!(await waitForStreamReady(endpoints.streamUrl))) {
      await killHelpersForDevice(this.deps.serverRoot, device.udid);
      throw new DeviceError("device_helper_failed", "serve-sim started but its stream endpoint is not reachable");
    }
    const stream = lap();

    // CoreSimulator/serve-sim 偶发把 Simulator.app 带出来；兜底藏掉（失败无害）
    await hideSimulatorApp().catch(() => {});
    const hide = lap();

    state.endpoints = endpoints;
    state.info = { ...state.info, status: "ready", error: undefined, errorCode: undefined, detail: undefined };
    state.lastUsedAt = Date.now();
    this.broadcastSession(projectId);
    log.info("device session ready", { projectId, udid: device.udid, stream: endpoints.streamUrl, ms: Date.now() - state.info.startedAt, stages: { prepare, boot, helper, stream, hide }, warm, source: trigger.source });
    return state.info;
  }

  /** 重置：停会话并抹掉克隆（settings/keychain/已装 app 全清；下次 boot 是出厂态）。 */
  async reset(projectId: string): Promise<void> {
    const udid =
      this.sessions.get(projectId)?.info.udid ||
      (await listDevices().catch(() => [] as SimDevice[])).find((d) => d.name === projectDeviceName(projectId))?.udid;
    await this.stop(projectId, "reset");
    if (udid) {
      log.info("erasing device clone", { projectId, udid });
      await eraseDevice(udid);
    }
  }

  /** wedged boot（Booted 但无 framebuffer）自愈：shutdown/boot 一轮后重试一次。 */
  private async startHelperRecyclingWedgedBoot(device: SimDevice): Promise<HelperEndpoints> {
    try {
      return await startDetachedHelper(this.deps.serverRoot, device.udid);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!MISSING_FRAMEBUFFER_RE.test(msg)) throw err;
      log.warn("wedged boot detected, recycling simulator", { udid: device.udid });
      await shutdownDevice(device.udid);
      await bootDevice(device.udid);
      try {
        return await startDetachedHelper(this.deps.serverRoot, device.udid);
      } catch (retryErr) {
        const retryMsg = retryErr instanceof Error ? retryErr.message : String(retryErr);
        if (!MISSING_FRAMEBUFFER_RE.test(retryMsg)) throw retryErr;
        throw new DeviceError(
          "device_boot_failed",
          `Simulator ${device.udid} keeps booting without a working display. Erase it with \`xcrun simctl erase ${device.udid}\` and retry.\n\n${retryMsg}`,
        );
      }
    }
  }

  /** 并发上限：满员时驱逐无观看者的最久未用会话；全都有人看 → device_limit。 */
  private async evictForSlot(projectId: string): Promise<void> {
    const active = [...this.sessions.entries()].filter(([pid]) => pid !== projectId);
    if (active.length < MAX_ACTIVE_SESSIONS) return;
    const evictable = active
      .filter(([, s]) => s.viewers === 0 && !s.starting)
      .sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt);
    const victim = evictable[0];
    if (!victim) {
      throw new DeviceError("device_limit", `Simulator limit reached (${MAX_ACTIVE_SESSIONS} concurrent) and all sessions are in use`);
    }
    await this.stop(victim[0], "evicted", { evictedFor: projectId });
  }

  /**
   * T292 · 会话结束的唯一写点：出表并写一行 `device session ended`。每条结束路径都经这里（`stop` 的各个调用方，加上 ensure 里
   * 不复用的那一支），所以 ready 之后、下一个 ready 之前恰有一行 ended。从没 ready 过的会话（启动失败）照写，`status` 是 `error`。
   * 已知未修：starting 中被 stop / shutdown 结束时，ended 写 `status:"starting"`，但 `startSession` 仍会跑完、为已出表的状态补一行 ready；
   * 两个并发 ensure 都探到流断时，第二个会另建状态。这两种竞态都会打乱配对。
   */
  private end(projectId: string, state: SessionState, reason: DeviceEndReason, extra: Record<string, unknown> = {}): void {
    this.sessions.delete(projectId);
    log.info("device session ended", { projectId, udid: state.info.udid || null, reason, status: state.info.status, lifetimeMs: Date.now() - state.info.startedAt, ...extra });
  }

  /** 停会话：杀 helper + shutdown 设备（克隆保留，下次 boot 快）。`extra`：原因的现场（驱逐给 evictedFor、闲置给 idleMinutes）。 */
  async stop(projectId: string, reason: DeviceEndReason, extra?: Record<string, unknown>): Promise<void> {
    const state = this.sessions.get(projectId);
    if (!state) return;
    this.end(projectId, state, reason, extra);
    this.broadcastSession(projectId);
    const udid = state.info.udid;
    if (!udid) return;
    await killHelpersForDevice(this.deps.serverRoot, udid);
    await shutdownDevice(udid).catch((err) => {
      log.warn("simulator shutdown failed", { projectId, udid, err: String(err) });
    });
  }

  /** 项目删除：停会话并删除专属克隆（设备数据一并清理）。 */
  async disposeProject(projectId: string): Promise<void> {
    const udid = this.sessions.get(projectId)?.info.udid;
    await this.stop(projectId, "deleted");
    if (udid) await deleteDevice(udid);
  }

  /** 服务关停：并行清理全部会话（SIGTERM 窗口内要快；helper kill 是异步兜底的）。 */
  async shutdown(): Promise<void> {
    clearInterval(this.reaper);
    await Promise.allSettled([...this.sessions.keys()].map((pid) => this.stop(pid, "shutdown")));
  }

  // ── 使用记账（proxy / AI 调用方挂钩） ────────────────────────────────────

  touch(projectId: string): void {
    const state = this.sessions.get(projectId);
    if (state) state.lastUsedAt = Date.now();
  }

  viewerAttached(projectId: string): void {
    const state = this.sessions.get(projectId);
    if (state) {
      state.viewers += 1;
      state.lastUsedAt = Date.now();
    }
  }

  viewerDetached(projectId: string): void {
    const state = this.sessions.get(projectId);
    if (state) {
      state.viewers = Math.max(0, state.viewers - 1);
      state.lastUsedAt = Date.now();
    }
  }

  /** proxy 用：ready 会话的 helper 端点。 */
  endpointsOf(projectId: string): HelperEndpoints | null {
    const state = this.sessions.get(projectId);
    return state?.info.status === "ready" ? state.endpoints : null;
  }

  /** 键入/硬件键/旋转 —— serve-sim CLI 透传（触摸走 WS 手势通道，不经这里）。 */
  async sendInput(projectId: string, kind: "type" | "button" | "rotate", value: string): Promise<void> {
    const state = this.sessions.get(projectId);
    if (!state || state.info.status !== "ready" || !state.info.udid) {
      throw new DeviceError("device_not_running", "Simulator preview is not running for this project");
    }
    this.touch(projectId);
    await execServeSim(this.deps.serverRoot, [kind, value, "-d", state.info.udid], { timeoutMs: 20_000 });
  }

  private async reapIdle(): Promise<void> {
    const now = Date.now();
    for (const [projectId, state] of this.sessions) {
      if (state.viewers > 0 || state.starting) continue;
      if (now - state.lastUsedAt < IDLE_REAP_MS) continue;
      await this.stop(projectId, "idle", { idleMinutes: Math.round((now - state.lastUsedAt) / 60_000) });
    }
  }
}
