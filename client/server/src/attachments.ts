import { basename, dirname, extname, isAbsolute, resolve, sep } from "node:path";
import { PathEscapeError, resolveInsideRoot, type ContainedFile } from "./fs-contain.js";
import { createLogger } from "./log.js";
import { seatRulePath } from "./engine/seat-files.js";
import { platformTopFs, unitFsFor, uploadsBase } from "./units/fs.js";
import { isolationOn } from "./units/registry.js";
import type { StudioDb } from "./db.js";
import type { AttachmentRef } from "@genkiai-studio/shared/protocol";
import type { ChatMessage } from "@genkiai-studio/shared/types";

const log = createLogger("attachments");

declare const projectUploadsDirBrand: unique symbol;
/** 已由 resolveProjectUploadsDir 收窄并校验过的单项目 uploads 分区。 */
export type ProjectUploadsDir = string & { readonly [projectUploadsDirBrand]: true };

/** 当前项目自己的 uploads 分区；内部 projectId 也做一次逃逸防护，避免调用方各自拼路径。 */
export function resolveProjectUploadsDir(uploadsDir: string, projectId: string): ProjectUploadsDir {
  const root = resolve(uploadsDir);
  const projectDir = resolve(root, projectId);
  if (projectDir === root || !projectDir.startsWith(root + sep)) throw new Error("Invalid project uploads directory");
  return projectDir as ProjectUploadsDir;
}

/** W7（决议 41 ①）· 隔离开着而分区不在：根助手 `unit create` 还没给这个房间建分区（单元没开通 / 主项目没有单元）。 */
export class UploadPartitionMissingError extends Error {
  readonly code = "upload_partition_missing";
  constructor(readonly dir: string) {
    super(`uploads partition is not provisioned for this room: ${dir}`);
  }
}

/**
 * W7（决议 41 ①）· 上传落盘前的分区准备。
 * - 关着：mkdir + 755（今天的行为：席位用户 ubuntu 直读附件）。
 * - 开着：分区由根助手 `unit create` 建成 genkiai-svc:<单元私有组> 2750 —— Studio 是属主却不在那个组里，自己 chmod 会把
 *   setgid 剥掉（之后落的文件就不再继承单元私有组）、755 又会把分区向所有单元敞开；所以既不 mkdir 也不 chmod。
 *   分区缺席 ⇒ 抛（fail-closed）：让 owner 看到「这个房间没开通单元」，而不是静默落成一个人人可读的目录。
 * 拆分 1-6：uploads 分区是席位要读的租户树（附件），经接入端碰（1-5 fix 起有根名：分区 = uploads 根下的直属条目 ⇒ `top/uploads` 这道缝，
 * 接入端以自己的身份建 / 定模式 / 问在不在）。因此 async。开着时「在不在」用 `exists`：只有 ENOENT / ENOTDIR 算缺席（决议 33）——
 * 接入端不通 / 权限不对是故障、原样抛，不冒充成「没开通」。
 */
export async function prepareUploadPartition(dir: string): Promise<void> {
  const fs = platformTopFs(dirname(resolve(dir)));
  if (!isolationOn()) {
    await fs.mkdir(dir, { recursive: true });
    await fs.chmod(dir, 0o755);
    return;
  }
  if (!(await fs.exists(dir))) throw new UploadPartitionMissingError(dir);
}

/** 落盘文件的模式：开着 640（属主 genkiai-svc、组 = 分区 setgid 继承来的单元私有组 ⇒ 只有该单元读得到）；关着 644（今天的行为）。
 *  拆分 1-6：经 `unitFsFor`（`uploads/<分区>`，与落盘同一个身份 —— 接入端自己 —— 改模式）。 */
export async function finalizeUploadFile(path: string): Promise<void> {
  await unitFsFor(path).chmod(path, isolationOn() ? 0o640 : 0o644);
}

/**
 * uploads 根的启动准备（拆分 1-6：从 `config.ts` 的 `loadConfig` / `hardenDataDir` 搬来 —— 那两处是同步 node:fs，而 uploads
 * 根是席位要读的租户树，要经 `unitFsFor`，所以挪到启动的 async 段里做一次）。
 * - 根不在 ⇒ 建（从前 `loadConfig` 无条件 mkdir；staff ACL 的私有根枚举要它在，否则回落整树 deny 连本房附件都读不到）。
 * - `harden`（租户机形态：本机的 release 布局 `cfg.hostLayout`，或拆分形态的工作机 —— studio.ts 定）：开着 0711（分区各归单元私有组 2750，根不给列 ——
 *   席位只能凭消息里的精确路径进自己的分区）；关着 755（席位用户 ubuntu 直读，今天的行为）。失败只记日志：这一格失败不该挡启动（与从前独立的 try 同口径）。
 * - 1-5 fix：根本身经 `top/uploads`（接入端建）。3-6：只在工作机的链路在时调（studio.ts `tenantRootsReady`：开机已连着就当场，否则每次链路起来）；
 *   仍失败 ⇒ 只警告不抛（1-9：Studio 照常启动，租户侧一切 EUNREACHABLE；根缺席时 ACL 枚举回落整树 deny —— fail closed）。
 */
export async function ensureUploadsRoot(uploadsDir: string, opts: { harden: boolean }): Promise<void> {
  const fs = unitFsFor(uploadsDir);
  try {
    await fs.mkdir(uploadsDir, { recursive: true });
  } catch (err) {
    log.warn("uploads root not creatable", { err: err instanceof Error ? err.message : String(err) });
    return;
  }
  if (!opts.harden) return;
  try {
    await fs.chmod(uploadsDir, isolationOn() ? 0o711 : 0o755);
  } catch (err) {
    log.warn("uploads root hardening incomplete", { err: err instanceof Error ? err.message : String(err) });
  }
}

// ─── 2-6 · 附件 = 「房间 + id」 ─────────────────────────────────────────────────
//
// 房间 = 消息所在的房间键（项目 id / `staff:<id>`）= uploads 分区名；id = 分区里的条目名（单段，不透明）。(房间, id) 解析到根
// `uploads/<房间>` + 相对路径 id：Studio 碰文件只经 `attachmentStudioPath` → `unitFsFor`（接入端），交给席位进程的机器路径拼提示词时
// 经 `seatRulePath`（machinePathFor）现算、不存。记录（studio.db）与线上（WS 帧 / HTTP 回执 / 取回链接）只带 id，不带任何机器路径。

/** id 的形状：分区里的一个条目名 —— 非空、≤ 255、不以 `.` 开头（挡 `..` 与分片临时文件 `.part-*`）、不含分隔符 / NUL。 */
export function isAttachmentId(v: unknown): v is string {
  return typeof v === "string" && v.length > 0 && v.length <= 255 && !v.startsWith(".") && !/[/\\\0]/.test(v);
}

/**
 * 记录形状的唯一构造（上传回执、入站校验、AI 出站、迁移都经它）。`path` = id 是给 2-6 之前发布的端的兼容别名（它们拼 `?path=` 取回、
 * 原样回传；服务端把 id 形状的 path 当 id 认）—— iOS 下一版发布后删这一格，别处不用改。
 */
export function attachmentRef(a: { id: string; name: string; mime?: string | undefined; size?: number | undefined }): AttachmentRef {
  if (!isAttachmentId(a.id)) throw new Error(`not an attachment id: ${JSON.stringify(a.id)}`);
  return { id: a.id, path: a.id, name: a.name, ...(a.mime ? { mime: a.mime } : {}), ...(typeof a.size === "number" ? { size: a.size } : {}) };
}

/**
 * 库里存着的一个附件引用值（会议会话行的 `attachment_path` 列）⇒ AttachmentRef：id ⇒ `attachmentRef`；2-6 之前落的、迁移认不出的
 * 旧绝对路径原样带着（只作容错读的输入与把手的身份；不会写出新的路径 —— 回写的只是它自己原来的值）。
 */
export function storedAttachmentRef(value: string, name: string): AttachmentRef {
  return isAttachmentId(value) ? attachmentRef({ id: value, name }) : { path: value, name };
}

/** 上传落盘的条目（单请求与分片 finish 同一处）：名字消毒（分隔符 / NUL / `..` ⇒ `_`，≤ 120）+ 时间戳前缀 ⇒ id。 */
export function uploadEntry(rawName: string): { id: string; name: string } {
  const name = rawName.replace(/[/\\\0]/g, "_").replace(/\.\./g, "_").slice(0, 120) || "file.bin";
  return { id: `${Date.now().toString(36)}-${idNamePart(name)}`, name };
}

/** id 是落点的一个路径段，文件系统按**字节**限 255：120 个 CJK 字就有 360 字节 ⇒ ENAMETOOLONG（T295 grade #2）。
 *  id 里的名按 UTF-8 截到 ID_NAME_MAX_BYTES（不切断字符，扩展名保留）；回执里的显示名不截。 */
const ID_NAME_MAX_BYTES = 200;
function idNamePart(name: string): string {
  if (Buffer.byteLength(name) <= ID_NAME_MAX_BYTES) return name;
  const ext = extname(name);
  const keep = Buffer.byteLength(ext) <= 16 ? ext : "";
  let out = "";
  let bytes = Buffer.byteLength(keep);
  for (const ch of name.slice(0, name.length - keep.length)) {
    const b = Buffer.byteLength(ch);
    if (bytes + b > ID_NAME_MAX_BYTES) break;
    out += ch;
    bytes += b;
  }
  return out + keep;
}

/** (房间, id) 在 Studio 视角的路径（`unitFsFor` 据此路由到 `uploads/<房间>`）。只在服务端内部用：不入库、不出线、不进提示词。 */
export function attachmentStudioPath(uploadsDir: string, room: string, id: string): string {
  if (!isAttachmentId(id)) throw new PathEscapeError(`not an attachment id: ${JSON.stringify(id)}`);
  return resolve(resolveProjectUploadsDir(uploadsDir, room), id);
}

/**
 * 2-6 之前的记录里的服务端绝对路径 ⇒ id（迁移与容错读同一条判据）。只看形状 `…/<uploads 根名>/<房间>/<条目>`，不要求前缀等于此刻的
 * uploadsDir：旧代码存的是 realpath（数据目录经符号链接 / macOS 的 /var ↔ /private/var 写法不同），数据目录也搬过家 —— 条目本身还在
 * 本房分区里。按「落在此刻的分区前缀下」词法比会把这些存量行判成「不在」。认不出 ⇒ null。纯词法，不碰盘。
 */
export function legacyAttachmentId(uploadsDir: string, room: string, path: string): string | null {
  if (!isAbsolute(path)) return null;
  const p = resolve(path);
  const partition = dirname(p);
  const entry = basename(p);
  return basename(partition) === room && basename(dirname(partition)) === basename(resolve(uploadsDir)) && isAttachmentId(entry) ? entry : null;
}

let legacyUnresolvedLogged = false;

/**
 * 一条引用（库里的记录 / 端交来的帧 / 取回链接的参数）⇒ id（容错读）：
 *   - 带 `id` ⇒ 只认 id（形状不对 ⇒ null，不退回 path）；
 *   - 只带 `path`：id 形状 ⇒ 就是 id（2-6 之后的记录 / 老端回传的兼容别名）；绝对路径 ⇒ `legacyAttachmentId`；
 *     认不出的旧绝对路径（迁移时留下的、端上缓存的）⇒ null，整个进程只记一次日志、不抛。
 */
export function attachmentIdOf(uploadsDir: string, room: string, ref: unknown): string | null {
  if (!ref || typeof ref !== "object") return null;
  const { id, path } = ref as { id?: unknown; path?: unknown };
  if (id !== undefined && id !== null) return isAttachmentId(id) ? id : null;
  if (typeof path !== "string") return null;
  if (isAttachmentId(path)) return path;
  const legacy = legacyAttachmentId(uploadsDir, room, path);
  if (!legacy && isAbsolute(path) && !legacyUnresolvedLogged) {
    legacyUnresolvedLogged = true;
    log.warn("legacy attachment path is not under an uploads partition of its room — left unresolved (logged once)", { room, path });
  }
  return legacy;
}

/** 打开一个附件：经 `uploads/<房间>` 这道缝（接入端）做 realpath 包含 + 普通文件校验（fs-contain 那一条）；不在 / 逃逸 / 不是文件一律抛。 */
export function openAttachment(uploadsDir: string, room: string, id: string): Promise<ContainedFile> {
  if (!isAttachmentId(id)) return Promise.reject(new PathEscapeError(`not an attachment id: ${JSON.stringify(id)}`));
  return resolveInsideRoot(resolveProjectUploadsDir(uploadsDir, room), id);
}

let seatPathFailureLogged = false;

/** Studio 视角的路径 ⇒ 这只席位所在机器上的路径（`seatRulePath` = machinePathFor）；拼不出（接入端没报 uploads 根 / 链路不在）⇒ null（进程内只记一次）。 */
function seatPathOf(room: string, studioAbs: string): string | null {
  try {
    return seatRulePath({ projectId: room })(studioAbs);
  } catch (err) {
    if (!seatPathFailureLogged) {
      seatPathFailureLogged = true;
      log.warn("attachment path not renderable for the seat machine (logged once)", { room, err: err instanceof Error ? err.message : String(err) });
    }
    return null;
  }
}

/**
 * 转写行里的附件路径（拼提示词时现算）：undefined = 不是附件引用；null = 是，但拼不出这台机器上的路径（认不出的旧记录 / 接入端没报
 * uploads 根 / 链路不在）。没装根（进程内工具 / 冒烟）⇒ 旧记录的绝对路径原样交翻译口（machinePathFor 自己的口径：没装根原样）。
 */
function transcriptPathOf(room: string, ref: { id?: unknown; path?: unknown }): string | null | undefined {
  const legacyAbs = typeof ref.path === "string" && isAbsolute(ref.path) ? ref.path : null;
  const base = uploadsBase();
  const id = base ? attachmentIdOf(base, room, ref) : null;
  const studio = base ? id && attachmentStudioPath(base, room, id) : legacyAbs;
  if (studio) return seatPathOf(room, studio);
  return isAttachmentId(ref.id ?? ref.path) || legacyAbs ? null : undefined;
}

/** 2026-10-24 · 一个附件引用在席位那台机器上的路径（Duo 半屏协助把缩图路径写进隐藏提示用）：与转写行同一条算法。
 *  null = 拼不出（接入端没报 uploads 根 / 链路不在）；undefined = 不是附件引用。 */
export function attachmentSeatPath(room: string, ref: { id?: unknown; path?: unknown }): string | null | undefined {
  return transcriptPathOf(room, ref);
}

/** 两席共用的唯一附件转写：每个附件一行，路径是席位那台机器上的（按 id 现算，库里没有）。 */
export function formatChatTranscriptLine(message: ChatMessage, compactText: string): string {
  const raw = Array.isArray(message.meta?.["attachments"]) ? message.meta["attachments"] : [];
  const lines = raw.flatMap((value: unknown) => {
    if (typeof value !== "object" || value === null) return [];
    const a = value as { name?: unknown; id?: unknown; path?: unknown };
    if (typeof a.name !== "string" || !a.name) return [];
    const at = transcriptPathOf(message.projectId, a);
    if (at === undefined) return [];
    return [at ? `  [attached file: ${a.name} → ${at}]` : `  [attached file: ${a.name} (not readable from this seat)]`];
  });
  return `${message.authorName}: ${compactText}${lines.length ? `\n${lines.join("\n")}` : ""}`;
}

/** 两席共用的附件权限合同；类型层拒绝把全局 uploads 根误当成项目分区。路径是席位那台机器上的分区（拼不出 ⇒ 这一行不给）。 */
export function attachmentReadAllowanceLine(projectUploadsDir: ProjectUploadsDir): string {
  const at = seatPathOf(basename(projectUploadsDir), resolve(projectUploadsDir));
  return at ? `  - Reading user-uploaded attachment files under \`${at}\` at the exact paths given in messages (read-only)` : "";
}

/** 例外行（附件分区 / 知识库 / 共享域 …）拼进提示词的唯一拼法：每行前面一个换行、空串跳过 —— 拼不出的那一行（上面回空）不在清单里留空白行。 */
export function allowanceBlock(lines: readonly string[]): string {
  return lines.filter(Boolean).map((l) => `\n${l}`).join("");
}

const ATTACHMENT_ID_MIGRATION = "migration:attachment-ids";

/**
 * 2-6 · 一次性前向迁移（db.ts 同款：kv 标记，跑过不再跑；一个事务）：历史消息 `meta.attachments[].path` 与会议会话行
 * （`meeting_sessions.attachment_path`，列名沿用）里的服务端绝对路径 ⇒ id（`legacyAttachmentId`，与容错读同一条判据）。
 * 认不出的留原样（容错读兜：记一次日志、不崩）。没标记也幂等：带 id 的元素、已是 id 的会话行一律跳过。已跑过 ⇒ null。
 */
export function migrateLegacyAttachmentPaths(db: Pick<StudioDb, "raw" | "kvGet" | "kvSet">, uploadsDir: string): { messages: number; meetings: number; left: number } | null {
  if (db.kvGet(ATTACHMENT_ID_MIGRATION)) return null;
  const out = { messages: 0, meetings: 0, left: 0 };
  db.raw.transaction(() => {
    const setMeta = db.raw.prepare("UPDATE messages SET meta = ? WHERE id = ?");
    const rows = db.raw.prepare(`SELECT id, project_id, meta FROM messages WHERE meta LIKE '%"attachments"%'`).all() as Array<{ id: string; project_id: string; meta: string }>;
    for (const row of rows) {
      let meta: Record<string, unknown>;
      try {
        meta = JSON.parse(row.meta) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (!Array.isArray(meta["attachments"])) continue;
      let changed = false;
      const next = (meta["attachments"] as unknown[]).map((value) => {
        const a = value as { id?: unknown; path?: unknown; name?: unknown; mime?: unknown; size?: unknown } | null;
        if (!a || typeof a !== "object" || a.id !== undefined || typeof a.path !== "string" || !isAbsolute(a.path)) return value;
        const id = legacyAttachmentId(uploadsDir, row.project_id, a.path);
        if (!id) {
          out.left++;
          return value;
        }
        changed = true;
        return { ...a, ...attachmentRef({ id, name: typeof a.name === "string" && a.name ? a.name : id, mime: typeof a.mime === "string" ? a.mime : undefined, size: typeof a.size === "number" ? a.size : undefined }) };
      });
      if (!changed) continue;
      setMeta.run(JSON.stringify({ ...meta, attachments: next }), row.id);
      out.messages++;
    }
    const setMeeting = db.raw.prepare("UPDATE meeting_sessions SET attachment_path = ? WHERE id = ?");
    for (const m of db.raw.prepare("SELECT id, project_id, attachment_path FROM meeting_sessions").all() as Array<{ id: string; project_id: string; attachment_path: string }>) {
      if (!isAbsolute(m.attachment_path)) continue;
      const id = legacyAttachmentId(uploadsDir, m.project_id, m.attachment_path);
      if (!id) {
        out.left++;
        continue;
      }
      setMeeting.run(id, m.id);
      out.meetings++;
    }
    db.kvSet(ATTACHMENT_ID_MIGRATION, String(Date.now()));
  })();
  return out;
}
