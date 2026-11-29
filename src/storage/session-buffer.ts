import { mkdir, readFile, writeFile, readdir, unlink, appendFile, rename, stat, link, truncate, open, type FileHandle } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import type { SessionBufferManager } from "./types.js";
import { getAppTimezone } from "../shared/datetime.js";
import { createLayerLogger } from "../shared/logger.js";

const log = createLayerLogger("session-buffer");

/**
 * Layer 0: SessionBuffer
 *
 * Active sessions: data/sessions/session_<key>.txt
 * Archived history: data/sessions/history/<date>_<key>.txt
 *
 * After distillation, active files are archived (appended to today's history),
 * then deleted. History files stay for cross-day recall until `pruneHistory`
 * removes them (per-key byte cap + retention window; the memory service runs it
 * on every stack, see TenantStores.pruneL0History).
 *
 * Reads that a tenant can trigger (`countLines` / `linesNewestFirst` /
 * `readRecent` / `removeLines`) go through the file in `L0_READ_CHUNK` pieces:
 * memory use does not grow with the size of the history. `countLines` and
 * `linesNewestFirst` / `readRecent` also stop after a byte budget per call
 * (`L0_COUNT_READ_BYTES` / caller's `maxBytes`).
 *
 * Writes to the files of one key (`append`, `archive` / `archiveHead`,
 * `removeLines`, `pruneHistory`) run one at a time under a per-key lock in this
 * process. A forget rewrite reads the file and then renames a new copy over it:
 * without the lock, a line that `append` wrote in between would be lost.
 *
 * The lock covers one `FileSessionBuffer` instance only. The main stack distills
 * in a worker thread, and the worker opens its own instance
 * (`workers/distill-worker.ts`), so its `archive` / `archiveHead` do not enter
 * this lock. They stay apart from `append` through the rename snapshot, and from
 * forget / clear through `Distiller.runExclusive`.
 */

/** 读 L0 文件时一次 read 的字节数。 */
export const L0_READ_CHUNK = 64 * 1024;
/** 一行 L0 的字节上限：比任何写入方写得出的一行都长（席位 append 一条 ≤ 20 000 字符、落盘 ≤ 约 60 KB，`/mcp` 体上限 4 MiB）。只防坏文件：超过的行逐行读的路径跳过、不攒进内存。 */
export const L0_MAX_LINE_BYTES = 5 * 1024 * 1024;
/** `readRecent` 一次最多倒着读多少字节（跨文件合计）。 */
export const L0_RECENT_READ_BYTES = 8 * 1024 * 1024;
/** `countLines` / `countActiveLines` 一次最多读多少字节（跨文件合计）；没读到的字节按读过部分的平均行长估行数。 */
export const L0_COUNT_READ_BYTES = 16 * 1024 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;
const NEWLINE = Buffer.from("\n");
const EMPTY = Buffer.alloc(0);
const TIMESTAMP_SAMPLE = new Date(0).toISOString();

/** L0 一行的落盘形状。`append` 与配额的字节预留共用这一个函数。 */
export function l0Line(role: string, content: string, timestamp: string): string {
  const escaped = content.replace(/\\/g, "\\\\").replace(/\n/g, "\\n");
  return `[${timestamp}] ${role}: ${escaped}\n`;
}

/** 一行 L0 落盘后的确切字节数（转义后的正文 + 前缀 + 换行；ISO 时间戳定长 24 字符）。 */
export function l0LineBytes(role: string, content: string): number {
  return Buffer.byteLength(l0Line(role, content, TIMESTAMP_SAMPLE), "utf-8");
}

/** 一个文件数过的行与字节：`bytesRead < size` ⇒ 预算用完时没读完，`lines` 只是读过那段里的整行数。 */
export interface L0FileCount {
  lines: number;
  bytesRead: number;
  size: number;
}

/** 一个文件里非空的行数。按块读，只数换行，不攒内容。最多读 `budget.left` 字节（读多少扣多少）。读不了 = 全 0。 */
export async function countL0Lines(path: string, budget: { left: number } = { left: Infinity }): Promise<L0FileCount> {
  let fh: FileHandle;
  try {
    fh = await open(path, "r");
  } catch {
    return { lines: 0, bytesRead: 0, size: 0 };
  }
  try {
    const size = (await fh.stat()).size;
    const buf = Buffer.allocUnsafe(L0_READ_CHUNK);
    let n = 0;
    let inLine = false;
    let pos = 0;
    let eof = false;
    while (budget.left > 0) {
      const { bytesRead } = await fh.read(buf, 0, Math.min(buf.length, budget.left), pos);
      if (bytesRead === 0) {
        eof = true;
        break;
      }
      pos += bytesRead;
      budget.left -= bytesRead;
      const view = buf.subarray(0, bytesRead);
      for (let i = 0; i < view.length; ) {
        const nl = view.indexOf(0x0a, i);
        if (nl === -1) {
          inLine = true;
          break;
        }
        if (nl > i || inLine) n++;
        inLine = false;
        i = nl + 1;
      }
    }
    const complete = eof || pos >= size;
    return { lines: complete && inLine ? n + 1 : n, bytesRead: pos, size: complete ? pos : size };
  } finally {
    await fh.close();
  }
}

/** 按顺序数这些文件，跨文件合计最多读 `maxBytes` 字节；读不到的字节按读过部分的平均行长估（`estimated: true`）。 */
async function countFiles(paths: string[], maxBytes: number): Promise<{ lines: number; estimated: boolean }> {
  const budget = { left: maxBytes };
  let lines = 0;
  let read = 0;
  let unread = 0;
  for (const p of paths) {
    const c = await countL0Lines(p, budget);
    lines += c.lines;
    read += c.bytesRead;
    unread += c.size - c.bytesRead;
  }
  if (unread <= 0) return { lines, estimated: false };
  return { lines: lines + (read > 0 && lines > 0 ? Math.round((unread * lines) / read) : 0), estimated: true };
}

/**
 * 从文件尾往前逐行给出（最新的先出）。每次 read `L0_READ_CHUNK`，读的字节记在 `budget.left` 里，用完就停（被截断的半行丢掉）。
 * 超过 `L0_MAX_LINE_BYTES` 的行跳过。
 */
async function* linesBackward(path: string, budget: { left: number }): AsyncGenerator<string> {
  let fh: FileHandle;
  try {
    fh = await open(path, "r");
  } catch {
    return;
  }
  try {
    let pos = (await fh.stat()).size;
    let carry: Buffer = EMPTY;
    let skipping = false;
    // 一块缓冲反复用：给出去的行都是 toString 出来的副本，carry 也是拷出来的
    const chunk = Buffer.allocUnsafe(L0_READ_CHUNK);
    while (pos > 0 && budget.left > 0) {
      const len = Math.min(L0_READ_CHUNK, pos, budget.left);
      pos -= len;
      budget.left -= len;
      const { bytesRead } = await fh.read(chunk, 0, len, pos);
      const data = chunk.subarray(0, bytesRead);
      let end = data.length;
      for (;;) {
        const nl = end > 0 ? data.lastIndexOf(0x0a, end - 1) : -1;
        if (nl === -1) break;
        if (skipping) {
          skipping = false;
        } else {
          const piece = data.subarray(nl + 1, end);
          const line = carry.length ? Buffer.concat([piece, carry]) : piece;
          if (line.length > 0) yield line.toString("utf-8");
        }
        carry = EMPTY;
        end = nl;
      }
      if (!skipping && end > 0) {
        carry = carry.length ? Buffer.concat([data.subarray(0, end), carry]) : Buffer.from(data.subarray(0, end));
        if (carry.length > L0_MAX_LINE_BYTES) {
          carry = EMPTY;
          skipping = true;
        }
      }
    }
    if (pos === 0 && !skipping && carry.length > 0) yield carry.toString("utf-8");
  } finally {
    await fh.close();
  }
}

/** 每日历史的保留策略（按租户取自配额，见 memory-quota.ts）。0 = 这一条不设。 */
export interface L0HistoryPolicy {
  /** 一个键的 L0 全部文件（活动缓冲 + 保留上下文 + 每日历史）合计上限；超了从最旧那天的历史删起，活动缓冲与上下文不删。 */
  maxBytes: number;
  /** 每日历史只留最近这么多天（按文件名里的 UTC 日期）。 */
  maxDays: number;
}

export class FileSessionBuffer implements SessionBufferManager {
  private dir: string;
  private historyDir: string;

  constructor(dataDir?: string) {
    this.dir = dataDir ?? resolve(process.cwd(), "data", "sessions");
    this.historyDir = join(this.dir, "history");
  }

  /** Absolute path to the active sessions directory (consumed by keyword-search). */
  get sessionsDir(): string {
    return this.dir;
  }

  async initialize(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    await mkdir(this.historyDir, { recursive: true });
    await this.recoverInterruptedArchives();
    log.info({ dir: this.dir }, "SessionBuffer initialized");
  }

  /** Replay any `.archiving.tmp` files left behind by an interrupted archive
   *  (process crash between rename and final delete). Re-runs the archive flow
   *  starting from the snapshot file. Idempotent on the source: if the source
   *  active session has already moved on, we still archive the snapshot — at
   *  worst this produces a duplicate history append, which is recoverable;
   *  losing the snapshot would silently drop session data. */
  private async recoverInterruptedArchives(): Promise<void> {
    let files: string[];
    try {
      files = await readdir(this.dir);
    } catch {
      return;
    }
    // archiveHead 的中间文件：内容在快照里还有一份，留下的只是崩溃残渣
    for (const f of files) {
      if (f.endsWith(".carry.tmp")) await unlink(join(this.dir, f)).catch(() => undefined);
    }
    const tmps = files.filter((f) => f.endsWith(".archiving.tmp"));
    for (const tmp of tmps) {
      const tmpPath = join(this.dir, tmp);
      // Derive sessionKey by reversing the file naming scheme.
      // Format: session_<sanitizedKey>.txt.archiving.tmp
      const m = tmp.match(/^session_(.+)\.txt\.archiving\.tmp$/);
      if (!m) {
        log.warn({ tmp }, "Unrecognized archiving.tmp filename — skipping");
        continue;
      }
      try {
        await this.archiveFromSnapshot(m[1]!, tmpPath);
        log.info({ tmp }, "Recovered interrupted archive");
      } catch (err) {
        log.error({ tmp, err }, "Failed to recover interrupted archive — leaving .tmp in place");
      }
    }
  }

  /** 按键的写锁的队尾（键 = sanitize 之后的名字）。 */
  private readonly keyLocks = new Map<string, Promise<void>>();

  /** 同一个键的写一个接一个跑（本进程）。不可重入：锁里不要再调 `append` / `archive` / `removeLines` 等公开写方法。 */
  private async withKeyLock<T>(safeKey: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.keyLocks.get(safeKey) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((r) => {
      release = r;
    });
    const tail = prev.then(() => mine);
    this.keyLocks.set(safeKey, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.keyLocks.get(safeKey) === tail) this.keyLocks.delete(safeKey);
    }
  }

  async append(sessionKey: string, role: string, content: string): Promise<void> {
    const path = this.getPath(sessionKey);
    const line = l0Line(role, content, new Date().toISOString());

    await this.withKeyLock(this.sanitize(sessionKey), async () => {
      try {
        await appendFile(path, line, "utf-8");
      } catch (err) {
        log.error({ sessionKey, err }, "Failed to append to session buffer");
        throw err;
      }
    });
  }

  async read(sessionKey: string): Promise<string> {
    // Merge retained context (from previous distillation) with active session
    let context = "";
    try {
      context = await readFile(this.getContextPath(sessionKey), "utf-8");
    } catch { /* no context file */ }

    const active = await this.readActive(sessionKey);

    if (context && active) return context + active;
    return context || active;
  }

  /**
   * Read ONLY the active session file, skipping the retained context_ tail.
   * The context_ portion was already distilled in a previous run — the
   * Distiller must use this method so those lines are never re-extracted.
   */
  async readActive(sessionKey: string): Promise<string> {
    try {
      return await readFile(this.getPath(sessionKey), "utf-8");
    } catch {
      return ""; // no active session
    }
  }

  /** Last-modified time (epoch ms) of the active session file, or null if absent.
   *  Used as an activity proxy after daemon restart (empty lastActivity map). */
  async getLastModified(sessionKey: string): Promise<number | null> {
    try {
      const s = await stat(this.getPath(sessionKey));
      return s.mtimeMs;
    } catch {
      return null;
    }
  }

  async listSessions(): Promise<string[]> {
    try {
      const files = await readdir(this.dir);
      return files
        .filter((f) => f.startsWith("session_") && f.endsWith(".txt"))
        .map((f) => f.slice("session_".length, -".txt".length));
    } catch {
      return [];
    }
  }

  async delete(sessionKey: string): Promise<void> {
    const path = this.getPath(sessionKey);
    try {
      await unlink(path);
      log.info({ sessionKey }, "Session buffer deleted");
    } catch {
      // Already deleted or doesn't exist
    }
  }

  /** Number of recent messages to retain as context after archival */
  private retainCount = 10;

  /** Get path for the context file (retained messages, invisible to listSessions) */
  private getContextPath(sessionKey: string): string {
    return join(this.dir, `context_${this.sanitize(sessionKey)}.txt`);
  }

  async archive(sessionKey: string): Promise<void> {
    return this.withKeyLock(this.sanitize(sessionKey), async () => {
      // Snapshot the active session by renaming it to `.archiving.tmp` BEFORE
      // doing any I/O. Appends that wait on the key lock then land in a fresh
      // session file, and if the process crashes mid-archive, the
      // `.archiving.tmp` survives and `recoverInterruptedArchives()` replays it
      // on next startup.
      const sourcePath = this.getPath(sessionKey);
      const snapshotPath = `${sourcePath}.archiving.tmp`;
      try {
        await rename(sourcePath, snapshotPath);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ENOENT") return; // No active session — nothing to archive.
        log.error({ sessionKey, err }, "Failed to snapshot session for archive");
        return;
      }
      await this.archiveFromSnapshot(this.sanitize(sessionKey), snapshotPath);
    });
  }

  /**
   * 只归档活动缓冲**开头的 `head`**（蒸馏刚处理完的那一段），其余原样留在活动缓冲里等下一段。
   * 返回 true = 活动缓冲里还有没蒸馏的内容。
   *
   * 顺序：先改名成快照 → 把快照里 head 之后的部分放回活动位置 → 快照截到只剩 head → 走原有的归档流程。整段在按键写锁里，等锁的 append 在这之后才写。
   * 放回用硬链接（目标已存在就失败，不会盖掉已有的行）；目标已经在（本进程的写都在锁里，只剩别的写入方这一种可能）就接在后面 ——
   * 行都带时间戳，顺序错位不丢行。`.carry.tmp` 始终只是快照里已有内容的副本，崩溃后启动时直接删；
   * 快照则照常由 recoverInterruptedArchives 归档，最坏是历史里多几行重复。
   */
  async archiveHead(sessionKey: string, head: string): Promise<boolean> {
    return this.withKeyLock(this.sanitize(sessionKey), async () => {
      const sourcePath = this.getPath(sessionKey);
      const snapshotPath = `${sourcePath}.archiving.tmp`;
      try {
        await rename(sourcePath, snapshotPath);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "ENOENT") log.error({ sessionKey, err }, "Failed to snapshot session for archive");
        return false;
      }
      const safeKey = this.sanitize(sessionKey);
      let content = "";
      try {
        content = await readFile(snapshotPath, "utf-8");
      } catch (err) {
        log.error({ snapshotPath, err }, "Failed to read archiving snapshot");
        return false;
      }
      // 开头对不上（缓冲在蒸馏期间被改写过）或没有剩余：整份归档，与 archive() 同一结果
      if (!head || !content.startsWith(head) || content.length === head.length) {
        await this.archiveFromSnapshot(safeKey, snapshotPath);
        return false;
      }
      const rest = content.slice(head.length);
      const carryPath = `${sourcePath}.carry.tmp`;
      try {
        await writeFile(carryPath, rest, "utf-8");
        try {
          await link(carryPath, sourcePath);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
          await appendFile(sourcePath, rest, "utf-8");
        }
        await unlink(carryPath).catch(() => undefined);
        await truncate(snapshotPath, Buffer.byteLength(head, "utf-8"));
      } catch (err) {
        // 没做成：快照还是完整的一份，整份归档（都在历史里；剩余部分若已放回，只是在历史里多一份重复）
        log.error({ sessionKey, err }, "Failed to keep the undistilled rest of the session — archiving the whole buffer");
        await unlink(carryPath).catch(() => undefined);
        await this.archiveFromSnapshot(safeKey, snapshotPath);
        return false;
      }
      await this.archiveFromSnapshot(safeKey, snapshotPath);
      return true;
    });
  }

  /** Archive flow once a `.archiving.tmp` snapshot exists. Caller has already
   *  isolated the source from concurrent writers via rename. */
  private async archiveFromSnapshot(safeKey: string, snapshotPath: string): Promise<void> {
    let content = "";
    try {
      content = await readFile(snapshotPath, "utf-8");
    } catch (err) {
      log.error({ snapshotPath, err }, "Failed to read archiving snapshot");
      return;
    }
    if (!content.trim()) {
      await unlink(snapshotPath).catch(() => undefined);
      return;
    }

    // Determine the date from the first line's timestamp, fallback to today
    const dateMatch = content.match(/^\[(\d{4}-\d{2}-\d{2})/);
    const date = dateMatch?.[1] ?? new Date().toISOString().slice(0, 10);

    const historyPath = join(this.historyDir, `${date}_${safeKey}.txt`);
    try {
      await appendFile(historyPath, content, "utf-8");

      // Retain the last N messages in a separate context file (not session_*)
      // so listSessions() won't pick them up for re-distillation
      const lines = content.split("\n").filter(Boolean);
      const retained = lines.slice(-this.retainCount);
      if (retained.length > 0) {
        const contextPath = join(this.dir, `context_${safeKey}.txt`);
        await writeFile(contextPath, retained.join("\n") + "\n", "utf-8");
        log.info({ safeKey, date, retained: retained.length }, "Session archived, context retained");
      }

      // Finally drop the snapshot. If unlink fails the next startup's
      // recoverInterruptedArchives() will replay (idempotent on history
      // append — at worst we get duplicate lines in history, which is
      // recoverable; losing the snapshot would silently drop the session).
      await unlink(snapshotPath);
    } catch (err) {
      log.error({ safeKey, snapshotPath, err }, "Failed to archive session — snapshot left for recovery");
    }
  }

  /** Read retained context (for history injection after distillation) */
  async readContext(sessionKey: string): Promise<string> {
    try {
      return await readFile(this.getContextPath(sessionKey), "utf-8");
    } catch {
      return "";
    }
  }

  async readHistory(
    sessionKey: string,
    limit: number,
  ): Promise<Array<{ role: string; content: string; timestamp?: string }>> {
    const safeKey = this.sanitize(sessionKey);

    // Find all history files for this session key, sorted by date descending
    let files: string[];
    try {
      const all = await readdir(this.historyDir);
      files = all
        .filter((f) => f.endsWith(`_${safeKey}.txt`))
        .sort()
        .reverse(); // newest first
    } catch {
      return [];
    }

    // Also include the active session file (current, not yet archived)
    const activeContent = await this.read(sessionKey);

    const messages: Array<{ role: string; content: string; timestamp?: string }> = [];

    // Parse active session first (most recent)
    if (activeContent) {
      this.parseLines(activeContent, messages);
    }

    if (messages.length >= limit) {
      return messages.slice(-limit);
    }

    // Then read history files (newest day first) until we have enough
    for (const file of files) {
      if (messages.length >= limit) break;
      try {
        const content = await readFile(join(this.historyDir, file), "utf-8");
        const older: Array<{ role: string; content: string; timestamp?: string }> = [];
        this.parseLines(content, older);
        // Prepend older messages before current ones
        messages.unshift(...older);
      } catch {
        // Skip unreadable files
      }
    }

    return this.dedupMessages(messages).slice(-limit);
  }

  async readToday(
    sessionKey: string,
    timezone?: string,
  ): Promise<Array<{ role: string; content: string; timestamp?: string }>> {
    const tz = timezone ?? getAppTimezone();
    // en-CA locale yields YYYY-MM-DD. Format both "now" and each message's
    // timestamp in the target timezone, keep only the same-date lines.
    const fmt = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    const today = fmt.format(new Date());
    const safeKey = this.sanitize(sessionKey);

    // Only open history files whose filename date can plausibly contain
    // local-today content, instead of parsing the entire history. Filenames
    // carry the UTC date of the archived snapshot's first line, which for
    // local-today messages can differ from the local date by up to a day in
    // either direction (timezone offset), plus sessions that span midnight —
    // a -2/+1 day pad keeps the filter safe while skipping old files.
    const candidateDates = new Set<string>();
    for (let offsetDays = -2; offsetDays <= 1; offsetDays++) {
      candidateDates.add(
        new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10),
      );
    }

    const messages: Array<{ role: string; content: string; timestamp?: string }> = [];
    try {
      const all = await readdir(this.historyDir);
      const files = all
        .filter((f) => f.endsWith(`_${safeKey}.txt`) && candidateDates.has(f.slice(0, 10)))
        .sort(); // oldest → newest, keeps output chronological
      for (const file of files) {
        try {
          const content = await readFile(join(this.historyDir, file), "utf-8");
          this.parseLines(content, messages);
        } catch {
          // Skip unreadable files
        }
      }
    } catch {
      // History dir missing — fall through to active session only
    }

    // Active session (+ retained context) last — most recent
    const activeContent = await this.read(sessionKey);
    if (activeContent) {
      this.parseLines(activeContent, messages);
    }

    return this.dedupMessages(messages).filter((m) => {
      if (!m.timestamp) return false;
      const d = new Date(m.timestamp);
      if (Number.isNaN(d.getTime())) return false;
      return fmt.format(d) === today;
    });
  }

  // ─── Internal ───────────────────────────────────────────────────────────

  /** Drop duplicate messages (same timestamp|role|content), keeping the first
   *  occurrence in array order. read() prepends the retained `context_` tail
   *  (last 10 lines of the newest archive), which also lives in that day's
   *  history file — so readHistory/readToday would otherwise return the
   *  boundary lines twice. */
  private dedupMessages(
    msgs: Array<{ role: string; content: string; timestamp?: string }>,
  ): Array<{ role: string; content: string; timestamp?: string }> {
    const seen = new Set<string>();
    return msgs.filter((m) => {
      const key = `${m.timestamp ?? ""}|${m.role}|${m.content}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  private parseLines(
    content: string,
    out: Array<{ role: string; content: string; timestamp?: string }>,
  ): void {
    const lines = content.split("\n").filter(Boolean);
    for (const line of lines) {
      const match = line.match(/^\[(.+?)\]\s+(User|Assistant):\s+(.+)$/);
      if (!match) continue;
      const timestamp = match[1];
      const role = match[2] === "User" ? "user" : "assistant";
      const text = match[3]!.replace(/\\n/g, "\n").replace(/\\\\/g, "\\");
      out.push({ role, content: text, timestamp });
    }
  }

  private getPath(sessionKey: string): string {
    const safe = this.sanitize(sessionKey);
    return join(this.dir, `session_${safe}.txt`);
  }

  private getHistoryPath(date: string, sessionKey: string): string {
    const safe = this.sanitize(sessionKey);
    return join(this.historyDir, `${date}_${safe}.txt`);
  }

  private sanitize(key: string): string {
    return FileSessionBuffer.safeKey(key);
  }

  /** 文件名里的键形状（keyword-search / 席位记忆的精确匹配扫描共用同一条规则）。 */
  static safeKey(key: string): string {
    return key.replace(/[^a-zA-Z0-9_\-@:#]/g, "_");
  }

  /** T237 · 活动缓冲的行数（L0 阈值蒸馏判据；无文件 = 0）。按块数换行，最多读 `L0_COUNT_READ_BYTES`，再大就是估的。 */
  async countActiveLines(sessionKey: string): Promise<number> {
    return (await countFiles([this.getPath(sessionKey)], L0_COUNT_READ_BYTES)).lines;
  }

  /**
   * 该键全部 L0 文件（`filesOf`）的行数合计。按块数换行，内存只用一块；最新的文件先数，跨文件合计最多读 `maxBytes` 字节。
   * 历史比预算大时，没读到的那部分按读过部分的平均行长估（`estimated: true`）—— 继承来的几百 MB 历史也只读 16 MiB。
   */
  async countLines(sessionKey: string, maxBytes: number = L0_COUNT_READ_BYTES): Promise<{ lines: number; estimated: boolean }> {
    return countFiles((await this.filesOf(sessionKey)).sort((a, b) => basename(b).localeCompare(basename(a))), maxBytes);
  }

  /**
   * 该键的 L0 行，最新的先出：活动缓冲 → 保留上下文 → 每日历史（日期倒序），每个文件从尾往前读。
   * 全程最多读 `maxBytes` 字节（跨文件合计），读到就停。不含归档快照（它的内容已经在活动缓冲或历史里）。
   */
  async *linesNewestFirst(sessionKey: string, maxBytes: number): AsyncGenerator<string> {
    const files = (await this.filesOf(sessionKey)).filter((f) => !f.endsWith(".archiving.tmp")).sort((a, b) => basename(b).localeCompare(basename(a)));
    const budget = { left: maxBytes };
    for (const f of files) {
      if (budget.left <= 0) return;
      yield* linesBackward(f, budget);
    }
  }

  /** 最近 `limit` 条消息（时间正序，去重）。与 `readHistory` 同一结果形状，但只倒着读到够数或读满 `maxBytes` 为止。 */
  async readRecent(sessionKey: string, limit: number, maxBytes: number = L0_RECENT_READ_BYTES): Promise<Array<{ role: string; content: string; timestamp?: string }>> {
    const out: Array<{ role: string; content: string; timestamp?: string }> = [];
    if (limit <= 0) return out;
    const seen = new Set<string>();
    for await (const line of this.linesNewestFirst(sessionKey, maxBytes)) {
      const one: Array<{ role: string; content: string; timestamp?: string }> = [];
      this.parseLines(line, one);
      const m = one[0];
      if (!m) continue;
      const k = `${m.timestamp ?? ""}|${m.role}|${m.content}`;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(m);
      if (out.length >= limit) break;
    }
    return out.reverse();
  }

  /** 活动缓冲的字节数（配额判据；无文件 = 0）。只 stat，不读内容。 */
  async activeBytes(sessionKey: string): Promise<number> {
    try {
      return (await stat(this.getPath(sessionKey))).size;
    } catch {
      return 0;
    }
  }

  /** T237 · 该键在 L0 的全部文件（活动 / 保留上下文 / 归档快照 / 每日历史）—— 精确匹配，不许前缀重叠误伤别的键。 */
  async filesOf(sessionKey: string): Promise<string[]> {
    const safe = this.sanitize(sessionKey);
    const out: string[] = [];
    for (const name of [`session_${safe}.txt`, `context_${safe}.txt`, `session_${safe}.txt.archiving.tmp`]) {
      const p = join(this.dir, name);
      try {
        await stat(p);
        out.push(p);
      } catch {
        /* absent */
      }
    }
    try {
      for (const f of await readdir(this.historyDir)) if (f.endsWith(`_${safe}.txt`) && /^\d{4}-\d{2}-\d{2}_/.test(f)) out.push(join(this.historyDir, f));
    } catch {
      /* no history dir */
    }
    return out;
  }

  /** T237 review#1 · 遗忘：把该键全部 L0 文件里**内容含 needle**（大小写不敏感子串，对落盘的转义正文比）的行删掉（文件删空就整个删），
   *  返回删掉的行数。不做就会在下一次蒸馏里把「已遗忘」的事实重新抽回 L1。
   *  逐文件流式改写：按块读、留下的行写进 `<file>.forget.tmp`，再 rename 回去 —— 内存只用一块加一行。
   *  超过 `L0_MAX_LINE_BYTES` 的行（坏文件）原样留下、不比对。 */
  async removeLines(sessionKey: string, needle: string): Promise<number> {
    const lower = needle.toLowerCase();
    if (!lower) return 0;
    return this.withKeyLock(this.sanitize(sessionKey), async () => {
      let removed = 0;
      let failed = 0;
      for (const f of await this.filesOf(sessionKey)) {
        if (f.endsWith(".archiving.tmp")) continue;
        try {
          removed += await this.removeLinesIn(f, lower);
        } catch (err) {
          // 这个文件里要删的行还在（recall 读得到、下一次蒸馏会抽回来）：别的文件照删，最后报错，不回成功
          failed++;
          log.error({ sessionKey, file: basename(f), err: (err as Error).message }, "forget: could not rewrite an L0 file");
        }
      }
      if (removed) log.info({ sessionKey, removed }, "Session buffer lines removed (forget)");
      if (failed) throw new Error(`forget incomplete: ${failed} conversation log file(s) could not be rewritten, so matching lines are still stored. Retry later.`);
      return removed;
    });
  }

  /** 一个文件的流式遗忘。返回这个文件里删掉的行数（没删就不动文件）。文件已经不在 = 0；别的读写 / 改名错误都抛出。 */
  private async removeLinesIn(file: string, lower: string): Promise<number> {
    let src: FileHandle;
    try {
      src = await open(file, "r");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return 0;
      throw err;
    }
    const tmp = `${file}.forget.tmp`;
    let removed = 0;
    let kept = 0;
    try {
      const dst = await open(tmp, "w");
      try {
        const buf = Buffer.allocUnsafe(L0_READ_CHUNK);
        // 留下的行先拷进这一块输出缓冲，满了写一次（读写各一块缓冲反复用）
        const out = Buffer.allocUnsafe(L0_READ_CHUNK);
        let outLen = 0;
        let carry: Buffer = EMPTY;
        let passthrough = false;
        const flush = async (): Promise<void> => {
          if (!outLen) return;
          await dst.write(out, 0, outLen);
          outLen = 0;
        };
        const emit = async (b: Buffer): Promise<void> => {
          if (outLen + b.length > out.length) await flush();
          if (b.length > out.length) {
            await dst.write(b);
            return;
          }
          b.copy(out, outLen);
          outLen += b.length;
        };
        const decide = async (line: Buffer): Promise<void> => {
          if (line.length === 0) return;
          const text = line.toString("utf-8");
          const m = text.match(/^\[[^\]]+\]\s+\w+:\s+(.*)$/);
          if ((m ? m[1]! : text).toLowerCase().includes(lower)) {
            removed++;
            return;
          }
          kept++;
          await emit(line);
          await emit(NEWLINE);
        };
        for (let pos = 0; ; ) {
          const { bytesRead } = await src.read(buf, 0, buf.length, pos);
          if (bytesRead === 0) break;
          pos += bytesRead;
          const view = buf.subarray(0, bytesRead);
          let i = 0;
          while (i < view.length) {
            const nl = view.indexOf(0x0a, i);
            const end = nl === -1 ? view.length : nl;
            const piece = view.subarray(i, end);
            if (passthrough) {
              await emit(nl === -1 ? piece : view.subarray(i, nl + 1));
              if (nl !== -1) passthrough = false;
            } else if (nl === -1) {
              carry = Buffer.concat([carry, piece]);
              if (carry.length > L0_MAX_LINE_BYTES) {
                kept++;
                await emit(carry);
                carry = EMPTY;
                passthrough = true;
              }
            } else {
              await decide(carry.length ? Buffer.concat([carry, piece]) : piece);
              carry = EMPTY;
            }
            i = end + 1;
          }
        }
        if (passthrough) await emit(NEWLINE);
        else await decide(carry);
        await flush();
      } finally {
        await dst.close();
      }
    } catch (err) {
      await src.close().catch(() => undefined);
      await unlink(tmp).catch(() => undefined);
      throw err;
    }
    await src.close().catch(() => undefined);
    if (removed === 0) {
      await unlink(tmp).catch(() => undefined);
    } else if (kept === 0) {
      await unlink(tmp).catch(() => undefined);
      await unlink(file).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== "ENOENT") throw err;
      });
    } else {
      try {
        await rename(tmp, file);
      } catch (err) {
        await unlink(tmp).catch(() => undefined);
        throw err;
      }
    }
    return removed;
  }

  /**
   * 每日历史的保留：先按 `maxDays` 删窗口外的日子，再按 `maxBytes` 从最旧那天删起，直到该键合计（含活动缓冲、上下文、快照）不超上限。
   * 只删 `history/` 下的文件；活动缓冲与上下文的量由 `namespace_l0_bytes` 管着。返回删掉的文件数与字节数。
   */
  async pruneHistory(policy: L0HistoryPolicy, now: Date = new Date()): Promise<{ files: number; bytes: number }> {
    if (policy.maxDays <= 0 && policy.maxBytes <= 0) return { files: 0, bytes: 0 };
    let names: string[];
    try {
      names = await readdir(this.historyDir);
    } catch {
      return { files: 0, bytes: 0 };
    }
    const byKey = new Map<string, Array<{ name: string; date: string }>>();
    for (const name of names) {
      const m = name.match(/^(\d{4}-\d{2}-\d{2})_(.+)\.txt$/);
      if (!m) continue;
      const list = byKey.get(m[2]!) ?? [];
      list.push({ name, date: m[1]! });
      byKey.set(m[2]!, list);
    }
    let files = 0;
    let bytes = 0;
    const drop = async (name: string, size: number): Promise<void> => {
      try {
        await unlink(join(this.historyDir, name));
        files++;
        bytes += size;
      } catch {
        /* gone */
      }
    };
    const sizeOf = async (p: string): Promise<number> => {
      try {
        return (await stat(p)).size;
      } catch {
        return 0;
      }
    };
    for (const [safe, list] of byKey) await this.withKeyLock(safe, async () => {
      list.sort((a, b) => a.date.localeCompare(b.date));
      let keep = list;
      if (policy.maxDays > 0) {
        const cutoff = new Date(now.getTime() - policy.maxDays * DAY_MS).toISOString().slice(0, 10);
        keep = [];
        for (const f of list) {
          if (f.date < cutoff) await drop(f.name, await sizeOf(join(this.historyDir, f.name)));
          else keep.push(f);
        }
      }
      if (policy.maxBytes > 0 && keep.length) {
        const sized = [];
        for (const f of keep) sized.push({ ...f, size: await sizeOf(join(this.historyDir, f.name)) });
        let total = sized.reduce((n, f) => n + f.size, 0);
        for (const name of [`session_${safe}.txt`, `context_${safe}.txt`, `session_${safe}.txt.archiving.tmp`]) total += await sizeOf(join(this.dir, name));
        for (const f of sized) {
          if (total <= policy.maxBytes) break;
          await drop(f.name, f.size);
          total -= f.size;
        }
      }
    });
    if (files) log.info({ dir: this.dir, files, bytes }, "L0 history pruned (retention window / per-key cap)");
    return { files, bytes };
  }

  /** T237 · 清空记忆：删掉该键的全部 L0 文件。返回删掉的文件数。文件已经不在不算错；别的删除错误在删完其余文件后抛出
   *  （清空 / 删席位就回 500，删席位不作废令牌，下次还能重试）。 */
  async purge(sessionKey: string): Promise<number> {
    return this.withKeyLock(this.sanitize(sessionKey), async () => {
      const files = await this.filesOf(sessionKey);
      let deleted = 0;
      let failed = 0;
      for (const f of files) {
        try {
          await unlink(f);
          deleted++;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
          failed++;
          log.error({ sessionKey, file: basename(f), err: (err as Error).message }, "clear: could not delete an L0 file");
        }
      }
      if (deleted) log.info({ sessionKey, files: deleted }, "Session buffer purged");
      if (failed) throw new Error(`clear incomplete: ${failed} conversation log file(s) could not be deleted, so they are still stored. Retry later.`);
      return deleted;
    });
  }
}
