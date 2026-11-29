/**
 * 输入框草稿的存储（web）。键自 2026-09-01 起是 shared `composerDraftKey`（项目 × Chat
 * 标签页；默认页 = 裸 projectId，向后兼容存量条目）——本模块对键不透明，参数名沿用
 * projectId 只是历史命名。形状与 mobile 的 `state/ui.ts` 同源
 * （`getComposerDraft` / `setComposerDraft` / 空草稿即删条目），差别只在**外面套了
 * sessionStorage**。
 *
 * 为什么 web 需要落 storage 而 mobile 不需要（这不是抄漏了，是两端形状本就不同）：
 * mobile 的 Composer 常驻挂载，草稿放内存就够；而 web 的 `ChatPane` 是**三选一渲染**
 * （chat / preview / history），切到 preview 或 history 会把整个 `<section>` 连同
 * `<Composer>` 卸载 —— React state 当场销毁，纯内存 Map 也救不回来。所以这里必须有一个
 * 活在组件之外的存储。
 *
 * 为什么是 sessionStorage 而不是 localStorage（用户明确要求）：语义是「这次浏览期间别丢」——
 * 刷新页面还在、关掉标签页/重启浏览器就该消失。sessionStorage 恰好是这个语义，
 * 而且**天然按标签页隔离**，两个标签页各打各的草稿不会互相覆盖。
 *
 * storage 被禁（隐私模式 / 三方 cookie 策略）时**降级为纯内存**、绝不抛错 ——
 * 姿态与 `i18n.ts` 的 `persist()` 一致：存不下就存不下，本标签页内照常可用。
 */

export interface ComposerDraftState<A> {
  text: string;
  attachments: A[];
}

const KEY = "genkiai.composerDrafts";
const EMPTY_DRAFT: ComposerDraftState<never> = { text: "", attachments: [] };

/** 内存镜像：既是 storage 被禁时的唯一真相，也免去每次读都反序列化。 */
let drafts: Map<string, ComposerDraftState<unknown>> = new Map();
let hydrated = false;
/** 当前账号的标记（见 setDraftScope）。空串 = 尚未设定作用域。 */
let scopeTag = "";

/** 极短的非可逆摘要（FNV-1a）。**不把 token 原文写进 storage**，只需要能区分账号。 */
function tagOf(scope: string | null): string {
  if (!scope) return "";
  let h = 0x811c9dc5;
  for (let i = 0; i < scope.length; i++) {
    h ^= scope.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36);
}

/**
 * 把草稿绑定到**当前账号**（review #5 major）。
 *
 * 为什么必须有：`switchAccount()` 只是换掉 `genkiai.token` 然后 **`location.reload()`** ——
 * 同一个标签页、同一个 sessionStorage。草稿只按 projectId 存的话，A 账号在某个共享项目里
 * 打了一半的话，切到 B 账号刷新回来就原样出现在 B 眼前。那是**跨账号的内容泄漏**。
 *
 * 作用域值用 token（每个账号会话唯一、水合时就有、切账号必变），但**只存它的短摘要**，
 * 不把 token 原文写进 storage。作用域一变就丢掉内存镜像并按新标记重新水合 ——
 * 另一个账号的草稿既不会被读出来，也会在下次写入时被整体覆盖掉。
 */
export function setDraftScope(scope: string | null): void {
  const next = tagOf(scope);
  if (next === scopeTag) return;
  scopeTag = next;
  drafts = new Map();
  hydrated = false;
}

/** 附件元素的最小合法性：`AttachmentRef` 的两个必填字段都得是字符串。 */
function isAttachmentLike(a: unknown): boolean {
  return !!a && typeof a === "object" && typeof (a as { path?: unknown }).path === "string" && typeof (a as { name?: unknown }).name === "string";
}

/** 落盘形状：`{ s: <账号标记>, d: { projectId: draft } }`。标记对不上一律当作没有草稿。 */
function readStorage(): Map<string, ComposerDraftState<unknown>> {
  try {
    if (typeof sessionStorage === "undefined") return new Map();
    const raw = sessionStorage.getItem(KEY);
    if (!raw) return new Map();
    const blob = JSON.parse(raw) as { s?: string; d?: Record<string, ComposerDraftState<unknown>> };
    // 标记不匹配 = 别的账号（或旧格式裸 map）留下的 → 当作没有草稿，下次写入自然覆盖
    if (!blob || typeof blob !== "object" || blob.s !== scopeTag || !blob.d) return new Map();
    const map = new Map<string, ComposerDraftState<unknown>>();
    for (const [id, d] of Object.entries(blob.d)) {
      // 存量/被外部改坏的条目一律跳过，别让一条脏数据把整份草稿拖垮
      if (!d || typeof d.text !== "string" || !Array.isArray(d.attachments)) continue;
      // **元素也要洗**（review #6）：只校验"attachments 是数组"不够 —— 数组里混进
      // `null` / 数字 / 缺字段的对象，会原样水合进 Composer 的 state，随后
      // `mergeAttachmentsById` 读 `a.path` 当场抛、渲染读 `a.name` 也会炸。
      // 实测复现过：`[null, 42, {name:"缺path"}]` → `Cannot read properties of null`。
      // 按 `AttachmentRef` 的必填字段（path/name 均为 string）过一遍，坏的丢掉。
      const attachments = d.attachments.filter(isAttachmentLike);
      // 洗完什么都不剩且没有文字 → 整条跳过，别留空壳
      if (!d.text && attachments.length === 0) continue;
      map.set(id, { text: d.text, attachments });
    }
    return map;
  } catch {
    // 解析失败或 storage 被禁：当作没有草稿，纯内存继续跑
    return new Map();
  }
}

function writeStorage(): void {
  try {
    if (typeof sessionStorage === "undefined") return;
    if (drafts.size === 0) sessionStorage.removeItem(KEY);
    else sessionStorage.setItem(KEY, JSON.stringify({ s: scopeTag, d: Object.fromEntries(drafts) }));
  } catch {
    // 被禁就只留内存（本标签页内仍然有效）——与 i18n.ts 的 persist() 同姿态
  }
}

function ensureHydrated(): void {
  if (hydrated) return;
  hydrated = true;
  drafts = readStorage();
}

/** 取某项目的草稿（没有则空）。projectId 为空时一律给空草稿。 */
export function getComposerDraft<A>(projectId: string | null): ComposerDraftState<A> {
  ensureHydrated();
  if (!projectId) return EMPTY_DRAFT as ComposerDraftState<A>;
  return (drafts.get(projectId) as ComposerDraftState<A> | undefined) ?? (EMPTY_DRAFT as ComposerDraftState<A>);
}

/** 存某项目的草稿；空草稿直接删条目，别让退出的项目在 storage 里留壳。 */
export function setComposerDraft<A>(projectId: string | null, draft: ComposerDraftState<A>): void {
  ensureHydrated();
  if (!projectId) return;
  if (!draft.text && draft.attachments.length === 0) drafts.delete(projectId);
  else drafts.set(projectId, draft as ComposerDraftState<unknown>);
  writeStorage();
}

// ─── 外部追加的附件：写完必须**通知**当前挂载的 Composer（review #2 major）──────────
//
// 只把附件写进存档是不够的。真实序列：起上传 → 切走（组件卸载）→ **落地前又切回来**
// （新实例挂载，此刻存档里还没有这个附件）→ 上传到岸走 append 写进存档。这时：
//   ① 新实例的 local state 里没有它 → UI 上看不见 chip；
//   ② 在飞计数归零 → 发送键放行 → 用户发出一条**不含该附件**的消息；
//   ③ 更糟：用户随便再敲一个字，persist effect 就用本地的空数组把存档也覆盖掉。
// （①②③ 都在真浏览器里复现过。）
// 所以 append 必须是**可观察**的：写完广播 projectId，挂载中的 Composer 认领属于自己的那条。
const appendListeners = new Set<(projectId: string, attachment: unknown) => void>();

/** 订阅「有附件从组件外并进了某项目的存档」。**回调带上那一条附件本身**（review #4 major）：
 *  只给 projectId 的话，订阅方只能整份重读存档再比长度，而"等长但内容不同"就漏采纳了。 */
export function subscribeDraftAppend<A>(fn: (projectId: string, attachment: A) => void): () => void {
  appendListeners.add(fn as (projectId: string, attachment: unknown) => void);
  return () => void appendListeners.delete(fn as (projectId: string, attachment: unknown) => void);
}

/** 往某项目的存档草稿里追加一个附件（不碰它的文本），并广播出去。
 *  上传到岸时组件可能已卸载 / 已切到别的项目，那时没有 local state 可写，只能走这条路。 */
export function appendDraftAttachment<A>(projectId: string | null, attachment: A): void {
  if (!projectId) return;
  const d = getComposerDraft<A>(projectId);
  setComposerDraft<A>(projectId, { text: d.text, attachments: [...d.attachments, attachment] });
  for (const fn of appendListeners) fn(projectId, attachment);
}

// ─── 外部追加的文本（2026-09-16 · web 口述）：与附件同一条纪律 —— 写进存档并广播，挂载中的 Composer 认领 ────
const textListeners = new Set<(draftKey: string, text: string) => void>();

/** 订阅「有一段文本从组件外并进了某草稿」（口述转写到岸时 Composer 可能已卸载 / 已切页）。 */
export function subscribeDraftText(fn: (draftKey: string, text: string) => void): () => void {
  textListeners.add(fn);
  return () => void textListeners.delete(fn);
}

/** 把一段文本接到某草稿的文本末尾（已有文字就隔一个空格），并广播出去。 */
export function appendDraftText<A>(draftKey: string | null, text: string): void {
  if (!draftKey || !text) return;
  const d = getComposerDraft<A>(draftKey);
  setComposerDraft<A>(draftKey, { text: joinDraftText(d.text, text), attachments: d.attachments });
  for (const fn of textListeners) fn(draftKey, text);
}

/** 追加规则单点：空 ⇒ 原文；否则去掉尾空白后隔一个空格。 */
export function joinDraftText(prev: string, text: string): string {
  return prev.trim() ? `${prev.trimEnd()} ${text}` : text;
}

/** 按**稳定标识**合并两份附件列表：保留 `prev` 的顺序，把 `stored` 里 prev 没有的补在后面。
 *
 *  为什么不能比长度（review #4 major）：`prev` 与 `stored` 完全可能**等长但内容不同** ——
 *  本地刚拖进来一个 F2（还没落盘），此刻旧的在飞上传 F1 到岸、读到的存档还是旧的，
 *  于是写成 `[F1]`；本地是 `[F2]`。两边都是 1，比长度就判"没变化"，F1 当场丢失，
 *  紧接着的 persist 还会用 `[F2]` 把存档里的 F1 也覆盖掉。
 *  用 `path`（服务端 upload 返回的唯一路径）做标识，两边都留得住。 */
export function mergeAttachmentsById<A extends { path: string }>(prev: A[], stored: A[]): A[] {
  const seen = new Set(prev.map((a) => a.path));
  const extra = stored.filter((a) => !seen.has(a.path));
  return extra.length === 0 ? prev : [...prev, ...extra];
}

// ─── 在飞上传态（计数 + 字节进度）已于 2026-09-12 直改㉗ 搬进 shared `upload-queue` ───────────
//
// 它仍然活在组件外（Composer 会被三选一渲染卸载，T8 的「还有附件在传，先别发」闸门不能跟着归零），
// 只是两端现在共用一份：按项目分桶、逐个顺序传、失败行带重试 / 取消、失败行也算「上传中」。
// 本模块不再持有第二份真相 —— 别把 bumpUploadCount / setUploadProgress 加回来。
