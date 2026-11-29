import { readFile, writeFile } from "node:fs/promises";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import type { Config } from "../shared/config.js";
import type { IntelligenceLayer } from "../intelligence/types.js";
import type { SessionBufferManager, FragmentGraph, EventGraph, ConceptGraph, ConceptNodeType, DistillState } from "./types.js";
import type { EmbeddingService } from "./embeddings.js";
import { getAppTimezone } from "../shared/datetime.js";
import { createLayerLogger } from "../shared/logger.js";
import { applyAiHealthEvent } from "../intelligence/upstream-health.js";
import { GraphUnavailableError, type FileIdent } from "./graph-db.js";
import { parseLLMJson, extractChannelId, extractUserId } from "../shared/utils.js";
import {
  PROFILE_MAX_CHARS,
  fitProfileText,
  normalizeProfileText,
  profileFactsFromDistillation,
  profileRethinkSystemPrompt,
  profileRethinkUserMessage,
  stripCodeFences,
  type ProfileRethinkInput,
  type ProfileRethinker,
  type ProfileStore,
} from "./profile-block.js";

const log = createLayerLogger("distiller");

const __dirname = dirname(fileURLToPath(import.meta.url));

// ─── Ebbinghaus decay calibration ────────────────────────────────────────────
// decayScore *= exp(-deltaDays / tau), tau = TAU_BASE * (1 + accessCount * ACCESS_BONUS).
// Frequently recalled memories get a larger tau → slower forgetting (spacing effect).
/** Fragment half-life base: untouched L1 fragments fall below the archive floor in ~6 weeks. */
const FRAGMENT_TAU_BASE_DAYS = 14;
/** Event half-life base: L2 episodes persist a season before archiving. */
const EVENT_TAU_BASE_DAYS = 45;
/** Each recall (accessCount+1) extends tau by 50%. */
const DECAY_ACCESS_BONUS = 0.5;
/** Fragments below this decayScore are archived (soft) + dropped from LanceDB. */
const FRAGMENT_ARCHIVE_FLOOR = 0.05;
/** Events below this decayScore are archived (soft). */
const EVENT_ARCHIVE_FLOOR = 0.02;

/** Cosine similarity at/above which a new fragment is treated as a duplicate of
 *  an existing one (reinforce instead of create). gemini-embedding calibration:
 *  paraphrases of the same fact score ≥0.9; merely related facts ~0.7-0.85. */
const DEDUP_SIMILARITY = 0.9;

/** Consecutive distill failures after which a session is skipped (token-burn guard). */
const MAX_CONSECUTIVE_FAILURES = 3;
/** How long a skip-capped session stays capped before it's retried once more.
 *  Without this, a brief infra outage (graph store/Gemini/LanceDB down for ~3 min)
 *  permanently exiles a session — and its whole channel — from long-term memory
 *  until someone hand-edits data/distill-failures.json. After the cooldown the
 *  guard re-attempts; a fresh failure re-caps for another cooldown window. */
const FAILURE_COOLDOWN_MS = 6 * 60 * 60 * 1000;
/** Max PART_OF edges created per event when the LLM gives no
 *  relatedFragmentIndices (bounds the events×fragments cross-product). */
const MAX_FALLBACK_PART_OF = 10;

interface FailureRecord {
  count: number;
  /** epoch ms of the most recent failure (drives cooldown expiry). */
  at: number;
}

interface DistillConfig {
  idleMinutes: number;
  afterMidnight?: boolean;  // deprecated — no longer used, kept for config compat
  /** T237 · 单个会话的 L0 活动缓冲超过这么多行就单独蒸馏它（不等全体空闲）；缺省/0 = 关。 */
  l0ThresholdLines?: number;
  timezone?: string;
}

interface ExtractedFragment {
  summary: string;
  emotionTag: string;
  isNewKnowledge: boolean;
}

interface ExtractedEvent {
  eventType: string;
  outcome: string;
  involvedConcepts: string[];
  isSignificant: boolean;
  /** Optional 0-based indices into the extraction's fragments array marking
   *  which fragments this event arose from (best-effort LLM association). */
  relatedFragmentIndices?: number[];
}

interface ExtractedPerson {
  name: string;
}

interface ExtractedConcepts {
  person?: ExtractedPerson;
  skills: string[];
  domains: string[];
  beliefs: Array<{ name: string; value: string }>;
  updatedBeliefs: Array<{ name: string; oldValue: string; newValue: string }>;
  devStyles?: Array<{ name: string; value: string }>;
}

export interface DistillationResult {
  fragments: ExtractedFragment[];
  events: ExtractedEvent[];
  concepts: ExtractedConcepts;
}

const asList = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const asRecord = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
/** A name the model may hand back bare or wrapped (`"Rust"` / `{ name: "Rust", level: … }`). */
function asName(v: unknown): string {
  if (typeof v === "string") return v.trim();
  if (typeof v === "number") return String(v);
  const name = asRecord(v).name;
  return typeof name === "string" ? name.trim() : "";
}
/** Free text; a structured value is kept as its JSON rather than dropped. */
function asText(v: unknown): string {
  if (typeof v === "string") return v.trim();
  if (v === null || v === undefined) return "";
  return typeof v === "object" ? JSON.stringify(v) : String(v);
}

/**
 * Force an extraction result into the declared shape before anything is written.
 * The result is model output: a field that is not the scalar the stores bind
 * (a skill returned as an object, a missing outcome) would otherwise fail the
 * whole session mid-write — after its fragments are already in the graph.
 * Unusable entries are dropped; fragments keep their positions (events point
 * at them by index), an unusable one is just marked as not new knowledge.
 */
export function normalizeDistillation(raw: unknown): DistillationResult {
  const r = asRecord(raw);
  const c = asRecord(r.concepts);
  const names = (v: unknown): string[] => [...new Set(asList(v).map(asName).filter(Boolean))];
  const pairs = (v: unknown): Array<{ name: string; value: string }> =>
    asList(v)
      .map((x) => ({ name: asName(asRecord(x).name), value: asText(asRecord(x).value) }))
      .filter((p) => p.name && p.value);
  const person = asName(c.person);

  return {
    fragments: asList(r.fragments).map((x) => {
      const o = asRecord(x);
      const summary = asText(o.summary);
      return { summary, emotionTag: asText(o.emotionTag) || "neutral", isNewKnowledge: !!summary && (o.isNewKnowledge === true || o.isNewKnowledge === "true") };
    }),
    events: asList(r.events)
      .map((x) => {
        const o = asRecord(x);
        return {
          eventType: asText(o.eventType) || "discussion",
          outcome: asText(o.outcome),
          involvedConcepts: names(o.involvedConcepts),
          isSignificant: o.isSignificant !== false,
          relatedFragmentIndices: Array.isArray(o.relatedFragmentIndices) ? (o.relatedFragmentIndices as number[]) : undefined,
        };
      })
      .filter((e) => e.outcome),
    concepts: {
      person: person ? { name: person } : undefined,
      skills: names(c.skills),
      domains: names(c.domains),
      beliefs: pairs(c.beliefs),
      updatedBeliefs: asList(c.updatedBeliefs)
        .map((x) => {
          const o = asRecord(x);
          return { name: asName(o.name), oldValue: asText(o.oldValue), newValue: asText(o.newValue) };
        })
        .filter((u) => u.name && u.newValue),
      devStyles: c.devStyles === undefined ? undefined : pairs(c.devStyles),
    },
  };
}

/** T237 review#1 · 排他执行拿不到蒸馏锁（在途蒸馏/排队的手动蒸馏超过等待上限）：调用方回 503 busy，绝不半截破坏。 */
/** 单次送进抽取模型的会话原文上限的缺省值（字符）。更长的活动缓冲分段蒸馏：每段一次模型调用、处理完就归档那一段。 */
export const DISTILL_INPUT_MAX_CHARS = 100_000;
/** 一次 distillSession 最多连着蒸馏多少段；还有剩余就留给下一次触发（阈值 / 空闲 / 手动）。 */
const MAX_PIECES_PER_RUN = 64;
/** 被额度拒掉的会话多久之内定时触发不再去碰它（手动蒸馏不受此限）。 */
const REFUSED_RETRY_MS = 15 * 60_000;

/**
 * 蒸馏的输入预算（记忆服务按租户注入；没注入 = 只有单次上限的缺省值）。
 * Distiller 自己不知道「租户」：谁建的 Distiller 谁把该租户的额度绑进这几个回调。
 */
export interface DistillBudget {
  /** 单次送进抽取模型的会话原文上限（字符）。 */
  maxInputChars: number;
  /** 今天的蒸馏额度是否已经用完：定时触发据此整轮不跑，而不是每分钟逐会话去撞一遍。 */
  exhausted?: () => boolean;
  /** 每次调抽取模型之前问一次：抛错 = 不许（这一段留在缓冲里、不记失败）；放行则由实现方记一次调用 + chars 字符。 */
  admit?: (sessionKey: string, chars: number) => void | Promise<void>;
  /** 蒸馏里送去向量化的字符数（记账用）。 */
  noteEmbed?: (sessionKey: string, chars: number) => void;
}

/** 额度不许这次蒸馏。会话原样留在缓冲里；不算这个会话的失败。`reason` = admit 抛出来的原始错误。 */
export class DistillRefusedError extends Error {
  constructor(
    message: string,
    readonly reason?: unknown,
  ) {
    super(message);
    this.name = "DistillRefusedError";
  }
}

/**
 * 从活动缓冲开头切出一段：`head` = 要归档的整行（处理完就从缓冲里拿走），`input` = 送进模型的文本（≤ max）。
 * 按整行切；第一行自己就超过上限时 head 是那一整行、input 只取它的前 max 个字符。
 */
export function cutDistillPiece(content: string, max: number): { head: string; input: string } {
  if (content.length <= max) return { head: content, input: content };
  const cut = content.lastIndexOf("\n", max - 1);
  if (cut >= 0) {
    const head = content.slice(0, cut + 1);
    return { head, input: head };
  }
  const lineEnd = content.indexOf("\n");
  const head = lineEnd < 0 ? content : content.slice(0, lineEnd + 1);
  return { head, input: head.slice(0, max) };
}

export class DistillerBusyError extends Error {
  constructor(message = "distiller busy") {
    super(message);
    this.name = "DistillerBusyError";
  }
}

/** T237 · 抽取器注入点（离线实例用确定性抽取替换模型调用；生产不设 = 走 extractFromSession 的模型路径）。 */
export type DistillExtractor = (content: string, conversationTime: string, knownConcepts?: KnownConcepts) => Promise<DistillationResult>;

/** Existing concept names injected into the extraction prompt (update-vs-new disambiguation). */
interface KnownConcepts {
  skills: string[];
  domains: string[];
  beliefs: string[];
  devStyles: string[];
}

/**
 * Distiller — converts short-term session buffers into long-term memory.
 *
 * Trigger condition:
 *   All sessions idle for >= idle_minutes
 *
 * Flow:
 *   Read sessions → LLM extraction → Write Layer 1/2/3 → Delete sessions
 */
export class Distiller {
  private statePath: string;
  private failuresPath: string;
  private config: DistillConfig;
  private timer: ReturnType<typeof setInterval> | null = null;

  /** Track last user activity per session */
  private lastActivity = new Map<string, number>();
  /** Prevent concurrent distillation runs */
  private distilling = false;

  /** Per-session consecutive distill-failure records (persisted to failuresPath).
   *  Cached only within a single checkTrigger/guard call — invalidated at the
   *  top of checkTrigger so the main thread re-reads what the WORKER thread's
   *  own Distiller instance wrote to the same file (otherwise the eligibility
   *  filter is permanently blind to worker-recorded failures). */
  private failureCounts: Map<string, FailureRecord> | null = null;

  /** Local date (in app timezone) of the last completed decay pass — daily gate. */
  private lastDecayDay: string | null = null;

  /** Notified with the affected userIds after sessions distill successfully
   *  (→ AnchorService.invalidate; wired by the orchestrator in index.ts). */
  private onDistilledCallback: ((userIds: string[]) => void) | null = null;

  /** Worker thread for batch distillation (offloads from main thread) */
  private worker: Worker | null = null;
  private workerReady = false;
  private appConfig: Config | null = null;
  /** T237 · 注入的抽取器（离线实例）；null = 模型路径。 */
  private extractor: DistillExtractor | null = null;
  /** 2026-10-23 · 画像块存储（storage/profile-block.ts）；null = 不维护画像（如 memory-liveness 冒烟直构的 Distiller）。 */
  private profiles: ProfileStore | null = null;
  /** 2026-10-23 · 注入的画像重写器（离线实例的确定性实现）；null = 模型路径。 */
  private profileRethinker: ProfileRethinker | null = null;
  private storeCheck: (() => string | null) | null = null;
  private storeIdent: (() => FileIdent | null) | null = null;
  /** T237 · 手动/阈值触发的单会话蒸馏串行链（与定时批次共用 `distilling` 互斥）。 */
  private manualChain: Promise<void> = Promise.resolve();
  private budget: DistillBudget = { maxInputChars: DISTILL_INPUT_MAX_CHARS };
  /** 被额度拒掉的会话 → 定时触发在此之前不再碰它。 */
  private deferred = new Map<string, number>();

  constructor(
    private intelligence: IntelligenceLayer,
    private sessionBuffer: SessionBufferManager,
    private fragments: FragmentGraph,
    private events: EventGraph,
    private concepts: ConceptGraph,
    private embeddings: EmbeddingService,
    config: DistillConfig,
    dataDir?: string,
  ) {
    this.config = config;
    this.statePath = resolve(dataDir ?? process.cwd(), "data", "distill-state.json");
    this.failuresPath = resolve(dataDir ?? process.cwd(), "data", "distill-failures.json");
  }

  /** Set full app config so the worker thread can initialize its own connections */
  setAppConfig(config: Config): void {
    this.appConfig = config;
  }

  /**
   * 图存储此刻能不能用的探针（返回原因 = 不能）。不能用时整轮不触发：不派 worker（它会在同一路径上另开连接）、不调模型、不碰失败计数。
   * `ident` = 主线程那条连接打开的文件身份：起 worker 时带过去，worker 只肯在同一个文件上开连接。
   */
  setStoreCheck(fn: (() => string | null) | null, ident: (() => FileIdent | null) | null = null): void {
    this.storeCheck = fn;
    this.storeIdent = ident;
  }

  /** T237 · 用注入的抽取器替换模型调用（离线实例专用；index.ts 只在 GENKIAI_MEMORY_OFFLINE=1 下调）。 */
  setExtractor(fn: DistillExtractor | null): void {
    this.extractor = fn;
  }

  /** 2026-10-23 · 蒸馏后把新事实并进该用户的画像块（Step 4b）。不设 ⇒ 不维护画像。 */
  setProfileStore(store: ProfileStore | null): void {
    this.profiles = store;
  }

  /** 2026-10-23 · 用注入的重写器替换画像重写的模型调用（离线实例专用）。 */
  setProfileRethinker(fn: ProfileRethinker | null): void {
    this.profileRethinker = fn;
  }

  /** 蒸馏输入预算：单次上限 + 每次模型调用前的准入（见 DistillBudget）。worker 线程的那一份经主线程问。 */
  setBudget(budget: DistillBudget): void {
    this.budget = { ...budget, maxInputChars: Math.max(1, Math.floor(budget.maxInputChars)) };
  }

  private isDeferred(sessionKey: string, now: number): boolean {
    const until = this.deferred.get(sessionKey);
    if (until === undefined) return false;
    if (until > now) return true;
    this.deferred.delete(sessionKey);
    return false;
  }

  /**
   * T237 · 立即蒸馏**一个**会话（席位配置页 / API 的手动节奏钩子、L0 阈值触发共用）。
   * 与定时批次互斥：批次在跑就排在它后面；多次调用按到达顺序串行。返回 guarded 的结果。
   */
  distillNow(sessionKey: string): Promise<"done" | "skipped"> {
    const run = async (): Promise<"done" | "skipped"> => {
      const deadline = Date.now() + 10 * 60_000;
      while (this.distilling) {
        if (Date.now() > deadline) throw new Error("distiller busy: timed out waiting for the running batch");
        await new Promise((r) => setTimeout(r, 200));
      }
      this.distilling = true;
      const startedAt = Date.now();
      try {
        const state = await this.loadState();
        const outcome = await this.distillSessionGuarded(sessionKey, state);
        state.lastDistillAt = new Date().toISOString();
        state.distillRange.to = state.lastDistillAt;
        await this.saveState(state);
        this.pruneActivity([sessionKey], startedAt);
        return outcome;
      } finally {
        this.distilling = false;
      }
    };
    const p = this.manualChain.then(run, run);
    this.manualChain = p.then(() => undefined, () => undefined);
    return p;
  }

  /**
   * T237 review#1 · 排他执行（清空 / 遗忘用）：与定时批次、手动/阈值蒸馏**互斥**——持锁期间新蒸馏起不来，
   * 在途蒸馏（含排队中的手动蒸馏）没在 maxWaitMs 内让位就抛 DistillerBusyError（调用方回 503 busy），
   * **绝不**在超时后带锁硬来；也不存在「等一下再看」的窗口：拿到锁到释放之间 `distilling` 一直为 true。
   */
  async runExclusive<T>(fn: () => Promise<T>, maxWaitMs = 10_000): Promise<T> {
    const deadline = Date.now() + maxWaitMs;
    // 排队中的手动蒸馏链也算在途：链没在期限内结束就 busy（不是无限 await）
    const chainSettled = await Promise.race([
      this.manualChain.then(() => true, () => true),
      new Promise<boolean>((r) => setTimeout(() => r(false), maxWaitMs)),
    ]);
    if (!chainSettled) throw new DistillerBusyError("distiller busy: queued distillation did not finish in time");
    const run = async (): Promise<T> => {
      while (this.distilling) {
        if (Date.now() > deadline) throw new DistillerBusyError("distiller busy: a distillation is still running");
        await new Promise((r) => setTimeout(r, 100));
      }
      this.distilling = true;
      try {
        return await fn();
      } finally {
        this.distilling = false;
      }
    };
    const p = this.manualChain.then(run, run);
    this.manualChain = p.then(() => undefined, () => undefined);
    return p;
  }

  /** T237 · L0 阈值：活动缓冲行数 ≥ 阈值且最近 30s 没在写 ⇒ 单独蒸馏这一个会话（不等全体空闲）。 */
  private async maybeDistillOverThreshold(sessions: string[]): Promise<boolean> {
    const threshold = this.config.l0ThresholdLines ?? 0;
    if (!(threshold > 0)) return false;
    const buffer = this.sessionBuffer as { countActiveLines?: (key: string) => Promise<number> };
    if (typeof buffer.countActiveLines !== "function") return false;
    const quietSince = Date.now() - 30_000;
    for (const key of sessions) {
      const last = this.lastActivity.get(key) ?? (await this.sessionBuffer.getLastModified(key)) ?? 0;
      if (last > quietSince) continue;
      const lines = await buffer.countActiveLines(key);
      if (lines < threshold) continue;
      log.info({ sessionKey: key, lines, threshold }, "L0 over threshold — distilling this session now");
      try {
        await this.distillNow(key);
      } catch (err) {
        if (err instanceof DistillRefusedError) log.warn({ sessionKey: key, reason: err.message }, "Threshold distillation refused — session stays buffered");
        else log.error({ sessionKey: key, err }, "Threshold distillation failed");
      }
      return true;
    }
    return false;
  }

  /** Wire the post-distill notification (e.g. AnchorService cache invalidation).
   *  Called with the userIds whose long-term memory just changed. */
  setOnDistilled(callback: (userIds: string[]) => void): void {
    this.onDistilledCallback = callback;
  }

  private notifyDistilled(userIds: string[]): void {
    if (userIds.length === 0) return;
    try {
      this.onDistilledCallback?.(userIds);
    } catch (err) {
      log.warn({ err, userIds }, "onDistilled callback failed");
    }
  }

  /** Record user activity timestamp */
  recordActivity(sessionKey: string): void {
    this.lastActivity.set(sessionKey, Date.now());
  }

  /** Start periodic check for distillation trigger */
  start(): void {
    // Check every minute
    this.timer = setInterval(() => this.checkTrigger(), 60_000);
    log.info("Distiller started");
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.terminateWorker();
  }

  /** Check if distillation conditions are met */
  private async checkTrigger(): Promise<void> {
    if (this.distilling) return;
    if (this.storeCheck?.()) return;

    // Daily Ebbinghaus decay pass — gated to once per local day (the modern
    // equivalent of the deprecated after-midnight cycle: first idle-check tick
    // after local midnight runs it).
    await this.maybeRunDailyDecay();

    const sessions = await this.sessionBuffer.listSessions();
    if (sessions.length === 0) return;

    // Don't trigger a batch when every remaining session is skip-capped
    // (3+ consecutive failures within the cooldown): their files stay on disk
    // and would otherwise re-trigger a no-op distill (with error logs) every
    // minute. Invalidate the cache first so we see what the worker thread wrote.
    this.failureCounts = null;
    const failures = await this.loadFailures();
    const nowMs = Date.now();
    const eligible = sessions.filter((key) => !this.isSkipCapped(failures.get(key), nowMs) && !this.isDeferred(key, nowMs));
    if (eligible.length === 0) return;
    // 今天的蒸馏额度用完了：整轮不跑（会话都留在缓冲里，额度重置后照常触发）
    if (this.budget.exhausted?.()) return;

    // T237 · L0 阈值触发先于全体空闲门：一个长聊不停的席位不该让自己的 L0 无限长
    if (await this.maybeDistillOverThreshold(eligible)) return;

    // All sessions must be idle for idle_minutes
    const idleThreshold = Date.now() - this.config.idleMinutes * 60_000;
    for (const [, lastTime] of this.lastActivity) {
      if (lastTime > idleThreshold) {
        return; // At least one session still active
      }
    }
    // Session files on disk with no in-memory entry (e.g. right after a daemon
    // restart, when the map is empty but files persist): use the file's mtime
    // as the activity proxy instead of assuming idle — otherwise an in-progress
    // conversation would be distilled/archived mid-turn.
    for (const sessionKey of sessions) {
      if (this.lastActivity.has(sessionKey)) continue;
      const mtime = await this.sessionBuffer.getLastModified(sessionKey);
      if (mtime !== null && mtime > idleThreshold) {
        return; // recently written on disk — still active
      }
    }

    // 开头查过之后隔了一串 await，图文件可能就在这中间被换掉：派发前再查一次
    if (this.storeCheck?.()) return;

    // 刚被额度拒掉的会话这一批不带（到点再试）；连续失败封顶的照旧交给 guard 去跳过
    const batch = sessions.filter((key) => !this.isDeferred(key, nowMs));
    log.info({ sessions: batch.length }, "Distillation triggered");

    this.distilling = true;
    // Snapshot the run start: activity recorded DURING the (multi-minute)
    // distill must survive — entries are only pruned when older than this.
    const distillStartedAt = Date.now();

    // The `distilling` guard MUST span both the worker attempt AND the
    // fallback in-process path. Don't release it in the helpers — if the
    // worker throws and clears the flag before the catch awaits the
    // fallback, the 60s timer can re-enter and start a parallel run over
    // the same sessionKeys (duplicate extraction, archive races, failure
    // counter double-increment). See AUDIT #2.
    try {
      if (this.appConfig) {
        try {
          await this.distillViaWorker(batch, distillStartedAt);
        } catch (err) {
          // worker 因为图文件被换而起不来 / 中途停下时，进程内那条路用的是同一个失效的存储 —— 整轮作罢，文件放回或服务重启后照常重试
          const stale = this.storeCheck?.();
          if (stale) {
            log.error({ err, stale }, "Graph store not usable — batch not distilled");
          } else {
            log.error({ err }, "Worker distillation failed, falling back to in-process");
            await this.distillInProcess(batch, distillStartedAt);
          }
        }
      } else {
        await this.distillInProcess(batch, distillStartedAt);
      }
    } finally {
      this.distilling = false;
    }
  }

  /**
   * Prune lastActivity entries for sessions distilled this run — but ONLY when
   * their recorded activity predates the run start. Never clear() the map:
   * activity recorded during the multi-minute distill (or for sessions outside
   * this run) must survive, otherwise the next checkTrigger sees an empty map,
   * treats everything as idle, and distills in-progress conversations.
   */
  private pruneActivity(sessionKeys: string[], distillStartedAt: number): void {
    for (const key of sessionKeys) {
      const lastTime = this.lastActivity.get(key);
      if (lastTime !== undefined && lastTime < distillStartedAt) {
        this.lastActivity.delete(key);
      }
    }
  }

  /** Run batch distillation in a worker thread (offloads main event loop).
   *  Throws on worker init / RPC / state-I/O failures; `checkTrigger` owns
   *  the `distilling` guard and the fallback dispatch on throw. */
  private async distillViaWorker(sessionKeys: string[], distillStartedAt: number): Promise<void> {
    const now = new Date();
    const distilledUserIds = new Set<string>();

    await this.ensureWorker();

    await new Promise<void>((resolve, reject) => {
      const onMessage = (msg: { type: string; sessionKey?: string; status?: string; error?: string; total?: number; succeeded?: number; failed?: number; skipped?: number; id?: number; chars?: number }) => {
        if (msg.type === "admit") {
          // worker 的 Distiller 没有额度表：每次调模型之前回主线程问
          void this.answerAdmit(msg.id ?? 0, msg.sessionKey ?? "", msg.chars ?? 0);
        } else if (msg.type === "embed") {
          this.budget.noteEmbed?.(msg.sessionKey ?? "", msg.chars ?? 0);
        } else if (msg.type === "progress") {
          if (msg.status === "done") {
            log.info({ sessionKey: msg.sessionKey }, "Worker: session distilled");
            if (msg.sessionKey) distilledUserIds.add(extractUserId(msg.sessionKey));
          } else if (msg.status === "skipped") {
            log.warn({ sessionKey: msg.sessionKey }, "Worker: session skipped (repeated failures)");
          } else if (msg.status === "refused") {
            log.warn({ sessionKey: msg.sessionKey, reason: msg.error }, "Worker: session refused — stays buffered");
          } else {
            log.error({ sessionKey: msg.sessionKey, error: msg.error }, "Worker: session failed");
          }
        } else if (msg.type === "complete") {
          log.info(
            { total: msg.total, succeeded: msg.succeeded, failed: msg.failed, skipped: msg.skipped },
            "Worker: batch distillation complete",
          );
          // Remove BOTH listeners on success. once() only auto-removes after
          // the event fires; if complete arrives without an error, the
          // onError listener would stay attached and accumulate one per
          // distillation cycle (MaxListenersExceededWarning over time).
          this.worker?.off("message", onMessage);
          this.worker?.off("error", onError);
          resolve();
        }
      };

      const onError = (err: Error) => {
        this.worker?.off("message", onMessage);
        reject(err);
      };

      this.worker!.on("message", onMessage);
      this.worker!.once("error", onError);
      this.worker!.postMessage({ type: "distill", sessionKeys });
    });

    // Update state
    const state = await this.loadState();
    state.lastDistillAt = now.toISOString();
    state.distillRange.to = now.toISOString();
    await this.saveState(state);

    this.pruneActivity(sessionKeys, distillStartedAt);

    // Worker-path completion notification (the worker's own Distiller instance
    // has no callback wired — the main thread owns AnchorService).
    this.notifyDistilled([...distilledUserIds]);
  }

  private async answerAdmit(id: number, sessionKey: string, chars: number): Promise<void> {
    let refuse: string | null = null;
    try {
      await this.budget.admit?.(sessionKey, chars);
    } catch (err) {
      refuse = err instanceof Error ? err.message : String(err);
      this.deferred.set(sessionKey, Date.now() + REFUSED_RETRY_MS);
    }
    this.worker?.postMessage({ type: "admit-reply", id, refuse });
  }

  /** Fallback: run batch distillation in the main thread (original behavior) */
  private async distillInProcess(sessionKeys: string[], distillStartedAt: number): Promise<void> {
    const now = new Date();
    const state = await this.loadState();

    for (const sessionKey of sessionKeys) {
      try {
        await this.distillSessionGuarded(sessionKey, state);
      } catch (err) {
        if (err instanceof DistillRefusedError) log.warn({ sessionKey, reason: err.message }, "Distillation refused — session stays buffered");
        else log.error({ sessionKey, err }, "Distillation failed for session");
      }
    }

    state.lastDistillAt = now.toISOString();
    state.distillRange.to = now.toISOString();
    await this.saveState(state);

    this.pruneActivity(sessionKeys, distillStartedAt);
  }

  // ─── Failure Guard (FIX: crash-loop token burn) ────────────────────────────

  private async loadFailures(): Promise<Map<string, FailureRecord>> {
    if (this.failureCounts) return this.failureCounts;
    const map = new Map<string, FailureRecord>();
    try {
      const text = await readFile(this.failuresPath, "utf-8");
      const obj = JSON.parse(text) as Record<string, unknown>;
      for (const [key, val] of Object.entries(obj)) {
        if (typeof val === "number") {
          // Back-compat with the old count-only format (no timestamp → treat as
          // just-failed so the cooldown still applies from first sight).
          map.set(key, { count: val, at: Date.now() });
        } else if (val && typeof val === "object" && typeof (val as FailureRecord).count === "number") {
          const rec = val as FailureRecord;
          map.set(key, { count: rec.count, at: typeof rec.at === "number" ? rec.at : Date.now() });
        }
      }
    } catch {
      // ENOENT / parse error → start empty.
    }
    this.failureCounts = map;
    return map;
  }

  /** A session is skip-capped only while it has hit the failure ceiling AND the
   *  cooldown hasn't elapsed. Past the cooldown it becomes eligible again (one
   *  more attempt), so a transient outage can't exile it forever. */
  private isSkipCapped(rec: FailureRecord | undefined, now: number): boolean {
    return !!rec && rec.count >= MAX_CONSECUTIVE_FAILURES && now - rec.at < FAILURE_COOLDOWN_MS;
  }

  private async saveFailures(): Promise<void> {
    if (!this.failureCounts) return;
    try {
      await writeFile(
        this.failuresPath,
        JSON.stringify(Object.fromEntries(this.failureCounts), null, 2),
        "utf-8",
      );
    } catch (err) {
      log.warn({ err }, "Failed to persist distill failure counts");
    }
  }

  /**
   * distillSession with a consecutive-failure guard: after
   * MAX_CONSECUTIVE_FAILURES failures for the same session, skip it (a crashing
   * session would otherwise re-extract the full transcript — fresh memoryIds and
   * burned tokens — on every cycle). Counter resets on success; persisted so a
   * daemon restart doesn't forget a poisoned session.
   */
  async distillSessionGuarded(sessionKey: string, state?: DistillState): Promise<"done" | "skipped"> {
    // 图存储此刻用不了：不调模型、不记失败（恢复之后这个会话照常重试）。调模型之前 distillSession 里还会再查一次
    const stale = this.storeCheck?.();
    if (stale) throw new GraphUnavailableError(stale);
    const failures = await this.loadFailures();
    const now = Date.now();
    const rec = failures.get(sessionKey);
    if (this.isSkipCapped(rec, now)) {
      log.error(
        { sessionKey, failures: rec!.count, cooldownMs: FAILURE_COOLDOWN_MS },
        "Skipping session: too many consecutive distill failures (auto-retries after cooldown; reset early via data/distill-failures.json)",
      );
      return "skipped";
    }
    // Past the cooldown a previously-capped session gets a clean slate so one
    // more transient failure doesn't instantly re-cap it.
    const baseCount = rec && now - rec.at >= FAILURE_COOLDOWN_MS ? 0 : (rec?.count ?? 0);
    try {
      await this.distillSession(sessionKey, state);
      if (failures.delete(sessionKey)) {
        await this.saveFailures();
      }
      return "done";
    } catch (err) {
      // 被额度拒掉同理：会话原样留着，定时触发过一阵再试
      if (err instanceof DistillRefusedError) {
        this.deferred.set(sessionKey, Date.now() + REFUSED_RETRY_MS);
        throw err;
      }
      // 图存储出事不算这个会话的失败：会话还在缓冲里，恢复之后照常重试，不该把它推向跳过上限
      if (!(err instanceof GraphUnavailableError)) {
        failures.set(sessionKey, { count: baseCount + 1, at: now });
        await this.saveFailures();
      }
      throw err;
    }
  }

  // ─── Ebbinghaus Decay Pass ─────────────────────────────────────────────────

  /** Run the decay pass once per local day (first trigger tick after midnight). */
  private async maybeRunDailyDecay(): Promise<void> {
    const tz = this.config.timezone ?? getAppTimezone();
    const fmt = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    const today = fmt.format(new Date());

    if (this.lastDecayDay === null) {
      const state = await this.loadState();
      const last = state.lastDecayAt ? new Date(state.lastDecayAt) : null;
      this.lastDecayDay = last && !Number.isNaN(last.getTime()) ? fmt.format(last) : "";
    }
    if (this.lastDecayDay === today) return;

    // Mark BEFORE running: on failure we retry tomorrow instead of hammering a
    // broken DB every minute (the failure is logged).
    this.lastDecayDay = today;
    try {
      await this.runDecayPass();
      const state = await this.loadState();
      state.lastDecayAt = new Date().toISOString();
      await this.saveState(state);
    } catch (err) {
      log.error({ err }, "Daily decay pass failed");
    }
  }

  /**
   * Ebbinghaus decay over L1 fragments + L2 events (one batched Cypher each),
   * then drop archived fragments' LanceDB rows and compact the table.
   * Concepts (L3) do NOT decay — stable knowledge.
   *
   * Public so the dashboard's manual-distill path can trigger it explicitly.
   */
  async runDecayPass(): Promise<{
    fragmentsDecayed: number;
    fragmentsArchived: number;
    eventsDecayed: number;
    eventsArchived: number;
  }> {
    const nowIso = new Date().toISOString();

    const fragResult = await this.fragments.applyDecay({
      nowIso,
      tauBaseDays: FRAGMENT_TAU_BASE_DAYS,
      accessBonus: DECAY_ACCESS_BONUS,
      archiveFloor: FRAGMENT_ARCHIVE_FLOOR,
    });

    // Archived fragments leave vector recall entirely (graph rows stay, soft-archived)
    if (fragResult.archivedIds.length > 0) {
      try {
        await this.embeddings.deleteMany(fragResult.archivedIds);
      } catch (err) {
        log.error(
          { err, count: fragResult.archivedIds.length },
          "Failed to delete archived fragment vectors from LanceDB",
        );
      }
    }

    const evtResult = await this.events.applyDecay({
      nowIso,
      tauBaseDays: EVENT_TAU_BASE_DAYS,
      accessBonus: DECAY_ACCESS_BONUS,
      archiveFloor: EVENT_ARCHIVE_FLOOR,
    });

    // Nightly compaction — best-effort (logged inside)
    await this.embeddings.optimize();

    const summary = {
      fragmentsDecayed: fragResult.decayed,
      fragmentsArchived: fragResult.archivedIds.length,
      eventsDecayed: evtResult.decayed,
      eventsArchived: evtResult.archivedIds.length,
    };
    log.info(summary, "Decay pass complete");
    return summary;
  }

  // ─── Worker Lifecycle ──────────────────────────────────────────────────────

  private async ensureWorker(): Promise<void> {
    if (this.worker && this.workerReady) return;

    // Resolve worker path: in dist/ after build, same directory structure
    const workerPath = join(__dirname, "..", "workers", "distill-worker.js");

    this.worker = new Worker(workerPath, {
      workerData: { config: this.appConfig, graphIdent: this.storeIdent?.() ?? null, distillMaxInputChars: this.budget.maxInputChars },
    });

    this.worker.on("error", (err) => {
      log.error({ err }, "Distill worker error");
      this.workerReady = false;
      this.worker = null;
    });

    this.worker.on("exit", (code) => {
      log.info({ code }, "Distill worker exited");
      this.workerReady = false;
      this.worker = null;
    });

    // worker 里的 AI 上游故障记账（账户没钱 / 恢复）转记进主线程的台账：`/health.ai` 读的是主线程那一份。
    // 常驻监听，不挂在某一批的 onMessage 上。
    this.worker.on("message", (msg: { type?: string; event?: unknown } | null) => {
      if (msg?.type === "ai-health") applyAiHealthEvent(msg.event);
    });

    // Wait for "ready" message
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error("Distill worker initialization timed out (30s)"));
      }, 30_000);

      this.worker!.once("message", (msg: { type: string }) => {
        if (msg.type === "ready") {
          clearTimeout(timeout);
          this.workerReady = true;
          log.info("Distill worker ready");
          resolve();
        }
      });

      this.worker!.once("error", (err) => {
        clearTimeout(timeout);
        reject(err);
      });

      // 初始化失败的 worker 是自己退出的（不发 error 事件）：别等满 30 秒
      this.worker!.once("exit", (code) => {
        clearTimeout(timeout);
        reject(new Error(`Distill worker exited during initialization (code ${code})`));
      });
    });
  }

  private terminateWorker(): void {
    if (this.worker) {
      this.worker.postMessage({ type: "shutdown" });
      this.worker = null;
      this.workerReady = false;
    }
  }

  /** Parse the earliest timestamp from session buffer content */
  private parseSessionDate(content: string): string | null {
    const match = content.match(/^\[(\d{4}-\d{2}-\d{2}T[\d:.]+Z?)\]/m);
    return match?.[1] ?? null;
  }

  /**
   * Distill a single session file into long-term memory.
   * 活动缓冲超过单次上限（budget.maxInputChars）时分段：每段一次模型调用，写完就只归档那一段，再处理下一段。
   * 中途失败 / 被额度拒掉：已归档的段不重来，剩下的原样留在缓冲里。
   */
  async distillSession(sessionKey: string, _state?: DistillState): Promise<void> {
    for (let piece = 0; piece < MAX_PIECES_PER_RUN; piece++) {
      if (!(await this.distillPiece(sessionKey, piece))) return;
    }
    log.warn({ sessionKey, pieces: MAX_PIECES_PER_RUN }, "Session still has undistilled content after the per-run piece cap — the rest waits for the next trigger");
  }

  /** 蒸馏活动缓冲开头的一段。返回 true = 缓冲里还有没蒸馏的内容。 */
  private async distillPiece(sessionKey: string, piece: number): Promise<boolean> {
    // readActive: ONLY the not-yet-distilled lines. read() would prepend the
    // retained context_ tail (last 10 lines of the previous archive — already
    // distilled), so every subsequent distill would re-extract those lines.
    const active = await this.sessionBuffer.readActive(sessionKey);
    if (!active.trim()) {
      await this.sessionBuffer.delete(sessionKey);
      return false;
    }

    // Group/room QA chats (D4): a `qa:group:` key is a SHARED conversation, not
    // one person — distilling it would form a per-user L1/L2/L3 profile under a
    // group identity, exactly the cross-user混淆 the design forbids. So skip
    // extraction entirely, but still archive (bounds the active buffer; the
    // transcript stays readable for short-term continuity via readHistory, which
    // reads active + archives). extractUserId returns `qa:group:…` verbatim, so
    // without this guard the group WOULD get a (wrong) profile.
    if (sessionKey.startsWith("qa:group:")) {
      log.info({ sessionKey }, "Skipping distillation for qa:group: session (shared chat, no per-user profile) — archiving only");
      await this.sessionBuffer.archive(sessionKey);
      return false;
    }

    // 单次上限：超出的部分这一次不送模型，留在缓冲里当下一段
    const { head, input: content } = cutDistillPiece(active, this.budget.maxInputChars);
    const partial = head.length < active.length;

    // Extract userId from session key for per-user memory isolation
    const userId = extractUserId(sessionKey);

    log.info({ sessionKey, userId, contentLength: content.length, ...(partial ? { bufferLength: active.length, piece } : {}) }, "Distilling session");

    // Extract conversation date from session buffer timestamps
    const conversationTime = this.parseSessionDate(content) ?? new Date().toISOString();

    // Known concept names give the extraction LLM the context to distinguish
    // belief UPDATES from genuinely new concepts (best-effort — empty on error).
    const knownConcepts = await this.loadKnownConcepts(userId);

    // 入口查过之后隔了读会话 / 读概念两次 await：调模型之前再查一次图
    const stale = this.storeCheck?.();
    if (stale) throw new GraphUnavailableError(stale);

    // 额度准入（每次模型调用一问）：不许 ⇒ 这一段不蒸馏、不归档
    if (this.budget.admit) {
      try {
        await this.budget.admit(sessionKey, content.length);
      } catch (err) {
        throw new DistillRefusedError(err instanceof Error ? err.message : String(err), err);
      }
    }

    // Step 1: Use LLM to extract structured information（T237：离线实例走注入的抽取器）
    const extracted = normalizeDistillation(
      this.extractor
        ? await this.extractor(content, conversationTime, knownConcepts)
        : await this.extractFromSession(content, conversationTime, knownConcepts),
    );

    // Step 2: Write fragments (Layer 1)
    // Batch-embed every new-knowledge summary in ONE provider request (the
    // gemini provider fans the array out concurrently) instead of N serial calls.
    const newFragments = extracted.fragments
      .map((frag, index) => ({ frag, index }))
      .filter(({ frag }) => frag.isNewKnowledge);
    if (newFragments.length > 0) {
      this.budget.noteEmbed?.(sessionKey, newFragments.reduce((n, { frag }) => n + frag.summary.length, 0));
    }
    const summaryVectors = newFragments.length > 0
      ? await this.embeddings.embed(newFragments.map(({ frag }) => frag.summary))
      : [];

    const channelId = extractChannelId(sessionKey);
    /** Extraction-array index → memoryId actually used (created or dedup target). */
    const indexToMemoryId = new Map<number, string>();
    const reinforceIds: string[] = [];
    let prevFragmentId: string | null = null;

    for (let i = 0; i < newFragments.length; i++) {
      const entry = newFragments[i]!;
      const { frag, index } = entry;
      const vector = summaryVectors[i];
      if (!vector) {
        log.warn({ sessionKey, index }, "Missing embedding for fragment summary — skipping");
        continue;
      }

      // Code-side dedup: if the closest same-user memory is ≥ DEDUP_SIMILARITY,
      // reinforce it instead of writing a near-identical fragment (crash-replay
      // and repeated topics would otherwise pile up duplicates).
      let memoryId: string | null = null;
      try {
        const [top] = await this.embeddings.searchByVector(vector, 1, userId);
        if (top && top.score >= DEDUP_SIMILARITY) {
          memoryId = top.id;
          reinforceIds.push(memoryId);
          log.info(
            { memoryId, similarity: Number(top.score.toFixed(4)), summary: frag.summary.slice(0, 60) },
            "Duplicate fragment detected — reinforcing existing instead of creating",
          );
        }
      } catch (err) {
        log.warn({ err }, "Dedup probe failed — creating fragment anyway");
      }

      if (!memoryId) {
        const fragment = await this.fragments.create({
          userId,
          contentSummary: frag.summary,
          rawVector: "", // Will be set after vector upsert
          timestamp: conversationTime,
          lastAccessed: new Date().toISOString(),
          accessCount: 1,
          decayScore: 1.0,
          emotionTag: frag.emotionTag,
        }, userId);

        // Store embedding in LanceDB (with userId + channelId for isolation)
        await this.embeddings.upsert(fragment.memoryId, vector, {
          memoryId: fragment.memoryId,
          userId,
          sessionKey,
          channelId: channelId ?? "",
          emotionTag: frag.emotionTag,
          text: frag.summary,
        });

        // Update raw vector reference
        await this.fragments.update(fragment.memoryId, {
          rawVector: fragment.memoryId,
        });

        memoryId = fragment.memoryId;
        reinforceIds.push(memoryId);
      }

      indexToMemoryId.set(index, memoryId);

      // Chain fragments in session order
      if (prevFragmentId && prevFragmentId !== memoryId) {
        await this.fragments.link(prevFragmentId, memoryId, "NEXT_IN_SESSION");
      }
      prevFragmentId = memoryId;
    }

    // Reinforce as distill signal — one batched write for the whole session
    if (reinforceIds.length > 0) {
      await this.fragments.reinforce([...new Set(reinforceIds)], "distill", userId);
    }

    /** Every fragment memoryId produced by THIS distill run (dedup targets included). */
    const sessionFragmentIds = [...new Set(indexToMemoryId.values())];

    // Step 3: Write events (Layer 2)
    for (const evt of extracted.events) {
      if (evt.isSignificant === false) continue;

      const event = await this.events.create({
        userId,
        eventType: evt.eventType,
        dateRange: [conversationTime, conversationTime],
        involvedConcepts: evt.involvedConcepts,
        outcome: evt.outcome,
        decayScore: 1.0,
        lastAccessed: new Date().toISOString(),
      }, userId);

      // Link to concepts (scoped to userId)
      for (const conceptName of evt.involvedConcepts) {
        await this.events.linkConcept(event.eventId, conceptName, userId);
      }

      // Cross-layer PART_OF edges — this is what makes recall's
      // Fragment-[:PART_OF]->Event step (L2/L3 sections) return data.
      // Prefer the LLM's best-effort association (relatedFragmentIndices);
      // ALWAYS fall back to linking all fragments from this run.
      let linkIds: string[] = [];
      if (Array.isArray(evt.relatedFragmentIndices)) {
        linkIds = evt.relatedFragmentIndices
          .filter((n): n is number => typeof n === "number" && Number.isInteger(n))
          .map((n) => indexToMemoryId.get(n))
          .filter((id): id is string => typeof id === "string");
      }
      if (linkIds.length === 0) {
        // Fallback (LLM gave no indices): link the run's fragments, but CAP the
        // fan-out — linking every event to every fragment is an O(events ×
        // fragments) cross-product that grows superlinearly with session
        // richness and never sheds (decay archives nodes, not PART_OF edges),
        // and recall's getByFragments would return the whole product. The cap
        // keeps each event reachable from a bounded set of its run's fragments.
        linkIds = sessionFragmentIds.slice(0, MAX_FALLBACK_PART_OF);
        if (sessionFragmentIds.length > MAX_FALLBACK_PART_OF) {
          log.debug(
            { eventId: event.eventId, total: sessionFragmentIds.length, capped: MAX_FALLBACK_PART_OF },
            "PART_OF fallback fan-out capped",
          );
        }
      }
      if (linkIds.length > 0) {
        try {
          await this.events.linkFragments(event.eventId, [...new Set(linkIds)]);
        } catch (err) {
          // 图存储出事不是「连不上边」：整个会话停下、不归档，恢复之后重来
          if (err instanceof GraphUnavailableError) throw err;
          log.warn({ eventId: event.eventId, err }, "PART_OF linking failed (non-fatal)");
        }
      }
    }

    // Step 4: Update concepts (Layer 3)

    // Person node — persist user identity (name only)
    if (extracted.concepts.person?.name) {
      await this.concepts.upsert({
        name: extracted.concepts.person.name,
        userId,
        nodeType: "Person",
        properties: {},
      });
      log.info({ personName: extracted.concepts.person.name, userId }, "Person node upserted from distillation");
    }

    for (const skill of extracted.concepts.skills) {
      await this.concepts.upsert({
        name: skill,
        userId,
        nodeType: "Skill",
        properties: {},
      });
    }

    for (const domain of extracted.concepts.domains) {
      await this.concepts.upsert({
        name: domain,
        userId,
        nodeType: "Domain",
        properties: {},
      });
    }

    for (const belief of extracted.concepts.beliefs) {
      await this.upsertVersionedConcept(belief.name, belief.value, "Belief", userId);
    }

    for (const updated of extracted.concepts.updatedBeliefs) {
      await this.concepts.addBeliefVersion(updated.name, {
        value: updated.newValue,
        validFrom: new Date().toISOString().slice(0, 7),
      }, userId);
    }

    // DevStyle nodes (only from dev sessions)
    if (extracted.concepts.devStyles) {
      for (const style of extracted.concepts.devStyles) {
        await this.upsertVersionedConcept(style.name, style.value, "DevStyle", userId);
      }
    }

    // Step 4b (2026-10-23 Ethan · Letta 式画像块)：把这一段蒸出的新事实并进该用户的常驻画像 —— 什么值得长期带在身边由模型自己判断
    await this.rethinkProfile(sessionKey, userId, extracted, conversationTime);

    // Step 5: Archive session buffer to daily history (instead of deleting)
    // 分段时只归档刚处理完的那一段；缓冲不认识 archiveHead 就整份归档（剩余部分不再蒸馏，只留在历史里）
    let more = false;
    const buffer = this.sessionBuffer as { archiveHead?: (key: string, head: string) => Promise<boolean> };
    if (partial && typeof buffer.archiveHead === "function") {
      more = await buffer.archiveHead(sessionKey, head);
    } else {
      if (partial) log.warn({ sessionKey, dropped: active.length - head.length }, "Session buffer cannot archive a head piece — the rest is archived without distillation");
      await this.sessionBuffer.archive(sessionKey);
    }
    log.info({ sessionKey, ...(partial ? { piece, more } : {}) }, "Distillation complete");

    // L3 changed → cold-start anchor for this user is stale. Fires on every
    // path that calls distillSession on THIS instance (in-process batch,
    // dashboard manual distill); the worker path is covered in distillViaWorker.
    this.notifyDistilled([userId]);
    return more;
  }

  /**
   * Versioned-concept write aligned with the realtime path: if the concept
   * already exists, APPEND a belief version (preserving history); only create
   * with a fresh single-element history when absent. Writing a single-element
   * history through upsert on an existing node would previously wipe the
   * accumulated history (concept-graph ON MATCH overwrite — also fixed there).
   */
  private async upsertVersionedConcept(
    name: string,
    value: string,
    nodeType: ConceptNodeType,
    userId: string,
  ): Promise<void> {
    const validFrom = new Date().toISOString().slice(0, 7);
    const existing = await this.concepts.get(name, userId);
    if (existing) {
      const history = existing.beliefHistory ?? [];
      const latest = history[history.length - 1];
      if (latest && latest.value === value) {
        return; // unchanged — no duplicate version
      }
      await this.concepts.addBeliefVersion(name, { value, validFrom }, userId);
      return;
    }
    await this.concepts.upsert({
      name,
      userId,
      nodeType,
      properties: {},
      beliefHistory: [{ value, validFrom }],
    });
  }

  /**
   * 2026-10-23 · 画像块重写：当前块 + 这一段的候选事实（片段摘要 + 概念）→ 模型给出新块（上限 PROFILE_MAX_CHARS，一行一事、自选分组、带日期、
   * 新事实推翻旧事实只留新的）。没有新事实且块不是旧库转换来的 ⇒ 不调模型。
   * 额度：不单独准入 —— 只在一段已被准入、抽取已经做完之后才跟一次，所以每日最多与抽取调用同数（DESIGN「席位记忆配额」注明）；
   * 单独再记一次会让 `daily_distill_calls` 的语义从「抽取次数」变成「抽取 + 重写」，smoke:memory-quota P1 按抽取次数守着。
   * 模型回了空 ⇒ 保留现块（不让一次坏回复抹掉画像）。失败不影响这一段蒸馏的其余步骤（图存储不可用除外）。
   */
  private async rethinkProfile(sessionKey: string, userId: string, extracted: DistillationResult, conversationTime: string): Promise<void> {
    if (!this.profiles) return;
    const facts = profileFactsFromDistillation(extracted);
    const current = this.profiles.get(userId);
    const migrated = current?.updatedBy === "migrate";
    if (facts.length === 0 && !migrated) return;
    const input: ProfileRethinkInput = { current: current?.text ?? "", facts, date: conversationTime.slice(0, 10), maxChars: PROFILE_MAX_CHARS, migrated };
    try {
      const raw = this.profileRethinker ? await this.profileRethinker(input) : await this.rethinkProfileWithModel(input);
      const next = fitProfileText(normalizeProfileText(stripCodeFences(raw)), PROFILE_MAX_CHARS);
      if (!next) {
        if (input.current) log.warn({ userId }, "profile rethink returned empty — keeping the current profile");
        return;
      }
      const block = this.profiles.set(userId, next, "distill");
      log.info({ userId, version: block.version, chars: next.length, facts: facts.length, migrated }, "profile block rethought");
    } catch (err) {
      if (err instanceof GraphUnavailableError) throw err;
      log.warn({ userId, err }, "profile rethink failed (non-fatal)");
    }
  }

  private async rethinkProfileWithModel(input: ProfileRethinkInput): Promise<string> {
    const result = await this.intelligence.withRole("extraction").chat({
      systemPrompt: profileRethinkSystemPrompt(input),
      messages: [{ role: "user", content: profileRethinkUserMessage(input) }],
      temperature: 0,
      responseFormat: "text",
    });
    return result.content;
  }

  /** Cheap name lists of the user's existing concepts (extraction prompt context). */
  private async loadKnownConcepts(userId: string): Promise<KnownConcepts> {
    const MAX_NAMES = 50; // bound the prompt size
    try {
      const [skills, domains, beliefs, devStyles] = await Promise.all([
        this.concepts.getByType("Skill", userId),
        this.concepts.getByType("Domain", userId),
        this.concepts.getByType("Belief", userId),
        this.concepts.getByType("DevStyle", userId),
      ]);
      return {
        skills: skills.slice(0, MAX_NAMES).map((c) => c.name),
        domains: domains.slice(0, MAX_NAMES).map((c) => c.name),
        beliefs: beliefs.slice(0, MAX_NAMES).map((c) => c.name),
        devStyles: devStyles.slice(0, MAX_NAMES).map((c) => c.name),
      };
    } catch (err) {
      // 图存储出事不能当成「没有已知概念」接着去调模型
      if (err instanceof GraphUnavailableError) throw err;
      log.warn({ err, userId }, "Failed to load known concepts for extraction context");
      return { skills: [], domains: [], beliefs: [], devStyles: [] };
    }
  }

  /** Use LLM to extract structured information from session content */
  private async extractFromSession(
    content: string,
    conversationTime: string,
    knownConcepts?: KnownConcepts,
  ): Promise<DistillationResult> {
    const extractor = this.intelligence.withRole("extraction");
    const isDevSession = content.includes("[dev]");

    // Format conversation date for the LLM
    const convDate = new Date(conversationTime);
    const dateStr = convDate.toISOString().slice(0, 10); // YYYY-MM-DD
    const weekday = ["日", "一", "二", "三", "四", "五", "六"][convDate.getDay()];

    const devStylesInstruction = isDevSession
      ? `
   - devStyles: Array of { name, value } — the user's development habits, problem-solving approaches, preferred architecture patterns, coding style preferences observed in the dev session. Examples: { name: "错误处理策略", value: "倾向优雅降级而非抛异常" }, { name: "重构策略", value: "偏好小步重构，每次只改一个关注点" }. Only extract clearly demonstrated patterns, not one-off actions.`
      : "";

    const devStylesJsonHint = isDevSession
      ? `, "devStyles": [...]`
      : "";

    // Existing concepts: lets the LLM tell belief UPDATES (→ updatedBeliefs,
    // matching the EXACT existing name) apart from genuinely new concepts.
    const knownParts: string[] = [];
    if (knownConcepts) {
      if (knownConcepts.skills.length > 0) knownParts.push(`- skills: ${knownConcepts.skills.join(", ")}`);
      if (knownConcepts.domains.length > 0) knownParts.push(`- domains: ${knownConcepts.domains.join(", ")}`);
      if (knownConcepts.beliefs.length > 0) knownParts.push(`- beliefs: ${knownConcepts.beliefs.join(", ")}`);
      if (knownConcepts.devStyles.length > 0) knownParts.push(`- devStyles: ${knownConcepts.devStyles.join(", ")}`);
    }
    const knownConceptsBlock = knownParts.length > 0
      ? `

**Already-known concepts for this user (from previous sessions):**
${knownParts.join("\n")}
When the user expresses a CHANGE to one of the known beliefs, report it in updatedBeliefs using the EXACT known name (not a paraphrase). Only put genuinely NEW items (not already listed above) in skills/domains/beliefs.`
      : "";

    const result = await extractor.chat({
      messages: [{ role: "user", content }],
      systemPrompt: `You are a memory distillation system. Analyze the conversation below and extract ONLY genuinely important, reusable information. Most casual conversations should produce empty arrays.

**CRITICAL — Temporal grounding:**
This conversation took place on ${dateStr} (星期${weekday}).
All relative time references MUST be resolved to absolute dates in your summaries:
- "明天" → the day after ${dateStr}
- "昨天" → the day before ${dateStr}
- "下周" → the week after ${dateStr}
- "今天" → ${dateStr}
Example: If user said "明天去新宿", write "计划${new Date(convDate.getTime() + 86400000).toISOString().slice(0, 10)}去新宿", NOT "明天去新宿".

1. **fragments**: Key pieces of information worth remembering long-term. For each:
   - summary: concise description (1-2 sentences, with absolute dates)
   - emotionTag: one of "positive", "negative", "neutral", "curious", "frustrated"
   - isNewKnowledge: true ONLY if this is genuinely new, personal, or unique information. false for trivial Q&A, greetings, arithmetic, general knowledge questions, or anything that can be easily re-asked.

2. **events**: Significant episodes ONLY (meaningful problem-solving, important decisions, real learning moments). For each:
   - eventType: one of "problem_solving", "learning", "decision", "discussion", "creation"
   - outcome: what happened / what was decided (with absolute dates)
   - involvedConcepts: list of skill/domain names involved
   - isSignificant: true ONLY for events that reflect real user goals, preferences, or meaningful interactions. false for trivial exchanges like simple Q&A, arithmetic, greetings, or casual chat.
   - relatedFragmentIndices: 0-based indices into YOUR fragments array above, marking which fragments this event arose from. Use [] when unclear.

3. **concepts**: Knowledge about the user
   - person: ONLY if the user explicitly reveals the name/title they want to be called. Extract as { name }. Language, style, and other traits belong in beliefs.
   - skills: new skills the user mentioned THEY have or are learning — an array of plain strings (the skill names)
   - domains: genuine interest areas the user expressed — an array of plain strings
   - beliefs: explicitly stated preferences or opinions — an array of { name, value }, both strings
   - updatedBeliefs: changed opinions — an array of { name, oldValue, newValue }, all strings${devStylesInstruction}${knownConceptsBlock}

Rules:
- Be VERY selective. When in doubt, don't extract.
- Return empty arrays if the conversation is trivial (greetings, simple Q&A, arithmetic, small talk)
- Only extract what the USER revealed, not what the AI said
- Concepts should only include things the user explicitly stated about themselves
- NEVER use relative time words (明天/昨天/今天/下周/上周) in summaries — always use absolute dates

Reply with the JSON object only — no reasoning, explanation or code fence before or after it. It must match this structure:
{
  "fragments": [...],
  "events": [{ ..., "relatedFragmentIndices": [0, 2] }],
  "concepts": { "person": null or { "name": "..." }, "skills": [...], "domains": [...], "beliefs": [...], "updatedBeliefs": [...]${devStylesJsonHint} }
}`,
      responseFormat: "json",
      temperature: 0,
    });

    try {
      const parsed = parseLLMJson<DistillationResult>(result.content);
      // Something parsed but it isn't the extraction object (a reply cut off
      // mid-JSON leaves only an inner value parseable): same as unparseable.
      if (!["fragments", "events", "concepts"].some((k) => k in asRecord(parsed))) {
        throw new Error("not a distillation object");
      }
      return parsed;
    } catch {
      log.error({ rawContent: result.content.slice(0, 300) }, "Failed to parse distillation result");
      return {
        fragments: [],
        events: [],
        concepts: { person: undefined, skills: [], domains: [], beliefs: [], updatedBeliefs: [] },
      };
    }
  }

  // ─── State Persistence ──────────────────────────────────────────────────

  private async loadState(): Promise<DistillState> {
    try {
      const text = await readFile(this.statePath, "utf-8");
      return JSON.parse(text) as DistillState;
    } catch {
      return {
        lastDistillAt: new Date(0).toISOString(),
        distillRange: {
          from: new Date(0).toISOString(),
          to: new Date(0).toISOString(),
        },
      };
    }
  }

  private async saveState(state: DistillState): Promise<void> {
    await writeFile(this.statePath, JSON.stringify(state, null, 2), "utf-8");
  }
}
