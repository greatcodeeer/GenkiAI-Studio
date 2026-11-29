/**
 * 模型账号在 Studio 这一侧的**客户端**（工作包 2-8，E11 / C13）—— 注册表、令牌、`auth.json`、登录、额度取数全在工作机、归接入端（`account.*` 通道）。
 * Studio 这里只剩三件事：
 * 1. **镜像**：接入端 `account.list` 回来的视图（id / 标签 / 目录 / 邮箱 / 登没登录 / 令牌元数据 —— 没有令牌原文），同步读给 Status 面板、spawn 的
 *    `tag.account`、401 归属用；落 studio.db 的 kv（`cli-accounts:mirror`），接入端掉线时界面照样有名单。
 * 2. **凭据版本**：本进程的计数器。切号（先乐观改镜像、再发 `account.switch`）当场 +1；镜像刷新时接入端的版本变了（别处切号、活跃账号签入了
 *    新令牌、令牌吃了 401、接入端重启）也 +1 —— 活流把它当重建条件之一，下一轮自然换人；跑着的那一轮不打断。
 * 3. **活席位登记**：cli-session / codex-session 在 spawn / close 时登记自己与当时的版本，`staleSeats(provider)` 给 Status 面板算「还有 N 个席位在旧账号上」。
 *
 * 纪律：这个文件（以及整个 Studio）不读 `.credentials.json` / `auth.json` / setup-token（A7 守卫 smoke:account-channel 静态扫描钉着）；
 * 起席位时交给接入端的只有 `{provider, id}`，令牌在接入端起进程那一刻本地并入（client/agent/src/account.ts `seatCredentials`）。
 */
import {
  accountsViewOf,
  accountTokenRejectedOf,
  type AccountProvider,
  type AccountProviderView,
  type AccountsView,
  type AccountView,
} from "@genkiai-studio/shared/agent-protocol";
import { LinkError } from "@genkiai-studio/shared/agent-link";
import type { CliAccountProvider } from "@genkiai-studio/shared/types";
import { agentLinkFor, onAgentUp } from "./agent-client/boot.js";
import type { AgentLinkHost } from "./agent-client/link-host.js";
import { instanceWorkloadCtx } from "./engine/tenant-env.js";
import { createLogger } from "./log.js";

const log = createLogger("cli-credentials");

/** 账号请求的时限：列表 / 切号 / 管理是本机文件操作，几秒足够；额度取数另给（codex app-server 一问一杀最长 25 s）。 */
export const ACCOUNT_REQUEST_TIMEOUT_MS = 15_000;
const MIRROR_KV_KEY = "cli-accounts:mirror";

// ─── 链路 ─────────────────────────────────────────────────────────────────

/** 此刻的接入端链路；没连着 ⇒ EUNREACHABLE。 */
export function accountAgent(): AgentLinkHost {
  return agentLinkFor(instanceWorkloadCtx("account-usage"));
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
const agentRevisionSeen: Record<AccountProvider, number | null> = { claude: null, codex: null };
let store: { kvGet(key: string): string | null; kvSet(key: string, value: string): void } | null = null;

export function providerMirror(provider: CliAccountProvider): AccountProviderView | null {
  return mirror?.[provider] ?? null;
}

/** 镜像里的活跃账号那一行；没有镜像 ⇒ null。 */
export function activeAccount(provider: CliAccountProvider): AccountView | null {
  const p = providerMirror(provider);
  return p?.accounts.find((a) => a.id === p.active) ?? null;
}

/** spawn 时交给接入端的 `tag.account`（只有 id，令牌由接入端本地查）；没有镜像 ⇒ null（接入端用它注册表的活跃账号）。 */
export function activeAccountRef(provider: CliAccountProvider): { provider: CliAccountProvider; id: string } | null {
  const p = providerMirror(provider);
  return p?.active ? { provider, id: p.active } : null;
}

/**
 * 收一份视图进镜像：接入端版本变了 ⇒ 本地版本 +1（`silent` = 调用方已经为这次变化 bump 过，只记下版本）。落 kv（接入端掉线时界面照样有名单）。
 */
export function applyAccountsView(view: AccountsView, opts: { silent?: CliAccountProvider } = {}): void {
  for (const p of ["claude", "codex"] as const) {
    const seen = agentRevisionSeen[p];
    if (seen !== null && seen !== view[p].revision && opts.silent !== p) bumpCredentialRevision(p);
    agentRevisionSeen[p] = view[p].revision;
  }
  mirror = view;
  persistMirror();
}

/**
 * 只收接入端的版本、不换镜像（`account.usage` 的回执用）：接入端发现 codex master 换了 access token 会把 codex 版本 +1，席位凭它在下一轮前重建。
 * 不整份进镜像：这份回执要等探针跑完才发，可能与一次乐观切号交错，整份套上去会把刚改的活跃账号盖回旧值。
 */
export function noteAgentRevisions(view: AccountsView): void {
  for (const p of ["claude", "codex"] as const) {
    const seen = agentRevisionSeen[p];
    if (seen !== null && seen !== view[p].revision) bumpCredentialRevision(p);
    agentRevisionSeen[p] = view[p].revision;
  }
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
  // 这两个身份变量会被拿掉（boot.ts AGENT_BASE_ENV_OMIT），所以换个接入端私有的名字显式交过去 —— 只是路径，不是凭据
  const tenant = !!(env["STUDIO_TENANT_ID"] ?? "").trim();
  const claudeHome = tenant ? (env["CLAUDE_CONFIG_DIR"] ?? "").trim() : "";
  const codexHome = tenant ? (env["CODEX_HOME"] ?? "").trim() : "";
  if (claudeHome) env["GENKIAI_AGENT_CLAUDE_HOME_DEFAULT"] = claudeHome;
  if (codexHome) env["GENKIAI_AGENT_CODEX_HOME_DEFAULT"] = codexHome;
}

/** 冒烟：直接装一份镜像（不经接入端；null = 清空）。 */
export function setAccountsMirrorForTest(view: AccountsView | null): void {
  mirror = view;
  agentRevisionSeen.claude = view?.claude.revision ?? null;
  agentRevisionSeen.codex = view?.codex.revision ?? null;
}

// ─── 凭据版本 ─────────────────────────────────────────────────────────────

const revisions: Record<CliAccountProvider, number> = { claude: 0, codex: 0 };

export function credentialRevision(provider: CliAccountProvider): number {
  return revisions[provider];
}

/**
 * 席位复用与活席位登记用的凭据版本：两家合计。每个席位都同时带两家的凭据（接入端 `account.ts` `seatCredentials`：claude 席位带活跃 codex 账号的
 * `CODEX_HOME`，codex 席位与 node 跑手带 claude 账号的目录 / 令牌 —— 席位里起的独立 review / bugfinder 跑手按项目 Review 行用另一家），
 * 切任一家的号都要让活着的席位在下一轮前重建（audit @ a1cb56f7 #2：此前只盯本 provider 的计数，Codex 席位带着旧 Claude 凭据活过切号）。两个计数只增 ⇒ 和单调。
 */
export function seatCredentialRevision(): number {
  return revisions.claude + revisions.codex;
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
  if (!mirror) return;
  mirror = { ...mirror, [provider]: { ...mirror[provider], active: id } };
}

/**
 * 切号 —— **不重启**。镜像里的活跃账号**当场**改（此后新起的席位 `tag.account` 就是新账号，令牌 / 目录由接入端按它本地并入）、版本 +1，
 * 然后发 `account.switch` 让接入端改注册表。接入端拒了（账号不在、或注册表写不进）⇒ 镜像拨回、版本再 +1、抛。
 * 已经是活跃账号 ⇒ 原样返回（不 bump）；镜像里没有这个账号 ⇒ 抛。
 * 返回 Promise：HTTP 等它（给界面真结果）；quota-heal 不等（换人不该卡住 Auto-Run 的收尾），失败只落日志。
 */
export function switchCliAccount(provider: CliAccountProvider, accountId: string): { outcome: SwitchOutcome; confirmed: Promise<SwitchOutcome> } {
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
  return { provider, id: activeAccountRef(provider)?.id ?? null, revision: seatCredentialRevision() };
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

/** 席位 spawn 成功后登记（键是会话对象本身，close 时按同一对象注销）。`revision`：钉了账号的席位交它取账号那一刻的版本（`SeatAccountPin`），缺省 = 现在的。 */
export function registerLiveSeat(seat: object, provider: CliAccountProvider, revision: number = seatCredentialRevision()): void {
  liveSeats.set(seat, { provider, revision });
}

export function unregisterLiveSeat(seat: object): void {
  liveSeats.delete(seat);
}

/** 还在旧凭据版本上跑的席位数（切号后它们下一轮才换人）。版本是两家合计的：切 claude 的号，codex 席位同样算 stale（它带着旧的 claude 目录 / 令牌）。 */
export function staleSeats(provider: CliAccountProvider): number {
  let n = 0;
  for (const s of liveSeats.values()) if (s.provider === provider && s.revision !== seatCredentialRevision()) n += 1;
  return n;
}

/** 冒烟用：清空登记表（实例内多段共用模块态）。 */
export function resetLiveSeatsForTest(): void {
  liveSeats.clear();
}
