import type { CliAccountQuota } from "@genkiai-studio/shared/types";
import { cachedAccountsQuota } from "./account-usage.js";
import { readClaudeAccounts } from "./claude-account.js";
import { switchCliAccount } from "./cli-credentials.js";
import { readCodexAccounts } from "./codex-account.js";
import type { CliUsageProvider } from "./cli-usage.js";
import { createLogger } from "./log.js";

const log = createLogger("quota-heal");

/**
 * T127 · 额度耗尽自愈的**选人**与**换人**两件事。
 *
 * 病灶：两个引擎早就认得出 CLI 账号额度拒绝（`cli-usage.ts` 的 `logCliUsageLimitRejection`），
 * 但消费端只有一条日志 —— run 就那么失败作废了。这里补上「还有别的账号吗」这半。
 *
 * **归属纪律（这条是地基，不是风格）**：能不能用一个账号，只认 `account-usage.ts` 采到的
 * **那个账号自己**的 live 读数。读不到就是不可用 —— 绝不拿另一个账号的百分比顶替，也绝不
 * 因为"注册表里有这一行"就当它有余量。判据与 `cli-usage.ts` 的展示/归因面同源。
 *
 * **换人不重启（W6 + 2-8）**：`switchCliAccount` 当场改镜像的活跃账号 + 凭据版本 +1（新起的席位带新账号的 `tag.account`，令牌由接入端本地并入），
 * 接入端随后落注册表；活流按版本重建，跑着的那一轮不打断（与 `/api/cli-accounts` 的 switch 同一条路）。
 *
 * **Gemini 不换人**：它的账号没有额度读数，按上面的归属纪律一个候选都认不出来 —— 选人恒为 null、换人恒拒，撞限的 run 停在原账号上等人续跑。
 */

/** 认定"还有余量"的水位。100% 是打满，95 以上按打满算——切过去立刻又被拒毫无意义。 */
const HEADROOM_MAX_PERCENT = 95;

export interface HealCandidate {
  id: string;
  label: string;
  /** 该账号 live 读数里**最紧**的那一档百分比（用于日志/留痕，选人已按它排过序）。
   *  W6 · `-1` = 令牌账号，没有读数（令牌 scope 不含 usage API）—— 排在所有有读数的账号之后。 */
  worstPercent: number;
}

/** W6 · 令牌账号没有读数，选人只能靠记忆挡住 A→B→A 的空转：因撞限被切走的账号在 Claude 的 5 小时窗内不再选。 */
const LIMIT_COOLDOWN_MS = 5 * 60 * 60_000;
const limitHitAt = new Map<string, number>();

/** 冒烟用：清掉撞限记忆（模块态在同一实例的多段之间共享）。 */
export function resetQuotaHealMemoryForTest(): void {
  limitHitAt.clear();
}

/** 这份读数里最紧的一档；任何一档缺 percent 都不算数（读不到 ≠ 有余量）。
 *  导出仅供冒烟直驱（T131 的 stale 守卫格）。 */
export function worstPercentOf(quota: CliAccountQuota | undefined, provider: CliUsageProvider): number | null {
  // T131：stale = last-good 留影，不是 live 读数 —— 归属纪律（T127）只认 live，
  // 拿几分钟前的旧百分比去选切换目标，可能切到一个实际已打满的账号上。
  if (!quota?.ok || quota.stale) return null;
  const windows = provider === "claude" ? [quota.fiveHour, quota.sevenDay, quota.fable] : [quota.sevenDay];
  const seen = windows.filter((w) => w && typeof w.percent === "number").map((w) => w!.percent as number);
  if (seen.length === 0) return null;
  return Math.max(...seen);
}

/**
 * 同 provider 里还有余量的账号（不含当前在用的那个）。挑最松的一个；一个都没有 ⇒ null。
 * 快照缺席（live 采集停用/还没采到）同样 ⇒ null：**没有读数就是不可用**。
 */
export function pickAccountWithHeadroom(
  provider: CliUsageProvider,
  /** 2-8 起不用（注册表在接入端，选人读镜像）；形参留着，调用方与冒烟的签名不变。 */
  _repoRoot: string,
  snapshot = cachedAccountsQuota(),
  now = Date.now(),
): HealCandidate | null {
  if (!snapshot || provider === "gemini") return null;
  const state = provider === "claude" ? readClaudeAccounts() : readCodexAccounts();
  const quotas = provider === "claude" ? snapshot.claude : snapshot.codex;
  const candidates: HealCandidate[] = [];
  for (const account of state.accounts) {
    if (account.id === state.active) continue; // 当前这个刚被拒，不用再问
    // W6 review#2 #1 · 冷却对**每个**候选都算、先于读数形态：刚被切走的账号（撞限 5h 内）不回头 —— 文件账号的缓存
    // 读数可能还是撞限前那份低百分比（采集 5min TTL、读数总比事实晚），只按读数会在 A/B 之间来回抖。
    const hit = limitHitAt.get(`${provider}:${account.id}`) ?? 0;
    if (hit && now - hit < LIMIT_COOLDOWN_MS) continue;
    const quota = quotas[account.id];
    const worst = worstPercentOf(quota, provider);
    if (worst === null) {
      // W6 · 令牌账号眼下还没读数（有读数的令牌账号 2026-09-28 起走上面的百分比分支）。ok ⇒ 候选（排最后）；其余照旧跳过。
      if (!(provider === "claude" && quota?.ok && quota.tokenOnly)) continue;
      candidates.push({ id: account.id, label: account.label, worstPercent: -1 });
      continue;
    }
    if (worst >= HEADROOM_MAX_PERCENT) continue;
    candidates.push({ id: account.id, label: account.label, worstPercent: worst });
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => {
    const ua = a.worstPercent < 0;
    const ub = b.worstPercent < 0;
    if (ua !== ub) return ua ? 1 : -1;
    return a.worstPercent - b.worstPercent;
  });
  return candidates[0]!;
}

export interface SwitchResult {
  ok: boolean;
  /** 切换前的活跃账号 id（留痕用：从谁切到谁）。 */
  from: string;
  message?: string;
}

/**
 * W6（决议 40 ④）：换人走 `switchCliAccount` —— 镜像当场换人 + 凭据版本 +1（接入端落注册表），**不重启**；活流下一轮自然换人、
 * 跑着的那一轮不打断。被切走的那个记进撞限记忆（令牌账号选人靠它）。2-8：身份核对读镜像，切换由接入端落注册表（镜像先换、接入端后确认）。
 */
export function switchActiveAccount(provider: CliUsageProvider, _repoRoot: string, accountId: string, now = Date.now()): SwitchResult {
  if (provider === "gemini") return { ok: false, from: "", message: "Gemini accounts are not switched automatically" };
  const before = provider === "claude" ? readClaudeAccounts() : readCodexAccounts();
  if (!before.accounts.some((a) => a.id === accountId)) return { ok: false, from: before.active, message: `Unknown ${provider} account: ${accountId}` };
  if (before.active === accountId) return { ok: false, from: before.active, message: "already active" };
  try {
    // 2-8 · 镜像当场换人（新席位立刻带新账号的 tag.account）；接入端的确认不等 —— Auto-Run 的收尾不该卡在一次往返上。接入端拒了 ⇒ 镜像已拨回，这里只落日志
    switchCliAccount(provider, accountId).confirmed.catch((err: unknown) => log.warn("quota switch rejected by the machine agent — mirror rolled back", { provider, accountId, reason: err instanceof Error ? err.message : String(err) }));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log.warn("quota switch failed", { provider, accountId, reason: message });
    return { ok: false, from: before.active, message };
  }
  limitHitAt.set(`${provider}:${before.active}`, now);
  log.info("quota switch done", { provider, from: before.active, to: accountId });
  return { ok: true, from: before.active };
}

/**
 * T127 · **生产接线本身**（grade#1 R1：接线只写在 main.ts 的 lambda 里时，冒烟只能打桩，
 * 于是「把 provider 写死成 claude」这种改动照样全绿 —— codex 被拒时永远切不过去）。
 * 收进这里之后，冒烟拿到的就是生产那一份：provider 必须**原样透传**给选人与换人两侧。
 */
export function createQuotaHeal(opts: { repoRoot: string }): {
  pick: (provider: CliUsageProvider) => HealCandidate | null;
  switchTo: (provider: CliUsageProvider, accountId: string) => SwitchResult;
} {
  return {
    pick: (provider) => pickAccountWithHeadroom(provider, opts.repoRoot),
    switchTo: (provider, accountId) => switchActiveAccount(provider, opts.repoRoot, accountId),
  };
}
