import { existsSync, mkdirSync, statSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { createLayerLogger } from "../shared/logger.js";

const log = createLayerLogger("graph-db");

type SqlValue = null | number | bigint | string | Uint8Array;

/**
 * 图此刻用不了：句柄没开，手里的文件已经不是路径上那个（被删 / 被换 / 被挪走），或 SQLite 报的是环境错（磁盘满 / I/O 错 / 只读 / 损坏 /
 * 锁等不开，见 `storageFault`）。API 映射 503 `graph_unreachable`；蒸馏不把它记进会话的失败计数。`cause` 是 SQLite 的原始错误（有的话）。
 */
export class GraphUnavailableError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "GraphUnavailableError";
  }
}

export interface FileIdent {
  dev: number;
  ino: number;
}

const sameFile = (a: FileIdent | null, b: FileIdent | null): boolean => !!a && !!b && a.dev === b.dev && a.ino === b.ino;

/** 路径上此刻那个文件的身份（设备号 + inode）；不在 ⇒ null，stat 本身失败 ⇒ 抛。 */
const identOf = (file: string): FileIdent | null => {
  const st = statSync(file, { throwIfNoEntry: false });
  return st ? { dev: st.dev, ino: st.ino } : null;
};

/**
 * SQLite 结果码里属于「环境」的那些（低 8 位；扩展码如 SQLITE_IOERR_WRITE = 10 | n<<8）：不是代码写错，而是图此刻读不了 / 写不进。
 * SQL 逻辑错（1）、约束（19）、类型不符（20）、误用（21）、参数越界（25）不在这里：那是 bug，要原样抛出去（API 500 + error 日志）。
 */
const SQLITE_ENV_CODES: Record<number, string> = {
  3: "SQLITE_PERM",
  5: "SQLITE_BUSY",
  6: "SQLITE_LOCKED",
  7: "SQLITE_NOMEM",
  8: "SQLITE_READONLY",
  10: "SQLITE_IOERR",
  11: "SQLITE_CORRUPT",
  13: "SQLITE_FULL",
  14: "SQLITE_CANTOPEN",
  15: "SQLITE_PROTOCOL",
  26: "SQLITE_NOTADB",
};

/**
 * `node:sqlite` 抛的错长这样：`code: "ERR_SQLITE_ERROR"`、`errcode`（可能是扩展码）、`errstr`。环境类 ⇒ 翻成 `GraphUnavailableError`
 * （原始错误挂在 `cause`），其它 ⇒ null（调用方原样抛）。文件身份没变、句柄也好好的时候磁盘满 / I/O 错就是从这里出来的。
 */
export const storageFault = (err: unknown, file: string): GraphUnavailableError | null => {
  if (!(err instanceof Error) || (err as { code?: unknown }).code !== "ERR_SQLITE_ERROR") return null;
  const errcode = Number((err as { errcode?: unknown }).errcode);
  const name = SQLITE_ENV_CODES[errcode & 0xff];
  if (!name) return null;
  const code = errcode > 0xff ? `${name} ${errcode}` : name;
  return new GraphUnavailableError(`graph store I/O fault: ${err.message} [${code}] (${file}) — check the memory host's disk and this file`, err);
};

/** 图里一个节点在 `edge` 表里的键：三层节点共用一张边表，激活扩散才能跨层走（Fragment → Event → Fragment）。 */
export const fragmentKey = (memoryId: string): string => `F:${memoryId}`;
export const eventKey = (eventId: string): string => `E:${eventId}`;
/** Concept 按 (userId, name) 定位；0x1F 分隔，名字里不会出现。 */
export const conceptKey = (userId: string, name: string): string => `C:${userId}\u001f${name}`;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS fragment (
  memoryId       TEXT PRIMARY KEY,
  userId         TEXT NOT NULL,
  contentSummary TEXT NOT NULL DEFAULT '',
  rawVector      TEXT NOT NULL DEFAULT '',
  timestamp      TEXT NOT NULL DEFAULT '',
  lastAccessed   TEXT NOT NULL DEFAULT '',
  accessCount    INTEGER NOT NULL DEFAULT 0,
  decayScore     REAL NOT NULL DEFAULT 1,
  emotionTag     TEXT NOT NULL DEFAULT '',
  archived       INTEGER NOT NULL DEFAULT 0,
  lastDecayAt    TEXT
);
CREATE INDEX IF NOT EXISTS fragment_user_ts ON fragment(userId, timestamp);
CREATE TABLE IF NOT EXISTS event (
  eventId          TEXT PRIMARY KEY,
  userId           TEXT NOT NULL,
  eventType        TEXT NOT NULL DEFAULT '',
  dateRange        TEXT NOT NULL DEFAULT '[]',
  involvedConcepts TEXT NOT NULL DEFAULT '[]',
  outcome          TEXT NOT NULL DEFAULT '',
  decayScore       REAL NOT NULL DEFAULT 1,
  lastAccessed     TEXT NOT NULL DEFAULT '',
  accessCount      INTEGER NOT NULL DEFAULT 0,
  archived         INTEGER NOT NULL DEFAULT 0,
  lastDecayAt      TEXT
);
CREATE INDEX IF NOT EXISTS event_user_accessed ON event(userId, lastAccessed);
CREATE TABLE IF NOT EXISTS concept (
  userId        TEXT NOT NULL,
  name          TEXT NOT NULL,
  nodeType      TEXT NOT NULL,
  properties    TEXT NOT NULL DEFAULT '{}',
  beliefHistory TEXT,
  createdAt     TEXT,
  updatedAt     TEXT,
  PRIMARY KEY (userId, name)
);
CREATE INDEX IF NOT EXISTS concept_user_type ON concept(userId, nodeType);
CREATE TABLE IF NOT EXISTS profile (
  userId    TEXT PRIMARY KEY,
  text      TEXT NOT NULL DEFAULT '',
  version   INTEGER NOT NULL DEFAULT 0,
  updatedAt TEXT NOT NULL DEFAULT '',
  updatedBy TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS profile_history (
  userId    TEXT NOT NULL,
  version   INTEGER NOT NULL,
  text      TEXT NOT NULL DEFAULT '',
  updatedAt TEXT NOT NULL DEFAULT '',
  updatedBy TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (userId, version)
);
CREATE TABLE IF NOT EXISTS edge (
  src TEXT NOT NULL,
  rel TEXT NOT NULL,
  dst TEXT NOT NULL,
  PRIMARY KEY (src, rel, dst)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS edge_dst ON edge(dst, rel);
`;

/**
 * 记忆图的落盘存储：一个栈一个 SQLite 文件（`node:sqlite`，进程内嵌入、无常驻服务）。
 * 三张节点表（fragment / event / concept）+ 一张边表；租户隔离 = 各自的文件。
 * 页缓存每库封顶 2 MB，文件不打开就不占内存 —— 一台记忆主机能放的 Space 数由磁盘决定，不由内存决定。
 * 同一文件允许多个连接（主站蒸馏 worker 线程自己开一个）：WAL + busy_timeout。
 *
 * **句柄只认打开时路径上那个文件**（设备号 + inode）。文件被删、被换、被挪走之后常驻句柄照样读写得动 —— 写进去的东西落在
 * 一个已不在路径上的文件里，重启即丢，换上去的文件则永远读不到。所以每次读写之前先比一次身份（一次 stat，约 1 µs），
 * 对不上就抛 `GraphUnavailableError`；原来那个文件回到路径上（同一个 inode）即自动恢复，不用重开。
 */
export class GraphDb {
  private db: DatabaseSync | null = null;
  private stmts = new Map<string, StatementSync>();
  /** 打开那一刻路径上的文件身份 */
  private ident: FileIdent | null = null;
  /** 打开那一刻的边车（`-wal` / `-shm`）：句柄开着它们的 inode 就不会被复用，`detach` 靠这个认「是不是我的」 */
  private sidecars: Array<{ path: string; ino: number }> = [];
  private inTx = false;

  constructor(readonly file: string) {}

  /**
   * `expect` = 另一条连接（主线程）手里那个文件的身份：路径上此刻不是它 ⇒ 抛 `GraphUnavailableError`、不开连接。
   * 两条连接各指一个库文件会共用路径上那份 WAL，所以第二条连接（蒸馏 worker）只许开在同一个文件上。
   */
  open(expect?: FileIdent): void {
    if (this.db) return;
    if (expect && !sameFile(identOf(this.file), expect)) {
      throw new GraphUnavailableError(`graph file on disk is not the one the main connection holds (${this.file})`);
    }
    mkdirSync(dirname(this.file), { recursive: true });
    const created = !existsSync(this.file);
    const db = this.native(() => new DatabaseSync(this.file));
    try {
      db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000; PRAGMA cache_size=-2000;");
      // SQLite 自带的 lower() 只折 ASCII；子串召回要与 JS 的大小写折叠一致（西里尔 / 带重音的拉丁字母）
      db.function("icontains", { deterministic: true }, (hay, needle) =>
        typeof hay === "string" && typeof needle === "string" && hay.toLowerCase().includes(needle.toLowerCase()) ? 1 : 0,
      );
      db.exec(SCHEMA);
      this.ident = identOf(this.file);
      if (expect && !sameFile(this.ident, expect)) {
        throw new GraphUnavailableError(`graph file on disk is not the one the main connection holds (${this.file})`);
      }
      this.sidecars = ["-wal", "-shm"].flatMap((suffix) => {
        const id = identOf(this.file + suffix);
        return id ? [{ path: this.file + suffix, ino: id.ino }] : [];
      });
    } catch (err) {
      db.close();
      this.ident = null;
      this.sidecars = [];
      throw storageFault(err, this.file) ?? err;
    }
    this.db = db;
    // 新建要单独留一行：一个本该有数据的栈突然从空文件开始，日志里得查得到是哪一刻
    log.info({ file: this.file }, created ? "graph store created" : "graph store opened");
  }

  private handle(): DatabaseSync {
    if (!this.db) throw new GraphUnavailableError("graph store not open");
    return this.db;
  }

  /** 这个句柄打开的那个文件的身份（没开 ⇒ null）；交给同一文件上的第二条连接做 `open(expect)`。 */
  identity(): FileIdent | null {
    return this.db && this.ident ? { ...this.ident } : null;
  }

  /**
   * 手里的文件还是不是路径上那个：是 ⇒ null；不是（被删 / 被换 / 被挪走 / 句柄没开 / stat 失败）⇒ 原因。
   * 只要一次 stat，可以放在请求路径上。
   */
  stale(): string | null {
    if (!this.db || !this.ident) return "graph store not open";
    let cur: FileIdent | null;
    try {
      cur = identOf(this.file);
    } catch (err) {
      return `graph file cannot be checked: ${err instanceof Error ? err.message : String(err)}`;
    }
    if (!cur) return "graph file is gone from disk";
    if (cur.dev !== this.ident.dev || cur.ino !== this.ident.ino) return "graph file on disk is not the one this store opened (replaced)";
    return null;
  }

  /** 每个读写入口先过这一道（事务里只在 BEGIN 前过一次）。 */
  private guard(): void {
    if (this.inTx) return;
    const why = this.stale();
    if (why) throw new GraphUnavailableError(`${why} (${this.file})`);
  }

  /** 跑一段 SQLite 原生调用：环境类错误（磁盘满 / I/O 错 / 只读 / 损坏 / 锁等不开）翻成 `GraphUnavailableError`，别的原样抛。 */
  private native<T>(fn: () => T): T {
    try {
      return fn();
    } catch (err) {
      throw storageFault(err, this.file) ?? err;
    }
  }

  private stmt(sql: string): StatementSync {
    let s = this.stmts.get(sql);
    if (!s) {
      s = this.handle().prepare(sql);
      this.stmts.set(sql, s);
    }
    return s;
  }

  all<T = Record<string, unknown>>(sql: string, ...params: SqlValue[]): T[] {
    this.guard();
    return this.native(() => this.stmt(sql).all(...params)) as T[];
  }

  get<T = Record<string, unknown>>(sql: string, ...params: SqlValue[]): T | undefined {
    this.guard();
    return this.native(() => this.stmt(sql).get(...params)) as T | undefined;
  }

  /** 返回受影响的行数 */
  run(sql: string, ...params: SqlValue[]): number {
    this.guard();
    return Number(this.native(() => this.stmt(sql).run(...params)).changes);
  }

  /** 一个写事务；fn 抛错即回滚。fn 必须同步（事务不能跨 await，否则别的调用会混进来）。 */
  tx<T>(fn: () => T): T {
    this.guard();
    const db = this.handle();
    this.native(() => db.exec("BEGIN IMMEDIATE"));
    this.inTx = true;
    try {
      const out = fn();
      this.native(() => db.exec("COMMIT"));
      return out;
    } catch (err) {
      // SQLite 自己已经回滚掉的事务（磁盘满 / I/O 错）再 ROLLBACK 会抛 "no transaction is active" —— 不能让它盖住原始错误
      try {
        db.exec("ROLLBACK");
      } catch {
        /* 事务已不在 */
      }
      throw err;
    } finally {
      this.inTx = false;
    }
  }

  /**
   * 活探：先比文件身份（被删 / 被换 ⇒ 抛），再另开一个只读连接从磁盘上读一次、确认四张表都在（文件读不了 / 被就地清空 ⇒ 抛 ——
   * 常驻句柄有页缓存，只问它看不出来），最后走一次常驻句柄（句柄关了会抛）。返回往返毫秒。
   */
  ping(): number {
    const t0 = Date.now();
    this.guard();
    this.native(() => {
      const probe = new DatabaseSync(this.file, { readOnly: true });
      try {
        const row = probe.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('fragment', 'event', 'concept', 'edge')").get() as { n?: number } | undefined;
        if (Number(row?.n ?? 0) !== 4) throw new Error(`graph file has ${Number(row?.n ?? 0)} of its 4 tables`);
      } finally {
        probe.close();
      }
    });
    this.get("SELECT count(*) AS n FROM sqlite_master");
    return Date.now() - t0;
  }

  /**
   * 激活扩散的图遍历：从 seed 出发、不分边的方向和类型，返回 maxHops 跳以内每个可达节点的最短跳数（不含 seed 自己）。
   * 路径可以穿过别的层（片段 —PART_OF→ 事件 ←PART_OF— 片段 是 2 跳）。
   */
  reach(seed: string, maxHops: number): Map<string, number> {
    const hops = new Map<string, number>();
    let frontier = [seed];
    for (let depth = 1; depth <= maxHops && frontier.length > 0; depth++) {
      const batch = JSON.stringify(frontier);
      const rows = this.all<{ n: string }>(
        `SELECT dst AS n FROM edge WHERE src IN (SELECT value FROM json_each(?))
         UNION
         SELECT src AS n FROM edge WHERE dst IN (SELECT value FROM json_each(?))`,
        batch,
        batch,
      );
      frontier = [];
      for (const { n } of rows) {
        if (n === seed || hops.has(n)) continue;
        hops.set(n, depth);
        frontier.push(n);
      }
    }
    return hops;
  }

  /** 连边（重复连是幂等的）。两端节点在不在由调用方先查 —— 这里不查。 */
  link(src: string, rel: string, dst: string): void {
    this.run("INSERT OR IGNORE INTO edge(src, rel, dst) VALUES(?, ?, ?)", src, rel, dst);
  }

  private dropEdges(keys: string[]): void {
    if (keys.length === 0) return;
    const batch = JSON.stringify(keys);
    this.run("DELETE FROM edge WHERE src IN (SELECT value FROM json_each(?))", batch);
    this.run("DELETE FROM edge WHERE dst IN (SELECT value FROM json_each(?))", batch);
  }

  /** 删片段连同它的边（只删属于 userId 的）。 */
  deleteFragments(memoryIds: string[], userId: string): void {
    if (memoryIds.length === 0) return;
    this.tx(() => {
      const owned = this.all<{ memoryId: string }>("SELECT memoryId FROM fragment WHERE userId = ? AND memoryId IN (SELECT value FROM json_each(?))", userId, JSON.stringify(memoryIds)).map((r) => r.memoryId);
      this.dropEdges(owned.map(fragmentKey));
      this.run("DELETE FROM fragment WHERE userId = ? AND memoryId IN (SELECT value FROM json_each(?))", userId, JSON.stringify(owned));
    });
  }

  /** 删事件连同它的边（只删属于 userId 的）。 */
  deleteEvents(eventIds: string[], userId: string): void {
    if (eventIds.length === 0) return;
    this.tx(() => {
      const owned = this.all<{ eventId: string }>("SELECT eventId FROM event WHERE userId = ? AND eventId IN (SELECT value FROM json_each(?))", userId, JSON.stringify(eventIds)).map((r) => r.eventId);
      this.dropEdges(owned.map(eventKey));
      this.run("DELETE FROM event WHERE userId = ? AND eventId IN (SELECT value FROM json_each(?))", userId, JSON.stringify(owned));
    });
  }

  /** 删概念连同它的边。 */
  deleteConcepts(names: string[], userId: string): void {
    if (names.length === 0) return;
    this.tx(() => {
      this.dropEdges(names.map((n) => conceptKey(userId, n)));
      this.run("DELETE FROM concept WHERE userId = ? AND name IN (SELECT value FROM json_each(?))", userId, JSON.stringify(names));
    });
  }

  /** 删光一个 userId 名下的三层节点和它们的边。 */
  deleteUser(userId: string): void {
    this.tx(() => {
      const keys = [
        ...this.all<{ memoryId: string }>("SELECT memoryId FROM fragment WHERE userId = ?", userId).map((r) => fragmentKey(r.memoryId)),
        ...this.all<{ eventId: string }>("SELECT eventId FROM event WHERE userId = ?", userId).map((r) => eventKey(r.eventId)),
        ...this.all<{ name: string }>("SELECT name FROM concept WHERE userId = ?", userId).map((r) => conceptKey(userId, r.name)),
      ];
      this.dropEdges(keys);
      this.run("DELETE FROM fragment WHERE userId = ?", userId);
      this.run("DELETE FROM event WHERE userId = ?", userId);
      this.run("DELETE FROM concept WHERE userId = ?", userId);
      // 2026-10-23 · 画像块（storage/profile-block.ts）与它的版本历史随命名空间一起清
      this.run("DELETE FROM profile WHERE userId = ?", userId);
      this.run("DELETE FROM profile_history WHERE userId = ?", userId);
    });
  }

  /**
   * 关一个文件已不在路径上的句柄之前的收尾。SQLite 这时关连接既不做 checkpoint 也不删边车，留在路径上的 `-wal` 会被下一个
   * 打开这个路径的连接当成自己的重放进去（实测：换上去的库读出来是旧库的内容）。所以先把 WAL 收进手里的文件（它被挪回来、
   * 或被留作备份时是完整的），收干净了再把属于它的边车从路径上摘掉；没收干净就不摘，宁可留着也不丢已提交的数据。
   */
  private detach(): void {
    const db = this.handle();
    let flushed = false;
    try {
      const row = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy?: number } | undefined;
      flushed = Number(row?.busy ?? 1) === 0;
    } catch (err) {
      log.warn({ file: this.file, err: err instanceof Error ? err.message : String(err) }, "graph store checkpoint failed while detaching");
    }
    if (!flushed) {
      log.warn({ file: this.file }, "graph store file is no longer at its path and its WAL could not be flushed — sidecars left in place");
      return;
    }
    for (const s of this.sidecars) {
      try {
        if (identOf(s.path)?.ino === s.ino) unlinkSync(s.path);
      } catch {
        /* 摘不掉就留着 */
      }
    }
    log.warn({ file: this.file }, "graph store file is no longer at its path — WAL flushed into the detached file, sidecars removed");
  }

  close(): void {
    if (!this.db) return;
    this.stmts.clear();
    let moved = false;
    try {
      const cur = identOf(this.file);
      moved = !!this.ident && (!cur || cur.dev !== this.ident.dev || cur.ino !== this.ident.ino);
    } catch {
      /* 看不清路径上是什么 ⇒ 不动边车 */
    }
    if (moved) this.detach();
    this.db.close();
    this.db = null;
    this.ident = null;
    this.sidecars = [];
    log.info({ file: this.file }, "graph store closed");
  }
}

/**
 * Ebbinghaus 衰减的一行：decayScore *= exp(-deltaDays / tau)，tau = tauBaseDays * (1 + accessCount * accessBonus)。
 * deltaDays 从 refs 里最晚的那个时刻量到 now（整秒）；没有可用时刻或 deltaDays <= 0 ⇒ null（本轮不动这一行）。
 */
export function decayedScore(
  row: { decayScore: number | null; accessCount: number | null; refs: Array<string | null | undefined> },
  opts: { nowIso: string; tauBaseDays: number; accessBonus: number },
): number | null {
  let ref = "";
  for (const t of row.refs) if (typeof t === "string" && t !== "" && t > ref) ref = t;
  if (!ref) return null;
  const deltaDays = Math.trunc((Date.parse(opts.nowIso) - Date.parse(ref)) / 1000) / 86400;
  if (!(deltaDays > 0)) return null;
  return (row.decayScore ?? 1) * Math.exp(-deltaDays / (opts.tauBaseDays * (1 + (row.accessCount ?? 0) * opts.accessBonus)));
}
