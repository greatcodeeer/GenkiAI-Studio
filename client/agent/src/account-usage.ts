/**
 * 模型账号额度的**取数**（工作包 2-8，E11）—— 从 Studio 的 `account-usage.ts` 里碰凭据的那一半整体搬来：Keychain / `.credentials.json` 读令牌、
 * 临期刷新并写回来源、打 `api/oauth/usage`、起 `codex app-server` 读 rateLimits、拿 setup-token 打 1 token 的探测。
 * 回给 Studio 的只有数字与失败码（shared `AccountQuota` / `AccountProbeResult`），令牌与凭据文件内容不出这个模块。
 *
 * 留在 Studio 的（不碰凭据）：5 分钟缓存 + 单飞、last-good 遮罩、失败日志的节奏、令牌账号按席位读数折行、探测该不该做。
 *
 * 判据全部沿自 Studio 那份（T144 / T149 / T168 / T195 / T206 的纪律逐条保留，注释里标了出处）：
 * - 凭据新鲜度由凭据本身判，不按来源分叉：读凭据 → 判新鲜度 → 临期即刷 → 写回它自己的来源（T149）；
 * - `security` 的三种结局分得开：ok / absent（明确的退出码 44）/ unavailable（超时、spawn 失败、其余码）—— 含糊的失败不许冒充「没登录」（T168）；
 * - 写回前按刷新时那份凭据的身份快照（refreshToken + accessToken）做乐观并发校验，对不上就放弃写（T131 身份边界）；
 * - 429 的 retry-after 到点之前一个请求都不发（T144）；401 = 这把 token 死了，立刻刷新一次再试（T149）。
 */
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { accessSync, constants as fsConstants, existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, resolve } from "node:path";
import { ACCOUNT_PROBE_HEADERS, type AccountProbeResult, type AccountQuota, type AccountQuotaWindow, type RefreshTrigger } from "@genkiai-studio/shared/agent-protocol";
import type { InternalChild, InternalSpawnSpec } from "./internal-spawn.js";
import { redactSecrets, redactTailForLog } from "@genkiai-studio/shared/redact";
import type { Logger } from "./log.js";

const USAGE_ENDPOINT = "https://api.anthropic.com/api/oauth/usage";
const PROBE_ENDPOINT = "https://api.anthropic.com/v1/messages";
const KEYCHAIN_SERVICE = "Claude Code-credentials";
const FETCH_TIMEOUT_MS = 10_000;
const CODEX_APP_SERVER_TIMEOUT_MS = 25_000;
/** 服务端 429 给的退避上限（防一个畸形的 retry-after 把该域静音一整天）；没给 retry-after ⇒ 5 分钟（= Studio 的采集 TTL）。 */
const MAX_BACKOFF_MS = 60 * 60_000;
const DEFAULT_BACKOFF_MS = 5 * 60_000;
/** T144 · OAuth 刷新端点与 client_id —— 取自装机的 Claude CLI 自身（它就是写这份凭据文件的人）。 */
const OAUTH_TOKEN_ENDPOINT = "https://platform.claude.com/v1/oauth/token";
const OAUTH_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
/** 临期就刷：差 1 分钟到期时再拿去用，很可能在飞行途中就死了。 */
const TOKEN_REFRESH_SKEW_MS = 60_000;
/** = shared/types 的 `KEYCHAIN_UNAVAILABLE`（基础设施码，不是凭据码：Studio 走 last-good 遮罩，不翻红）。 */
export const KEYCHAIN_UNAVAILABLE = "keychain_unavailable";
/** `security find-generic-password` 条目未命中的退出码（实测）。 */
const SECURITY_EXIT_NOT_FOUND = 44;
/** OAuth 令牌上非 Haiku 模型要求首个 system 块是 Claude Code 的原句（探测照带）。 */
const CLAUDE_CODE_SYSTEM = "You are Claude Code, Anthropic's official CLI for Claude.";

export interface UsageDeps {
  /** 缺省全局 fetch；冒烟换成假上游。 */
  fetch?: typeof fetch;
  /** Keychain 这条路用不用（缺省 darwin 才用：Linux / Space 上凭据只在 `.credentials.json` 里，`security` 不在是常态）。 */
  keychain?: boolean;
  /** `security` 的可执行名（冒烟可指假的）。 */
  securityBin?: string;
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const failed = (error: string, detail?: string, refreshTrigger?: RefreshTrigger): AccountQuota => ({
  ok: false,
  error,
  ...(detail ? { errorDetail: detail.slice(0, 500) } : {}),
  ...(refreshTrigger ? { refreshTrigger } : {}),
  fiveHour: null,
  sevenDay: null,
  fable: null,
});

/** 刷新端点回非 2xx 时最多读这么多正文（够装一份 OAuth 错误回执；再长就不是那个形状，按「不是 JSON」写）。 */
const REFRESH_ERROR_BODY_CAP = 8192;

/** 有界读正文：读够 `cap` 字节就停，余下的取消。 */
async function readCapped(res: Response, cap: number): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < cap) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.byteLength;
    }
  } finally {
    void reader.cancel().catch(() => undefined);
  }
  return Buffer.concat(chunks).subarray(0, cap).toString("utf8");
}

/**
 * T355 · 刷新端点回非 2xx 时的归因。OAuth 的错误回执（RFC 6749 §5.2）实测是
 * `400 {"error":"invalid_grant","error_description":"Refresh token not found or invalid"}`。
 * 只取 `error` 与 `error_description` 两格（字符串，单行，各截 200 字），别的格一概不看 —— 请求里的 refresh token 被回显也进不来。
 * 回执不是 JSON、或没有这两格 ⇒ 只写状态与正文类型，不写正文。
 * 次序有讲究：先按值抹凭据（`scrub`）、再按形态抹（`redactSecrets`），**最后**才压成一行、截断。
 * 先截断的话，一把跨在 200 字边界上的 token 只剩前半截，按整值抹就认不出它了（review #74）。
 */
async function refreshRejectionDetail(res: Response, scrub: (text: string) => string): Promise<string> {
  const type = (res.headers.get("content-type") ?? "").split(";")[0]?.trim() || "none";
  const plain = `status=${res.status} content_type=${type} (body not logged)`;
  let body: unknown;
  try {
    body = JSON.parse(await readCapped(res, REFRESH_ERROR_BODY_CAP));
  } catch {
    return plain;
  }
  if (!isRecord(body)) return plain;
  const field = (name: string): string | null => {
    const v = body[name];
    return typeof v === "string" && v.trim() ? oneLine(redactSecrets(scrub(v))).slice(0, PROBE_NOTE_MAX) : null;
  };
  const error = field("error");
  const description = field("error_description");
  if (!error && !description) return plain;
  return redactSecrets([`status=${res.status}`, error ? `error=${error}` : null, description ? `error_description=${description}` : null].filter(Boolean).join(" "));
}

function pctOf(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.max(0, Math.min(100, value));
}

function tsOf(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value > 10_000_000_000 ? value : value * 1000;
  if (typeof value !== "string" || !value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

// 已知缺口：有 resets_at、没 utilization 的窗整个丢成 null（下面 fableWeeklyOf 同理）—— 可共享类型允许
// `percent: null`，web QuotaRow 也会把它画成「— + 重置时间」；上游实际会不会这样发未实测。
function windowOf(block: unknown): AccountQuotaWindow | null {
  if (!isRecord(block)) return null;
  const percent = pctOf(block["utilization"]);
  return percent === null ? null : { percent, resetAt: tsOf(block["resets_at"]) };
}

function isFableKey(value: unknown): boolean {
  return typeof value === "string" && /(^|[-_ ])fable([-_ ]|$)|claude[-_ ]?fable[-_ ]?5/i.test(value);
}

/** limits[] 里 Fable 的 weekly_scoped 周窗（按 scope.model 的 Fable 身份挑，不看 is_active —— 那是「约束性」不是「存在性」）；字段名 percent / utilization 两名并读。 */
export function fableWeeklyOf(data: Record<string, unknown>): AccountQuotaWindow | null {
  const limits = data["limits"];
  if (!Array.isArray(limits)) return null;
  const scoped = limits.filter((item): item is Record<string, unknown> => {
    if (!isRecord(item) || item["kind"] !== "weekly_scoped" || item["group"] !== "weekly") return false;
    const scope = item["scope"];
    if (!isRecord(scope)) return false;
    const model = scope["model"];
    return isFableKey(model) || (isRecord(model) && ["id", "display_name", "displayName", "name", "slug"].some((k) => isFableKey(model[k])));
  });
  if (!scoped.length) return null;
  const pick = scoped.find((item) => item["is_active"] === true) ?? scoped[0]!;
  const percent = pctOf(pick["percent"] ?? pick["utilization"]);
  return percent === null ? null : { percent, resetAt: tsOf(pick["resets_at"]) };
}

// ─── 凭据（Keychain / `.credentials.json`）───────────────────────────────────

type CredentialSource = { kind: "keychain"; service: string } | { kind: "file"; path: string };
interface Credential {
  oauth: Record<string, unknown>;
  whole: Record<string, unknown>;
  source: CredentialSource;
}
interface CredentialSnapshot {
  refreshToken: unknown;
  accessToken: unknown;
}
type SecurityOutcome = { kind: "ok"; stdout: string } | { kind: "absent" } | { kind: "unavailable"; detail: string };
type KeychainRead = { kind: "ok"; whole: Record<string, unknown>; oauth: Record<string, unknown> } | { kind: "absent"; why: "not_found" | "bad_shape" | "parse_error" } | { kind: "unavailable"; detail: string };
type CredentialRead = { cred: Credential } | { cred: null; keychainUnavailable: string | null; missDetail: string | null };
/** `detail` = 一句归因（写进额度行的 `errorDetail`）；`refreshTrigger` = 失败发生在刷新里时，这次刷新的起因。 */
type TokenResult = { token: string; error?: never; detail?: never; refreshTrigger?: never } | { token: null; error: string; detail?: string; refreshTrigger?: RefreshTrigger };
type WriteOutcome = "written" | "superseded" | "unavailable";

/** 还是刷新前那份凭据吗？两个 token 字段**都**要对上（上游不轮换 refresh token 时，只比 refreshToken 认不出「CLI 自己刚刷过」）。 */
function snapshotMatches(current: Record<string, unknown>, expected: CredentialSnapshot): boolean {
  return current["refreshToken"] === expected.refreshToken && current["accessToken"] === expected.accessToken;
}

export function keychainServiceFor(configDir: string): string {
  return `${KEYCHAIN_SERVICE}-${createHash("sha256").update(configDir).digest("hex").slice(0, 8)}`;
}

/** 一个 configDir 的额度取数器（每个账号的退避表跨调用存活：接入端进程内一份）。 */
export class ClaudeUsage {
  private readonly backoffUntil = new Map<string, number>();
  private readonly fetchOverride: typeof fetch | null;
  private readonly keychain: boolean;
  private readonly securityBin: string;

  constructor(
    private readonly defaultDir: string,
    deps: UsageDeps = {},
  ) {
    this.fetchOverride = deps.fetch ?? null;
    this.keychain = deps.keychain ?? process.platform === "darwin";
    this.securityBin = deps.securityBin ?? "security";
  }

  /** 每次现取（不在构造时绑死全局 fetch）：进程内的探针 / 冒烟会在运行期换 `globalThis.fetch`。 */
  private get fetchFn(): typeof fetch {
    return this.fetchOverride ?? globalThis.fetch;
  }

  private security(args: string[]): Promise<SecurityOutcome> {
    return new Promise((done) => {
      execFile(this.securityBin, args, { encoding: "utf8", timeout: 5_000 }, (err, stdout) => {
        if (!err) return done({ kind: "ok", stdout: typeof stdout === "string" ? stdout : "" });
        // `code` 两种运行时形态：非零退出是 number（44），spawn 层错误是 string（"ENOENT"）
        const code: unknown = (err as { code?: unknown }).code;
        if (code === SECURITY_EXIT_NOT_FOUND) return done({ kind: "absent" });
        done({ kind: "unavailable", detail: err.killed ? "timeout" : typeof code === "string" ? code : `exit_${String(code ?? "unknown")}` });
      });
    });
  }

  private async keychainCredential(service: string): Promise<KeychainRead> {
    const r = await this.security(["find-generic-password", "-s", service, "-w"]);
    if (r.kind === "absent") return { kind: "absent", why: "not_found" };
    if (r.kind !== "ok") return r;
    const raw = r.stdout.trim();
    // 退出 0 却零输出：不是「条目不在」（那是 44），按基础设施失败归类
    if (!raw) return { kind: "unavailable", detail: "empty_stdout" };
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed) || !isRecord(parsed["claudeAiOauth"])) return { kind: "absent", why: "bad_shape" };
      return { kind: "ok", whole: parsed, oauth: parsed["claudeAiOauth"] };
    } catch {
      return { kind: "absent", why: "parse_error" };
    }
  }

  private async keychainAccount(service: string): Promise<string | null> {
    const r = await this.security(["find-generic-password", "-s", service]);
    if (r.kind !== "ok") return null;
    return /"acct"<blob>="([^"]*)"/.exec(r.stdout)?.[1] ?? null;
  }

  /** 写回 keychain：acct 先查，再「重读 → 比对 → 写」，三步之间零 await 以外的往返（`security` 没有 CAS，窗口压到写那一次 spawn）。 */
  private async writeKeychain(service: string, expected: CredentialSnapshot, patch: Record<string, unknown>): Promise<WriteOutcome> {
    const account = await this.keychainAccount(service);
    if (!account) return "unavailable";
    const current = await this.keychainCredential(service);
    if (current.kind === "unavailable") return "unavailable";
    if (current.kind !== "ok" || !snapshotMatches(current.oauth, expected)) return "superseded";
    const payload = JSON.stringify({ ...current.whole, claudeAiOauth: { ...current.oauth, ...patch } });
    const wrote = await this.security(["add-generic-password", "-U", "-s", service, "-a", account, "-w", payload]);
    return wrote.kind === "ok" ? "written" : "unavailable";
  }

  /** 读出 configDir 的凭据连同来源：keychain 分身条目 → 缺省目录才许回落裸名条目 → `<dir>/.credentials.json`。 */
  async readCredential(configDir: string): Promise<CredentialRead> {
    const usable = (c: { oauth: Record<string, unknown> }): boolean =>
      (typeof c.oauth["accessToken"] === "string" && !!c.oauth["accessToken"]) || (typeof c.oauth["refreshToken"] === "string" && !!c.oauth["refreshToken"]);
    let unavailable: string | null = null;
    const misses: string[] = [];
    const probe = async (label: string, service: string): Promise<Credential | null> => {
      if (!this.keychain) return null;
      const r = await this.keychainCredential(service);
      if (r.kind === "unavailable") {
        unavailable ??= r.detail;
        misses.push(`${label}=${r.detail}`);
        return null;
      }
      if (r.kind === "ok" && usable(r)) return { whole: r.whole, oauth: r.oauth, source: { kind: "keychain", service } };
      misses.push(`${label}=${r.kind === "ok" ? "entry_unusable" : r.why}`);
      return null;
    };
    const scoped = await probe("keychain", keychainServiceFor(configDir));
    if (scoped) return { cred: scoped };
    if (configDir === this.defaultDir) {
      const legacy = await probe("legacy", KEYCHAIN_SERVICE);
      if (legacy) return { cred: legacy };
    }
    const path = resolve(configDir, ".credentials.json");
    try {
      const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
      if (isRecord(parsed) && isRecord(parsed["claudeAiOauth"])) return { cred: { whole: parsed, oauth: parsed["claudeAiOauth"], source: { kind: "file", path } } };
      misses.push("file=bad_shape");
    } catch (err) {
      misses.push(`file=${(err as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable"}`);
    }
    return { cred: null, keychainUnavailable: unavailable, missDetail: misses.length ? misses.join(" ") : null };
  }

  /** 原子写回凭据文件，但先确认这份文件还是刷新时的那一份；读不回来就放弃（不拿 `{}` 兜底把凭据复活）。 */
  private writeCredentialsFile(path: string, expected: CredentialSnapshot, patch: Record<string, unknown>): boolean {
    let whole: Record<string, unknown>;
    let current: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
      if (!isRecord(parsed) || !isRecord(parsed["claudeAiOauth"])) return false;
      whole = parsed;
      current = parsed["claudeAiOauth"];
    } catch {
      return false;
    }
    if (!snapshotMatches(current, expected)) return false;
    // 临时名猜不到、独占创建（`wx` = O_CREAT|O_EXCL：落点已有任何条目、含预先摆好的链接 ⇒ EEXIST，不跟随、不截断别处的文件）
    const tmp = `${path}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
    try {
      writeFileSync(tmp, JSON.stringify({ ...whole, claudeAiOauth: { ...current, ...patch } }, null, 2), { mode: 0o600, flag: "wx" });
      renameSync(tmp, path);
    } catch (err) {
      rmSync(tmp, { force: true });
      throw err;
    }
    return true;
  }

  /**
   * 刷新并写回来源。刷不动时绝不把死 token 拿去打 usage 端点（401 → 限流 → 429 那个自我维持循环的燃料）。
   * T355 · 刷不动的每一条路都带一句归因（`detail`）和这次刷新的起因（`refreshTrigger`）：Studio 的红态行与段的闭合行凭它说得出
   * 「refresh token 作废、要重新登录」还是「请求本身被拒」，以及刷新为什么发起。归因里不会有这份凭据的两把 token
   * （截断之前先按值抹，`fail()` 里最后再抹一遍）。
   */
  private async refresh(cred: Credential, refreshTrigger: RefreshTrigger): Promise<TokenResult> {
    const refreshToken = cred.oauth["refreshToken"];
    const access0 = cred.oauth["accessToken"];
    const scrub = (text: string): string =>
      [refreshToken, access0].reduce<string>((s, t) => (typeof t === "string" && t.length >= 8 ? s.split(t).join("<redacted>") : s), text);
    const fail = (error: string, detail: string): TokenResult => ({ token: null, error, detail: scrub(detail), refreshTrigger });
    if (typeof refreshToken !== "string" || !refreshToken) return fail("token_expired", "no refresh token in the credential");
    const expected: CredentialSnapshot = { refreshToken, accessToken: cred.oauth["accessToken"] };
    try {
      const res = await this.fetchFn(OAUTH_TOKEN_ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/json", "User-Agent": "genkiai-agent-account-usage/1.0" },
        body: JSON.stringify({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: OAUTH_CLIENT_ID }),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!res.ok) return fail(`token_refresh_${res.status}`, await refreshRejectionDetail(res, scrub));
      const body: unknown = await res.json();
      const access = isRecord(body) ? body["access_token"] ?? body["accessToken"] : null;
      if (typeof access !== "string" || !access) return fail("token_refresh_bad_response", `status=${res.status} the response has no access token`);
      const expiresIn = (body as Record<string, unknown>)["expires_in"] ?? (body as Record<string, unknown>)["expiresIn"];
      const rotated = (body as Record<string, unknown>)["refresh_token"] ?? (body as Record<string, unknown>)["refreshToken"];
      const patch = {
        accessToken: access,
        refreshToken: typeof rotated === "string" && rotated ? rotated : refreshToken,
        ...(typeof expiresIn === "number" && Number.isFinite(expiresIn) ? { expiresAt: Date.now() + expiresIn * 1000 } : {}),
      };
      const wrote: WriteOutcome = cred.source.kind === "keychain" ? await this.writeKeychain(cred.source.service, expected, patch) : this.writeCredentialsFile(cred.source.path, expected, patch) ? "written" : "superseded";
      if (wrote === "unavailable") return fail(KEYCHAIN_UNAVAILABLE, "the refresh succeeded, the Keychain write was unavailable");
      if (wrote === "superseded") return fail("token_refresh_superseded", "the credential changed while the refresh was in flight");
      return { token: access };
    } catch (err) {
      if (err instanceof Error && err.name === "TimeoutError") return fail("token_refresh_timeout", `no response in ${FETCH_TIMEOUT_MS} ms`);
      // 2xx 的正文解析不了：SyntaxError 的消息里带着一截正文（可能是新 token 的一段），不写消息
      if (err instanceof SyntaxError) return fail("token_refresh_failed", "the token response body is not JSON (body not logged)");
      const cause = err instanceof Error ? (err as { cause?: { code?: unknown } }).cause : undefined;
      const code = typeof cause?.code === "string" ? ` (${cause.code})` : "";
      // 先按值抹、再截断（probeNote 截 200 字），理由同 refreshRejectionDetail
      return fail("token_refresh_failed", probeNote(scrub(err instanceof Error ? `${err.name}: ${err.message}${code}` : String(err))));
    }
  }

  /** 该 configDir 当前可用的 access token。`forceRefresh` = 上游刚回 401（别管 expiresAt 怎么说）。 */
  private async tokenFor(configDir: string, forceRefresh = false): Promise<TokenResult> {
    const read = await this.readCredential(configDir);
    if (!read.cred) {
      const detail = read.missDetail ? { detail: read.missDetail } : {};
      return read.keychainUnavailable !== null ? { token: null, error: KEYCHAIN_UNAVAILABLE, ...detail } : { token: null, error: "not_logged_in", ...detail };
    }
    const token = read.cred.oauth["accessToken"];
    const hasAccess = typeof token === "string" && !!token;
    // T355 · 三种起因各有名字，刷新失败时随额度行交给 Studio（红态行的 `refreshTrigger`）
    const trigger: RefreshTrigger | null = forceRefresh ? "forced" : !hasAccess ? "no_access_token" : isExpiringCredential(read.cred.oauth) ? "expiring" : null;
    if (trigger) return this.refresh(read.cred, trigger);
    return { token: token as string };
  }

  private async usageRequest(token: string): Promise<{ quota: AccountQuota; status: number | null; retryAfterMs: number | null }> {
    try {
      const res = await this.fetchFn(USAGE_ENDPOINT, {
        headers: { Authorization: `Bearer ${token}`, "anthropic-beta": "oauth-2025-04-20", "User-Agent": "genkiai-agent-account-usage/1.0" },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      const raw = res.status === 429 ? res.headers.get("retry-after") : null;
      const secs = raw && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
      const retryAfterMs = Number.isFinite(secs) && secs > 0 ? secs * 1000 : null;
      if (!res.ok) return { quota: failed(`usage_api_${res.status}`), status: res.status, retryAfterMs };
      const data: unknown = await res.json();
      if (!isRecord(data)) return { quota: failed("bad_response"), status: res.status, retryAfterMs };
      return { quota: { ok: true, error: null, fiveHour: windowOf(data["five_hour"]), sevenDay: windowOf(data["seven_day"]), fable: fableWeeklyOf(data) }, status: res.status, retryAfterMs };
    } catch (err) {
      return { quota: failed(err instanceof Error && err.name === "TimeoutError" ? "timeout" : "fetch_failed"), status: null, retryAfterMs: null };
    }
  }

  /** 文件凭据账号的一行额度（退避窗内如实报仍在限流、但不发请求；401 刷新一次再试，刷不动是凭据类失败）。 */
  async fetch(configDir: string): Promise<AccountQuota> {
    if (Date.now() < (this.backoffUntil.get(configDir) ?? 0)) return failed("usage_api_429");
    const auth = await this.tokenFor(configDir);
    if (auth.token === null) return failed(auth.error, auth.detail, auth.refreshTrigger);
    const settle = (r: { quota: AccountQuota; status: number | null; retryAfterMs: number | null }): AccountQuota => {
      if (r.status === 429) this.backoffUntil.set(configDir, Date.now() + Math.min(r.retryAfterMs ?? DEFAULT_BACKOFF_MS, MAX_BACKOFF_MS));
      if (r.quota.ok) this.backoffUntil.delete(configDir);
      return r.quota;
    };
    const first = await this.usageRequest(auth.token);
    if (first.status !== 401) return settle(first);
    const refreshed = await this.tokenFor(configDir, true);
    if (refreshed.token === null) return failed(refreshed.error, refreshed.detail, refreshed.refreshTrigger);
    return settle(await this.usageRequest(refreshed.token));
  }

  /** 登录终局校验：CLI 退出 0 ≠ 凭据落盘（olaf827）。keychain 基础设施失败 ⇒ unverifiable（别把真成功打成 failed）。 */
  async verifyLanded(configDir: string): Promise<"landed" | "missing" | "unverifiable"> {
    const read = await this.readCredential(configDir);
    if (read.cred) return "landed";
    return read.keychainUnavailable !== null ? "unverifiable" : "missing";
  }

  /**
   * setup-token 账号的 1 token 探测（令牌 scope 不含 usage API）：POST /v1/messages，只把 ACCOUNT_PROBE_HEADERS 里带到的头原样交回。
   * 模型 / effort 由 Studio 给（Assistant 席那一对；effort 为 null ⇒ 不带 `output_config`，API 按默认跑）。
   * 永不抛：网络失败 ⇒ status 0、没有头（Studio 按「探失败」退避）。401 不判令牌死（缺头 / 被网关拒也会 401 —— 真死由席位的 401 判）。
   */
  async probe(token: string, model: string, effort: string | null = null): Promise<AccountProbeResult> {
    try {
      const res = await this.fetchFn(PROBE_ENDPOINT, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "anthropic-version": "2023-06-01",
          "anthropic-beta": "oauth-2025-04-20",
          "content-type": "application/json",
          "User-Agent": "genkiai-agent-quota-probe/1.0",
        },
        body: JSON.stringify({ model, max_tokens: 1, ...(effort ? { output_config: { effort } } : {}), system: [{ type: "text", text: CLAUDE_CODE_SYSTEM }], messages: [{ role: "user", content: "." }] }),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      const headers: Record<string, string> = {};
      for (const k of ACCOUNT_PROBE_HEADERS) {
        const v = res.headers.get(k);
        if (v !== null && v.length <= 32) headers[k] = v;
      }
      await res.body?.cancel().catch(() => undefined);
      return { status: res.status, headers };
    } catch {
      return { status: 0, headers: {} };
    }
  }
}

export function isExpiringCredential(oauth: Record<string, unknown>, now = Date.now()): boolean {
  const expiresAt = Number(oauth["expiresAt"]);
  return Number.isFinite(expiresAt) && expiresAt > 0 && now >= expiresAt - TOKEN_REFRESH_SKEW_MS;
}

// ─── codex：app-server 一问一杀 ─────────────────────────────────────────────

interface CodexRateLimits {
  rateLimits?: { primary?: { usedPercent?: unknown; resetsAt?: unknown } };
}

/**
 * codex 可执行文件：`CODEX_BIN` > PATH > 兜底安装位（沿自退役 monitor 的实测清单：常驻进程的 PATH 是启动那一刻继承的，codex 自更新会把带版本号的
 * 临时目录整个换掉，逐轮解析 + 稳定安装位才能自愈）。找不到 ⇒ null（行上 `codex_bin_not_found`）。
 */
export function resolveCodexBin(env: NodeJS.ProcessEnv = process.env): string | null {
  const exec = (p: string): boolean => {
    try {
      accessSync(p, fsConstants.X_OK);
      return statSync(p).isFile();
    } catch {
      return false;
    }
  };
  const onPath = (name: string): string | null => (env["PATH"] ?? "").split(delimiter).filter(Boolean).map((d) => resolve(d, name)).find(exec) ?? null;
  const override = (env["CODEX_BIN"] ?? "").trim();
  const candidates = [
    override ? (isAbsolute(override) ? override : onPath(override) ?? "") : "",
    onPath("codex") ?? "",
    resolve(homedir(), ".local", "bin", "codex"),
    resolve(homedir(), ".codex", "packages", "standalone", "current", "bin", "codex"),
    "/Applications/ChatGPT.app/Contents/Resources/codex",
    "/opt/homebrew/bin/codex",
    "/usr/local/bin/codex",
  ];
  return candidates.find((p) => p && exec(p)) ?? null;
}

/** 起 codex 的口子：接入端 ProcChannel 的内部 spawn（与 Studio 请求的 spawn 同一套席位规则，见 proc.ts `spawnInternal`）。 */
export type CliSpawner = (spec: InternalSpawnSpec) => InternalChild;

/** 探针收尾的形态（T195：来源名跟着形态走 —— 健康收尾、真超时、早退 / 报错在日志里分得开）。 */
type ProbeSettle = "ok" | "timeout" | "failed";
const PROBE_INTENT: Readonly<Record<ProbeSettle, string>> = { ok: "usage_probe_settle", timeout: "usage_probe_timeout", failed: "usage_probe_failed" };
/** 提前刷新那一问的收尾来源：一个账号约一周一次，三种形态都落 INFO（不在例行集合里）。 */
const REFRESH_INTENT: Readonly<Record<ProbeSettle, string>> = { ok: "codex_refresh_settle", timeout: "codex_refresh_timeout", failed: "codex_refresh_failed" };

/** `codex app-server` 一问一收里的那一问：方法、参数、收尾来源名、失败日志里的叫法。 */
interface CodexCall {
  method: string;
  params: Record<string, unknown>;
  intents: Readonly<Record<ProbeSettle, string>>;
  what: string;
}
const RATE_LIMITS_CALL: CodexCall = { method: "account/rateLimits/read", params: {}, intents: PROBE_INTENT, what: "codex rate limits probe" };
/** `refreshToken: true` = codex 走它自己的 refresh-token 流程并写回 `auth.json`（app-server 协议 v2 `GetAccountParams`）。 */
const REFRESH_CALL: CodexCall = { method: "account/read", params: { refreshToken: true }, intents: REFRESH_INTENT, what: "codex login refresh" };

/**
 * 起了 codex 之后回调一次，交给调用方一个「这只进程没了」的 promise（退出，或根本没起来）。结果照旧在问到答案 / 超时的那一刻就交；
 * 进程的死活另算：调用方按 home 排队，凭它把这个 home 占到进程真的退了为止（account.ts `onCodexHome`）—— 探针与刷新都可能让 codex 改写 master，
 * 这一问收了、进程却还活着，下一件就会和它同时动同一个 `auth.json`。
 */
export type CodexChildWatch = (gone: Promise<void>) => void;

/**
 * codex 一个 home 的额度（Codex 已取消 5h 统计，primary 即周窗）。
 * 探针失败的行：码按 `codexCredentialCode` 归（上游拒了这份登录 ⇒ `usage_api_401` / `usage_api_403`；其余 `timeout` / `fetch_failed`），
 * `errorDetail` 带那一句归因（与 kill intent 行的 `error` 同一句）—— Studio 的失败行自己就说得出上游回了什么，不用按 key 回接入端日志里对。
 */
export async function fetchCodexAccountQuota(home: string, spawn: CliSpawner, log: Logger, key?: string, timeoutMs = CODEX_APP_SERVER_TIMEOUT_MS, onChild?: CodexChildWatch): Promise<AccountQuota> {
  const none: AccountQuota = { ok: false, error: null, fiveHour: null, sevenDay: null, fable: null };
  if (!existsSync(resolve(home, "auth.json"))) return { ...none, error: "not_logged_in" };
  const bin = resolveCodexBin();
  if (!bin) return { ...none, error: "codex_bin_not_found" };
  try {
    const data = await codexRateLimits(bin, home, spawn, log, timeoutMs, key, onChild);
    const primary = data?.rateLimits?.primary;
    const pct = pctOf(primary?.usedPercent);
    if (pct === null) return { ...none, error: "bad_response" };
    return { ok: true, error: null, fiveHour: null, sevenDay: { percent: pct, resetAt: tsOf(primary?.resetsAt) }, fable: null };
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    if (code === "ENOENT") return { ...none, error: "codex_bin_not_found" };
    const failure = err instanceof Error ? err : null;
    const error = codexCredentialCode(failure ? probeFailures.get(failure)?.rpc : undefined) ?? (failure && /timed out/.test(failure.message) ? "timeout" : "fetch_failed");
    const detail = failure ? probeNoteOf(failure) : "";
    return { ...none, error, ...(detail ? { errorDetail: detail } : {}) };
  }
}

/**
 * codex 的 JSON-RPC 报错说的是不是「上游拒了这份登录」。是 ⇒ 与 claude 那一路同码（shared `isCredentialFailure`：Studio 第一轮就翻红、不拿旧读数遮 ——
 * 被吊销的令牌重试多少轮都不会好）；不是 ⇒ null，照旧 `timeout` / `fetch_failed`（瞬态，下一轮 TTL 重试）。只认两种形状：
 * - **状态位**：codex backend-client 的句式 `<METHOD> <url> failed: <status> <reason>; content-type=…; body=…` —— 取报文里**第一处** `failed: <三位数>`，
 *   是 401 / 403 才算。状态位读得到就只信它：5xx 的 body、URL、请求 id 里出现的 401 / 403 / 令牌字样一律不算。
 * - **令牌作废的原话**（状态位读不到时才看）：点名令牌已作废 / 过期 / 被吊销（`invalidated oauth token`、`token is expired`、`refresh token was revoked`、
 *   `token_invalidated` …）⇒ 按 401 归。
 * 只对 JSON-RPC 报错归类：早退的 stderr、超时、spawn 失败不看字样（那几条路上的 401 字样不是上游对这一问的回答）。
 */
const CODEX_HTTP_STATUS = /\bfailed: (\d{3})\b/;
const CODEX_TOKEN_DEAD = /\b(?:invalidated|expired|revoked) (?:oauth |access |refresh |auth(?:entication)? )?token\b|\btoken (?:is|was|has been|has) (?:invalidated|expired|revoked)\b|\b(?:refresh_)?token_(?:invalidated|expired|revoked)\b/i;
function codexCredentialCode(rpc: string | undefined): "usage_api_401" | "usage_api_403" | null {
  if (rpc === undefined) return null;
  const status = CODEX_HTTP_STATUS.exec(rpc)?.[1];
  if (status !== undefined) return status === "401" ? "usage_api_401" : status === "403" ? "usage_api_403" : null;
  return CODEX_TOKEN_DEAD.test(rpc) ? "usage_api_401" : null;
}

/**
 * T275 · 探针失败的那一句归因：一句话说清是哪条路死的。它写进 kill intent 的 `error`（单次探针失败在接入端 INFO 里只有那一行），
 * 也随回执的 `errorDetail` 交给 Studio（`retainLastGood` 的红态行 / 失败行带它）。
 * 各支的形状：`spawn ENOENT`（child 'error'）、`exited early code=… signal=… stderr=<末尾>`、`rpc: <method> <message>`、`timed out after <n>ms`。
 * stderr 与 RPC 报错可能带凭据：先过 `redactSecrets`（shared，Studio 同一份），再压成一行、截到上限。
 */
const PROBE_NOTE_MAX = 200;
const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();
const probeNote = (raw: string): string => oneLine(redactSecrets(raw)).slice(0, PROBE_NOTE_MAX);
/** 每个失败源给自己的 err 登记：`note` = 短归因；`rpc` = JSON-RPC 报错的原文（只给 `codexCredentialCode` 在进程内归类，不进日志、不出模块）。 */
const probeFailures = new WeakMap<Error, { note: string; rpc?: string }>();
const noted = (err: Error, note: string, rpc?: string): Error => {
  probeFailures.set(err, rpc === undefined ? { note } : { note, rpc });
  return err;
};
/** 没登记的（握手期的同步异常）退回 message。 */
const probeNoteOf = (err: Error): string => probeNote(probeFailures.get(err)?.note ?? err.message);

/** `codex app-server` JSON-RPC：initialize → initialized → account/rateLimits/read，读完即收（kill intent 先落行，T191）。 */
export function codexRateLimits(bin: string, home: string, spawn: CliSpawner, log: Logger, timeoutMs: number, key?: string, onChild?: CodexChildWatch): Promise<CodexRateLimits> {
  return codexAppServerCall(RATE_LIMITS_CALL, bin, home, spawn, log, timeoutMs, key, onChild) as Promise<CodexRateLimits>;
}

/**
 * codex access token 的提前刷新线：剩余寿命 ≤ min(72 h, 寿命的三成) 就该刷（实测寿命 240 h ⇒ 签发后第 7 天）。单元里的副本自己刷不动，
 * 所以线要留得宽：刷新之前刚写下的副本还能用 72 h，这段时间里席位按凭据版本在下一轮前重建。读不到 `exp`（不是 JWT）⇒ 不刷。
 */
export function codexRefreshDue(facts: { issuedAt: number | null; expiresAt: number | null }, now = Date.now()): boolean {
  // 线写在函数里、不做模块级常量：这个文件也进 IMD 主机的包（relay/imd/genki-imd-host.js），那里用不到的模块级常量照样落进包，包一变 IMD 主机就要重启一次
  const marginMs = 72 * 60 * 60_000;
  if (facts.expiresAt === null) return false;
  const life = facts.issuedAt !== null && facts.expiresAt > facts.issuedAt ? facts.expiresAt - facts.issuedAt : null;
  return facts.expiresAt - now <= (life === null ? marginMs : Math.min(marginMs, life * 0.3));
}

/**
 * 让 codex 自己刷新这个 home 的登录（`account/read { refreshToken: true }`）。刷没刷成由调用方看 master 文件里的 access token 换没换，不看这一问的回执：
 * 实测回执可以在令牌已经换好、写回之后才因别的原因报错。返回那一问失败时的一句归因（与 kill intent 行的 `error` 同一句）；回执正常 ⇒ null。
 */
export async function refreshCodexLogin(home: string, spawn: CliSpawner, log: Logger, key?: string, timeoutMs = CODEX_APP_SERVER_TIMEOUT_MS, onChild?: CodexChildWatch): Promise<string | null> {
  const bin = resolveCodexBin();
  if (!bin) return "codex_bin_not_found";
  try {
    await codexAppServerCall(REFRESH_CALL, bin, home, spawn, log, timeoutMs, key, onChild);
    return null;
  } catch (err) {
    return err instanceof Error ? probeNoteOf(err) : probeNote(String(err));
  }
}

/** `codex app-server` 一问一收：initialize → initialized → `call.method`，读完即收（kill intent 先落行，T191）。 */
function codexAppServerCall(call: CodexCall, bin: string, home: string, spawn: CliSpawner, log: Logger, timeoutMs: number, key?: string, onChild?: CodexChildWatch): Promise<unknown> {
  const startedAt = Date.now();
  // CODEX_HOME 就是要问的那个账号；探针以平台身份跑（`instance:account-usage`，隔离开着也不换单元）
  const child = spawn({ ctx: { projectId: "instance:account-usage" }, cmd: bin, args: ["app-server", "--listen", "stdio://"], env: { CODEX_HOME: home, LOG_FORMAT: "json" }, pty: null });
  // 进程没了的那一刻（退出，或根本没起来）交给调用方：它凭这个把 home 占住（见 CodexChildWatch）
  onChild?.(new Promise<void>((resolveGone) => {
    if (child.pid === undefined) return resolveGone();
    child.proc.once("exit", () => resolveGone());
    child.proc.once("error", () => resolveGone());
  }));
  return new Promise((done, reject) => {
    let settled = false;
    let stderr = "";
    /** stderr 被截过头（只留了末尾 2000 字）：窗口开头那一行不完整，凭据的标记可能被切掉、只剩值的后半截。 */
    let stderrCut = false;
    let buffer = "";
    let nextId = 1;
    const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; method: string }>();
    const finish = (settle: ProbeSettle, note?: string): void => {
      clearTimeout(timer);
      child.proc.stdout?.removeAllListeners();
      child.proc.stderr?.removeAllListeners();
      // 不摘 "exit" 监听：internal-spawn 的落账清除与句柄的 exited 都挂在上面（摘了 ⇒ internal/<pid> 永远留账）；自己的 exit 支在 settled 之后是空操作
      void child.terminate(call.intents[settle], { ...(key ? { key } : {}), elapsedMs: Date.now() - startedAt, ...(note !== undefined ? { error: note } : {}) });
    };
    const fail = (err: Error, settle: Exclude<ProbeSettle, "ok"> = "failed"): void => {
      if (settled) return;
      settled = true;
      finish(settle, probeNoteOf(err));
      reject(err);
    };
    const timer = setTimeout(() => fail(noted(new Error(`codex app-server timed out after ${timeoutMs}ms`), `timed out after ${timeoutMs}ms`), "timeout"), timeoutMs);
    timer.unref();
    const request = (method: string, params: Record<string, unknown> = {}): Promise<unknown> => {
      const id = nextId++;
      const p = new Promise<unknown>((res, rej) => pending.set(id, { resolve: res, reject: rej, method }));
      child.write(`${JSON.stringify({ method, id, params })}\n`);
      return p;
    };
    // spawn 失败的 err 带 `syscall: "spawn <bin>"` + `code` ⇒ 归因 `spawn ENOENT`（不带路径）
    child.proc.on("error", (err: NodeJS.ErrnoException) => fail(noted(err, err.code ? `${err.syscall?.split(" ")[0] || "error"} ${err.code}` : err.message)));
    child.proc.on("exit", (code, signal) => {
      if (settled) return;
      // 末尾过 shared `redactTailForLog`：截过头的窗口，开头认不全的那一行不进结果
      const tail = oneLine(redactTailForLog(stderr, 120, stderrCut));
      fail(noted(new Error(`codex app-server exited early; code=${code} signal=${signal} stderr=${tail}`), `exited early code=${code} signal=${signal}${tail ? ` stderr=${tail}` : ""}`));
    });
    child.proc.stderr?.on("data", (chunk: Buffer) => {
      const all = stderr + chunk.toString("utf8");
      if (all.length > 2000) stderrCut = true;
      stderr = all.slice(-2000);
    });
    child.proc.stdout?.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      let idx: number;
      while ((idx = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        let msg: unknown;
        try {
          msg = line ? JSON.parse(line) : null;
        } catch {
          continue;
        }
        if (!isRecord(msg) || typeof msg["id"] !== "number" || !pending.has(msg["id"])) continue;
        const waiter = pending.get(msg["id"])!;
        pending.delete(msg["id"]);
        const rpcError = msg["error"];
        if (rpcError) {
          const message = isRecord(rpcError) && typeof rpcError["message"] === "string" ? rpcError["message"] : JSON.stringify(rpcError);
          waiter.reject(noted(new Error(`${waiter.method} failed: ${JSON.stringify(rpcError).slice(0, 300)}`), `rpc: ${waiter.method} ${message}`, message));
        } else waiter.resolve(msg["result"]);
      }
    });
    void (async () => {
      try {
        await request("initialize", { clientInfo: { name: "genkiai_agent_account_usage", title: "GenkiAI Studio", version: "1.0.0" } });
        child.write(`${JSON.stringify({ method: "initialized", params: {} })}\n`);
        const result = await request(call.method, call.params);
        if (settled) return;
        settled = true;
        finish("ok");
        done(result);
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
      }
    })();
  }).catch((err: unknown) => {
    // 归因过一遍抹除再落行：原始 message 里有子进程的 stderr / RPC 报错原文，可能带凭据
    log.debug(`${call.what} failed`, { key: key ?? null, err: err instanceof Error ? probeNoteOf(err) : probeNote(String(err)) });
    throw err;
  });
}
