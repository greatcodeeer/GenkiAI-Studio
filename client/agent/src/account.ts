/**
 * `account.*` 通道（PROTOCOL §4.6，工作包 2-8，E11 / C13）：模型账号凭据只在工作机上、归接入端管。
 *
 *   studio → account.list { id }                                        → { providers }
 *   studio → account.switch { id, provider, accountId }                 → { from, active, revision, changed, providers }
 *   studio → account.manage { id, provider, op, accountId, label, dir } → { added, providers }
 *   studio → account.login { id, ch, provider, accountId }              → { pid, mode, dir, bin, pty }
 *   agent  → account.login-event { ch, kind, text, … }                   （链接 / 设备码 / 提示 / 错误 / 终局）
 *   studio → account.login-input { ch, text, attempt? } · account.login-cancel { ch }   （通知）
 *   studio → account.usage { id, provider|null }                        → { fetchedAt, claude:{id:额度}, codex:{id:额度}, gemini:{id:额度}, providers }
 *   studio → account.probe { id, accountId, tokenIssuedAt, model, effort|null } → { status, headers }   （setup-token 账号的 1 token 探测，Assistant 席那一对模型 / effort）
 *   studio → account.token-rejected { id, accountId, tokenIssuedAt }     → { marked, providers } （席位吃到 401）
 *   studio → account.locate-session { id, provider, sessionId }          → { found: {accountId, savedAt} | null } （没有来处的 resume id 落在哪个账号）
 *
 * 另外三件不经连接的：
 * - **席位凭据钩子**（`seatCredentials`，main.ts 装进 ProcChannel）：Studio 起席位时只在 `tag.account` 里说账号 id，令牌 / 目录在这里本地查、
 *   在起进程那一刻并进 env —— `proc.spawn.secrets` 从此只装本 Space 自己绑的凭据。
 * - 启动时的一次性迁移（`AccountRegistry.migrate`）与决议 48 之前 codex 共享残留的收回（`reclaimLegacyCodexShares`）。
 * - **codex master 的照看**（`tendCodexMasters`，只在隔离开着的机器上）：单元里的 codex 凭据是 refresh_token 换成占位的副本，自己刷不动、
 *   只在席位启动时重写。所以 master 的 access token 由这里在到期前刷新；它变了之后（提前刷新、探针里 codex 到期自刷、第一次登录、重新登录）codex 凭据版本 +1，
 *   Studio 从下一份视图看到（`account.usage` 的回执也带），活着的席位在下一轮前重建、副本跟着重写。
 *
 * Gemini 账号（`provider:"gemini"`，跑在 Antigravity CLI `agy` 上，account-agy.ts）：注册表、登录、切号、会话定位、额度读数都在这里
 *（额度：`agy usage --json`，每个账号最多 15 分钟起一次，account-usage-agy.ts）。账号的家目录由接入端以 0700 建，只有接入端自己的用户进得去。两种机器管 Gemini（seat.ts `geminiSeatsSupported`）：
 * - 席位以接入端自己的身份跑（隔离关着、没有另设的固定席位用户）：`agy` 席位的 `HOME` 就是账号的家目录。`AGY_HOME_ENV` 的值是一个固定的路径
 *   （注册表 `loc.geminiActiveHomeLink`）：那里的软链指向在用且登录着的账号的家目录，由 `syncGeminiActiveHome` 照看。切号 / 签入只换链接的指向，
 *   席位环境里的值不变，所以 Gemini 账号的变动不用重建 claude / codex 席位。
 * - UID 隔离的机器：登录与注册表照旧在接入端自己的用户下。项目单元身份的席位拿一份令牌文件的副本（`AGY_TOKEN_ENV`，经 fd-3 私有通道），由 root 侧助手的
 *   阶段二 / node 跑手的预载以单元身份落进单元专用的 `agy` 家目录（`AGY_HOME_ENV` = `<租户根>/units/<单元>/gemini`，seat.ts `unitEnvFor`）：
 *   `<专用家目录>/.gemini/antigravity-cli/antigravity-oauth-token` 0600。落了令牌 `AGY_HOME_ENV` 才留在席位环境里；`agy` 席位的 `HOME` 由阶段二定成它。
 *   专用家目录不是单元的通用家目录：`agy` 不问就执行家目录里的全局定制（`.gemini/config/`），通用家目录是单元里任何代码都往里写的地方。
 *   副本带真的 refresh token（原因与代价见 account-agy.ts `agyTokenBlob`）。副本只在席位启动时重写：切号、重新签入之后，活着的席位用的还是旧的那一份。
 *   拿副本的只有两种负载：`agy` 席位自己，与 Review 行是 Gemini 的项目里的 claude / codex 席位和 node 跑手（它们里面起 Gemini reviewer）。
 *   Assistant 的单元（`staff:*` 归属）不拿副本、不起 `agy` 席位：Assistant 不跑 Gemini 也不跑 review。
 *   机器上装着的 genkiai-seat-run 不是 `AGY_UNIT_CONTRACT` 那一版时（接入端包先到、root 助手后刷）不发副本，`agy` 席位拒起（`GEMINI_HELPER_OUTDATED`）。
 * 固定席位用户（隔离关着、席位以另一个 OS 用户跑）的机器不管 Gemini：不声明 `ACCOUNT_ANTIGRAVITY_CAPABILITY`、视图里没有 `gemini`、点名 gemini 的请求
 * 一律 ENOTSUP、`agy` 席位拒起（`GEMINI_SEAT_USER_UNSUPPORTED`）、席位环境里没有 `AGY_HOME_ENV`。
 *
 * 登录会话绑在起它的那条链路上：链路一断就收掉（Studio 的会话视图在它自己的内存里，换了 Studio 进程没人接得回 —— 与从前 Studio 关停时
 * `stopAllCliLogins` 同一个结局，不留等 stdin 的 CLI）。
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { FrameLink } from "@genkiai-studio/shared/agent-link";
import { ACCOUNT_CAPABILITIES, ACCOUNT_ANTIGRAVITY_CAPABILITY, AGY_HOME_ENV, isSeatBinary, type AccountLoginEventFrame, type AccountProvider, type AccountQuota, type AccountSessionLocation, type AccountTokenRejectedResult, type AccountUsage } from "@genkiai-studio/shared/agent-protocol";
import type { Channel } from "./agent.js";
import { AGY_STATE_DIR, agyConversationMtime, agyEmailOf, agyEnvDelta, agyTokenBlob, agyTokenFile, agyTokenLanded, agyUnitEnvDelta, pointAgyHomeLink, prepareAgyHome, readAgyHomeLink, removeAgyHomeLink } from "./account-agy.js";
import { LoginSession } from "./account-login.js";
import { AccountRegistry, codexMasterFacts, registryLocationFromEnv, type CodexEntry, type CodexMasterFacts, type GeminiEntry } from "./account-registry.js";
import { AGY_USAGE_MIN_INTERVAL_MS, fetchAgyAccountQuota } from "./account-usage-agy.js";
import { ClaudeUsage, codexRefreshDue, fetchCodexAccountQuota, refreshCodexLogin, type CodexChildWatch, type UsageDeps } from "./account-usage.js";
import type { InternalChild, InternalSpawnSpec } from "./internal-spawn.js";
import type { Logger } from "./log.js";
import { AGY_TOKEN_ENV, AGY_UNIT_CONTRACT, SEAT_RUNNER_CLAUDE_TOKEN_ENV, SEAT_RUN_HELPER, geminiSeatsSupported, type SeatCredentialOpts, type SeatCtx } from "./seat.js";

/** 链路断着时替登录事件攒的上限（S5）：只有链路眨眼的那一下用得上，攒满丢最老的。 */
const PENDING_EVENTS_MAX = 256;
/** codex master 的照看节拍：接入端起来 30 s 后看第一次，之后每 10 分钟一次（读文件 + 解一段 JWT；到了刷新线才起 codex）。 */
const CODEX_TEND_FIRST_MS = 30_000;
const CODEX_TEND_INTERVAL_MS = 10 * 60_000;
/** 提前刷新没成之后，同一个账号隔多久再试（refresh token 作废时不每个节拍都去打上游）。 */
const CODEX_REFRESH_RETRY_MS = 60 * 60_000;
/**
 * 一问收了之后，这个 home 最多再替它起的 codex 进程占多久（进程收到 TERM，5 s 后补 KILL，正常几秒内就退）。到点还没退 ⇒ 记一行 WARN、放行：
 * 不让一只收不掉的进程把这个账号的额度与刷新永远堵住。
 */
const CODEX_EXIT_HOLD_MS = 30_000;
/**
 * 一行 codex 额度从排队到出结果的总预算。Studio 给整份 `account.usage` 回执 45 s（`USAGE_REQUEST_TIMEOUT_MS`）：一个 home 在等上一只进程退、
 * 或排在一次刷新后面时，不能把别的账号已经取到的行一起拖过期 —— 到点这一行回 `timeout`，排着的那一问轮到时不再起。
 */
const CODEX_QUOTA_BUDGET_MS = 40_000;
/** 换本体之前等各 home 排空的上限：盖得住一次卡到超时的刷新（25 s）加它的进程收尾。到点还没空 ⇒ 记一行 WARN、照常交接（链路已经断着，会话不能久等）。 */
const CODEX_DRAIN_MS = 45_000;

/**
 * 同一个进程里换本体时账号通道交出去的东西（main.ts `Handover.account`）：codex 凭据版本与各 home 上次看到的 master 状态。
 * 都不是凭据（状态是指纹或空串）。老本体不给这一格；新本体把它当不可信输入验形状，形状不对的整格不用。
 */
export interface AccountHandover {
  codexRevision: number;
  codexSeen: Array<[home: string, state: string]>;
}

export interface AccountChannelOptions {
  /** GENKIAI_AGENT_DIR：注册表缺省落在 `<它>/accounts/`。 */
  agentDir: string;
  env: NodeJS.ProcessEnv;
  isolation: boolean;
  spawn: (spec: InternalSpawnSpec) => InternalChild;
  log: Logger;
  /** 冒烟：换假上游 / 关 Keychain。 */
  usage?: UsageDeps;
  /** 上一个本体交来的（同进程换本体）；不给 / 形状不对 ⇒ 从零起。 */
  handover?: unknown;
  /** 冒烟的测试缝：把三个上限压到毫秒级（生产不设）。 */
  codexTiming?: { exitHoldMs?: number; drainMs?: number; quotaBudgetMs?: number };
  /** 冒烟的测试缝：这台机器上装着的 genkiai-seat-run 的路径（生产不设 = `SEAT_RUN_HELPER`）。 */
  seatRunHelper?: string;
}

/** claude 登录走 setup-token 吗：显式 `GENKIAI_AGENT_CLI_LOGIN_MODE`（旧名 `STUDIO_CLI_LOGIN_MODE`，母舰由 Studio 的环境继承）> 隔离开关（单元只认令牌）。 */
export function loginUsesToken(env: NodeJS.ProcessEnv, isolation: boolean): boolean {
  const mode = (env["GENKIAI_AGENT_CLI_LOGIN_MODE"] ?? env["STUDIO_CLI_LOGIN_MODE"] ?? "").trim().toLowerCase();
  if (mode === "token") return true;
  if (mode === "file") return false;
  return isolation;
}

const errWith = (code: string, message: string): Error => Object.assign(new Error(message), { code });

/** Gemini 在这台机器上用不了的那一句（账号请求与 gemini 席位 spawn 同一句）：席位以另一个 OS 用户跑（固定席位用户）。 */
const GEMINI_SEAT_USER_UNSUPPORTED = "Gemini seats are not supported on hosts that run seats as another OS user yet";
/** UID 隔离的机器上，装着的 genkiai-seat-run 不是做单元 Gemini 这几件的那一版（`seatRunTakesAgyToken`）：`agy` 席位这一次不起。 */
const GEMINI_HELPER_OUTDATED = "Gemini seats need the updated seat helper on this host. The agent installs it after an agent package update.";
/** UID 隔离的机器上 Assistant 的单元（`staff:*` 归属）不起 `agy` 席位、不拿 Gemini 的令牌副本。 */
const GEMINI_ASSISTANT_UNSUPPORTED = "Gemini seats are not supported for Assistants on UID-isolated hosts";
/** 归属是不是 Assistant 的（它的单元是 `gk-s-<n>`，agent-protocol.ts `unitRefOf`）。 */
const isStaffCtx = (ctx: SeatCtx): boolean => ctx.projectId?.startsWith("staff:") === true;

/**
 * 席位用哪一行账号：`tag.account` 指名了本提供方 ⇒ 就是它；注册表里已经没有（Studio 钉住之后被删）⇒ 抛 ESTALE、这一次不起 ——
 * 换成活跃账号起，会话落进别的账号目录，Studio 却按钉的账号记 resume 来处（T295 Grade A1）。没指名 ⇒ 活跃账号。
 */
/** 普通文件的 mtime；不在 / 不是文件 ⇒ null。 */
async function fileMtime(path: string): Promise<number | null> {
  const st = await stat(path).catch(() => null);
  return st?.isFile() ? st.mtimeMs : null;
}

/** codex 的会话文件按日期分三层目录（`sessions/<年>/<月>/<日>/rollout-<时刻>-<id>.jsonl`）：逐层列目录找这个 id。 */
async function codexRolloutMtime(root: string, sessionId: string): Promise<number | null> {
  const list = (dir: string): Promise<string[]> => readdir(dir).catch(() => [] as string[]);
  const tail = `-${sessionId}.jsonl`;
  for (const y of await list(root)) {
    for (const m of await list(join(root, y))) {
      for (const d of await list(join(root, y, m))) {
        const hit = (await list(join(root, y, m, d))).find((f) => f.startsWith("rollout-") && f.endsWith(tail));
        if (hit) return fileMtime(join(root, y, m, d, hit));
      }
    }
  }
  return null;
}

function seatAccountRow<T extends { id: string }>(provider: AccountProvider, s: { accounts: T[]; active: string }, opts: SeatCredentialOpts): T {
  const want = opts.account?.provider === provider ? opts.account.id : null;
  if (want === null) return s.accounts.find((a) => a.id === s.active)!;
  const row = s.accounts.find((a) => a.id === want);
  if (!row) throw errWith("ESTALE", `${provider} account ${want} is no longer registered`);
  return row;
}

export class AccountChannel implements Channel {
  readonly prefix = "account";
  readonly capabilities: readonly string[];
  /** 接入端用户自己的家目录（接入端进程环境里的 `HOME`，没有就问系统）：Gemini 账号家目录里的两份 shell 文件把席位命令的 `HOME` 设回它。 */
  private readonly realHome: string;
  /** 指针上一次没对上的原因（同一个原因只记一行 WARN：对指针在每次起席位时都做）。 */
  private pointerError: string | null = null;
  /** 上一次看装着的 genkiai-seat-run 的结果（`seatRunTakesAgyToken`）：文件的 mtime 与大小没变就不重读。 */
  private seatRunProbe: { key: string; ok: boolean } | null = null;
  readonly registry: AccountRegistry;
  private readonly usage: ClaudeUsage;
  private readonly logins = new Map<string, { session: LoginSession; link: FrameLink }>();
  private link: FrameLink | null = null;
  private pending: Array<Omit<AccountLoginEventFrame, "t">> = [];
  private usageInflight: Promise<AccountUsage> | null = null;
  /** codex 账号 home → 上次看到的 master 状态：access token 的指纹，没有 `auth.json` 记成空串（第一次登录也是一次变化）。第一次见到只记。 */
  private readonly codexSeen = new Map<string, string>();
  /** 照看节拍的两只计时器；`stopCodexTend` 之后 `codexTendStopped` 为真：这只通道不再起任何 codex（刷新与额度探针都算，排着的轮到时也不起）。 */
  private codexTendTimers: NodeJS.Timeout[] = [];
  private codexTendStopped = false;
  /** codex 账号 home → 提前刷新最早什么时候再试。 */
  private readonly codexRetryAt = new Map<string, number>();
  /** codex 账号 home → 排在最后的那一件事：额度探针与提前刷新都会让 codex 动用 refresh token，同一个 home 上一次只许跑一个。 */
  private readonly codexHomeTail = new Map<string, Promise<void>>();
  /**
   * Gemini 账号 home → 上一次 `agy usage` 的结果（在跑的也算）。同一个账号 `AGY_USAGE_MIN_INTERVAL_MS`（15 min）内不再起，回这一份。
   * 例外 ⇒ 立刻再起：① 令牌文件里的 Google 账号邮箱变了（终端里换了一个号签入）：上一个号的读数不算这个号的；
   * ② 上一次失败了、而令牌文件之后变过（重新签入）。`stamp` = 起那一次时令牌文件的 mtime（CLI 刷 access token 也改它，所以成功的那一份不看它）。
   * 经接入端的 Gemini 登录收尾时（`emit`）整条删掉。
   */
  private readonly geminiUsage = new Map<string, { at: number; stamp: number | null; email: string | null; row: Promise<AccountQuota> }>();

  constructor(private readonly opts: AccountChannelOptions) {
    // 这台机器管不管 Gemini（见文件头）：能力名、视图里的 gemini 段、请求的闸、`agy` 席位的凭据四处同一个开关
    this.registry = new AccountRegistry(registryLocationFromEnv(opts.env, opts.agentDir), opts.log, { gemini: geminiSeatsSupported(opts.env, opts.isolation) });
    this.realHome = resolve((opts.env["HOME"] ?? "").trim() || homedir());
    this.capabilities = this.registry.geminiEnabled ? [...ACCOUNT_CAPABILITIES, ACCOUNT_ANTIGRAVITY_CAPABILITY] : ACCOUNT_CAPABILITIES;
    this.usage = new ClaudeUsage(this.registry.claudeDefaultDir, opts.usage);
    this.adoptHandover(opts.handover);
  }

  /** 交给下一个本体的账号状态（`stopCodexTend` 等完在跑的那一件之后取：那一件刚换的 master 已经记进来了）。 */
  handOver(): AccountHandover {
    return { codexRevision: this.registry.revision("codex"), codexSeen: [...this.codexSeen] };
  }

  /** 收下上一个本体交来的：版本接着数，基线接着用（交接空当里 master 变了，起节拍时那一眼就认得出）。形状不对 ⇒ 整格不用，绝不抛。 */
  private adoptHandover(h: unknown): void {
    if (!h || typeof h !== "object") return;
    const { codexRevision, codexSeen } = h as Partial<AccountHandover>;
    const pairs = Array.isArray(codexSeen) ? codexSeen : null;
    if (typeof codexRevision !== "number" || !Number.isSafeInteger(codexRevision) || codexRevision < 0 || !pairs) return;
    if (!pairs.every((e) => Array.isArray(e) && e.length === 2 && typeof e[0] === "string" && typeof e[1] === "string")) return;
    this.registry.adoptCodexRevision(codexRevision);
    for (const [home, state] of pairs) this.codexSeen.set(home, state);
  }

  /** 启动一次：迁移旧注册表、收回决议 48 之前的 codex 共享残留（home 0710 / auth.json 0660 交给 gk-cred + 活跃链接；审 6f5a25ba #1）、
   *  放回上一个接入端在 gemini 登录中途搁开的令牌，再把在用 Gemini 账号的指针对到此刻的事实。失败只记日志 —— 账号面坏了不该拦接入端起来。 */
  start(): void {
    try {
      this.registry.migrate();
      this.registry.reclaimLegacyCodexShares();
      this.registry.restoreGeminiSetAsides();
    } catch (err) {
      this.opts.log.warn("account registry start-up step failed", { err: err instanceof Error ? err.message : String(err) });
    }
    this.syncGeminiActiveHome();
  }

  // ─── 在用 Gemini 账号的指针 ──────────────────────────────────────────────────

  /**
   * 把 `loc.geminiActiveHomeLink` 这条软链对到此刻的事实：这台机器管 Gemini、活跃账号登录着（令牌文件解析得出）⇒ 指向它的家目录；否则不在。
   * 指过去之前先把那个家目录备好（`prepareAgyHome`：经指针起的 `agy` 也要那两份 shell 文件）；备不了（账号就在接入端用户自己的家目录）⇒ 不指。
   * 幂等，已经对着就什么都不写。调用点：接入端启动、`account.list` / `account.usage`、切号、增删改、登录起止、每次起席位（令牌被别处删掉 / 在终端里手工签入，
   * 下一次起席位或下一份视图就跟上）。永不抛：指针坏了不该拦席位与账号请求。
   */
  private syncGeminiActiveHome(): void {
    const link = this.registry.loc.geminiActiveHomeLink;
    try {
      let target: { id: string; home: string } | null = null;
      if (this.registry.geminiEnabled) {
        const s = this.registry.gemini();
        const acc = s.accounts.find((a) => a.id === s.active);
        if (acc && agyTokenLanded(acc.home)) {
          prepareAgyHome(acc.home, this.realHome);
          target = acc;
        }
      }
      const current = readAgyHomeLink(link);
      if (target === null) {
        if (removeAgyHomeLink(link)) this.opts.log.info("gemini active home pointer removed (no signed-in account in use)", { link, was: current });
      } else if (current !== target.home) {
        pointAgyHomeLink(link, target.home);
        this.opts.log.info("gemini active home pointer updated", { link, accountId: target.id, home: target.home, was: current });
      }
      this.pointerError = null;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      try {
        removeAgyHomeLink(link);
      } catch {
        /* 删不掉：下面那一行已经说了指针不可信 */
      }
      if (message !== this.pointerError) this.opts.log.warn("gemini active home pointer could not be set — Gemini reviewers on this host see no signed-in account", { link, err: message });
      this.pointerError = message;
    }
  }

  // ─── codex master 的照看 ─────────────────────────────────────────────────

  /**
   * 开照看节拍（main.ts 在 `start()` 之后调）。隔离关着的机器不开：席位直接读 master，codex 自己会刷。计时器不拦进程退出。
   * 先把每个账号此刻的 master 记成基线：之后的每一次变化（含启动后的第一次登录、第一轮探针里的自刷）都认得出。
   */
  startCodexTend(): void {
    if (!this.opts.isolation || this.codexTendStopped) return;
    for (const acc of this.registry.codex().accounts) this.observeCodexMaster(acc);
    const tick = (): void => void this.tendCodexMasters();
    this.codexTendTimers = [setTimeout(tick, CODEX_TEND_FIRST_MS), setInterval(tick, CODEX_TEND_INTERVAL_MS)];
    for (const t of this.codexTendTimers) t.unref();
  }

  /**
   * 收掉照看（main.ts 换本体之前调）：停节拍，等各 home 上在跑的那一件做完、它起的 codex 进程退掉，此后这只通道不再刷新。新本体在同一个
   * 进程里起它自己的通道 —— 旧的不停，两只通道各排各的队，会拿同一把 refresh token 并发刷新同一个 master（上游把重复使用当作令牌泄漏）。
   * 等在跑的做完：刷新做到一半被打断，新的 refresh token 可能还没落盘。最多等 `CODEX_DRAIN_MS`；到点还排着的（刷新、额度探针）轮到时都不再起 ——
   * 不然交接之后旧通道还会对着同一个 home 起 codex，与新通道的那一只重叠。
   */
  async stopCodexTend(): Promise<void> {
    this.codexTendStopped = true;
    for (const t of this.codexTendTimers) clearTimeout(t);
    this.codexTendTimers = [];
    const tails = [...this.codexHomeTail.values()];
    if (!tails.length) return;
    const drainMs = this.opts.codexTiming?.drainMs ?? CODEX_DRAIN_MS;
    let timer: NodeJS.Timeout | undefined;
    const drained = await Promise.race([
      Promise.allSettled(tails).then(() => true),
      new Promise<boolean>((r) => (timer = setTimeout(() => r(false), drainMs)).unref()),
    ]);
    clearTimeout(timer);
    if (!drained) this.opts.log.warn("codex work still running at handover — handing over anyway", { homes: this.codexHomeTail.size, waitedMs: drainMs });
  }

  /**
   * 同一个 codex home 上的事排队跑（上一件成败都不拦下一件）。结果在这一件做完时就交给调用方；这个 home 则占到它起的 codex 进程都退了为止
   * （`watch` 收下每只进程的「没了」，最多再等 `CODEX_EXIT_HOLD_MS`）：一问超时收了、进程却还活着，下一件不能和它同时动同一个 master。
   */
  private onCodexHome<T>(home: string, task: (watch: CodexChildWatch) => Promise<T>): Promise<T> {
    const children: Promise<void>[] = [];
    const run = (this.codexHomeTail.get(home) ?? Promise.resolve()).then(() => task((gone) => void children.push(gone)));
    const tail = run.then(() => undefined, () => undefined).then(() => this.codexChildrenGone(home, children));
    this.codexHomeTail.set(home, tail);
    void tail.then(() => {
      if (this.codexHomeTail.get(home) === tail) this.codexHomeTail.delete(home);
    });
    return run;
  }

  /** 等这一件起的 codex 进程都退掉；到 `CODEX_EXIT_HOLD_MS` 还有没退的 ⇒ WARN、放行。 */
  private async codexChildrenGone(home: string, children: readonly Promise<void>[]): Promise<void> {
    if (!children.length) return;
    const holdMs = this.opts.codexTiming?.exitHoldMs ?? CODEX_EXIT_HOLD_MS;
    let timer: NodeJS.Timeout | undefined;
    const gone = await Promise.race([
      Promise.all(children).then(() => true),
      new Promise<boolean>((r) => (timer = setTimeout(() => r(false), holdMs)).unref()),
    ]);
    clearTimeout(timer);
    // key 与那只进程的 kill intent 行同一个（`codex:<home>`）：按它对得上是哪个账号、哪一次收尾
    if (!gone) this.opts.log.warn("codex process still alive after its call ended — releasing the account queue", { key: `codex:${home}`, children: children.length, waitedMs: holdMs });
  }

  /**
   * 一个 codex 账号的额度行：在它的 home 上排队，探针前后各看一眼 master。排队加探针超过预算 ⇒ 这一行回 `timeout`（别的账号的行照常交），
   * 排着的那一问轮到时不再起；通道已经交出去（`stopCodexTend`）⇒ 也不起。
   */
  private codexQuotaRow(a: CodexEntry): Promise<[string, AccountQuota]> {
    const skipped = (error: string, errorDetail: string): [string, AccountQuota] => [a.id, { ok: false, error, fiveHour: null, sevenDay: null, fable: null, errorDetail }];
    let abandoned = false;
    let timer: NodeJS.Timeout | undefined;
    const row = this.onCodexHome(a.home, async (watch): Promise<[string, AccountQuota]> => {
      if (this.codexTendStopped) return skipped("fetch_failed", "the agent is handing over to a new bundle");
      if (abandoned) return skipped("timeout", "gave up waiting for the account queue");
      // 探针里 codex 可能把到期的 master 自己刷了（前面那一眼保证这是「变化」而不是第一次见到）
      this.observeCodexMaster(a);
      const quota = await fetchCodexAccountQuota(a.home, this.opts.spawn, this.opts.log, `codex:${a.home}`, undefined, watch);
      this.observeCodexMaster(a);
      return [a.id, quota];
    });
    const budgetMs = this.opts.codexTiming?.quotaBudgetMs ?? CODEX_QUOTA_BUDGET_MS;
    const late = new Promise<[string, AccountQuota]>((r) => {
      timer = setTimeout(() => {
        abandoned = true;
        r(skipped("timeout", `no result within ${budgetMs}ms (waiting for the account queue or the probe)`));
      }, budgetMs);
      timer.unref();
    });
    return Promise.race([row, late]).finally(() => clearTimeout(timer));
  }

  /**
   * 读一次 master 的 access token 元数据。和上次看到的状态不同 ⇒ codex 凭据版本 +1：单元里已经写下的副本还是旧的那份（或者是空的），
   * 席位要重建才会重写。状态 = access token 的指纹；没有 `auth.json` 也是一种状态（第一次登录、登录被拿掉都算变化）。文件在却读不出
   * access token（正被改写 / API key 登录）⇒ 这一眼不算数。隔离关着 ⇒ 只读不记（没有副本）。
   */
  private observeCodexMaster(acc: CodexEntry): CodexMasterFacts | null {
    const facts = codexMasterFacts(acc.home);
    if (!this.opts.isolation) return facts;
    const state = facts ? facts.fingerprint : existsSync(join(acc.home, "auth.json")) ? null : "";
    if (state === null) return facts;
    const seen = this.codexSeen.get(acc.home);
    this.codexSeen.set(acc.home, state);
    if (seen !== undefined && seen !== state) {
      const revision = this.registry.bump("codex");
      this.opts.log.info("codex login changed — unit copies are rewritten when their seats restart", { accountId: acc.id, revision, loggedIn: !!facts, expiresAt: facts?.expiresAt ?? null });
    }
    return facts;
  }

  /** 按账号 id 看一眼它的 master（登录会话起止时用）；不认识的 id ⇒ 什么都不做。 */
  private observeCodexAccount(accountId: string): void {
    const acc = this.registry.codex().accounts.find((a) => a.id === accountId);
    if (acc) this.observeCodexMaster(acc);
  }

  /**
   * 看一遍每个 codex 账号的 master：记下换没换过；到了刷新线（`codexRefreshDue`）就让 codex 自己刷新一次。成不成看 master 文件里的 access token
   * 换没换。没成 ⇒ 一小时后再试（第一次一行 WARN，连着不成的落 debug）。隔离关着 / 已经 `stopCodexTend` ⇒ 什么都不做。永不抛（节拍里跑）。
   */
  async tendCodexMasters(now = Date.now()): Promise<void> {
    if (!this.opts.isolation) return;
    for (const acc of this.registry.codex().accounts) {
      await this.onCodexHome(acc.home, async (watch) => {
        if (this.codexTendStopped) return; // 排队等到的时候这只通道已经交出去了
        const before = this.observeCodexMaster(acc);
        if (!before || !codexRefreshDue(before, now) || (this.codexRetryAt.get(acc.home) ?? 0) > now) return;
        const startedAt = Date.now();
        const note = await refreshCodexLogin(acc.home, this.opts.spawn, this.opts.log, `codex:${acc.home}`, undefined, watch);
        const after = this.observeCodexMaster(acc);
        const ms = Date.now() - startedAt;
        if (after && after.fingerprint !== before.fingerprint) {
          this.codexRetryAt.delete(acc.home);
          this.opts.log.info("codex login refreshed ahead of expiry", { accountId: acc.id, ms, previousExpiresAt: before.expiresAt, expiresAt: after.expiresAt });
          return;
        }
        // 连着刷不动：第一次 WARN，之后每小时那一次落 debug（一把作废的 refresh token 到期前要试几十次，不刷屏）；刷成了有 INFO 收口
        const level = this.codexRetryAt.has(acc.home) ? "debug" : "warn";
        this.codexRetryAt.set(acc.home, now + CODEX_REFRESH_RETRY_MS);
        this.opts.log[level]("codex login was not refreshed ahead of expiry — unit seats lose codex when the token expires", {
          accountId: acc.id, ms, expiresAt: before.expiresAt, error: note ?? "access token unchanged after the refresh request", retryInMs: CODEX_REFRESH_RETRY_MS,
        });
      }).catch((err: unknown) => {
        this.opts.log.warn("codex login check failed", { accountId: acc.id, err: err instanceof Error ? err.message : String(err) });
      });
    }
  }

  // ─── 席位凭据钩子 ────────────────────────────────────────────────────────

  /**
   * ProcChannel 起席位二进制时调（seat.ts `withSeatCredentials`）：账号 = `tag.account`（没给 ⇒ 活跃账号；给了但注册表里已经没有 ⇒ 拒绝起，见 `seatAccountRow`）。
   * - claude：持令牌 ⇒ `CLAUDE_CODE_OAUTH_TOKEN`（自建端点 ⇒ 只给 `GENKIAI_CLAUDE_OAUTH_TOKEN`）。seat.ts `withSeatCredentials` 再给每个席位补一份 `GENKIAI_CLAUDE_OAUTH_TOKEN`：
   *   席位里的独立 Claude 跑手读它（Claude Code 不把直名传给子进程）；宿主身份 ⇒ CLAUDE_CONFIG_DIR = 账号目录（缺省目录 = 删掉）；
   * - codex：宿主身份定 CODEX_HOME = 账号 home（master，含真 refresh_token；缺省目录 = 删掉）；单元身份不定 CODEX_HOME（unitEnvFor 钉在单元目录），
   *   改经 fd-3 交一份 refresh_token 占位的 auth.json 副本（GENKIAI_CODEX_AUTH_B64；没有可用 master ⇒ 空串 = 清掉残留副本），
   *   席位 stage2 / 单元 node 跑手的 `--import` 预载以单元身份落成 CODEX_HOME/auth.json 0600；
   * - 宿主身份的 claude 席位与 node 跑手（review）同样定 CODEX_HOME = 活跃 codex 账号：它们里面再起的 codex（review skill 的
   *   reviewer）不定就落到刻意留空的缺省目录 `~/.codex`、当场 401；
   * - agy（Gemini 席位）：宿主身份 —— 在用账号的 `agy` 进程环境（account-agy.ts `agyEnvDelta`：`HOME` = 账号的家目录，等等），起之前把家目录与两份
   *   shell 文件备好（`prepareAgyHome`）；席位自己在 shell 里跑 review / bugfinder 的 cli.mjs，所以和 codex 席位一样另外两家凭据都带。
   *   单元身份 ⇒ 指名（或活跃）账号的令牌副本（`AGY_TOKEN_ENV`；没有可用令牌 ⇒ 空串 = 清掉单元里残留的副本）加 `agyUnitEnvDelta`；
   *   装着的 genkiai-seat-run 不是 `AGY_UNIT_CONTRACT` 那一版 ⇒ 抛 ENOTSUP、这一次不起；Assistant 的单元（`staff:*`）⇒ 抛 ENOTSUP；
   * - `AGY_HOME_ENV`（Gemini reviewer 以它为 `HOME` 起 `agy -p`）：宿主身份、这台机器管 Gemini ⇒ 每只席位二进制与宿主 node 跑手都给，值恒是指针的路径
   *   （`loc.geminiActiveHomeLink`；没有登录着的在用账号时那条软链不在，reviewer 据此报「没有登录着的 Gemini 账号」）。单元身份 ⇒ 这个键是
   *   `unitEnvFor` 给的专用家目录：项目单元的 claude / codex 席位与 node 跑手另拿活跃 Gemini 账号的令牌副本（`AGY_TOKEN_ENV`），这个键留给
   *   落盘的一方（阶段二 / 预载：落了令牌才把它留在席位环境里）；不发副本的（包管理器、Assistant 的单元、助手不是那一版）这里删掉这个键。
   *   不管 Gemini 的机器 ⇒ 删掉这个键，继承来的值也不进席位；
   * - node 跑手里再起的是 claude 还是 codex 由项目的 Review 行定（review / bugfinder 都按 provider 分派）⇒ 两家凭据都给
   *   （audit @ 84a0f226 #2：以前只给 codex，Review 行选 Claude 时宿主起的跑手没有登录）；codex 席位同款：席位自己在 shell 里跑这三个 skill 的
   *   cli.mjs，跑手只继承席位的 env（audit @ 270f9ba6 #1：以前 codex 席位只给 codex 的，Dev 选 Codex、Review 选 Claude 时席位起的 Claude 跑手
   *   没有登录）；没有 claude 账号可取时只给 codex 的，不拦 codex 席位与跑手；
   * - `cli-login:*` 负载一律不给（登录要在没有令牌的环境里跑；登录本来也不经这里起）。
   */
  seatCredentials = (ctx: SeatCtx, bin: string, opts: SeatCredentialOpts): Record<string, string | null> | null => {
    if (ctx.projectId?.startsWith("cli-login:")) return null;
    // Assistant 的单元不拿 Gemini 的令牌副本：它不跑 Gemini 也不跑 review，它的主人可以没有任何项目权限
    const reviewerToken = !isStaffCtx(ctx);
    if (bin === "agy") {
      // 先取 gemini 的：起不了的在这里就拒，不先去动另外两家的凭据
      if (opts.scope === "unit" && isStaffCtx(ctx)) throw errWith("ENOTSUP", GEMINI_ASSISTANT_UNSUPPORTED);
      const agy = this.agySeatEnv(opts);
      return { ...this.codexSeatEnv(opts), ...this.claudeSeatEnvIfAny(opts), ...agy };
    }
    if (bin === "claude") return { ...this.codexSeatEnv(opts), ...this.claudeSeatEnv(opts), ...this.agyHomeEnv(opts, reviewerToken) };
    if (bin === "codex" || bin === "node") return { ...this.codexSeatEnv(opts), ...this.claudeSeatEnvIfAny(opts), ...this.agyHomeEnv(opts, reviewerToken) };
    // 其余席位二进制（包管理器）：没有模型账号的凭据，只有 Gemini 账号家目录那一格（单元身份连这一格也没有）；不是席位二进制 ⇒ 什么都不给
    return isSeatBinary(bin) ? this.agyHomeEnv(opts, false) : null;
  };

  /**
   * `agy` 席位。宿主身份：指名（或活跃）账号的进程环境（它的 `HOME` 是账号的家目录本身，不是指针），外加 `AGY_HOME_ENV`。起之前把账号家目录备好；
   * 备不了 ⇒ 抛、这一次不起。单元身份：那个账号的令牌副本加 `agyUnitEnvDelta`（`HOME` / `SHELL` / `BASH_ENV` 由 root 侧助手定，`AGY_HOME_ENV` 是
   * `unitEnvFor` 给的专用家目录、这里不动）；助手不是 `AGY_UNIT_CONTRACT` 那一版 ⇒ 抛 ENOTSUP。
   */
  private agySeatEnv(opts: SeatCredentialOpts): Record<string, string | null> {
    if (!this.registry.geminiEnabled) throw errWith("ENOTSUP", GEMINI_SEAT_USER_UNSUPPORTED);
    const acc = seatAccountRow("gemini", this.registry.gemini(), opts);
    if (opts.scope === "unit") {
      if (!this.seatRunTakesAgyToken()) throw errWith("ENOTSUP", GEMINI_HELPER_OUTDATED);
      return { ...agyUnitEnvDelta(), [AGY_TOKEN_ENV]: this.agyUnitBlob(acc, true) };
    }
    prepareAgyHome(acc.home, this.realHome);
    return { ...agyEnvDelta(acc.home), ...this.agyHomeEnv(opts, false) };
  }

  /**
   * `agy` 以外的席位二进制与 node 跑手的 Gemini 那一格。
   * - 宿主身份：`AGY_HOME_ENV` 恒是指针的路径（先把指针对一遍）。它的值不随切号 / 签入变，所以带着它的席位不用为 Gemini 账号的变动重建。
   * - 单元身份：`withToken`（项目单元的 claude / codex 席位、node 跑手：它们里面会起 Gemini reviewer）且助手是 `AGY_UNIT_CONTRACT` 那一版
   *   、项目的 Review 行是 Gemini（`opts.geminiReview`）、活跃账号有可用令牌 ⇒ 给那份令牌副本，`AGY_HOME_ENV`（`unitEnvFor` 给的专用家目录）
   *   不动，落盘的一方用它。其余情形删掉 `AGY_HOME_ENV`，既不给令牌、也不让落盘的一方去删：单元里只有一份令牌文件，同一个单元里的 Gemini 席位
   *   可能正用着它（Dev 行是 Gemini、Review 行不是的项目）。只有 `agy` 席位自己在没有可用令牌时给空串（`agySeatEnv`）。
   * - 这台机器不管 Gemini ⇒ 只删掉 `AGY_HOME_ENV`。
   */
  private agyHomeEnv(opts: SeatCredentialOpts, withToken: boolean): Record<string, string | null> {
    if (!this.registry.geminiEnabled) return { [AGY_HOME_ENV]: null };
    if (opts.scope === "unit") {
      if (!withToken || !opts.geminiReview || !this.seatRunTakesAgyToken()) return { [AGY_HOME_ENV]: null };
      const s = this.registry.gemini();
      const acc = s.accounts.find((a) => a.id === s.active);
      const blob = acc ? this.agyUnitBlob(acc, false) : "";
      return blob ? { [AGY_TOKEN_ENV]: blob } : { [AGY_HOME_ENV]: null };
    }
    this.syncGeminiActiveHome();
    return { [AGY_HOME_ENV]: this.registry.loc.geminiActiveHomeLink };
  }

  /**
   * 一个 Gemini 账号给单元的令牌副本；没有可用令牌 ⇒ 空串（落盘的一方据此删掉单元里残留的副本，不悄悄沿用上一个账号）。
   * 记 WARN 的两种：`agy` 席位自己要这份令牌（`forAgySeat`），或者令牌文件在但读不出一份完整的。没登录过 Gemini 的机器上，
   * claude / codex 席位每次起来都走到这里，那不是异常，不记。
   */
  private agyUnitBlob(acc: { id: string; home: string }, forAgySeat: boolean): string {
    const blob = agyTokenBlob(acc.home);
    if (blob === null && (forAgySeat || existsSync(agyTokenFile(acc.home)))) {
      this.opts.log.warn("gemini account has no usable token file — unit seats get no Gemini credentials", { accountId: acc.id, home: acc.home });
    }
    return blob ?? "";
  }

  /**
   * 这台机器上装着的 genkiai-seat-run 是不是做单元 Gemini 这几件的那一版（它的源码里有没有 `AGY_UNIT_CONTRACT` 这个串）。更早的版本要么不会把
   * 令牌的键从席位环境里拿掉，要么把令牌落进单元的通用家目录、不查上级目录谁写得了，所以先看再发。接入端包先换上、root 助手随后才刷
   *（update.ts `syncRootHelpers`），中间这一段、以及刷新失败之后，答案是假。按文件的 mtime 与大小缓存；读不了 ⇒ 假。
   */
  private seatRunTakesAgyToken(): boolean {
    const helper = this.opts.seatRunHelper ?? SEAT_RUN_HELPER;
    try {
      const st = statSync(helper);
      const key = `${st.mtimeMs}:${st.size}`;
      if (this.seatRunProbe?.key !== key) this.seatRunProbe = { key, ok: readFileSync(helper, "utf8").includes(AGY_UNIT_CONTRACT) };
      return this.seatRunProbe.ok;
    } catch {
      this.seatRunProbe = null;
      return false;
    }
  }

  /** codex 席位与 node 跑手用：指名的 claude 账号已不在 ⇒ 照样抛 ESTALE（不换账号）；根本没有 claude 账号 ⇒ 空（席位 / 跑手里起 codex 不受影响）。 */
  private claudeSeatEnvIfAny(opts: SeatCredentialOpts): Record<string, string | null> {
    if (opts.account?.provider !== "claude" && !this.registry.claude().accounts.some((a) => a.id === this.registry.claude().active)) return {};
    return this.claudeSeatEnv(opts);
  }

  private claudeSeatEnv(opts: SeatCredentialOpts): Record<string, string | null> {
    const s = this.registry.claude();
    const acc = seatAccountRow("claude", s, opts);
    const out: Record<string, string | null> = {};
    if (opts.scope === "host") out["CLAUDE_CONFIG_DIR"] = acc.configDir === this.registry.claudeDefaultDir ? null : acc.configDir;
    // 自建端点（席位 env 的 ANTHROPIC_BASE_URL 不是官方源，seat.ts isCustomAnthropicEndpoint 判）：只给跑手读的名字，席位 CLI 不读它（audit @ a1cb56f7 #1：以前这里直接扣下，
    // 席位里的独立跑手没有令牌）。官方端点给直名，seat.ts withSeatCredentials 再补跑手读的那一份。
    if (acc.token) out[opts.customEndpoint ? SEAT_RUNNER_CLAUDE_TOKEN_ENV : "CLAUDE_CODE_OAUTH_TOKEN"] = acc.token;
    return out;
  }

  private codexSeatEnv(opts: SeatCredentialOpts): Record<string, string | null> | null {
    const s = this.registry.codex();
    const acc = seatAccountRow("codex", s, opts);
    // 宿主身份（母舰 / review 的 node 跑手）：codex 直读账号 home 这份 master（含真 refresh_token，genkiai-svc 自己信得过）。
    if (opts.scope === "host") return { CODEX_HOME: acc.home === this.registry.codexDefaultDir ? null : acc.home };
    // 单元身份：不碰共享文件 —— 经 fd-3 私有通道交一份 refresh_token 占位的副本，席位 stage2 落成自己 CODEX_HOME/auth.json 0600。
    // 没有可用 master（无 auth.json / 解析失败）⇒ 交空串：席位 / 跑手据此清掉单元里上一个账号留下的副本、codex 当场 401 ——
    // 不悄悄沿用旧账号（第4轮 review #1；null 会让 withSeatCredentials 什么都不动）。
    const blob = this.registry.codexAuthBlob(acc.id);
    if (blob === null) this.opts.log.warn("codex account has no usable auth.json — unit seats get no codex credentials", { accountId: acc.id, home: acc.home });
    return { GENKIAI_CODEX_AUTH_B64: blob ?? "" };
  }

  /**
   * 没有来处的 resume id（T295 之前存下的 / 接回的流记下的）落在哪个账号的家目录：claude `<目录>/projects/<任一项目>/<id>.jsonl`，
   * codex `<home>/sessions/<年>/<月>/<日>/rollout-<时刻>-<id>.jsonl`，gemini 见 account-agy.ts `agyConversationMtime`。几处都有 ⇒ 最后写入的那个。
   * 三家都只 stat、不读内容；sessionId 已过 SHAPES（只有字母数字与连字符，没有 `/` `.`）。
   */
  private async locateSession(provider: AccountProvider, sessionId: string): Promise<AccountSessionLocation | null> {
    let best: AccountSessionLocation | null = null;
    const seen = (accountId: string, mtimeMs: number | null): void => {
      if (mtimeMs !== null && (!best || mtimeMs > best.savedAt)) best = { accountId, savedAt: Math.floor(mtimeMs) };
    };
    if (provider === "claude") {
      for (const a of this.registry.claude().accounts) {
        const projects = join(a.configDir, "projects");
        for (const d of await readdir(projects).catch(() => [] as string[])) seen(a.id, await fileMtime(join(projects, d, `${sessionId}.jsonl`)));
      }
    } else if (provider === "codex") {
      for (const a of this.registry.codex().accounts) seen(a.id, await codexRolloutMtime(join(a.home, "sessions"), sessionId));
    } else {
      for (const a of this.registry.gemini().accounts) seen(a.id, await agyConversationMtime(a.home, sessionId));
    }
    return best;
  }

  // ─── 链路 ────────────────────────────────────────────────────────────────

  linkUp(link: FrameLink): void {
    this.link = link;
    const held = this.pending;
    this.pending = [];
    for (const e of held) link.notify("account.login-event", e);
  }

  /** 链路断了：它起的登录会话收掉（见文件头）；终局事件攒着，同一条链路回不来就没人收 —— 攒满丢最老的。 */
  linkDown(reason: string): void {
    const gone = this.link;
    this.link = null;
    for (const [ch, entry] of this.logins) {
      if (entry.link !== gone) continue;
      this.opts.log.info("account login ended with its link", { ch, provider: entry.session.provider, accountId: entry.session.accountId, reason });
      entry.session.cancel("link_down");
    }
  }

  private emit = (frame: Omit<AccountLoginEventFrame, "t">): void => {
    if (frame.kind === "done" || frame.kind === "error") {
      // 登录换了 master：终局事件发出去之前当场看一眼（同步读文件）。变了 ⇒ 版本先 +1，Studio 收到终局再要的那份视图里就已经是新版本
      const session = this.logins.get(frame.ch)?.session;
      if (session?.provider === "codex") this.observeCodexAccount(session.accountId);
      // gemini 登录收了尾（新令牌落了 / 搁开的旧令牌放回去了）：指针在终局事件发出去之前对好
      if (session?.provider === "gemini") {
        this.syncGeminiActiveHome();
        // 签入的可能是另一个 Google 账号：上一份额度读数不再算数，下一次 account.usage 现读
        const home = this.registry.gemini().accounts.find((a) => a.id === session.accountId)?.home;
        if (home) this.geminiUsage.delete(home);
      }
      this.logins.delete(frame.ch);
    }
    if (this.link && this.link.notify("account.login-event", frame)) return;
    this.pending.push(frame);
    if (this.pending.length > PENDING_EVENTS_MAX) this.pending.shift();
  };

  // ─── 请求 ────────────────────────────────────────────────────────────────

  async request(t: string, id: string, f: Record<string, unknown>, link: FrameLink): Promise<void> {
    if (f["provider"] === "gemini" && !this.registry.geminiEnabled) throw errWith("ENOTSUP", GEMINI_SEAT_USER_UNSUPPORTED);
    switch (t) {
      case "account.list":
        this.syncGeminiActiveHome();
        link.reply(id, { providers: this.registry.view() });
        return;
      case "account.switch": {
        const r = this.registry.switchTo(f["provider"] as AccountProvider, f["accountId"] as string);
        this.syncGeminiActiveHome();
        link.reply(id, { ...r, providers: this.registry.view() });
        return;
      }
      case "account.manage": {
        const added = this.manage(f);
        this.syncGeminiActiveHome();
        link.reply(id, { added, providers: this.registry.view() });
        return;
      }
      case "account.login":
        link.reply(id, this.login(f, link));
        return;
      case "account.usage": {
        // 探针里 codex 可能刚把 master 刷了（observeCodexMaster 已 bump）：视图随回执带回去，Studio 不用等下一次 account.list 才看到版本变了
        const usage = await this.collectUsage(f["provider"] as AccountProvider | null);
        this.syncGeminiActiveHome();
        link.reply(id, { ...usage, providers: this.registry.view() });
        return;
      }
      case "account.probe":
        link.reply(id, { ...(await this.probe(f)) });
        return;
      case "account.token-rejected": {
        const marked = this.registry.markTokenRejected(f["accountId"] as string | null, f["tokenIssuedAt"] as number | null);
        link.reply(id, { marked, providers: this.registry.view() } satisfies AccountTokenRejectedResult);
        return;
      }
      case "account.locate-session":
        link.reply(id, { found: await this.locateSession(f["provider"] as AccountProvider, f["sessionId"] as string) });
        return;
      default:
        throw errWith("EBADFRAME", `account channel does not serve ${t}`);
    }
  }

  notify(t: string, f: Record<string, unknown>): void {
    const entry = this.logins.get(f["ch"] as string);
    if (!entry) return; // 已终局 / 别的链路的 / 不认识的 ch：什么也不做
    if (t === "account.login-input") {
      const { ch, provider } = entry.session;
      const attempt = f["attempt"];
      // 回执等写的回调（LoginSession.input）。提交带了 attempt ⇒ 每一次都回 `input`，attempt 原样带回：写成了（taken）或没写、原因（text）。
      // Studio 只按自己那一次的回执结那一次提交。没带 attempt（上一版 Studio）⇒ 只有 gemini 写成了才回一条不带 attempt 的确认：
      // 那一版把任何 `input` 都当「写进去了」。claude 的登录在上一版 Studio 下不回：它的 CLI 拒了码会再问，Studio 的视图一直留在等码
      void entry.session.input(f["text"] as string).then((result) => {
        if (!result.taken) this.opts.log.info("account login input ignored", { ch, reason: result.reason });
        if (typeof attempt === "string") this.emit({ ch, kind: "input", text: result.reason, attempt, taken: result.taken });
        else if (result.taken && provider === "gemini") this.emit({ ch, kind: "input", text: null });
      });
    } else if (t === "account.login-cancel") {
      entry.session.cancel("studio");
    }
  }

  private manage(f: Record<string, unknown>): string | null {
    const provider = f["provider"] as AccountProvider;
    const accountId = f["accountId"] as string | null;
    const op = f["op"];
    if (op === "add") return this.registry.add(provider, f["label"] as string | null, f["dir"] as string | null);
    if (!accountId) throw errWith("EINVAL", `account.manage ${String(op)}: accountId required`);
    if (op === "remove") this.registry.remove(provider, accountId);
    else this.registry.rename(provider, accountId, (f["label"] as string | null) ?? "");
    return null;
  }

  /** 起登录会话；同一个 ch 已有 ⇒ EEXIST。旧会话由 Studio 自己先 cancel（顶替的意图记在 Studio）。 */
  private login(f: Record<string, unknown>, link: FrameLink): Record<string, unknown> {
    const ch = f["ch"] as string;
    if (this.logins.has(ch)) throw errWith("EEXIST", `login session ${ch} already exists`);
    // 登录之前的 master 先记一笔（没登录过 = 空状态）：登录写下的那一份才认得出是变化
    if (f["provider"] === "codex") this.observeCodexAccount(f["accountId"] as string);
    const session = new LoginSession(ch, f["provider"] as AccountProvider, f["accountId"] as string, {
      registry: this.registry, usage: this.usage, spawn: this.opts.spawn, emit: this.emit, log: this.opts.log, tokenMode: loginUsesToken(this.opts.env, this.opts.isolation),
      realHome: this.realHome,
    });
    try {
      session.start();
    } finally {
      // gemini：起登录时令牌被搁开（指针随之拿掉）；没起来 ⇒ 令牌已放回，指针跟着回来
      if (session.provider === "gemini") this.syncGeminiActiveHome();
    }
    this.logins.set(ch, { session, link });
    this.opts.log.info("account login started", { ch, provider: session.provider, accountId: session.accountId, mode: session.mode, pid: session.pid ?? null, pty: session.pty ? `${session.pty.rows}x${session.pty.cols}` : null });
    return { pid: session.pid ?? 0, mode: session.mode, dir: session.dir, bin: session.bin, pty: session.pty };
  }

  /**
   * 额度取数：文件凭据的 claude 账号 + 全部 codex 账号 + Gemini 账号并发（单飞：Studio 的 5 分钟缓存之外再挡一层重叠请求）。
   * Gemini 的行来自 `agy usage --json`（account-usage-agy.ts），每个账号最多 15 分钟起一次（`geminiQuotaRow`）。
   */
  private collectUsage(provider: AccountProvider | null): Promise<AccountUsage> {
    if (provider === null && this.usageInflight) return this.usageInflight;
    const task = this.fetchUsage(provider).finally(() => {
      if (this.usageInflight === task) this.usageInflight = null;
    });
    if (provider === null) this.usageInflight = task;
    return task;
  }

  private async fetchUsage(provider: AccountProvider | null): Promise<AccountUsage> {
    const claudeRows = provider === null || provider === "claude" ? this.registry.claude().accounts.filter((a) => !a.token) : [];
    const codexRows = provider === null || provider === "codex" ? this.registry.codex().accounts : [];
    // 接入端用户自己家目录里的账号不起 `agy`（见 GeminiAccountEntry.isDefault）：不出行，Studio 照旧只画登录状态
    const geminiRows = this.registry.geminiEnabled && (provider === null || provider === "gemini") ? this.registry.gemini().accounts.filter((a) => a.home !== this.registry.geminiDefaultHome) : [];
    const [claude, codex, gemini] = await Promise.all([
      Promise.all(claudeRows.map(async (a) => [a.id, await this.usage.fetch(a.configDir)] as [string, AccountQuota])),
      // T206 · key 穿线进探针：kill 留痕与 Studio 的 `quota collection failed` 行按同一个 key 互查
      Promise.all(codexRows.map((a) => this.codexQuotaRow(a))),
      Promise.all(geminiRows.map((a) => this.geminiQuotaRow(a))).then((rows) => rows.filter((r): r is [string, AccountQuota] => r !== null)),
    ]);
    return { fetchedAt: Date.now(), claude: Object.fromEntries(claude), codex: Object.fromEntries(codex), ...(this.registry.geminiEnabled ? { gemini: Object.fromEntries(gemini) } : {}) };
  }

  /**
   * 一个 Gemini 账号的额度行。令牌没落盘 ⇒ `not_logged_in`，不起 CLI。15 分钟内起过 ⇒ 回上一次的结果（见 `geminiUsage`）。
   * 起 `agy` 之前与席位、登录同一道 `prepareAgyHome`（PROTOCOL.md「Gemini」）：家目录就是接入端用户自己的家目录 ⇒ 不出行（同 `geminiDefaultHome`）；
   * 有一份不是接入端写的 shell 文件等别的原因 ⇒ `fetch_failed`，不起。
   */
  private async geminiQuotaRow(a: GeminiEntry): Promise<[string, AccountQuota] | null> {
    if (!agyTokenLanded(a.home)) {
      this.geminiUsage.delete(a.home);
      return [a.id, { ok: false, error: "not_logged_in", fiveHour: null, sevenDay: null, fable: null }];
    }
    const stamp = await fileMtime(agyTokenFile(a.home));
    const email = agyEmailOf(a.home);
    const now = Date.now();
    const hit = this.geminiUsage.get(a.home);
    if (hit && now - hit.at < AGY_USAGE_MIN_INTERVAL_MS && hit.email === email) {
      const last = await hit.row;
      if (last.ok || hit.stamp === stamp) return [a.id, last];
    }
    try {
      prepareAgyHome(a.home, this.realHome);
    } catch (err) {
      this.geminiUsage.delete(a.home);
      if ((err as NodeJS.ErrnoException).code === "EINVAL") return null;
      const detail = (err instanceof Error ? err.message : String(err)).slice(0, 200);
      return [a.id, { ok: false, error: "fetch_failed", errorDetail: detail, fiveHour: null, sevenDay: null, fable: null }];
    }
    // 日志键与 Studio 的登录行、额度行同一个：`gemini:<账号家目录>/.gemini`（凭据域目录）
    const row = fetchAgyAccountQuota(a.home, this.opts.spawn, this.opts.log, `gemini:${join(a.home, AGY_STATE_DIR)}`);
    this.geminiUsage.set(a.home, { at: now, stamp, email, row });
    return [a.id, await row];
  }

  /** setup-token 账号的探测：令牌戳对不上（重新签入换了令牌）⇒ ESTALE，不拿新令牌替旧读数格探。 */
  private async probe(f: Record<string, unknown>): Promise<{ status: number; headers: Record<string, string> }> {
    const accountId = f["accountId"] as string;
    const hit = this.registry.claudeToken(accountId);
    if (!hit) throw errWith("ENOENT", `claude account ${accountId} holds no setup-token`);
    const stamp = f["tokenIssuedAt"] as number | null;
    if (stamp !== null && hit.issuedAt !== stamp) throw errWith("ESTALE", `claude account ${accountId}: token was replaced since that reading`);
    return this.usage.probe(hit.token, f["model"] as string, (f["effort"] as string | null | undefined) ?? null);
  }
}
