/**
 * 一轮 AI 回复的**内部有序过程** —— B16 的核心数据形态。
 *
 * 从前一轮回复会被切成多条消息：服务端在**每个工具调用边界**主动落一段
 * （`assistant.ts` 的 `flushSegment` / `project-session.ts` 的 `persistAssistantTextProgress`），
 * 于是「边说边做」的一轮在时间线上变成 N 条独立回复。全库 57.3% 的轮是这样碎的。
 *
 * 现在一轮**只落一条消息**，正文与工具调用按**真实发生顺序**排在这条消息的 `meta.parts` 里。
 *
 * 为什么不是 `meta.tools: string[]`（那是最顺手的写法）：它能证明"工具没丢"，
 * 却把**顺序丢了** —— 而"保住边说边做的顺序"正是本条需求选择"折叠进回复内部"
 * 而不是"工具 chip 照旧独立留在时间线"的唯一理由。顺序必须是这份结构自己的性质。
 *
 * `message.text` 仍然是**全部正文拼起来的那一段**（`partsText` 产出）：转写过滤
 * （`discussionText` → 模型下一轮读到的东西）、搜索、推送摘要、以及不认识 parts 的
 * 老客户端都读它，不能空着。parts 是给渲染与"过程可展开"用的权威顺序。
 */

export type ReplyPart =
  | { t: "text"; s: string }
  /** 2026-08-26（Meng 指令·总结行）：`at`/`end` = 这次调用的起止毫秒时间戳（epoch）。
   *  起点在 append 时落；终点在**下一件事发生时**收口（下一次工具 = appendToolPart 自动、
   *  正文接管 = appendTextPart / 各席 delta 入口的 closeToolParts）。老消息两者皆缺，
   *  总结行如实只报次数不报时长。
   *  `sub`（2026-09-23 Ethan）= 这次调用出自 Agent 子代理（CLI 帧带 parent_tool_use_id）而非主模型；
   *  缺省 = 主模型。分组在主/子交界处断开，子代理组的总结行把蓝条换成紫条（web/iOS 同口径）。 */
  | { t: "tool"; name: string; s: string; at?: number; end?: number; sub?: true };

/** 追加一段正文。**与紧邻的上一段正文合并** —— 流式增量会一小片一小片到达，
 *  每片各成一 part 的话，parts 会退化成 token 列表、顺序信息被噪音淹没。
 *  正文接在工具组后面 = 工具组就此收口（末尾 open 工具补 `end`）。 */
export function appendTextPart(parts: ReplyPart[], s: string, now: number = Date.now()): ReplyPart[] {
  const text = s.trim();
  if (!text) return parts;
  const closed = closeToolParts(parts, now);
  const last = closed[closed.length - 1];
  if (last && last.t === "text") {
    const merged: ReplyPart = { t: "text", s: `${last.s}\n\n${text}` };
    return [...closed.slice(0, -1), merged];
  }
  return [...closed, { t: "text", s: text }];
}

/** 追加一次工具调用。**永远新起一 part** —— 两次连续工具调用是两件事，合并就丢了次数。
 *  新调用开始 = 上一次调用结束（末尾 open 工具就地补 `end`）。`sub` = 子代理的调用。 */
export function appendToolPart(parts: ReplyPart[], name: string, summary: string, at: number = Date.now(), sub = false): ReplyPart[] {
  return [...closeToolParts(parts, at), { t: "tool", name, s: summary, at, ...(sub ? { sub: true as const } : {}) }];
}

/** 把末尾还没收口的工具 part 补上 `end`（幂等；没有可收的原样返回同一引用）。
 *  各席在"正文开始流出"的入口调它 —— 工具的真实终点是模型开口说话那一刻，
 *  不是下一个 part 落库那一刻（那会把整段正文的生成时间都算进工具时长）。 */
export function closeToolParts(parts: ReplyPart[], now: number = Date.now()): ReplyPart[] {
  const last = parts[parts.length - 1];
  if (!last || last.t !== "tool" || last.at === undefined || last.end !== undefined) return parts;
  return [...parts.slice(0, -1), { ...last, end: Math.max(now, last.at) }];
}

/** 这条消息的正文（`message.text` 就是它）——只取正文段，按顺序拼。 */
export function partsText(parts: ReplyPart[]): string {
  return parts
    .filter((p): p is Extract<ReplyPart, { t: "text" }> => p.t === "text")
    .map((p) => p.s)
    .join("\n\n");
}

/** 这一轮调过几次工具（客户端折叠条上的计数）。 */
export function partsToolCount(parts: ReplyPart[]): number {
  return parts.reduce((n, p) => (p.t === "tool" ? n + 1 : n), 0);
}

/** 从消息 meta 里安全读回 parts。**逐条校验形状**：老消息没有这个字段，
 *  外部写入也可能是任意 JSON —— 读不出合法结构时返回空数组，由调用方回退到 `text`。 */
export function readReplyParts(meta: Record<string, unknown> | undefined): ReplyPart[] {
  const raw = meta?.["parts"];
  if (!Array.isArray(raw)) return [];
  const out: ReplyPart[] = [];
  for (const p of raw) {
    if (!p || typeof p !== "object") continue;
    const o = p as Record<string, unknown>;
    if (o["t"] === "text" && typeof o["s"] === "string") out.push({ t: "text", s: o["s"] });
    else if (o["t"] === "tool" && typeof o["name"] === "string" && typeof o["s"] === "string") {
      const tool: ReplyPart = { t: "tool", name: o["name"], s: o["s"] };
      if (typeof o["at"] === "number") tool.at = o["at"];
      if (typeof o["end"] === "number") tool.end = o["end"];
      if (o["sub"] === true) tool.sub = true;
      out.push(tool);
    }
  }
  return out;
}

/** 渲染层的**交替分组**（2026-08-26 Meng 指令）：连续的工具调用收成一组，
 *  组与正文段按真实发生顺序交替。组内没有时间戳（老消息）时 `secs` 为 null，如实只报次数。
 *  纯函数，web/iOS 两端与冒烟共用。
 *  `sub`（2026-09-23 Ethan）：主模型与子代理的调用分开成组，子代理组渲染成紫条、文案写 subagent calls。
 *  2026-09-24 Ethan「在下一段 AI 输出之前不要交替显示」：两段正文之间的工具调用**最多收成两组**——主模型一组、
 *  子代理一组，按谁先出现排序（主 → 子 → 主 → 子 不再是四条交替的总结行）；`count` 各自累计，`secs` = 各自
 *  **连续段跨度之和**（主模型等子代理干活的那段时间不算进主模型的组；末尾未收口的工具用起点近似，下一帧校准）。
 *  `open` = 这组含着末尾那个还没收口的工具（与 `toolGroupOpen` 同判据）——渲染层据此让位给滚动位，
 *  不再按「最后一组」猜：合并后未收口的可能是先出现的那组。 */
export type ReplyGroup =
  | { t: "text"; s: string }
  | { t: "tools"; count: number; last: { name: string; s: string }; secs: number | null; sub: boolean; open: boolean };

type ToolAcc = {
  count: number;
  last: { name: string; s: string };
  /** 已收进的连续段跨度之和（ms）；`stamped` = 至少一段有起止可算（否则如实报 null） */
  ms: number;
  stamped: boolean;
  runFirstAt: number | null;
  runLastStamp: number | null;
  sub: boolean;
  open: boolean;
};

export function replyGroups(parts: ReplyPart[]): ReplyGroup[] {
  const out: ReplyGroup[] = [];
  let accs: ToolAcc[] = [];
  let cur: ToolAcc | null = null;
  const foldRun = (a: ToolAcc): void => {
    if (a.runFirstAt !== null && a.runLastStamp !== null) {
      a.ms += Math.max(0, a.runLastStamp - a.runFirstAt);
      a.stamped = true;
    }
    a.runFirstAt = null;
    a.runLastStamp = null;
  };
  const flush = (): void => {
    for (const a of accs) {
      foldRun(a);
      out.push({ t: "tools", count: a.count, last: a.last, secs: a.stamped ? Math.max(1, Math.round(a.ms / 1000)) : null, sub: a.sub, open: a.open });
    }
    accs = [];
    cur = null;
  };
  for (const p of parts) {
    if (p.t === "text") {
      flush();
      out.push({ t: "text", s: p.s });
      continue;
    }
    const sub = p.sub === true;
    if (cur && cur.sub !== sub) {
      foldRun(cur);
      cur = null;
    }
    if (!cur) {
      cur = accs.find((a) => a.sub === sub) ?? null;
      if (!cur) {
        cur = { count: 0, last: { name: p.name, s: p.s }, ms: 0, stamped: false, runFirstAt: null, runLastStamp: null, sub, open: false };
        accs.push(cur);
      }
    }
    cur.count += 1;
    cur.last = { name: p.name, s: p.s };
    if (cur.runFirstAt === null && p.at !== undefined) cur.runFirstAt = p.at;
    cur.runLastStamp = p.end ?? p.at ?? cur.runLastStamp;
  }
  if (cur && toolGroupOpen(parts)) cur.open = true;
  flush();
  return out;
}

/** 滚动位两格文案（2026-08-27 Meng 指令）：summary 由 summarizeTool 生成、多数自带
 *  `Name · ` 前缀（chip 单独展示时要这份完整文案），与独立 name 格并排会重复成
 *  "Bash Bash · …"。这里拆成不重复的两格：head 走名字样式（加粗）、rest 走摘要样式，
 *  分隔点保留在 rest 里；summary 不含名字时（TodoWrite / mcp 默认摘要）只出 summary。
 *  纯函数，web/iOS 两端共用。 */
export function tickerText(name: string, summary: string): { head: string; rest: string } {
  if (summary.startsWith(`${name} · `)) return { head: name, rest: summary.slice(name.length + 1) };
  if (!summary || summary === name) return { head: name, rest: "" };
  return { head: "", rest: summary };
}

/** 滚动位是否仍代言当前工具组：本轮消息的 parts 以**未收口的工具**结尾（或消息还没
 *  发布出来）。正文一接管（末尾变 text / end 已落），滚动位就该让位给总结行。 */
export function toolGroupOpen(parts: ReplyPart[]): boolean {
  const last = parts[parts.length - 1];
  if (!last) return true;
  return last.t === "tool" && last.end === undefined;
}
