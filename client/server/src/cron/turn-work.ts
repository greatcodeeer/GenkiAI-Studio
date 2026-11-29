/**
 * T316 ③ · cron 轮的活跃时间拆成「模型来回」与「工具执行」。
 *
 * 病灶（10-15 05:05 JST）：IMD worker check 一轮 280615 ms（同 job p50 11.7 s，agent 行证明 CLI 真跑了 280 s），turn end 的 breakdown 只有
 * 起跑段 procMs 2 / firstFrameMs 1079，剩下 279 s 是模型在想还是工具在跑读不出来。引擎席的 stream-json 帧里 tool_use / tool_result 本来就按
 * id 配对、到达时刻都有：这里只做配对计时，不碰引擎。问人的工具（ask_user / phase_gate）不算工具时间 —— 那段已经是 askWaitMs。
 *
 * T318 C · 最慢的那次还要答得出「是哪条命令、是不是撞了超时」：10-17 / 10-18 两晚「全量smoke夜巡」slowestTool 都是 Bash ≈ 600 s（Bash 的 10 分钟上限），
 * 10-16 AI 文档日检是 Agent 253 s，行里只有 name / ms。所以 use 收入参摘要（Bash 取命令首行、Agent / Task 取 description，其余工具取参数摘要；
 * 前 TOOL_INPUT_SUMMARY_MAX 字、经 summarizeToolInput 抹凭据并折 scratchpad 前缀），result 收回执首行：首行是 claude CLI 的超时回执
 *（`Command did not complete within its 600s timeout and was moved to the background (ID: …)`，is_error 为 false —— 本机会话记录 731 条全是这一种）
 * ⇒ 这次撞了工具的超时（`timedOut`），另计 `toolTimeouts`。只认这句开头：报错正文里碰巧提到 timed out 的（断言文案、日志）不算。
 */
import { isHumanWaitTool, summarizeToolInput } from "../engine/cli-session.js";

/** 最慢那次工具调用：`input` = 入参摘要（见文件头），`timedOut` = 回执首行是 CLI 的超时回执（见 TOOL_TIMEOUT_RE）。 */
export interface SlowestTool {
  name: string;
  ms: number;
  timedOut: boolean;
  input: string;
}

export interface TurnWorkSummary {
  toolCalls: number;
  toolMs: number;
  /** T318 · 回执撞了工具超时的次数（Bash 的 10 分钟上限之类）。 */
  toolTimeouts: number;
  slowestTool: SlowestTool | null;
}

/** turn end `breakdown` 的增量（与冷启动三段并排）。 */
export interface TurnWorkBreakdown {
  modelMs: number;
  toolMs: number;
  toolCalls: number;
  toolTimeouts: number;
  slowestTool?: SlowestTool;
}

/** claude CLI 的工具超时回执（Bash 跑过 timeout 被挪去后台）：首行就以这句开头。 */
export const TOOL_TIMEOUT_RE = /^Command did not complete within its \d+s timeout\b/;

/** 入参摘要：Bash 只取命令的第一行（heredoc / 多行脚本后面全是正文），Agent / Task 取 description（prompt 太长、不说是谁），其余整份参数摘要。 */
export function toolInputBrief(name: string, input: unknown): string {
  const o = input && typeof input === "object" ? (input as Record<string, unknown>) : null;
  if (name === "Bash" && typeof o?.["command"] === "string") return summarizeToolInput((o["command"] as string).split("\n")[0] ?? "");
  if ((name === "Agent" || name === "Task") && typeof o?.["description"] === "string") return summarizeToolInput(o["description"]);
  return summarizeToolInput(input);
}

/** 回执首行（tool_result 的 content 是字符串，或 `[{type:"text", text}]` 块数组）。 */
function firstLineOf(output: unknown): string {
  const text = typeof output === "string"
    ? output
    : Array.isArray(output) ? output.map((b) => (b && typeof b === "object" && typeof (b as { text?: unknown }).text === "string" ? (b as { text: string }).text : "")).join("\n") : "";
  return text.trimStart().split("\n")[0] ?? "";
}

/** 比该 job 近 24 h 基线 p50 慢这么多倍 ⇒ 这一轮的 turn end 即时落 INFO（带 breakdown），不等窗口摘要。 */
export const SLOW_VS_BASELINE_FACTOR = 5;

export class TurnWorkClock {
  private readonly open = new Map<string, { name: string; at: number; input: string }>();
  private calls = 0;
  private toolMs = 0;
  private timeouts = 0;
  private slowest: SlowestTool | null = null;

  /** tool_use 帧：记起点与入参摘要（问人的工具不计；没有 id 的调用只计次数，等不到回执）。 */
  use(toolUseId: string | null, name: string, at: number = Date.now(), input?: unknown): void {
    if (isHumanWaitTool(name)) return;
    this.calls += 1;
    if (toolUseId) this.open.set(toolUseId, { name, at, input: toolInputBrief(name, input) });
  }

  /** tool_result 帧：按 id 配对收口；没见过的 id（问人的工具、轮外帧）不计。回执首行是 CLI 的超时回执 ⇒ 这次撞了超时（`isError` 不看：那条回执不是 error）。 */
  result(toolUseId: string | null, at: number = Date.now(), outcome?: { isError: boolean; output: unknown }): void {
    if (!toolUseId) return;
    const o = this.open.get(toolUseId);
    if (!o) return;
    this.open.delete(toolUseId);
    const timedOut = outcome !== undefined && TOOL_TIMEOUT_RE.test(firstLineOf(outcome.output));
    if (timedOut) this.timeouts += 1;
    this.add(o, Math.max(0, at - o.at), timedOut);
  }

  private add(o: { name: string; input: string }, ms: number, timedOut: boolean): void {
    this.toolMs += ms;
    if (!this.slowest || ms > this.slowest.ms) this.slowest = { name: o.name, ms, timedOut, input: o.input };
  }

  /** 收尾：还没回执的调用（stall 判死、取消）截到此刻（没有回执 ⇒ 说不上超时）。 */
  settle(at: number = Date.now()): TurnWorkSummary {
    for (const [id, o] of this.open) {
      this.open.delete(id);
      this.add(o, Math.max(0, at - o.at), false);
    }
    return { toolCalls: this.calls, toolMs: this.toolMs, toolTimeouts: this.timeouts, slowestTool: this.slowest };
  }
}

/** turn end 的 breakdown 增量：modelMs = activeMs − 冷启动 readyMs − toolMs（取 0 下限：三者各自取时刻，毫秒级误差不造负数）。 */
export function workBreakdown(activeMs: number, readyMs: number | null, work: TurnWorkSummary): TurnWorkBreakdown {
  const modelMs = Math.max(0, activeMs - (readyMs ?? 0) - work.toolMs);
  return { modelMs, toolMs: work.toolMs, toolCalls: work.toolCalls, toolTimeouts: work.toolTimeouts, ...(work.slowestTool ? { slowestTool: work.slowestTool } : {}) };
}

/** 这一轮比该 job 的基线 p50 慢 SLOW_VS_BASELINE_FACTOR 倍（基线不足 / 为 0 ⇒ false）。 */
export function slowVsBaseline(activeMs: number, baselineP50Ms: number | null): boolean {
  return baselineP50Ms !== null && baselineP50Ms > 0 && activeMs > baselineP50Ms * SLOW_VS_BASELINE_FACTOR;
}
