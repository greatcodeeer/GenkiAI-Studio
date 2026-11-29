/**
 * CLI quota 行（从 RunStatusPanel 拆出）：Claude 行 = 5h/7d 两窗，Codex / Fable 行只有 7d。
 * 无 store/i18n 依赖 —— 这也是渲染冒烟能在 node 里 renderToStaticMarkup 的前提，
 * 别把带副作用的 import 加进来。
 *
 * T95 · 这里曾有第三格 `M[..]`（T58 的月度消费额度，tooltip 还带 `$已花/$上限`）。
 * 2026-08-14 Ethan 裁定退场：它量的是**付费额外用量的消费封顶**，与订阅套餐额度无关
 * （套餐额度就是 5h/7d 两窗），不该占额度行的位置。采集端仍在写那份数据 ——
 * **数据还在，这里不再消费它**；反向守卫会把 monthly 真喂进本组件断言产出无 `M[`。
 */
import { isCredentialFailure, type CliAccountQuota, type CliQuotaWindow, type CliUsageWindow } from "@genkiai-studio/shared";

export function QuotaToolRow({
  tool,
  fiveHour,
  sevenDay,
  available,
  now,
  weeklyOnly,
}: {
  tool: string;
  fiveHour: CliUsageWindow | undefined;
  sevenDay: CliUsageWindow | undefined;
  available: boolean;
  now: number;
  /** 该行只展示 7d 窗口：Codex 官方已取消 5h 用量统计（2026-07-13）；Fable 的 5h 上游
   *  压根不存在（oauth/usage 只有 weekly_scoped 的 fable 条目，B40 A0 逐字如此）。 */
  weeklyOnly?: boolean;
}) {
  const fiveHourUsage = formatUsageQuota(available ? fiveHour : undefined);
  const sevenDayUsage = formatUsageQuota(available ? sevenDay : undefined);
  const fiveHourReset = available ? formatRelativeReset(fiveHour?.resetAt, now) : "";
  const sevenDayReset = available ? formatLongReset(sevenDay?.resetAt, now) : "";
  const fiveHourText = formatUsageWindow("5h", fiveHourUsage, fiveHourReset);
  const sevenDayText = formatUsageWindow("7d", sevenDayUsage, sevenDayReset);
  const value = weeklyOnly ? sevenDayText : `${fiveHourText} ${sevenDayText}`;
  return (
    <div className="status-line-row quota-line">
      <span className="status-line-left">
        <span className="status-line-label">{tool}</span>
      </span>
      <span className="status-line-right quota-value" title={value}>
        {!weeklyOnly && (
          <>
            <span>5h[</span>
            <QuotaPercent value={fiveHourUsage} />
            {fiveHourReset && <span> {fiveHourReset}</span>}
            <span>] </span>
          </>
        )}
        <span>7d[</span>
        <QuotaPercent value={sevenDayUsage} />
        {sevenDayReset && <span> {sevenDayReset}</span>}
        <span>]</span>
      </span>
    </div>
  );
}

export function QuotaPercent({ value }: { value: string }) {
  const pct = Number(value.replace("%", ""));
  const tone = Number.isFinite(pct) && pct > 80 ? "danger" : Number.isFinite(pct) && pct > 60 ? "warn" : "ok";
  return <span className={`quota-percent ${tone}`}>{value}</span>;
}

/**
 * T86 · **「没有分母」不是「用量为零」。**
 *
 * 日志兜底（`windowSummary`）只有 tokens/requests/resetAt，结构上就没有 `percent` —— 账号切换后
 * monitor 快照被归属闸丢弃时走的正是这条路。以前这里把缺失的 percent 一律写成 `"0%"`，于是
 * Status 上出现 `5h[0% in 27m]`：倒计时是真的，百分比是编的，用户据此以为"没统计到"
 * （Bug qmsr7i4obZ5sdOPWtAvdEH4Pv，bugfind #1 @ 9cd6c9f6）。
 *
 * 现在只有**真的拿到数**才显示百分比；拿不到显示 `—`（与本文件里 reset 缺失的表示同款）。
 * `percent === 0` 是**真实的零用量**，仍旧显示 `0%` —— 两者必须分得开，把它们并成一种显示
 * （无论并成哪一种）都会重新弄丢一半信息。
 */
export const USAGE_QUOTA_UNKNOWN = "—";

export function formatUsageQuota(window: { percent?: number | null } | null | undefined): string {
  if (typeof window?.percent === "number") return `${Math.max(0, Math.round(window.percent))}%`;
  return USAGE_QUOTA_UNKNOWN;
}

function formatUsageWindow(label: string, usage: string, reset: string): string {
  return `${label}[${usage}${reset ? ` ${reset}` : ""}]`;
}

export function formatRelativeReset(value: number | null | undefined, now: number): string {
  if (!value) return "—";
  return `in ${formatDuration(value, now)}`;
}

export function formatLongReset(value: number | null | undefined, now: number): string {
  if (!value) return "—";
  if (value - now <= 24 * 60 * 60 * 1000) return `in ${formatDuration(value, now)}`;
  return formatAbsoluteReset(value);
}

function formatDuration(value: number, now: number): string {
  const totalMinutes = Math.max(0, Math.ceil((value - now) / 60_000));
  const days = Math.floor(totalMinutes / (24 * 60));
  const hours = Math.floor((totalMinutes - days * 24 * 60) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  return `${minutes}m`;
}

function formatAbsoluteReset(value: number): string {
  const date = new Date(value);
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const hour = date.getHours();
  const minute = date.getMinutes();
  const hour12 = hour % 12 || 12;
  const suffix = hour >= 12 ? "PM" : "AM";
  const time = minute === 0 ? `${hour12}${suffix}` : `${hour12}:${String(minute).padStart(2, "0")}${suffix}`;
  return `${months[date.getMonth()]} ${date.getDate()} ${time}`;
}

/**
 * T128 · CLI ACCOUNTS 行的那一句（`5h 0% in 27m | 7d 98% Aug 27 5AM`）。
 *
 * **刻意住在 USAGE 卡这个文件里**：判据是「账号行与 USAGE 卡逐字相同」，而它此前在
 * `RunStatusPanel.tsx` 自成一套（`Math.floor` + 完全没有重置时间）——97.6% 在 USAGE 显 98%、
 * 在账号行显 97%。同吃 `formatUsageQuota` / `formatRelativeReset` / `formatLongReset` 之后，
 * 两处不可能再漂；时间口径也随之与 USAGE 一致（5h 恒相对、7d ≤24h 相对否则绝对，Ethan 裁定②）。
 *
 * 文案参数化而不是 import i18n：本文件零 store/i18n 依赖是渲染冒烟能在 node 里跑的前提。
 * 采集失败一律经 `quotaErrorText` 出人话（T131 推翻 T128 的「原样透出」口径，未知码兜底、
 * 不编百分比）；**有额度但没有 resetAt 时只出额度**，不留悬空的 `—` 尾巴（判据 R2④）。
 */
export interface AccountQuotaLabels {
  notSignedIn: string;
  /** T131 人话映射（缺省英文，web 调用点可传 i18n 文案）。 */
  signInExpired?: string;
  rateLimited?: string;
  unavailable?: string;
  /** T131 R2：stale（last-good）行尾注 —— 读数照常展示，失败降为尾注。 */
  staleNote?: string;
  unknown?: string;
  /** W6 · 令牌账号（`quota.tokenOnly`）整行文案：没有 5h/7d 窗，不画 `—`。 */
  tokenOnly?: string;
}

/**
 * T131（bugfind #1）：采集失败的错误码 → 人话 —— **机器码绝不直出用户面**（Ethan 2026-08-20
 * 裁定，推翻 T128 R2③ 的「采集失败显示既有 error 文案」口径）。三族：401/403 = 登录态问题
 * （可行动：重登）；429 = 上游限流（瞬态，下一轮采集自动重试）；其余含**任何未知新码**
 * （timeout / fetch_failed / bad_response / codex_bin_not_found / usage_api_5xx / …）一律
 * 兜成「读取失败」——新码出现时最坏也是一句人话，不再需要为每个状态码回来补一次 Bug。
 */
function quotaErrorText(error: string | null, labels: AccountQuotaLabels): string {
  // T149 · `token_*` 一族（token_expired / token_refresh_401 / token_refresh_timeout / …）归**登录态**：
  // 凭据刷不动时重试永远不会成功，说「限流，会重试」是一句兑现不了的承诺（那正是本 bug 的用户面症状）。
  // 判据引 shared 的单一出处（review#1 F2/F3：同一族此前散在采集层/状态灯/文案三处各判各的）
  if (isCredentialFailure(error)) return labels.signInExpired ?? "Sign-in expired";
  if (error === "usage_api_429") return labels.rateLimited ?? "Rate limited — will retry";
  return labels.unavailable ?? "Usage unavailable";
}

export function formatAccountQuota(
  quota: CliAccountQuota | null,
  now: number,
  labels: AccountQuotaLabels,
  /** 与 `QuotaToolRow` 同一口径：codex 只有 7d 窗；claude **恒出 5h 段**（读不到就是 `—`），
   *  只有账号行带 `quota.weeklyOnly`（套餐没有 5h 限额，已验证的 Ultra）时调用方传真、只画 7d —— QUOTA 卡对同一账号也传真。
   *  review#1 · 不按这两条传时，「claude 账号但上游没给 5h 读数」会让账号行少一整段，
   *  而同一份数据在 USAGE 卡上是 `5h[— —]` —— 窗口集合对不上，逐字判据在那一格失守。 */
  weeklyOnly?: boolean,
): string {
  const unknown = labels.unknown ?? USAGE_QUOTA_UNKNOWN;
  if (!quota) return unknown;
  if (!quota.ok) return quota.error === "not_logged_in" ? labels.notSignedIn : quotaErrorText(quota.error, labels);
  // W6 · 令牌账号：上游没有它的 5h/7d 读数（oauth/usage 要的是文件凭据），整行说清是令牌登录，不出 `5h — | 7d —`
  if (quota.tokenOnly) return labels.tokenOnly ?? "Token sign-in";
  const segment = (
    label: string,
    window: CliQuotaWindow | null,
    reset: (value: number | null | undefined, now: number) => string,
    /** 这一档在本 provider 上**存在**（claude 的 5h/7d、codex 的 7d）：存在就必须出这一段，
     *  哪怕整个窗对象是 null —— USAGE 卡对同一份数据出的正是 `5h[— —]`。 */
    expected: boolean,
  ): string | null => {
    // grade#1 R1 · **有这个窗就出这一段**，哪怕读不到 percent —— USAGE 那边是 `5h[— in 27m]`，
    // 这里从前直接把整段丢掉、整行退化成一个 `—`，两处在**窗口粒度**上就对不上了。
    // 读不到 percent 显示 `—`（与 USAGE 同一个 `%s`），重置照常跟在后面。
    if (!window && !expected) return null;
    const usage = formatUsageQuota(window);
    return window?.resetAt ? `${label} ${usage} ${reset(window.resetAt, now)}` : `${label} ${usage}`;
  };
  const parts = [
    ...(weeklyOnly ? [] : [segment("5h", quota.fiveHour, formatRelativeReset, true)]),
    segment("7d", quota.sevenDay, formatLongReset, !weeklyOnly),
  ].filter((part): part is string => part !== null);
  const line = parts.length ? parts.join(" | ") : unknown;
  // T131 R2：stale = 本轮采集失败、窗口是 last-good 真数据 —— 额度照常展示，失败降为尾注。
  return quota.stale ? `${line} ${labels.staleNote ?? "· retrying"}` : line;
}
