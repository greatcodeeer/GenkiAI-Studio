/**
 * T184 · **项目任务消息推送白名单 —— 「推不推」的唯一判定表**（Meng 2026-08-27 拍板）。
 *
 * 只有以下类别允许产生项目推送，其余任务自动消息一律**只留痕不推送**
 * （聊天播报 `say` / runLog / 广播照旧——白名单砍的是推送，不是可见性）：
 *
 *   ① 用户发起的提问（chat/@mention）AI 回答结束 —— 收件人按 T156 收窄到提问者，
 *      认不出回全员的口径不动（`notify-project.ts` 的 `notifyAskers`，本条零改动）；
 *   ② 任何 ask/gate 卡片弹出（`ws-hub.ts` 的 ask 推送，各来源现行为不动；2026-09-25 决议 38：`registerLocal` 可带 `audience`
 *      把这一张的推送收窄到指定的人 —— root 审批卡只推全部 owner，卡本身仍在房间里对成员可见；走 `notifyAudience`：
 *      可见 ∩ 非静音、**不回落全员**，受众一个都不剩就谁都不推，与 `notifyAskers`「认不出就回全员」刻意相反；
 *      2026-11-25 Ethan：Assistant 房（`staff:<id>`）的卡按 Assistant 房的白名单收窄（`staffAskPushTargets` → `notifyUsers`：
 *      接管人 / 提问人，不是这间房的人或认不出 ⇒ 主人，减这只 Assistant 的静音），不走项目成员那几条出口）；
 *   ③ 人类 @ 成员点名（`ws-hub.ts` 的 mention `notifyUsers`，不动）；
 *   ④ Auto-Run「停下来需要人恢复」类 —— 连败 2 次自动暂停、额度耗尽三形态
 *      （切号成功等 Continue / parked 等重置 / 重置时间未知等 Continue）。
 *   ⑤ staff/Aide 房的席位回复收尾（2026-09-06 Ethan「回复结束时没有推送提醒」）—— 收件人 =
 *      这一轮的提问者减静音、Aide 只推主人（`staff/notify.ts`，接线 `studio.ts` 的 notifyAnswered）。
 *   ⑥ 席位直呼推送 / 定时提醒**不经本 Studio**：席位用 `genkiai-notify` 直打 relay 的 Notify 通道（凭据 = 收件人的 notify id，
 *      ARCHITECTURE「统一推送通道」），本表不管它。2026-10-30 自节点例外：没有 relay 的节点由 `notify-local.ts` 在本进程开同形的口，
 *      发送走 PushService + WebPush 两路（task-push-whitelist 登记 2 处）。
 *   ⑦ Auto-Run 本次所选 Bug 或 Feature 全部处理结束（T255，Ethan 拍板）—— 同类型已接纳的全部
 *      item（含途中追加）结算后恰一次，带完成/失败数，经项目出口同时到 APNs / Web Push，按可见成员减静音。
 *      暂停 / 重试 / Continue 等待保留统计但不发完成通知；停止 / 关闭 / 删除 / 未实际处理的空跑不发。
 *      单个 item、工作组、阶段、模型轮结束均不属于本条。
 *   ⑧ ChatAssistant 失败终态（2026-09-15 Ethan）：宿主超时、CLI 拒绝/退出、Studio 异常和空结果
 *      都将失败通告经既有 notifyAnswered → notifyAskers 双通道推给本轮提问者（含已接纳的追加）；
 *      认不出或 cron 异常回项目可见成员减静音，主动 Stop/删除/关闭不推，cron 正常结束仍静默。
 *   ⑨ Diff 面板 **Review 按钮**那一轮收尾（2026-09-18 Ethan「结束了也没通知」）—— 用户发起的单次评审轮，与 ① 同理
 *      推给发起者（`http.ts` 的 `/review` 经 `notifier.notifyAskers([点按钮的人])`，认不出回全员、静音不推）；
 *      跑失败也推一条「没跑完」，Stop / 关停 / 切换期（InterruptedError 族）不推。
 *
 * **被本表取消的推送**（触发点的调用已删，留痕原样）：gate budget stop、
 * 重启重排 requeued、Clerk 立案「New bug/feature queued」、
 * 「Anomaly filed as Bug」、以及 cron 轮的收尾「回答完毕」（**弹过卡也不推**——
 * 卡片自身那一推属 ②，照旧）。
 *
 * 防绕过：`task-push-whitelist-smoke.mjs` 按登记在案的调用点清单扫全 `src/`，
 * 新增一处绕过本表直接调 `notifyProject`/`notifyUsers`/`notifyAskers`/`notify?.()`
 * 的裸调用会当场红 —— 想加推送，先来这张表登记它属于哪一类。
 *
 * 不属于「项目任务消息」、不归本表管的通道：账号级 CLI 用量阈值 `notifyAdmins`
 * （`cli-usage.ts`）、owner-notify 重启回执（`owner-notify.ts`）。
 */
import type { AskOrigin } from "@genkiai-studio/shared/ask-origin";

/**
 * 一轮 AI 回答收尾的「回答完毕」推送要不要**抑制**。
 *
 * 两席（`chat/assistant.ts` 与 `chat/engine-chat.ts`）共用**这一份**判据——
 * 从前各自内联 `origin === "cron" && !sawDecisionCard`，T184 把 `sawDecisionCard`
 * 例外取消（Meng 拍板：弹过卡的 cron 轮，卡那一推已经通知过人了，收尾不再叠一条）；
 * 判据收敛到这里之后，两席想再岔开就得先改同一行。
 */
export function finishPushSuppressed(origin: AskOrigin): boolean {
  return origin === "cron";
}
