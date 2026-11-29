/**
 * 2026-10-25 · AI 计费方式（Ethan）：owner 第一次进 Space 先选 —— **平台额度**（UI 名 API KEY：开通即赠 $5 的 Vercel AI Gateway key，无需登录）或
 * **订阅账号**（UI 名 Subscription：自己的 Claude / Codex CLI 登录，CLI 账号配置归在这一栏下）。两端共用的状态与判定都在这里：
 *   - `aiBillingChoicePending(meta)`：服务端报了 aiBilling、还没选、且此刻能走平台额度 ⇒ 前置选择卡该出现（owner 视角；账号引导卡让位）。
 *   - `chooseAiBilling(mode)`：POST 之后 refreshMeta（meta.aiBilling / cliAccounts 都从服务端来，不在本地猜）。
 *   - 平台额度模式下不再弹账号引导卡（`accountSetupPromptVisible` 读这里的 `accountPromptSuppressed`）。
 */
import { create } from "zustand";
import type { AiBillingMeta, AiBillingMode, CliAccountsMeta, ServerMeta } from "./types.js";
import { api, metaSessionGuard, sameMetaSession, refreshMeta, useAuthStore } from "./stores.js";
// 与 cli-login-flow.ts 互相引用（它读这里的 accountPromptSuppressed）：两边都只在调用时用到，ESM 循环引用无害
import { cliAccountsNeedSetup } from "./cli-login-flow.js";

interface AiBillingState {
  busy: boolean;
  /** 最近一次选择失败的文案（null = 无错）。 */
  error: string | null;
  /** 本会话内 owner 点过「以后再说」的前置选择卡（刷新 / 冷启动归零）。 */
  dismissed: boolean;
}

export const useAiBillingStore = create<AiBillingState>(() => ({ busy: false, error: null, dismissed: false }));

/** Ethan 2026-10-26：API KEY 栏（前置选择卡与 Status 块）给出 Vercel 的价格页 —— 网关按供应商牌价计 token、零加价。两端同一个链接。 */
export const AI_GATEWAY_PRICING_URL = "https://vercel.com/docs/ai-gateway/pricing";

/** 门户充值页的路径（relay `TOPUP_PAGE_PATH` 同值）。 */
export const AI_BILLING_TOPUP_PATH = "/subscriptions/topup";

/**
 * Ethan 2026-10-26：AI BILLING 卡 API KEY 段在「Vercel pricing」右边给「Top up」链接 —— 直接跳门户的充值页并指定好这个 Space
 * （`<门户 origin>/subscriptions/topup?space=<Space 名>`）。门户 origin 取 `meta.portalUrl`（服务端按本次请求的 Host 推的 `…/console`，取其 origin）；
 * Space 名取 `meta.tenant`。母舰（没有 tenant）/ 老服务端（没有 portalUrl）⇒ null ⇒ 不画链接。
 */
export function aiBillingTopUpUrl(meta: Pick<ServerMeta, "portalUrl" | "tenant"> | null | undefined): string | null {
  const tenant = meta?.tenant?.trim();
  if (!tenant || !meta?.portalUrl) return null;
  let origin: string;
  try {
    origin = new URL(meta.portalUrl).origin;
  } catch {
    return null;
  }
  if (!/^https?:\/\//.test(origin)) return null;
  return `${origin}${AI_BILLING_TOPUP_PATH}?space=${encodeURIComponent(tenant)}`;
}

/** UI 上两种模式的名字（Ethan 2026-10-26 定名：API KEY / Subscription）。iOS 无 i18n 层直接用；web 的 en 表 `run.aiBillingModePlatform` / `run.aiBillingModeSubscription` 与之逐字相同。 */
export function aiBillingModeLabel(mode: AiBillingMode): string {
  return mode === "platform" ? "API KEY" : "Subscription";
}

export function dismissAiBillingPrompt(): void {
  useAiBillingStore.setState({ dismissed: true });
}

export function resetAiBillingPrompt(): void {
  useAiBillingStore.setState({ dismissed: false, error: null, busy: false });
}

/** meta 里与计费有关的那一格（两端的 host 只传这一格；`ServerMeta` 本身也满足）。 */
export type AiBillingMetaSlice = Pick<ServerMeta, "aiBilling"> | { aiBilling?: AiBillingMeta | null } | null | undefined;
/** 前置选择卡的判定还要看账号面：两家都已登录的存量 Space 不打扰（Status 面板那一行随时切）。 */
export type AiBillingPromptMeta = Pick<ServerMeta, "aiBilling" | "cliAccounts"> | { aiBilling?: AiBillingMeta | null; cliAccounts?: CliAccountsMeta | null } | null | undefined;

/** owner 还要先选：服务端给了 aiBilling、`mode === null`、且此刻平台额度可选。旧服务端 / 母舰 / relay 没配 ⇒ false（走老的账号引导）。 */
export function aiBillingChoicePending(meta: AiBillingMetaSlice): boolean {
  const b = meta?.aiBilling;
  return !!b && b.mode === null && b.platformAvailable;
}

/** 账号引导卡该不该让位：平台额度模式下不弹（没有账号也能跑），前置选择还没做时也不弹（先选）。 */
export function accountPromptSuppressed(billing: AiBillingMeta | null | undefined): boolean {
  if (!billing) return false;
  return billing.mode === "platform" || (billing.mode === null && billing.platformAvailable);
}

/** 前置选择卡此刻该不该显示（两端共用）：owner + 还要选 + 账号面还欠着（两家都登录了的存量 Space 不打扰）+ 本会话没关过 + 没有登录模态在飞。 */
export function aiBillingPromptVisible(args: { meta: AiBillingPromptMeta; isOwner: boolean; dismissed: boolean; flow: unknown }): boolean {
  return args.isOwner && !args.dismissed && !args.flow && aiBillingChoicePending(args.meta) && cliAccountsNeedSetup(args.meta?.cliAccounts);
}

/** 回执只写入发出请求的会话。 */
function applyBilling(sameSession: () => boolean, billing: AiBillingMeta): boolean {
  const st = useAuthStore.getState();
  if (!sameSession() || !st.meta) return false;
  useAuthStore.setState({ meta: { ...st.meta, aiBilling: billing } });
  return true;
}

/** owner 的选择：POST → 刷 meta。失败落 `error`（卡 / Status 块端出来），返回 false。 */
export async function chooseAiBilling(mode: AiBillingMode): Promise<boolean> {
  if (useAiBillingStore.getState().busy) return false;
  const sameSession = metaSessionGuard();
  useAiBillingStore.setState({ busy: true, error: null });
  try {
    const { billing } = await api.setAiBilling(mode);
    if (!sameSession()) return false;
    if (!applyBilling(sameSession, billing)) {
      useAiBillingStore.setState({ busy: false, error: null });
      return false;
    }
    await refreshMeta();
    if (!sameSession()) return false;
    useAiBillingStore.setState({ busy: false, error: null });
    return true;
  } catch (err) {
    if (sameSession()) useAiBillingStore.setState({ busy: false, error: err instanceof Error ? err.message : String(err) });
    return false;
  }
}

/** Status 面板「Refresh」：问一次用量并把 meta.aiBilling 换成新值（失败不改 meta，只返回 false）。 */
export async function refreshAiBillingUsage(): Promise<boolean> {
  const sameSession = metaSessionGuard();
  try {
    const { billing } = await api.aiBillingUsage();
    return applyBilling(sameSession, billing);
  } catch {
    return false;
  }
}

// 切换账号或 Space 时清除原会话的选择与提示。
useAuthStore.subscribe((s, prev) => {
  if (!sameMetaSession(s, prev)) resetAiBillingPrompt();
});

/** 「$1.04 of $5 used」一类的短句；没问到用量 ⇒ 只给上限。 */
export function aiBillingCreditsLabel(billing: AiBillingMeta): string {
  const usd = (n: number) => `$${n.toFixed(2).replace(/\.00$/, "")}`;
  if (billing.grantedUsd === null) return "";
  if (billing.spentUsd === null) return `${usd(billing.grantedUsd)} included`;
  return `${usd(Math.min(billing.spentUsd, billing.grantedUsd))} of ${usd(billing.grantedUsd)} used`;
}
