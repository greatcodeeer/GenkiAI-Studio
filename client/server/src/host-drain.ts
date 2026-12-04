/**
 * 直改㉞（2026-09-13）· 切换期准入闸（host drain gate）。
 *
 * 病灶（AUDIT 054c9747 [0]）：自更新在 busy 0/0 那一刻起 snapshotting → switching → restarting，
 * 而这一段（快照 ≈5s、apply 最坏约 19 分钟、SIGINT 前 750ms）里四席的准入照常开着 —— 人刚收到回复
 * 马上再发一句、cron 恰好到点、语音 delegate 一次查询，都会起一条新轮，然后被重启砍掉。T157 起
 * 就是这个形状；直改㉝把切换起点挪到「席位刚空」那一刻后，命中概率比整点随机高得多。
 *
 * 治法：一把进程内的闸。`HostUpdater.set()` 进入 `HOST_DRAIN_STATES`（与客户端盖 Updating 遮罩的
 * `shared/sync-gate.ts UPDATING_STATES` **同一张表**）⇒ 关闸；任何退回非切换态（update_failed /
 * idle / checking …）⇒ 开闸并通知各持有队列续投。关闸与 busy 判定在同一同步段（无 await）——
 * 判空闲与关闸之间插不进任何新轮。四席各自在准入点看它：
 *  - 对话席 `ChatAssistant.tryHold` ⇒ 持有（落库队列，重启后 `rehydrateHeld` 接着放）；
 *  - 引擎席 `EngineChatRouter.tryHold` / drain 顶 / prompt thunk ⇒ 持有、不挂引擎锁 waiter；
 *  - cron 席 `CronSeat.fire` ⇒ 本发跳过（`skipped_host_updating`，与「席位忙则丢弃」同一纪律）；
 *  - Assistant 席 `StaffManager.tryHoldRoomMessage` ⇒ 持有；`voiceDelegate` ⇒ 可读拒绝；
 *  - Auto-Run `AutoRunOrchestrator.start` ⇒ 聊天里一句 warn，不起 run。
 * 闸只是进程内布尔 + 监听者：没有协议字段、没有持久化 —— 重启后新进程闸天然是开的。
 */
import { createLogger } from "./log.js";

const log = createLogger("host-drain");

/** 自更新状态机进入这些态 ⇒ 闸关。与 `shared/src/sync-gate.ts` 的 `UPDATING_STATES` 逐字同表（冒烟对拍）：
 *  客户端盖「Updating」遮罩的态 = 服务端拒新轮的态，两边说同一件事。 */
export const HOST_DRAIN_STATES: ReadonlySet<string> = new Set(["snapshotting", "switching", "restarting"]);

/** Auto-Run 在闸关期间被点 Run 的回执（聊天里一句 warn；与 run-gate 的两条拒绝同形）。 */
export const HOST_DRAIN_RUN_DENIAL =
  "Auto-Run not started: this Space is switching to a new release and will restart in a moment. Start it again once the Space is back.";

/** 语音 delegate 在闸关期间的可读拒绝（回给语音脑，让它如实说）。 */
export const HOST_DRAIN_DELEGATE_DENIAL =
  "delegate unavailable: this Space is switching to a new release and will restart in a moment — ask again shortly";

export class HostDrainGate {
  private since: number | null = null;
  private reason = "";
  private listeners = new Set<() => void>();

  /** 闸是否关着（四席准入点的唯一判据）。 */
  closed(): boolean {
    return this.since !== null;
  }

  /** 关闸原因（日志 / 冒烟；开着时为空串）。 */
  detail(): string {
    return this.reason;
  }

  /** 关闸（幂等：已关只更新原因）。 */
  close(reason: string): void {
    if (this.since !== null) {
      this.reason = reason;
      return;
    }
    this.since = Date.now();
    this.reason = reason;
    log.info("host drain gate closed — new seat turns are held until the restart", { reason });
  }

  /** 开闸（幂等）：通知各持有队列续投（切换失败退回 waiting / update_failed 的那一枝；成功重启的进程走不到这里）。 */
  open(): void {
    if (this.since === null) return;
    const heldMs = Date.now() - this.since;
    const reason = this.reason;
    this.since = null;
    this.reason = "";
    log.info("host drain gate reopened — releasing held seat turns", { reason, heldMs });
    for (const cb of [...this.listeners]) {
      try {
        cb();
      } catch (err) {
        log.warn("host drain reopen listener failed", { err: err instanceof Error ? err.message : String(err) });
      }
    }
  }

  /** 开闸监听（studio.ts 接线：对话 / 引擎 / Assistant 三条持有队列各自再 kick）。返回注销函数。 */
  onReopen(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }
}
