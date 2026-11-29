/**
 * 2026-09-08 · 平台级语音台账（原先在 Studio 里，一台一份；集中到平台后**全平台共用一份**：
 * 同一个人在主站和任意 Space 里说话，花的是同一份额度）。
 *
 * 2026-09-13（Ethan 拍板正式计费口径）—— 三条链各自的上限，一本账：
 *  - **实时通话**：每人每周 **分钟**（缺省 60；ISO 周，周一 00:00 UTC 重置）。美元照记（账面），但封顶按分钟：
 *    一小时可以一次打完（从前每天 1 美元 ≈ 9 分钟，一通稍长的电话就被切）。单条回复的美元仍封顶 `VOICE_CHARGE_CAP_USD`。
 *  - **会议转写**：每人每周 **分钟**（缺省 300 = 5 小时），按录音时长记。
 *  - **单人口述**：每日 **美元** 防爆闸（缺省 1 美元；口述本身几乎免费，这一条只防异常）。
 *
 * 口径：
 *  - 分桶键 = `voiceUserKey()` 给的用户键（平台核过的邮箱优先，A5b-1），不是某一台 Studio 的内部 userId；
 *  - **软上限**：签发 / 转写前 `>= limit` ⇒ 拒（402）；记完账 `>= limit` ⇒ 回 `exceeded`，客户端收尾 —— 跨线的那条照常记；
 *  - 落盘 `data/voice-budget.json`（临时文件 + rename），重启不清零；日桶留 14 天、周桶留 8 周。
 *
 * 2026-10-04 · **签发预留**（通话）。从前通话分钟只靠客户端自己报的 usage 涨，而客户端拿着短期 secret **直连网关** ——
 * 一个从不上报（或少报）的客户端永远停在 0 分钟、永远签得出来。现在签发那一刻就记一枚预留（`holds`），不信任何上报也成立：
 *  - **预留**：每签一枚 secret 预留一整通（`VOICE_SECONDS_CAP`）；「已用 + 在途预留」到本周上限 ⇒ 402（与从前同一条软上限判据）；
 *  - **结算**：那通电话的第一条 usage 回执认领预留并释放差额；记的秒数**不低于签发到这条回执之间的墙钟时间**
 *    （减 `VOICE_SETTLE_ALLOWANCE_SEC` 的建连宽限、封顶一整通）—— 说完 20 分钟再报一个 0 结不掉；
 *  - **到期**：签发后 `VOICE_SECONDS_CAP + VOICE_HOLD_GRACE_SEC` 仍没有任何回执 ⇒ 按整通记账；
 *  - **签发限流**：每个用户键每小时 / 每 24 小时的签发次数、同时在途（未结算）的通话数各有上限 ⇒ 429；
 *  - 预留与签发时刻跟台账落在同一个文件里（可选的顶层格，老版本读它时忽略）：重启不是免费清零。
 * 平台不知道 Studio 给这通电话起的 callId（签发请求里没有），所以「认领」按用户键取**最新一枚在途预留**。
 * 没有预留可认领的回执（本次改动之前签发的通话、迟到的重试）照旧记账，一秒不多。
 *
 * 2026-10-08 · **口述在途预留**（R8-CQ-1）。口述的美元在转写**完成之后**才记，从前过闸只看「已记的」：同一个人并发交 N 段，
 * N 段在第一笔落账之前全部过闸。现在过闸那一刻按音频估一笔在途预留（`reserveDictation`），「已用 + 在途预留」到当日上限 ⇒ 402；
 * 同一个用户键同时在途的口述数封顶（缺省 2）⇒ 429 `dictation_inflight`。转写收口（成功 / 失败）即释放（调用方 `finally`）。
 * 预留只在内存：它只管「此刻在跑的那几发」，进程重启时那几发本来也断了。
 *
 * **朗读**（Assistant 回复的 Read aloud，kind `speech`）：每日 **美元** 闸，与口述分开记（`speechUsd`），上限缺省等于口述那一格
 * （`speechDailyUsd`，可单独配）。合成前按字数估一笔在途预留（`reserveSpeech`，只在内存），「已记 + 在途」到上限 ⇒ 402；成功后按字数记实账。
 *
 * 2026-10-30 自节点 review#2 · **unlimited**（`ai.vercel_gateway.unlimited`，自节点无档位、无上限）：三条用量额度不封顶（402 一律不出），
 * 账照记（快照里的用量照常涨）；签发频率 / 在途通话数 / 在途口述数（429）与到期整通记账照旧 —— 它们防的是滥用与漏报，不是额度。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { createHash, randomBytes } from "node:crypto";

/** 缺省每人每天 1 美元（Ethan 2026-09-08）；2026-09-13 起只对口述生效。`ai.vercel_gateway.voice_daily_budget_usd` 可覆盖。 */
export const VOICE_DAILY_BUDGET_USD_DEFAULT = 1;
/** 单条回复的记账上限（美元）：客户端上报的折算值再离谱也不许一次记穿台账。 */
export const VOICE_CHARGE_CAP_USD = 5;
/** 每人每周通话分钟（Ethan 2026-09-13：普通 / Pro 都是 1 小时）；`ai.vercel_gateway.voice_weekly_call_minutes` 可覆盖。
 *  **与 relay `plan.ts PLAN_DEFAULTS.*.callMinutesPerWeek` 同值**（smoke:voice-platform 对拍）。 */
export const VOICE_WEEKLY_CALL_MINUTES_DEFAULT = 60;
/** 每人每周会议转写分钟（5 小时）；`ai.vercel_gateway.voice_weekly_meeting_minutes` 可覆盖。与 relay 档位表同值。 */
export const VOICE_WEEKLY_MEETING_MINUTES_DEFAULT = 300;
/** 通话单条秒数记账上限：一帧报再多也不许超过一通网关会话的硬上限（25 分钟）。 */
export const VOICE_SECONDS_CAP = 25 * 60;
/** 会议转写单条秒数上限：一场录音最长按一天算（Studio 侧另有每场硬上限）。 */
export const VOICE_MEETING_SECONDS_CAP = 24 * 3600;
/** 预留到期的宽限（秒）：secret 最长 300 s 之内才建连（网关硬上限），再留 60 s 给收尾回执在途。
 *  到期 = 签发 + `VOICE_SECONDS_CAP` + 这个数；诚实客户端的第一条回执远早于它（第一句回复说完就报）。 */
export const VOICE_HOLD_GRACE_SEC = 360;
/** 结算下限里扣掉的建连宽限（秒）：签发 → 设备拿到 secret → 开麦 → 建连，这段不是通话时间。
 *  有了它，诚实通话记的秒数与从前逐秒相同；撒谎的客户端每次签发最多白得这 30 s。 */
export const VOICE_SETTLE_ALLOWANCE_SEC = 30;
/** 每个用户键每小时签发上限。额度按时长（每周分钟 + 签发预留），次数上限只作防滥用兜底：平台看不到网关上的真实时长，
 *  签了就报 0 秒的客户端每次最多白用一整通，它给这种情况封顶。2026-10-29 Ethan：放宽到正常用碰不到（反复试打、掉线重拨都不该撞上）；
 *  30 = 一小时 15 通都带一次自动重拨。`ai.vercel_gateway.voice_issue_per_hour` 可覆盖。 */
export const VOICE_ISSUE_PER_HOUR_DEFAULT = 30;
/** 每个用户键每 24 小时（滑动窗口）签发上限（同上，放宽到正常用碰不到）；`ai.vercel_gateway.voice_issue_per_day` 可覆盖。 */
export const VOICE_ISSUE_PER_DAY_DEFAULT = 100;
/** 同时在途（已签发、还没有任何回执）的通话数上限；`ai.vercel_gateway.voice_max_unsettled_calls` 可覆盖。
 *  缺省 3 = 缺省每周 60 分钟本来就只放得下的预留数（3 × 25 min ≥ 60 min）；周上限调大时由它兜住并发。 */
export const VOICE_MAX_UNSETTLED_CALLS_DEFAULT = 3;
/** 2026-10-08 · 每个用户键同时在途（已过闸、还没转完）的口述数上限（R8-CQ-1）。口述是「按住说一句」，正常人手上最多一段在转、
 *  一段刚松手；`VoiceBudgetLimits.maxInflightDictation` 可覆盖。 */
export const VOICE_MAX_INFLIGHT_DICTATION_DEFAULT = 2;
/** 2026-10-30 自节点 review#2 · `unlimited`（`ai.vercel_gateway.unlimited`）时快照里报的上限：额度闸本身由 `unlimited` 直接放行，
 *  这两个数只给线上形状用 —— Studio 的快照解析要求有限数字（JSON 没有 Infinity），HUD 的「本周还剩」按它算。远超一周能用完的量。 */
export const VOICE_UNLIMITED_USD = 1_000_000;
export const VOICE_UNLIMITED_MINUTES = 1_000_000;
/** 一枚口述在途预留最长留多久：转写总时限 75 s（`TRANSCRIBE_DEADLINE_MS`），远超它还没释放 = 调用方漏了收口，按过期作废，不让一次泄漏永久占格。 */
const DICTATION_HOLD_MAX_MS = 5 * 60_000;
/** 被口述在途上限拒时建议多久再试（口述常规 3–4 s 就回）。 */
const DICTATION_RETRY_HINT_MS = 5_000;

export type VoiceUsageKind = "call" | "dictation" | "meeting" | "speech";
export const VOICE_USAGE_KINDS: readonly VoiceUsageKind[] = ["call", "dictation", "meeting", "speech"];

interface WeekBucket {
  callSec: number;
  meetingSec: number;
  callUsd: number;
}

interface LedgerFile {
  version: 3;
  /** day → userKey → 累计：`usd` = 当日全部美元（账面）、`dictationUsd` = 其中口述那部分 —— **口述闸只读它**（AUDIT bdfcb7e8 #1：通话美元从前也进这个闸，一通 10 分钟电话就让人当天口述 402） */
  days: Record<string, Record<string, { usd: number; responses: number; dictationUsd?: number; speechUsd?: number }>>;
  /** weekStart(YYYY-MM-DD, 周一 UTC) → userKey → 周桶 */
  weeks: Record<string, Record<string, WeekBucket>>;
  /** Hash(verified tenant, userKey, callId) → committed usage IDs and cumulative seconds. */
  callReceipts: Record<string, CallReceipt>;
  /** 2026-10-04 · 签发预留：holdId → 预留。老文件没有这一格 ⇒ 没有在途预留。 */
  holds: Record<string, CallHold>;
  /** userKey → 最近 24 小时的签发时刻（毫秒，升序）—— 每小时 / 每天签发上限的依据。 */
  issues: Record<string, number[]>;
}

/** 一枚签发预留。`chargedAt` 在场 = 到期已按整通记过账，留着等迟到的回执来认领（认领后不再多记），`HOLD_STUB_MS` 后清掉。 */
interface CallHold {
  userKey: string;
  tenant: string;
  issuedAt: number;
  chargedAt?: number;
}

interface CallReceipt {
  createdAt: number;
  elapsedSec: number;
  usageIds: string[];
}

const KEEP_DAYS = 14;
const KEEP_WEEKS = 8;
const WEEK_MS = 7 * 24 * 3600_000;
const HOUR_MS = 3600_000;
const DAY_MS = 24 * HOUR_MS;
const HOLD_MS = (VOICE_SECONDS_CAP + VOICE_HOLD_GRACE_SEC) * 1000;
/** 到期已记账的预留留多久等迟到回执（客户端出箱会在通话结束后继续重试）。 */
const HOLD_STUB_MS = 7 * DAY_MS;
/** Replay protection lasts eight weeks from first acceptance, like the weekly ledger retention.
 * Clients must expire their retry queues sooner. Capacity rejects new receipts instead of
 * evicting protected entries and allowing a retry to charge twice. */
export const VOICE_USAGE_RECEIPT_TTL_MS = KEEP_WEEKS * WEEK_MS;
const VOICE_USAGE_RECEIPT_CALLS_MAX = 10_000;
const VOICE_USAGE_RECEIPT_IDS_MAX = 512;

export class VoiceUsageReplayError extends Error {
  constructor(readonly status: 400 | 503, readonly code: string, message: string) {
    super(message);
    this.name = "VoiceUsageReplayError";
  }
}

export type VoiceRateLimitName = "issue_per_hour" | "issue_per_day" | "unsettled_calls" | "dictation_inflight";

/** 一枚预留到期（签发后一直没有回执）。`chargedSec` = 这次记进周桶的秒数（`chargeUnsettledCalls` 关着时是 0）。 */
export interface VoiceHoldExpiry {
  tenant: string;
  /** holdId 的前 8 位（够对日志，不够拿去做别的） */
  hold: string;
  issuedAt: number;
  chargedSec: number;
  callSec: number;
  callLimitSec: number;
}

const aboutIn = (sec: number): string => (sec >= 7200 ? `${Math.ceil(sec / 3600)} h` : `${Math.max(1, Math.ceil(sec / 60))} min`);

/** 签发被限流（429 `voice_rate_limit`）：`limit` 说是哪一条、`resetsAt`（毫秒）说什么时候能再签一枚。措辞由 Studio 原样端给用户。 */
export class VoiceRateLimitError extends Error {
  readonly retryAfterSec: number;
  constructor(
    readonly limit: VoiceRateLimitName,
    readonly max: number,
    readonly used: number,
    readonly resetsAt: number,
    now: number,
  ) {
    const retryAfterSec = Math.max(1, Math.ceil((resetsAt - now) / 1000));
    super(
      limit === "dictation_inflight"
        ? `${used} of your recordings are still being transcribed (limit ${max} at a time). Your recording is kept — try again when one of them finishes.`
        : limit === "unsettled_calls"
          ? `${used} earlier calls have not reported back yet (limit ${max}). You can start another when one of them ends, or in about ${aboutIn(retryAfterSec)}.`
          : `Too many calls started in the last ${limit === "issue_per_hour" ? "hour" : "24 hours"} (${used} of ${max}). You can start another in about ${aboutIn(retryAfterSec)}.`,
    );
    this.name = "VoiceRateLimitError";
    this.retryAfterSec = retryAfterSec;
  }
}

/** UTC 日键。 */
export function voiceBudgetDayKey(now: number = Date.now()): string {
  return new Date(now).toISOString().slice(0, 10);
}

/** 本周起点（周一 00:00 UTC）的毫秒时间戳。 */
export function voiceWeekStart(now: number = Date.now()): number {
  const d = new Date(now);
  const dow = (d.getUTCDay() + 6) % 7; // 周一 = 0
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - dow);
}

/** 周桶键（周一的 UTC 日期）。 */
export function voiceBudgetWeekKey(now: number = Date.now()): string {
  return new Date(voiceWeekStart(now)).toISOString().slice(0, 10);
}

/** 下一次重置时刻（下周一 00:00 UTC，毫秒）。 */
export function voiceWeekResetAt(now: number = Date.now()): number {
  return voiceWeekStart(now) + WEEK_MS;
}

export interface VoiceWeekSnapshot {
  callSec: number;
  callLimitSec: number;
  meetingSec: number;
  meetingLimitSec: number;
  resetsAt: number;
  /** 2026-10-04 · 在途预留的秒数（已签发、还没有回执的通话各占一整通）；没有预留时这一格缺席。不计入 `callSec`。 */
  reservedSec?: number;
}

export interface VoiceBudgetSnapshot {
  /** 每日美元闸（口述） */
  limitUsd: number;
  /** 当日全部美元（账面：通话 + 口述） */
  spentUsd: number;
  /** 当日口述美元 —— 口述闸只读这一格（AUDIT bdfcb7e8 #1） */
  dictationUsd: number;
  /** 2026-10-08 · 在途口述预留的美元估值（已过闸、还没转完的那几段）；没有在途时这一格缺席。不计入 `dictationUsd` / `exceeded`。 */
  dictationHeldUsd?: number;
  /** 所查那条链的额度已到 */
  exceeded: boolean;
  week: VoiceWeekSnapshot;
  /** 2026-10-30 自节点 review#2 · 用量额度不封顶（上限格是 `VOICE_UNLIMITED_*` 占位）；有上限时这一格缺席。 */
  unlimited?: true;
  /** 朗读：当日已记的美元与每日上限。只在 `kind = "speech"` 的快照里出现。 */
  speechUsd?: number;
  speechLimitUsd?: number;
}

export interface VoiceBudgetLimits {
  dailyUsd?: number;
  callMinutesPerWeek?: number;
  meetingMinutesPerWeek?: number;
  /** 2026-10-04 · 签发限流三格（缺省见 `VOICE_ISSUE_PER_HOUR_DEFAULT` 等）；坏值回缺省。 */
  issuePerHour?: number;
  issuePerDay?: number;
  maxUnsettledCalls?: number;
  /** 到期仍无回执的预留是否按整通记账（缺省 true）。false = 只记一行 WARN 就放掉 —— 仅供旧客户端还没换完的过渡期用，
   *  那时「从不上报」只剩签发限流兜着。 */
  chargeUnsettledCalls?: boolean;
  /** 2026-10-08 · 每个用户键同时在途的口述数（缺省 `VOICE_MAX_INFLIGHT_DICTATION_DEFAULT`）；坏值回缺省。 */
  maxInflightDictation?: number;
  /** 朗读的每日美元上限（缺省 = `dailyUsd` 那一格，即口述的上限）；`unlimited` 时忽略。 */
  speechDailyUsd?: number;
  /** 2026-10-30 自节点 review#2 · true = 三条用量额度（`dailyUsd` / `callMinutesPerWeek` / `meetingMinutesPerWeek`）不封顶、那三格被忽略；
   *  签发频率、在途通话 / 口述数、到期整通记账照旧（防滥用与防漏报不是额度）。自节点用（无档位、无上限）。 */
  unlimited?: boolean;
}

/** 一枚口述在途预留（只在内存）。 */
interface DictationHold {
  userKey: string;
  usd: number;
  at: number;
}

export interface VoiceUsage {
  usd?: number;
  kind?: VoiceUsageKind;
  seconds?: number;
}

/** These three fields are one complete receipt identity; seconds is derived from elapsedSec. */
export interface VoiceCallUsage {
  callId: string;
  usageId: string;
  elapsedSec: number;
  usd?: number;
}

const positive = (v: number | undefined, fallback: number): number => (v !== undefined && Number.isFinite(v) && v > 0 ? v : fallback);
const recordOf = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const nonnegativeNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;

export class VoiceBudgetLedger {
  /** 2026-10-30 自节点 review#2 · 用量额度不封顶（见 `VoiceBudgetLimits.unlimited`）。 */
  readonly unlimited: boolean;
  readonly limitUsd: number;
  /** 朗读的每日美元上限。 */
  readonly speechLimitUsd: number;
  readonly callLimitSec: number;
  readonly meetingLimitSec: number;
  readonly issuePerHour: number;
  readonly issuePerDay: number;
  readonly maxUnsettledCalls: number;
  readonly maxInflightDictation: number;
  private readonly chargeUnsettledCalls: boolean;
  /** 口述在途预留：holdId → 预留（不落盘，见头注 2026-10-08）。 */
  private readonly dictationHolds = new Map<string, DictationHold>();
  /** 朗读在途预留：holdId → 预留（同口述，只在内存；形状相同）。 */
  private readonly speechHolds = new Map<string, DictationHold>();
  private data: LedgerFile;
  private replayAvailable = true;
  /** 到期清扫的回报口。台账自己不写日志（这个模块被冒烟直接 import，不该连带起一套日志文件）；`VoicePlatform` 接上后记 WARN。 */
  onHoldExpired: ((event: VoiceHoldExpiry) => void) | null = null;

  /** 第二参可以是老形状的每日美元数（冒烟 / 旧调用），或三格上限。 */
  constructor(
    private readonly file: string,
    limits?: number | VoiceBudgetLimits,
    private readonly now: () => number = () => Date.now(),
  ) {
    const l: VoiceBudgetLimits = typeof limits === "number" ? { dailyUsd: limits } : (limits ?? {});
    this.unlimited = l.unlimited === true;
    this.limitUsd = this.unlimited ? VOICE_UNLIMITED_USD : positive(l.dailyUsd, VOICE_DAILY_BUDGET_USD_DEFAULT);
    this.speechLimitUsd = this.unlimited ? VOICE_UNLIMITED_USD : positive(l.speechDailyUsd, this.limitUsd);
    this.callLimitSec = this.unlimited ? VOICE_UNLIMITED_MINUTES * 60 : Math.round(positive(l.callMinutesPerWeek, VOICE_WEEKLY_CALL_MINUTES_DEFAULT) * 60);
    this.meetingLimitSec = this.unlimited ? VOICE_UNLIMITED_MINUTES * 60 : Math.round(positive(l.meetingMinutesPerWeek, VOICE_WEEKLY_MEETING_MINUTES_DEFAULT) * 60);
    this.issuePerHour = Math.floor(positive(l.issuePerHour, VOICE_ISSUE_PER_HOUR_DEFAULT)) || 1;
    this.issuePerDay = Math.floor(positive(l.issuePerDay, VOICE_ISSUE_PER_DAY_DEFAULT)) || 1;
    this.maxUnsettledCalls = Math.floor(positive(l.maxUnsettledCalls, VOICE_MAX_UNSETTLED_CALLS_DEFAULT)) || 1;
    this.maxInflightDictation = Math.floor(positive(l.maxInflightDictation, VOICE_MAX_INFLIGHT_DICTATION_DEFAULT)) || 1;
    this.chargeUnsettledCalls = l.chargeUnsettledCalls !== false;
    this.data = this.load();
  }

  private load(): LedgerFile {
    try {
      if (!existsSync(this.file)) return { version: 3, days: {}, weeks: {}, callReceipts: {}, holds: {}, issues: {} };
      const parsed: unknown = JSON.parse(readFileSync(this.file, "utf-8"));
      if (!recordOf(parsed) || ![1, 2, 3].includes(parsed["version"] as number)) throw new Error("unsupported voice ledger version");
      const days = parsed["days"];
      // v1 文件没有 weeks：周桶从零起（老台账只有美元，本周分钟本来就没记过）
      const weeks = parsed["version"] === 1 && parsed["weeks"] === undefined ? {} : parsed["weeks"];
      if (!recordOf(days) || Object.values(days).some((day) => !recordOf(day) || Object.values(day).some((bucket) =>
        !recordOf(bucket) || !nonnegativeNumber(bucket["usd"]) || !Number.isInteger(bucket["responses"]) || (bucket["responses"] as number) < 0 ||
        (bucket["dictationUsd"] !== undefined && !nonnegativeNumber(bucket["dictationUsd"])) ||
        (bucket["speechUsd"] !== undefined && !nonnegativeNumber(bucket["speechUsd"])))) ||
        !recordOf(weeks) || Object.values(weeks).some((week) => !recordOf(week) || Object.values(week).some((bucket) =>
          !recordOf(bucket) || !nonnegativeNumber(bucket["callSec"]) || !nonnegativeNumber(bucket["meetingSec"]) || !nonnegativeNumber(bucket["callUsd"])))) {
        throw new Error("invalid voice budget buckets");
      }
      // Only v1/v2 predate receipts. A missing v3 bucket cannot mean "never charged".
      const callReceipts = parsed["version"] !== 3 && parsed["callReceipts"] === undefined ? {} : parsed["callReceipts"];
      if (!recordOf(callReceipts) || Object.keys(callReceipts).length > VOICE_USAGE_RECEIPT_CALLS_MAX || Object.entries(callReceipts).some(([key, receipt]) =>
        !/^[a-f0-9]{64}$/.test(key) || !recordOf(receipt) || !nonnegativeNumber(receipt["createdAt"]) || !nonnegativeNumber(receipt["elapsedSec"]) || receipt["elapsedSec"] > VOICE_SECONDS_CAP ||
        !Array.isArray(receipt["usageIds"]) || receipt["usageIds"].length > VOICE_USAGE_RECEIPT_IDS_MAX || receipt["usageIds"].some((id) => typeof id !== "string" || !id.trim() || id.length > 200))) {
        throw new Error("invalid voice usage receipts");
      }
      // 预留 / 签发时刻两格是 2026-10-04 加的：缺席 = 空；在场就必须形状对（坏了与别的格一样从零起）
      const holds = parsed["holds"] ?? {};
      const issues = parsed["issues"] ?? {};
      if (!recordOf(holds) || Object.values(holds).some((hold) =>
        !recordOf(hold) || typeof hold["userKey"] !== "string" || typeof hold["tenant"] !== "string" || !nonnegativeNumber(hold["issuedAt"]) ||
        (hold["chargedAt"] !== undefined && !nonnegativeNumber(hold["chargedAt"]))) ||
        !recordOf(issues) || Object.values(issues).some((list) => !Array.isArray(list) || list.some((at) => !nonnegativeNumber(at)))) {
        throw new Error("invalid voice call holds");
      }
      return { version: 3, days, weeks, callReceipts, holds, issues } as LedgerFile;
    } catch {
      // 坏文件不拖死启动：从零开始（最坏是今天多花一点，不会少记后面的）
      // Reliable retries cannot interpret missing/corrupt receipts as never charged.
      this.replayAvailable = false;
      return { version: 3, days: {}, weeks: {}, callReceipts: {}, holds: {}, issues: {} };
    }
  }

  private save(data = this.data, strict = false): void {
    // Legacy callers may still use in-memory limits after a failed load, but must
    // not replace unknown receipts and turn the next restart into a false success.
    if (!this.replayAvailable) {
      if (strict) throw new VoiceUsageReplayError(503, "voice_usage_unavailable", "Voice usage receipts are unavailable. Restore the ledger before retrying.");
      return;
    }
    const dayKeys = Object.keys(data.days).sort();
    for (const k of dayKeys.slice(0, Math.max(0, dayKeys.length - KEEP_DAYS))) delete data.days[k];
    const weekKeys = Object.keys(data.weeks).sort();
    for (const k of weekKeys.slice(0, Math.max(0, weekKeys.length - KEEP_WEEKS))) delete data.weeks[k];
    for (const [key, receipt] of Object.entries(data.callReceipts)) {
      if (this.now() - receipt.createdAt >= VOICE_USAGE_RECEIPT_TTL_MS) delete data.callReceipts[key];
    }
    for (const [id, hold] of Object.entries(data.holds)) {
      if (hold.chargedAt !== undefined && this.now() - hold.chargedAt >= HOLD_STUB_MS) delete data.holds[id];
    }
    for (const [userKey, list] of Object.entries(data.issues)) {
      const kept = list.filter((at) => this.now() - at < DAY_MS);
      if (kept.length) data.issues[userKey] = kept;
      else delete data.issues[userKey];
    }
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp-${process.pid}`;
      writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf-8", ...(strict ? { flush: true } : {}) });
      renameSync(tmp, this.file);
    } catch {
      if (strict) throw new VoiceUsageReplayError(503, "voice_usage_unavailable", "Voice usage could not be saved. Retry the same usage ID.");
      /* 落盘失败只影响重启后的记忆；内存态照常封顶 */
    }
  }

  spent(userKey: string): number {
    return this.data.days[voiceBudgetDayKey(this.now())]?.[userKey]?.usd ?? 0;
  }

  /** 当日口述美元（口述闸的唯一判据；v2 之前的记录没有这一格 ⇒ 0）。 */
  dictationSpent(userKey: string): number {
    return this.data.days[voiceBudgetDayKey(this.now())]?.[userKey]?.dictationUsd ?? 0;
  }

  /** 当日朗读美元（朗读闸的唯一判据；没有这一格 ⇒ 0）。 */
  speechSpent(userKey: string): number {
    return this.data.days[voiceBudgetDayKey(this.now())]?.[userKey]?.speechUsd ?? 0;
  }

  private weekBucket(userKey: string, create: false): WeekBucket | undefined;
  private weekBucket(userKey: string, create: true): WeekBucket;
  private weekBucket(userKey: string, create: boolean): WeekBucket | undefined {
    const key = voiceBudgetWeekKey(this.now());
    if (!create) return this.data.weeks[key]?.[userKey];
    const bucket = (this.data.weeks[key] ??= {});
    return (bucket[userKey] ??= { callSec: 0, meetingSec: 0, callUsd: 0 });
  }

  week(userKey: string): VoiceWeekSnapshot {
    this.sweepHolds();
    const b = this.weekBucket(userKey, false);
    const reservedSec = this.openHolds(this.data, userKey).length * VOICE_SECONDS_CAP;
    return { callSec: b?.callSec ?? 0, callLimitSec: this.callLimitSec, meetingSec: b?.meetingSec ?? 0, meetingLimitSec: this.meetingLimitSec, resetsAt: voiceWeekResetAt(this.now()), ...(reservedSec > 0 ? { reservedSec } : {}) };
  }

  /** 该用户在途（还没有回执、也没到期记账）的预留，按签发时刻升序。 */
  private openHolds(data: LedgerFile, userKey: string): Array<[string, CallHold]> {
    return Object.entries(data.holds).filter(([, hold]) => hold.userKey === userKey && hold.chargedAt === undefined).sort((a, b) => a[1].issuedAt - b[1].issuedAt);
  }

  /**
   * 到期清扫（惰性：每个读写入口先走一遍）：签发后 `HOLD_MS` 仍没有任何回执的预留按整通记账，记在**到期那一刻**所在的周
   * （与清扫何时发生无关，进程停了几天再起也记到同一周），然后留一枚存根等迟到的回执认领。有改动才落盘。
   */
  private sweepHolds(now: number = this.now()): void {
    let dirty = false;
    for (const [id, hold] of Object.entries(this.data.holds)) {
      if (hold.chargedAt !== undefined || now < hold.issuedAt + HOLD_MS) continue;
      dirty = true;
      const week = (this.data.weeks[voiceBudgetWeekKey(hold.issuedAt + HOLD_MS)] ??= {});
      if (!this.chargeUnsettledCalls) {
        delete this.data.holds[id];
        this.onHoldExpired?.({ tenant: hold.tenant, hold: id.slice(0, 8), issuedAt: hold.issuedAt, chargedSec: 0, callSec: week[hold.userKey]?.callSec ?? 0, callLimitSec: this.callLimitSec });
        continue;
      }
      const bucket = (week[hold.userKey] ??= { callSec: 0, meetingSec: 0, callUsd: 0 });
      bucket.callSec += VOICE_SECONDS_CAP;
      hold.chargedAt = now;
      this.onHoldExpired?.({ tenant: hold.tenant, hold: id.slice(0, 8), issuedAt: hold.issuedAt, chargedSec: VOICE_SECONDS_CAP, callSec: bucket.callSec, callLimitSec: this.callLimitSec });
    }
    if (dirty) this.save();
  }

  /** 结算下限：签发到此刻的墙钟秒数，扣建连宽限、封顶一整通。 */
  private settleFloor(hold: CallHold, now: number): number {
    return Math.min(VOICE_SECONDS_CAP, Math.max(0, Math.round((now - hold.issuedAt) / 1000) - VOICE_SETTLE_ALLOWANCE_SEC));
  }

  /**
   * 签发前的预留。顺序：每小时 / 每 24 小时签发次数 → 在途通话数（这三条 ⇒ `VoiceRateLimitError` → 429）→
   * 「已用 + 在途预留」到本周上限 ⇒ 回 null（调用方按 402 拒）。通过 ⇒ 记一枚预留 + 一个签发时刻并落盘，回 holdId。
   * 身份来自委托凭据，不来自请求体。
   */
  reserveCall(identity: { tenant: string; userKey: string }): string | null {
    const now = this.now();
    this.sweepHolds(now);
    const { userKey } = identity;
    const issued = (this.data.issues[userKey] ?? []).filter((at) => now - at < DAY_MS);
    const lastHour = issued.filter((at) => now - at < HOUR_MS);
    if (lastHour.length >= this.issuePerHour) throw new VoiceRateLimitError("issue_per_hour", this.issuePerHour, lastHour.length, lastHour[lastHour.length - this.issuePerHour]! + HOUR_MS, now);
    if (issued.length >= this.issuePerDay) throw new VoiceRateLimitError("issue_per_day", this.issuePerDay, issued.length, issued[issued.length - this.issuePerDay]! + DAY_MS, now);
    const open = this.openHolds(this.data, userKey);
    if (open.length >= this.maxUnsettledCalls) throw new VoiceRateLimitError("unsettled_calls", this.maxUnsettledCalls, open.length, open[open.length - this.maxUnsettledCalls]![1].issuedAt + HOLD_MS, now);
    if (!this.unlimited && (this.weekBucket(userKey, false)?.callSec ?? 0) + open.length * VOICE_SECONDS_CAP >= this.callLimitSec) return null;
    const id = randomBytes(12).toString("hex");
    this.data.holds[id] = { userKey, tenant: identity.tenant, issuedAt: now };
    this.data.issues[userKey] = [...issued, now];
    this.save();
    return id;
  }

  /** 网关没签出来 ⇒ 撤掉这枚预留和它那一次签发计数（没有 secret 流出去，就没有通话可打）。 */
  releaseCall(holdId: string): void {
    const hold = this.data.holds[holdId];
    if (!hold || hold.chargedAt !== undefined) return;
    delete this.data.holds[holdId];
    const list = this.data.issues[hold.userKey];
    const at = list?.lastIndexOf(hold.issuedAt) ?? -1;
    if (list && at >= 0) list.splice(at, 1);
    this.save();
  }

  /** 该用户键此刻在途的口述预留（顺手清掉超过 `DICTATION_HOLD_MAX_MS` 的泄漏预留），按过闸时刻升序。 */
  private openDictations(userKey: string, now: number = this.now()): DictationHold[] {
    const open: DictationHold[] = [];
    for (const [id, hold] of this.dictationHolds) {
      if (now - hold.at > DICTATION_HOLD_MAX_MS) this.dictationHolds.delete(id);
      else if (hold.userKey === userKey) open.push(hold);
    }
    return open.sort((a, b) => a.at - b.at);
  }

  /** 在途口述预留的美元合计。 */
  dictationHeldUsd(userKey: string): number {
    return this.openDictations(userKey).reduce((sum, hold) => sum + hold.usd, 0);
  }

  /** 口述闸（含在途预留）：「当日已记 + 在途预留」到上限（软上限：`>=`）。`exceededFor("dictation")` 只看已记的，回给客户端的快照语义不变。 */
  dictationBlocked(userKey: string): boolean {
    if (this.unlimited) return false;
    return this.dictationSpent(userKey) + this.dictationHeldUsd(userKey) >= this.limitUsd;
  }

  /**
   * 口述过闸的在途预留（R8-CQ-1，与 `reserveCall` 同构、同步完成，单线程下「查 + 占」不可被插队）。顺序：
   * 在途口述数到上限 ⇒ `VoiceRateLimitError("dictation_inflight")` → 429；「当日已记 + 在途预留」到上限 ⇒ 回 null（调用方按 402 拒）；
   * 通过 ⇒ 记一枚预留（`estUsd` = 按音频估的这一段成本）回 holdId。调用方**必须**在转写收口时 `releaseDictation`（`finally`）。
   */
  reserveDictation(userKey: string, estUsd: number): string | null {
    const now = this.now();
    const open = this.openDictations(userKey, now);
    if (open.length >= this.maxInflightDictation) throw new VoiceRateLimitError("dictation_inflight", this.maxInflightDictation, open.length, now + DICTATION_RETRY_HINT_MS, now);
    const held = open.reduce((sum, hold) => sum + hold.usd, 0);
    if (!this.unlimited && this.dictationSpent(userKey) + held >= this.limitUsd) return null;
    const id = randomBytes(12).toString("hex");
    this.dictationHolds.set(id, { userKey, usd: Number.isFinite(estUsd) && estUsd > 0 ? estUsd : 0, at: now });
    return id;
  }

  /** 转写收口（成功已由 `charge` 记了实账、失败没记账）⇒ 撤掉这枚在途预留。重复撤 / 未知 id 无副作用。 */
  releaseDictation(holdId: string): void {
    this.dictationHolds.delete(holdId);
  }

  /** 该用户键此刻在途的朗读预留美元合计（顺手清掉超过 `DICTATION_HOLD_MAX_MS` 的泄漏预留）。 */
  speechHeldUsd(userKey: string, now: number = this.now()): number {
    let sum = 0;
    for (const [id, hold] of this.speechHolds) {
      if (now - hold.at > DICTATION_HOLD_MAX_MS) this.speechHolds.delete(id);
      else if (hold.userKey === userKey) sum += hold.usd;
    }
    return sum;
  }

  /**
   * 朗读合成前的在途预留（同步完成，单线程下「查 + 占」不可被插队）：「当日已记 + 在途预留」到上限 ⇒ 回 null（调用方按 402 拒）；
   * 通过 ⇒ 记一枚预留（`estUsd` = 按字数估的这一段成本）回 holdId。调用方**必须**在合成收口时 `releaseSpeech`（`finally`）。
   */
  reserveSpeech(userKey: string, estUsd: number): string | null {
    const now = this.now();
    if (!this.unlimited && this.speechSpent(userKey) + this.speechHeldUsd(userKey, now) >= this.speechLimitUsd) return null;
    const id = randomBytes(12).toString("hex");
    this.speechHolds.set(id, { userKey, usd: Number.isFinite(estUsd) && estUsd > 0 ? estUsd : 0, at: now });
    return id;
  }

  /** 合成收口 ⇒ 撤掉这枚在途预留。重复撤 / 未知 id 无副作用。 */
  releaseSpeech(holdId: string): void {
    this.speechHolds.delete(holdId);
  }

  /** 那条链的额度是否已到（软上限：`>=`）。 */
  exceededFor(userKey: string, kind: VoiceUsageKind): boolean {
    if (this.unlimited) return false;
    if (kind === "dictation") return this.dictationSpent(userKey) >= this.limitUsd;
    if (kind === "speech") return this.speechSpent(userKey) >= this.speechLimitUsd;
    const w = this.week(userKey);
    return kind === "meeting" ? w.meetingSec >= w.meetingLimitSec : w.callSec >= w.callLimitSec;
  }

  snapshot(userKey: string, kind: VoiceUsageKind = "call"): VoiceBudgetSnapshot {
    const heldUsd = this.dictationHeldUsd(userKey);
    return {
      limitUsd: this.limitUsd,
      spentUsd: this.spent(userKey),
      dictationUsd: this.dictationSpent(userKey),
      ...(heldUsd > 0 ? { dictationHeldUsd: heldUsd } : {}),
      exceeded: this.exceededFor(userKey, kind),
      week: this.week(userKey),
      ...(this.unlimited ? { unlimited: true as const } : {}),
      ...(kind === "speech" ? { speechUsd: this.speechSpent(userKey), speechLimitUsd: this.speechLimitUsd } : {}),
    };
  }

  /** Commit cost, cumulative seconds and receipt together. No memory mutation becomes visible
   * before the atomic file replacement succeeds, so a failed save is safe to retry. The caller
   * supplies tenant/userKey from authentication, never from the submitted usage body. */
  chargeCallUsage(identity: { tenant: string; userKey: string }, usage: VoiceCallUsage): VoiceBudgetSnapshot {
    if (typeof usage.callId !== "string" || !usage.callId.trim() || usage.callId.length > 512 ||
      typeof usage.usageId !== "string" || !usage.usageId.trim() || usage.usageId.length > 200 ||
      typeof usage.elapsedSec !== "number" || !Number.isFinite(usage.elapsedSec) || usage.elapsedSec < 0 || usage.elapsedSec > VOICE_SECONDS_CAP ||
      (usage.usd !== undefined && (typeof usage.usd !== "number" || !Number.isFinite(usage.usd) || usage.usd < 0))) {
      throw new VoiceUsageReplayError(400, "voice_usage_invalid", "Call usage needs a callId (1–512 characters), usageId (1–200 characters), elapsedSec (0–1500), and a finite nonnegative cost.");
    }
    if (!this.replayAvailable) throw new VoiceUsageReplayError(503, "voice_usage_unavailable", "Voice usage receipts are unavailable. Retry after the ledger is restored.");
    const now = this.now();
    this.sweepHolds(now);
    const key = createHash("sha256").update(JSON.stringify([identity.tenant, identity.userKey, usage.callId])).digest("hex");
    const previous = this.data.callReceipts[key];
    const receipt = previous && now - previous.createdAt < VOICE_USAGE_RECEIPT_TTL_MS ? previous : undefined;
    if (receipt?.usageIds.includes(usage.usageId)) return this.snapshot(identity.userKey, "call");
    if ((receipt?.usageIds.length ?? 0) >= VOICE_USAGE_RECEIPT_IDS_MAX || (!receipt && Object.values(this.data.callReceipts).filter((entry) => now - entry.createdAt < VOICE_USAGE_RECEIPT_TTL_MS).length >= VOICE_USAGE_RECEIPT_CALLS_MAX)) {
      throw new VoiceUsageReplayError(503, "voice_usage_capacity", "Voice usage receipt capacity is full. Retry the same usage ID later.");
    }
    const next = structuredClone(this.data);
    const userKey = identity.userKey;
    // 2026-10-04 · 这通电话的第一条回执 = 结算：认领该用户最新一枚在途预留，累计秒数抬到结算下限（之后的回执只记超出的部分，
    // 所以诚实通话的总数不变）。没有在途预留、但有到期已记整通的存根 ⇒ 认领存根：这通已经按整通记过，水位直接抬到顶、不再多记。
    let floorSec = 0;
    let chargedSec = 0;
    if (!receipt) {
      const open = this.openHolds(next, userKey).at(-1);
      const stub = open ? undefined : Object.entries(next.holds).filter(([, hold]) => hold.userKey === userKey && hold.chargedAt !== undefined).sort((a, b) => a[1].issuedAt - b[1].issuedAt)[0];
      if (open) {
        floorSec = this.settleFloor(open[1], now);
        delete next.holds[open[0]];
      } else if (stub) {
        chargedSec = VOICE_SECONDS_CAP;
        delete next.holds[stub[0]];
      }
    }
    const elapsedSec = Math.max(Math.round(usage.elapsedSec), floorSec, chargedSec);
    const seconds = Math.max(0, elapsedSec - (receipt?.elapsedSec ?? chargedSec));
    const usd = Math.min(usage.usd ?? 0, VOICE_CHARGE_CAP_USD);
    if (usd > 0) {
      const day = (next.days[voiceBudgetDayKey(now)] ??= {});
      const bucket = (day[userKey] ??= { usd: 0, responses: 0 });
      bucket.usd += usd;
      bucket.responses += 1;
    }
    if (usd > 0 || seconds > 0) {
      const week = (next.weeks[voiceBudgetWeekKey(now)] ??= {});
      const bucket = (week[userKey] ??= { callSec: 0, meetingSec: 0, callUsd: 0 });
      bucket.callSec += seconds;
      bucket.callUsd += usd;
    }
    next.callReceipts[key] = { createdAt: receipt?.createdAt ?? now, elapsedSec: Math.max(elapsedSec, receipt?.elapsedSec ?? 0), usageIds: [...(receipt?.usageIds ?? []), usage.usageId] };
    this.save(next, true);
    this.data = next;
    return this.snapshot(userKey, "call");
  }

  /**
   * 记一笔；返回记完之后那条链的快照。老形状 `charge(key, usd)` = 通话、无秒数。
   * 美元非正数不记（秒数照记）；单条美元封顶 `VOICE_CHARGE_CAP_USD`、单条秒数封顶 `VOICE_SECONDS_CAP`。什么都没记 ⇒ 不落盘。
   */
  charge(userKey: string, usage: number | VoiceUsage): VoiceBudgetSnapshot {
    const u: VoiceUsage = typeof usage === "number" ? { usd: usage } : usage;
    const kind: VoiceUsageKind = u.kind && VOICE_USAGE_KINDS.includes(u.kind) ? u.kind : "call";
    const usd = typeof u.usd === "number" && Number.isFinite(u.usd) && u.usd > 0 ? Math.min(u.usd, VOICE_CHARGE_CAP_USD) : 0;
    const secondsCap = kind === "meeting" ? VOICE_MEETING_SECONDS_CAP : VOICE_SECONDS_CAP;
    let seconds = typeof u.seconds === "number" && Number.isFinite(u.seconds) && u.seconds > 0 ? Math.min(Math.round(u.seconds), secondsCap) : 0;
    let dirty = false;
    if (kind === "call") {
      // 2026-10-04 · 老 Studio 的通话帧不带 callId：该用户的第一条通话帧结算他最新一枚在途预留，这一帧的秒数不低于结算下限。
      // 没有在途预留、但有到期已按整通记过的存根（`chargedAt`）⇒ 同 `chargeCallUsage`：认领存根，这一帧的秒数不再记（已记过整通）、美元照记。
      const now = this.now();
      this.sweepHolds(now);
      const open = this.openHolds(this.data, userKey).at(-1);
      if (open) {
        seconds = Math.max(seconds, this.settleFloor(open[1], now));
        delete this.data.holds[open[0]];
        dirty = true;
      } else {
        const stub = Object.entries(this.data.holds).filter(([, hold]) => hold.userKey === userKey && hold.chargedAt !== undefined).sort((a, b) => a[1].issuedAt - b[1].issuedAt)[0];
        if (stub) {
          seconds = 0;
          delete this.data.holds[stub[0]];
          dirty = true;
        }
      }
    }
    if (usd > 0) {
      const day = voiceBudgetDayKey(this.now());
      const bucket = (this.data.days[day] ??= {});
      const cur = (bucket[userKey] ??= { usd: 0, responses: 0 });
      cur.usd += usd;
      cur.responses += 1;
      if (kind === "dictation") cur.dictationUsd = (cur.dictationUsd ?? 0) + usd;
      if (kind === "speech") cur.speechUsd = (cur.speechUsd ?? 0) + usd;
      if (kind === "call") this.weekBucket(userKey, true).callUsd += usd;
      dirty = true;
    }
    if (seconds > 0 && kind !== "dictation" && kind !== "speech") {
      const w = this.weekBucket(userKey, true);
      if (kind === "meeting") w.meetingSec += seconds;
      else w.callSec += seconds;
      dirty = true;
    }
    if (dirty) this.save();
    return this.snapshot(userKey, kind);
  }
}
