const CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

export type ClaudeEffort = (typeof CLAUDE_EFFORTS)[number];

export function resolveClaudeEffort(value: string | null | undefined, fallback: string = "max"): string {
  const trimmed = value?.trim();
  if (!trimmed) return fallback;
  if (/^-\d+$/.test(trimmed)) {
    // 负索引简写：-1=max … -5=low。显式换算防两个坑：Number("-0") 是 -0（.at(-0)
    // 会取到 "low"），越界负数（-6…）静默回退而非取错档。
    const idx = CLAUDE_EFFORTS.length + Number(trimmed);
    return (idx >= 0 && CLAUDE_EFFORTS[idx]) || fallback;
  }
  return trimmed;
}

/** 设置表单态归一：空/未设 → ""（表示「跟随默认」），其余同 resolveClaudeEffort。
 *  web ProjectSettingsModal 与 mobile ProjectSettingsSheet 共用（勿再各自复制）。 */
export function normalizeEffortSetting(value: string | null | undefined): string {
  return value == null || value.trim() === "" ? "" : resolveClaudeEffort(value);
}

export function formatClaudeEffortLabel(value: string | null | undefined, empty: string = "—"): string {
  const trimmed = value?.trim();
  if (!trimmed) return empty;
  return resolveClaudeEffort(trimmed);
}
