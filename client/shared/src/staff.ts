/**
 * 席位（Assistant）的**跨端纯判据**（T155 起）。
 *
 * 2026-09-07 Ethan 拍板：**共享 Staff 整体退役**，席位只剩每人自己的 Assistant（此前叫 Aide）。
 * 从前这里的 `isStaffAdmin`（谁能建/管共享席位）随之删除 —— Assistant 只有主人自己能建/管/删，
 * 判据就是下面的 `isMyAide`。内部标识（`staff:<id>` 房间键、`staffs` 表、`ownerUserId`）不改名，
 * 改的是产品面：页签 / 弹窗 / 提示词一律叫 Assistant。
 */

import { peerSuggestionOf } from "./types.js";
import type { PluginsInfo, Staff } from "./types.js";
import type { StaffInfo } from "./protocol.js";

// ─── Assistant（化繁为简 P1 起的 Aide，2026-09-07 改名 Assistant）──────────────
// 每个用户自动拥有一个私人助理席位（staffs.owner_user_id 非空的那种）。

/** 默认 Assistant 席位的展示名（服务端建席与客户端分段共用同一字面量）。
 *  2026-08-30 Meng 拍板改 "Jarvis"：bot 名与页签同名，用户会混淆。 */
export const AIDE_NAME = "Jarvis";
/** 改名前的旧默认名——服务端 ensureAide 用它识别"没被用户改过名的默认 bot"做一次性迁移。 */
export const LEGACY_AIDE_NAME = "Aide";
/** 这条席位是不是「我的 Assistant」。帧层已按连接过滤（别人的席位根本不下发），
 *  这里只是把「有 owner 标记」翻译成语义判据，双端渲染共用。 */
export function isMyAide(staff: { ownerUserId?: string | null }, userId: string | null | undefined): boolean {
  return !!staff.ownerUserId && staff.ownerUserId === userId;
}

/** 2026-09-11 Ethan（直改⑳）· 这只席位是不是**共享给了 team**（`teamIds` 非空）。私人 = 空 / 缺省。
 *  双端 rail 行名字后面的 team 小标志、欢迎语的措辞、以及「谁能配置」都从这一枚判读。 */
export function isStaffShared(staff: { teamIds?: string[] | null }): boolean {
  return Array.isArray(staff.teamIds) && staff.teamIds.length > 0;
}

/** 2026-09-11（直改⑳）· 这只席位对某人可见 = 他是主人，或他所在的某个 team 在席位的共享名单里。
 *  服务端帧装配（`assembleStaffInfosFor`）与房间准入（`canAccess`）、客户端列表过滤共用这一枚 ——
 *  `myTeamIds` 是读者所属 team 的 id 集合（服务端从库里取，客户端从 teams store 取；服务端已过滤过，
 *  客户端这一遍只是让夹具 / 旧帧同样按语义走）。 */
export function canSeeStaff(staff: { ownerUserId?: string | null; teamIds?: string[] | null }, userId: string | null | undefined, myTeamIds: Iterable<string>): boolean {
  if (isMyAide(staff, userId)) return true;
  if (!staff.ownerUserId) return true; // 迁移前瞬时的无主席位：旧语义（全员可见）
  if (!isStaffShared(staff)) return false;
  const mine = myTeamIds instanceof Set ? (myTeamIds as Set<string>) : new Set(myTeamIds);
  return staff.teamIds!.some((id) => mine.has(id));
}

// ─── 插件（Mail / iPhone）─────────────────────────────────────────────────────
// 插件属于成员，不属于某一只 Assistant。iPhone 插件的那条远程连接有自己的房间 id。

/** 成员的 iPhone 插件房间 id 的前缀。 */
export const IPHONE_ROOM_PREFIX = "iphone:";

/** 成员的 iPhone 插件房间 id：远程协助的存储、`/api/projects/<room>/remote-assist/*` 与 `/ws/phoneview?room=` 都用它当项目 id。 */
export function iphoneRoomOf(userId: string): string {
  return IPHONE_ROOM_PREFIX + userId;
}

/** 从房间 id 里取出成员的 id；不是 iPhone 插件房间 ⇒ null。 */
export function parseIphoneRoom(room: string): string | null {
  if (typeof room !== "string" || !room.startsWith(IPHONE_ROOM_PREFIX)) return null;
  const userId = room.slice(IPHONE_ROOM_PREFIX.length);
  return userId ? userId : null;
}

/** 这只 Assistant 用不用得了主人的 iPhone 插件（服务端的席位准入、提示词、接管卡与客户端的手机键同一个判据）：
 *  有主人、此刻没有共享、也从没共享过（`everShared`：收回成私人也不恢复）。 */
export function iphoneAllowedFor(staff: Pick<Staff, "ownerUserId" | "teamIds" | "everShared">): boolean {
  return !!staff.ownerUserId && !isStaffShared(staff) && !staff.everShared;
}

/** 看的人能不能在这只 Assistant 的房间里打开手机画面、看到手机键：他是主人、这只用得了 iPhone 插件（`iphoneAllowedFor`）、
 *  他的 iPhone 插件里有一台已配对的主机（在线、离线或在等他批准重新接入）。服务端每个请求照样再查，这里只管界面给不给入口。 */
export function canUseIphoneIn(staff: Pick<Staff, "ownerUserId" | "teamIds" | "everShared">, viewerId: string | null | undefined, plugins: PluginsInfo | null | undefined): boolean {
  if (!isMyAide(staff, viewerId) || !iphoneAllowedFor(staff)) return false;
  const host = plugins?.iphone?.host;
  return host === "awaiting" || host === "online" || host === "offline";
}

/** T338 · 一只 Assistant 最后一次活动的时刻：最后一条消息（staff 帧 `runtime.lastMessage`，服务端权威）⇒ 本机已知的最后一条
 *  （`localLastAt`：老服务端 / 服务端改完还没重启时的兜底，调用方从 `localLastMessage` 取）⇒ 最近一次回复 ⇒ **创建那一刻**。
 *  最后这一档就是 Ethan 2026-10-31 说的「创建的时候也要给一个时间戳（虽然消息不存在）」：刚建、还没聊过的 Assistant 按创建时刻算，
 *  所以排在聊过但更早的那些前面，而不是沉到列表底部。 */
export function staffLastActivityAt(sf: Pick<StaffInfo, "createdAt" | "runtime">, localLastAt?: number): number {
  return sf.runtime?.lastMessage?.at ?? localLastAt ?? sf.runtime?.lastChatReplyAt ?? sf.createdAt;
}

/** T338 · Assistant 列表的唯一排序（iOS Asst 列表与 web Assistant 页签同一份，Ethan 2026-10-31「web 也一起改」）：
 *  置顶在前 → 最后活动从新到旧（{@link staffLastActivityAt}）→ 创建从新到旧。`lastAt` 让调用方接上本机兜底。 */
export function compareStaffByRecent<T extends Pick<StaffInfo, "createdAt" | "runtime" | "pinned">>(a: T, b: T, lastAt: (sf: T) => number = (sf) => staffLastActivityAt(sf)): number {
  return (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || lastAt(b) - lastAt(a) || b.createdAt - a.createdAt;
}

/** 2026-11-09 Ethan · iOS Assistant 页顶部的置顶格：从**已按 {@link compareStaffByRecent} 排好**的列表里分出前 `max` 只置顶的 ——
 *  按置顶先后（`pinnedAt` 小的在前，缺省按 0；平手按创建从旧到新、再按 id）。其余原序留在 `rest`；超出 `max` 的置顶也在 `rest`
 *  （比较器本就把置顶排在前面，它们自然在 `rest` 的最前）。 */
export function splitPinnedStaff<T extends Pick<StaffInfo, "id" | "createdAt" | "pinned" | "pinnedAt">>(sorted: readonly T[], max = 3): { top: T[]; rest: T[] } {
  const top = sorted
    .filter((sf) => sf.pinned)
    .sort((a, b) => (a.pinnedAt ?? 0) - (b.pinnedAt ?? 0) || a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(0, Math.max(0, max));
  const taken = new Set(top);
  return { top, rest: sorted.filter((sf) => !taken.has(sf)) };
}

/** 八调五批 · AI 作者判定（对话助手 or staff/Aide 席位）——渲染层"AI 面孔"（markdown、
 *  交织 parts、草稿替换、头衔行）的唯一口径。staff 发言的 authorId 是 `staff:<id>`
 *  命名空间（服务端 postStaffMessage），此前各端钉死 `=== "assistant"`，席位回复被当成
 *  人类消息渲染 —— 三个聊天面孔不一致的根源。 */
export function isAiAuthorId(authorId: string): boolean {
  return authorId === "assistant" || authorId.startsWith("staff:");
}

/** 聊天面孔：`ai` = 整宽 AI 行；`peer` / `human` = 气泡。 */
export type ChatFace = "ai" | "peer" | "human";

/** T335 · 两端选消息行形态的唯一口径（web MessageList / iOS MessageBubble）。同域建议的作者虽是 `assistant`，
 *  却是另一个项目发来的话 ⇒ `peer`：画成「对方」气泡，meta 行「<来源项目名> Project · 时间」（Ethan 2026-10-31）。
 *  只看 `isAiAuthorId` 会把它画成无发言人、无时间的 AI 行。 */
export function chatFaceOf(m: { authorId: string; meta?: Record<string, unknown> | null }): ChatFace {
  if (peerSuggestionOf(m)) return "peer";
  return isAiAuthorId(m.authorId) ? "ai" : "human";
}

/** Assistant 房间空态欢迎词 —— 全界面唯一的双语句子，按用户的 Output Lang 渲染。
 *  句子带上席位**实际名字**——Assistant 可自建多只、可改名，写死任何名字都会在非默认席位上撒谎。
 *  2026-09-07：顺带说清它会在聊出开发需求时引导建项。web 经 i18n 只做转发；iOS 直取这里。
 *  2026-09-24 Ethan（直改）· 这是席位房的「首页」：**按行**给出（首行 = 自我介绍，其后 = 怎么用），两端各自
 *  把首行当标题、余行当副题排版；中文「我是」与名字之间不留空格（英文 "I'm Zoe" 的空格是语法，保留）。
 *  2026-09-28 Ethan（直改）· 专属席位副题精简成一句短话，意思不变。
 *  2026-10-03 Ethan（直改）· 不再带「Assistant 目录与个人浏览器在工作机上、Space 所有者能看到」那句提示（两端设置页同样去掉）。 */
export function aideWelcomeLines(name: string, lang: "en" | "zh-CN", shared = false): string[] {
  // 2026-09-11（直改⑳）· 共享席位的房间不是「仅你可见」：措辞改成 team 共用，别对着一屋子人撒谎。
  const lines = shared
    ? lang === "zh-CN"
      ? [`我是${name}，主人把我共享给了 team，这个房间里的成员都能看到对话。`, "有事直接说。"]
      : [`I'm ${name}. My owner shares me with the team, so everyone in this room sees the conversation.`, "Just talk to me."]
    : lang === "zh-CN"
      ? [`我是${name}，你的专属助理，仅你可见。`, "有事直接说，开发需求我帮你转成项目。"]
      : [`I'm ${name}, your personal assistant — only you can see me.`, "Just talk to me; I'll turn dev work into a project."];
  return lines;
}

/** 2026-10-22 Ethan · Assistant 列表第二行用的消息摘要：去 markdown 记号（代码块 / 行内码 / 图片 / 链接 / 标题 / 引用 / 列表 / 强调）、
 *  压空白、截 140 字；正文为空而带附件 ⇒ 「Sent a file」。服务端装 staff 帧时调（`runtime.lastMessage.text`），两端都可复用。 */
export function messagePreview(text: string, hasAttachment: boolean): string {
  const t = (text ?? "")
    .replace(/```[\s\S]*?```/g, " [code] ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " [image] ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^[\s>#*\-+]+/gm, "")
    .replace(/[*_~]{1,3}/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (t) return t.length > 140 ? `${t.slice(0, 140)}…` : t;
  return hasAttachment ? "Sent a file" : "";
}
