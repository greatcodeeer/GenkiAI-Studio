import type { CliAccountQuota, CliQuotaWindow, CliUsageSnapshot, CliUsageTool, CliUsageWindow } from "@genkiai-studio/shared/types";
import { currentClaudeConfigDir, readClaudeAccounts } from "./claude-account.js";
import { currentCodexHome, readCodexAccounts } from "./codex-account.js";
import { currentGeminiDir, readGeminiAccounts } from "./gemini-account.js";
import { cachedAccountsQuota, getAccountsQuota, liveUsageEnabled, type AccountsQuotaSnapshot } from "./account-usage.js";
import type { StudioDb } from "./db.js";
import { createLogger } from "./log.js";
import { platformBillingActive } from "./model-config.js";
import { roomPushTitle } from "./push.js";
import { TOP_ROWS, usageProjectTotals, type LedgerChannel } from "./token-ledger.js";

const log = createLogger("cli-usage");

const CACHE_TTL_MS = 60_000;
const LIVE_STALE_MS = 30 * 60 * 1000;

/**
 * 用量单源化（2026-08-20，Ethan 直接指令「彻底干净地调整」）：Status 的用量读数只有
 * **一条取数路** —— account-usage 的官方端点直读（claude：`api.anthropic.com/api/oauth/usage`
 * 一次调用连 Fable scoped 周窗一起回来；codex：`codex app-server` 的 rateLimits/read；gemini：`agy usage --json`，每个账号最多 15 分钟一次）。
 *
 * 此前这里是三层叠瓦（live → monitor 状态文件 → 原始日志/sqlite 扫描兜底），三个时刻、
 * 三条路的读数会互相顶替 —— Fable 尤其容易端出 monitor 的陈旧值。现在：live 读不到就
 * **如实 unavailable**，绝不折返旧文件或日志推演。独立 monitor 进程已于 2026-08-21 整体
 * 退役（状态文件零读者——quota-heal 自愈走的也是 cachedAccountsQuota()，与状态文件无关）。
 */
let cache: { at: number; quotaAt: number; accounts: string; channel: LedgerChannel; value: CliUsageSnapshot } | null = null;

/**
 * 派生快照（USAGE 卡读它）的作废条件 —— 三条任一满足就重算，取数路仍只有一条（account-usage 的采集缓存）：
 * 1. **上游快照的戳变了**（`fetchedAt`）：采集一落地，下一次 /api/meta 的 USAGE 就跟上 CLI ACCOUNTS 卡（CLI ACCOUNTS 每次现读
 *    `cachedAccountsQuota()`）。不然「采集还没落地」那一拍算出来的全 `unavailable` 会被锁住一个 TTL。
 * 2. **正在用的账号变了**（`activeAccountsKey()`）：切号只改账号镜像的活跃账号，上游快照（所有账号各一行）的 `fetchedAt` 不动；
 *    不看这一条，切号后一个 TTL 里 USAGE 端的还是上一个账号的数（Ethan 2026-10-09：web / iOS 切了 claude / codex 账号，
 *    Status 还显示之前的数据）。新账号有行 ⇒ 出它的数；没行 ⇒ 空卡（`unavailable`），不沿用旧账号的数。
 * 3. 60 s TTL：上游与账号都没动时，也别每次请求都重新查表。
 * 4. **计费模式变了**（2026-10-26）：台账按通道分开算，owner 切 API KEY / Subscription 之后 `projects[]` 要换成另一条通道的行，不能等 TTL。
 */
export async function getCliUsageSnapshot(now = Date.now()): Promise<CliUsageSnapshot> {
  const quota = liveQuotaSnapshot();
  const quotaAt = quota?.fetchedAt ?? 0;
  const accounts = activeAccountsKey();
  // 2026-10-26 · 按项目的统计只算当前计费模式那条通道（Ethan：API KEY 模式下独立计算）：平台额度在用 ⇒ platform，否则（订阅 / 还没选 / 母舰）⇒ subscription
  const channel: LedgerChannel = platformBillingActive() ? "platform" : "subscription";
  if (cache && cache.quotaAt === quotaAt && cache.accounts === accounts && cache.channel === channel && now - cache.at < CACHE_TTL_MS) return cache.value;
  const live = loadLiveUsage(now, quota);
  const snapshot: CliUsageSnapshot = {
    updatedAt: now,
    claudeCli: live.claudeCli ?? UNAVAILABLE_TOOL(),
    ...(live.claudeFable ? { claudeFable: live.claudeFable } : {}),
    codexCli: live.codexCli ?? UNAVAILABLE_TOOL(),
    // 有 Gemini 账号才出这张卡；读不到 ⇒ 空卡（`unavailable`），和 Claude / Codex 同一个规矩
    ...(live.geminiCli ? { geminiCli: live.geminiCli } : readGeminiAccounts().accounts.length ? { geminiCli: UNAVAILABLE_TOOL() } : {}),
    // W6（决议 40 ⑦）· 按项目台账（近 7 天，一个项目一行、claude + codex 合计、只算当前通道，全量行；出门前 scopeCliUsage 按收件人裁剪再截 12 行）：与账号窗口同一张卡，谁烧的一眼可见
    projects: usageProjectTotals(channel, now),
    projectsChannel: channel,
  };
  cache = { at: now, quotaAt, accounts, channel, value: snapshot };
  return snapshot;
}

/** 派生快照属于哪组账号：claude 的配置目录 + codex 的 home + gemini 的状态目录 —— 正是 `activeAccountQuota` 认人用的那三个值（读的是内存里的账号镜像）。 */
function activeAccountsKey(): string {
  return JSON.stringify([currentClaudeConfigDir(), currentCodexHome(), currentGeminiDir()]);
}

/**
 * W6 review#1 #2 · 快照是全局缓存，但 `projects` 台账**按收件人裁剪**再出门：非管理员只看得到自己可见的项目
 * / 员工（Assistant 行键是 `staff:<id>`）。裁剪是纯函数（冒烟直验），可见集由 http 层按 db.visibleProjectIdsFor
 * ∪ staff.assembleStaffInfosFor 算出来；管理员传 "all"。账号窗口那几张卡本来就是全站共享的，不裁。
 */
export type CliUsageScope = "all" | ReadonlySet<string>;
export function scopeCliUsage(snap: CliUsageSnapshot, visible: CliUsageScope | (() => CliUsageScope), limit = TOP_ROWS): CliUsageSnapshot {
  // 台账没有行（未配置 / 窗口内没人跑过）⇒ 原样返回、**不算**收件人可见集 —— /api/meta 每次客户端启动都打，
  // 可见集要查两张表再装配一遍 Assistant 名录，没行时白算；接 thunk 就是为了让这份开销只在有行时发生。
  if (!snap.projects?.length) return snap;
  const scope = typeof visible === "function" ? visible() : visible;
  // review#2 #2 · 先按收件人裁、**再**截 12 行（快照本身是全量、已按总量降序）：先截后裁会把成员自己在全站第 13 名之后的项目裁没
  const rows = scope === "all" ? snap.projects : snap.projects.filter((r) => scope.has(r.projectId));
  return { ...snap, projects: rows.slice(0, limit) };
}

/** 上游快照：**只读缓存 + 触发一次后台刷新**（单飞 + 5min TTL 都在 account-usage 内），
 *  绝不把 /api/meta 或推送 tick 挂在真采集上（codex app-server 起停 20s+）。
 *  提到缓存判定之前调用，是为了「派生缓存命中」的那些请求也照样在推动上游刷新。 */
function liveQuotaSnapshot(): AccountsQuotaSnapshot | null {
  if (!liveUsageEnabled()) return null;
  void getAccountsQuota().catch(() => undefined);
  return cachedAccountsQuota();
}

/**
 * live 读数（account-usage 的快照，由 `liveQuotaSnapshot()` 取来）。归属闸：按
 * 「账号镜像里活跃账号的 dir ↔ 注册表条目」对齐后取该账号那行；对不上、或该账号没有行（没登录 / 采集失败）
 * 就这张卡不用 —— 端别的账号的百分比冒充当前账号是 T54 R2 禁止的那种错。
 */
/** live 卡**必须**带账号 id（T272）：阈值推送按它选水位，漏掉一张就退回按 series 共用一份水位的老毛病。 */
type LiveUsageTool = CliUsageTool & { accountId: string };

function loadLiveUsage(
  now: number,
  snap: AccountsQuotaSnapshot | null,
  /** 额度拒绝归因专用：给了账号 id ⇒ 那一家取这个账号的行，不取活跃账号的（见 `accountQuotaFor`）。展示与阈值推送不传。 */
  pin: { claude?: string | null; codex?: string | null; gemini?: string | null } = {},
): { claudeCli?: LiveUsageTool; claudeFable?: LiveUsageTool; codexCli?: LiveUsageTool; geminiCli?: LiveUsageTool } {
  if (!snap || now - snap.fetchedAt > LIVE_STALE_MS) return {};
  const out: { claudeCli?: LiveUsageTool; claudeFable?: LiveUsageTool; codexCli?: LiveUsageTool; geminiCli?: LiveUsageTool } = {};
  const claude = accountQuotaFor("claude", snap, pin.claude);
  if (claude?.quota.ok) {
    const { accountId, quota } = claude;
    out.claudeCli = { available: true, fiveHour: liveWindow(quota.fiveHour), sevenDay: liveWindow(quota.sevenDay), accountId, ...(quota.weeklyOnly ? { weeklyOnly: true } : {}) };
    if (quota.fable) out.claudeFable = { available: true, fiveHour: { ...EMPTY_WINDOW }, sevenDay: liveWindow(quota.fable), accountId };
  }
  const codex = accountQuotaFor("codex", snap, pin.codex);
  if (codex?.quota.ok) {
    out.codexCli = { available: true, fiveHour: { ...EMPTY_WINDOW }, sevenDay: liveWindow(codex.quota.sevenDay), accountId: codex.accountId };
  }
  // Gemini：`agy usage` 的「Gemini Models」组。上游只给周窗的账号（没有 5h 桶）像 Claude 的 weeklyOnly 一样只画 7d
  const gemini = accountQuotaFor("gemini", snap, pin.gemini);
  if (gemini?.quota.ok) {
    const { accountId, quota } = gemini;
    out.geminiCli = { available: true, fiveHour: liveWindow(quota.fiveHour), sevenDay: liveWindow(quota.sevenDay), accountId, ...(quota.fiveHour ? {} : { weeklyOnly: true }) };
  }
  return out;
}

/** 快照的三张额度表（`gemini` 缺席 = 冒烟里手搭的老形状快照）。 */
type QuotaMaps = { claude: Record<string, CliAccountQuota>; codex: Record<string, CliAccountQuota>; gemini?: Record<string, CliAccountQuota> };

/** 快照里**当前进程正在用的**那个账号的行（归属闸的唯一实现，展示与拒绝归因共用）。
 *  T272 · 连账号 id 一起交出去：阈值推送的水位按账号分开存，id 必须和读数出自同一次查表。 */
function activeAccountQuota(
  provider: "claude" | "codex" | "gemini",
  snap: QuotaMaps,
): { accountId: string; quota: CliAccountQuota } | null {
  let accountId: string | undefined;
  if (provider === "claude") {
    const dir = currentClaudeConfigDir();
    if (!dir) return null;
    accountId = readClaudeAccounts().accounts.find((a) => a.configDir === dir)?.id;
  } else if (provider === "codex") {
    const home = currentCodexHome();
    if (!home) return null;
    accountId = readCodexAccounts().accounts.find((a) => a.home === home)?.id;
  } else {
    const dir = currentGeminiDir();
    if (!dir) return null;
    accountId = readGeminiAccounts().accounts.find((a) => a.dir === dir)?.id;
  }
  const quota = accountId ? snap[provider]?.[accountId] : undefined;
  return accountId && quota ? { accountId, quota } : null;
}

/** 指定账号的行。`pin` 给了 id ⇒ 只认那个账号：快照里没有它的行就是 null，不退回活跃账号的行（切号前起的进程撞限额，
 *  窗口是它自己那个账号的）。没给 ⇒ 活跃账号。 */
function accountQuotaFor(
  provider: "claude" | "codex" | "gemini",
  snap: QuotaMaps,
  pin: string | null | undefined,
): { accountId: string; quota: CliAccountQuota } | null {
  if (!pin) return activeAccountQuota(provider, snap);
  const quota = snap[provider]?.[pin];
  return quota ? { accountId: pin, quota } : null;
}

/** 账号镜像里此刻的活跃账号 id；没有镜像 ⇒ null。 */
function activeAccountIdOf(provider: CliUsageProvider): string | null {
  return (provider === "claude" ? readClaudeAccounts() : provider === "codex" ? readCodexAccounts() : readGeminiAccounts()).active || null;
}

function liveWindow(win: CliQuotaWindow | null): CliUsageWindow {
  return { percent: win?.percent ?? null, tokens: null, requests: 0, resetAt: win?.resetAt ?? null };
}

const EMPTY_WINDOW: CliUsageWindow = { tokens: null, requests: 0, resetAt: null };

function UNAVAILABLE_TOOL(): CliUsageTool {
  return { available: false, fiveHour: { ...EMPTY_WINDOW }, sevenDay: { ...EMPTY_WINDOW } };
}

function normalizeTs(ts: number): number {
  return ts > 10_000_000_000 ? ts : ts * 1000;
}

function timestampMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return normalizeTs(value);
  if (typeof value !== "string" || !value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function numberValue(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

// ── 用量阈值推送（2026-07-13 需求澄清：Claude/Codex 账号额度，不是引擎上下文；2026-12-05 加 Gemini）──────

export const USAGE_PUSH_THRESHOLDS = [50, 60, 70, 80, 85, 90, 95, 100] as const;

/** 用量阈值推送决策（纯函数，可独立验证）。mark = 本窗口周期已通知的最高档，kv 持久化——
 *  重启不丢：停机前 49%、重启后 51% 的真实跨线不漏，也绝不因重启把老水位重推一遍。
 *  - 跨多档只推最高一档（长间隔猛涨不连环轰炸）；
 *  - 回落 ≥10pp（额度窗口滚动/重置）重定基，下轮爬升逐档重新通知；小抖动免疫。重定基不推送，`runUsagePushTick` 记一行
 *    `usage push mark rebased`，并把重定基之前的档记在水位里，带到下一条 `usage threshold push` 上；
 *  - 无历史水位按 0 起算——首个读数 55% 会补发 50 档（漏发比多发更糟，review 拍板）。 */
export function usagePushStep(pct: number, mark: number): { mark: number; push: number | null } {
  let bucket = 0;
  for (const t of USAGE_PUSH_THRESHOLDS) if (pct >= t) bucket = t;
  if (bucket > mark) return { mark: bucket, push: bucket };
  if (bucket < mark && pct <= mark - 10) return { mark: bucket, push: null };
  return { mark, push: null };
}

/** 推送决策只吃窗口的 percent（驱动阈值）、resetAt（驱动周期换代）和卡上的 accountId（选哪份水位）。 */
interface UsagePushSeries {
  key: string;
  /** 推送标题里的产品名。Fable 的额度也算 Claude：标题不分系列（Ethan 2026-11-06），系列只留在日志和水位键里。 */
  product: "Claude" | "Codex" | "Gemini";
  /** 读数所属的那张卡（T272：账号 id 挂在卡上，不在窗口上）；`window` 选其中一窗。 */
  tool: (snap: CliUsageSnapshot) => CliUsageTool | undefined;
  window: "fiveHour" | "sevenDay";
}

/** 推送覆盖的额度系列。只有 monitor 数据带 percent（原始日志兜底没有配额分母，不推）。
 *  T95 · **月度不在这里，也不许换个 key 名再挂回来**：`extra_usage` 是付费额外用量的消费封顶，
 *  与套餐额度无关，Ethan 2026-08-14 裁定连阈值推送一起退场。`usage-monthly-smoke` 的反向守卫
 *  是真跑一次 tick（喂 `monthly.percent=100` 断言零通知），改 key 名骗不过它。 */
const USAGE_PUSH_SERIES: UsagePushSeries[] = [
  { key: "claude-5h", product: "Claude", tool: (s) => s.claudeCli, window: "fiveHour" },
  { key: "claude-7d", product: "Claude", tool: (s) => s.claudeCli, window: "sevenDay" },
  { key: "fable-5h", product: "Claude", tool: (s) => s.claudeFable, window: "fiveHour" },
  { key: "fable-7d", product: "Claude", tool: (s) => s.claudeFable, window: "sevenDay" },
  { key: "codex-7d", product: "Codex", tool: (s) => s.codexCli, window: "sevenDay" },
  // Ethan 2026-12-05：Gemini 也推（`agy usage` 的「Gemini Models」组）
  { key: "gemini-5h", product: "Gemini", tool: (s) => s.geminiCli, window: "fiveHour" },
  { key: "gemini-7d", product: "Gemini", tool: (s) => s.geminiCli, window: "sevenDay" },
];

const USAGE_BAR_CELLS = 10;

/** 10 格用量条。按真实百分比向下取整：只有 100% 才满格，所以 85% 和 80% 画出来一样。 */
export function usageBar(pct: number): string {
  const filled = Math.min(USAGE_BAR_CELLS, Math.max(0, Math.floor(pct / 10)));
  return "■".repeat(filled) + "□".repeat(USAGE_BAR_CELLS - filled);
}

function resetText(resetAt: number | null | undefined, now: number): string {
  if (!resetAt || resetAt <= now) return "";
  const mins = Math.max(1, Math.round((resetAt - now) / 60_000));
  const [n, unit] = mins < 90 ? [mins, "minute"] : mins < 48 * 60 ? [Math.round(mins / 60), "hour"] : [Math.round(mins / (24 * 60)), "day"];
  return `Resets in ${n} ${unit}${n === 1 ? "" : "s"}`;
}

/** 推送正文（Ethan 2026-11-06）：`70% ■■■■■■■□□□ Resets in 6 days`。百分比和用量条一样向下取整，没满不写 100%。窗口没有重置时间就没有最后一段。 */
export function usagePushBody(pct: number, resetAt: number | null | undefined, now: number): string {
  const usage = `${Math.floor(pct)}% ${usageBar(pct)}`;
  const reset = resetText(resetAt, now);
  return reset ? `${usage} ${reset}` : usage;
}

/** 持久水位：mark 绑定额度窗口周期（resetAt）。窗口换代（resetAt 差 >60s 容差）
 *  → 旧水位作废按 0 起算——停机跨过重置点、新周期用量恰好没比旧 mark 低 10pp 的
 *  情形不再漏通知（review#2）；≥10pp 回落规则降级为 resetAt 缺失时的兜底。
 *  兼容旧格式裸数字（JSON.parse("50") 即 number）。 */
export function effectiveStoredMark(raw: string | null, winResetAt: number | null | undefined): {
  mark: number;
  storedResetAt: number | null;
  oldMark: number;
  cycleChanged: boolean;
  /** T138：本周期里已经为哪一档吵过「没有可达接收端」（null = 还没吵过）。周期换代即作废。 */
  quiet: number | null;
  /** 本周期里回落 ≥10pp 重定基之前的最高档（null = 没有重定基过，或之后已经推过一档）。周期换代即作废。 */
  rebasedFrom: number | null;
  /** 存档读出了水位。键不存在、值损坏 ⇒ false（推送行的 markSource 写 none）。 */
  found: boolean;
} {
  let mark = 0;
  let storedResetAt: number | null = null;
  let quiet: number | null = null;
  let rebasedFrom: number | null = null;
  let found = false;
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (typeof parsed === "number" && Number.isFinite(parsed)) {
        mark = parsed;
        found = true;
      } else if (isRecord(parsed)) {
        mark = numberValue(parsed["mark"]);
        storedResetAt = timestampMs(parsed["resetAt"]);
        const q = parsed["quiet"];
        quiet = typeof q === "number" && Number.isFinite(q) ? q : null;
        const r = parsed["rebasedFrom"];
        rebasedFrom = typeof r === "number" && Number.isFinite(r) ? r : null;
        found = true;
      }
    } catch {
      /* 损坏值按无水位处理 */
    }
  }
  const cycleChanged = winResetAt != null && storedResetAt != null && Math.abs(winResetAt - storedResetAt) > 60_000;
  // 周期换代 ⇒ 记账一并作废：新周期里同一档该被重新吵一次（rubric R1(d)）
  return { mark: cycleChanged ? 0 : mark, storedResetAt, oldMark: mark, cycleChanged, quiet: cycleChanged ? null : quiet, rebasedFrom: cycleChanged ? null : rebasedFrom, found };
}

export type CliUsageProvider = "claude" | "codex" | "gemini";

/** 只有明确账号 usage/quota 或月度 spend-cap 耗尽的 provider 拒绝才返回 true；普通
 *  `rate_limit_event` 状态帧或 API 429/rate-limit 错误都不能仅凭字样误报。 */
export function isCliUsageLimitRejection(message: string): boolean {
  const normalized = message.trim().toLowerCase().replace(/[_-]+/g, " ");
  if (!normalized) return false;
  return (
    /\b(?:usage|quota)\s+limits?\b/.test(normalized) ||
    /\b(?:usage|quota)\s+(?:exceeded|exhausted)\b/.test(normalized) ||
    /\bquota\s+(?:reached|exceeded|exhausted)\b/.test(normalized) ||
    /\b(?:monthly(?:\s+spend)?|spend)\s+limits?\b/.test(normalized) ||
    // T248 · Claude CLI 对模型额度（Fable / Opus …）的措辞：「You've reached your Fable limit. Switch to another model, or manage usage
    // credits at claude.ai/settings/usage…」（2026-09-09 poly-weather 任务面实录）。只认「reached/hit your … limit」这一句式——
    // `rate_limit_event` 状态帧文本、`API Error: 429 rate limit exceeded` 仍然不算（负边界不放宽）。
    /\b(?:reached|hit) your (?:\w+ ){0,2}limits?\b/.test(normalized)
  );
}

function rejectionWindow(
  provider: CliUsageProvider,
  message: string,
  now: number,
  /** 被拒进程所属的账号。给了 ⇒ 窗口取这个账号的（快照里没有它的行 ⇒ resetAt 落 null）；null ⇒ 活跃账号。 */
  credAccountId: string | null,
): { series: string; resetAt: number | null } {
  const live = loadLiveUsage(now, liveQuotaSnapshot(), { [provider]: credAccountId });
  if (provider === "gemini") {
    // 说得出是哪一窗（字样，或读数已到 100%）才归到那一窗；说不出 ⇒ 只有系列名、不猜重置时刻
    const g = live.geminiCli;
    if (/\b(?:7d|7[- ]?day|seven[- ]?day|week(?:ly)?)\b/.test(message.toLowerCase()) || (g?.sevenDay.percent ?? 0) >= 100) return { series: "gemini-7d", resetAt: g?.sevenDay.resetAt ?? null };
    if (/\b(?:5h|5[- ]?hour|five[- ]?hour)\b/.test(message.toLowerCase()) || (g?.fiveHour.percent ?? 0) >= 100) return { series: "gemini-5h", resetAt: g?.fiveHour.resetAt ?? null };
    return { series: "gemini", resetAt: null };
  }
  if (provider === "codex") {
    return { series: "codex-7d", resetAt: live.codexCli?.sevenDay.resetAt ?? null };
  }
  const normalized = message.toLowerCase();
  // T248 · Fable 模型限额（「reached your Fable limit」）归到 fable-7d（rollover 行用的就是这个系列名），不能默认落 claude-5h
  if (/\bfable\b/.test(normalized)) {
    return { series: "fable-7d", resetAt: live.claudeFable?.sevenDay.resetAt ?? null };
  }
  // T95 · 月度**展示与推送**已退场，但这条归因线 Ethan 明确裁定保留（2026-08-14 ask）：
  // 它回答的是「这次调用**为什么被拒**」，只落日志、不占额度行，而付费封顶实况正是 100%/true。
  // ⇒ 字符串 "claude-monthly" 在本文件里合法存在，"源码 grep 不到它" 形态的守卫是错的。
  if (/\b(?:monthly|month|spend)\b/.test(normalized)) {
    return { series: "claude-monthly", resetAt: null };
  }
  // 没有 5h 窗的账号（已验证的 Ultra）只可能撞 7d：说不出是哪一窗时也归 7d，不落一个它没有的 5h
  if (/\b(?:7d|7[- ]?day|seven[- ]?day|week(?:ly)?)\b/.test(normalized) || live.claudeCli?.weeklyOnly) {
    return { series: "claude-7d", resetAt: live.claudeCli?.sevenDay.resetAt ?? null };
  }
  return { series: "claude-5h", resetAt: live.claudeCli?.fiveHour.resetAt ?? null };
}

/** 额度拒绝归因与阈值推送共用 live 快照的归属/新鲜度闸。resetAt 读不到时显式落 null，
 *  不从旧 KV 或错误文案猜值；调用方把 project/turn/session 字段随 fields 一并带进来。
 *
 *  **归因到被拒进程自己的账号**：`credAccountId` = 那只进程起进程时钉的账号（cli-session 的 `credAccount`）。切号之后，
 *  切号前起的在途轮还跑在旧账号上；它撞限额时 resetAt 取旧账号的窗口，读不到就落 null，不拿活跃账号的值顶。
 *  行上并排写 `accountId`（被拒进程的账号）与 `activeAccountId`（落行这一刻的活跃账号），两者不同 = 切号前起的旧进程。
 *  调用方不知道进程的账号（接回的进程、codex 会话）⇒ 传 null：窗口按活跃账号取，行上 `accountId` 落 null。 */
/** T127 · 额度拒绝的**消费面**。此前这里只落一条日志、run 失败作废；现在把归因结果原样
 *  交给注册的消费者（orchestrator 的自愈闸）。**判真伪与归因仍然只有这一处**——
 *  消费者拿到的一定是过了 `isCliUsageLimitRejection` 的真额度拒绝，普通 429 / rate_limit_event
 *  连这个函数的门都进不来（负例判据的落点）。 */
export interface UsageLimitEvent {
  provider: CliUsageProvider;
  /** 归因到的额度系列（claude-5h / claude-7d / claude-monthly / fable-7d / codex-7d / gemini-5h / gemini-7d / gemini = 说不出哪一窗）。 */
  series: string;
  /** 归因到的重置时刻（ms）；读不到就是 null —— **不猜值**。属于 `accountId` 那个账号（`accountId` 为 null 时属于活跃账号）。 */
  resetAt: number | null;
  /** 被拒进程起进程时钉的账号；调用方不知道 ⇒ null。消费者据它分辨「撞限额的是不是此刻的活跃账号」。 */
  accountId: string | null;
  /** 调用点带进来的上下文（projectId / sessionId / turn 等，原样透出）。 */
  fields: Record<string, unknown>;
  at: number;
}

let usageLimitSink: ((event: UsageLimitEvent) => void) | null = null;

/** 注册消费者（main.ts 接线；冒烟直接注入）。传 null 摘掉。 */
export function setUsageLimitSink(sink: ((event: UsageLimitEvent) => void) | null): void {
  usageLimitSink = sink;
}

export function logCliUsageLimitRejection(
  provider: CliUsageProvider,
  message: string,
  fields: Record<string, unknown> = {},
  now = Date.now(),
  credAccountId: string | null = null,
): boolean {
  if (!isCliUsageLimitRejection(message)) return false;
  const attribution = rejectionWindow(provider, message, now, credAccountId);
  log.info("CLI usage limit rejection", {
    ...fields,
    provider,
    series: attribution.series,
    resetAt: attribution.resetAt,
    accountId: credAccountId,
    activeAccountId: activeAccountIdOf(provider),
  });
  // T127 · 消费面：交给自愈闸（切账号 / park）。消费者抛错绝不能反噬引擎轮的收尾路径。
  try {
    usageLimitSink?.({ provider, series: attribution.series, resetAt: attribution.resetAt, accountId: credAccountId, fields, at: now });
  } catch (err) {
    log.warn("usage limit sink threw", { err: err instanceof Error ? err.message : String(err) });
  }
  return true;
}

/**
 * Claude 进程失败行的账号归因（对话席的 `chat discussion response failed`、引擎聊天轮的失败行）。
 * `credAccountId` = 失败的那只进程起进程时钉的账号（cli-session 随 Error 带过来）。知道 ⇒ `configDir` 取这个账号的目录，
 * 账号镜像里已经没有它 ⇒ null，不拿活跃账号的目录顶。不知道（null）⇒ `configDir` 是活跃账号的目录。
 */
export function claudeFailureAccountFields(credAccountId: string | null): { accountId: string | null; activeAccountId: string | null; configDir: string | null } {
  const configDir = credAccountId
    ? readClaudeAccounts().accounts.find((a) => a.id === credAccountId)?.configDir ?? null
    : currentClaudeConfigDir();
  return { accountId: credAccountId, activeAccountId: activeAccountIdOf("claude"), configDir };
}

/**
 * 一次额度提醒的**三态**结果（T138）。
 *
 * 从前这里是个布尔，于是「有接收端但这次没送出去」和「压根没有可达接收端」压成同一个 `false`
 * ——而这两件事该做的处置正好相反：前者要重试、要吵；后者重试永远不会成功，吵一次就够了。
 * 现场就是被这个二值化坑的：租户实例既无 APNs 也无 web 订阅 ⇒ 恒 `false` ⇒ 每 60s 一条
 * `will retry`，7 小时 417 条，而那句 "will retry" 是**永远兑现不了的承诺**（AUDIT `10f877ab`）。
 *
 * 判定「有没有可达接收端」必须由推送扇出侧**如实报告**（它知道通道启没启用、有没有注册设备/订阅），
 * **不能**从「连续失败了几次」这类失败现象反推——那会把一个有接收端但持续故障的实例误判成
 * 「没有接收端」，于是真故障被静音。
 */
export type UsagePushDelivery =
  /** 至少送达一个接收端 */
  | "delivered"
  /** 当前没有任何可达接收端（APNs 未启用/无注册设备 且 web-push 零订阅）——重试不会有结果 */
  | "no-receivers"
  /** 有可达接收端，但这一次没送出去——下一 tick 重试 */
  | "failed";

/**
 * 当前**有没有**可达接收端（T138 · grade#1 R3）。
 *
 * 签名里**只有接收端状态、没有任何投递历史**——这是有意的：可达性一旦可以参考"最近失败了几次"，
 * 一个有接收端但持续故障的实例就会被误判成"没人可送"，于是真故障被静音（那正是本 item 要修的
 * 反面）。把它拿出来单独成函数，就是为了让「不看投递结果」这条**在类型上**成立，而不是靠自觉。
 *
 * APNs 侧要求**通道启用且真有注册设备**（`enabled()` 为真但零设备时，APNs 送不到任何人）。
 */
export function hasReachableReceiver(state: { apnsEnabled: boolean; deviceCount: number; webSubCount: number }): boolean {
  const apnsInPlay = state.apnsEnabled && state.deviceCount > 0;
  return apnsInPlay || state.webSubCount > 0;
}

export interface UsagePushNote {
  title: string;
  body: string;
  /** 这次跨档的身份（系列 + 账号 + 档位 + 周期），web 短窗的键。文案不能代替它：标题和正文都不带系列，不同系列读数和周期相同时一字不差。 */
  crossing: string;
}

/**
 * 造额度推送的扇出函数（T138 · grade#1 R3）：只推 `adminIds` 这几个人（Ethan 2026-11-06：只推管理员），可达性也只算他们的设备和订阅。
 * 成员有设备而管理员没有 ⇒ `no-receivers`，不回落给成员。
 *
 * 从 `main.ts` 里搬出来是为了**能被反复驱动**：可达性一旦掺进投递历史（"连续失败几次就当没人"），
 * 有接收端但持续故障的实例就会被静音，而生产里每 60s 才一个 tick，靠真实例根本观察不到第三次。
 * 抽成工厂之后，冒烟可以同一接收端状态连问 8 次，答案必须一次不变。
 *
 * web 的短窗去重留在里面：只防**同一次跨档的重试**重复打扰浏览器（APNs 失败、web 已送达时水位不越档，下一 tick 还会来）。
 * 送达即清：水位越档后这次跨档就结束了，回落后再爬升到同一档是新的一次跨档，必须再推。
 * 「已通知」判定分通道——iOS 通道在场时以 APNs 送达为准（浏览器可能几周没开，push service
 * 收下 201 不等于人看到，不能让一个休眠订阅把水位推过 iOS 侧的暂时失败）。
 */
export function createUsageNotifier(io: {
  /** 收件人。每次投递现取：管理员变了，下一次投递就跟上。 */
  adminIds: () => readonly string[];
  apnsEnabled: () => boolean;
  deviceCount: (userIds: readonly string[]) => number;
  webSubCount: (userIds: readonly string[]) => number;
  sendApns: (userIds: readonly string[], note: UsagePushNote) => Promise<boolean>;
  sendWeb: (userIds: readonly string[], note: UsagePushNote) => Promise<boolean>;
  dedupMs?: number;
  now?: () => number;
}): (note: UsagePushNote) => Promise<UsagePushDelivery> {
  const webSent = new Map<string, number>();
  const dedupMs = io.dedupMs ?? 6 * 3600_000;
  const clock = io.now ?? Date.now;
  return async (note) => {
    const userIds = io.adminIds();
    const deviceCount = io.deviceCount(userIds);
    const apnsEnabled = io.apnsEnabled();
    // 可达性**只**看接收端状态；这一行上下都没有、也不许有任何投递历史
    if (!hasReachableReceiver({ apnsEnabled, deviceCount, webSubCount: io.webSubCount(userIds) })) return "no-receivers";
    const apnsInPlay = apnsEnabled && deviceCount > 0;
    const now = clock();
    for (const [k, at] of webSent) if (now - at > dedupMs) webSent.delete(k);
    // 键带收件人：管理员换了人，新管理员的浏览器没收到过，不能算在旧管理员的送达上。
    const sentKey = `${note.crossing}|${[...userIds].sort().join(",")}`;
    // 短窗里记下的那次 web 是**成功**才记的（下面只有 `if (web)` 才 set）——所以"这轮跳过没发"
    // 不等于"没送到"。review#1 F1：
    // APNs 把最后一个陈旧 token 清掉、退出在场之后，判定会从 `apns` 切成 `apns || web`，
    // 而这时 `web` 因为去重恒为 false ⇒ 一条**已经送达**的通知被判成 failed ⇒ 水位卡住 +
    // 每 60s 一条 WARN，一直到 6 小时去重窗过期。正是本 item 要消灭的那种刷屏。
    const webAlreadySent = webSent.has(sentKey);
    const [apns, web] = await Promise.all([
      io.sendApns(userIds, note),
      webAlreadySent ? Promise.resolve(false) : io.sendWeb(userIds, note),
    ]);
    if (web) webSent.set(sentKey, now);
    const webOk = web || webAlreadySent; // 这一条内容浏览器确实收到过
    const delivered = apnsInPlay ? apns : apns || webOk;
    if (delivered) webSent.delete(sentKey);
    return delivered ? "delivered" : "failed";
  };
}

/**
 * T272 · 水位按（series, 账号）分开存：`usage-push:{series}:{accountId}`。
 *
 * 此前只按 series 存，于是切号时新账号的读数拿去和旧账号的 resetAt 比，被当成「窗口换代」清零；
 * 切回原账号又和刚切走的那个账号比一遍，再清一次 ⇒ 同一周期里已经推过的档**按 0 重推**。
 * 账号 id 和读数是 `loadLiveUsage` 在同一次查表里绑到卡上的（`CliUsageTool.accountId`），不在这里另查
 * 「现在是哪个账号」——派生快照有 60s 缓存，另查会把 A 的读数记到 B 名下。
 * 没有账号 id 的快照（生产里不会出现：卡 available 必然带 id；只有冒烟注入的快照这样）沿用旧的单键。
 */
function usagePushKey(series: string, accountId: string | undefined): string {
  return accountId ? `usage-push:${series}:${accountId}` : `usage-push:${series}`;
}

/** 每个 series 上一次看到的账号（切号判定用；只在账号变了时写盘）。 */
const usagePushAccountKey = (series: string): string => `usage-push-account:${series}`;

/**
 * 升级那一拍的旧键 `usage-push:{series}`：它是「最后写它的那个账号」的水位，但没记是谁。
 * 只有它的 resetAt 和当前账号的窗口是同一周期（60s 容差）才认领给当前账号——升级后第一个 tick
 * 看到的就是写它的那个在用账号，窗口必然对得上；对不上就丢掉。
 * 当前账号已有自己的水位（回滚到 T272 之前再前滚：回滚期间旧代码只写单键，两把键同时在）⇒ 按本周期的有效水位取高：
 * 回滚期间推过的档不再重推；账号那把属于别的周期（有效水位 0）时单键的本周期水位照样胜出。
 * 认领与否旧键都删：留着它，以后第一次露面的别的账号还会拿它去比。
 * 返回这一拍有没有认领（推送行的 markSource 据它写 legacy）。
 */
function adoptLegacyMark(db: UsagePushDeps["db"], series: string, accountId: string, winResetAt: number | null): boolean {
  const legacyKey = usagePushKey(series, undefined);
  const raw = db.kvGet(legacyKey);
  if (raw == null) return false;
  const key = usagePushKey(series, accountId);
  const legacy = effectiveStoredMark(raw, winResetAt);
  const ownRaw = db.kvGet(key);
  const own = ownRaw == null ? null : effectiveStoredMark(ownRaw, winResetAt);
  const legacyInCycle = winResetAt != null && legacy.storedResetAt != null && !legacy.cycleChanged;
  const adopted = legacyInCycle && (own === null || legacy.mark > own.mark);
  if (adopted) db.kvSet(key, raw);
  db.kvDel(legacyKey);
  log.info("usage push legacy mark migrated", {
    series,
    accountId,
    mark: legacy.oldMark,
    resetAt: legacy.storedResetAt,
    adopted,
    ...(own ? { accountMark: own.mark } : {}),
  });
  return adopted;
}

/**
 * 切号留痕：series 上一次的账号和这次不同 ⇒ 记一行 `usage window rollover {kind:"account_switch"}`，
 * 带两边的账号和水位——**即使两边水位都是 0 也记**（切回原账号时旧实现一行都不留）。
 * `oldMark/oldResetAt` 是切走的那个账号的，`mark` 是切到的账号此刻生效的水位（切回 A 时就是 A 推过的那档）。
 * 同一账号的 resetAt 变化不在这里，那是 `kind:"rollover"`。
 */
function noteAccountSwitch(
  db: UsagePushDeps["db"],
  series: string,
  accountId: string,
  now: { mark: number; newResetAt: number | null; pct: number },
): void {
  const pointerKey = usagePushAccountKey(series);
  const fromAccountId = db.kvGet(pointerKey);
  if (fromAccountId === accountId) return;
  db.kvSet(pointerKey, accountId);
  if (!fromAccountId) return; // 头一次记账号（新装 / 升级那一拍）：无从谈切换
  const from = effectiveStoredMark(db.kvGet(usagePushKey(series, fromAccountId)), null);
  log.info("usage window rollover", {
    kind: "account_switch",
    series,
    accountId,
    fromAccountId,
    oldMark: from.oldMark,
    oldResetAt: from.storedResetAt,
    newResetAt: now.newResetAt,
    mark: now.mark,
    pct: now.pct,
  });
}

export interface UsagePushDeps {
  db: Pick<StudioDb, "kvGet" | "kvSet" | "kvDel">;
  /** 标题方括号里的 Space 名（`spaceLabelFor(cfg)`）。 */
  space: string;
  notifyAdmins: (note: UsagePushNote) => Promise<UsagePushDelivery>;
}

/** 单次推送决策轮。从 watcher 里拆出来导出是给冒烟直接驱动序列用的（T58 R3：
 *  真实跨档要花真钱等真月，注入快照是唯一可复跑的形态）——生产路径不变，
 *  watcher 每 60s 拿真快照调它。 */
export async function runUsagePushTick(deps: UsagePushDeps, snap: CliUsageSnapshot, now = Date.now()): Promise<void> {
  for (const series of USAGE_PUSH_SERIES) {
    const tool = series.tool(snap);
    const win = tool?.available ? tool[series.window] : undefined;
    const pct = win?.percent;
    if (!win || pct == null) continue;
    const accountId = tool?.accountId;
    const legacyAdopted = accountId ? adoptLegacyMark(deps.db, series.key, accountId, win.resetAt) : false;
    const kvKey = usagePushKey(series.key, accountId);
    const { mark, storedResetAt, oldMark, cycleChanged, quiet, rebasedFrom, found } = effectiveStoredMark(deps.db.kvGet(kvKey), win.resetAt);
    // 推送行上的水位来源：这一拍从旧单键认领来的 ⇒ legacy；水位键读出了值 ⇒ kv；键不存在或值损坏 ⇒ none（按 0 起算）
    const markSource: "kv" | "legacy" | "none" = !found ? "none" : legacyAdopted ? "legacy" : "kv";
    const nextResetAt = win.resetAt ?? storedResetAt;
    if (accountId) noteAccountSwitch(deps.db, series.key, accountId, { mark, newResetAt: win.resetAt, pct });
    if (cycleChanged && oldMark > 0) {
      log.info("usage window rollover", {
        kind: "rollover",
        series: series.key,
        accountId: accountId ?? null,
        oldMark,
        oldResetAt: storedResetAt,
        newResetAt: win.resetAt,
        // 同一账号的窗口往回挪也按换代处理（Ethan 2026-09-30 ask：kind 只按账号分），带符号的位移让它在日志里一眼可见
        shiftSec: storedResetAt != null && win.resetAt != null ? Math.round((win.resetAt - storedResetAt) / 1000) : null,
        pct,
      });
    }
    const step = usagePushStep(pct, mark);
    // review#1 F1 · **稳态不写盘**：零接收端与"一直失败"都是可以持续几小时的稳态，
    // 而每个 tick 无条件 kvSet 就是每 60s 一次 SQLite 写（每条 series 各一次）——
    // 静音了日志却留着写盘，等于同一笔每分钟开销只砍掉一半。值没变就什么都不做。
    const persist = (m: number, q: number | null = null, r: number | null = null): void => {
      if (m === mark && q === quiet && r === rebasedFrom && nextResetAt === storedResetAt) return;
      deps.db.kvSet(kvKey, JSON.stringify({ mark: m, resetAt: nextResetAt, ...(q === null ? {} : { quiet: q }), ...(r === null ? {} : { rebasedFrom: r }) }));
    };
    if (step.push === null) {
      // 回落 ≥10pp 重定基：水位降到当前档，这一拍不推。留一行，并把重定基之前的最高档记进水位，
      // 下一条 `usage threshold push` 带出来，同一档在同一周期里再推一次时读得出原因。
      const rebased = step.mark < mark;
      const from = rebased ? Math.max(rebasedFrom ?? 0, mark) : rebasedFrom;
      if (rebased) {
        log.info("usage push mark rebased", { series: series.key, accountId: accountId ?? null, fromMark: mark, toMark: step.mark, pct, resetAt: win.resetAt });
      }
      persist(step.mark, null, from);
      continue;
    }
    const outcome = await deps.notifyAdmins({
      title: roomPushTitle(`${series.product} usage`, deps.space),
      body: usagePushBody(pct, win.resetAt, now),
      // 周期按小时取整：60s 内的 resetAt 抖动一般落在同一桶（万一跨桶，只是重试时浏览器多收一条），而 5h 窗口的下一周期一定换桶
      crossing: [series.key, accountId ?? "", step.push, win.resetAt == null ? "" : Math.round(win.resetAt / 3_600_000)].join("|"),
    });
    if (outcome === "delivered") {
      persist(step.mark); // 越档；`quiet` 与 `rebasedFrom` 一并清掉——接收端回来了，下次没接收端时该重新吵一次；重定基的原因已随这一行交代
      // prevMark = 推送前存档里的最高档（周期换代时它是上一周期的，这一档按 0 起算）；storedResetAt 与 newResetAt 并排，
      // 两者差 >60s 即换代。同一档在一个周期里再推一次时，这一行读得出是回落后再越档（rebased）、换代、还是存档没读到（markSource:none）。
      log.info("usage threshold push", {
        series: series.key,
        accountId: accountId ?? null,
        threshold: step.push,
        pct: Math.floor(pct),
        prevMark: oldMark,
        markSource,
        storedResetAt,
        newResetAt: win.resetAt,
        ...(cycleChanged ? { cycleChanged: true } : {}),
        ...(rebasedFrom === null ? {} : { rebased: true, rebasedFrom }),
      });
    } else if (outcome === "no-receivers") {
      // T138 · 零接收端是**稳态**：重试永远不会成功，所以不推、不越档、也不再吵。
      // 水位不越档本身就实现了「接收端出现后补推当前档」——那时 usagePushStep 还会算出同一个档。
      persist(mark, step.push, rebasedFrom);
      if (quiet === step.push) {
        log.debug("usage threshold push still has no receiver", { series: series.key, accountId: accountId ?? null, threshold: step.push });
      } else {
        log.warn("usage threshold push skipped — no reachable receiver", {
          series: series.key,
          accountId: accountId ?? null,
          threshold: step.push,
          pct: Math.floor(pct),
          note: "will push once a device or web-push subscription appears",
        });
      }
    } else {
      // 有接收端、只是这一次没送出去 ⇒ T58 的既有语义原样保留：水位不越档、逐 tick 重试、每次都吵。
      // `quiet` 清空：接收端确实在场，将来真的零接收端时该重新吵一次（rubric R1(d)）。
      persist(mark, null, rebasedFrom);
      log.warn("usage threshold push not delivered — will retry", { series: series.key, accountId: accountId ?? null, threshold: step.push });
    }
  }
}

/** CLI 用量额度阈值推送：每 60s 取快照（与内部缓存 TTL 对齐），逐系列跨
 *  50/60/70/80/85/90/95/100% 时只推 **Space 管理员**的设备（额度是账号级，与项目无关；成员看不到也换不了账号）。
 *  水位存 kv `usage-push:{series}:{accountId}` = {mark, resetAt}（T272：按账号分开存，切号不再清零重推）；
 *  采集失败不推不动水位，下轮重试。
 *  推送**至少送达一台设备**才允许水位越档（review#1：fire-and-forget 会把 APNs 未配置/
 *  临时失败/无设备都当已通知永久跳过）——失败保留旧水位，60s 后自然重试。
 *
 *  **零接收端的水位终态（T138）**：当推送面报告「当前没有任何可达接收端」时——
 *  **不推、不越档、也不刷日志**。同一 (series, 档位, 周期) 只记一条 WARN，其后降 debug；
 *  记账跟着水位存在 kv 的 `quiet` 字段里，接收端一出现（送达**或**投递失败——两者都证明接收端在场）
 *  或周期换代就清掉，于是下次真的零接收端时会重新吵一次。
 *  「接收端出现后补推当前档」**不需要额外分支**：水位既然没越档，接收端回来后的下一个 tick
 *  `usagePushStep` 自然还会算出同一个档并推出去。
 *  之所以不把零接收端当作"已通知"（那样日志和水位都好看），是因为那正是 review#1 否决过的
 *  fire-and-forget：设备/订阅回来以后，那一档就再也补不上了。 */
export function startUsagePushWatcher(deps: UsagePushDeps): void {
  let running = false; // APNs 慢响应时防 tick 重入（重入会双读旧水位重复推送）
  const tick = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      let snap: CliUsageSnapshot;
      try {
        snap = await getCliUsageSnapshot();
      } catch {
        return;
      }
      await runUsagePushTick(deps, snap, Date.now());
    } finally {
      running = false;
    }
  };
  void tick();
  setInterval(() => void tick(), 60_000).unref();
}
