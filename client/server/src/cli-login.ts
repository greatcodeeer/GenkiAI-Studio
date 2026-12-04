import { ACCOUNT_AGY_LOGIN_INPUT_MAX_BYTES, ACCOUNT_LOGIN_INPUT_MAX, accountLoginDoneOf, accountLoginStartedOf, type AccountLoginDone } from "@genkiai-studio/shared/agent-protocol";
import type { CliAccountProvider, CliLoginView } from "@genkiai-studio/shared/types";
import { invalidateAccountsQuotaCache } from "./account-usage.js";
import type { AgentLinkHost } from "./agent-client/link-host.js";
import { accountAgent, providerMirror, refreshAccounts, requireProvider } from "./cli-credentials.js";
import { newId } from "./ids.js";
import { createLogger } from "./log.js";
import { redactSecrets } from "@genkiai-studio/shared/redact";

const log = createLogger("cli-login");

/**
 * 远端登录会话（2026-08-20，Ethan 直接指令）：点登录 = 替你把登录流程跑起来、把**链接**发到界面上，用户在自己的浏览器里完成。
 *
 * 2-8（E11 / C13）起流程**跑在工作机上、归接入端**（client/agent/src/account-login.ts）：`claude auth login` / `claude setup-token`（pty）/
 * `codex login --device-auth` / `agy acp --login`（pty，Gemini 账号的 Google 登录）由接入端起、输出由接入端读 —— setup-token 的令牌打在 pty 上，谁读输出谁就见到令牌，
 * 所以认令牌、打码、落注册表都在那边。这里只剩**会话的 Studio 半**：
 * - 发 `account.login`（新的 `ch`），收 `account.login-event`（链接 / 设备码 / 贴错码的提示 / 终局），拼成界面的 `CliLoginView`；
 * - claude 与 gemini 的一次性授权码（gemini 也可以是落地页的整条 URL）经 `account.login-input` 转写进 CLI 的 stdin（只在内存里经过这一跳，不落库、不进日志）；codex 设备码流程什么都不经过这里；
 * - 顶替 / 取消 / 超时 / 关停的**意图**（T137：被我们结束的退出不是失败）与那几行历史日志（`CLI login started / link ready / succeeded / failed /
 *   superseded / cancelled / error / timed out`、`CLI setup-token …`）—— 接入端回来的失败原因已打过令牌码，落盘前再过一遍 `redactSecrets`（链接、设备码）。
 *
 * 纪律（沿用）：每 provider+account 至多一个在跑的会话，重开先顶掉旧的；终局只信接入端的判定（令牌模式要真抓到令牌、文件模式要凭据真的落盘）；
 * 15 分钟兜底超时（与 codex 设备码有效期同拍）。
 */

const LOGIN_TIMEOUT_MS = 15 * 60_000;
/** 终局会话在视图里保留的时长（给 UI 一个看得到 success/failed 的窗口，之后自动消失）。 */
const TERMINAL_TTL_MS = 10 * 60_000;
/** `account.login` 回执的时限：接入端起 CLI（含 pty 中继）通常几十毫秒。 */
const LOGIN_START_TIMEOUT_MS = 20_000;
/** gemini：授权码发出去之后等接入端对这一次提交的回执（`input` 事件）的上限。链路上是一来一回；到点没等到 ⇒ 送没送到不知道（见 submitCliLoginCode）。 */
const LOGIN_INPUT_ACK_TIMEOUT_MS = 5_000;
/** 起登录失败时发出的取消：等接入端为它回终局事件的上限，到点没等到就照样刷一次镜像。接入端先 TERM、5 s 后 KILL，再有 2 s 等 stdio 收完，
 *  30 s 留足余量：到点时接入端的收尾（放回搁开的令牌）一定已经做完。 */
const CANCEL_REFRESH_WAIT_MS = 30_000;

/** 一次提交等到的结局：接入端写进 CLI 了 / 没写（原因）/ 会话先有了终局 / 会话被我们结束了 / 到点没有回执。 */
type InputOutcome = { kind: "taken" } | { kind: "refused"; reason: string | null } | { kind: "settled" } | { kind: "ended" } | { kind: "unknown" };

/** 在途的那一次提交：`attempt` 随 `account.login-input` 发出，接入端在回执里原样带回。 */
interface PendingInput {
  attempt: string;
  resolve: (outcome: InputOutcome) => void;
}

/** spawn 失败 → 视图里的一句话。EVERSION = 接入端没有 pty（setup-token 与 gemini 登录要它）/ 没有账号通道（老接入端）：点名要更新接入端，而不是一句含糊的「起不来」。
 *  gemini 的 ENOENT = 这台机器上还没装 Antigravity CLI（`agy`）。 */
function spawnFailureMessage(provider: CliAccountProvider, err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  const code = (err as { code?: unknown } | null)?.code;
  if (provider === "gemini" && code === "ENOENT" && /spawn/.test(message)) return `The Antigravity CLI (agy) was not found on this machine. [ENOENT] ${message}`;
  if (code !== "EVERSION") return message;
  if (/pty/i.test(message)) return `The machine agent needs an update (接入端待更新): it cannot open a terminal (pty) session, which ${provider === "gemini" ? "the Gemini sign-in" : "claude setup-token"} requires. [EVERSION] ${message}`;
  return `The machine agent needs an update (接入端待更新): it does not run sign-ins yet. [EVERSION] ${message}`;
}

/** 我们**主动**结束一个登录会话的理由（T137）：被 TERM 掉的 CLI 会自己 `exit 143`，退出码分不出「他杀」与「自己失败」—— 意图要在结束之前落下。 */
type LoginEndReason = "superseded" | "cancelled" | "timeout" | "error" | "shutdown";

interface LoginSession {
  id: string;
  view: CliLoginView & { provider: CliAccountProvider; accountId: string };
  /** 接入端那边的会话（`account.login` 的 ch）与链路；还没起来 / 已终局 ⇒ null。 */
  ch: string | null;
  host: AgentLinkHost | null;
  unsubscribe: (() => void) | null;
  pid: number | null;
  tokenMode: boolean;
  /** 凭据域目录（日志的共同键 `key = <provider>:<dir>`，与额度红态 / 恢复行互查）。 */
  dir: string;
  timer: NodeJS.Timeout | null;
  endedBy: LoginEndReason | null;
  supersededBy: string | null;
  /** gemini：一次在途的提交在等接入端对它的回执；没有在途的提交 ⇒ null。 */
  pendingInput: PendingInput | null;
  /** 这个登录上有一次提交到点没等到回执（结局不知道）：此后不带 attempt 的回执认不出是哪一次，只推进视图、不结任何提交。 */
  unknownOutcome: boolean;
  /** 收到了终局帧（`done`）、它的收尾在跑（这一份 promise 在收尾定下终局视图、结了在途提交之后完成）：在途提交的回执时限不再算数。 */
  concluding: Promise<void> | null;
}

const sessions = new Map<string, LoginSession>();

function keyOf(provider: CliAccountProvider, accountId: string): string {
  return `${provider}:${accountId}`;
}

function touch(s: LoginSession, patch: Partial<CliLoginView>): void {
  Object.assign(s.view, patch, { updatedAt: Date.now() });
}

const terminal = (s: LoginSession): boolean => s.view.status === "success" || s.view.status === "failed";

/** 主动结束：意图先落下（接入端的终局帧可能紧跟着就到），再请接入端收掉整棵树（它先落 kill intent，T191）。 */
function endSession(s: LoginSession, reason: LoginEndReason, bySessionId?: string): void {
  if (s.timer) clearTimeout(s.timer);
  s.timer = null;
  s.endedBy = reason;
  s.supersededBy = bySessionId ?? null;
  s.pendingInput?.resolve({ kind: "ended" });
  if (s.ch && s.host) s.host.notify("account.login-cancel", { ch: s.ch });
}

/** 起一个登录会话（旧会话直接顶掉）。返回当前视图；起不来也走 failed 视图，不抛 —— 只有「账号不存在」与「这一家在这台机器上用不了」抛（HTTP 回 400）。 */
export async function startCliLogin(provider: CliAccountProvider, accountId: string): Promise<CliLoginView> {
  requireProvider(provider);
  const key = keyOf(provider, accountId);
  const sessionId = newId("login");
  const existing = sessions.get(key);
  if (existing) endSession(existing, "superseded", sessionId);
  const dir = providerMirror(provider)?.accounts.find((a) => a.id === accountId)?.dir ?? "";
  const now = Date.now();
  const session: LoginSession = {
    id: sessionId,
    view: { provider, accountId, status: "starting", url: null, userCode: null, message: null, startedAt: now, updatedAt: now },
    ch: null, host: null, unsubscribe: null, pid: null, tokenMode: false, dir, timer: null, endedBy: null, supersededBy: null, pendingInput: null, unknownOutcome: false, concluding: null,
  };
  sessions.set(key, session);
  try {
    const host = accountAgent();
    const ch = host.newChannelId();
    session.host = host;
    session.ch = ch;
    // 先订阅再发请求：链接那一帧可能比回执先到
    session.unsubscribe = host.onNotify(ch, (_t, frame) => onEvent(session, frame));
    const started = accountLoginStartedOf(await host.request("account.login", { ch, provider, accountId }, LOGIN_START_TIMEOUT_MS));
    if (!started) throw new Error("account.login reply has an unexpected shape");
    session.pid = started.pid;
    session.tokenMode = started.mode === "token";
    session.dir = started.dir;
    if (session.endedBy) {
      // 等回执的这一拍里已被顶掉 / 取消 / 关停：起来的进程没人要了，当场收掉
      host.notify("account.login-cancel", { ch });
      return session.view;
    }
    const pty = started.pty ? `agent ${started.pty.rows}x${started.pty.cols}` : null;
    log.info("CLI login started", { provider, accountId, sessionId, bin: started.bin, pty, configDir: started.dir, key: `${provider}:${started.dir}` });
    // 终局帧比回执先到、收尾在跑：等它定下终局视图再回，不再上登录时限（通道已经关了）
    if (session.concluding) {
      await session.concluding;
      return session.view;
    }
  } catch (err) {
    session.unsubscribe?.();
    // 回执超时 / 链路抖了：接入端可能已经起了 CLI。通道清掉之前尽力发一次取消（接入端对不认识的 ch 什么也不做；链路已断 ⇒ 接入端随链路收掉它）。
    // 请求发出去过（ch 与链路都在）⇒ 不管取消发没发出去，都排一次镜像刷新
    if (session.ch && session.host) {
      let cancelSent = false;
      try {
        cancelSent = session.host.notify("account.login-cancel", { ch: session.ch });
      } catch {
        /* 链路已断 */
      }
      refreshAfterCancel(session.host, session.ch, cancelSent, provider, accountId);
    }
    session.ch = null;
    const code = (err as { code?: unknown } | null)?.code ?? null;
    if (code === "ENOENT" && /^Unknown (Claude|Codex|Gemini) account/.test(err instanceof Error ? err.message : "")) {
      if (sessions.get(key) === session) sessions.delete(key); // 已被新会话顶掉 ⇒ 那一条不动
      session.pendingInput?.resolve({ kind: "ended" });
      throw err;
    }
    if (session.endedBy) return session.view;
    // 终局帧先到（已成定局或收尾在跑）：终局归 onDone，视图与在途提交都不动；收尾在跑 ⇒ 等它定下终局视图再回
    if (session.concluding) await session.concluding;
    if (session.concluding || terminal(session)) return session.view;
    const message = spawnFailureMessage(provider, err);
    touch(session, { status: "failed", message });
    // 链接可能比回执先到、用户已经交了码：终局视图定下来之后结那一次提交（回 failed 视图）
    session.pendingInput?.resolve({ kind: "settled" });
    log.warn("CLI login error", { provider, accountId, sessionId, reason: redactSecrets(message), code });
    return session.view;
  }
  session.timer = setTimeout(() => {
    if (terminal(session)) return;
    touch(session, { status: "failed", message: "Login timed out." });
    endSession(session, "timeout");
    log.warn("CLI login timed out", { provider, accountId, sessionId });
  }, LOGIN_TIMEOUT_MS);
  session.timer.unref();
  return session.view;
}

/** 接入端的一帧登录事件 → 视图 / 日志。 */
function onEvent(s: LoginSession, frame: Record<string, unknown>): void {
  const kind = frame["kind"];
  const text = typeof frame["text"] === "string" ? frame["text"] : null;
  const { provider, accountId } = s.view;
  if (kind === "done") return void onDone(s, accountLoginDoneOf(frame), text);
  if (kind === "input") return onInputAck(s, frame, text);
  if (s.endedBy || terminal(s)) return;
  if (kind === "url" && text) {
    touch(s, { url: text, status: provider === "claude" || provider === "gemini" ? "awaiting_code" : s.view.status });
    log.info("CLI login link ready", { provider, accountId, configDir: s.dir, key: `${provider}:${s.dir}` });
  } else if (kind === "code" && text && provider === "codex") {
    touch(s, { userCode: text, status: "awaiting_confirmation" });
  } else if (kind === "prompt") {
    // 贴错码（setup-token）：接入端已替用户按过 Enter —— 旧链接清掉，CLI 原话进视图
    touch(s, { ...(frame["reset"] === true ? { url: null } : {}), message: text });
    log.warn(s.tokenMode ? "CLI setup-token code rejected" : "CLI login code rejected", { provider, accountId, sessionId: s.id, reason: redactSecrets(text ?? "") });
  } else if (kind === "error") {
    touch(s, { status: "failed", message: text ?? "The login process could not run." });
    endSession(s, "error");
    log.warn("CLI login error", { provider, accountId, sessionId: s.id, reason: redactSecrets(text ?? "") });
  }
}

/**
 * 接入端对一次提交的回执。带 `attempt` 的回执只结那一次提交：一次到点没等到回执的提交（结局不知道），它的回执晚到时
 * 不会被当成之后重交的那一次的回执。不带 `attempt` 的是上一版接入端的确认（只在 gemini 写进去了才发，认不出是哪一次）⇒ 这个登录上
 * 还没有结局不知道的提交时结在途的那一次；有过（`unknownOutcome`）就谁都不结，在途的那一次到点按「不知道」收。
 * 不管结的是哪一次，`taken` 都是事实：接入端把一串交给了 gemini 的 CLI，视图进 awaiting_confirmation（接入端此后不再收输入，只等 CLI 的答复）。
 * 没人等的拒绝（晚到的、claude 不等回执的提交）⇒ 原因进视图的 message，登录仍在等码。
 */
function onInputAck(s: LoginSession, frame: Record<string, unknown>, text: string | null): void {
  const { provider, accountId } = s.view;
  const attempt = typeof frame["attempt"] === "string" ? frame["attempt"] : null;
  const taken = attempt === null || frame["taken"] === true;
  const live = !s.endedBy && !terminal(s);
  if (taken && live && provider === "gemini" && s.view.status === "awaiting_code") touch(s, { status: "awaiting_confirmation", message: null });
  const pending = s.pendingInput;
  if (pending && (attempt === null ? !s.unknownOutcome : attempt === pending.attempt)) {
    pending.resolve(taken ? { kind: "taken" } : { kind: "refused", reason: text });
    return;
  }
  if (attempt === null) return;
  if (taken) {
    if (provider === "gemini") log.info("CLI login input passed to the CLI after its submission stopped waiting", { provider, accountId, sessionId: s.id, attempt });
  } else if (live && s.view.status === "awaiting_code" && text) {
    touch(s, { message: text });
  }
}

/** 终局帧：先把终局视图定下来（成功要等镜像刷新），再结在途的那一次提交（照定下来的视图回，不回一份还在等码的）。 */
function onDone(s: LoginSession, done: AccountLoginDone, text: string | null): Promise<void> {
  s.concluding = concludeDone(s, done, text)
    .catch((err: unknown) => log.warn("CLI login conclusion failed", { sessionId: s.id, err: err instanceof Error ? err.message : String(err) }))
    .finally(() => s.pendingInput?.resolve({ kind: "settled" }));
  return s.concluding;
}

/**
 * 每一次请求发出去之后失败的起登录恰排一次镜像刷新：取消发出去了 ⇒ 这个通道的终局事件（接入端收掉 CLI、放回搁开的令牌之后发）一到就刷，
 * 否则（取消没发出去、那一帧不来、链路换过）到 `CANCEL_REFRESH_WAIT_MS` 刷。只刷镜像，不碰任何会话的视图；`refreshAccounts` 走此刻的链路。
 */
function refreshAfterCancel(host: AgentLinkHost, ch: string, cancelSent: boolean, provider: CliAccountProvider, accountId: string): void {
  const refresh = (): void =>
    void refreshAccounts().catch((err: unknown) => log.warn("account list refresh after a cancelled login start failed", { provider, accountId, err: err instanceof Error ? err.message : String(err) }));
  let off: () => void = () => undefined;
  const timer = setTimeout(() => {
    off();
    refresh();
  }, CANCEL_REFRESH_WAIT_MS);
  timer.unref();
  if (!cancelSent) return;
  off = host.onNotify(ch, (_t, frame) => {
    if (frame["kind"] !== "done" && frame["kind"] !== "error") return;
    clearTimeout(timer);
    off();
    refresh();
  });
}

/** 终局：**先问我们自己的意图，再看结果** —— 顺序不能反（T137）。 */
async function concludeDone(s: LoginSession, done: AccountLoginDone, text: string | null): Promise<void> {
  if (s.timer) clearTimeout(s.timer);
  s.timer = null;
  s.unsubscribe?.();
  s.unsubscribe = null;
  s.ch = null;
  const { provider, accountId } = s.view;
  const code = done.exit?.code ?? null;
  const signal = done.exit?.signal ?? null;
  // gemini 的登录一开始就把旧令牌搁开、没成再放回去：没成的终局之后镜像里那一行的「登没登录」可能是中途那一眼，补刷一次
  if (provider === "gemini" && !done.ok) void refreshAccounts().catch(() => undefined);
  if (s.endedBy === "superseded") {
    log.info("CLI login superseded", { provider, accountId, pid: s.pid, sessionId: s.id, bySessionId: s.supersededBy, code, signal });
    return;
  }
  if (s.endedBy === "cancelled") {
    log.info("CLI login cancelled", { provider, accountId, pid: s.pid, sessionId: s.id, code, signal });
    return;
  }
  // timeout / error / shutdown 各自已记过一行；这里只负责不要再补一条假的 failed
  if (s.endedBy || s.view.status === "failed") return;
  if (done.ok) return onSuccess(s, done);
  // 管道模式的失败尾巴是多行原样（接入端只打过令牌码）：视图压成最后三行一行；日志那一份**先按行**抹链接 / 设备码（设备码按整行认）再压
  const flatten = (t: string): string => t.split("\n").slice(-3).join(" ").slice(-300);
  const raw = (text ?? "").trim();
  const message = (s.tokenMode ? raw : flatten(raw)) || `exited code=${code} signal=${signal}`;
  touch(s, { status: "failed", message });
  const reason = flatten(redactSecrets(raw)) || null;
  if (/^policy_blocked/.test(message)) log.warn("CLI setup-token refused by policy", { provider, accountId, sessionId: s.id });
  else if (s.tokenMode) log.warn("CLI setup-token failed", { provider, accountId, sessionId: s.id, code, signal, gotToken: done.gotToken, reason, screen: done.screen });
  else if (done.verified === "missing") log.warn("CLI login false success (no credential landed)", { provider, accountId, sessionId: s.id, credDir: s.dir });
  else log.warn("CLI login failed", { provider, accountId, sessionId: s.id, code, signal, reason });
}

/** 成功：先刷镜像（邮箱 / 令牌有无 / 接入端的凭据版本 —— 活跃账号换了令牌，版本变了镜像据此 bump）再翻 success，界面一翻就读得到新邮箱。 */
async function onSuccess(s: LoginSession, done: AccountLoginDone): Promise<void> {
  const { provider, accountId } = s.view;
  invalidateAccountsQuotaCache(); // 新登录的账号额度立刻可采，别等 5min TTL
  await refreshAccounts().catch((err: unknown) => log.warn("account list refresh after login failed", { provider, accountId, err: err instanceof Error ? err.message : String(err) }));
  if (s.endedBy || s.view.status === "failed") return;
  touch(s, { status: "success", message: null });
  const key = `${provider}:${s.dir}`;
  if (s.tokenMode) log.info("CLI setup-token succeeded", { provider, accountId, sessionId: s.id, configDir: s.dir, key, expiresAt: done.tokenExpiresAt, revision: done.revision });
  else log.info("CLI login succeeded", { provider, accountId, sessionId: s.id, configDir: s.dir, key, credentialVerified: done.verified === "landed" });
}

/**
 * claude 与 gemini：把用户从浏览器贴回来的授权码（gemini 也可以是落地页的整条 URL）交给接入端写进 CLI 的 stdin（只在这一跳的内存里经过）。
 * 超长的在这里就拒，登录留在 awaiting_code：claude 按 `ACCOUNT_LOGIN_INPUT_MAX` 个字符（接入端按同一个上限整帧丢、没有回执）；gemini 按
 * `ACCOUNT_AGY_LOGIN_INPUT_MAX_BYTES` 个 UTF-8 字节（终端一行送不到更长的，接入端同样不写）。落地页的 URL 在它之内（`https://antigravity.google/oauth-callback`
 * 加 state、73 个字符上下的 code、scope 等几个参数，约 670 个字符）。
 * 每一次提交带一个新的 `attempt`，接入端的回执原样带回（onInputAck 只用它结这一次）。
 * gemini 等这一次的回执：写进去了 ⇒ 视图已由回执推进到 awaiting_confirmation；没写 ⇒ 抛接入端给的原因，登录留在 awaiting_code，用户可以再贴；
 * 到点没有回执 ⇒ 送没送到不知道（帧可能丢在路上，也可能已经写进 CLI、只是回执还没到）：抛一句照实说的话，不说「没送到」。
 * claude 发出去就回，视图留在 awaiting_code：CLI 拒了码会再问，接入端发 prompt、用户接着贴；接入端没写进去的回执把原因放进视图。
 */
export async function submitCliLoginCode(provider: CliAccountProvider, accountId: string, code: string): Promise<CliLoginView> {
  const session = sessions.get(keyOf(provider, accountId));
  if (!session || !session.ch || !session.host) throw new Error("No login in progress for this account.");
  if (session.view.status !== "awaiting_code") throw new Error("This login is not waiting for a code.");
  const trimmed = code.trim();
  if (!trimmed) throw new Error("Code cannot be empty.");
  const [size, limit, unit] = provider === "gemini"
    ? [Buffer.byteLength(trimmed, "utf8"), ACCOUNT_AGY_LOGIN_INPUT_MAX_BYTES, "bytes"]
    : [trimmed.length, ACCOUNT_LOGIN_INPUT_MAX, "characters"];
  if (size > limit) {
    throw new Error(`That is too long to be a sign-in code or the address of the sign-in page (limit: ${limit} ${unit}). Paste the code shown on the page.`);
  }
  const undelivered = "The machine agent is not connected — the code could not be delivered.";
  const attempt = newId("lin");
  if (provider !== "gemini") {
    if (!session.host.notify("account.login-input", { ch: session.ch, text: trimmed, attempt })) throw new Error(undelivered);
    touch(session, { message: null });
    return session.view;
  }
  if (session.pendingInput) throw new Error("A code is already on its way for this login.");
  let timer: NodeJS.Timeout | undefined;
  const outcome = new Promise<InputOutcome>((resolve) => {
    session.pendingInput = { attempt, resolve };
    // 终局帧一到（`concluding`）这个时限就不再算数：提交等终局视图定下来（成功要等镜像刷新，可能比时限长），由 onDone 结
    timer = setTimeout(() => !session.concluding && resolve({ kind: "unknown" }), LOGIN_INPUT_ACK_TIMEOUT_MS);
    timer.unref();
  });
  let result: InputOutcome;
  try {
    if (!session.host.notify("account.login-input", { ch: session.ch, text: trimmed, attempt })) throw new Error(undelivered);
    result = await outcome;
  } finally {
    clearTimeout(timer);
    if ((session.pendingInput as PendingInput | null)?.attempt === attempt) session.pendingInput = null;
  }
  if (result.kind === "taken" || result.kind === "settled") return session.view;
  if (result.kind === "ended") throw new Error("This sign-in was ended before the machine agent answered.");
  if (result.kind === "unknown") {
    session.unknownOutcome = true;
    log.warn("CLI login input unconfirmed", { provider, accountId, sessionId: session.id, attempt, waitedMs: LOGIN_INPUT_ACK_TIMEOUT_MS });
    throw new Error("The machine agent did not confirm in time, so it is not known whether the sign-in process received that input. "
      + "If it did, the sign-in finishes on its own. If this dialog still asks for the code in a moment, paste it again.");
  }
  // 这一次没写进去，但更早的一次（到点没等到回执的那一次）接入端已经交给 CLI 了：接入端此后不再收输入，登录在等 CLI 对那一次的答复
  if ((session.view.status as CliLoginView["status"]) === "awaiting_confirmation") {
    throw new Error("The machine agent already passed an earlier submission to the sign-in process, so this one was not sent.");
  }
  throw new Error(result.reason ?? "The sign-in process did not take that input. Paste it again, or cancel and start the sign-in again.");
}

export function cancelCliLogin(provider: CliAccountProvider, accountId: string): void {
  const session = sessions.get(keyOf(provider, accountId));
  if (!session) return;
  endSession(session, "cancelled");
  sessions.delete(keyOf(provider, accountId));
}

/** meta 组装用：该账号当前的登录会话视图（终局超过 TTL 自动消失）。 */
export function cliLoginViewOf(provider: CliAccountProvider, accountId: string): CliLoginView | null {
  const key = keyOf(provider, accountId);
  const session = sessions.get(key);
  if (!session) return null;
  if (terminal(session) && Date.now() - session.view.updatedAt > TERMINAL_TTL_MS) {
    sessions.delete(key);
    return null;
  }
  const { provider: _p, accountId: _a, ...view } = session.view;
  return view;
}

/** shutdown 收尾：请接入端收掉全部在跑的登录会话（幂等；链路一断接入端自己也会收）。 */
export function stopAllCliLogins(): void {
  for (const session of sessions.values()) endSession(session, "shutdown");
}
