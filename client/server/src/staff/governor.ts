/**
 * 席位的 token 账本（T109 面A 起）。
 *
 * 2026-09-07 Ethan 拍板共享 Staff 整体退役：这里原有的自主巡视闸门（预算 / 静默时段 / 日上限 /
 * 最小间隔，`patrolGate` / `inQuietHours` / `mutedOf`）随巡视一起删除 —— Assistant 只在主人的
 * 一对一房间里按需应答，没有自主发言可以闸。留下的只有"今日花了多少 token"的记账
 * （staff 帧 runtime.spentTokens 展示口径）。
 */

export interface PatrolLedger {
  /** 今日（本地时区日界）已消耗 token（in+out 合计） */
  spentTokens: number;
  /** 遗留字段（巡视时代的主动发言计数）；现恒 0，保留只为老账本 JSON 读得回来 */
  postsToday: number;
  /** 遗留字段（上一次主动发言时刻）；现恒 0 */
  lastPostAt: number;
}

/** 账本 kv 键（按本地时区日界翻篇；换日即新账本）。 */
export function ledgerKey(staffId: string, nowMs: number, tz?: string): string {
  const d = new Date(nowMs);
  const day = tz
    ? new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(d)
    : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  return `staff.ledger.${staffId}.${day}`;
}

export function parseLedger(raw: string | null): PatrolLedger {
  if (!raw) return { spentTokens: 0, postsToday: 0, lastPostAt: 0 };
  try {
    const v = JSON.parse(raw) as Partial<PatrolLedger>;
    return {
      spentTokens: typeof v.spentTokens === "number" ? v.spentTokens : 0,
      postsToday: typeof v.postsToday === "number" ? v.postsToday : 0,
      lastPostAt: typeof v.lastPostAt === "number" ? v.lastPostAt : 0,
    };
  } catch {
    return { spentTokens: 0, postsToday: 0, lastPostAt: 0 };
  }
}
