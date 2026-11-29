/**
 * 「翻译」按钮按**一组消息**挂（2026-09-27 Ethan）：同一位发言人的连发被折叠（续行不画发言人名与时间；AI 回复本就没有头行），
 * 看上去就是一条消息 —— 一组只挂一颗钮（人类气泡在组头那只气泡的 meta 行左端、AI 回复在组尾那一行的正文下方，
 * 2026-10-17 Ethan），点了整组一起翻、再点整组回原文。续行不再各挂各的
 * （此前续行没有头部那一行，钮退到正文右端，一条消息里冒出好几颗「翻译」，还挤窄了正文）。
 *
 * 纯函数、零 React：两端的消息列表各自算好每一行折不折（`grouped`，判据在各端），这里只管把行归组。
 * 状态在 ./use-translate-toggle.ts（同组的行订阅同一格）。
 */
import { TRANSLATE_MAX_CHARS, TRANSLATE_MAX_TEXTS } from "./limits.js";
import { partsToolCount, readReplyParts } from "./reply-parts.js";
import { isAiAuthorId } from "./staff.js";
import { stripLeadingGenkiAIMention } from "./types.js";
import type { ChatMessage } from "./types.js";

/** 一行消息所属的翻译组。`key` = 组头（第一行）的消息 id，也是同组共用状态那一格的 id；`tail` = 组尾（最后一行）的消息 id ——
 *  人类气泡的钮挂在组头、AI 回复的钮挂在组尾（整条回复的最末一条）；`source` = 整组要翻的正文（`\u0000` 分隔）。
 *  三个都是字符串：iOS 的消息行是 memo 的，按值比较，列表每次重渲染都重算也不会惊动没变的行。 */
export interface TranslateGroup {
  key: string;
  tail: string;
  source: string;
}

/** 这条消息里参与翻译的正文段 —— 与两端渲染的是同一份字：AI 的交织消息逐段正文（工具总结行不翻），
 *  人类消息是剥掉开头 @GenkiAI 之后的那段；tool / system / run / ask / answer 这些提示行没有。 */
export function translateTextsOf(m: ChatMessage): string[] {
  if (m.kind !== "text") return [];
  if (!isAiAuthorId(m.authorId)) return [stripLeadingGenkiAIMention(m.text)];
  const parts = readReplyParts(m.meta);
  return partsToolCount(parts) > 0 ? parts.flatMap((p) => (p.t === "text" ? [p.s] : [])) : [m.text];
}

/** 把**按时间顺序**排好、且真正上屏的那些行归组，返回 消息 id → 所属的组（只有正文行有）。
 *  - 不折叠的正文行起一组（人类组的钮挂在它上；AI 组的钮挂在组尾那一行，见 `tail`）；紧跟其后折叠的同一位发言人的行并进来
 *  - ask / answer 是无脸提示行，不切断折叠链（与折叠判据同口径）；夹在同一位发言人正文之间的工具行同理
 *  - 折叠行找不到带头部的那一行（那一行不在已加载进列表的消息里 / 被别的行隔开）⇒ 自己起一组、自己挂钮
 *  - 整组一次请求翻完 ⇒ 一组不超过接口一次收的量（条数 / 总字符，见 ./limits.ts）：装不下的折叠行同样自己起一组、
 *    自己挂钮。AI 同一轮的连发必折、没有时间窗，不封顶的话一组长汇报会大到永远翻不了 */
export function translateGroups(rows: readonly { m: ChatMessage; grouped: boolean }[]): Map<string, TranslateGroup> {
  const groups: { authorId: string; ids: string[]; texts: string[]; chars: number }[] = [];
  let open: (typeof groups)[number] | null = null;
  for (const { m, grouped } of rows) {
    if (m.kind === "ask" || m.kind === "answer") continue;
    if (m.kind === "tool" && open?.authorId === m.authorId) continue;
    if (m.kind !== "text") {
      open = null;
      continue;
    }
    const texts = translateTextsOf(m);
    const chars = texts.reduce((n, text) => n + text.length, 0);
    const fits = !!open && open.texts.length + texts.length <= TRANSLATE_MAX_TEXTS && open.chars + chars <= TRANSLATE_MAX_CHARS;
    if (!open || !grouped || open.authorId !== m.authorId || !fits) {
      open = { authorId: m.authorId, ids: [], texts: [], chars: 0 };
      groups.push(open);
    }
    open.ids.push(m.id);
    open.texts.push(...texts);
    open.chars += chars;
  }
  const out = new Map<string, TranslateGroup>();
  for (const g of groups) {
    const group = { key: g.ids[0]!, tail: g.ids[g.ids.length - 1]!, source: g.texts.join("\u0000") };
    for (const id of g.ids) out.set(id, group);
  }
  return out;
}
