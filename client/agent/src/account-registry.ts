/**
 * 模型账号注册表（工作包 2-8，E11 / C13）—— 从 Studio 的 `claude-account.ts` / `codex-account.ts` / `cli-credentials.ts` 的文件半整体搬来。
 *
 * 为什么在接入端：注册表里有 setup-token 原文（`claude-account.json` 的 `token` 字段），codex 的 `auth.json` 是活凭据 —— 它们只许在工作机上。
 * Studio 从此只经 `account.*` 帧拿到「过得了连接」的那一面（id / 标签 / 目录 / 邮箱 / 登没登录 / 令牌元数据，见 shared `AccountView`）。
 *
 * 落点（`registryLocationFromEnv`）：
 * - 缺省 `<GENKIAI_AGENT_DIR>/accounts/{claude,codex,gemini}-account.json`（0700 目录、令牌文件 0600）；
 * - `GENKIAI_AGENT_CLAUDE_ACCOUNT_FILE` / `GENKIAI_AGENT_CODEX_ACCOUNT_FILE`（旧名 `STUDIO_*_ACCOUNT_FILE`，隔离实例 / 冒烟专用）/ `GENKIAI_AGENT_GEMINI_ACCOUNT_FILE`
 *   ⇒ 注册表**就是**那个文件，原地读写；
 * - 一次性迁移（`migrate`）：自己的文件还不存在时，从 `GENKIAI_AGENT_ACCOUNTS_IMPORT`（冒号分隔的旧 Studio 目录，母舰 / 旧形态由 Studio 起本机
 *   接入端时交过来）与 `STUDIO_DATA_DIR` 里找旧注册表，拷一份过来、记一行日志；之后 Studio 不再读它（单向）。gemini 没有旧注册表，不迁。
 *
 * 纪律（沿自 Studio 那几份，逐条保留）：缺省目录（`~/.claude` / `~/.codex`）= 「身份变量不设」语义；种子只在文件缺失 / 空名单时用（删掉的缺省账号
 * 不复活）；活跃账号不许删；缺省目录不许新增；写一律原子（同目录临时名 + rename）。
 *
 * gemini 的一行记的是**家目录**（席位的 `GEMINI_CLI_HOME`，CLI 的状态在它下面的 `.gemini/`）。缺省域（本机家目录：CLI 不设 `GEMINI_CLI_HOME`
 * 时用的 `~/.gemini`）与 `~/.claude` / `~/.codex` 同一条纪律：刻意留空、不是任何席位的身份 —— 漏注入落到一个没有凭据的域、当场失败。
 * 所以账号一的种子 = `GENKIAI_AGENT_GEMINI_HOME_DEFAULT` > 租户的 `GEMINI_CLI_HOME` > `~/.gemini-genki-1`，绝不是本机家目录；新账号
 * `~/.gemini-genki-<n>`（跳过已注册的与已存在的目录）。席位每次都显式设 `GEMINI_CLI_HOME`。
 */
import { createHash } from "node:crypto";
import { chmodSync, chownSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { ACCOUNT_ID_RE, ACCOUNT_LABEL_MAX, type AccountProvider, type AccountProviderView, type AccountView, type AccountsView } from "@genkiai-studio/shared/agent-protocol";
import type { Logger } from "./log.js";

export const CLAUDE_REGISTRY_FILE = "claude-account.json";
export const CODEX_REGISTRY_FILE = "codex-account.json";
export const GEMINI_REGISTRY_FILE = "gemini-account.json";
/** Gemini CLI 的状态目录名（`<GEMINI_CLI_HOME>/.gemini`）与里面的三个文件：Google OAuth 凭据、登着的邮箱、用户设置。 */
const GEMINI_DIR = ".gemini";
const GEMINI_CREDS_FILE = "oauth_creds.json";
const GEMINI_ACCOUNTS_FILE = "google_accounts.json";
/** 重新签入期间上一份凭据搁在这个名字下（同目录、权限位不变）：签入没成就放回去，成了才删。 */
const GEMINI_CREDS_SET_ASIDE = `${GEMINI_CREDS_FILE}.genkiai-prev`;
/** 单元身份 codex auth.json 里 refresh_token 的占位串：实证占位 ⇒ codex 用有效 access token 正常跑且不改写；完全删除 ⇒ 跌回 API-key → 401。
 *  真 refresh_token 只留在 master（账号 home，0600 仅本进程）。单元里的副本自己刷不动，access token 一到期就死 ⇒ master 由接入端在到期前
 *  集中刷新（account.ts `tendCodexMasters`），换过之后 codex 凭据版本 +1，活着的席位在下一轮前重建、副本跟着重写。 */
const CODEX_REFRESH_PLACEHOLDER = "genkiai-withheld-refresh-token";
/** 决议 48 之前接入端在 `<STUDIO_DATA_DIR ?? /opt/genkiai-studio/data>/codex-auth.json` 放过一条指向活跃账号 master 的符号链接，并把
 *  那个 home / auth.json 交给 gk-cred 组（0710 / 0660）。升级后它们是残留：`reclaimLegacyCodexShares` 在启动时收回。 */
const LEGACY_CODEX_ACTIVE_LINK = "codex-auth.json";
const LEGACY_DATA_DIR = "/opt/genkiai-studio/data";
/** setup-token 的固定前缀形状；别的一律当没有（旧文件 / 手改坏了）。 */
export const SETUP_TOKEN_SHAPE = /^sk-ant-oat[0-9A-Za-z_-]{20,}$/;

export interface RegistryLocation {
  claudeFile: string;
  codexFile: string;
  geminiFile: string;
  /** 覆盖变量给了 ⇒ 注册表就是那个文件（不迁移）。 */
  claudeOverride: boolean;
  codexOverride: boolean;
  importDirs: string[];
  /** 账号一的缺省目录（旧形态租户实例的 BOOT_* 语义；null ⇒ `~/.claude` / `~/.codex` / 本机家目录）。 */
  claudeHomeDefault: string | null;
  codexHomeDefault: string | null;
  geminiHomeDefault: string | null;
  /** 决议 48 之前的 codex 活跃链接落点（只用来在启动时删残留，不再写）。 */
  legacyCodexActiveLink: string;
}

const envStr = (env: NodeJS.ProcessEnv, ...keys: string[]): string => {
  for (const k of keys) {
    const v = (env[k] ?? "").trim();
    if (v) return v;
  }
  return "";
};
const absOr = (v: string, fallback: string | null): string | null => (v && isAbsolute(v) ? v : fallback);

/** 环境 → 注册表落点（见文件头）。`agentDir` = GENKIAI_AGENT_DIR。 */
export function registryLocationFromEnv(env: NodeJS.ProcessEnv, agentDir: string): RegistryLocation {
  const accounts = join(agentDir, "accounts");
  const claudeOverride = envStr(env, "GENKIAI_AGENT_CLAUDE_ACCOUNT_FILE", "STUDIO_CLAUDE_ACCOUNT_FILE");
  const codexOverride = envStr(env, "GENKIAI_AGENT_CODEX_ACCOUNT_FILE", "STUDIO_CODEX_ACCOUNT_FILE");
  const geminiOverride = envStr(env, "GENKIAI_AGENT_GEMINI_ACCOUNT_FILE");
  const studioData = absOr(envStr(env, "STUDIO_DATA_DIR"), null);
  const imports = envStr(env, "GENKIAI_AGENT_ACCOUNTS_IMPORT").split(":").filter((d) => d && isAbsolute(d));
  if (studioData && !imports.includes(studioData)) imports.push(studioData);
  // 旧形态租户实例把账号一的目录铸进 studio.env（Studio 的 BOOT_CLAUDE_CONFIG_DIR：闸在 STUDIO_TENANT_ID 上）；本机接入端由 Studio 起时这两个
  // 身份变量被拿掉了，所以 Studio 另用 GENKIAI_AGENT_*_HOME_DEFAULT 显式交过来
  const tenant = !!envStr(env, "STUDIO_TENANT_ID");
  return {
    claudeFile: claudeOverride ? resolve(claudeOverride) : join(accounts, CLAUDE_REGISTRY_FILE),
    codexFile: codexOverride ? resolve(codexOverride) : join(accounts, CODEX_REGISTRY_FILE),
    geminiFile: geminiOverride ? resolve(geminiOverride) : join(accounts, GEMINI_REGISTRY_FILE),
    claudeOverride: !!claudeOverride,
    codexOverride: !!codexOverride,
    importDirs: imports,
    claudeHomeDefault: absOr(envStr(env, "GENKIAI_AGENT_CLAUDE_HOME_DEFAULT"), null) ?? (tenant ? absOr(envStr(env, "CLAUDE_CONFIG_DIR"), null) : null),
    codexHomeDefault: absOr(envStr(env, "GENKIAI_AGENT_CODEX_HOME_DEFAULT"), null) ?? (tenant ? absOr(envStr(env, "CODEX_HOME"), null) : null),
    geminiHomeDefault: absOr(envStr(env, "GENKIAI_AGENT_GEMINI_HOME_DEFAULT"), null) ?? (tenant ? absOr(envStr(env, "GEMINI_CLI_HOME"), null) : null),
    legacyCodexActiveLink: join(studioData ?? LEGACY_DATA_DIR, LEGACY_CODEX_ACTIVE_LINK),
  };
}

export function expandHome(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return resolve(homedir(), p.slice(2));
  return isAbsolute(p) ? p : resolve(p);
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const isAccountId = (v: unknown): v is string => typeof v === "string" && ACCOUNT_ID_RE.test(v);
const positive = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null);

/** 注册表文件里 claude 的一行（含令牌原文）—— 只在本模块与凭据钩子之间流转，从不上线。 */
export interface ClaudeEntry {
  id: string;
  label: string;
  /** 文件里原样的写法（可能是 `~/…`）；比较 / 用的时候展开。 */
  dirRaw: string;
  configDir: string;
  token: string | null;
  tokenAt: number | null;
  tokenExp: number | null;
  tokenRejectedAt: number | null;
}
export interface CodexEntry {
  id: string;
  label: string;
  homeRaw: string;
  home: string;
}
/** gemini 的一行：`home` = 这个账号的 `GEMINI_CLI_HOME`（凭据在 `<home>/.gemini/oauth_creds.json`）。 */
export interface GeminiEntry {
  id: string;
  label: string;
  homeRaw: string;
  home: string;
}
export interface ProviderState<E> {
  active: string;
  accounts: E[];
}

function readJson(path: string): Record<string, unknown> | null {
  if (!existsSync(path)) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** 原子写（同目录临时名 + rename）；`secret` ⇒ 0600（claude 注册表可能带令牌原文；tmp 若是上次残留，mode 不会被重设，补 chmod）。 */
function writeJsonAtomic(path: string, payload: unknown, secret: boolean): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, secret ? { mode: 0o600 } : {});
  if (secret) chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

/** active 用不了 ⇒ 回落 primary，primary 也不在 ⇒ 名单首位（这个文件坏掉不该让席位起不来）。 */
function pickActive(raw: unknown, ids: readonly string[]): string {
  if (isAccountId(raw) && ids.includes(raw)) return raw;
  return ids.includes("primary") ? "primary" : ids[0]!;
}

function namedAccounts(raw: Record<string, unknown> | null): [string, Record<string, unknown>][] {
  const accounts = isRecord(raw?.["accounts"]) ? (raw["accounts"] as Record<string, unknown>) : {};
  return Object.keys(accounts)
    .filter(isAccountId)
    .map((id) => [id, isRecord(accounts[id]) ? (accounts[id] as Record<string, unknown>) : {}]);
}

/** 报错文案里的平台名（Studio 的登录会话按 `Unknown <名> account` 认「账号不存在」）。 */
export const PROVIDER_NAME: Readonly<Record<AccountProvider, string>> = { claude: "Claude", codex: "Codex", gemini: "Gemini" };

const labelOf = (e: Record<string, unknown>, fallback: string): string => (typeof e["label"] === "string" && e["label"].trim() ? e["label"].trim() : fallback);

/** 该账号凭据域里登着的邮箱（`.claude.json` 的 `oauthAccount.emailAddress`；缺省目录的是 `~/.claude.json`，不在 `.claude/` 里）。 */
export function claudeEmailOf(configDir: string, defaultDir: string): string | null {
  const file = configDir === defaultDir ? resolve(homedir(), ".claude.json") : resolve(configDir, ".claude.json");
  const parsed = readJson(file);
  const email = isRecord(parsed?.["oauthAccount"]) ? (parsed["oauthAccount"] as Record<string, unknown>)["emailAddress"] : null;
  return typeof email === "string" && email.trim() ? email.trim().slice(0, 320) : null;
}

/** id_token（JWT）payload 的 email —— 只做显示，不校验签名；任何一步失败都还 null。 */
function idTokenEmail(idToken: unknown): string | null {
  try {
    const mid = typeof idToken === "string" ? idToken.split(".")[1] : null;
    if (!mid) return null;
    const payload: unknown = JSON.parse(Buffer.from(mid, "base64url").toString("utf8"));
    const email = isRecord(payload) ? payload["email"] : null;
    return typeof email === "string" && email.trim() ? email.trim().slice(0, 320) : null;
  } catch {
    return null;
  }
}

/** `<home>/auth.json` 里 id_token 的 email。 */
export function codexEmailOf(home: string): string | null {
  const tokens = readJson(resolve(home, "auth.json"))?.["tokens"];
  return idTokenEmail(isRecord(tokens) ? tokens["id_token"] : null);
}

/** 这个 gemini 账号的 Google OAuth 凭据文件。 */
export function geminiCredsFile(home: string): string {
  return resolve(home, GEMINI_DIR, GEMINI_CREDS_FILE);
}

/**
 * 凭据文件在、解析得出、里面有非空的 refresh token 吗 —— 登录会话据它认「落盘了」，视图的 `loggedIn` 也是它（同一条判据）。只有 access token 的一份
 * 不算：它一小时内就过期、刷不动（活着的旧席位刷新时会写下这样一份），不能顶替、更不能让搁开的完整凭据被删掉。内容不出本函数。
 */
export function geminiCredsLanded(home: string): boolean {
  const parsed = readJson(geminiCredsFile(home));
  const refresh = parsed?.["refresh_token"];
  return typeof refresh === "string" && refresh.length > 0;
}

/** 凭据文件此刻的身份（inode + 修改时刻 + 大小；不在 ⇒ 空串）：登录会话拿它认「贴码之后这个文件被重写过」。CLI 写凭据是临时名 + rename，inode 必变。 */
export function geminiCredsStamp(home: string): string {
  const st = statSync(geminiCredsFile(home), { throwIfNoEntry: false });
  return st ? `${st.ino}:${st.mtimeMs}:${st.size}` : "";
}

/**
 * 重新签入之前把上一份凭据搁到一边（CLI 见到可用的缓存凭据就不再问授权码；搁开之后「凭据落盘」说的才是这一次登录）。
 * 上一次没收尾留下的备份（接入端在登录中途没了）先按 `recoverGeminiSetAside` 处置再搁。没有凭据 ⇒ 什么都不做。
 */
export function setAsideGeminiCreds(home: string): void {
  recoverGeminiSetAside(home);
  const file = geminiCredsFile(home);
  if (existsSync(file)) renameSync(file, resolve(home, GEMINI_DIR, GEMINI_CREDS_SET_ASIDE));
}

/**
 * 登录收尾：`keepNew`（这一次登录的凭据落了）⇒ 删掉搁着的那份；否则把它放回去、盖掉此刻在那里的文件 —— 取消、超时、贴错码都不该把原来的登录弄没，
 * 而登录期间活着的旧席位刷新令牌时会在原处写下一份没有 refresh token 的凭据，那一份不能留下来顶替完整的旧凭据。没搁过 ⇒ 什么都不做。
 */
export function restoreGeminiCreds(home: string, keepNew: boolean): void {
  const aside = resolve(home, GEMINI_DIR, GEMINI_CREDS_SET_ASIDE);
  if (!existsSync(aside)) return;
  if (keepNew) rmSync(aside, { force: true });
  else renameSync(aside, geminiCredsFile(home));
}

/** 没有登录会话可问的时候（接入端启动、下一次登录开头）处置残留的备份：原处的凭据是完整的一份（带 refresh token）才留它，否则放回备份。 */
export function recoverGeminiSetAside(home: string): void {
  restoreGeminiCreds(home, geminiCredsLanded(home));
}

/** `<home>/.gemini/google_accounts.json` 的 `active`（CLI 登录后记下的邮箱）；那里没有时退到凭据里 id_token 的 email（CLI 取邮箱那一步失败过）。 */
export function geminiEmailOf(home: string): string | null {
  const active = readJson(resolve(home, GEMINI_DIR, GEMINI_ACCOUNTS_FILE))?.["active"];
  if (typeof active === "string" && active.trim()) return active.trim().slice(0, 320);
  return idTokenEmail(readJson(geminiCredsFile(home))?.["id_token"]);
}

/** `google_accounts.json` 的修改时刻（登录会话据它认「邮箱是这一次登录写的」）；不在 ⇒ null。 */
export function geminiAccountsFileMtime(home: string): number | null {
  return statSync(resolve(home, GEMINI_DIR, GEMINI_ACCOUNTS_FILE), { throwIfNoEntry: false })?.mtimeMs ?? null;
}

/** master `auth.json` 里 access token 的元数据。没有令牌原文：`fingerprint` 只用来认「换没换过」。 */
export interface CodexMasterFacts {
  /** access token 的 sha256 前 16 位 hex。 */
  fingerprint: string;
  /** JWT 的 `iat` / `exp`（毫秒）；不是 JWT / 没有这一格 ⇒ null。 */
  issuedAt: number | null;
  expiresAt: number | null;
}

/** 读 `<home>/auth.json` 的 access token 元数据；没有文件 / 解析失败 / 不是 ChatGPT 登录（没有 access token）⇒ null。不校验签名。 */
export function codexMasterFacts(home: string): CodexMasterFacts | null {
  const tokens = readJson(resolve(home, "auth.json"))?.["tokens"];
  const access = isRecord(tokens) && typeof tokens["access_token"] === "string" ? tokens["access_token"] : "";
  if (!access) return null;
  let claims: unknown = null;
  try {
    claims = JSON.parse(Buffer.from(access.split(".")[1] ?? "", "base64url").toString("utf8"));
  } catch {
    /* 不是 JWT：只有指纹 */
  }
  const ms = (v: unknown): number | null => (positive(v) === null ? null : (v as number) * 1000);
  return {
    fingerprint: createHash("sha256").update(access).digest("hex").slice(0, 16),
    issuedAt: isRecord(claims) ? ms(claims["iat"]) : null,
    expiresAt: isRecord(claims) ? ms(claims["exp"]) : null,
  };
}

export class AccountRegistry {
  /** 凭据版本：切号 / 活跃账号换令牌 / 401 记号 / codex master 换了 access token 时 +1（接入端进程内；接入端重启归零 ⇒ Studio 看到版本变了，当作「凭据可能变了」）。 */
  private readonly revisions: Record<AccountProvider, number> = { claude: 0, codex: 0, gemini: 0 };
  readonly claudeDefaultDir = expandHome("~/.claude");
  readonly codexDefaultDir = expandHome("~/.codex");
  /** gemini 的缺省域 = 本机家目录（CLI 不设 `GEMINI_CLI_HOME` 时用的那个）：与 `~/.claude` / `~/.codex` 一样留空，种子不用它、`add` 拒它。 */
  readonly geminiDefaultHome = expandHome("~");
  /** 这台机器管不管 Gemini 账号（UID 隔离的机器不管：视图里没有 gemini 这一段）。 */
  readonly geminiEnabled: boolean;

  constructor(
    readonly loc: RegistryLocation,
    private readonly log: Logger,
    opts: { gemini?: boolean } = {},
  ) {
    this.geminiEnabled = opts.gemini !== false;
  }

  // ─── 迁移（一次性、单向）────────────────────────────────────────────────

  /**
   * 首次启动：自己的注册表还不存在 ⇒ 从旧 Studio 目录拷一份（记一行日志）；覆盖变量给了的那一家不迁（注册表就是那个文件）。
   * 返回导入了哪几家（冒烟看）。之后 Studio 不再读旧文件 —— 旧文件原样留着，不删（用户资产，回滚时还用得上）。
   */
  migrate(): AccountProvider[] {
    const done: AccountProvider[] = [];
    const plan: Array<[AccountProvider, boolean, string, string]> = [
      ["claude", this.loc.claudeOverride, this.loc.claudeFile, CLAUDE_REGISTRY_FILE],
      ["codex", this.loc.codexOverride, this.loc.codexFile, CODEX_REGISTRY_FILE],
    ];
    for (const [provider, override, own, name] of plan) {
      if (override || existsSync(own)) continue;
      const from = this.loc.importDirs.map((d) => join(d, name)).find((p) => p !== own && existsSync(p));
      if (!from) continue;
      try {
        mkdirSync(dirname(own), { recursive: true, mode: 0o700 });
        copyFileSync(from, own);
        chmodSync(own, 0o600);
        done.push(provider);
        this.log.info("imported legacy account registry (one-way; Studio no longer reads it)", { provider, from, to: own });
      } catch (err) {
        this.log.warn("legacy account registry could not be imported", { provider, from, err: err instanceof Error ? err.message : String(err) });
      }
    }
    return done;
  }

  // ─── 读 ──────────────────────────────────────────────────────────────

  private claudeFallbackDir(id: string): string {
    if (id === "primary") return this.loc.claudeHomeDefault ?? "~/.claude";
    if (id === "secondary") return "~/.claude-genki-2";
    return `~/.claude-${id}`;
  }

  /** 读 claude 注册表。种子只在文件缺失 / 损坏 / 空名单时用（租户实例只种账号一）；令牌形状不对的当没有。 */
  claude(): ProviderState<ClaudeEntry> {
    const raw = readJson(this.loc.claudeFile);
    let named = namedAccounts(raw);
    if (!named.length) named = (this.loc.claudeHomeDefault ? ["primary"] : ["primary", "secondary"]).map((id) => [id, {}]);
    const accounts = named.map(([id, e]): ClaudeEntry => {
      const dirRaw = typeof e["configDir"] === "string" && e["configDir"].trim() ? e["configDir"].trim() : this.claudeFallbackDir(id);
      const tokenRaw = typeof e["token"] === "string" ? e["token"].trim() : "";
      const token = SETUP_TOKEN_SHAPE.test(tokenRaw) ? tokenRaw : null;
      const fallback = id === "primary" ? "Account 1" : id === "secondary" ? "Account 2" : id;
      return {
        id, label: labelOf(e, fallback), dirRaw, configDir: expandHome(dirRaw), token,
        tokenAt: token ? positive(e["tokenAt"]) : null, tokenExp: token ? positive(e["tokenExp"]) : null, tokenRejectedAt: token ? positive(e["tokenRejectedAt"]) : null,
      };
    });
    return { active: pickActive(raw?.["active"], accounts.map((a) => a.id)), accounts };
  }

  codex(): ProviderState<CodexEntry> {
    const raw = readJson(this.loc.codexFile);
    let named = namedAccounts(raw);
    if (!named.length) named = [["primary", {}]];
    const accounts = named.map(([id, e]): CodexEntry => {
      const homeRaw = typeof e["home"] === "string" && e["home"].trim() ? e["home"].trim() : id === "primary" ? this.loc.codexHomeDefault ?? "~/.codex" : `~/.codex-${id}`;
      return { id, label: labelOf(e, id === "primary" ? "Account 1" : id), homeRaw, home: expandHome(homeRaw) };
    });
    return { active: pickActive(raw?.["active"], accounts.map((a) => a.id)), accounts };
  }

  /** 账号一的种子家目录：给了的缺省（显式变量 / 租户的 `GEMINI_CLI_HOME`）只要不是本机家目录就用它，否则 `~/.gemini-genki-1`。 */
  private geminiPrimaryHome(): string {
    const given = this.loc.geminiHomeDefault;
    return given && expandHome(given) !== this.geminiDefaultHome ? given : "~/.gemini-genki-1";
  }

  /** 读 gemini 注册表（种子与 codex 同：文件缺失 / 空名单 ⇒ 只有账号一，家目录见 `geminiPrimaryHome`）。 */
  gemini(): ProviderState<GeminiEntry> {
    const raw = readJson(this.loc.geminiFile);
    let named = namedAccounts(raw);
    if (!named.length) named = [["primary", {}]];
    const accounts = named.map(([id, e]): GeminiEntry => {
      const homeRaw = typeof e["home"] === "string" && e["home"].trim() ? e["home"].trim() : id === "primary" ? this.geminiPrimaryHome() : `~/.gemini-${id}`;
      return { id, label: labelOf(e, id === "primary" ? "Account 1" : id), homeRaw, home: expandHome(homeRaw) };
    });
    return { active: pickActive(raw?.["active"], accounts.map((a) => a.id)), accounts };
  }

  /** 一家的名单（只取三家共有的那两格）。 */
  private stateOf(provider: AccountProvider): ProviderState<{ id: string; label: string }> {
    return provider === "claude" ? this.claude() : provider === "codex" ? this.codex() : this.gemini();
  }

  revision(provider: AccountProvider): number {
    return this.revisions[provider];
  }

  bump(provider: AccountProvider): number {
    this.revisions[provider] += 1;
    return this.revisions[provider];
  }

  /**
   * 同一个进程里换本体时，把上一个本体的 codex 计数接过来（只往上调）。不接的话新本体从 0 起：上一个本体在交接前最后一刻 +1 的那一次
   * （在跑的刷新刚做完）Studio 没来得及看到，前后都是 0，就不会让席位重建。
   */
  adoptCodexRevision(revision: number): void {
    if (Number.isSafeInteger(revision) && revision > this.revisions.codex) this.revisions.codex = revision;
  }

  /** 过得了连接的视图（令牌原文绝不在里面）。 */
  view(now = Date.now()): AccountsView {
    return { claude: this.claudeView(now), codex: this.codexView(), ...(this.geminiEnabled ? { gemini: this.geminiView() } : {}) };
  }

  private claudeView(now: number): AccountProviderView {
    const s = this.claude();
    const accounts = s.accounts.map((a): AccountView => {
      const email = claudeEmailOf(a.configDir, this.claudeDefaultDir);
      const tokenLive = !!a.token && !a.tokenRejectedAt && (a.tokenExp === null || a.tokenExp > now);
      return {
        id: a.id, label: a.label.slice(0, ACCOUNT_LABEL_MAX), dir: a.configDir, isDefault: a.configDir === this.claudeDefaultDir, exists: existsSync(a.configDir), email,
        loggedIn: tokenLive || existsSync(join(a.configDir, ".credentials.json")) || email !== null,
        hasToken: !!a.token, tokenExpiresAt: a.token ? a.tokenExp : null, tokenRejectedAt: a.token ? a.tokenRejectedAt : null, tokenIssuedAt: a.token ? a.tokenAt : null,
      };
    });
    return { active: s.active, revision: this.revisions.claude, accounts };
  }

  private codexView(): AccountProviderView {
    const s = this.codex();
    const accounts = s.accounts.map((a): AccountView => ({
      id: a.id, label: a.label.slice(0, ACCOUNT_LABEL_MAX), dir: a.home, isDefault: a.home === this.codexDefaultDir, exists: existsSync(a.home), email: codexEmailOf(a.home),
      loggedIn: existsSync(join(a.home, "auth.json")), hasToken: false, tokenExpiresAt: null, tokenRejectedAt: null, tokenIssuedAt: null,
    }));
    return { active: s.active, revision: this.revisions.codex, accounts };
  }

  /** `dir` = CLI 的状态目录 `<home>/.gemini`；`loggedIn` = 凭据文件里有 refresh token（`geminiCredsLanded`，与登录会话认「落盘了」同一条判据）。 */
  private geminiView(): AccountProviderView {
    const s = this.gemini();
    const accounts = s.accounts.map((a): AccountView => ({
      id: a.id, label: a.label.slice(0, ACCOUNT_LABEL_MAX), dir: join(a.home, GEMINI_DIR), isDefault: a.home === this.geminiDefaultHome, exists: existsSync(join(a.home, GEMINI_DIR)), email: geminiEmailOf(a.home),
      loggedIn: geminiCredsLanded(a.home), hasToken: false, tokenExpiresAt: null, tokenRejectedAt: null, tokenIssuedAt: null,
    }));
    return { active: s.active, revision: this.revisions.gemini, accounts };
  }

  // ─── 写 ──────────────────────────────────────────────────────────────

  /** 文件形状与 Studio 时代逐字同构（active + accounts 对象）；令牌四字段只在持有令牌时落盘。 */
  private writeClaude(active: string, accounts: readonly ClaudeEntry[]): void {
    const rows = accounts.map((a) => [a.id, {
      label: a.label, configDir: a.dirRaw,
      ...(a.token ? { token: a.token, tokenAt: a.tokenAt ?? undefined, tokenExp: a.tokenExp ?? undefined, ...(a.tokenRejectedAt ? { tokenRejectedAt: a.tokenRejectedAt } : {}) } : {}),
    }]);
    writeJsonAtomic(this.loc.claudeFile, { active, accounts: Object.fromEntries(rows) }, true);
  }

  private writeCodex(active: string, accounts: readonly CodexEntry[]): void {
    writeJsonAtomic(this.loc.codexFile, { active, accounts: Object.fromEntries(accounts.map((a) => [a.id, { label: a.label, home: a.homeRaw }])) }, false);
  }

  /** 与 codex 的文件同形（active + accounts 对象，行里是 label / home）；里面没有凭据。 */
  private writeGemini(active: string, accounts: readonly GeminiEntry[]): void {
    writeJsonAtomic(this.loc.geminiFile, { active, accounts: Object.fromEntries(accounts.map((a) => [a.id, { label: a.label, home: a.homeRaw }])) }, false);
  }

  private patchClaude(id: string, patch: (e: ClaudeEntry) => ClaudeEntry): void {
    const s = this.claude();
    if (!s.accounts.some((a) => a.id === id)) throw new Error(`Unknown Claude account: ${id}`);
    this.writeClaude(s.active, s.accounts.map((a) => (a.id === id ? patch(a) : a)));
  }

  /**
   * 切号：已经是活跃账号 ⇒ 原样（不 bump）；未知 ⇒ 抛。三家都只改注册表 `active` —— 单元 codex 凭据由 fd-3
   * 私有副本按账号现取（codexAuthBlob），没有跨单元共享文件、也没有活跃链接要摆，所以切号就是一次原子写。
   */
  switchTo(provider: AccountProvider, id: string): { from: string; active: string; revision: number; changed: boolean } {
    const before = this.stateOf(provider);
    if (!before.accounts.some((a) => a.id === id)) throw Object.assign(new Error(`Unknown ${provider} account: ${id}`), { code: "ENOENT" });
    if (before.active === id) return { from: id, active: id, revision: this.revisions[provider], changed: false };
    if (provider === "claude") this.writeClaude(id, this.claude().accounts);
    else if (provider === "codex") this.writeCodex(id, this.codex().accounts);
    else this.writeGemini(id, this.gemini().accounts);
    const revision = this.bump(provider);
    this.log.info("CLI account switched", { provider, from: before.active, to: id, revision });
    return { from: before.active, active: id, revision, changed: true };
  }

  /** 新账号目录自动分配：`.claude-genki-<n>` / `.codex-genki-<n>` / `.gemini-genki-<n>` 里第一个既没注册、目录也不存在的 n（租户实例跟着账号一的缺省目录同父）。 */
  private nextDir(provider: AccountProvider, taken: ReadonlySet<string>): string {
    // gemini：给了的缺省是本机家目录时不认它（种子也不认，见 `geminiPrimaryHome`）⇒ 落在 `~` 下；`~/.gemini-genki-1` 是种子账号一的位置，从 2 数起
    const geminiBase = this.geminiPrimaryHome() === this.loc.geminiHomeDefault ? this.loc.geminiHomeDefault : null;
    const base = provider === "claude" ? this.loc.claudeHomeDefault : provider === "codex" ? this.loc.codexHomeDefault : geminiBase;
    const stem = `.${provider}-genki-`;
    for (let n = 2; n < 100; n++) {
      const dir = base ? resolve(dirname(expandHome(base)), `${stem}${n}`) : `~/${stem}${n}`;
      if (!taken.has(expandHome(dir)) && !existsSync(expandHome(dir))) return dir;
    }
    throw new Error(`No free ${provider} config dir slot`);
  }

  /** 增：缺省目录禁入（与 Studio 时代同一条指令）、同目录不许两个账号；返回新 id。增删改都不碰 active。 */
  add(provider: AccountProvider, label: string | null, dir: string | null): string {
    const cur = provider === "claude" ? this.claude() : provider === "codex" ? this.codex() : this.gemini();
    const taken = new Set(cur.accounts.map((a) => ("configDir" in a ? a.configDir : a.home)));
    const dirRaw = dir?.trim() || this.nextDir(provider, taken);
    const abs = expandHome(dirRaw);
    const defaultDir = provider === "claude" ? this.claudeDefaultDir : provider === "codex" ? this.codexDefaultDir : this.geminiDefaultHome;
    if (abs === defaultDir) throw new Error(`The default directory (${provider === "claude" ? "~/.claude" : provider === "codex" ? "~/.codex" : "~"}) cannot be registered — use a dedicated dir like ~/.${provider}-genkiai-2.`);
    if (taken.has(abs)) throw new Error(`That ${provider === "claude" ? "config" : "home"} dir is already registered to another account.`);
    // 已知缺口：同一毫秒内连加两个账号会拿到同一个 id（这里不对现有 id 查重）；加随机后缀或查重即可。
    const id = `acc${Date.now().toString(36)}`;
    const name = label?.trim() || `Account ${cur.accounts.length + 1}`;
    if (provider === "claude") {
      const s = this.claude();
      this.writeClaude(s.active, [...s.accounts, { id, label: name.slice(0, ACCOUNT_LABEL_MAX), dirRaw, configDir: abs, token: null, tokenAt: null, tokenExp: null, tokenRejectedAt: null }]);
    } else if (provider === "codex") {
      const s = this.codex();
      this.writeCodex(s.active, [...s.accounts, { id, label: name.slice(0, 40), homeRaw: dirRaw, home: abs }]);
    } else {
      const s = this.gemini();
      this.writeGemini(s.active, [...s.accounts, { id, label: name.slice(0, ACCOUNT_LABEL_MAX), homeRaw: dirRaw, home: abs }]);
    }
    return id;
  }

  /** 删：只从注册表摘除，**绝不删目录**（凭据 / 会话文件是用户资产）；活跃账号不许删。 */
  remove(provider: AccountProvider, id: string): void {
    const cur = this.stateOf(provider);
    if (!cur.accounts.some((a) => a.id === id)) throw new Error(`Unknown ${PROVIDER_NAME[provider]} account: ${id}`);
    if (cur.active === id) throw new Error("Cannot remove the active account — switch away first.");
    if (provider === "claude") this.writeClaude(cur.active, this.claude().accounts.filter((a) => a.id !== id));
    else if (provider === "codex") this.writeCodex(cur.active, this.codex().accounts.filter((a) => a.id !== id));
    else this.writeGemini(cur.active, this.gemini().accounts.filter((a) => a.id !== id));
  }

  /** 改名：claude 与 gemini 上限 80（签入成功后可把邮箱填成名字）、codex 40（与 Studio 时代同）。 */
  rename(provider: AccountProvider, id: string, label: string): void {
    const name = label.trim().slice(0, provider === "codex" ? 40 : ACCOUNT_LABEL_MAX);
    if (!name) throw new Error("Label cannot be empty");
    if (provider === "claude") return this.patchClaude(id, (e) => ({ ...e, label: name }));
    const s = provider === "codex" ? this.codex() : this.gemini();
    if (!s.accounts.some((a) => a.id === id)) throw new Error(`Unknown ${PROVIDER_NAME[provider]} account: ${id}`);
    const accounts = s.accounts.map((a) => (a.id === id ? { ...a, label: name } : a));
    if (provider === "codex") this.writeCodex(s.active, accounts);
    else this.writeGemini(s.active, accounts);
  }

  // ─── 令牌（只在工作机上）─────────────────────────────────────────────────

  /** 令牌原文 —— 全接入端唯一读法（凭据钩子与额度探测用）。到期的照样给：CLI 收到 401 会走「登录已过期」，比这里静默扣下更诚实。 */
  claudeToken(id: string): { token: string; issuedAt: number | null } | null {
    const hit = this.claude().accounts.find((a) => a.id === id);
    return hit?.token ? { token: hit.token, issuedAt: hit.tokenAt } : null;
  }

  /** setup-token 成功后落令牌（清掉上一把的 401 记号）。只有**活跃**账号换了令牌，活席位拿的凭据才真的变了 ⇒ 只那时 bump。 */
  setClaudeToken(id: string, token: string, expiresAt: number | null, at = Date.now()): "bumped" | "unchanged" {
    if (!SETUP_TOKEN_SHAPE.test(token)) throw new Error("Not a Claude setup-token");
    this.patchClaude(id, (e) => ({ ...e, token, tokenAt: at, tokenExp: expiresAt, tokenRejectedAt: null }));
    if (this.claude().active !== id) return "unchanged";
    this.bump("claude");
    return "bumped";
  }

  /**
   * 席位拿着令牌吃到 401：给那个账号记号（额度行端「登录已过期」）。戳对不上（之后重新签入换了令牌，旧进程的 401 说的是旧令牌）/ 没令牌 /
   * 已记过 ⇒ false。
   */
  markTokenRejected(id: string | null, issuedAt: number | null | undefined, at = Date.now()): boolean {
    const s = this.claude();
    const accountId = id ?? s.active;
    const hit = s.accounts.find((a) => a.id === accountId);
    if (!hit?.token || hit.tokenRejectedAt) return false;
    if (issuedAt !== undefined && issuedAt !== null && hit.tokenAt !== issuedAt) {
      this.log.info("401 from a seat holding a superseded Claude token — current token left untouched", { accountId });
      return false;
    }
    this.patchClaude(accountId, (e) => ({ ...e, tokenRejectedAt: at }));
    this.bump("claude");
    this.log.warn("Claude setup-token rejected (401) — account needs a fresh sign-in", { accountId });
    return true;
  }

  // ─── gemini ─────────────────────────────────────────────────────────────

  /**
   * 启动时把上一个接入端在登录中途留下的凭据备份放回去（`recoverGeminiSetAside`）：不放回，那个账号在下一次签入之前一直显示没登录。
   * 失败只记日志（账号面坏了不该拦接入端起来）。
   */
  restoreGeminiSetAsides(): void {
    if (!this.geminiEnabled) return;
    for (const a of this.gemini().accounts) {
      try {
        recoverGeminiSetAside(a.home);
      } catch (err) {
        this.log.warn("gemini credentials set aside by an unfinished sign-in could not be restored", { accountId: a.id, err: err instanceof Error ? err.message : String(err) });
      }
    }
  }

  // ─── codex 单元凭据（fd-3 私有副本）───────────────────────────────────────

  /**
   * 单元身份的 codex 凭据 blob（base64 的 auth.json）：活跃 / 指定账号 master 的副本，但 `tokens.refresh_token` 换成占位
   * （CODEX_REFRESH_PLACEHOLDER）。经 fd-3 私有通道交给席位，席位以单元身份落成自己 `CODEX_HOME/auth.json` 0600 ——
   * 不再有跨单元共享文件、不再要 gk-cred；master 的真 refresh_token 不出本进程。无 auth.json / 解析失败 ⇒ null（account.ts 据此
   * 交空串，席位 / 跑手清掉单元里残留的副本、codex 当场 401 —— 不悄悄沿用上一个账号）。
   */
  codexAuthBlob(id: string): string | null {
    const home = this.codex().accounts.find((a) => a.id === id)?.home;
    if (!home) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(resolve(home, "auth.json"), "utf8"));
    } catch {
      return null;
    }
    if (!isRecord(parsed)) return null;
    const tokens = isRecord(parsed["tokens"]) ? parsed["tokens"] : null;
    const stripped = tokens ? { ...parsed, tokens: { ...tokens, refresh_token: CODEX_REFRESH_PLACEHOLDER } } : { ...parsed };
    return Buffer.from(JSON.stringify(stripped), "utf8").toString("base64");
  }

  /**
   * 启动时收回决议 48 之前的共享残留（审 6f5a25ba #1）：旧接入端把活跃账号的 home 改成 gk-cred 0710、master auth.json 改成 gk-cred 0660，
   * 并在 Studio 数据目录放一条 `codex-auth.json` 符号链接指向它。升级只把单元摘出 gk-cred 组、不动这些文件 —— 升级前起的持久会话
   * （preview dev server，接入端重启后按落账认回）仍带着旧的 gk-cred 附加组，照样读得到真 refresh_token。
   * 这里把每个登记账号的 home 收回本进程主组、home 0700、auth.json 0600（组位 / 其他位有任何一位开着、或组不是本进程主组就算残留），
   * 再删那条链接。幂等：没有残留时什么都不动。失败只记日志（账号面坏了不该拦接入端起来），返回值给冒烟看。
   */
  reclaimLegacyCodexShares(): { reclaimed: string[]; linkRemoved: boolean; failed: string[] } {
    const gid = process.getgid?.() ?? -1;
    const exposed = (st: { mode: number; gid: number }): boolean => (st.mode & 0o077) !== 0 || (gid >= 0 && st.gid !== gid);
    const reclaimed: string[] = [];
    const failed: string[] = [];
    for (const home of new Set(this.codex().accounts.map((a) => a.home))) {
      try {
        const dir = statSync(home, { throwIfNoEntry: false });
        if (!dir?.isDirectory()) continue;
        let touched = false;
        if (exposed(dir)) {
          if (gid >= 0) chownSync(home, -1, gid);
          chmodSync(home, 0o700);
          touched = true;
        }
        const file = resolve(home, "auth.json");
        const st = statSync(file, { throwIfNoEntry: false });
        if (st?.isFile() && exposed(st)) {
          if (gid >= 0) chownSync(file, -1, gid);
          chmodSync(file, 0o600);
          touched = true;
        }
        if (touched) reclaimed.push(home);
      } catch (err) {
        failed.push(home);
        this.log.warn("legacy codex credential share could not be reclaimed (home stays readable to pre-upgrade gk-cred holders)", { home, err: err instanceof Error ? err.message : String(err) });
      }
    }
    let linkRemoved = false;
    const link = this.loc.legacyCodexActiveLink;
    try {
      if (lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) {
        unlinkSync(link);
        linkRemoved = true;
      }
    } catch (err) {
      this.log.warn("legacy codex active link could not be removed", { link, err: err instanceof Error ? err.message : String(err) });
    }
    if (reclaimed.length || linkRemoved) this.log.info("legacy codex credential shares reclaimed (pre-48 gk-cred 0710/0660 homes + active link)", { reclaimed, linkRemoved });
    return { reclaimed, linkRemoved, failed };
  }
}
