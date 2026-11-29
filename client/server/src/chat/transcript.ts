/** Shared visibility and attachment-preserving rendering for live and retrieved Chat context. */
import type { ChatMessage } from "@genkiai-studio/shared/types";
import { DEFAULT_CHAT_ROOM, TASK_ROOM, isTeamVoice } from "@genkiai-studio/shared/types";
import { isExpiredCronMessage, logReplyOf } from "@genkiai-studio/shared/cron";
import { formatChatTranscriptLine } from "../attachments.js";
import type { StudioDb } from "../db.js";

/** Restart continuations belong to the chat seat, including messages saved by older Studio versions. */
export function isChatSeatResume(m: { meta?: ChatMessage["meta"] | null }): boolean {
  return m.meta?.["restartResume"] === true;
}

export function visibleToChatSeat(m: ChatMessage, seat: "assistant" | "engine"): boolean {
  return m.meta?.["engineSkip"] !== true && (seat === "assistant" || !isChatSeatResume(m));
}

export const assistantSteerKey = (projectId: string, messageId: string): string =>
  `assistant-steer:${projectId}:${messageId}`;

/** Any persisted delivery state quarantines a mid-turn message from automatic replay. */
export function isAssistantSteerQuarantined(db: Pick<StudioDb, "kvGet">, projectId: string, messageId: string): boolean {
  return !!db.kvGet(assistantSteerKey(projectId, messageId));
}

export function discussionText(messages: ChatMessage[], nowMs: number = Date.now()): ChatMessage[] {
  return messages.filter(
    (m) =>
      m.kind === "text" &&
      // **过期的定时指令一律不读**（review #2 major）：maintain 的助手路径没有持有队列，
      // 定时消息是直接进时间线的 —— 助手忙很久时几发指令会全躺在史里，之后一起被读到，
      // 正是用户拍板要避免的"堆积"。判据与引擎路径的 dropStaleCronHeld 同源（shared/cron）。
      // 消息本身仍留在聊天里给人看，只是不进转写（与 engineSkip 同一种处理）。
      !isExpiredCronMessage(m.meta, nowMs) &&
      // 撤回过的（`chat.dequeue` 打了 engineSkip 标）当它不存在 —— 与引擎路由同口径
      // （engine-chat.ts:589/664）。此前只有引擎路由认这个标，助手路径照读 ⇒ 主项目里
      // 「撤回」是个无效操作：标打上了、AI 照样回答（bugfind #1 (A)：入口被隐藏顺手把这条
      // 掩盖了，队列一开出来它就会当场露馅）。消息本身仍留在聊天里，只是不进转写。
      visibleToChatSeat(m, "assistant") &&
      // 同上：「谁是队友」只认 shared 的 isTeamVoice（人类发言 + 同域建议），别再抄字符串数组；助手自己的回复见 isOwnAssistantReply
      (isTeamVoice(m) || isOwnAssistantReply(m)),
  );
}

/**
 * 助手自己说过的话（转写里的 `GenkiAI:` 行，模型按「你自己的回复」读）。两条路：
 * - 对话席落的回复带 `meta.chatAi`（ws-hub `upsertAssistantReply` / `postAssistantChatMessage`，含 stop 回执与 cron 席的 Logs 行）。
 * - 引擎路由落的回复（DESIGN / DEVELOP 等阶段的聊天轮，`project-session.ts` publishReply）不带这个标记，只有 turnId + parts。
 *   2026-10-26 Ethan 报：test 项目从 DESIGN 进 MAINTAIN 后，对话席把引擎道已答过的「1–1000 质数」当成没回复又答了一遍 ——
 *   只认 chatAi 时，阶段切换之前的全部回复对对话席和 `topic:history` 都不可见。所以主对话房里属于某一轮的助手正文也算自己的回复。
 * 不算的：任务房的引擎产出（Auto-Run 过程输出）、没有 turnId 的生命周期贴文（PLAN.md 交付、旧的 push 通告）。
 */
export function isOwnAssistantReply(m: Pick<ChatMessage, "authorId" | "meta" | "turnId" | "room">): boolean {
  if (m.authorId !== "assistant") return false;
  if (m.meta?.["chatAi"] === true) return true;
  return typeof m.turnId === "string" && m.turnId.length > 0 && (m.room ?? DEFAULT_CHAT_ROOM) !== TASK_ROOM;
}

/** Preserve cron line breaks and the shared attachment paths in both live and retrieved context. */
export function assistantTranscriptLine(m: ChatMessage, maxChars: number): string {
  const text = compactTranscriptText(m.text, maxChars, !!m.meta?.["cron"]);
  // T350 · 任务 Logs 里某一行下面的回复 / 回答：点明它不在主对话里，免得模型把它当成主聊天里的一句话
  return formatChatTranscriptLine(m, logReplyOf(m.meta) ? `${TASK_LOG_THREAD_TAG} ${text}` : text);
}

/** T350 · 转写里行内回复串那几行的前缀。 */
export const TASK_LOG_THREAD_TAG = "[in the task Logs, under a scheduled-task result]";

function compactTranscriptText(text: string, maxChars: number, verbatim = false): string {
  const normalized = verbatim ? text : text.replace(/\s*\n+\s*/g, " ").replace(/[ \t]{2,}/g, " ").trim();
  if (normalized.length <= maxChars) return normalized;
  const markerBudget = 80;
  const bodyBudget = Math.max(80, maxChars - markerBudget);
  const head = Math.max(40, Math.floor(bodyBudget * 0.65));
  const tail = Math.max(40, bodyBudget - head);
  const omitted = Math.max(0, normalized.length - head - tail);
  return `${normalized.slice(0, head)} …[${omitted} chars omitted for prompt]… ${normalized.slice(-tail)}`;
}
