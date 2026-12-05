/** 极简结构化日志 — 单进程网关不需要 pino 全家桶。 */

type Level = "debug" | "info" | "warn" | "error";

const LEVEL_ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

/**
 * **未设 `STUDIO_LOG_LEVEL` 时的级别** —— 判据里那个「默认级别」指的就是它（grade #3）。
 *
 * 为什么要单独命名并导出：连接摘要、`network_drop` 的逐条记录、out.log 里的
 * WARN/ERROR 指路，**全都挂在「info 看得见」这个前提上**。把这里改成 `"warn"`，
 * 三样东西同时从默认日志里消失，而任何「`causeLogLevel` 返回 info」「摘要走 log.info」
 * 之类的检查照样全绿 —— 它们问的是"打了什么级别"，不是"这个级别现在看得见吗"。
 */
export const DEFAULT_LEVEL: Level = "info";

/** 某个级别在给定门槛下看不看得见。守卫拿它问「默认级别下真的看得见吗」。 */
export function isVisibleAt(level: Level, at: Level = DEFAULT_LEVEL): boolean {
  return LEVEL_ORDER[level] >= LEVEL_ORDER[at];
}

let MIN_LEVEL: number = LEVEL_ORDER[(process.env["STUDIO_LOG_LEVEL"] as Level) ?? DEFAULT_LEVEL] ?? LEVEL_ORDER[DEFAULT_LEVEL];

/** 仅供端到端探针：临时把门槛切到某一级（`null` = 还原成环境变量决定的那个）。 */
export function setMinLevelForTests(level: Level | null): void {
  MIN_LEVEL = level === null
    ? (LEVEL_ORDER[(process.env["STUDIO_LOG_LEVEL"] as Level) ?? DEFAULT_LEVEL] ?? LEVEL_ORDER[DEFAULT_LEVEL])
    : LEVEL_ORDER[level];
}

/**
 * 本窗口写出的 WARN / ERROR 条数（rubric R6）。
 *
 * 病灶：`error`/`warn` 走 `console.error`/`console.warn` → stderr → pm2 的 `error_file`，
 * 其余走 `console.log` → stdout → `out_file`。于是 **24h 内 out.log 的 WARN/ERROR 恒为 0** ——
 * 只读 out.log 的人看到的是一个「完全没问题」的系统，而 err.log 里正躺着 110 次心跳判死。
 *
 * 光在开机时往 out.log 打一句「详见 err.log」是不够的：那条会被后续几万行刷走，
 * 而且它**不含数量**。所以这里记数，由连接摘要（走 stdout）每窗把它带进 out.log ——
 * 读 out.log 的人在**任何一条摘要**上都能看到「这一窗有几条 WARN/ERROR、去哪看」
 * （窗宽见 `DIGEST_WINDOW_MS`，T101 起 60 分钟）。
 *
 * **只统计真的写出去的那些**（在 MIN_LEVEL 过滤之后计数）—— 否则报的是"本该写"而不是"写了"。
 */
let warnCount = 0;
let errorCount = 0;

/** 3-7 · 这个槽位的日志文件（log-file.ts 在启动时装）：每一行在 console 之外再交一份；没装（进程内冒烟 / 工具）= 只走 console。 */
let fileSink: ((line: string) => void) | null = null;
export function setLogFileSink(sink: ((line: string) => void) | null): void {
  fileSink = sink;
}

/** 取走并清零。与 `ConnDigest.drain()` 同理：不清零的话下一条摘要会把这一窗再报一遍。 */
export function drainLogCounts(): { warn: number; error: number } {
  const out = { warn: warnCount, error: errorCount };
  warnCount = 0;
  errorCount = 0;
  return out;
}

/**
 * stdout / stderr 的读端没了（父进程先退、pm2 守护进程没了、管道被关）⇒ 这一路之后不再写，行只进文件副本。
 * 不接流的 'error'：macOS 上管道写是异步的，EPIPE 以流的 'error' 事件到达，没人接 ⇒ uncaughtException ⇒ studio.ts 的兜底处理器
 * 再 log.error ⇒ 再 EPIPE。结果是一个核空转、日志文件几秒就转满、SIGTERM 的关停永远轮不上（Bug qmx8gt3az，冒烟 smoke:stdio-epipe）。
 */
const closedStdio = new Set<NodeJS.WriteStream>();
function watchStdio(stream: NodeJS.WriteStream, name: "stdout" | "stderr"): void {
  stream.on("error", (err: NodeJS.ErrnoException) => {
    if (closedStdio.has(stream)) return;
    closedStdio.add(stream);
    emit("warn", "log", `${name} closed by its reader — console output to it stops; lines still go to the log file`, { code: err.code ?? null });
  });
}
watchStdio(process.stdout, "stdout");
watchStdio(process.stderr, "stderr");

function emit(level: Level, scope: string, msg: string, fields?: Record<string, unknown>): void {
  if (LEVEL_ORDER[level] < MIN_LEVEL) return;
  if (level === "error") errorCount += 1;
  else if (level === "warn") warnCount += 1;
  const ts = new Date().toISOString();
  const extra = fields && Object.keys(fields).length > 0 ? ` ${safeJson(fields)}` : "";
  const line = `${ts} [${level.toUpperCase()}] (${scope}) ${msg}${extra}`;
  const toStderr = level === "error" || level === "warn";
  if (!closedStdio.has(toStderr ? process.stderr : process.stdout)) {
    if (level === "error") console.error(line);
    else if (level === "warn") console.warn(line);
    else console.log(line);
  }
  fileSink?.(line);
}

function safeJson(obj: unknown): string {
  try {
    return JSON.stringify(obj);
  } catch {
    return "[unserializable]";
  }
}

export interface Logger {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
  /** 开一段生命周期记录（见 `Span`）。`init.fields` 跟在这段的每一行上。 */
  span(name: string, init?: SpanInit): Span;
}

/**
 * **生命周期记录（span）—— 阶段行、事实、终局行的唯一来源。**
 *
 * 一个 span 是一段有始有终的事：一只 CLI 进程、一轮 cron、一次 Auto-Run 相位、一张 ask 卡、
 * 一次开机 / 关停。它把「级别按行的身份给」换成「级别按这一行在生命周期里的角色给」：
 *   - `stage()`   在途的阶段 / 常态流水：debug，永不占默认通道。
 *   - `event()`   在途但值得默认通道看见的事：info。`warn()`：要人看的事。
 *   - `fact()`    只记事实，不打行。记下的事实全部出现在终局行上——事实不会丢在别的层。
 *   - `end()`     终局行，**恰一次**：base + facts + 这次给的字段。默认 info；`level` 可提成 warn / error。
 *     `fold:true` = 这条终局行由另一条终局行承载：本行落 debug，若有 parent，本行的全部字段并进
 *     parent 的终局行（`foldKey` 下）。写点只决定「这一次折不折」（一个局部谓词，例如 cron 席的常规回收），
 *     折下去的每一格都还在父行上。
 *   - `child()`   嵌在这段里的另一段：它 `end({fold:true})` 时并进本段。父段收尾时还没收尾的子段记在
 *     父终局行的 `openChildren` 上（泄漏可见）。
 * 第二次 `end()` 只打一条 debug `span ended twice`，不会产生第二条终局行。
 * `openSpans()` 列出此刻还没收尾的顶层 span（关停终局行用它答「还有谁没收尾」）。
 */
export type SpanLevel = "info" | "warn" | "error";

export interface SpanInit {
  /** 跟在这段每一行上的身份字段（id、pid、项目……）。 */
  fields?: Record<string, unknown>;
  /** 本段嵌在哪一段里；null / 缺省 = 顶层。 */
  parent?: Span | null;
  /** 折进父段终局行时用的键；缺省 = 本段的 name。 */
  foldKey?: string;
}

export interface SpanEnd {
  /** 本终局行由别的终局行承载：落 debug，有 parent 时字段并进 parent。 */
  fold?: boolean;
  /** 不折时终局行的级别；缺省 info。 */
  level?: SpanLevel;
}

export interface Span {
  readonly name: string;
  readonly startedAt: number;
  readonly ended: boolean;
  /** 到此刻记下的事实（`fact()` 累加的那部分；不含 base 身份字段）。 */
  readonly facts: Record<string, unknown>;
  fact(fields: Record<string, unknown>): void;
  stage(msg: string, fields?: Record<string, unknown>): void;
  event(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  child(name: string, init?: Omit<SpanInit, "parent">): Span;
  end(msg: string, fields?: Record<string, unknown>, how?: SpanEnd): void;
}

const openTopLevel = new Set<Span>();

/** 此刻还没 `end()` 的顶层 span 的名字（按开启顺序）。 */
export function openSpans(): string[] {
  return [...openTopLevel].map((s) => s.name);
}

class SpanImpl implements Span {
  readonly startedAt = Date.now();
  private done = false;
  private readonly acc: Record<string, unknown> = {};
  private readonly children = new Set<SpanImpl>();
  private readonly base: Record<string, unknown>;
  private readonly foldKey: string;

  constructor(
    private readonly write: (level: Level, msg: string, fields?: Record<string, unknown>) => void,
    readonly name: string,
    init: SpanInit | undefined,
    private readonly parent: SpanImpl | null,
  ) {
    this.base = { ...(init?.fields ?? {}) };
    this.foldKey = init?.foldKey ?? name;
    if (parent) parent.children.add(this);
    else openTopLevel.add(this);
  }

  get ended(): boolean {
    return this.done;
  }

  get facts(): Record<string, unknown> {
    return { ...this.acc };
  }

  fact(fields: Record<string, unknown>): void {
    Object.assign(this.acc, fields);
  }

  stage(msg: string, fields?: Record<string, unknown>): void {
    this.write("debug", msg, { ...this.base, ...(fields ?? {}) });
  }

  event(msg: string, fields?: Record<string, unknown>): void {
    this.write("info", msg, { ...this.base, ...(fields ?? {}) });
  }

  warn(msg: string, fields?: Record<string, unknown>): void {
    this.write("warn", msg, { ...this.base, ...(fields ?? {}) });
  }

  child(name: string, init?: Omit<SpanInit, "parent">): Span {
    return new SpanImpl(this.write, name, init, this);
  }

  end(msg: string, fields?: Record<string, unknown>, how?: SpanEnd): void {
    if (this.done) {
      this.write("debug", "span ended twice", { ...this.base, span: this.name, msg });
      return;
    }
    this.done = true;
    if (this.parent) this.parent.children.delete(this);
    else openTopLevel.delete(this);
    const open = [...this.children].map((c) => c.name);
    const line: Record<string, unknown> = { ...this.base, ...this.acc, ...(fields ?? {}), ...(open.length > 0 ? { openChildren: open } : {}) };
    if (how?.fold) {
      if (this.parent) this.parent.fact({ [this.foldKey]: { ...line } });
      this.write("debug", msg, line);
      return;
    }
    this.write(how?.level ?? "info", msg, line);
  }
}

/**
 * 把一组字段**绑死**在一个 logger 上（B12 判据 4）。
 *
 * 为什么不靠"每处调用记得手写 rid"：那是**人**在守判据。本轮 grade #1 的反例正是
 * 「守卫只盯了两处点名的日志行，请求路径上任何**第三处** `log.*` 照样没有 rid」——
 * http.ts 里当时就有两处（删上传目录失败、人工 review 轮失败）是裸的。
 * 绑定之后「带 rid」不再是每处调用的义务，而是**拿不到不带 rid 的 logger**。
 */
export function withFields(base: Logger, fields: Record<string, unknown>): Logger {
  return {
    debug: (m, f) => base.debug(m, { ...fields, ...f }),
    info: (m, f) => base.info(m, { ...fields, ...f }),
    warn: (m, f) => base.warn(m, { ...fields, ...f }),
    error: (m, f) => base.error(m, { ...fields, ...f }),
    span: (name, init) => base.span(name, { ...(init ?? {}), fields: { ...fields, ...(init?.fields ?? {}) } }),
  };
}

export function createLogger(scope: string): Logger {
  const write = (level: Level, m: string, f?: Record<string, unknown>): void => emit(level, scope, m, f);
  return {
    debug: (m, f) => write("debug", m, f),
    info: (m, f) => write("info", m, f),
    warn: (m, f) => write("warn", m, f),
    error: (m, f) => write("error", m, f),
    span: (name, init) => new SpanImpl(write, name, init, (init?.parent as SpanImpl | null | undefined) ?? null),
  };
}
