/**
 * 输出语言的**唯一装配点**（2026-08-20 Ethan 拍板「彻底清理多处提取」）：
 * Output Lang（users.lang）→ 任何面向人的语言拼接（引擎指令、助手指令、会议指令、翻译目标）
 * 只许从这个模块出。曾散在 templates/assistant/summarize/ws-hub 四处的
 * `=== "zh-CN" ? …` 三元已收敛到 `languageName` 一处。
 *
 * 罐头文案不再维护 zh/en 双份（pickBi/BiText 已删，2026-07-10 那套单语双段的续章）：
 * 正文只写英文一份，出口经 `Translator`（chat/translate.ts，sonnet 轻量一次性调用）
 * 按读者的 Output Lang 翻译 —— 新增语言不再改动任何文案表。
 */
import type { UserLang } from "@genkiai-studio/shared/types";

/** Output Lang → 语言英文名（prompt 指令与翻译目标共用；lang 未设按 **English** 兜底 ——
 *  与引擎 submitterDirective 一致，2026-07-10 用户拍板）。 */
export function languageName(lang: UserLang | null | undefined): string {
  return lang === "zh-CN" ? "Simplified Chinese" : "English";
}

/** T124：cron 触发的对话轮**零语言设定**（与引擎侧 submitterAttribution 同口径）——整节
 *  消失而不是留个空标题。普通轮按提问者 Output Lang 给硬性回复语言。 */
export function replyLanguageSection(lang: UserLang, cronTriggered: boolean): string {
  if (cronTriggered) return "";
  return `## Reply language (hard requirement)\nReply in ${languageName(lang)}.\n\n`;
}
