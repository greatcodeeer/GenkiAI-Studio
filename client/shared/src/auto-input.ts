/**
 * **Auto-Input —— 输入框里的 `@` 预设词语**（2026-09-17 Ethan 拍板，直改不入队）。
 *
 * 从前 `@` 是「@ 人物」：Composer 弹成员候选、回填 `@Name `（shared `MENTION_TOKEN` / `mentionCandidateNames`，
 * 两端各一份 popup）。Ethan：**输入框的 @ 指令完全去除人物**，改成**预设词语输入** ——
 *   · 敲 `@` ⇒ 输入框上方弹一张可滑动的预设列表：最上方一行是标题 **Auto-Input**、右边一颗设置键；列表最多**显示** 5 行，
 *     多出来的滑动看；
 *   · 继续敲 `@5` ⇒ 列表只剩**包含** `5` 的预设（`12345` / `56789` 留下，`哈哈哈哈嘻嘻` 不含 5 ⇒ 去掉）；
 *   · 点选一条 ⇒ 预设正文**填到光标处**、`@` 与其后已敲的过滤串一并去掉；
 *   · 设置键 ⇒ 进入全屏的预设列表（iOS `AutoInputSheet` / web `AutoInputSettings`），可添加、删除。
 *
 * 这里是**两端共用的那一份**：token 判据、过滤、回填、以及预设列表本身（内存 + 服务端同步 + 本机缓存）。
 * 渲染侧的 `@Name` 高亮（`splitMentions`）与服务端「有人 @ 你」的推送**不在本批**——它们看的是消息正文，
 * 手工敲出的 `@Ethan Meng` 照旧高亮 / 照旧推送；只是输入框不再帮你补人名。
 *
 * ## 存储口径（2026-09-17 第二版：跟人走，跨设备 / 跨 Space 同步）
 * 首版存在设备本地、按 Studio 的 userId 分键 —— Ethan：「这个 @ 的文本要跟着登录人从而在不同设备之间同步，而不是跟着 space 走」
 * （iPhone 上换一个 Space 就换一份、web 与 iPhone 各存各的）。现在：
 *   · **服务端是正本**：`GET|PUT /api/me/auto-input` → Studio 转平台 `/user/autoinput`，分桶键按邮箱（与语音额度同一把键）⇒
 *     同一个人在主站与任意 Space、任意设备看到同一份；Studio 没有平台通道时落它自己的 kv（至少同一 Studio 内同步）；
 *   · **读回来之前拒绝增删**、切账号先清空可见快照、在途读作废、登出清空、读失败不当空列表（沿用 audit @ 0199111f #1 F1 /
 *     @ 45ef9f61 #1 F1 的纪律）；读失败时若本机缓存里有这个人的上一份 ⇒ **只读显示**（能选、不能改）；
 *   · 增删**先在本地套上**（乐观），排队交服务端整份替换（带 `baseVersion`）；服务端说 conflict（另一台设备先写了）⇒ 拿它的当前值
 *     把在途的那几步重新套上再交一次；交不上去 ⇒ 退回服务端已确认的那份并吐司，不让人以为存上了；
 *   · 弹层打开 / 设置页打开时刷新一次（≥ 3 s 间隔），别的设备改了的下一次敲 `@` 就能看到，不做实时推送。
 * 探针 / `initStudio` 之前没有存储 ⇒ 纯内存模式，不分用户、增删照常、不上服务端。
 */
import { useEffect, useSyncExternalStore } from "react";
import type { AutoInputWire } from "./api.js";
import { api, kvStorage, useAuthStore, useToastStore, type KVStorage } from "./stores.js";

/** 列表标题（Ethan 原话，两端两种语言都用这个词）。 */
export const AUTO_INPUT_TITLE = "Auto-Input";
/** 弹出列表最多**显示**的行数——超过的滑动看，不截断候选。 */
export const AUTO_INPUT_MAX_VISIBLE = 5;
/** 单条预设的字符上限 / 列表条数上限（防手滑贴进一整篇文章 / 无限增长；与服务端同值）。 */
export const AUTO_INPUT_MAX_LEN = 2000;
export const AUTO_INPUT_MAX_ITEMS = 200;
/** 弹层 / 设置页打开时向服务端刷新的最小间隔。 */
export const AUTO_INPUT_REFRESH_MIN_MS = 3000;

/**
 * 输入侧：光标前是否正好停在一个 `@token` 上。`@` 前必须是行首或空白（邮箱 `a@b.com` 的 `@` 前是用户名字符 ⇒ 不触发），
 * token = `@` 之后连续的**非空白**（过滤串里不会有空格：敲了空格就是「不在挑预设」）。
 * **无 `g`/`y`**，`exec` / `replace` 不吃 lastIndex，两端共用同一个实例是安全的。
 */
export const AUTO_INPUT_TOKEN = /(?:^|\s)@(\S*)$/;

/** 光标处的过滤串：不在 `@token` 上 ⇒ null；刚敲完 `@` ⇒ `""`。 */
export function autoInputQueryAt(text: string, caret: number): string | null {
  const m = AUTO_INPUT_TOKEN.exec(text.slice(0, Math.max(0, caret)));
  return m ? (m[1] ?? "") : null;
}

/** 过滤：预设**包含**过滤串（不分大小写、首尾空白不算）；空串 = 全部，顺序 = 列表顺序。 */
export function filterAutoInputs(presets: readonly string[], query: string): string[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...presets];
  return presets.filter((p) => p.toLowerCase().includes(q));
}

/**
 * 回填：把光标前的 `@query` 整段换成预设正文（`@` 去掉），光标落在正文之后；光标之后的文本原样保留。
 * 光标前不是 `@token` ⇒ null（调用方什么都别动）。
 */
export function applyAutoInput(text: string, caret: number, preset: string): { text: string; caret: number } | null {
  const head = text.slice(0, Math.max(0, caret));
  const m = AUTO_INPUT_TOKEN.exec(head);
  if (!m) return null;
  // m[0] 可能带着 `@` 前面那个空白字符（`(?:^|\s)`）——空白要留下，只换 `@…` 这一段
  const at = head.length - m[0].length + (m[0].startsWith("@") ? 0 : 1);
  const nextHead = head.slice(0, at) + preset;
  return { text: nextHead + text.slice(head.length), caret: nextHead.length };
}

// ─── 预设列表（内存态 + 服务端同步 + 本机缓存）─────────────────────────────────

/** 服务端那一份的读写面（生产 = Studio `/api/me/auto-input`；冒烟注入假的）。 */
export interface AutoInputRemote {
  load(): Promise<{ items: readonly string[]; version: number }>;
  save(items: readonly string[], baseVersion: number): Promise<{ ok: true; items: readonly string[]; version: number } | { ok: false; conflict: true; items: readonly string[]; version: number }>;
}

/** 在途的一步：增 = 不在就追加；删 = 按**值**删（下标在别的设备改过之后就不可靠了）。 */
type AutoInputOp = { kind: "add"; value: string } | { kind: "remove"; value: string };

const CACHE_PREFIX = "genkiai.autoInput";
const EMPTY: readonly string[] = Object.freeze([]);
/** 服务端已确认的列表 + 版本。 */
let committed: readonly string[] = EMPTY;
let version = 0;
/** 已在本地套上、还没被服务端确认的操作（按顺序）。 */
let pending: AutoInputOp[] = [];
/** 可见列表 = applyOps(committed, pending)；纯内存模式下就是列表本身。 */
let presets: readonly string[] = EMPTY;
/** **已从服务端读回来**的用户（可增删）；null = 还没按用户载入 / 已清空。 */
let loadedFor: string | null = null;
/** 只从本机缓存显示的用户（服务端读不到时的只读兜底）。 */
let cachedFor: string | null = null;
/** 在途读的序号：用户一变就 +1，晚到的读结果按序号作废。 */
let loadSeq = 0;
let lastRefreshAt = 0;
let syncing: Promise<void> | null = null;
/** 冒烟注入（undefined = 生产：`kvStorage()` 在场时用 Studio API；null = 纯内存）。 */
let remoteOverride: AutoInputRemote | null | undefined;
let cacheOverride: KVStorage | null | undefined;
const listeners = new Set<() => void>();

function emit(): void {
  for (const l of listeners) l();
}

function parseItems(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const v of raw) {
    if (typeof v !== "string") continue;
    const t = v.trim();
    if (t && t.length <= AUTO_INPUT_MAX_LEN && !out.includes(t)) out.push(t);
    if (out.length >= AUTO_INPUT_MAX_ITEMS) break;
  }
  return out;
}

function wireToDoc(r: AutoInputWire): { items: string[]; version: number } {
  return { items: parseItems(r.items), version: Number.isFinite(r.version) ? Math.max(0, Math.floor(r.version)) : 0 };
}

const studioRemote: AutoInputRemote = {
  async load() {
    return wireToDoc(await api.getAutoInput());
  },
  async save(items, baseVersion) {
    const r = await api.putAutoInput(items, baseVersion);
    const doc = wireToDoc(r);
    return r.ok === false || r.conflict === true ? { ok: false, conflict: true, ...doc } : { ok: true, ...doc };
  },
};

function remoteOf(): AutoInputRemote | null {
  if (remoteOverride !== undefined) return remoteOverride;
  return kvStorage() ? studioRemote : null;
}

function cacheOf(): KVStorage | null {
  return cacheOverride !== undefined ? cacheOverride : kvStorage();
}

function currentUserId(): string | null {
  return useAuthStore.getState().user?.id ?? null;
}

function cacheKeyOf(userId: string): string {
  return `${CACHE_PREFIX}:${userId}`;
}

async function cacheRead(userId: string): Promise<{ items: string[]; version: number } | null> {
  const store = cacheOf();
  if (!store) return null;
  try {
    const raw = await store.get(cacheKeyOf(userId));
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    // 首版缓存是裸数组（本设备落盘那一代）：照样能显示
    if (Array.isArray(parsed)) return { items: parseItems(parsed), version: 0 };
    if (parsed && typeof parsed === "object") return wireToDoc(parsed as AutoInputWire);
    return null;
  } catch {
    return null;
  }
}

function cacheWrite(userId: string, doc: { items: readonly string[]; version: number }): void {
  const store = cacheOf();
  if (!store) return;
  store.set(cacheKeyOf(userId), JSON.stringify({ items: [...doc.items], version: doc.version })).catch(() => {
    /* 配额 / 私隐模式写失败：缓存只是兜底 */
  });
}

function applyOps(base: readonly string[], ops: readonly AutoInputOp[]): readonly string[] {
  let out = [...base];
  for (const op of ops) {
    if (op.kind === "add") {
      if (!out.includes(op.value) && out.length < AUTO_INPUT_MAX_ITEMS) out.push(op.value);
    } else {
      out = out.filter((v) => v !== op.value);
    }
  }
  return out;
}

function resetState(): void {
  committed = EMPTY;
  version = 0;
  pending = [];
  presets = EMPTY;
  loadedFor = null;
  cachedFor = null;
  loadSeq += 1;
  lastRefreshAt = 0;
}

/** 此刻能不能增删：无服务端 = 纯内存随便改；有 ⇒ 必须已登录且**这个人的**列表已经从服务端读回来。 */
function mutable(): boolean {
  if (!remoteOf()) return true;
  const userId = currentUserId();
  return userId !== null && loadedFor === userId;
}

/** 当前用户的预设列表（只读快照；`useSyncExternalStore` 的 getSnapshot）。有服务端时只暴露**这个人的**那份（读回来的，或缓存只读的），否则空。 */
export function autoInputPresets(): readonly string[] {
  if (!remoteOf()) return presets;
  const userId = currentUserId();
  return userId !== null && (loadedFor === userId || cachedFor === userId) ? presets : EMPTY;
}

/** 列表此刻是不是「只从缓存显示、改不了」（服务端读不到）。设置页据此给提示。 */
export function autoInputReadOnly(): boolean {
  if (!remoteOf()) return false;
  const userId = currentUserId();
  return userId !== null && loadedFor !== userId && cachedFor === userId;
}

export function subscribeAutoInput(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

/**
 * 按当前用户从服务端载入列表。无服务端 ⇒ 纯内存不动；登出 ⇒ 清空；已是这个人的且不强制 ⇒ 不动；
 * 换人 ⇒ 先清掉可见快照、作废在途的读与写，再读他的（读回来之前若本机缓存有他上一份 ⇒ 先只读显示）；读回来时人又变了 ⇒ 丢弃。
 * **读失败 ≠ 没存过**：不提交（`loadedFor` 留 null ⇒ 拒绝增删），缓存有就只读显示，下一次调用自然重试；只有读成功才提交。
 * `force` = 同一个人再读一次（弹层 / 设置页打开时）：读的期间可见列表不清空；有在途的写就不读（别拿旧读数盖掉刚改的）。
 */
export async function ensureAutoInputLoaded(force = false): Promise<void> {
  const remote = remoteOf();
  if (!remote) return;
  const userId = currentUserId();
  if (!userId) {
    if (loadedFor !== null || cachedFor !== null || presets !== EMPTY || pending.length) {
      resetState();
      emit();
    }
    return;
  }
  if (loadedFor === userId && (!force || pending.length > 0)) return;
  if (loadedFor !== userId) {
    // 换人：可见快照先清空（B 不能看到 A 的），在途的读写作废。同一个人的缓存只读显示（读失败后重试）不算换人，不清。
    const foreign = (loadedFor !== null && loadedFor !== userId) || (cachedFor !== null && cachedFor !== userId) || (loadedFor === null && cachedFor === null && (presets !== EMPTY || pending.length > 0));
    if (foreign) {
      resetState();
      emit();
    }
  }
  const seq = ++loadSeq;
  const loading = remote.load();
  loading.catch(() => {
    /* 下面按序号处理 */
  });
  if (loadedFor !== userId && cachedFor !== userId) {
    const cached = await cacheRead(userId);
    if (seq !== loadSeq || currentUserId() !== userId) return;
    if (cached && loadedFor !== userId) {
      presets = cached.items;
      cachedFor = userId;
      emit();
    }
  }
  let doc: { items: readonly string[]; version: number };
  try {
    doc = await loading;
  } catch {
    // 读失败：不提交（快照要么空、要么缓存只读），别把「读不到」当成「空列表」写回去覆盖存过的
    return;
  }
  if (seq !== loadSeq || currentUserId() !== userId) return;
  if (pending.length > 0) return; // 读的期间有人改了（只可能是同人强制刷新）：以写的回执为准
  committed = parseItems([...doc.items]);
  version = doc.version;
  presets = committed;
  loadedFor = userId;
  cachedFor = null;
  emit();
  cacheWrite(userId, { items: committed, version });
}

/** 弹层 / 设置页打开时：同一个人再向服务端读一次（≥ 3 s 间隔），别的设备改过的这次就能看到。 */
export function refreshAutoInput(): void {
  if (!remoteOf()) return;
  const now = Date.now();
  if (now - lastRefreshAt < AUTO_INPUT_REFRESH_MIN_MS) return;
  lastRefreshAt = now;
  void ensureAutoInputLoaded(true);
}

function syncFailed(message: string): void {
  pending = [];
  presets = committed;
  emit();
  try {
    useToastStore.getState().push({ tone: "error", text: `Auto-Input: ${message}` });
  } catch {
    /* 探针 / 无 UI */
  }
}

/** 把在途的操作交上去：整份替换 + baseVersion；conflict ⇒ 拿服务端当前值把在途那几步重新套上再交一次；两次都不成 ⇒ 退回已确认的那份。 */
async function runSync(): Promise<void> {
  const remote = remoteOf();
  const userId = currentUserId();
  if (!remote || !userId || loadedFor !== userId || pending.length === 0) return;
  const seq = loadSeq;
  const ops = pending.slice();
  let base = committed;
  let baseVersion = version;
  for (let attempt = 0; attempt < 2; attempt++) {
    const items = applyOps(base, ops);
    let r: Awaited<ReturnType<AutoInputRemote["save"]>>;
    try {
      r = await remote.save(items, baseVersion);
    } catch (err) {
      if (seq !== loadSeq || currentUserId() !== userId) return;
      syncFailed(err instanceof Error && err.message ? err.message : "could not save the presets");
      return;
    }
    if (seq !== loadSeq || currentUserId() !== userId) return;
    if (r.ok) {
      committed = parseItems([...r.items]);
      version = r.version;
      pending = pending.slice(ops.length);
      presets = applyOps(committed, pending);
      emit();
      cacheWrite(userId, { items: committed, version });
      return;
    }
    // 另一台设备先写了：以它的为底，把我们这几步重新套上
    base = parseItems([...r.items]);
    baseVersion = r.version;
  }
  syncFailed("the presets changed on another device; reopen and try again");
}

function scheduleSync(): void {
  if (syncing) return;
  syncing = runSync().finally(() => {
    syncing = null;
    if (pending.length > 0 && mutable()) scheduleSync();
  });
}

function apply(op: AutoInputOp): void {
  if (!remoteOf()) {
    presets = applyOps(presets, [op]);
    emit();
    return;
  }
  pending.push(op);
  presets = applyOps(committed, pending);
  emit();
  scheduleSync();
}

/** 添加一条（首尾空白剪掉；空串 / 重复 / 超长 / 超量 / 列表还没读回来 ⇒ false 且不改）。 */
export function addAutoInputPreset(text: string): boolean {
  const v = text.trim();
  if (!v || v.length > AUTO_INPUT_MAX_LEN || !mutable() || presets.includes(v) || presets.length >= AUTO_INPUT_MAX_ITEMS) return false;
  apply({ kind: "add", value: v });
  return true;
}

/** 按下标删除一条（越界 / 列表还没读回来 ⇒ false）。服务端那一步按**值**删：下标在别的设备改过之后就不可靠了。 */
export function removeAutoInputPreset(index: number): boolean {
  if (!mutable() || !Number.isInteger(index) || index < 0 || index >= presets.length) return false;
  apply({ kind: "remove", value: presets[index]! });
  return true;
}

/** 探针 / 冒烟专用：清空内存态（不碰存储、不碰注入的远端）。 */
export function __resetAutoInputForTest(): void {
  resetState();
  emit();
}

/** 探针 / 冒烟专用：注入服务端面（`undefined` = 生产判定；`null` = 纯内存）。 */
export function __setAutoInputRemoteForTest(remote: AutoInputRemote | null | undefined): void {
  remoteOverride = remote;
}

/** 探针 / 冒烟专用：注入本机缓存（`undefined` = stores 的 `kvStorage()`；`null` = 无缓存）。 */
export function __setAutoInputCacheForTest(store: KVStorage | null | undefined): void {
  cacheOverride = store;
}

/** 冒烟专用：等在途的写交完（没有就立刻回来）。 */
export function __autoInputSyncIdle(): Promise<void> {
  return syncing ?? Promise.resolve();
}

/** 组件用：订阅列表 + 用户一落定就按他载入。 */
export function useAutoInputPresets(): readonly string[] {
  const userId = useAuthStore((s) => s.user?.id ?? null);
  useEffect(() => {
    void ensureAutoInputLoaded();
  }, [userId]);
  return useSyncExternalStore(subscribeAutoInput, autoInputPresets, autoInputPresets);
}
