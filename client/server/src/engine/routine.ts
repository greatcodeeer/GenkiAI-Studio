/**
 * **席位周转里哪些结局算「什么都没发生」** —— cli 席与 codex 席的 cancel 行、cron 席的 `CLI closed` 在写点上按这里判
 * 用 span 的哪个角色写（`stage` / `event`，`end` 折不折）。两样都是**按结果求值**、**未登记的取值一律当事件**：
 * 漏登记的代价是默认通道多一行，不是少一行取证。
 */

/**
 * **哪些掐流理由属于"什么都没发生"**（实测窗口 120 条 cancel 的取值分布：
 * seat_recycle 59 / restart_shutdown 50 / user_stop 6 / resume_heal 3 /
 * new_conversation 1 / dispose 1）。命中 ⇒ cancel 行是这只进程 span 的 `stage`（debug），
 * 理由与 graceMs 由收尾行 `CLI closed` / `Codex app-server closed` 带出。
 *
 * 不在册的一律 `event`（info）—— 尤其是 `watchdog_stall`（停滞判死后掐流）、`resume_heal`
 * （失效 resume 自愈）、`transient_retry`（瞬时错误重试）、`out_of_turn_stall`：
 * 它们**本身就是"出了点事"的信号**，把它们和轮末回收一起降走，等于把自愈过程藏起来。
 */
export const ROUTINE_CANCEL_REASONS: ReadonlySet<string> = new Set([
  "seat_recycle",      // 对话席回收的兜底名 —— 本 item 的大头
  "turn_end_bg_tasks", // T197 · 轮末 bg 仍在跑的回收（seat_recycle 拆出来的一半，同属常态）
  "idle_ttl",          // T197 · 空转 TTL 到点的回收（另一半；两者的差别写在收尾行的 reason 上）
  "restart_shutdown",  // 服务重启收尾
  "user_stop",         // 用户点停（意图明确，结果写在 close 行的 reason 上）
  "new_conversation",  // New Chat 弃旧会话
  "dispose",           // 项目删除/清场
  "engine_switch",     // 切引擎/模型设置变更重建
  "phase_change",      // 相位变更重建
  "model_rebuild",     // 模型身份不符重建
  "bindings_rebuild",  // T318 · 席位环境（共享域 / 自建端点 / 凭据 / 私有库）要换新进程才到：哪一格变了在 CLI closed 的 `rebuild.changed`
  "deferred_reset",    // defer 兑现兜底
]);

/**
 * T216 · cron 席常规回收的四件判定（rubric R3：四件同时成立才是"什么都没发生"）。
 * cron 轮的终局行是 cron-seat 的 `cron task turn end`（它吃下 readyMs/breakdown/seat/jobId/fullAccess），
 * 这条 `CLI closed` 在**这一种形状**下只是它的复述行（24h 32 对一一对应、约 700B/行）⇒ `end(…, { fold: true })`。
 * `code === 143`：真 CLI 把 SIGTERM 译成 128+15；`code:null signal:"SIGTERM"` 是进程没译码，不算常规。
 * 写成一张表而不是散在判定里，是让"少看一件"（只看 reason ⇒ 外溢到 chat 席；漏看 code ⇒ 非零码/未译码的信号也被折走）
 * 在这里一眼可见。缺任一、或写点没传这些格一律不折 —— 漏传的代价是多一行，不是少一行取证。
 */
export const ROUTINE_CRON_CLOSE = { seat: "cron", killedBy: "cancel", reason: "seat_recycle", code: 143 } as const;

export function isRoutineCronClose(ev: { seat?: string | null; killedBy?: string | null; reason?: string | null; code?: number | null }): boolean {
  return ev.seat === ROUTINE_CRON_CLOSE.seat
    && ev.killedBy === ROUTINE_CRON_CLOSE.killedBy
    && ev.reason === ROUTINE_CRON_CLOSE.reason
    && ev.code === ROUTINE_CRON_CLOSE.code;
}
