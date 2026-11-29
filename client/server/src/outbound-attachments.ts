import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { platformTopFs, unitFsFor } from "./units/fs.js";
import { readPathDenied } from "./control-paths.js";
import { stillResolvesToItself } from "./fs-contain.js";
import { randomUUID } from "node:crypto";
import type { AttachmentRef } from "@genkiai-studio/shared/protocol";
import { attachmentRef, finalizeUploadFile, prepareUploadPartition, resolveProjectUploadsDir, type ProjectUploadsDir } from "./attachments.js";

export const OUTBOUND_ATTACHMENT_MAX_BYTES = 200 * 1024 * 1024;
export const OUTBOUND_ATTACHMENTS_PER_MESSAGE = 20;
export const OUTBOUND_ATTACHMENT_MARKER = "```genkiai-attach";
/** genkiai-file 是已退役的聊天立案块（2026-10-05）：旧会话仍可能吐出，照旧扣住不外泄、保留给调用方识别。 */
const CONTROL_MARKERS = [OUTBOUND_ATTACHMENT_MARKER, "```genkiai-file"] as const;

export const OUTBOUND_ATTACHMENT_PROMPT = `### File Delivery (Studio)
To attach one or more generated project files to this reply, put exactly one machine block at the end of the prose (immediately before any required Auto-Run/review handshake lines):

\`\`\`genkiai-attach
{"paths":["exports/report.zip","out/chart.png"]}
\`\`\`

Each path must be relative to the project root. The server removes this block, verifies every source, copies accepted files into this project's private uploads partition, and adds downloadable attachment chips to the same reply.
- Maximum ${OUTBOUND_ATTACHMENTS_PER_MESSAGE} files per reply and 200 MiB per file (the boundary is allowed).
- Absolute paths, paths escaping the project, files from another project's uploads partition, directories, and symlinks escaping the project are rejected with a visible error.
- Use this only for deliverables the user asked to download, not ordinary source or config files already in the repository.`;

/**
 * T230 · staff 席（幕僚/Aide）版 File Delivery：同一条通道、同一个块，只是根目录是席位自己的工作目录
 * （席位对 project 只读、只有 staffDir 可写），副本落本席位房的 uploads 分区。此前 staff 席根本没有这一段，
 * 席位只能把主机内部路径写进正文 —— 外部浏览器打不开（AUDIT 69b82ab6）。
 */
export function staffOutboundAttachmentPrompt(staffDir: string): string {
  return `### File Delivery (Studio)
To hand a generated file to the team, put exactly one machine block at the end of the prose:

\`\`\`genkiai-attach
{"paths":["reports/summary.md","out/chart.png"]}
\`\`\`

Each path must be relative to your own working directory (${staffDir}). The server removes this block, verifies every source, copies accepted files into this staff room's private uploads partition, and adds downloadable attachment chips to the same reply — that chip is the ONLY way the team can download the file from outside this host.
- Never hand over a file by pasting a host path, a file:// link or an internal host URL — nobody outside this machine can open those.
- Maximum ${OUTBOUND_ATTACHMENTS_PER_MESSAGE} files per reply and 200 MiB per file (the boundary is allowed).
- Absolute paths, paths escaping your working directory, directories, and symlinks escaping it are rejected with a visible error.`;
}

/**
 * 2026-09-06（olaf369 幕僚房，Ethan 报「让 AI 发文件一直给路径」）· 历史写法 `[send_file:<路径>]`（旧接入管道时代，长活会话与旧 skills 文档仍可能吐出）。
 * 租户机随产物带的 skills（cloak-browser / generate-images-in-cli / review）文档里写着它，席位照着学，而 Studio 从来不解析
 * —— 发出去的只是一行主机内部路径，外部谁都打不开；席位还以为「同一个通道发了三次」。这里把它当成 genkiai-attach 的
 * 别名：标签从正文剥掉，路径进同一条校验/复制链；绝对路径若落在交付根之内就折成相对路径（席位习惯写绝对路径），
 * 根之外照旧以可见错误拒绝。文档已改口，但长活会话里已经养成的习惯只能靠这层兜住。
 */
export const LEGACY_SEND_FILE_RE = /\[send_file:[ \t]*([^\]\n]+?)[ \t]*\]/g;

/** 把 `[send_file:…]` 标签从正文摘出来：返回剥掉标签的正文与路径清单（顺序保留、去重）。零标签时原样返回。 */
export function extractLegacySendFileTags(text: string, root: string): { text: string; paths: string[] } {
  if (!text.includes("[send_file:")) return { text, paths: [] };
  const paths: string[] = [];
  const stripped = text.replace(LEGACY_SEND_FILE_RE, (_whole, raw: string) => {
    let candidate = raw.trim().replace(/^`+|`+$/g, "");
    if (isAbsolute(candidate)) {
      const rel = relative(root, candidate);
      if (rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) candidate = rel;
    }
    if (candidate && !paths.includes(candidate)) paths.push(candidate);
    return "";
  });
  const cleaned = stripped.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return { text: cleaned, paths };
}

export interface OutboundAttachmentFailure {
  path: string;
  reason: string;
}

export interface OutboundAttachmentResult {
  /** Reply with every genkiai-attach block removed; other terminal control blocks remain intact. */
  text: string;
  attachments: AttachmentRef[];
  failures: OutboundAttachmentFailure[];
}

interface TrailingBlock {
  kind: "genkiai-attach" | "genkiai-file";
  whole: string;
  body: string;
}

/**
 * 物化落地时这一轮的回复已不会再落库（项目删了 / 服务关停）：刚复制进 `owner` 分区的副本没人引用 ⇒ 删掉。
 * `partitionGone` = 房间本身已删：删除收尾的「整删分区」可能已经跑过、分区被这次物化建回来了 ⇒ 整删一遍
 * （删除收尾随后自己也删，两边都是 `force`）。staff 席的 `reclaimLateOutbound` 是同一件事。
 */
export async function discardOutboundCopies(uploadsRoot: string, owner: string, attachments: readonly AttachmentRef[], partitionGone: boolean): Promise<void> {
  const dir = resolveProjectUploadsDir(uploadsRoot, owner);
  const removals = attachments.filter((a) => a.id).map((a) => unitFsFor(dir).rm(resolve(dir, a.id!), { force: true })); // 物化出的副本恒带 id（2-6）
  if (partitionGone) removals.push(platformTopFs(uploadsRoot).rm(dir, { recursive: true, force: true }));
  const failed = (await Promise.allSettled(removals)).find((r): r is PromiseRejectedResult => r.status === "rejected");
  if (failed) throw failed.reason;
}

/** 这段原文里有没有出站请求（genkiai-attach / 已退役的 genkiai-file 块，或历史写法 `[send_file:…]`）。没有就不必物化。 */
export function hasOutboundRequest(rawText: string): boolean {
  return CONTROL_MARKERS.some((marker) => rawText.includes(marker)) || rawText.includes("[send_file:");
}

/** 一个已收口的机器块（与 `extractTrailingBlocks` 的块同形），从块标记处起匹配。 */
const CLOSED_BLOCK_RE = /^```(?:genkiai-attach|genkiai-file)[ \t]*\r?\n[\s\S]*?\r?\n```/;

/**
 * Streaming visibility gate shared by all assistant seats. Once a terminal machine block starts,
 * no part of it can leak into a delta or persisted reply. `finish()` releases only a false prefix.
 * T293 · 闸按**段**算：聊天里的一条回复在出卡作答 / 并入人话时切成新消息，`cut()` 在切段点收下这一段的原文
 * （段尾的交付块交付到这一段自己的消息上）并重开闸。从前闸按整轮建、只在轮末解析，出卡前段尾的交付块一封口，
 * 本轮余下的正文全被吞掉，轮末又因块不在整轮末尾判成 malformed。
 * 并入人话随时会切段，可能切在块的半中间（块已开头没收口，或押着块标记的一截前缀 —— 哪怕只是开头的反引号）：这时块仍归
 * 切段前那一段，`cut()` 交回一个 Promise，块收口时连同块交出那一段的原文，块后的正文归下一段、照常放行；文本块结束
 * （`finish()`）时还没收口 ⇒ 块真没收口，原样交给那一段（照旧判 malformed）。切段因此不改变交付了什么、显示了什么，
 * 只决定正文落在哪条消息。已知代价：押着的前缀后来证明不是块标记（代码栏的开栏 / 收栏恰好在切点上）⇒ 它是正文，
 * 落在下一段那条消息的开头 —— 收栏落过去时两条消息的 Markdown 都不完整，但比切掉块标记、丢附件轻。
 */
export class ReplyControlBlockGate {
  private pending = "";
  private sealed = false;
  /** 自上次 `cut()` 以来收到的全部原文（封口之后的也记）。跨切段的块没收口时，它仍是切段前那一段的原文。 */
  private segment = "";
  /** 封口时块标记在 `segment` 里的起点。 */
  private blockAt = 0;
  private cutAny = false;
  /** 切在块半中间时 `cut()` 交出去的那个 Promise 的 resolve：块收口 / 文本块结束时交付切段前那一段的原文。 */
  private straddle: ((raw: string) => void) | null = null;

  constructor(private readonly send: (text: string) => void) {}

  /** 块已开头、还没收口：后面的原文都不放行。 */
  get isSealed(): boolean {
    return this.sealed;
  }

  push(text: string): void {
    if (!text) return;
    this.segment += text;
    if (this.sealed) {
      if (this.straddle) this.closeStraddle();
      return;
    }
    this.pending += text;
    if (this.straddle) {
      // 切段时押着块标记的前缀（` / `` / ``` / ```g…）：接下来的字定它是不是块标记
      const held = this.pending;
      if (CONTROL_MARKERS.some((marker) => held.startsWith(marker))) {
        this.seal(this.segment.length - held.length);
        this.closeStraddle();
        return;
      }
      if (CONTROL_MARKERS.some((marker) => marker.startsWith(held))) return;
      this.segment = this.settleStraddle(this.segment.length - held.length); // 不是块（```go 开栏、``` 收栏之类）：前缀是正文，归下一段
    }
    this.scan();
  }

  finish(): void {
    if (this.straddle) {
      // 文本块结束（工具边界 / 轮末）：块标记不会跨文本块拼接 ⇒ 封着的块真没收口，原样交给那一段；押着的前缀是正文，归下一段
      this.segment = this.settleStraddle(this.sealed ? this.segment.length : this.segment.length - this.pending.length);
      this.sealed = false;
    }
    if (!this.sealed && this.pending) this.send(this.pending);
    this.pending = "";
  }

  /**
   * 切段：交回这一段的原文，并重开闸 —— 下一段的正文照常流出。切在块的半中间、或押着块标记的前缀 ⇒ 交回 Promise
   * （类注释），块收口 / 前缀定性时兑现。
   */
  cut(): string | Promise<string> {
    this.cutAny = true;
    if (this.straddle) return ""; // 上一次切段的块还没收口：原文全归那一段，新段还没开始
    // 没封口时 pending 只会是押着的块标记前缀（scan 只押这个）
    const open = this.sealed ? !CLOSED_BLOCK_RE.test(this.segment.slice(this.blockAt)) : this.pending.length > 0;
    if (open) return new Promise<string>((resolve) => (this.straddle = resolve));
    this.finish();
    const raw = this.segment;
    this.segment = "";
    this.sealed = false;
    return raw;
  }

  /**
   * 轮末那一段要解析的原文：本轮切过段 ⇒ 闸自上次切段起收下的末段（前面各段已在切段点各自交付）；
   * 没切过 ⇒ 调用方给的整轮原文 `whole`（CLI 终稿 / 整轮累积），与按段之前的行为逐字一致。
   */
  endRaw(whole: string): string {
    const wasCut = this.cutAny;
    this.finish();
    const tail = this.segment;
    this.segment = "";
    this.sealed = false;
    this.cutAny = true;
    return wasCut ? tail : whole;
  }

  /** 找块标记：找到就放行标记前的正文并封口；没找到就扣住可能是标记开头的最长结尾，其余放行。 */
  private scan(): void {
    const hits = CONTROL_MARKERS.map((marker) => ({ marker, at: this.pending.indexOf(marker) })).filter((hit) => hit.at >= 0);
    if (hits.length > 0) {
      const first = hits.reduce((best, hit) => (hit.at < best.at ? hit : best));
      if (first.at > 0) this.send(this.pending.slice(0, first.at));
      this.seal(this.segment.length - this.pending.length + first.at);
      return;
    }

    let hold = 0;
    for (const marker of CONTROL_MARKERS) {
      const max = Math.min(marker.length - 1, this.pending.length);
      for (let length = max; length > hold; length -= 1) {
        if (this.pending.endsWith(marker.slice(0, length))) {
          hold = length;
          break;
        }
      }
    }
    const release = this.pending.slice(0, this.pending.length - hold);
    this.pending = this.pending.slice(this.pending.length - hold);
    if (release) this.send(release);
  }

  private seal(blockAt: number): void {
    this.sealed = true;
    this.blockAt = blockAt;
    this.pending = "";
  }

  /** 跨切段的块收口了：块连同它前面的原文交给那一段，块后面的原文是下一段，重开闸照常过。 */
  private closeStraddle(): void {
    const closed = this.segment.slice(this.blockAt).match(CLOSED_BLOCK_RE);
    if (!closed) return;
    const rest = this.settleStraddle(this.blockAt + closed[0].length);
    this.sealed = false;
    this.push(rest);
  }

  /** 把 `segment` 里 `at` 之前的原文交给切段时的 Promise；返回 `at` 之后的那截（`segment` 先清空，由调用方决定怎么接）。 */
  private settleStraddle(at: number): string {
    const resolve = this.straddle;
    this.straddle = null;
    const rest = this.segment.slice(at);
    resolve?.(this.segment.slice(0, at));
    this.segment = "";
    return rest;
  }
}

/** One shared parser/materializer for MAINTAIN ChatAssistant and non-MAINTAIN engine replies. */
export async function materializeOutboundAttachments(opts: {
  rawText: string;
  projectRoot: string;
  projectUploadsDir: ProjectUploadsDir;
}): Promise<OutboundAttachmentResult> {
  const trailing = extractTrailingBlocks(opts.rawText);
  const { blocks, malformed } = trailing;
  // 历史写法 `[send_file:…]` 别名：先摘标签、再与 genkiai-attach 的路径合流（同一条校验/复制链）
  const legacy = extractLegacySendFileTags(trailing.text, opts.projectRoot);
  const text = legacy.text;
  const failures: OutboundAttachmentFailure[] = malformed
    ? [{ path: "genkiai-attach block", reason: "malformed or not closed at the end of the reply" }]
    : [];
  const requested: string[] = [...legacy.paths];

  for (const block of blocks) {
    if (block.kind !== "genkiai-attach") continue;
    try {
      const parsed = JSON.parse(block.body) as { paths?: unknown };
      if (!Array.isArray(parsed.paths)) throw new Error("paths must be an array");
      for (const path of parsed.paths) {
        if (typeof path !== "string" || !path.trim()) {
          failures.push({ path: String(path), reason: "path must be a non-empty string" });
        } else {
          requested.push(path.trim());
        }
      }
    } catch (error) {
      failures.push({ path: "genkiai-attach block", reason: `invalid JSON: ${error instanceof Error ? error.message : String(error)}` });
    }
  }

  const accepted = requested.slice(0, OUTBOUND_ATTACHMENTS_PER_MESSAGE);
  for (const path of requested.slice(OUTBOUND_ATTACHMENTS_PER_MESSAGE)) {
    failures.push({ path, reason: `message limit is ${OUTBOUND_ATTACHMENTS_PER_MESSAGE} attachments` });
  }

  const attachments: AttachmentRef[] = [];
  // 普通文本轮必须是严格 no-op：不能因为附件存储暂不可用，反过来污染没有请求交付文件的回复。
  if (accepted.length === 0) return { text, attachments, failures };

  let rootReal: string;
  let projectUploadsReal: string;
  let globalUploadsRoot: string;
  // 2026-09-24 uid 隔离：源侧（项目 / Assistant 树）经该单元的助手读。
  // 拆分 1-6：uploads 分区一侧（分区 lstat / realpath、副本落盘、复核、失败清理）同样经缝 —— 分区是席位要读的租户树，
  // 按分区路径选身份（`unitFsFor(分区)` = `uploads/<分区>`，接入端以自己的身份）。两侧各一个 fs，谁的树谁的身份。
  const src = unitFsFor(opts.projectRoot);
  const dst = unitFsFor(opts.projectUploadsDir);
  try {
    rootReal = await src.realpath(opts.projectRoot);
    // W7（决议 41 ①）· 与 http.ts 两条上传路径同一把闸：关着 mkdir + 755；开着分区由根助手建（2750）、缺席 ⇒ 抛（fail-closed），
    // 不自己 mkdir 出一个继承不到单元私有组的目录。审 #1 [0]。
    await prepareUploadPartition(opts.projectUploadsDir);
    const partitionInfo = await dst.lstat(opts.projectUploadsDir);
    if (!partitionInfo.isDirectory() || partitionInfo.isSymbolicLink()) throw new Error("project uploads partition is not a real directory");
    projectUploadsReal = await dst.realpath(opts.projectUploadsDir);
    // uploads 根本身不在分区那道缝里（`uploads/<分区>` 只认分区之内）⇒ 按它自己的路径选缝（`top/uploads`）
    globalUploadsRoot = await unitFsFor(dirname(opts.projectUploadsDir)).realpath(dirname(opts.projectUploadsDir));
    const partitionRelative = relative(globalUploadsRoot, projectUploadsReal);
    if (!partitionRelative || partitionRelative === ".." || partitionRelative.startsWith(`..${sep}`) || isAbsolute(partitionRelative)) {
      throw new Error("project uploads partition escapes the uploads root");
    }
  } catch (error) {
    return {
      text,
      attachments,
      failures: [...failures, { path: "project", reason: `attachment storage is unavailable: ${error instanceof Error ? error.message : String(error)}` }],
    };
  }

  for (const requestedPath of accepted) {
    let destination: string | null = null;
    try {
      if (isAbsolute(requestedPath)) throw new Error(`absolute paths are not allowed — nobody outside this host can open a host path; write the file under the deliverable root (${opts.projectRoot}) and attach it by a relative path`);
      const escapesRoot = (rel: string): boolean => !rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
      let lexicalSource = resolve(rootReal, requestedPath);
      if (escapesRoot(relative(rootReal, lexicalSource))) {
        // 席位把路径按它 Bash 当时所在的子目录写（`../attachments/x.zip`），不是按根写 —— 2026-10-19 mars 的 Mail Assistant 就是这样被拒的。
        // 去掉开头的 `..` 段再按根解析一次：只在那个文件真在根内时才采纳（下面的 realpath / 排除 / 类型检查全部照走）；仍不在根内 ⇒ 拒。
        const inner = requestedPath.replace(/^(?:\.\.(?:[\\/]+|$))+/, "");
        const retried = inner && inner !== requestedPath ? resolve(rootReal, inner) : null;
        const retriedOk = retried !== null && !escapesRoot(relative(rootReal, retried)) && (await src.lstat(retried).then((st) => st.isFile(), () => false));
        if (!retriedOk) throw new Error(`path must name a file inside the project root (${opts.projectRoot}); write it relative to that root, not to your shell's current directory`);
        lexicalSource = retried;
      }

      const sourceReal = await src.realpath(lexicalSource);
      const sourceRelative = relative(rootReal, sourceReal);
      if (!sourceRelative || sourceRelative === ".." || sourceRelative.startsWith(`..${sep}`) || isAbsolute(sourceRelative)) {
        throw new Error("resolved path escapes the project root");
      }
      if (sourceReal === globalUploadsRoot || sourceReal.startsWith(globalUploadsRoot + sep)) {
        throw new Error("files from uploads partitions cannot be re-attached");
      }
      // R8-T3-3 / T299 · 与 /file 同一张排除（任何项目的密钥文件名与 .git、Studio 数据目录、主项目的平台目录 / 会话库）：Studio 不替席位把它们复制成附件。
      // 请求的写法也判：`.aws/config` 里的 `.aws` 是指向普通名字目录的 symlink 时，真实路径不带密钥名
      if (readPathDenied(opts.projectRoot, rootReal, lexicalSource, sourceReal)) {
        throw new Error("this path is a secret file (KEYS.md, .env, private keys, .git) or belongs to the Studio control plane (data directory, platform keys) and cannot be attached");
      }

      const lexicalInfo = await src.lstat(lexicalSource);
      if (lexicalInfo.isSymbolicLink()) throw new Error("symbolic links are not allowed");
      const sourceInfo = await src.stat(sourceReal);
      if (!sourceInfo.isFile()) throw new Error("path is not a regular file");
      // S1·TOCTOU：stat 之后 sourceReal 仍解析到它自己，下面按这次 stat 的身份拷（fs-contain.ts stillResolvesToItself）
      if (!(await stillResolvesToItself(src, sourceReal))) throw new Error("the file changed while it was being checked; attach it again");
      if (sourceInfo.size > OUTBOUND_ATTACHMENT_MAX_BYTES) throw new Error("file exceeds the 200 MiB limit");

      const safeBase = basename(sourceReal).replace(/[^a-zA-Z0-9._-]+/g, "_") || "attachment";
      // 2-6：副本的条目名就是附件 id（记录只带它，不带落盘路径）
      const id = `ai-${randomUUID()}-${safeBase}`;
      const target = resolve(projectUploadsReal, id);
      // 独占创建（从前 `createWriteStream(…, { flags: "wx" })`；1-5 review minor 10 起缝上有 `exclusive`）：落点已被任何条目占着（含悬空链接）
      // ⇒ EEXIST。那一项不是我们建的 —— 失败清理不许删它，所以 EEXIST 时不把它记成 destination
      try {
        // A1 · 边拷边数字节：stat（上面 sourceInfo.size）之后文件又长大的，拷到超限当场中止整条管线 —— 不再把超大文件整条落完盘
        // 才靠事后的 copied.size 判（那一刀太晚）。有界计数的写法复用 units/control-copy.ts 的 Transform。
        let copiedBytes = 0;
        const bounded = new Transform({
          transform(chunk: Buffer, _enc, done) {
            copiedBytes += chunk.length;
            done(copiedBytes > OUTBOUND_ATTACHMENT_MAX_BYTES ? new Error("file exceeded the 200 MiB limit while being copied") : null, chunk);
          },
        });
        // S1·TOCTOU：只拷上面批过的那一份（按 fd 核对 dev/ino，fs-contain.ts）—— 批准之后同名换成密钥文件 / 根外的链接 ⇒ ESTALE，不落副本
        await pipeline(src.readStream(sourceReal, { dev: sourceInfo.dev, ino: sourceInfo.ino }), bounded, dst.writeStream(target, { exclusive: true }));
      } catch (err) {
        if ((err as { code?: unknown } | null)?.code !== "EEXIST") destination = target;
        throw (err as { code?: unknown } | null)?.code === "EEXIST" ? new Error("attachment destination already exists") : err;
      }
      destination = target;
      const copied = await dst.lstat(destination);
      if (!copied.isFile() || copied.isSymbolicLink()) throw new Error("copied output is not a regular file");
      if (copied.size > OUTBOUND_ATTACHMENT_MAX_BYTES) throw new Error("file exceeded the 200 MiB limit while being copied");
      // 开着 640（组 = 分区 setgid 继承的单元私有组 ⇒ 只有该单元读得到）/ 关着 644 —— 与上传落盘同款；席位 umask 077 下写流只落 0600
      await finalizeUploadFile(destination);
      attachments.push(attachmentRef({ id, name: basename(sourceReal), size: copied.size }));
    } catch (error) {
      if (destination) await dst.rm(destination, { force: true }).catch(() => undefined);
      failures.push({ path: requestedPath, reason: error instanceof Error ? error.message : String(error) });
    }
  }

  return { text, attachments, failures };
}


export function formatOutboundAttachmentFailures(failures: readonly OutboundAttachmentFailure[]): string {
  if (failures.length === 0) return "";
  return failures.map((failure) => `⚠️ Attachment rejected: \`${failure.path}\` — ${failure.reason}.`).join("\n");
}

function extractTrailingBlocks(rawText: string): { text: string; blocks: TrailingBlock[]; malformed: boolean } {
  let remaining = rawText.trimEnd();
  const protocolSuffix: string[] = [];
  const protocolLineRe = /(?:^|\n)[ \t]*(AUTORUN_DONE|PLAN_CONTINUE|REVIEW_REQUIRED[:：][ \t]*\d+)$/;
  while (true) {
    const protocol = remaining.match(protocolLineRe);
    if (!protocol || protocol.index === undefined) break;
    protocolSuffix.unshift(protocol[1] ?? "");
    remaining = remaining.slice(0, protocol.index).trimEnd();
  }
  const peeled: TrailingBlock[] = [];
  const blockRe = /(?:^|\n)(```(genkiai-attach|genkiai-file)[ \t]*\r?\n([\s\S]*?)\r?\n```)[ \t]*$/;
  while (true) {
    const match = remaining.match(blockRe);
    if (!match || match.index === undefined) break;
    peeled.unshift({ kind: match[2] as TrailingBlock["kind"], whole: match[1] ?? "", body: match[3] ?? "" });
    remaining = remaining.slice(0, match.index).trimEnd();
  }

  const preserved = peeled.filter((block) => block.kind !== "genkiai-attach").map((block) => block.whole);
  const text = [remaining, ...preserved, ...protocolSuffix].filter(Boolean).join("\n\n").trim();
  const markerAt = remaining.lastIndexOf(OUTBOUND_ATTACHMENT_MARKER);
  if (markerAt < 0) return { text, blocks: peeled, malformed: false };
  return { text: [remaining.slice(0, markerAt).trim(), ...protocolSuffix].filter(Boolean).join("\n\n"), blocks: peeled, malformed: true };
}
