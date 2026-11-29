/**
 * **输入长度契约 —— 按字段的「语义」分类，不是按它落在哪张表里。**
 *
 * ## 这个文件为什么存在（bugfind #1 @ `99b07dd2`，2026-08-01）
 * cron 的 `prompt` 曾被写入点就地 `.slice(0, 4000)` 静默裁短：HTTP 回 200、
 * `genkiai-cron` 打印 `created`，而库里那条指令断在句子中间 —— **后半段从未存在过，
 * 且没有任何一层比较过「我给的」和「存下的」**。
 *
 * 根因不是"少了一句校验"。是这三件事叠在一起：
 *  1. **指令类字段与描述类字段在代码里都只是 `string`** —— 语义差别从来没被表达过；
 *  2. 长度策略**散落在每一个写入点**（全仓当时有 5 处各写各的 `slice(0, 4000)`）；
 *  3. **"裁剪型归一化"与"拒收型校验"没有分层** —— `.slice()` 直接生成落库的权威值，
 *     随后的校验只问"裁完之后还非空吗"，**超长输入被归一化成了一个合法的短输入**。
 *
 * 讽刺的是这个仓库早就写下了正确的原则，就在 `ws-hub.ts` 同一个函数里、隔着五行：
 * 「明确报错而不是静默丢：定时任务是"你以为它在跑"的东西，静默失败最伤」。
 * 那条原则**只写在注释里，没有落到它旁边那一行代码上**。这个文件就是让它落下来。
 *
 * ## 两类字段，处置方式不同，**不许混**
 *
 * - **指令类**（`INSTRUCTION_MAX`）：这段文字将来**会被当成命令执行** ——
 *   cron prompt 到点直接拼成 `@GenkiAI <prompt>` 发进聊天。**超限必须拒收**：
 *   截断它等于让后半段指令从未存在，
 *   而调用方以为自己成功了。
 * - **描述类**（`DESCRIPTIVE_MAX`）：只用于展示或参考，**且后面还有人把关**
 *   （例如会议抽出的候选项，要过两轮人工勾选才入队）。可以截断，
 *   但**必须标注**——把 `truncated` 带出去，让界面/CLI 说得出来。
 *
 * ## 上限的取值
 * `INSTRUCTION_MAX = 32000` 是 Ethan 2026-08-01 拍板的。原先那个 4000 **没有任何出处**：
 * 建表是 `prompt TEXT NOT NULL`（无长度约束）、协议只声明 `prompt: string`，
 * `git log -S` 显示它随 cron 初版一起进来而 commit message 只字未提。
 * 之所以不干脆取消上限：**没有上限就没有兵强**，一个跑飞的输入能把库写爆。
 * 32000 的意义是"正常指令撞不到，异常输入撞得到"。
 */

/** 指令类字段上限 —— **超了必须拒收**，绝不裁短。 */
export const INSTRUCTION_MAX = 32_000;

/** Feature/Bug 的 title 与 details 共用上限；按 Unicode code point，而不是 UTF-16 code unit。 */
export const QUEUE_FIELD_MAX = 10_000;

/**
 * 一张 ask 卡最多几个问题。
 *
 * **这个数字有两处消费者，必须同源**：MCP 工具 schema 的 `maxItems`（第一道，模型侧）与
 * 服务端 `/internal/ask` 入口的校验（第二道，谁绕过 schema 都拦得住）。
 * 从前服务端那道是 `.slice(0, 10)` —— **超出的决策问题静默不问**，
 * 而卡照常弹出、模型照常拿到一个"成功"，那几个问题从此不存在。
 */
export const MAX_ASK_QUESTIONS = 10;

/**
 * 「翻译」按钮一次请求最多几条字串 / 共多少字符（`POST /api/projects/:id/translate`；字符按 `String.length` 数）。
 *
 * **这两个数字有两处消费者，必须同源**：服务端入口的双闸（超了 400 / 413），与客户端按组翻译时的归组封顶
 * （`translate-group.ts`：一组装不下的续行自己起一组）。客户端按另一个数归组，超限的那一组就永远翻不了 ——
 * 重试发的还是同一份请求。
 */
export const TRANSLATE_MAX_TEXTS = 200;
export const TRANSLATE_MAX_CHARS = 60_000;

/** 描述类字段上限 —— 可以裁，但**裁了必须说**。 */
export const DESCRIPTIVE_MAX = 4_000;

/** 指令类字段的校验结论。 */
export type InstructionCheck = { ok: true; value: string } | { ok: false; length: number; max: number; message: string };

/** 队列字段的拒收结论；`field` 让 Web/iOS/MCP 都能指出到底是哪一个输入错了。 */
export type QueueFieldCheck =
  | { ok: true; value: string; length: number }
  | { ok: false; field: "title" | "details"; length: number; max: number; message: string };

export function unicodeCodePointLength(value: string): number {
  return Array.from(value).length;
}

/** title 是单行字段：换行及其两侧空白折成一个空格，再裁首尾空白；绝不裁正文。 */
export function normalizeQueueTitle(raw: unknown): string {
  return String(raw ?? "").replace(/\s*[\r\n]+\s*/g, " ").trim();
}

/** details 是多行字段：只裁首尾空白，内部换行与内容原样保留。 */
export function normalizeQueueDetails(raw: unknown): string {
  return String(raw ?? "").trim();
}

function checkQueueField(field: "title" | "details", value: string): QueueFieldCheck {
  const length = unicodeCodePointLength(value);
  if (length > QUEUE_FIELD_MAX) {
    const label = field === "title" ? "Title" : "Details";
    return {
      ok: false,
      field,
      length,
      max: QUEUE_FIELD_MAX,
      message: `${label} is ${length} characters — the limit is ${QUEUE_FIELD_MAX}. It was NOT saved; shorten it and try again (nothing is silently cut).`,
    };
  }
  return { ok: true, value, length };
}

export function checkQueueTitle(raw: unknown): QueueFieldCheck {
  return checkQueueField("title", normalizeQueueTitle(raw));
}

export function checkQueueDetails(raw: unknown): QueueFieldCheck {
  return checkQueueField("details", normalizeQueueDetails(raw));
}

/**
 * 校验一个**指令类**字段：`trim` 之后超过上限就拒收，**并把实际长度与上限一起报回去** ——
 * 只说"太长了"而不说"长了多少"，调用方还是得自己二分着试。
 *
 * **注意它只 trim、不 slice**：这正是根因里"裁剪型归一化"要被拆掉的那一半 ——
 * 返回的 `value` 要么是完整的，要么根本没有返回值。
 */
/** 校验一个**保留原文**的指令类字段（T124 cron 备注）：只判长度与「全空白 ⇒ 空」，
 *  内容**零 trim** —— 备注随 prompt 原文下发，边缘空白（如首行缩进）也是用户写的。
 *  空判定仍看 trim 后（全空白备注 = 没有备注，「空零附加」语义靠它成立）。 */
export function checkVerbatimInstruction(raw: unknown, field: string): InstructionCheck {
  const value = String(raw ?? "");
  if (value.length > INSTRUCTION_MAX) {
    return {
      ok: false,
      length: value.length,
      max: INSTRUCTION_MAX,
      message: `${field} is ${value.length} characters — the limit is ${INSTRUCTION_MAX}. It was NOT saved; shorten it and try again (nothing is silently cut).`,
    };
  }
  return { ok: true, value: value.trim() ? value : "" };
}

export function checkInstruction(raw: unknown, field: string): InstructionCheck {
  const value = String(raw ?? "").trim();
  if (value.length > INSTRUCTION_MAX) {
    return {
      ok: false,
      length: value.length,
      max: INSTRUCTION_MAX,
      message: `${field} is ${value.length} characters — the limit is ${INSTRUCTION_MAX}. It was NOT saved; shorten it and try again (nothing is silently cut).`,
    };
  }
  return { ok: true, value };
}

/**
 * 裁一个**描述类**字段，并**如实回报有没有裁过**。
 *
 * 调用方**必须**用 `truncated` 做点什么（带进响应 / 打进日志 / 在界面上说出来）——
 * 拿到它却扔掉，等于把静默截断又写了一遍。
 */
export function capDescriptive(raw: unknown, max: number = DESCRIPTIVE_MAX): { value: string; truncated: boolean } {
  const value = String(raw ?? "");
  return value.length > max ? { value: value.slice(0, max), truncated: true } : { value, truncated: false };
}

/**
 * 数组型的"只取前 N 个"同样不许静默 —— 回报被丢掉了几个。
 *
 * 这一族当初藏得比长度截断更深：附件只处理前 20 个、genkiai-file 只收前 10 项、
 * 多问题 ask 只取前 10 个（**超出的决策问题静默不问**）——
 * 调用方看到的都是"成功"，而丢掉的那部分从来没有出现在任何地方。
 */
export function capList<T>(items: readonly T[], max: number): { items: T[]; dropped: number } {
  return items.length > max ? { items: items.slice(0, max), dropped: items.length - max } : { items: [...items], dropped: 0 };
}

/**
 * T163 · 从**模型自由文本**里把误落进来的一次「参数投递」捞出去。
 *
 * 事故（2026-08-23，crypto-market 的 `askmt5q6k3eSGHag6kesTUqkIIr`）：一张 ask 卡的正文尾部
 * 长着 `</question>` + `<parameter name="options">[…三个选项…]`，而那张卡真正落下的是
 * `{"options":0}` —— **三颗按钮根本没到卡上**，人只能自己打字。
 *
 * 成因在**上游**：模型把闭合标签写成了 CLI 解析器不认的语法（`</question>` 与
 * `<parameter name="options">` 两种语法不同族），解析器没在预期位置看到终止符，继续往后吃，
 * 把选项块一并吞进了 `question` 的值。那一步本仓够不着 —— 但**我们是最后一公里**：
 * 证据明晃晃就在文本里（一个 `<parameter name="X">` 后面跟着一段**能解析成 X 应有形状**的内容），
 * 而我们从来不看。
 *
 * 所以这里做两件事，而不是一件：**把脚手架从正文里切掉**，并**把那次投递还原到它该在的字段**。
 * 只做前者的话正文是干净了，可按钮依旧没有 —— 那不是修好，是把证据也擦了。
 *
 * **判据是「这里嵌着一次参数投递」，不是某个标签名**（不许退化成一张标签黑名单：
 * 黑名单永远数不全还没被人写出来的写法）。三条同时成立才算：
 *  ① 有一个 `<parameter name="X">` 开启标签；
 *  ② 从它开始**一直到文本末尾**读得出来的是**纯粹的一次（或连续多次）投递** ——
 *     中间不许混进投递之外的字，末尾只允许空白；
 *  ③ 每段内容都**解析得出结构**（JSON）。
 *
 * **② 是那条阴性对照的承重点**：正文里**合法引用**这串标签的文本（比如本 bug 的报告原文，
 * 它把出事的卡片正文整段引在中间、后面还接着"这对话是出现在了 crypto-market 中"）
 * **后面还有内容**，因此不满足②，一个字都不会被动。过度剥离是这道闸天然的失败方向，
 * 宁可漏捞也不能绞掉人家正经写的话。
 *
 * **已知边界（如实写在这里，不假装没有）**：
 *  · 若有人把一段畸形投递**原样引在文本最末尾**、后面再不接任何字，本函数会把它当成真投递捞走；
 *  · 投递内容**解析不出结构**（不是 JSON）时一律不认 —— 那种畸形捞不到。
 * 两处都是"宁可漏捞、不要绞掉人家正经写的话"这一侧的选择：过度剥离是这道闸天然的失败方向。
 *
 * **已知缺口**：唯一调用方是 ask 卡（`internal-ask.ts` 的 `salvage`）；消息正文、bug 摘要、队列标题
 * 这些同样来自模型自由文本的出口都没接这道闸 —— 要不要扩过去是一个还没拍板的范围决定。
 */
export interface ScaffoldingSalvage {
  /** 清理后的正文。**没捞到任何东西时逐字节等于原文**（连 trim 都不做）。 */
  text: string;
  /** 捞出来的参数：键 = `<parameter name="X">` 的 X，值 = 那段内容解析后的结果（解析不出就是原始字符串）。 */
  recovered: Record<string, unknown>;
}

const PARAM_OPEN_RE = /<parameter\s+name\s*=\s*"([\w-]+)"\s*>/;
/** 游离的闭合标签（`</question>` 这种）—— 它是"投递从这里开始"的更早锚点。 */
const STRAY_CLOSE_RE = /<\/[\w-]+>\s*$/;
const PARAM_CLOSE = "</parameter>";

/**
 * 把 `<parameter name="X">…` 开始的那一段读成**一次或多次纯投递**。
 *
 * **这是那条阴性对照的承重实现**：只要余量里混着投递之外的字（比如有人把出事的卡片正文
 * 整段引在中间、后面还接着"这对话是出现在了 crypto-market 中"），就 `null` —— 一个字都不动。
 * 判据要的是"这里嵌着一次投递"，而"嵌着"意味着**这一段从头到尾就是投递本身**。
 *
 * 每段的内容必须**解析得出结构**（JSON）。这条同时兼作宽度闸：解析不出就不认，
 * 宁可漏捞也不能绞掉人家正经写的话 —— 过度剥离是这道闸天然的失败方向。
 */
function parseDeliveries(rest: string): Array<{ name: string; value: unknown }> | null {
  const parts: Array<{ name: string; value: unknown }> = [];
  let i = 0;
  while (i < rest.length) {
    if (!rest.slice(i).trim()) break; // 末尾只剩空白 ⇒ 收工
    const m = /^\s*<parameter\s+name\s*=\s*"([\w-]+)"\s*>/.exec(rest.slice(i));
    if (!m) return null; // 冒出了投递之外的东西 ⇒ 整段不认
    i += m[0].length;
    const nextOpen = rest.indexOf("<parameter", i);
    const close = rest.indexOf(PARAM_CLOSE, i);
    const end = close >= 0 && (nextOpen < 0 || close < nextOpen) ? close : nextOpen >= 0 ? nextOpen : rest.length;
    const body = rest.slice(i, end).trim();
    let value: unknown;
    try {
      value = JSON.parse(body);
    } catch {
      return null; // 解析不出结构 ⇒ 不认（见上：宁可漏捞）
    }
    parts.push({ name: m[1]!, value });
    i = end === close ? end + PARAM_CLOSE.length : end;
  }
  return parts.length > 0 ? parts : null;
}

export function salvageToolScaffolding(raw: string): ScaffoldingSalvage {
  const text = String(raw ?? "");
  const m = PARAM_OPEN_RE.exec(text);
  if (!m || m.index < 0) return { text, recovered: {} };

  const parts = parseDeliveries(text.slice(m.index));
  if (!parts) return { text, recovered: {} };

  // 投递的起点：优先取它前面那个游离闭合标签（`…板。</question>` 的 `</question>`），
  // 那样连那半截标签一起切干净；没有就从 `<parameter` 本身切。
  const before = text.slice(0, m.index);
  const strayAt = STRAY_CLOSE_RE.exec(before);
  const cutAt = strayAt ? before.length - strayAt[0].length : m.index;

  const recovered: Record<string, unknown> = {};
  for (const part of parts) recovered[part.name] = part.value;
  return { text: text.slice(0, cutAt).replace(/\s+$/, ""), recovered };
}
