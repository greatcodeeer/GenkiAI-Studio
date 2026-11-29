/**
 * 2026-09-23 · Feature/Bug 队列的**语义查重**（Jev Choice）。
 *
 * 从前查重只有一条：标题 trim + 小写后**全等**（`Hub.queueAdd` 的 `dedupeLiveTitle`）。换个说法就漏 ——
 * 主项目最近 120 条里有 5 对真重复（「拖拽改置顶」「APNs 零重试」「cron 夜巡被 stall 砍死」…）全从这条缝进来。
 * 这里在全等之外再问一次 Jev：「新条目和哪条未完结项是同一件事？都不是就选 none」。
 *
 * 口径（误合并 = 人提的事被静默吞掉，比漏一条重复贵得多）：
 * - 只对**未完结**（pending / running）项比 —— 与全等查重同一个母集；已完成的同题新单可能是回归，不算重复。
 * - 只有 `confidence ≥ SEMANTIC_DUPLICATE_MIN_CONFIDENCE` 才算命中；低于门槛、none、Jev 不可用 ⇒ 照常入队。
 *   实测（主项目真实 100 条候选，11 例）：≥0.85 的判定全对；真重复里有两例落在 0.71 / 0.78，按门槛放过 = 照旧多建一条。
 * - 新条目送标题 + detail 前 600 字；候选只送标题（context 越干净判得越准，Jev 自己的准则）。
 * - 挡在立案路径上（audit @ 5b7c587b R1）：单次上限 4s；一次失败 ⇒ 短熔断 60s，期间直接 null、不外呼 —— Jev 挂起时
 *   一批会议立案或连着几次 create 不会每条各等满一次超时。整批的总预算在调用方（`Hub.fileChatItemsChecked`）。
 */
import type { QueueItem } from "@genkiai-studio/shared/types";
import { JEV_MAX_CHOICES, JevError, type JevClient } from "./jev.js";
import { createLogger } from "./log.js";

const log = createLogger("queue-dedupe");

export const SEMANTIC_DUPLICATE_MIN_CONFIDENCE = 0.85;
/** 立案路径上等它的上限：暖连接 ~250ms，4s 还没回来就当不可用、照常入队。 */
export const SEMANTIC_DEDUPE_TIMEOUT_MS = 4_000;
/** 一批会议立案整批的查重预算；花完后剩下的条目只走标题全等查重。 */
export const SEMANTIC_DEDUPE_BATCH_BUDGET_MS = 6_000;
/** 失败后的熔断窗口：这段时间内不再外呼，直接按「判不了」照常入队。 */
export const SEMANTIC_DEDUPE_COOLDOWN_MS = 60_000;
const NEW_DETAIL_CHARS = 600;
const CANDIDATE_TITLE_CHARS = 220;
const NONE = "none";

export interface SemanticDuplicate {
  item: QueueItem;
  confidence: number;
}

/** Hub 注入的查重口：null = 没命中 / 判不了（调用方照常入队）。`timeoutMs` 缺省 = 单次上限，批量路传剩余预算。 */
export type SemanticDedupe = (
  projectId: string,
  candidate: { title: string; detail: string },
  live: readonly QueueItem[],
  timeoutMs?: number,
  /** T311 ② · 并进本次查重各行日志的字段（`/internal/queue/manage` 传它那一发的 rid，与 `http slow` 行对得上） */
  logFields?: Readonly<Record<string, string>>,
) => Promise<SemanticDuplicate | null>;

export interface JevQueueDedupeOpts {
  /** 冒烟注入缝：熔断窗口（缺省 60s）。 */
  cooldownMs?: number;
}

export function jevQueueDedupe(jev: JevClient, opts: JevQueueDedupeOpts = {}): SemanticDedupe {
  const cooldownMs = opts.cooldownMs ?? SEMANTIC_DEDUPE_COOLDOWN_MS;
  let downUntil = 0;
  return async (projectId, candidate, live, timeoutMs = SEMANTIC_DEDUPE_TIMEOUT_MS, logFields = {}) => {
    // 经 relay 的 Space：relay 没报 Jev 能力位 / 隧道断着 ⇒ 等同没接（不外呼、不告警、不进熔断）。
    if (live.length === 0 || !jev.available) return null;
    if (Date.now() < downUntil) {
      log.debug("semantic duplicate check skipped — cooling down after a failure", { ...logFields, project: projectId });
      return null;
    }
    // 选项上限 255（含 none）：超出时取最近建的那些 —— 重复立案几乎总是冲着最近的条目来的。
    const pool = [...live].sort((a, b) => b.createdAt - a.createdAt).slice(0, JEV_MAX_CHOICES - 1);
    const criteria: Record<string, string> = {};
    for (const q of pool) criteria[q.id] = q.title.slice(0, CANDIDATE_TITLE_CHARS);
    criteria[NONE] = "No existing item covers the same underlying work";
    try {
      const out = await jev.systemOne(
        { new_item: { title: candidate.title, detail: candidate.detail.slice(0, NEW_DETAIL_CHARS) } },
        {
          duplicate_of: {
            type: "choice",
            instructions:
              "Which existing queue item describes the SAME underlying work as `new_item` (use its title and detail): the same root problem or the same requested change, even if worded differently or in another language? Choose none if no item is the same work; merely related topics are not duplicates.",
            criteria,
          },
        },
        Math.min(timeoutMs, SEMANTIC_DEDUPE_TIMEOUT_MS),
      );
      const answer = out.answers["duplicate_of"];
      if (answer?.type !== "choice") return null;
      const match = answer.choice === NONE ? null : pool.find((q) => q.id === answer.choice) ?? null;
      const hit = !!match && answer.confidence >= SEMANTIC_DUPLICATE_MIN_CONFIDENCE;
      // 只写 id / 置信度 / 耗时，不写标题（用户内容不进日志）。
      log.info("semantic duplicate check", {
        ...logFields,
        project: projectId, candidates: pool.length, choice: match ? match.id : NONE, confidence: answer.confidence,
        verdict: hit ? "duplicate" : match ? "below_threshold" : "none", ms: out.ms, model: out.model,
      });
      return hit ? { item: match!, confidence: answer.confidence } : null;
    } catch (err) {
      // 经 relay 调到一半隧道断了 / relay 没配：同上「没接」，不熔断、不告警 —— 重连后立刻可用。
      if (err instanceof JevError && err.unavailable) {
        log.debug("semantic duplicate check skipped — relay dropped mid-call", { ...logFields, project: projectId, err: err.message });
        return null;
      }
      downUntil = Date.now() + cooldownMs;
      log.warn("semantic duplicate check unavailable — filing without it", { ...logFields, project: projectId, err: String(err), cooldownMs });
      return null;
    }
  };
}
