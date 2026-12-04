/**
 * 模型账号在 Studio 这一侧的**客户端**（工作包 2-8，E11 / C13）—— 注册表、令牌、`auth.json`、登录、额度取数全在工作机、归接入端（`account.*` 通道）。
 * Studio 这里只剩三件事：
 * 1. **镜像**：接入端 `account.list` 回来的视图（id / 标签 / 目录 / 邮箱 / 登没登录 / 令牌元数据 —— 没有令牌原文），同步读给 Status 面板、spawn 的
 *    `tag.account`、401 归属用；落 studio.db 的 kv（`cli-accounts:mirror`），接入端掉线时界面照样有名单。
 * 2. **凭据版本**：本进程的计数器。切号（先乐观改镜像、再发 `account.switch`）当场 +1；镜像刷新时接入端的版本变了（别处切号、活跃账号签入了
 *    新令牌、令牌吃了 401、接入端重启）也 +1 —— 活流把它当重建条件之一，下一轮自然换人；跑着的那一轮不打断。
 * 3. **活席位登记**：cli-session / codex-session 在 spawn / close 时登记自己与当时的版本，`staleSeats(provider)` 给 Status 面板算「还有 N 个席位在旧账号上」。
 *
 * Gemini 是第三家（`provider:"gemini"`，席位与登录跑在 Antigravity CLI `agy` 上）：镜像、版本、切号、活席位同一套。它在接入端那边要一个能力名
 *（`ACCOUNT_ANTIGRAVITY_CAPABILITY`）：上一版的接入端、席位以另一个固定 OS 用户跑的机器上的接入端都不声明，视图里也没有 `gemini` —— `providerUnavailable` 给出原因，
 * 带 `provider:"gemini"` 的帧只发给声明了的接入端（`requireProvider`）。
 *
 * 纪律：这个文件（以及整个 Studio）不读 `.credentials.json` / `auth.json` / Antigravity 的令牌文件 / setup-token（A7 守卫 smoke:account-channel 静态扫描钉着）；
 * 起席位时交给接入端的只有 `{provider, id}`，令牌在接入端起进程那一刻本地并入（client/agent/src/account.ts `seatCredentials`）。
 */
import {
  ACCOUNT_ANTIGRAVITY_CAPABILITY,
  ACCOUNT_PROVIDERS,
  accountsViewOf,
  accountTokenRejectedOf,
  type AccountProvider,
  type AccountProviderView,
  type AccountsView,
  type AccountView,
} from "@genkiai-studio/shared/agent-protocol";
import { LinkError } from "@genkiai-studio/shared/agent-link";
import type { CliAccountProvider } from "@genkiai-studio/shared/types";
import { agentLinkFor, onAgentUp, workMachineRemote } from "./agent-client/boot.js";
import type { AgentLinkHost, AgentLinkInfo } from "./agent-client/link-host.js";
import { instanceWorkloadCtx } from "./engine/tenant-env.js";
import { createLogger } from "./log.js";
import { seatUser } from "./units/identity.js";

const log = createLogger("cli-credentials");

/** 账号请求的时限：列表 / 切号 / 管理是本机文件操作，几秒足够；额度取数另给（codex app-server 一问一杀最长 25 s）。 */
export const ACCOUNT_REQUEST_TIMEOUT_MS = 15_000;
const MIRROR_KV_KEY = "cli-accounts:mirror";

// ─── 链路 ─────────────────────────────────────────────────────────────────

/** 此刻的接入端链路；没连着 ⇒ EUNREACHABLE。 */
export function accountAgent(): AgentLinkHost {
  return agentLinkFor(instanceWorkloadCtx("account-usage"));
}

/**
 * 这一家在这台机器上用不了的原因；可用 ⇒ null。只有 gemini 设闸（claude / codex 每个接入端都管）：
 * 接入端连着 ⇒ 看它声明没声明 `ACCOUNT_ANTIGRAVITY_CAPABILITY`。没声明的两种：席位以另一个固定 OS 用户跑的机器（隔离关着：接入端以 0700 建的
 * 账号家目录它进不去）、上一版的接入端（它不管 Gemini 账号，或者不给单元身份的席位发令牌副本，要更新）。UID 隔离的机器上只可能是后一种（隔离开关在
 * hello 里）。固定席位用户只有同机时读得到（`seatUser`，与接入端同一条读法），拆分形态下分不出这两种 ⇒ 先说更新，再补一句另一种。
 * 没连着 ⇒ 镜像里有 gemini 就照镜像给（与另外两家掉线时一样有名单），没有就说没连上。
 */
export function providerUnavailable(provider: CliAccountProvider): string | null {
  if (provider !== "gemini") return null;
  let info: AgentLinkInfo;
  try {
    info = accountAgent().info;
  } catch {
    return mirror?.gemini ? null : "The machine agent is not connected.";
  }
  if (info.capabilities.includes(ACCOUNT_ANTIGRAVITY_CAPABILITY)) return null;
  if (info.host.isolation) return AGENT_UPDATE_FOR_GEMINI;
  if (workMachineRemote()) return `${AGENT_UPDATE_FOR_GEMINI} An up-to-date agent that runs seats as another OS user does not manage Gemini accounts either.`;
  return localSeatUser() !== null ? "Gemini is not supported on hosts that run seats as another OS user yet." : AGENT_UPDATE_FOR_GEMINI;
}

/** 接入端管得了 Gemini（席位以它自己的用户跑，或者 UID 隔离开着）、却没声明 `ACCOUNT_ANTIGRAVITY_CAPABILITY`：它是上一版的。 */
const AGENT_UPDATE_FOR_GEMINI = "Update the agent on this host to use Gemini (Antigravity CLI).";

/** 同机时的固定席位用户（units/identity.ts `seatUser`）；名字不合规也算「另一个用户」（接入端同样不声明 Gemini）。 */
function localSeatUser(): string | null {
  try {
    return seatUser();
  } catch {
    return "invalid";
  }
}

/** 发带 `provider` 的帧之前过这一道：用不了 ⇒ 抛（带原因），帧不发 —— 不认识这一家的接入端过不了帧校验、整帧丢掉，请求只会等到超时。 */
export function requireProvider(provider: CliAccountProvider): void {
  const reason = providerUnavailable(provider);
  if (reason) throw new LinkError("ENOTSUP", reason);
}

/** 这一家的模型在这台机器上**确定**跑不了。只有 gemini 会是：接入端连着、却没声明 `ACCOUNT_ANTIGRAVITY_CAPABILITY`。
 *  接入端没连着 = 不知道 ⇒ false（掉线不收走 Gemini 模型）。studio.ts 把它接成活目录的 provider 闸（model-config.ts `selectableCatalog`）。 */
export function providerUnsupportedOnHost(provider: string): boolean {
  if (provider !== "gemini") return false;
  let info: AgentLinkInfo;
  try {
    info = accountAgent().info;
  } catch {
    return false;
  }
  return !info.capabilities.includes(ACCOUNT_ANTIGRAVITY_CAPABILITY);
}

/** 发一个账号请求；回执里带 `providers` 的顺手刷新镜像（接入端的回复当不可信输入：形状不对就不用）。 */
export async function accountRequest(t: string, payload: Record<string, unknown> = {}, timeoutMs = ACCOUNT_REQUEST_TIMEOUT_MS): Promise<Record<string, unknown>> {
  const reply = await accountAgent().request(t, payload, timeoutMs);
  const view = accountsViewOf(reply);
  if (view) applyAccountsView(view);
  return reply;
}

// ─── 镜像 ─────────────────────────────────────────────────────────────────

let mirror: AccountsView | null = null;
/** 上次看到的接入端版本：变了 ⇒ 本地版本 +1（凭据可能变了）。null = 还没看到过（首份视图不 bump）。 */
const agentRevisionSeen: Record<AccountProvider, number | null> = { claude: null, codex: null, gemini: null };
let store: { kvGet(key: string): string | null; kvSet(key: string, value: string): void } | null = null;

/** 一家的镜像；没有镜像 / 这一家此刻用不了（`providerUnavailable`：接入端不管它，落盘的旧镜像不算数）⇒ null。 */
export function providerMirror(provider: CliAccountProvider): AccountProviderView | null {
  const view = mirror?.[provider] ?? null;
  return view && providerUnavailable(provider) === null ? view : null;
}

/** 镜像里的活跃账号那一行；没有镜像 ⇒ null。 */
export function activeAccount(provider: CliAccountProvider): AccountView | null {
  const p = providerMirror(provider);
  return p?.accounts.find((a) => a.id === p.active) ?? null;
}

/** spawn 时交给接入端的 `tag.account`（只有 id，令牌由接入端本地查）；没有镜像 ⇒ null（接入端用它注册表的活跃账号）。 */
export function activeAccountRef<P extends CliAccountProvider>(provider: P): { provider: P; id: string } | null {
  const p = providerMirror(provider);
  return p?.active ? { provider, id: p.active } : null;
}

/**
 * 收一份视图进镜像：接入端版本变了 ⇒ 本地版本 +1（`silent` = 调用方已经为这次变化 bump 过，只记下版本）。落 kv（接入端掉线时界面照样有名单）。
 */
export function applyAccountsView(view: AccountsView, opts: { silent?: CliAccountProvider } = {}): void {
  noteRevisions(view, opts.silent);
  mirror = view;
  persistMirror();
}

/** 逐家比接入端的版本：变了 ⇒ 本地版本 +1（`silent` 那一家只记不加）。视图里没有的那一家（gemini：接入端不管它）清掉记下的版本，下次再出现算首份。 */
function noteRevisions(view: AccountsView, silent?: CliAccountProvider): void {
  for (const p of ACCOUNT_PROVIDERS) {
    const revision = view[p]?.revision ?? null;
    const seen = agentRevisionSeen[p];
    if (seen !== null && revision !== null && seen !== revision && silent !== p) bumpCredentialRevision(p);
    agentRevisionSeen[p] = revision;
  }
}

/**
 * 只收接入端的版本、不换镜像（`account.usage` 的回执用）：接入端发现 codex master 换了 access token 会把 codex 版本 +1，席位凭它在下一轮前重建。
 * 不整份进镜像：这份回执要等探针跑完才发，可能与一次乐观切号交错，整份套上去会把刚改的活跃账号盖回旧值。
 */
export function noteAgentRevisions(view: AccountsView): void {
  noteRevisions(view);
}

function persistMirror(): void {
  if (!store || !mirror) return;
  try {
    store.kvSet(MIRROR_KV_KEY, JSON.stringify(mirror));
  } catch (err) {
    log.warn("account mirror not persisted", { err: err instanceof Error ? err.message : String(err) });
  }
}

/** openDb 之后调一次：接上 kv 持久化；镜像还空着（接入端还没回过话）就先用上次落盘的那份。 */
export function attachAccountsStore(db: { kvGet(key: string): string | null; kvSet(key: string, value: string): void }): void {
  store = db;
  if (mirror) return persistMirror();
  try {
    const raw = db.kvGet(MIRROR_KV_KEY);
    const view = raw ? accountsViewOf({ providers: JSON.parse(raw) as unknown }) : null;
    if (view) mirror = view; // 不记接入端版本：落盘的那份可能很旧，下一份真视图来时不该据此 bump
  } catch {
    /* 落盘的那份坏了：等接入端的真视图 */
  }
}

/** 向接入端要一份最新视图（链路不通 / 老接入端 ⇒ 抛）。 */
export async function refreshAccounts(): Promise<AccountsView> {
  const reply = await accountRequest("account.list");
  const view = accountsViewOf(reply);
  if (!view) throw new LinkError("EBADFRAME", "account.list reply has an unexpected shape");
  return view;
}

/** 接入端每次连上来（含重连）都刷一次镜像；返回退订。 */
export function watchAgentAccounts(): () => void {
  return onAgentUp(() => {
    void refreshAccounts().catch((err: unknown) => log.warn("account list refresh failed", { err: err instanceof Error ? err.message : String(err) }));
  });
}

/**
 * 母舰 / 旧形态的一次性迁移（Studio 起本机接入端之前调）：把旧注册表所在的目录与账号一的缺省目录交进本机接入端的环境 ——
 * 接入端首次启动时从这里单向导入（client/agent/src/account-registry.ts `migrate`），Studio 从此不读它们。只写路径，不读文件。
 * `GENKIAI_AGENT_*` 是接入端私有变量：接入端不把它们带进任何子进程。
 */
export function exportAccountImportEnv(opts: { repoRoot: string; dataDir: string }, env: NodeJS.ProcessEnv = process.env): void {
  const dirs = [...new Set([opts.dataDir, `${opts.repoRoot}/data`])];
  env["GENKIAI_AGENT_ACCOUNTS_IMPORT"] = dirs.join(":");
  // 旧形态租户实例把账号一的目录铸进 studio.env（从前 claude-account.ts 的 BOOT_CLAUDE_CONFIG_DIR：闸在 STUDIO_TENANT_ID 上）。本机接入端的环境里
  // 这几个身份变量会被拿掉（boot.ts AGENT_BASE_ENV_OMIT），所以换个接入端私有的名字显式交过去 —— 只是路径，不是凭据
  const tenant = !!(env["STUDIO_TENANT_ID"] ?? "").trim();
  const claudeHome = tenant ? (env["CLAUDE_CONFIG_DIR"] ?? "").trim() : "";
  const codexHome = tenant ? (env["CODEX_HOME"] ?? "").trim() : "";
  if (claudeHome) env["GENKIAI_AGENT_CLAUDE_HOME_DEFAULT"] = claudeHome;
  if (codexHome) env["GENKIAI_AGENT_CODEX_HOME_DEFAULT"] = codexHome;
}

/** 冒烟：直接装一份镜像（不经接入端；null = 清空）。 */
export function setAccountsMirrorForTest(view: AccountsView | null): void {
  mirror = view;
  for (const p of ACCOUNT_PROVIDERS) agentRevisionSeen[p] = view?.[p]?.revision ?? null;
}

// ─── 凭据版本 ─────────────────────────────────────────────────────────────

const revisions: Record<CliAccountProvider, number> = { claude: 0, codex: 0, gemini: 0 };

export function credentialRevision(provider: CliAccountProvider): number {
  return revisions[provider];
}

/**
 * 席位复用与活席位登记用的凭据版本：这只席位的环境里会随切号 / 签入变的那几家合计。每个席位都同时带别家的凭据（接入端 `account.ts` `seatCredentials`：
 * claude 席位带活跃 codex 账号的 `CODEX_HOME`，codex 席位与 node 跑手带 claude 账号的目录 / 令牌 —— 席位里起的独立 review / bugfinder 跑手按项目
 * Review 行用另一家），切这几家任一家的号都要让活着的席位在下一轮前重建（audit @ a1cb56f7 #2）。三个计数只增 ⇒ 和单调。
 * - `gemini` 席位三家都算：它自己的 `HOME` 就是 Gemini 账号的家目录，切 gemini 的号它得重建；
 * - 其余（claude / codex / custom / mock，以及按账号家取的 `claude` / `codex` 钉）⇒ claude + codex。它们带的 Gemini 那一格（`AGY_HOME_ENV`）是一个固定的
 *   路径、指向在用账号的软链由接入端换，值不随切号 / 签入变 ⇒ 切 gemini 的号不让它们重建、丢续接 id。
 *   UID 隔离的机器上这一格是单元专用的 `agy` 家目录里的令牌副本，只在席位启动时重写：切 gemini 的号之后，单元里的 Gemini reviewer 用的还是旧账号的副本，
 *   到那个单元下一次起席位为止（已知限制，没有为它让 claude / codex 席位重建）。
 */
export function seatCredentialRevision(provider: string): number {
  const base = revisions.claude + revisions.codex;
  return provider === "gemini" ? base + revisions.gemini : base;
}

export function bumpCredentialRevision(provider: CliAccountProvider): number {
  revisions[provider] += 1;
  return revisions[provider];
}

// ─── 切号 / 管理 ───────────────────────────────────────────────────────────

export interface SwitchOutcome {
  provider: CliAccountProvider;
  from: string;
  active: string;
  revision: number;
}

function withActive(provider: CliAccountProvider, id: string): void {
  const view = mirror?.[provider];
  if (!mirror || !view) return;
  mirror = { ...mirror, [provider]: { ...view, active: id } };
}

/**
 * 切号 —— **不重启**。镜像里的活跃账号**当场**改（此后新起的席位 `tag.account` 就是新账号，令牌 / 目录由接入端按它本地并入）、版本 +1，
 * 然后发 `account.switch` 让接入端改注册表。接入端拒了（账号不在、或注册表写不进）⇒ 镜像拨回、版本再 +1、抛。
 * 已经是活跃账号 ⇒ 原样返回（不 bump）；镜像里没有这个账号 ⇒ 抛。
 * 返回 Promise：HTTP 等它（给界面真结果）；quota-heal 不等（换人不该卡住 Auto-Run 的收尾），失败只落日志。
 */
export function switchCliAccount(provider: CliAccountProvider, accountId: string): { outcome: SwitchOutcome; confirmed: Promise<SwitchOutcome> } {
  requireProvider(provider);
  const before = providerMirror(provider);
  if (!before?.accounts.some((a) => a.id === accountId)) throw new Error(`Unknown ${provider} account: ${accountId}`);
  if (before.active === accountId) {
    const same = { provider, from: accountId, active: accountId, revision: revisions[provider] };
    return { outcome: same, confirmed: Promise.resolve(same) };
  }
  withActive(provider, accountId);
  const revision = bumpCredentialRevision(provider);
  const outcome = { provider, from: before.active, active: accountId, revision };
  const confirmed = accountAgentSwitch(provider, accountId).then(
    (view) => {
      applyAccountsView(view, { silent: provider });
      log.info("CLI account switched", { provider, from: before.active, to: accountId, revision: revisions[provider], staleSeats: staleSeats(provider) });
      return { ...outcome, revision: revisions[provider] };
    },
    (err: unknown) => {
      // 拨回：只在镜像此刻仍是我们改的那个时（期间又切了一次就不动）
      if (providerMirror(provider)?.active === accountId) {
        withActive(provider, before.active);
        bumpCredentialRevision(provider);
      }
      log.warn("CLI account switch rejected by the machine agent — mirror rolled back", { provider, from: before.active, to: accountId, err: err instanceof Error ? err.message : String(err) });
      throw err;
    },
  );
  return { outcome, confirmed };
}

async function accountAgentSwitch(provider: CliAccountProvider, accountId: string): Promise<AccountsView> {
  const reply = await accountAgent().request("account.switch", { provider, accountId }, ACCOUNT_REQUEST_TIMEOUT_MS);
  const view = accountsViewOf(reply);
  if (!view) throw new LinkError("EBADFRAME", "account.switch reply has an unexpected shape");
  return view;
}

/** 增删改名：注册表在接入端，回执里的视图直接进镜像；返回新账号 id（add）。错误原样抛（HTTP 回 400 带原话）。 */
export async function manageCliAccount(provider: CliAccountProvider, op: "add" | "remove" | "rename", args: { accountId?: string; label?: string; dir?: string }): Promise<string | null> {
  requireProvider(provider);
  const reply = await accountRequest("account.manage", { provider, op, accountId: args.accountId ?? null, label: args.label ?? null, dir: args.dir ?? null });
  const added = reply["added"];
  return typeof added === "string" ? added : null;
}

// ─── 席位 spawn 时的账号戳（401 归属）──────────────────────────────────────

/** 活跃 Claude 账号 id（席位 spawn 时记下「我拿的是谁的凭据」，401 才记得到正确的账号）；没有镜像 ⇒ null。 */
export function activeClaudeAccountId(): string | null {
  return providerMirror("claude")?.active || null;
}

/** 活跃账号令牌的身份戳（无令牌 / 没有镜像 ⇒ null），和 `activeClaudeAccountId()` 一起交给 401 路径。 */
export function activeClaudeTokenIssuedAt(): number | null {
  return activeAccount("claude")?.tokenIssuedAt ?? null;
}

/** 指定账号令牌的身份戳（钉了账号的席位用：`SeatAccountPin`）；不在镜像里 / 无令牌 ⇒ null。 */
export function claudeTokenIssuedAtOf(accountId: string | null): number | null {
  if (!accountId) return null;
  return providerMirror("claude")?.accounts.find((a) => a.id === accountId)?.tokenIssuedAt ?? null;
}

/**
 * T295 review #1 · 一只流的账号选择：建流时取**一次**，之后续不续（engine/resume-origin.ts `accountSwitched`）、spawn 交给接入端的
 * `tag.account`、resume id 的来处、401 归属、活席位登记的凭据版本都用这一份。各处各读一次镜像的话，切号落在建流到 spawn 之间的
 * await 缝里时，续接按 A 判、进程按 B 起、新会话的 id 又按 A 记来处 ⇒ 下一次重建把 B 里活着的会话当成切号跳过。
 * `id` null = 取的那一刻没有镜像（spawn 照样显式交 null：接入端当没给、用它注册表的活跃账号；来处记 null ⇒ 不跳过）。
 */
export type SeatAccountPin = { provider: CliAccountProvider; id: string | null; revision: number };

export function pinSeatAccount(provider: CliAccountProvider): SeatAccountPin {
  return { provider, id: activeAccountRef(provider)?.id ?? null, revision: seatCredentialRevision(provider) };
}

/**
 * 席位拿着令牌吃到 401：请接入端给那个账号记号（额度行端「登录已过期」）。跑在 CLI stdout 的同步处理器里 ⇒ 发出去就走、永不抛；
 * 接入端记上了才会 bump（回执里的视图版本变了，镜像据此 bump 一次）。
 */
export function noteClaudeTokenRejected(accountId?: string, tokenIssuedAt?: number | null): void {
  void accountRequest("account.token-rejected", { accountId: accountId ?? null, tokenIssuedAt: tokenIssuedAt ?? null })
    .then((reply) => {
      if (accountTokenRejectedOf(reply)?.marked) log.warn("Claude setup-token rejected (401) — account needs a fresh sign-in", { accountId: accountId ?? null });
    })
    .catch((err: unknown) => log.warn("Claude token rejection could not be recorded", { accountId: accountId ?? null, err: err instanceof Error ? err.message : String(err) }));
}

// ─── 活席位登记 ───────────────────────────────────────────────────────────

const liveSeats = new Map<object, { provider: CliAccountProvider; revision: number }>();

/** 席位 spawn 成功后登记（键是会话对象本身，close 时按同一对象注销）。`revision`：钉了账号的席位交它取账号那一刻的版本（`SeatAccountPin`），
 *  缺省 = 这一家席位现在的版本（`seatCredentialRevision(provider)`）。 */
export function registerLiveSeat(seat: object, provider: CliAccountProvider, revision: number = seatCredentialRevision(provider)): void {
  liveSeats.set(seat, { provider, revision });
}

export function unregisterLiveSeat(seat: object): void {
  liveSeats.delete(seat);
}

/** 还在旧凭据版本上跑的席位数（切号后它们下一轮才换人）。版本按席位带的几家算（`seatCredentialRevision`）：切 claude 的号，codex 席位同样算 stale
 *  （它带着旧的 claude 目录 / 令牌）；切 gemini 的号只有 gemini 席位算。 */
export function staleSeats(provider: CliAccountProvider): number {
  let n = 0;
  for (const s of liveSeats.values()) if (s.provider === provider && s.revision !== seatCredentialRevision(s.provider)) n += 1;
  return n;
}

/** 冒烟用：清空登记表（实例内多段共用模块态）。 */
export function resetLiveSeatsForTest(): void {
  liveSeats.clear();
}
