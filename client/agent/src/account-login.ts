/**
 * CLI 登录的驱动（工作包 2-8，E11）—— 从 Studio 的 `cli-login.ts` 里碰凭据的那一半整体搬来：起 `claude auth login` / `claude setup-token`（pty）/
 * `codex login --device-auth`，从输出里认授权链接、设备码、**令牌**，终局落注册表 / 核验凭据落盘（codex auth.json 留在账号 home 0600，单元起席位时经 fd-3 取 refresh_token 换占位的私有副本）。
 *
 * 为什么驱动必须在工作机上：setup-token 的令牌是 CLI 打在 pty 上的 —— 谁读输出谁就见到令牌。所以认令牌、打码、落注册表都在这里，
 * 回给 Studio 的只有 `account.login-event`：链接（url）、设备码（code）、贴错码后的提示（prompt）、终局（done：成败、打过码的失败尾巴、
 * 令牌落没落的布尔、凭据版本变没变）。claude 的一次性授权码从 Studio 经 `account.login-input` 进来、直接写进 CLI 的 stdin，不落任何地方。
 * Studio 那边留着会话视图、顶替 / 取消 / 超时的意图与那几行历史日志（cli-login 冒烟钉着它们的形状）。
 *
 * 判据沿自 cli-login.ts（发现 (p) (r) (s)、audit b60b1ff0 #2、W6 review#1 #3 / review#3 #0、T135、olaf827 逐条保留，注释标了出处）。
 *
 * gemini（Antigravity CLI，`agy acp --login`）：只在终端上问授权码，所以要 pty。起之前把账号家目录备好、把上一份令牌搁开（account-agy.ts）。CLI 先打一条
 * `accounts.google.com` 的授权链接，再问 `Then paste the authorization code, or the full URL of the page you land on, and press Enter:`。链接端出去、
 * 等输入（`awaiting_code`）；用户贴回来的那一串（授权码，或落地页的整条 URL）原样 + `\r` 写进 pty。CLI 打出 `Logged in as <邮箱>` 然后退 0。
 * 成功 = CLI 说登录了（那一行，或退 0）而且令牌文件解析得出 refresh token。非零退出、或贴码之后先出了一行报错 ⇒ 失败，原因取 CLI 的原话；没成 ⇒ 搁开的令牌放回去。
 * 贴进去的那一串在失败尾巴里一律抹掉，不进任何事件 / 日志。
 */
import { existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { ACCOUNT_AGY_LOGIN_INPUT_MAX_BYTES, type AccountLoginDone, type AccountLoginEventFrame, type AccountLoginMode, type AccountProvider } from "@genkiai-studio/shared/agent-protocol";
import { AGY_STATE_DIR, agyEnvDelta, agyTokenLanded, prepareAgyHome, restoreAgyToken, setAsideAgyToken } from "./account-agy.js";
import { PROVIDER_NAME, type AccountRegistry } from "./account-registry.js";
import type { ClaudeUsage } from "./account-usage.js";
import { redactSecrets } from "@genkiai-studio/shared/redact";
import type { Logger } from "./log.js";
import type { InternalChild, InternalSpawnSpec } from "./internal-spawn.js";
import { PtyScreen } from "./pty-screen.js";

/** 发现 (p)：setup-token 是 Ink 界面、stdout 不是 TTY 时一字不出 ⇒ 要 pty；窗口撑到 50×512（0×0 / 80 列会把 300+ 字符的链接折断）。 */
export const LOGIN_PTY = { cols: 512, rows: 50, echo: false } as const;
/** 15 分钟兜底（与 codex 设备码有效期同拍）。 */
export const LOGIN_TIMEOUT_MS = 15 * 60_000;
/** exit 之后等 stdio 收完的宽限（W6 review#3 #0：exit 可能先于最后一块 stdout；孙进程攥着管道时不无限等）。 */
const STDIO_DRAIN_GRACE_MS = 2_000;
const RAW_TAIL_MAX = 4_000;
const ONE_YEAR_MS = 365 * 24 * 60 * 60_000;
/** T135：登录子进程一律不许打开工作机上的浏览器 —— 链接要能在别处授权（`BROWSER=none` 同时把 OAuth 流切到可外部完成的那种）。 */
const NO_LOCAL_BROWSER: Readonly<Record<string, string>> = { BROWSER: "none" };

/** setup-token 吐出的长期令牌形状（固定前缀 `sk-ant-oat`）。 */
const SETUP_TOKEN_RE = /sk-ant-oat[0-9A-Za-z_-]{20,}/;
const redactSetupTokens = (s: string): string => s.replace(new RegExp(SETUP_TOKEN_RE.source, "g"), "sk-ant-oat…");
/** W6 review#1 #3：tail 从 rawTail 整段打码后截取；rawTail 被截过头时丢掉开头那个残词（可能是被截半的令牌尾巴）。 */
const tailFromRaw = (raw: string): string => {
  const red = redactSetupTokens(raw);
  return (raw.length >= RAW_TAIL_MAX ? red.replace(/^\S+/, "") : red).slice(-2000);
};
/** 发现 (s)：≥ 24 字符的字母数字串（令牌碎片 / 链接参数）只留头 6 字符与长度。 */
const mangleLongRuns = (s: string): string => s.replace(/[0-9A-Za-z_-]{24,}/g, (w) => `${w.slice(0, 6)}…(${w.length})`);
function screenDiagnostic(screen: PtyScreen): string | null {
  const lines = screen.tailLines(12);
  return lines.length ? redactSecrets(mangleLongRuns(redactSetupTokens(lines.join("\n")))).slice(0, 1500) : null;
}
/** 到期提示（"valid for 1 year"；单位按词读）。 */
function tokenExpiryFrom(text: string, at: number): number | null {
  const m = /valid\s+for\s+(\d+)\s*(day|week|month|year)s?/i.exec(text);
  if (!m) return null;
  const n = Number(m[1]);
  const day = 24 * 60 * 60_000;
  const unit = (m[2] ?? "").toLowerCase();
  const span = unit === "day" ? day : unit === "week" ? 7 * day : unit === "month" ? 30 * day : 365 * day;
  return Number.isFinite(n) && n > 0 ? at + n * span : null;
}

// eslint-disable-next-line no-control-regex
const OSC8_URL_RE = /\x1b\]8;[^;\x07\x1b]*;(https:\/\/[^\x07\x1b]+)(?:\x07|\x1b\\)/;
// eslint-disable-next-line no-control-regex
const PLAIN_URL_RE = /https:\/\/[^\s"'\x1b\x07]+/;
// eslint-disable-next-line no-control-regex
const OSC_UNTERMINATED_TAIL_RE = /\x1b\][^\x07\x1b]*\x1b?$/;
const DEVICE_CODE_RE = /^[A-Z0-9]{3,8}-[A-Z0-9]{3,8}$/;

/** Gemini 授权链接的开头。 */
const AGY_URL_PREFIX = "https://accounts.google.com/";
/** 链接那一段到哪里为止：一个空行，或紧跟在下一行的贴码提示。 */
const AGY_URL_END_RE = /\n[ \t]*\n|\n[ \t]*Then paste\b/;
/** CLI 说登录成了的那一行。 */
const AGY_LOGGED_IN_RE = /Logged in as\b/;
/** 贴码提示的结尾：这一行里它之后的内容是回显的输入。 */
const AGY_INPUT_ECHO_RE = /(press Enter:)[^\n]*/g;
/** 贴码之后 CLI 打出的报错行（带这些词之一的整行）。 */
const AGY_ERROR_LINE_RE = /^.*\b(?:error|failed|failure|invalid|denied|expired|unauthori[sz]ed|cannot|could ?n[o']t)\b.*$/im;
/** CLI 说登录了 / 报了错之后留给它自己退出的时间；到点还没退 ⇒ 按此刻的事实收局、收掉它。 */
const AGY_SETTLE_MS = 3_000;

/**
 * 从 CLI 的输出（转义序列已去掉）里取授权链接：从 `https://accounts.google.com/` 起，到空行或贴码提示为止。链接是一整行；终端窄的时候 CLI 可能把它
 * 折成几行（续行可带缩进），各行去掉首尾空白接起来。那一段还没收完（后面的空行 / 提示还没到）⇒ null：被 chunk 切半的链接不端出去。
 */
export function agyLoginUrlOf(text: string): string | null {
  const start = text.indexOf(AGY_URL_PREFIX);
  if (start < 0) return null;
  const rest = text.slice(start);
  const end = rest.search(AGY_URL_END_RE);
  if (end < 0) return null;
  let url = "";
  for (const line of rest.slice(0, end).split("\n")) {
    const part = line.trim();
    const run = /^[!-~]+/.exec(part)?.[0] ?? "";
    if (!run) break;
    url += run;
    if (run.length !== part.length) break; // 这一行后面还有别的字：链接到此为止
  }
  // 链接被写成 `<…>` 时结尾的 `>` 不是它的一部分
  if (text[start - 1] === "<" && url.endsWith(">")) url = url.slice(0, -1);
  return url.length > AGY_URL_PREFIX.length ? url : null;
}

function stripAnsi(text: string): string {
  return (
    text
      // eslint-disable-next-line no-control-regex
      .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
      // eslint-disable-next-line no-control-regex
      .replace(/\x1b\[[0-9;]*[GC]/g, " ")
      // eslint-disable-next-line no-control-regex
      .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
      // eslint-disable-next-line no-control-regex
      .replace(/\x1b[()][A-Za-z0-9]|\x1b[>=78]/g, "")
      .replace(/\r\n?/g, "\n")
  );
}

export interface LoginDeps {
  registry: AccountRegistry;
  usage: ClaudeUsage;
  spawn: (spec: InternalSpawnSpec) => InternalChild;
  emit: (frame: Omit<AccountLoginEventFrame, "t">) => void;
  log: Logger;
  /** 隔离开着（单元只认令牌）或显式 token 模式 ⇒ claude 走 setup-token。 */
  tokenMode: boolean;
  /** 接入端用户自己的家目录（gemini：写进账号家目录的两份 shell 文件把 `HOME` 设回它，account-agy.ts `prepareAgyHome`）。 */
  realHome: string;
}

type Stage = "starting" | "awaiting_code" | "awaiting_confirmation" | "done";

/** `LoginSession.input` 的结果：写进 CLI 了（`taken`），或没写、为什么。 */
export type LoginInputResult = { taken: true; reason: null } | { taken: false; reason: string };

const CHILD_GONE = "The sign-in process has already ended or could not be written to, so it did not receive that input. Start the sign-in again.";

/**
 * gemini 账号家目录 → 此刻搁着它旧令牌的那个登录会话。Studio 重开登录是「先发取消、紧跟着发新的 login」，旧会话的 CLI 要过一会儿才退：
 * 新会话已经接手了搁开的令牌，旧会话收尾时不许再去动它（放回去的话，新会话的「令牌落盘了」说的就不是它自己那一次登录）。
 */
const geminiSetAsideOwner = new Map<string, LoginSession>();

/** 一次登录会话（接入端内存里；令牌原文只在 `token` / `rawTail` / `screen` 里过一下手，终局即清）。 */
export class LoginSession {
  readonly mode: AccountLoginMode;
  readonly dir: string;
  private child: InternalChild | null = null;
  private stage: Stage = "starting";
  private url: string | null = null;
  private urlFromOsc8 = false;
  private userCode: string | null = null;
  private tail = "";
  private rawTail = "";
  private ansiTail = "";
  private token: string | null = null;
  private tokenExpiresAt: number | null = null;
  private retryNudged = false;
  private screen: PtyScreen | null;
  private cancelled = false;
  private finalized = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** gemini：账号的家目录（`agy` 进程的 `HOME`）；别家 null。 */
  private readonly home: string | null;
  /** 这一次会话要 pty 吗：setup-token 与 `agy acp --login` 都只在终端上问。 */
  private readonly usePty: boolean;
  /** gemini：贴进去的那一串（授权码或落地页 URL）—— 只为把回显从失败尾巴里抹掉，终局即清。 */
  private lastInput: string | null = null;
  /** gemini：贴码之后 CLI 打出的报错行（原话，已抹码）。 */
  private attemptFailure: string | null = null;
  /** gemini：CLI 打出了 `Logged in as`。 */
  private signedIn = false;
  /** gemini：上一块输出以 `\r` 结尾，它留到下一块前面一起规整行尾（见 `readGemini`）。 */
  private heldCarriageReturn = false;
  private settleTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    readonly ch: string,
    readonly provider: AccountProvider,
    readonly accountId: string,
    private readonly deps: LoginDeps,
  ) {
    const reg = deps.registry;
    const unknown = (): Error => Object.assign(new Error(`Unknown ${PROVIDER_NAME[provider]} account: ${accountId}`), { code: "ENOENT" });
    let home: string | null = null;
    if (provider === "claude") {
      const acc = reg.claude().accounts.find((a) => a.id === accountId);
      if (!acc) throw unknown();
      this.dir = acc.configDir;
      this.mode = deps.tokenMode ? "token" : "file";
    } else if (provider === "codex") {
      const acc = reg.codex().accounts.find((a) => a.id === accountId);
      if (!acc) throw unknown();
      this.dir = acc.home;
      this.mode = "file";
    } else {
      const acc = reg.gemini().accounts.find((a) => a.id === accountId);
      if (!acc) throw unknown();
      home = acc.home;
      this.dir = join(acc.home, AGY_STATE_DIR);
      this.mode = "file";
    }
    this.home = home;
    this.usePty = this.mode === "token" || provider === "gemini";
    this.screen = this.mode === "token" ? new PtyScreen(LOGIN_PTY.rows, LOGIN_PTY.cols) : null;
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }
  /** 起的二进制：claude / codex 与 provider 同名，gemini 的是 `agy`。 */
  get bin(): string {
    return this.provider === "gemini" ? "agy" : this.provider;
  }
  get pty(): { cols: number; rows: number } | null {
    return this.usePty ? { cols: LOGIN_PTY.cols, rows: LOGIN_PTY.rows } : null;
  }

  /**
   * 起 CLI。env：claude 缺省目录 = **删掉** CLAUDE_CONFIG_DIR（显式写上等于换了凭据域），非缺省显式 set；codex 显式 set CODEX_HOME（先建目录：
   * 不存在的 CODEX_HOME 直接拒载）；继承来的 CLAUDE_CODE_OAUTH_TOKEN 一律删（CLI 见到它会跳过登录）。起不来 ⇒ 抛（带 code）。
   * gemini：`agy acp --login`，环境是账号的那一份（account-agy.ts `agyEnvDelta`，经内部 spawn 的 `accountEnv` 在席位白名单之后并入），工作目录是账号的
   * 家目录（不是任何项目）。家目录与旧令牌在起 CLI 之前就位。
   */
  start(): void {
    const env: Record<string, string> = { ...NO_LOCAL_BROWSER };
    const unset = ["CLAUDE_CODE_OAUTH_TOKEN"];
    let args: string[];
    let cwd: string | null = null;
    let accountEnv: Record<string, string | null> | null = null;
    if (this.provider === "claude") {
      if (this.dir === this.deps.registry.claudeDefaultDir) unset.push("CLAUDE_CONFIG_DIR");
      else env["CLAUDE_CONFIG_DIR"] = this.dir;
      args = this.mode === "token" ? ["setup-token"] : ["auth", "login"];
    } else if (this.provider === "codex") {
      env["CODEX_HOME"] = this.dir;
      try {
        mkdirSync(this.dir, { recursive: true });
      } catch {
        /* 建不出来让子进程自己报，错误如实进 failed */
      }
      args = ["login", "--device-auth"];
    } else {
      const home = this.home!;
      prepareAgyHome(home, this.deps.realHome);
      setAsideAgyToken(home);
      geminiSetAsideOwner.set(home, this);
      accountEnv = agyEnvDelta(home);
      args = ["acp", "--login"];
      cwd = home;
    }
    let child: InternalChild;
    try {
      child = this.deps.spawn({
        ctx: { projectId: `cli-login:${this.provider}:${this.accountId}` }, cmd: this.bin, args, env, unset, pty: this.usePty ? LOGIN_PTY : null,
        ...(cwd ? { cwd } : {}), ...(accountEnv ? { accountEnv } : {}),
      });
    } catch (err) {
      this.restoreGemini();
      throw err;
    }
    this.child = child;
    child.proc.stdin?.on("error", () => {}); // CLI 先退时回车 / 授权码的写会 EPIPE；终局由 close 支收
    child.proc.stdout?.on("data", (chunk: Buffer) => this.onChunk(chunk));
    child.proc.stderr?.on("data", (chunk: Buffer) => this.onChunk(chunk));
    child.proc.on("error", (err) => this.onError(err));
    let exited: { code: number | null; signal: NodeJS.Signals | null } | null = null;
    child.proc.on("close", (code, signal) => this.finalize(code, signal));
    child.proc.on("exit", (code, signal) => {
      exited = { code, signal };
      const grace = setTimeout(() => exited && this.finalize(exited.code, exited.signal), STDIO_DRAIN_GRACE_MS);
      grace.unref?.();
    });
    this.timer = setTimeout(() => this.timeout(), LOGIN_TIMEOUT_MS);
    this.timer.unref?.();
  }

  /** claude 的一次性授权码 → CLI stdin。pty 里码包在括号粘贴序列里再跟 `\r`（发现 (r)：长码与回车同块到达会被当整段粘贴、回车被吞）。
   *  gemini：用户贴回来的那一串（授权码或落地页 URL）原样 + `\r`；此后的输出是 CLI 对它的答复，会话不再收输入。超过
   *  `ACCOUNT_AGY_LOGIN_INPUT_MAX_BYTES` 的不写（终端一行送不到那么长）。gemini 在写之前就不再等码（同时到的第二串当场被拒），写没成再回到等码。
   *  `taken` 只在写的回调报成功时为 true（含义见 InternalChild.write）；没写（不在等码、太长、CLI 已经退了 / stdin 已经关了 / 写报错）
   *  ⇒ 会话不推进，`reason` 是给用户看的原因（不含输入本身）。 */
  async input(text: string): Promise<LoginInputResult> {
    const code = text.trim();
    if (!code) return { taken: false, reason: "Code cannot be empty." };
    const child = this.child;
    if (!child || this.stage !== "awaiting_code") return { taken: false, reason: "The sign-in process is not waiting for a code." };
    if (this.provider === "gemini") {
      if (Buffer.byteLength(code, "utf8") > ACCOUNT_AGY_LOGIN_INPUT_MAX_BYTES) {
        return { taken: false, reason: `That is longer than the sign-in process can read in one line (limit: ${ACCOUNT_AGY_LOGIN_INPUT_MAX_BYTES} bytes). Paste the code shown on the page.` };
      }
      this.lastInput = code;
      this.rawTail = "";
      this.tail = "";
      this.stage = "awaiting_confirmation";
      if (await child.write(`${code}\r`)) return { taken: true, reason: null };
      if (this.stage === "awaiting_confirmation") {
        this.stage = "awaiting_code";
        this.lastInput = null;
      }
      return { taken: false, reason: CHILD_GONE };
    }
    if (!(await child.write(this.mode === "token" ? `\x1b[200~${code}\x1b[201~\r` : `${code}\n`))) return { taken: false, reason: CHILD_GONE };
    if (this.mode === "token") {
      this.retryNudged = false;
      this.rawTail = "";
      this.ansiTail = "";
    }
    return { taken: true, reason: null };
  }

  /** Studio 顶替 / 取消 / 自己关停：收掉整棵树（先落 kill intent）；终局帧照发（`cancelled:true`），Studio 按自己记下的意图分流。 */
  cancel(reason: string): void {
    if (this.finalized) return;
    this.cancelled = true;
    this.screen = null; // 被收掉的会话不留屏幕（可能攥着令牌原文）
    void this.child?.terminate("cli_login_stop", { reason });
  }

  private timeout(): void {
    if (this.finalized) return;
    this.deps.log.warn("account login timed out", { provider: this.provider, accountId: this.accountId, ch: this.ch });
    this.cancelled = true;
    void this.child?.terminate("cli_login_stop", { reason: "timeout" });
  }

  private onError(err: Error): void {
    if (this.finalized) return;
    this.restoreGemini();
    this.deps.emit({ ch: this.ch, kind: "error", text: redactSetupTokens(err.message).slice(0, 2000) });
  }

  private note(kind: AccountLoginEventFrame["kind"], text: string | null, extra: Partial<AccountLoginEventFrame> = {}): void {
    this.deps.emit({ ch: this.ch, kind, text, ...extra });
  }

  private onChunk(chunk: Buffer): void {
    if (this.stage === "done") return;
    const raw = chunk.toString("utf8");
    let text = stripAnsi(raw);
    if (this.mode === "token") {
      text = this.readTokenMode(raw, text);
      if ((this.stage as Stage) === "done") return; // readTokenMode 可能认出策略拒绝、当场收局
    } else if (this.provider === "gemini") {
      return this.readGemini(raw);
    } else {
      this.tail = (this.tail + text).slice(-2000);
    }
    this.readUrl(text);
    this.readDeviceCode(text);
  }

  /** gemini 输出里可能带输入的内容一律抹掉：贴码提示那一行提示之后的回显、贴过的那一串本身、≥ 24 字符的长串（发现 (s) 的同一把剪刀）。 */
  private scrubGemini(text: string): string {
    const noEcho = text.replace(AGY_INPUT_ECHO_RE, "$1");
    return mangleLongRuns(this.lastInput ? noEcho.split(this.lastInput).join("…") : noEcho);
  }

  /**
   * gemini 的输出（见文件头）。贴码之前：认授权链接，端出去、等输入。贴码之后（`rawTail` 从那一刻重新攒）：`Logged in as` ⇒ 记下；
   * 报错行 ⇒ 记下原话。两种都给 CLI 一点时间自己退（`settle`）。`rawTail` 跨 chunk 累积；截过头时丢掉开头那半行。
   * 贴错码之后真 CLI 是退出还是再问一次没有测过：两种都按失败收局（它再问，这里也不接着等第二次输入），用户重新起一次登录。
   */
  private readGemini(raw: string): void {
    // 行尾在接起来的原文上规整：pty 的换行是 `\r\n`，被块边界切在中间时逐块规整会多出一个空行，折成几行的链接就在第一行那里被当成收完了。
    // 所以块末尾的 `\r` 留到下一块一起看
    const joined = this.heldCarriageReturn ? `\r${raw}` : raw;
    this.heldCarriageReturn = joined.endsWith("\r");
    const text = stripAnsi(this.heldCarriageReturn ? joined.slice(0, -1) : joined);
    const grown = this.rawTail + text;
    this.rawTail = grown.length > RAW_TAIL_MAX ? grown.slice(-RAW_TAIL_MAX).replace(/^[^\n]*\n?/, "") : grown;
    const scrubbed = this.scrubGemini(this.rawTail);
    this.tail = scrubbed.slice(-2000);
    if (this.lastInput === null) {
      if (this.url) return;
      const url = agyLoginUrlOf(this.rawTail);
      if (!url) return;
      this.url = url;
      this.stage = "awaiting_code";
      this.note("url", url.slice(0, 8192));
      return;
    }
    if (AGY_LOGGED_IN_RE.test(this.rawTail)) {
      this.signedIn = true;
      return this.settle();
    }
    const failed = AGY_ERROR_LINE_RE.exec(scrubbed)?.[0].trim();
    if (!failed) return;
    this.attemptFailure = failed.slice(0, 500);
    this.settle();
  }

  /** CLI 给了答复（登录了 / 报错）：等它自己退出；`AGY_SETTLE_MS` 之后还没退 ⇒ 这里收局，再收掉它。 */
  private settle(): void {
    if (this.settleTimer || this.finalized) return;
    this.settleTimer = setTimeout(() => {
      if (this.finalized) return;
      this.finalized = true;
      this.stage = "done";
      this.stopTimers();
      this.deps.log.info("account login answered but the CLI did not exit — ending it", { provider: this.provider, accountId: this.accountId, ch: this.ch, signedIn: this.signedIn });
      this.concludeGemini(null);
      void this.child?.terminate("cli_login_stop", { reason: this.signedIn ? "signed_in" : "login_failed" });
    }, AGY_SETTLE_MS);
    this.settleTimer.unref?.();
  }

  /** 新令牌已经落盘：删掉搁着的旧令牌；活跃账号换了登录 ⇒ 凭据版本 +1（活着的席位手里还是旧令牌，下一轮前重建）。 */
  private finishGeminiLanded(exit: AccountLoginDone["exit"]): void {
    this.restoreGemini(true);
    const active = this.deps.registry.gemini().active === this.accountId;
    if (active) this.deps.registry.bump("gemini");
    this.clearSecrets();
    this.note("done", null, this.doneFields({ ok: true, verified: "landed", revision: active ? "bumped" : "unchanged" }, exit));
  }

  /** 收掉搁开的旧令牌（`keepNew`：这一次登录的令牌落了 ⇒ 删；否则放回去）。别家 / 没搁过 / 已被更新的会话接手 ⇒ 什么都不做；失败只记日志。 */
  private restoreGemini(keepNew = false): void {
    if (!this.home || geminiSetAsideOwner.get(this.home) !== this) return;
    geminiSetAsideOwner.delete(this.home);
    try {
      restoreAgyToken(this.home, keepNew);
    } catch (err) {
      this.deps.log.warn("gemini token set aside for this sign-in could not be restored", { accountId: this.accountId, err: err instanceof Error ? err.message : String(err) });
    }
  }

  private stopTimers(): void {
    if (this.timer) clearTimeout(this.timer);
    if (this.settleTimer) clearTimeout(this.settleTimer);
    this.timer = null;
    this.settleTimer = null;
  }

  /** 令牌模式：令牌从重建的屏幕行里读、只许变长（发现 (s)）；认出策略拒绝 / 贴错码后替用户按一次 Enter。返回打过码的文本。 */
  private readTokenMode(raw: string, text: string): string {
    this.rawTail = (this.rawTail + text).slice(-RAW_TAIL_MAX);
    this.ansiTail = (this.ansiTail + raw).slice(-RAW_TAIL_MAX);
    this.screen?.feed(raw);
    const screenText = this.screen?.text() ?? this.rawTail;
    const hit = [screenText.match(SETUP_TOKEN_RE)?.[0], this.rawTail.match(SETUP_TOKEN_RE)?.[0]]
      .filter((t): t is string => typeof t === "string")
      .sort((a, b) => b.length - a.length)[0];
    if (hit && hit.length > (this.token?.length ?? 0)) {
      this.token = hit;
      this.tokenExpiresAt = tokenExpiryFrom(screenText, Date.now()) ?? tokenExpiryFrom(this.rawTail, Date.now()) ?? this.tokenExpiresAt;
    } else if (this.token && this.tokenExpiresAt === null) {
      this.tokenExpiresAt = tokenExpiryFrom(screenText, Date.now()) ?? tokenExpiryFrom(this.rawTail, Date.now());
    }
    if (/which\s+this\s+policy\s+does\s+not\s+permit/i.test(this.rawTail)) {
      this.policyBlocked();
      return "";
    }
    this.tail = tailFromRaw(this.rawTail);
    if (this.stage === "awaiting_code" && !this.retryNudged && /Press\s+Enter\s+to\s+retry/i.test(this.rawTail)) this.nudgeRetry();
    return redactSetupTokens(text);
  }

  private policyBlocked(): void {
    this.stage = "done";
    this.finalized = true;
    this.clearSecrets();
    this.deps.log.warn("account setup-token refused by policy", { provider: this.provider, accountId: this.accountId, ch: this.ch });
    this.note("done", "policy_blocked — this organization's policy does not permit long-lived tokens (claude setup-token refused).", this.doneFields({ ok: false, policy: true }));
    void this.child?.terminate("cli_login_stop", { reason: "policy_blocked" });
  }

  /** 贴错码：CLI 停在 "OAuth error: … Press Enter to retry."，此时再贴的码会被当成那一下 Enter 吞掉 —— 替用户按下 Enter，链接可能换新。 */
  private nudgeRetry(): void {
    this.retryNudged = true;
    const err = this.rawTail.match(/OAuth error:[^\n]*/i)?.[0]?.trim() ?? "The CLI rejected that code.";
    this.rawTail = "";
    this.ansiTail = "";
    this.tail = "";
    this.urlFromOsc8 = false;
    this.url = null;
    this.note("prompt", `${err} Paste a fresh code.`, { reset: true });
    void this.child?.write("\r");
  }

  /** 认授权链接（audit b60b1ff0 #2：OSC 8 参数里的整条权威；未终止的 OSC 结尾不做明文回退；明文候选只许变长）。 */
  private readUrl(text: string): void {
    let url: string | null = null;
    if (this.mode === "token") {
      const osc = this.ansiTail.match(OSC8_URL_RE)?.[1] ?? null;
      if (osc && !this.urlFromOsc8 && osc !== this.url) {
        url = osc;
        this.urlFromOsc8 = true;
      } else if (!this.urlFromOsc8 && !OSC_UNTERMINATED_TAIL_RE.test(this.ansiTail)) {
        const plain = this.rawTail.match(PLAIN_URL_RE)?.[0] ?? null;
        if (plain && (!this.url || (plain.length > this.url.length && plain.startsWith(this.url)))) url = plain;
      }
    } else if (!this.url) {
      // 管道模式逐 chunk 认明文。已知缺口：链接（及 codex 设备码）只在单块 `text` 里找，值恰好被切在
      // 两块之间就认不出、一直等到超时；改在已累积的 rawTail 上认（token 模式已跨 chunk）即可。
      url = text.match(PLAIN_URL_RE)?.[0] ?? null;
    }
    if (!url) return;
    this.url = url;
    if (this.provider === "claude") this.stage = "awaiting_code";
    this.note("url", url.slice(0, 8192));
  }

  /** codex 设备码独占一行（形如 1SWU-Q1KG2）。 */
  private readDeviceCode(text: string): void {
    if (this.provider !== "codex" || this.userCode) return;
    const code = text.split("\n").map((l) => l.trim()).find((l) => DEVICE_CODE_RE.test(l));
    if (!code) return;
    this.userCode = code;
    this.stage = "awaiting_confirmation";
    this.note("code", code);
  }

  private clearSecrets(): void {
    this.token = null;
    this.lastInput = null;
    this.rawTail = "";
    this.ansiTail = "";
    this.screen = null;
  }

  private doneFields(over: Partial<AccountLoginDone> & { policy?: boolean } = {}, exit: AccountLoginDone["exit"] = null): Partial<AccountLoginDone> {
    const { policy: _p, ...rest } = over;
    return { ok: false, exit, gotToken: false, verified: null, revision: null, tokenExpiresAt: null, screen: null, cancelled: this.cancelled, ...rest };
  }

  /** 终局：先看是不是我们收掉的（Studio 记着意图），再看退出码；令牌模式「退出 0 且抓到令牌」才算成功，文件模式要核验凭据真的落了盘。 */
  private finalize(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.finalized) return;
    this.finalized = true;
    this.stage = "done";
    this.stopTimers();
    const exit = { code, signal };
    this.deps.log.info("account login process ended", { provider: this.provider, accountId: this.accountId, ch: this.ch, code, signal, cancelled: this.cancelled });
    if (this.provider === "gemini") return this.concludeGemini(exit);
    if (this.cancelled) {
      this.clearSecrets();
      this.note("done", null, this.doneFields({}, exit));
      return;
    }
    if (this.mode === "token") return this.finalizeToken(code, signal, exit);
    if (code !== 0) {
      // 多行原样交回（只打过令牌码）：Studio 先按行抹掉链接 / 整行的设备码、再压成一行进日志 —— 这边先压成一行，设备码就不再独占一行、认不出来了
      const tail = redactSetupTokens(this.tail).trim().slice(-2000);
      this.note("done", tail || `exited code=${code} signal=${signal}`, this.doneFields({}, exit));
      return;
    }
    void this.verifyAndFinish(exit);
  }

  /**
   * gemini 的终局（CLI 自己退了 / 被我们收掉 / 答复之后到点没退，那时 `exit` 是 null）。CLI 说登录了（`Logged in as`，或退 0）而且令牌文件解析得出
   * ⇒ 登录成了（哪怕紧跟着被取消：Studio 按自己记的意图分流）。否则搁开的旧令牌放回去：被我们收掉的不报原因；CLI 说成了却没有令牌文件 ⇒ `missing`；
   * 其余的原因取贴码之后的报错行，没有就取抹过码的尾巴。
   */
  private concludeGemini(exit: AccountLoginDone["exit"]): void {
    const said = this.signedIn || exit?.code === 0;
    if (said && agyTokenLanded(this.home!)) return this.finishGeminiLanded(exit);
    this.restoreGemini();
    const message = this.attemptFailure ?? this.tail.trim();
    this.clearSecrets();
    if (this.cancelled) return this.note("done", null, this.doneFields({}, exit));
    if (said) return this.note("done", `Login completed but no credential was written to ${this.dir} — check that the directory is writable.`, this.doneFields({ verified: "missing" }, exit));
    this.note("done", message || `exited code=${exit?.code ?? null} signal=${exit?.signal ?? null}`, this.doneFields({}, exit));
  }

  private finalizeToken(code: number | null, signal: NodeJS.Signals | null, exit: AccountLoginDone["exit"]): void {
    const token = this.token;
    const expiresAt = this.tokenExpiresAt ?? Date.now() + ONE_YEAR_MS;
    const screen = this.screen ? screenDiagnostic(this.screen) : null;
    const tailRaw = redactSetupTokens(this.tail).trim();
    this.clearSecrets();
    if (code === 0 && token) {
      let revision: "bumped" | "unchanged";
      try {
        revision = this.deps.registry.setClaudeToken(this.accountId, token, expiresAt);
      } catch (err) {
        this.note("done", `Token minted but could not be stored: ${err instanceof Error ? err.message : String(err)}`, this.doneFields({ gotToken: true }, exit));
        return;
      }
      this.note("done", null, this.doneFields({ ok: true, gotToken: true, revision, tokenExpiresAt: expiresAt }, exit));
      return;
    }
    // 字节流里被切碎的令牌片段不带前缀、正则认不出 —— 出口再把长串截头
    const tail = mangleLongRuns(tailRaw.split("\n").slice(-3).join(" ")).slice(-300);
    const message = code === 0 ? "setup-token finished but no token was printed." : tail || `exited code=${code} signal=${signal}`;
    this.note("done", message, this.doneFields({ gotToken: !!token, screen }, exit));
  }

  private async verifyAndFinish(exit: AccountLoginDone["exit"]): Promise<void> {
    const verdict = this.provider === "codex" ? (existsSync(resolve(this.dir, "auth.json")) ? "landed" : "missing") : await this.deps.usage.verifyLanded(this.dir);
    if (verdict === "missing") {
      this.note("done", `Login completed but no credential was written to ${this.dir} — check that the directory is writable.`, this.doneFields({ verified: verdict }, exit));
      return;
    }
    this.note("done", null, this.doneFields({ ok: true, verified: verdict }, exit));
  }
}
