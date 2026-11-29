/**
 * Chat 附件上传队列 —— web / iOS 共用的一份状态机（2026-09-12 Ethan 直改㉗）。
 *
 * 起因：web 的文件选择框把**活的 `FileList`** 交给上传循环后立刻 `input.value = ""`，
 * Chromium 会把同一个 FileList 对象就地清空 —— 第一个文件 `await` 完，`for (const f of files)`
 * 一看长度已是 0 就退出，多选只传了一个（Chromium 151 headless 实测：同对象、清空后 length 0、
 * 循环只吃到 1/3；先 `Array.from` 的快照是 3/3）。两端此前还共有一条：批内任一文件失败 ⇒ `throw`
 * 把后面的全部中断、没有重试 / 取消。
 *
 * 治法：上传批次不再是组件里的一段 `for await`，而是这里的一份**队列**——每个文件一行
 * （queued → uploading → done | failed），按 owner（项目）逐个顺序上传；一行失败只标红那一行、
 * 其余照传；失败行留着，带重试 / 取消；发送键的「上传中」（`uploadsPending`）= 该项目还有任何一行
 * **不是 done**（Ethan 拍板：失败项也锁发送键，直到重试成功或取消 —— 不让消息发出去却悄悄少一个附件）。
 *
 * 平台差异全收进 `UploadDriver`：怎么把 payload 变成 Blob 交给 `api.upload`（web 直接是 File；iOS 先
 * `fetch(uri).blob()`）、到岸落进哪一页的草稿、失败怎么提示。驱动按行保存，重试用的是同一份。
 *
 * 状态活在模块里而不是组件 state：web 的 Composer 会被三选一渲染卸载（切 preview / history），
 * 在飞态放 state 切回来就归零，「还有附件在传，先别发」那道 T8 闸门会整个消失（review #1 major 的
 * 治本面，从前在 web `composer-draft.ts` 里的在飞计数 + 字节进度即此，这里把它们连同 iOS 的
 * `uploads` / `uploadBytes` state 一起收编）。**刻意不落盘**：页面一刷新在飞的 XHR 本来就死了。
 */

import type { AttachmentRef } from "./protocol.js";

export type UploadStatus = "queued" | "uploading" | "done" | "failed";

export interface UploadItem<P = unknown> {
  id: string;
  /** 上传 API 的作用域 + 在飞判定的分桶（projectId；席位房就是席位房 id） */
  owner: string;
  /** 到岸后附件落回哪一页的草稿（`composerDraftKey`；发起时钉死） */
  draftKey: string;
  name: string;
  /** 总字节（≥1；XHR 报出真实 total 后会被刷新） */
  size: number;
  loaded: number;
  status: UploadStatus;
  /** failed 时的人话 */
  error?: string;
  /** 平台自己的原料（web: File；iOS: picker 资产），重试就靠它 */
  payload: P;
}

export interface UploadDriver<P> {
  /** 把一行交给 `api.upload`。`signal` 一响就该停（取消）；进度回调给 (loaded, total)。 */
  upload(item: UploadItem<P>, onProgress: (loaded: number, total: number) => void, signal: AbortSignal): Promise<AttachmentRef>;
  /** 到岸：平台决定落 local state 还是存档草稿（按 `item.draftKey`）。 */
  landed(item: UploadItem<P>, ref: AttachmentRef): void;
  /** 失败提示（吐司 / 震动）；取消不算失败、不会走这里。 */
  failed?(item: UploadItem<P>, err: unknown): void;
}

/** 整批都 done 之后，勾还留多久再一起清（弹层里能看见最后一个打勾，不是一闪就没）。 */
export const UPLOAD_DONE_LINGER_MS = 1200;

let items: UploadItem[] = [];
const drivers = new Map<string, UploadDriver<unknown>>();
const controllers = new Map<string, AbortController>();
const runners = new Set<string>();
const lingerTimers = new Map<string, ReturnType<typeof setTimeout>>();
const listeners = new Set<() => void>();
/** 按 owner 缓存的切片：每次 emit 作废，emit 之间同一引用（useSyncExternalStore 要稳定快照）。 */
let ownerCache = new Map<string, UploadItem[]>();
const EMPTY: UploadItem[] = [];
let seq = 0;

function emit(): void {
  ownerCache = new Map();
  for (const fn of listeners) fn();
}

function patch(id: string, next: Partial<UploadItem>): UploadItem | null {
  const i = items.findIndex((x) => x.id === id);
  if (i < 0) return null;
  const merged = { ...items[i]!, ...next };
  items = [...items.slice(0, i), merged, ...items.slice(i + 1)];
  return merged;
}

function drop(id: string): boolean {
  const before = items.length;
  items = items.filter((x) => x.id !== id);
  drivers.delete(id);
  return items.length !== before;
}

function has(id: string): boolean {
  return items.some((x) => x.id === id);
}

/** 清掉某 owner 的全部 done 行（linger 到点 / 新批次开始）—— **连同它们的 driver 一起放掉**（AUDIT e643a641 minor：
 *  只靠 `drop` 释放的话，每个传成功的行都在表里留一个抓着 Composer 回调的闭包，长会话只增不减）。 */
function removeDone(owner: string): boolean {
  const gone = items.filter((x) => x.owner === owner && x.status === "done");
  if (gone.length === 0) return false;
  for (const x of gone) drivers.delete(x.id);
  items = items.filter((x) => !(x.owner === owner && x.status === "done"));
  return true;
}

export function subscribeUploads(fn: () => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

/** 某项目的全部上传行（入队顺序；含 done / failed）。没有 ⇒ 稳定的空数组。 */
export function uploadItems(owner: string | null): UploadItem[] {
  if (!owner) return EMPTY;
  const cached = ownerCache.get(owner);
  if (cached) return cached;
  const list = items.filter((x) => x.owner === owner);
  const out = list.length ? list : EMPTY;
  ownerCache.set(owner, out);
  return out;
}

/** 发送键的「上传中」：该项目还有任何一行不是 done（排队 / 在传 / **失败未处理** 都算）。 */
export function uploadsPending(owner: string | null): boolean {
  return !!owner && items.some((x) => x.owner === owner && x.status !== "done");
}

/** 该项目整批的合计进度 0–1（整批已传 / 整批总量；failed 行 loaded 归 0）。没有行 ⇒ 0。 */
export function uploadProgress(owner: string | null): number {
  if (!owner) return 0;
  let loaded = 0;
  let total = 0;
  for (const x of items) {
    if (x.owner !== owner) continue;
    loaded += x.loaded;
    total += x.size;
  }
  return total > 0 ? Math.min(1, loaded / total) : 0;
}

function clearLinger(owner: string): void {
  const t = lingerTimers.get(owner);
  if (t) clearTimeout(t);
  lingerTimers.delete(owner);
}

/** 整批都 done ⇒ 过一段再把这些勾一起清掉；期间又进了新行 / 有人重试 ⇒ 到点时只清 done 行。 */
function settle(owner: string): void {
  clearLinger(owner);
  const mine = items.filter((x) => x.owner === owner);
  if (mine.length === 0 || mine.some((x) => x.status !== "done")) return;
  lingerTimers.set(
    owner,
    setTimeout(() => {
      lingerTimers.delete(owner);
      if (removeDone(owner)) emit();
    }, UPLOAD_DONE_LINGER_MS),
  );
}

async function runOne(item: UploadItem): Promise<void> {
  const driver = drivers.get(item.id);
  if (!driver) {
    drop(item.id);
    emit();
    return;
  }
  const cur = patch(item.id, { status: "uploading", loaded: 0, error: undefined });
  emit();
  if (!cur) return;
  // controller 在确认行还在之后才登记（AUDIT e643a641 nit：登记在前、行没了直接 return 走不到 finally，条目会留着）
  const ctl = new AbortController();
  controllers.set(item.id, ctl);
  try {
    const ref = await driver.upload(
      cur,
      (loaded, total) => {
        // 取消后迟到的进度不再回写（行已经不在了）
        if (!has(item.id) || ctl.signal.aborted) return;
        patch(item.id, { loaded: Math.max(0, loaded), size: Math.max(1, total) });
        emit();
      },
      ctl.signal,
    );
    // 取消与到岸赛跑：行已被取消就当没这回事（服务端多一个没人引用的文件，不往草稿里塞）
    if (!has(item.id) || ctl.signal.aborted) return;
    const done = patch(item.id, { status: "done", loaded: Math.max(1, items.find((x) => x.id === item.id)?.size ?? item.size), error: undefined });
    emit();
    if (done) {
      // 到岸回调自己抛（落草稿失败）不算上传失败：文件已在服务端，标成 failed 再重试只会多传一份（AUDIT e643a641 nit）
      try {
        driver.landed(done, ref);
      } catch (err) {
        console.warn("[upload-queue] landed callback threw", err);
      }
    }
  } catch (err) {
    if (!has(item.id) || ctl.signal.aborted) return;
    const msg = err instanceof Error && err.message ? err.message : "Upload failed";
    const failed = patch(item.id, { status: "failed", loaded: 0, error: msg });
    emit();
    if (failed) driver.failed?.(failed, err);
  } finally {
    controllers.delete(item.id);
  }
}

/** 每个 owner 一条泵：把 queued 行按入队顺序一个个传完；已在跑就不重复起。 */
function pump(owner: string): void {
  if (runners.has(owner)) return;
  runners.add(owner);
  void (async () => {
    try {
      for (;;) {
        const next = items.find((x) => x.owner === owner && x.status === "queued");
        if (!next) break;
        await runOne(next);
      }
    } finally {
      runners.delete(owner);
      settle(owner);
    }
  })();
}

/**
 * 入队一批文件并开始（顺序）上传；返回各行 id。
 * 新批次开始 ⇒ 该项目上一批已 done 的勾先清掉（整批进度是「这一批」的）。
 * 调用方在这之前先把超限文件筛掉并提示 —— 队列只认能传的。
 */
export function enqueueUploads<P>(
  owner: string,
  draftKey: string,
  files: Array<{ name: string; size: number; payload: P }>,
  driver: UploadDriver<P>,
): string[] {
  if (!owner || files.length === 0) return [];
  clearLinger(owner);
  removeDone(owner);
  const ids: string[] = [];
  for (const f of files) {
    const id = `up-${Date.now().toString(36)}-${(seq++).toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    ids.push(id);
    items = [...items, { id, owner, draftKey, name: f.name, size: Math.max(1, Math.floor(f.size) || 1), loaded: 0, status: "queued", payload: f.payload }];
    drivers.set(id, driver as UploadDriver<unknown>);
  }
  emit();
  pump(owner);
  return ids;
}

/** 失败行重新排队（用同一份 payload / driver）；非 failed 行不理。 */
export function retryUpload(id: string): boolean {
  const cur = items.find((x) => x.id === id);
  if (!cur || cur.status !== "failed") return false;
  clearLinger(cur.owner);
  patch(id, { status: "queued", loaded: 0, error: undefined });
  emit();
  pump(cur.owner);
  return true;
}

/** 取消一行：排队 / 失败 ⇒ 直接拿掉；在传 ⇒ 拿掉并 abort 那条 XHR（分片上传会顺带通知服务端清临时文件）；done 不理。 */
export function cancelUpload(id: string): boolean {
  const cur = items.find((x) => x.id === id);
  if (!cur || cur.status === "done") return false;
  drop(id);
  emit();
  controllers.get(id)?.abort();
  controllers.delete(id);
  if (!runners.has(cur.owner)) settle(cur.owner);
  return true;
}

/**
 * 身份清场（AUDIT e643a641 major）：登出 / 换 Space / 换机都走 stores 的 `clearLocalIdentity()`，它要把这里也清掉 ——
 * 队列是模块级状态，iOS 不重载模块，上一个身份的行（picker 原料 payload、失败行的重试 driver、在飞 XHR 的 controller）
 * 会原样留给下一个身份：同一台设备换人登录打开同一个 projectId，就看见别人的文件名、发送键被别人的失败行锁死、
 * 点重试还会用新 token 把旧文件传进项目。失败行永久留着是产品语义，所以清场必须有人做。
 * 在飞的 XHR 一律 abort（迟到的到岸 / 拒绝都因为 `has(id)` 为 false 不落）；守卫也用它复位。
 */
export function resetUploads(): void {
  for (const c of controllers.values()) c.abort();
  controllers.clear();
  for (const t of lingerTimers.values()) clearTimeout(t);
  lingerTimers.clear();
  drivers.clear();
  runners.clear();
  items = [];
  emit();
}

/** 仅供守卫：表里还挂着多少个 driver（done 行清掉后应随之归零）。 */
export function uploadDriverCount(): number {
  return drivers.size;
}
