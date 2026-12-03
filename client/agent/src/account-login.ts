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
 * gemini（Gemini CLI 0.72.0，行号指它的 bundle）：没有登录子命令 —— 交互式的 `gemini` 在 `security.auth.selectedType = "oauth-personal"`、没有缓存凭据、
 * `NO_BROWSER` 非空时，起来第一件事就是 `authWithUserCode`（gemini-WZWZZYPL.js:19786 → chunk-CP2ZRJOD.js:292737 / :292847；早于任何界面，所以信任框、主题框、
 * 更新提示都排在它后面）：切到备用屏幕，打 `Please visit the following URL…` 与一条 `accounts.google.com` 链接，readline 问 `Enter the authorization code: `。
 * 所以：文件模式、但要 pty；登录前把上面那个设置键并进账号家目录的 `settings.json`、把旧凭据搁开；链接端出去、等授权码（`awaiting_code`）；码 + `\r` 写进 pty；
 * `oauth_creds.json` 落盘即成功 —— CLI 此后会进它的界面不退，由这里收掉。一次没成（码不对，或 5 分钟没贴）CLI 换一条**新**链接再问一次（旧链接配的
 * PKCE 校验值已作废）：发一条 `prompt`（`reset`）、再发新链接；第二次还不成它自己以非零退出。readline 会把贴进去的码回显在提示那一行 —— 失败尾巴里那一行
 * 提示之后的内容一律抹掉，码不进任何事件 / 日志。
 */
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { AccountLoginDone, AccountLoginEventFrame, AccountLoginMode, AccountProvider } from "@genkiai-studio/shared/agent-protocol";
import { geminiAccountsFileMtime, geminiCredsLanded, geminiCredsStamp, PROVIDER_NAME, restoreGeminiCreds, setAsideGeminiCreds, type AccountRegistry } from "./account-registry.js";
import type { ClaudeUsage } from "./account-usage.js";
import { writeFileAtomic } from "./config.js";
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

/** Gemini 的授权链接：整条在一次 write 里、后面跟着换行 —— 等到结尾的空白才认（被 chunk 切半的不端出去）。 */
const GEMINI_URL_RE = /https:\/\/accounts\.google\.com\/\S+(?=\s)/;
/** 一次授权没成之后 CLI 打的那一行（`…authorization code:<原因>` = 码不对，`…user code:<原因>` = 别的，如 5 分钟没贴）；不带冒号的那句是汇总，不认。 */
const GEMINI_ATTEMPT_FAILED_RE = /Failed to authenticate with (authorization|user) code:([^\n]*)\n/;
/** readline 的贴码提示：这一行提示之后的内容是回显的授权码。 */
const GEMINI_CODE_ECHO_RE = /(Enter the authorization code:)[^\n]*/g;
/** 凭据落盘的轮询间隔，与落盘之后等 CLI 写邮箱（`google_accounts.json`，紧跟在换令牌之后的一次请求）的上限。 */
const GEMINI_LAND_POLL_MS = 400;
const GEMINI_EMAIL_GRACE_MS = 5_000;
/** Gemini 登录的 Google 登录方式（settings 的 `security.auth.selectedType`）。 */
const GEMINI_GOOGLE_AUTH = "oauth-personal";

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** 去掉 JSON 里的 `//` 与 `/* *\/` 注释（字符串里的不动）—— 只用来**读**带注释的 settings.json（CLI 自己认注释），从不拿去写回。 */
function stripJsonComments(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '"') {
      const start = i;
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === "\\") i++;
      out += text.slice(start, i + 1);
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 1;
    } else out += c;
  }
  return out;
}

/**
 * 登录前对账号家目录 `settings.json` 的改法（纯函数；与 workspace-trust.ts 的两个 edit 同一套回法）：返回 null = 不用写；`{ error }` = 放弃（绝不重建）；
 * `{ body }` = 要原子落盘的新全文。只动三个键、其余逐字保留：
 * - `security.auth.selectedType` 定成 Google 登录（交互式 CLI 与 ACP 的 `session/new` 都按它选登录方式）；
 * - `general.enableAutoUpdate` / `general.enableAutoUpdateNotification`：**没写过**才补成 false —— 登录要进 CLI 的交互界面，那里的更新检查会自己跑
 *   `npm install -g`（chunk-2LTJFX55.js:1622）；用户自己写了值（含旧名 `disableAutoUpdate` / `disableUpdateNag`）的不动。
 * 带注释的文件（CLI 认）不写回（写回会丢注释）：登录方式已经对 ⇒ 不用写；不对 ⇒ 放弃并说明。
 */
export function geminiLoginSettingsEdit(raw: string | null): { body: string } | { error: string } | null {
  let json: Record<string, unknown> = {};
  let commented = false;
  if (raw !== null && raw.trim() !== "") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      try {
        parsed = JSON.parse(stripJsonComments(raw));
        commented = true;
      } catch {
        return { error: "settings.json is not parseable JSON — refusing to write" };
      }
    }
    if (!isObject(parsed)) return { error: "settings.json is not a JSON object — refusing to write" };
    json = parsed;
  }
  const child = (parent: Record<string, unknown>, key: string): Record<string, unknown> | null => {
    if (parent[key] === undefined) return (parent[key] = {}) as Record<string, unknown>;
    return isObject(parent[key]) ? (parent[key] as Record<string, unknown>) : null;
  };
  const security = child(json, "security");
  const auth = security ? child(security, "auth") : null;
  const general = child(json, "general");
  if (!auth || !general) return { error: "settings.json has an unexpected shape (security / security.auth / general is not an object) — refusing to write" };
  const authOk = auth["selectedType"] === GEMINI_GOOGLE_AUTH;
  if (commented) return authOk ? null : { error: `settings.json has comments and cannot be rewritten safely — set security.auth.selectedType to "${GEMINI_GOOGLE_AUTH}" in it by hand` };
  let changed = !authOk;
  auth["selectedType"] = GEMINI_GOOGLE_AUTH;
  for (const [key, legacy] of [["enableAutoUpdate", "disableAutoUpdate"], ["enableAutoUpdateNotification", "disableUpdateNag"]] as const) {
    if (general[key] !== undefined || general[legacy] !== undefined) continue;
    general[key] = false;
    changed = true;
  }
  return changed ? { body: `${JSON.stringify(json, null, 2)}\n` } : null;
}

/** 把 `geminiLoginSettingsEdit` 落到 `<home>/.gemini/settings.json`（原子写；沿用原文件的权限位，新建 0600、目录 0700）。改不了 ⇒ 抛。 */
function prepareGeminiSettings(home: string): void {
  const file = join(home, ".gemini", "settings.json");
  const exists = existsSync(file);
  const edit = geminiLoginSettingsEdit(exists ? readFileSync(file, "utf8") : null);
  if (edit === null) return;
  if ("error" in edit) throw Object.assign(new Error(`${file}: ${edit.error}`), { code: "EINVAL" });
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileAtomic(file, edit.body, exists ? statSync(file).mode & 0o777 : 0o600);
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
}

type Stage = "starting" | "awaiting_code" | "awaiting_confirmation" | "done";

/**
 * gemini 账号家目录 → 此刻搁着它旧凭据的那个登录会话。Studio 重开登录是「先发取消、紧跟着发新的 login」，旧会话的 CLI 要过一会儿才退：
 * 新会话已经接手了搁开的凭据，旧会话收尾时不许再去动它（放回去的话新起的 CLI 会看到可用的缓存凭据、不再问授权码）。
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
  /** gemini：账号的家目录（`GEMINI_CLI_HOME`）；别家 null。 */
  private readonly home: string | null;
  /** 这一次会话要 pty 吗：setup-token 与 gemini 的交互式 CLI 都只在终端上出字。 */
  private readonly usePty: boolean;
  /** gemini：贴进去的授权码 —— 只为把 readline 的回显从失败尾巴里抹掉，终局即清。 */
  private lastCode: string | null = null;
  /** gemini：最近一次授权没成的那一行（CLI 原话，已抹码）。 */
  private attemptFailure: string | null = null;
  /** gemini：最近一次贴码那一刻凭据文件的身份（`geminiCredsStamp`）；null = 还没贴过码。之后文件换了身份才算这一次登录写的。 */
  private credsStampAtInput: string | null = null;
  private startedAt = 0;
  private landTimer: ReturnType<typeof setInterval> | null = null;
  private landedAt: number | null = null;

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
      this.dir = join(acc.home, ".gemini");
      this.mode = "file";
    }
    this.home = home;
    this.usePty = this.mode === "token" || provider === "gemini";
    this.screen = this.mode === "token" ? new PtyScreen(LOGIN_PTY.rows, LOGIN_PTY.cols) : null;
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }
  get bin(): string {
    return this.provider;
  }
  get pty(): { cols: number; rows: number } | null {
    return this.usePty ? { cols: LOGIN_PTY.cols, rows: LOGIN_PTY.rows } : null;
  }

  /**
   * 起 CLI。env：claude 缺省目录 = **删掉** CLAUDE_CONFIG_DIR（显式写上等于换了凭据域），非缺省显式 set；codex 显式 set CODEX_HOME（先建目录：
   * 不存在的 CODEX_HOME 直接拒载）；继承来的 CLAUDE_CODE_OAUTH_TOKEN 一律删（CLI 见到它会跳过登录）。起不来 ⇒ 抛（带 code）。
   * gemini：不带参数的交互式 CLI，在账号的家目录里起（家目录当工作目录时 CLI 不另读一份项目设置）；`NO_BROWSER` 让它走贴码流程，`CI` 删掉（有它 CLI 当自己
   * 不在终端上、拒绝贴码登录），凭据走明文文件（不进钥匙串、不走加密文件 —— 落没落盘按 `oauth_creds.json` 认）。设置与旧凭据在起 CLI 之前就位。
   */
  start(): void {
    const env: Record<string, string> = { ...NO_LOCAL_BROWSER };
    const unset = ["CLAUDE_CODE_OAUTH_TOKEN"];
    let args: string[];
    let cwd: string | null = null;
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
      prepareGeminiSettings(home);
      setAsideGeminiCreds(home);
      geminiSetAsideOwner.set(home, this);
      Object.assign(env, { GEMINI_CLI_HOME: home, NO_BROWSER: "true", GEMINI_FORCE_FILE_STORAGE: "true" });
      unset.push("CI", "GEMINI_FORCE_ENCRYPTED_FILE_STORAGE");
      args = [];
      cwd = home;
    }
    this.startedAt = Date.now();
    let child: InternalChild;
    try {
      child = this.deps.spawn({ ctx: { projectId: `cli-login:${this.provider}:${this.accountId}` }, cmd: this.provider, args, env, unset, pty: this.usePty ? LOGIN_PTY : null, ...(cwd ? { cwd } : {}) });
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
   *  gemini 的码进 readline：原样 + `\r`，此后开始看凭据落没落盘。 */
  input(text: string): boolean {
    const code = text.trim();
    if (!this.child || this.stage !== "awaiting_code" || !code) return false;
    if (this.provider === "gemini") {
      this.lastCode = code;
      this.credsStampAtInput = geminiCredsStamp(this.home!);
      this.child.write(`${code}\r`);
      this.watchGeminiLanding();
      return true;
    }
    this.child.write(this.mode === "token" ? `\x1b[200~${code}\x1b[201~\r` : `${code}\n`);
    if (this.mode === "token") {
      this.retryNudged = false;
      this.rawTail = "";
      this.ansiTail = "";
    }
    return true;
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
      return this.readGemini(text);
    } else {
      this.tail = (this.tail + text).slice(-2000);
    }
    this.readUrl(text);
    this.readDeviceCode(text);
  }

  /** gemini 输出里可能带授权码的内容一律抹掉：贴码提示那一行提示之后的回显、贴过的码本身、≥ 24 字符的长串（发现 (s) 的同一把剪刀）。 */
  private scrubGemini(text: string): string {
    const noEcho = text.replace(GEMINI_CODE_ECHO_RE, "$1");
    return mangleLongRuns(this.lastCode ? noEcho.split(this.lastCode).join("…") : noEcho);
  }

  /**
   * gemini 的输出（见文件头）：授权没成的那一行 ⇒ 发提示、忘掉旧链接（CLI 接着打一条新的）；链接 ⇒ 端出去、等码。
   * `rawTail` 跨 chunk 累积；截过头时丢掉开头那半行（它可能是被截掉了提示的回显）。
   */
  private readGemini(text: string): void {
    const grown = this.rawTail + text;
    this.rawTail = grown.length > RAW_TAIL_MAX ? grown.slice(-RAW_TAIL_MAX).replace(/^[^\n]*\n?/, "") : grown;
    for (let failed = GEMINI_ATTEMPT_FAILED_RE.exec(this.rawTail); failed; failed = GEMINI_ATTEMPT_FAILED_RE.exec(this.rawTail)) {
      this.rawTail = this.rawTail.slice(failed.index + failed[0].length);
      this.url = null;
      this.stage = "starting";
      const why = this.scrubGemini(failed[2] ?? "").trim().replace(/\.+$/, "");
      this.attemptFailure = `Failed to authenticate with ${failed[1]} code${why ? `: ${why}` : ""}.`.slice(0, 500);
      this.note("prompt", `${this.attemptFailure} Open the new link and paste a fresh code.`, { reset: true });
    }
    this.tail = this.scrubGemini(this.rawTail).slice(-2000);
    if (this.url) return;
    const url = GEMINI_URL_RE.exec(this.rawTail)?.[0];
    if (!url) return;
    this.url = url;
    this.stage = "awaiting_code";
    this.note("url", url.slice(0, 8192));
  }

  /** 码贴进去之后开始看凭据落没落盘：CLI 换到令牌就写 `oauth_creds.json`，然后进它的界面不退。 */
  private watchGeminiLanding(): void {
    if (this.landTimer) return;
    this.landTimer = setInterval(() => this.checkGeminiLanded(), GEMINI_LAND_POLL_MS);
    this.landTimer.unref?.();
  }

  /**
   * 这一次登录的凭据落盘了吗：贴过码、凭据文件解析得出、而且贴码之后被重写过。只看「文件在」不够 —— 重新签入期间活着的旧席位刷新令牌时
   * 会在原处写下它自己的凭据。
   */
  private geminiLanded(): boolean {
    const home = this.home;
    return !!home && this.credsStampAtInput !== null && geminiCredsLanded(home) && geminiCredsStamp(home) !== this.credsStampAtInput;
  }

  /** 凭据落了 ⇒ 再等这一次登录把邮箱写下（或等满宽限），然后当场收局、收掉 CLI。 */
  private checkGeminiLanded(): void {
    const home = this.home;
    if (this.finalized || !home || !this.geminiLanded()) return;
    this.landedAt ??= Date.now();
    const emailAt = geminiAccountsFileMtime(home);
    if ((emailAt === null || emailAt < this.startedAt) && Date.now() - this.landedAt < GEMINI_EMAIL_GRACE_MS) return;
    this.finalized = true;
    this.stage = "done";
    this.stopTimers();
    this.deps.log.info("account login landed — ending the CLI (it stays in its interactive UI)", { provider: this.provider, accountId: this.accountId, ch: this.ch, emailWritten: emailAt !== null && emailAt >= this.startedAt });
    this.finishGeminiLanded(null);
    void this.child?.terminate("cli_login_stop", { reason: "signed_in" });
  }

  /** 新凭据已经落盘：删掉搁着的旧凭据；活跃账号换了登录 ⇒ 凭据版本 +1（活着的席位手里还是旧令牌，下一轮前重建）。 */
  private finishGeminiLanded(exit: AccountLoginDone["exit"]): void {
    this.restoreGemini(true);
    const active = this.deps.registry.gemini().active === this.accountId;
    if (active) this.deps.registry.bump("gemini");
    this.clearSecrets();
    this.note("done", null, this.doneFields({ ok: true, verified: "landed", revision: active ? "bumped" : "unchanged" }, exit));
  }

  /** 收掉搁开的旧凭据（`keepNew`：这一次登录的凭据落了 ⇒ 删；否则放回去）。别家 / 没搁过 / 已被更新的会话接手 ⇒ 什么都不做；失败只记日志。 */
  private restoreGemini(keepNew = false): void {
    if (!this.home || geminiSetAsideOwner.get(this.home) !== this) return;
    geminiSetAsideOwner.delete(this.home);
    try {
      restoreGeminiCreds(this.home, keepNew);
    } catch (err) {
      this.deps.log.warn("gemini credentials set aside for this sign-in could not be restored", { accountId: this.accountId, err: err instanceof Error ? err.message : String(err) });
    }
  }

  private stopTimers(): void {
    if (this.timer) clearTimeout(this.timer);
    if (this.landTimer) clearInterval(this.landTimer);
    this.timer = null;
    this.landTimer = null;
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
    this.child?.write("\r");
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
    this.lastCode = null;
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
    if (this.provider === "gemini") return this.finalizeGemini(exit);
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
   * gemini 的终局（CLI 自己退了 / 被我们收掉）：只看凭据落没落盘 —— 落了就是登录成了（哪怕紧跟着被取消：Studio 按自己记的意图分流）；
   * 没落 ⇒ 搁开的旧凭据放回去，失败原因取最近一次授权没成的那一行，没有就取抹过码的尾巴。
   */
  private finalizeGemini(exit: NonNullable<AccountLoginDone["exit"]>): void {
    if (this.geminiLanded()) return this.finishGeminiLanded(exit);
    this.restoreGemini();
    const message = this.attemptFailure ?? this.tail.trim();
    this.clearSecrets();
    if (this.cancelled) return this.note("done", null, this.doneFields({}, exit));
    this.note("done", message || `exited code=${exit.code} signal=${exit.signal}`, this.doneFields({ verified: exit.code === 0 ? "missing" : null }, exit));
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
