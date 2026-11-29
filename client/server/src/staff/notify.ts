/**
 * staff/Aide 房**回复收尾推送**的判据（2026-09-06 Ethan：「staff/aide 回复结束时没有推送提醒」）。
 *
 * 纯函数、不落盘、不碰通道 —— 与 `notify-project.ts` 同一个理由：收件人口径要能被冒烟反复驱动才证得出来。
 * 口径（与项目房 T156 的 notifyAskers 同族，但席位房没有「全员」）：
 *   - 收件人 = **这一轮被回答到的提问者**（起轮那条消息的作者 + 轮内并入的消息作者），席位自己（`staff:` 作者）不算；
 *   - Aide 房只推主人（别人根本进不了那间房，防御性收窄）；
 *   - 减去静音了该席位的人（`staff_mutes`，per-user）；全被静音 ⇒ 谁都不推，不退回任何人；
 *   - 认不出提问者（cron/巡视轮不经此路；空集）⇒ 不推。
 * 推送本身走 push-policy.ts 白名单 ⑤，接线在 studio.ts 的 StaffManager deps.notifyAnswered。
 */
import { roomPushTitle, type PushNote } from "../push.js";

export function staffAnswerPushTargets(inp: { staff: { ownerUserId?: string | null }; askerIds: readonly string[]; mutedUserIds: readonly string[]; memberUserIds?: readonly string[] }): string[] {
  const muted = new Set(inp.mutedUserIds);
  // 2026-09-11（直改⑳）· 收件人白名单 = 主人 ∪ 共享 team 的成员（`memberUserIds`，manager.sharedMemberIdsOf）；
  // 私人席位不传 ⇒ 仍只推主人。提问者不在白名单里（迁移期的陌生 id）照旧剔掉。
  const allowed = new Set([...(inp.memberUserIds ?? [])]);
  if (inp.staff.ownerUserId) allowed.add(inp.staff.ownerUserId);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of inp.askerIds) {
    if (!id || id.startsWith("staff:") || seen.has(id)) continue;
    seen.add(id);
    if (inp.staff.ownerUserId && !allowed.has(id)) continue;
    if (muted.has(id)) continue;
    out.push(id);
  }
  return out;
}

/** 席位房推送文案：title = 席位名 [Space]（项目房是项目名 [Space]，同一条「title 恒=房间名 [Space]、body 恒=一句话」纪律；
 *  2026-09-10 Ethan：带 Space 名，`Jarvis [olaf369]`）。`space` 缺省（老夹具）⇒ 只有席位名。 */
export function buildStaffAnsweredNote(staff: { name: string }, replyText: string, space?: string): PushNote {
  const body = replyText.replace(/\s+/g, " ").trim().slice(0, 160) || "Replied in chat";
  const name = staff.name || "Assistant";
  return { title: space ? roomPushTitle(name, space) : name, body, tab: "chat" };
}
