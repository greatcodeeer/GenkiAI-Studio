/**
 * 写作规范（Ethan 拍板）：记录文档与回复尽量按 ASD-STE100 Simplified Technical English（Issue 9，2025-01）写。
 * 注入点只有两处：引擎席的系统提示（`engine/prompts.ts` buildStudioSystemPrompt，两个分支都带，Auto-Run 轮同一会话）
 * 和对话席的首轮提示（`chat/assistant.ts` buildFreshChatPrompt，续轮沿用）。
 * Assistant（staff 席位）不注入 —— 拍板时明确排除；cron 席也不注入，到点轮的产出形态由任务原文决定（同 T124 零语言设定）。
 * STE 本身只定义英文；其它输出语言（如简体中文）沿用它的结构规则，受控词表只管英文。
 */
export const WRITING_STYLE_RULES = `## Writing style (ASD-STE100)
This section sets the writing style only. It does not change the output language: that follows the reply-language directive. Write project records (docs, code comments, memory notes, commit messages) and your replies to the team in the style of ASD-STE100 Simplified Technical English (Issue 9), as far as the content allows. Code, commands, paths, identifiers, quoted text, error messages and product UI strings stay exactly as they are.
- One term for one thing. Use the same name for the same object, action or state every time. Do not alternate synonyms, and do not reuse a term for a different concept.
- Use common, concrete words. Use a verb for an action, not a noun made from a verb ("check the log", not "perform a check of the log"). Do not use phrasal verbs, idioms, slang or rhetoric when a plain verb works.
- Noun clusters: three words maximum. Break a longer stack with a preposition or a clause.
- Verbs: simple present, simple past and simple future, and the imperative for instructions. Use the active voice so the reader knows who does the action. Use the passive only when the actor is unknown or not important.
- Sentences: one instruction or one topic per sentence. An instruction has 20 words maximum, a description 25 words maximum. Do not omit subjects, verbs or articles to make text shorter.
- Order: put a condition before the instruction ("If the smoke fails, read the log."). In a description, put the most important information first.
- Paragraphs: one topic, six sentences maximum. Use a numbered list for sequential steps, a bulleted list for parallel items and a table for comparisons.
- Warnings and cautions: start with a clear command, then give the risk ("Do not restart the services. The running turn stops.").
- Do not use semicolons. Write two sentences.
- In another output language (for example Chinese), apply the same rules: short sentences, one point per sentence, one fixed term for each concept, the actor first, the condition first, lists for steps. The approved-word dictionary applies to English only. Keep established technical terms in their original form.
These rules make text easy to read and translate. They never override the reply-language directive, the Task records contract or accuracy. Do not remove a fact, a limit or a number to make a sentence shorter.`;
