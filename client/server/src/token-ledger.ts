/**
 * W6（决议 40 ⑦，2026-09-25）· 按项目的 token 台账 —— 「谁把额度烧掉的」的唯一记账口。
 *
 * - 单一入口 `noteTokenUsage(projectId, provider, channel, usage)`：cli-session 在 result 帧结算时喂（Claude 账号通道记 subscription、
 *   网关通道记 platform；自建端点不进来）、codex-session 在 turn/completed 喂（`thread/tokenUsage/updated` 的 total 相邻增量，通道按
 *   spawn 时定格的 `platformBilled`）。
 * - `channel`（2026-10-26，Ethan：切到 API KEY 之后按项目的统计要独立计算）= 这一笔的钱从哪出：`platform`（平台额度的 Vercel AI Gateway key）
 *   或 `subscription`（订阅账号）。读侧一次只看一条通道，两边的数永远不相加；加列之前的存量行由 db.ts 的迁移一律归 subscription。
 * - 小时桶 upsert 进 sqlite `token_usage(project_id, provider, channel, hour, input, output, turns)`；保留 8 天（每小时顺手清一次）；
 *   项目删除时随 `deleteProjectData` 走。
 * - 读侧：`usageProjectTotals(channel)` 给 Status 面板（近 7 天、同一项目两家 provider 合成一行、按总量降序、带名字；12 行截断在 `scopeCliUsage`
 *   按收件人裁剪之后；cli-usage 按当前计费模式选通道）；`usageLeaders()` 给撞限留痕（auto-run 那句「本周烧量前几名」，按 provider 分，只看
 *   subscription —— 撞的是账号的额度）。
 * 记账失败只记日志，绝不影响轮结算。
 */
import type { CliUsageProjectRow, RunUsage } from "@genkiai-studio/shared/types";
import type { StudioDb } from "./db.js";
import { createLogger } from "./log.js";

const log = createLogger("token-ledger");

export type LedgerProvider = "claude" | "codex" | "gemini";
/** 这一笔的钱从哪出：与 `AiBillingMode` 同名同义（platform = API KEY / subscription = 订阅账号）。 */
export type LedgerChannel = "platform" | "subscription";

const HOUR_MS = 60 * 60_000;
const KEEP_DAYS = 8;
const WINDOW_DAYS = 7;
/** Status 面板每个收件人最多看到的行数 —— 在 `scopeCliUsage`（按收件人裁剪**之后**）截，不在这里截。 */
export const TOP_ROWS = 12;

type LedgerDb = Pick<StudioDb, "tokenUsageAdd" | "tokenUsageSince" | "tokenUsagePrune">;

let deps: { db: LedgerDb; nameOf: (projectId: string) => string | null } | null = null;
let lastPruneAt = 0;

/** bootstrap 调一次（studio.ts）；冒烟可重复调（换库）。 */
export function configureTokenLedger(d: { db: LedgerDb; nameOf: (projectId: string) => string | null } | null): void {
  deps = d;
  lastPruneAt = 0;
}

/** 2026-10-28 · 每笔用量的旁听者（演示账号的每日预算，demo-user.ts）。旁听失败只记日志，不影响记账与轮结算。 */
type UsageListener = (projectId: string, usage: RunUsage, at: number) => void;
let listeners: UsageListener[] = [];
export function onTokenUsage(fn: UsageListener): () => void {
  listeners.push(fn);
  return () => {
    listeners = listeners.filter((l) => l !== fn);
  };
}

export function noteTokenUsage(projectId: string | null | undefined, provider: LedgerProvider, channel: LedgerChannel, usage: RunUsage, at = Date.now()): void {
  if (projectId) {
    for (const fn of listeners) {
      try {
        fn(projectId, usage, at);
      } catch (err) {
        log.warn("token usage listener failed", { projectId, err: err instanceof Error ? err.message : String(err) });
      }
    }
  }
  if (!deps || !projectId) return;
  const input = Math.max(0, Math.floor(usage.inputTokens || 0));
  const output = Math.max(0, Math.floor(usage.outputTokens || 0));
  if (input === 0 && output === 0) return;
  const hour = Math.floor(at / HOUR_MS);
  try {
    deps.db.tokenUsageAdd(projectId, provider, channel, hour, input, output, at);
    // 清理节奏按墙钟（不按 `at`：迟到的旧时间戳不该把节奏拨回去）；第一次记账必清一回
    const wall = Date.now();
    if (wall - lastPruneAt >= HOUR_MS) {
      lastPruneAt = wall;
      deps.db.tokenUsagePrune(Math.floor(wall / HOUR_MS) - KEEP_DAYS * 24);
    }
  } catch (err) {
    log.warn("token usage not recorded", { projectId, provider, channel, err: err instanceof Error ? err.message : String(err) });
  }
}

/**
 * 一条通道、近 `days` 天、按 input+output 降序（sqlite 已排好序，这里只配名字）、**全量**行（按 provider 分行）。
 * review#2 #2 · 12 行的截断不在这里做：快照是全站一份、按收件人裁剪在 `scopeCliUsage`，先截后裁会把普通成员自己
 * 排在全站第 13 名之后的项目整个裁没。`limit` 只留给调用方显式要少量行时用。
 */
export function usageProjectRows(channel: LedgerChannel, now = Date.now(), days = WINDOW_DAYS, limit = Number.MAX_SAFE_INTEGER): CliUsageProjectRow[] {
  if (!deps) return [];
  try {
    const since = Math.floor(now / HOUR_MS) - days * 24;
    return deps.db.tokenUsageSince(since, channel).slice(0, limit).map((r) => ({
      projectId: r.project_id,
      name: deps?.nameOf(r.project_id) ?? r.project_id,
      provider: r.provider === "codex" || r.provider === "gemini" ? r.provider : "claude",
      inputTokens: r.input,
      outputTokens: r.output,
      turns: r.turns,
    }));
  } catch (err) {
    log.warn("token usage rows unavailable", { channel, err: err instanceof Error ? err.message : String(err) });
    return [];
  }
}

/**
 * Status 面板读这一份（cli-usage 按当前计费模式传通道）：同一项目在 claude / codex 上的行合成一行（项目会在两家之间切换，按 provider 分行只会多出同名行），
 * 按合并后的总量降序。`provider` 取烧得多的那一边、`turns` 是两边之和：这两个字段只给还没更新的 iOS 包画旧格式那一行，
 * 新 web / iOS 只画名字与 in / out。
 */
export function usageProjectTotals(channel: LedgerChannel, now = Date.now(), days = WINDOW_DAYS): CliUsageProjectRow[] {
  const byProject = new Map<string, CliUsageProjectRow>();
  // usageProjectRows 已按总量降序 ⇒ 每个项目先到的那一行就是烧得多的 provider
  for (const r of usageProjectRows(channel, now, days)) {
    const sum = byProject.get(r.projectId);
    if (!sum) {
      byProject.set(r.projectId, { ...r });
      continue;
    }
    sum.inputTokens += r.inputTokens;
    sum.outputTokens += r.outputTokens;
    sum.turns += r.turns;
  }
  return [...byProject.values()].sort((a, b) => b.inputTokens + b.outputTokens - (a.inputTokens + a.outputTokens));
}

/** 撞限留痕：该 provider 的**账号**近 `days` 天用量最高的项目（降序）—— 撞的是订阅账号的额度，所以只看 subscription 通道。 */
export function usageLeaders(provider: LedgerProvider, now = Date.now(), days = WINDOW_DAYS): Array<{ projectId: string; tokens: number }> {
  return usageProjectRows("subscription", now, days)
    .filter((r) => r.provider === provider)
    .map((r) => ({ projectId: r.projectId, tokens: r.inputTokens + r.outputTokens }));
}
