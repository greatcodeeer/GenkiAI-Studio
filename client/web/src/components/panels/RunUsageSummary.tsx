/**
 * T64 · run 用量台账的 web 展示：执行状态条尾部的 run 级汇总 + runLog 行内用量后缀。
 * 数据源 = 服务端记进 runLog 的结构化字段（"done" 条目 = 全 run 合计行，各引擎轮条目 = 明细）。
 * 无 store/i18n 依赖（与 QuotaRow 同一条理由）—— usage-ledger 渲染冒烟在 node 里
 * renderToStaticMarkup 这只组件，别把带副作用的 import 加进来。
 */
import type { RunLogEntry } from "@genkiai-studio/shared";

/** 毫秒 → 人话时长（秒级分辨率；<1s 显示 ms —— 别四舍五入成 "0s" 假装没花时间）。 */
export function fmtDurMs(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${s % 60 ? ` ${s % 60}s` : ""}`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

/** runLog 单条的用量后缀（"420↑ 40↓ · 12s"）。降级条目只有时长；两样都没有返回 ""。 */
export function entryUsageLabel(l: RunLogEntry): string {
  const parts: string[] = [];
  if (l.usage) parts.push(`${l.usage.inputTokens}↑ ${l.usage.outputTokens}↓`);
  if (typeof l.durationMs === "number") parts.push(fmtDurMs(l.durationMs));
  return parts.join(" · ");
}

/** run 级汇总（最后一条带台账的 "done" 条目）：`Σ 2520↑ 240↓ tok · 48s`。
 *  run 未完成或旧数据（无台账字段）→ 不渲染，没有占位符。
 *  全程降级（usage 帧缺失）的 run 只有总时长 —— **缺席而不是 0**，别把没数据画成零花费。 */
export function RunUsageSummary({ runLog }: { runLog: RunLogEntry[] }) {
  let done: RunLogEntry | undefined;
  for (let i = runLog.length - 1; i >= 0; i--) {
    const l = runLog[i]!;
    if (l.phase === "done" && (l.usage !== undefined || typeof l.durationMs === "number")) {
      done = l;
      break;
    }
  }
  if (!done) return null;
  return (
    <span
      className="run-usage-summary"
      style={{ marginLeft: "auto", color: "var(--text-3)", fontSize: 11, whiteSpace: "nowrap" }}
      title={done.usage?.model}
    >
      {done.usage ? `Σ ${done.usage.inputTokens}↑ ${done.usage.outputTokens}↓ tok · ` : "Σ "}
      {fmtDurMs(done.durationMs ?? 0)}
    </span>
  );
}
