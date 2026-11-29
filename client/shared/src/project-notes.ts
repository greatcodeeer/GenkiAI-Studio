/**
 * Notepad（Issue 第一个子 tab · T258，Ethan 2026-09-20）的**唯一判据** —— 零 import 纯函数，
 * 服务端与双端共用。
 *
 * 这个模块存在的理由与 `project-list.ts` 头上记的那条教训同一件事：同一套「便签怎么排、
 * 文本裁到多长、输入框画几行」如果在 server / web / iOS 各写一份，迟早漂成三份。这里的
 * 每条判据都**只写一次**：
 *  - 归属：便签挂**项目**（Ethan 拍板 Q1-A：项目内全员共享一份，谁最后改的署谁的名）。
 *  - 排序：按**创建时刻倒序**（新的在上）。刻意**不**按更新时刻排 —— 否则别人在另一台设备上
 *    改一条旧便签，你屏幕上的列表会当场重排，正在打的那条跳走。
 *  - 尺寸：输入框最少 3 行、最多 10 行，超过之后在框内滚动（Ethan 拍板 Q2）。行数按**实际显示的行**算
 *    （自动折行也算一行，Ethan 2026-09-21）：两端各自量出内容高度 ÷ 行高，再交给 `clampNoteRows`。
 */

/** 一条便签的上限（code point 计，防 emoji 劈半）。超出即裁剪，不静默丢弃整条。 */
export const NOTE_TEXT_MAX = 4000;
/** 一个项目最多存多少条便签 —— 便签是「临时」的，不做分页也不做归档。 */
export const NOTES_MAX = 50;
/** 输入框的行数区间（Ethan 2026-09-20：默认 3 行、最大 10 行，再多就滚动）。 */
export const NOTE_MIN_ROWS = 3;
export const NOTE_MAX_ROWS = 10;

/** 便签主体（服务端为唯一事实源；`updatedBy*` 是**最后改的人**，卡片左上角署的就是它）。 */
export interface ProjectNote {
  id: string;
  projectId: string;
  text: string;
  createdBy: string;
  createdByName: string;
  createdAt: number;
  /** 最后一次改动的人与时刻 —— 卡片左上「记录人」/ 右上「更新时间」。 */
  updatedBy: string;
  updatedByName: string;
  updatedAt: number;
}

/** 文本归一化：非字符串 ⇒ 空串；统一换行符；裁到 `NOTE_TEXT_MAX` 个 code point。
 *  **不 trim** —— 便签正在被人一边打字一边同步，把尾部空格吃掉会把光标行搅乱。 */
export function normalizeNoteText(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const unified = raw.replace(/\r\n?/g, "\n");
  const points = [...unified];
  return points.length > NOTE_TEXT_MAX ? points.slice(0, NOTE_TEXT_MAX).join("") : unified;
}

/** 列表次序：新建的在上（创建时刻倒序，同刻按 id 稳定）。**排序依据刻意不是 updatedAt**，见文件头。 */
export function sortNotes<T extends { id: string; createdAt: number }>(notes: readonly T[]): T[] {
  return [...notes].sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
}

/** 行数夹在 [3, 10]（唯一出处）：两端把量到的显示行数交进来，再乘以自己的行高。 */
export function clampNoteRows(rows: number): number {
  return Math.min(NOTE_MAX_ROWS, Math.max(NOTE_MIN_ROWS, Number.isFinite(rows) ? Math.round(rows) : 0));
}

/** 还量不到显示高度时（首帧 / 无布局环境）的兜底估计：只数硬换行 —— 自动折行它看不见，
 *  所以两端拿到真实内容高度之后要用 `clampNoteRows` 覆盖它，不能只靠这个数。 */
export function noteRows(text: string): number {
  return clampNoteRows(text ? text.split("\n").length : 0);
}

/** 这一条本地是否**正在被改**（有未保存的编辑）：远端来的新文本不许盖掉它（Ethan 拍板 Q3-A）。
 *  `drafts` 是「便签 id → 本地缓冲」，只在用户动过、还没收到回执的那条上有值。 */
export function mergeNotes(incoming: readonly ProjectNote[], drafts: ReadonlyMap<string, string>): ProjectNote[] {
  return sortNotes(incoming).map((n) => {
    const draft = drafts.get(n.id);
    return draft === undefined || draft === n.text ? n : { ...n, text: draft };
  });
}

/** 已经落地的草稿要**退场**：远端回声与本地缓冲一字不差（自己那次保存转了一圈回来），
 *  或这条便签已经不在了（别人删了）—— 两种情况下继续留着草稿，只会让这条永远跟不上权威面。
 *  返回的 Map 与入参等值时返回**原对象**，省掉一次无谓的 re-render。 */
export function settledDrafts(incoming: readonly ProjectNote[], drafts: ReadonlyMap<string, string>): ReadonlyMap<string, string> {
  if (drafts.size === 0) return drafts;
  const byId = new Map(incoming.map((n) => [n.id, n.text]));
  const next = new Map<string, string>();
  for (const [id, text] of drafts) {
    const authoritative = byId.get(id);
    if (authoritative !== undefined && authoritative !== text) next.set(id, text);
  }
  return next.size === drafts.size ? drafts : next;
}

/** 更新时间的短形态（两端同一句）：今天只给时:分，更早给「月/日 时:分」。 */
export function noteStamp(at: number, now: number = Date.now()): string {
  const d = new Date(at);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const today = new Date(now);
  const sameDay = d.getFullYear() === today.getFullYear() && d.getMonth() === today.getMonth() && d.getDate() === today.getDate();
  return sameDay ? `${hh}:${mm}` : `${d.getMonth() + 1}/${String(d.getDate()).padStart(2, "0")} ${hh}:${mm}`;
}
