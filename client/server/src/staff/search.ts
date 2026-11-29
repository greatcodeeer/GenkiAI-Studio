/**
 * 2026-11-09 Ethan · iOS Assistant 页的「搜全部历史」与「回到命中处」—— 两条只读路由的全部形状
 * （http.ts 只做：解析参数 → 调这里 → 出 JSON）。
 *
 *  - `assistantSearch`：GET /api/assistants/search?q=&cursor=&limit= —— 请求者看得见的每只 Assistant 的房里按子串找，
 *    由新到旧、按最后一条命中的 id 翻页（keyset）。
 *  - `messageContext`：GET /api/projects/staff:<id>/messages/context?around=|before=|after=&limit= —— 一条消息附近的窗口。
 *
 * 两条都只看主对话房（chat）的文本消息（kind=text），都**不看** New Chat 截点（Ethan：搜的是「全部历史」）。
 * 匹配走 SQLite `LIKE … ESCAPE`（`db.searchChatText`）：只有 ASCII 不分大小写 —— `searchSnippet` 定位命中用同一口径。
 */
import { parseStaffRoom, staffRoomKey } from "@genkiai-studio/shared/protocol";
import { DEFAULT_CHAT_ROOM, type AssistantSearchHit, type ChatMessage } from "@genkiai-studio/shared/types";
import type { StudioDb } from "../db.js";

/** `q` 的长度上限（UTF-16 单元）；更长 ⇒ 路由回 400。 */
export const ASSISTANT_SEARCH_QUERY_MAX = 200;
/** 两条路由共用的 `limit` 上限。 */
export const ASSISTANT_PAGE_LIMIT_MAX = 50;
/** 片段：命中之前至多留这么多（UTF-16 单元），整段大约这么长（命中本身更长时以命中为准）。 */
const SNIPPET_BEFORE = 24;
const SNIPPET_TOTAL = 120;

/** `limit` 查询参数：没给 / 不是数 ⇒ `dflt`；其余取整后夹到 1..50。 */
export function pageLimit(raw: string | null, dflt: number): number {
  if (raw === null || raw.trim() === "") return dflt;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.min(ASSISTANT_PAGE_LIMIT_MAX, Math.max(1, Math.floor(n))) : dflt;
}

const isHigh = (c: number): boolean => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number): boolean => c >= 0xdc00 && c <= 0xdfff;
/** 位置 `i` 正好落在一个代理对中间（`i-1` 高位、`i` 低位）。 */
const splitsPair = (s: string, i: number): boolean => i > 0 && i < s.length && isHigh(s.charCodeAt(i - 1)) && isLow(s.charCodeAt(i));
/** 只折 ASCII 大小写、长度不变 —— 与 SQLite LIKE 同一口径，找到的偏移直接用回原文。 */
const foldAscii = (s: string): string => s.replace(/[A-Z]+/g, (m) => m.toLowerCase());
const collapse = (s: string): string => s.replace(/\s+/g, " ");

/**
 * 命中片段（纯函数）：取正文里**第一处**命中附近的一段 —— 命中前至多 24 个单元，整段约 120。
 * 命中之外的换行 / 连续空白压成单个空格；命中那一段**原样**（搜一个空格也照样有东西可高亮）。前面被截 ⇒ 开头 "…"，后面被截 ⇒ 结尾 "…"；
 * 不拆代理对。`matchStart` / `matchLength` = 命中在 `snippet` 里的 UTF-16 偏移（开头的 "…" 已算在内）。
 */
export function searchSnippet(text: string, q: string): { snippet: string; matchStart: number; matchLength: number } {
  let start = q.length > 0 ? foldAscii(text).indexOf(foldAscii(q)) : -1;
  if (start < 0) {
    // 找不到（行是按同一口径搜出来的，不该发生）⇒ 给开头一段、不高亮
    let cut = Math.min(text.length, SNIPPET_TOTAL);
    if (splitsPair(text, cut)) cut -= 1;
    const head = collapse(text.slice(0, cut)).trim();
    return { snippet: cut < text.length ? `${head}…` : head, matchStart: 0, matchLength: 0 };
  }
  let end = start + q.length;
  // 命中段落在代理对中间 ⇒ 往外扩到整个字符
  if (splitsPair(text, start)) start -= 1;
  if (splitsPair(text, end)) end += 1;
  let from = Math.max(0, start - SNIPPET_BEFORE);
  if (splitsPair(text, from)) from += 1;
  let to = Math.min(text.length, Math.max(end, from + SNIPPET_TOTAL));
  if (to > end && splitsPair(text, to)) to -= 1;
  const prefix = from > 0 ? "…" : "";
  const before = collapse(text.slice(from, start)).trimStart();
  const after = collapse(text.slice(end, to)).trimEnd();
  return {
    snippet: `${prefix}${before}${text.slice(start, end)}${after}${to < text.length ? "…" : ""}`,
    matchStart: prefix.length + before.length,
    matchLength: end - start,
  };
}

/**
 * 搜索一页。`staffIds` = 请求者看得见的席位（调用方按帧装配的同一判据给）；`q` 不 trim（可以搜一个空格 / 标点），空串 ⇒ 空结果。
 * `cursor` = 上一页最后一条命中的 id；不认识的（没有这条 / 不在看得见的房里）⇒ 空页。多取一条判断还有没有下一页。
 */
export function assistantSearch(
  db: Pick<StudioDb, "getChatMessage" | "searchChatText">,
  staffIds: readonly string[],
  q: string,
  cursor: string | null,
  limit: number,
): { hits: AssistantSearchHit[]; nextCursor: string | null } {
  if (q.length === 0 || staffIds.length === 0) return { hits: [], nextCursor: null };
  const rooms = staffIds.map(staffRoomKey);
  let before: { createdAt: number; id: string } | null = null;
  if (cursor) {
    const at = db.getChatMessage(cursor);
    if (!at || !rooms.includes(at.projectId)) return { hits: [], nextCursor: null };
    before = { createdAt: at.createdAt, id: at.id };
  }
  const rows = db.searchChatText(rooms, q, before, limit + 1);
  const page = rows.slice(0, limit);
  return {
    hits: page.map((r) => ({
      id: r.id,
      staffId: parseStaffRoom(r.projectId) ?? "",
      authorId: r.authorId,
      authorName: r.authorName,
      createdAt: r.createdAt,
      ...searchSnippet(r.text, q),
    })),
    nextCursor: rows.length > limit ? page[page.length - 1]!.id : null,
  };
}

/** `messages/context` 的锚点：三选一。 */
export type MessageContextAt = { around: string } | { before: string } | { after: string };

/** 从查询串取锚点：`around` / `before` / `after` 必须**恰好给一个**（非空），否则 null（路由回 400）。 */
export function contextAnchorOf(params: URLSearchParams): MessageContextAt | null {
  const given = (["around", "before", "after"] as const).filter((k) => !!params.get(k));
  if (given.length !== 1) return null;
  const id = params.get(given[0]!)!;
  return given[0] === "around" ? { around: id } : given[0] === "before" ? { before: id } : { after: id };
}

const isChatText = (m: ChatMessage): boolean => m.kind === "text" && (m.room ?? DEFAULT_CHAT_ROOM) === DEFAULT_CHAT_ROOM;

/**
 * 一条消息附近的窗口，`messages` 由旧到新。
 *  - `around`：锚点 + 两侧邻居共 `limit` 条 —— 更早的 `floor((limit-1)/2)` 条、其余更晚；一侧不够就从另一侧补。锚点本身得是主对话文本消息。
 *  - `before` / `after`：紧挨着锚点更早 / 更晚的 `limit` 条（不含锚点；锚点只当位置用，是本房的任何一条消息都行）。
 * `hasOlder` / `hasNewer` = 窗口之外那一侧还有没有。`before` 的 `hasNewer`、`after` 的 `hasOlder` 恒为 true（锚点就在那一侧）。
 * 锚点不存在 / 不在这个房 ⇒ 空窗口、两个都是 false。
 */
export function messageContext(
  db: Pick<StudioDb, "getChatMessage" | "chatTextBefore" | "chatTextAfter">,
  roomId: string,
  at: MessageContextAt,
  limit: number,
): { messages: ChatMessage[]; hasOlder: boolean; hasNewer: boolean } {
  const anchor = db.getChatMessage("around" in at ? at.around : "before" in at ? at.before : at.after);
  if (!anchor || anchor.projectId !== roomId || ("around" in at && !isChatText(anchor))) return { messages: [], hasOlder: false, hasNewer: false };
  if ("before" in at) {
    const older = db.chatTextBefore(roomId, anchor, limit + 1);
    return { messages: older.slice(0, limit).reverse(), hasOlder: older.length > limit, hasNewer: true };
  }
  if ("after" in at) {
    const newer = db.chatTextAfter(roomId, anchor, limit + 1);
    return { messages: newer.slice(0, limit), hasOlder: true, hasNewer: newer.length > limit };
  }
  // around：每侧至多用得上 limit-1 条，各多取一条看那一侧还有没有
  const older = db.chatTextBefore(roomId, anchor, limit);
  const newer = db.chatTextAfter(roomId, anchor, limit);
  let takeOlder = Math.min(older.length, Math.floor((limit - 1) / 2));
  let takeNewer = Math.min(newer.length, limit - 1 - takeOlder);
  takeOlder = Math.min(older.length, limit - 1 - takeNewer);
  return {
    messages: [...older.slice(0, takeOlder).reverse(), anchor, ...newer.slice(0, takeNewer)],
    hasOlder: older.length > takeOlder,
    hasNewer: newer.length > takeNewer,
  };
}
