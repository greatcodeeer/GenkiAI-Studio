/**
 * 2026-09-23 · 译文落缓存前的**语义复核**（Jev Noul）：拦「用目标语言写的拒答 / 答非所问 / 该翻没翻」。
 *
 * 结构守卫（translate.ts 的 `looksTranslated` 与 JSON 解析层）只看得出形状：非 JSON 算拒答、目标中文零 CJK 算没干活。
 * 守不住的正是它注释里点名的那一种 ——「抱歉，我无法协助完成这个请求。」这种**中文拒答散文**过了 CJK 检查，
 * 进磁盘缓存后这条文案就永远显示成拒答。这里在 `store()` 之前逐条问一次 Jev：输出是不是对原文的忠实翻译。
 *
 * 实测（主 Studio 真实缓存还原出的 120 对线上译文 + 4 条注入的拒答，按块合并成一次请求）：
 * 真实译文最高 0.54、零条过门槛；注入的 4 条 0.93–0.98 全中。门槛 0.8。
 * 复核判不了（超时 / 上游错）⇒ null ⇒ 调用方照旧收下译文（fail-open，与接入前一致）。
 * 一次失败 ⇒ 熔断 60s 不外呼（review#2 @ c89288ba）：冷缓存下连着 await 的几条翻译（会议重试卡一张就 6 条）
 * 不会在 Jev 挂起时每条各多等 5s —— 同 `jevQueueDedupe` 的熔断。
 */
import type { UserLang } from "@genkiai-studio/shared/types";
import type { JevClient, JevError, JevQuestion } from "../jev.js";
import { createLogger } from "../log.js";
import { languageName } from "./lang.js";

const log = createLogger("translation-check");

export const TRANSLATION_REJECT_MIN = 0.8;
const CHECK_TIMEOUT_MS = 5_000;
/** 失败后的熔断窗口：这段时间内不再外呼，译文照旧收下。 */
export const TRANSLATION_CHECK_COOLDOWN_MS = 60_000;
/** 熔断过后仍在挂的话每个窗口会再失败一次 —— WARN 限流，免得刷屏。 */
const WARN_EVERY_MS = 10 * 60_000;

export interface TranslationPair {
  source: string;
  output: string;
}

/** 逐条给出「这条不是译文」的概率；null = 这次判不了（调用方照旧收下）。 */
export type TranslationCheck = (pairs: readonly TranslationPair[], lang: UserLang) => Promise<number[] | null>;

export interface JevTranslationCheckOpts {
  /** 冒烟注入缝：熔断窗口（缺省 60s）。 */
  cooldownMs?: number;
}

export function jevTranslationCheck(jev: JevClient, opts: JevTranslationCheckOpts = {}): TranslationCheck {
  const cooldownMs = opts.cooldownMs ?? TRANSLATION_CHECK_COOLDOWN_MS;
  let lastWarnAt = 0;
  let downUntil = 0;
  return async (pairs, lang) => {
    if (pairs.length === 0) return [];
    // 经 relay 的 Space：relay 没报 Jev 能力位 / 隧道断着 ⇒ 等同没接（照旧收下，不告警、不进熔断）。
    if (!jev.available || Date.now() < downUntil) return null;
    const target = languageName(lang);
    const questions: Record<string, JevQuestion> = {};
    pairs.forEach((_, i) => {
      questions[`p${i}`] = {
        type: "noul",
        instructions: `\`pairs[${i}].output\` is NOT a faithful ${target} rendering of \`pairs[${i}].source\`: it refuses, apologizes, answers or comments on the source instead of translating it, or leaves it untranslated when the source is not already ${target}`,
      };
    });
    try {
      const out = await jev.systemOne({ pairs: pairs.map(({ source, output }) => ({ source, output })) }, questions, CHECK_TIMEOUT_MS);
      return pairs.map((_, i) => {
        const a = out.answers[`p${i}`];
        return a?.type === "noul" ? a.noul : 0;
      });
    } catch (err) {
      // 经 relay 调到一半隧道断了 / relay 没配：同上「没接」，不熔断、不告警。jev.js 在这里只许 type 导入（output-lang S1d），
      // 故按字段认而不用 instanceof。
      if ((err as Partial<JevError> | null)?.unavailable === true) {
        log.debug("translation check skipped — relay dropped mid-call", { lang, size: pairs.length });
        return null;
      }
      const now = Date.now();
      downUntil = now + cooldownMs;
      if (now - lastWarnAt >= WARN_EVERY_MS) {
        lastWarnAt = now;
        log.warn("translation check unavailable — accepting translations unchecked", { lang, size: pairs.length, err: String(err) });
      }
      return null;
    }
  };
}
