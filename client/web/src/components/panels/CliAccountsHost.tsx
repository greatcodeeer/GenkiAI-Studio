/**
 * CLI 账号的根壳宿主（T132，2026-08-21）：挂在 StudioView 里、与 tab 无关。
 * 1. 居中登录模态（Add / Sign in）——状态在 shared `useCliLoginFlowStore`，Status 面板与引导卡
 *    都只调 shared 动作，这里负责渲染 + 登录进行中的 2s 轻轮询 + 刷新后接回在跑的会话。
 * 2. 无账号引导卡：owner 进 Studio 时 claude/codex 全部未登录 ⇒ 主动出现；「添加账号」一键走
 *    既有 add 流程（草稿账号 + 登录会话 + 居中模态）；「Later」= 本次进入内不再弹（纯内存态：切 tab /
 *    切项目 / 重连都不再弹，刷新归零——设置完成前每次全新进入都该再提醒；rubric R2③）。
 *    判定单源 shared `cliAccountsNeedSetup`。
 */
import { useEffect, useRef } from "react";
import {
  accountSetupPromptVisible,
  AI_GATEWAY_PRICING_URL,
  aiBillingPromptVisible,
  beginCliAccountSetup,
  chooseAiBilling,
  clearCliAccountError,
  dismissAiBillingPrompt,
  useAiBillingStore,
  cliLoginActive,
  cliLoginFlowAccount,
  cliProvidersNeedingSetup,
  closeCliLoginFlow,
  dismissAccountSetupPrompt,
  reconcileCliLoginFlow,
  refreshCliAccounts,
  runCliAccountAction,
  setCliLoginCodeDraft,
  submitCliLoginCode,
  useAccountSetupPromptStore,
  useAuthStore,
  useCliLoginFlowStore,
  useConnectionStore,
} from "@genkiai-studio/shared";
import type { AiBillingMeta, CliAccountProvider, CliAccountsMeta, CliAccountView, CliLoginFlow } from "@genkiai-studio/shared";
import { CliLoginModal } from "./CliLoginModal.js";
import { t } from "../../i18n.js";

export function CliAccountsHost() {
  const cliAccounts = useAuthStore((s) => s.meta?.cliAccounts);
  // 2026-10-25 · AI 计费方式：还没选且平台额度可选 ⇒ 前置选择卡先于账号引导卡（选了平台额度 ⇒ 账号引导卡不再弹）
  const aiBilling = useAuthStore((s) => s.meta?.aiBilling ?? null);
  const isOwner = useAuthStore((s) => s.user?.role === "owner");
  const ready = useConnectionStore((s) => s.ready);
  const flow = useCliLoginFlowStore((s) => s.flow);
  const busy = useCliLoginFlowStore((s) => s.busy);
  const codeDraft = useCliLoginFlowStore((s) => s.codeDraft);
  const error = useCliLoginFlowStore((s) => s.error);
  const dismissed = useAccountSetupPromptStore((s) => s.dismissed);
  const billingBusy = useAiBillingStore((s) => s.busy);
  const billingError = useAiBillingStore((s) => s.error);
  const billingDismissed = useAiBillingStore((s) => s.dismissed);

  // meta 每次变化对齐 flow：账号没了收模态；刷新/换端回来接回在跑的登录会话。
  useEffect(() => {
    reconcileCliLoginFlow(cliAccounts);
  }, [cliAccounts]);

  // 登录进行中每 2s 轻轮询一次（只刷 cliAccounts）——链接/设备码/终局都从服务端状态来。
  const loginActive = cliLoginActive(cliAccounts);
  useEffect(() => {
    if (!loginActive) return;
    const timer = setInterval(() => void refreshCliAccounts(), 2000);
    return () => clearInterval(timer);
  }, [loginActive]);

  // 登录往前走了（换了链接 / 状态 / 设备码 / CLI 原话）⇒ 上一次交码的失败文案不再属于眼前这一步，清掉
  const loginStep = cliLoginStepKey(flow, cliLoginFlowAccount(flow, cliAccounts));
  const seenStep = useRef(loginStep);
  useEffect(() => {
    seenStep.current = settleCliLoginError(seenStep.current, loginStep);
  }, [loginStep]);

  return cliAccountsHostView({ cliAccounts, isOwner, ready, flow, busy, codeDraft, dismissed, error, aiBilling, billingBusy, billingError, billingDismissed });
}

/** 引导里眼前这一步的指纹：哪个账号 + 登录会话的状态、链接、设备码与 CLI 原话。没有引导 = null。 */
export function cliLoginStepKey(flow: CliLoginFlow | null, account: CliAccountView | null): string | null {
  if (!flow) return null;
  const login = account?.login;
  return JSON.stringify([flow.provider, flow.id, login?.status ?? null, login?.url ?? null, login?.userCode ?? null, login?.message ?? null]);
}

/**
 * 同一个引导里登录换了一步 ⇒ 清掉 store 里的账号动作失败（交码被拒、转交失败的文案只属于它出现时那一步）。
 * 引导刚打开（上一步是 null）或换了账号不清：起登录本身的失败要留在模态上。返回下一次比较用的指纹。
 */
export function settleCliLoginError(previous: string | null, next: string | null): string | null {
  if (previous !== null && next !== null && previous !== next && sameFlowStep(previous, next)) clearCliAccountError();
  return next;
}

const sameFlowStep = (a: string, b: string): boolean => {
  const [pa, ia] = JSON.parse(a) as unknown[];
  const [pb, ib] = JSON.parse(b) as unknown[];
  return pa === pb && ia === ib;
};

/**
 * host 的纯渲染决策（无 hook）：输入就是上面几个 store 切片。拆出来是为了让探针能在 SSR 下
 * 真渲染它——zustand v5 给 renderToStaticMarkup 喂的是 getInitialState()，组件内的 store 切片在
 * 服务端渲染里永远是初值，setState 怎么种都看不见。
 */
export function cliAccountsHostView(input: {
  cliAccounts: CliAccountsMeta | undefined;
  isOwner: boolean;
  ready: boolean;
  flow: CliLoginFlow | null;
  busy: boolean;
  codeDraft: string;
  dismissed: boolean;
  /** shared store 的最近失败文案（null = 无错）——引导卡与模态都要把它端出来，不能让失败静音。 */
  error?: string | null;
  /** 2026-10-25 · meta.aiBilling（旧服务端缺席 ⇒ null：与从前逐字相同）。 */
  aiBilling?: AiBillingMeta | null;
  billingBusy?: boolean;
  billingError?: string | null;
  billingDismissed?: boolean;
}) {
  const { cliAccounts, isOwner, ready, flow, busy, codeDraft, dismissed, error = null, aiBilling = null, billingBusy = false, billingError = null, billingDismissed = false } = input;
  const flowAccount = cliLoginFlowAccount(flow, cliAccounts);
  // 前置选择（平台额度 / 订阅账号）顶在账号引导卡前面：没选完账号引导卡让位（accountSetupPromptVisible 的 billing 参数）；
  // 选了平台额度它也不再弹（shared 判定单源，两张卡互斥由 shared 保证）
  const showBilling = aiBillingPromptVisible({ meta: { aiBilling, cliAccounts }, isOwner, dismissed: billingDismissed, flow });
  const showPrompt = accountSetupPromptVisible({ meta: cliAccounts, isOwner, dismissed, flow, billing: aiBilling });

  return (
    <>
      {showBilling && aiBilling && (
        <AiBillingPrompt
          billing={aiBilling}
          busy={billingBusy || !ready}
          error={billingError}
          onChoose={(mode) => void chooseAiBilling(mode)}
          onLater={dismissAiBillingPrompt}
        />
      )}
      {showPrompt && (
        <AccountSetupPrompt
          providers={cliProvidersNeedingSetup(cliAccounts)}
          busy={busy || !ready}
          error={error}
          onAdd={(provider) => void beginCliAccountSetup(provider)}
          onLater={dismissAccountSetupPrompt}
        />
      )}
      {isOwner && flow && flowAccount && (
        <CliLoginModal
          mode={flow.mode}
          provider={flow.provider}
          account={flowAccount}
          codeDraft={codeDraft}
          setCodeDraft={setCliLoginCodeDraft}
          busy={busy || !ready}
          actionError={error}
          onCode={submitCliLoginCode}
          onClose={() => void closeCliLoginFlow()}
          onLabel={(label) =>
            // 改名成功才收场（收场的 login_cancel 不与 rename 并发）；失败留在模态上，store 的 error 由模态端出来
            void runCliAccountAction({ provider: flow.provider, action: "rename", id: flow.id, label }).then((out) => {
              if (out.ok) void closeCliLoginFlow();
            })
          }
        />
      )}
    </>
  );
}

/**
 * 2026-10-25 · AI 计费前置选择卡（Ethan）：owner 第一次进 Space，在 Claude / Codex 登录引导**之前**先选 ——
 * 「API KEY」（开通即赠 $giftUsd 的 Vercel AI Gateway key，无需登录，点下去 Studio 经 relay 开 key、目录直接可用）
 * 或「Subscription」（接着弹原来的账号引导卡）。文案全部走 i18n 键；两张卡都是按钮；卡下一行给 Vercel 价格页链接（Ethan 10-26）。
 */
export function AiBillingPrompt({ billing, busy, error = null, onChoose, onLater }: { billing: AiBillingMeta; busy: boolean; error?: string | null; onChoose: (mode: "platform" | "subscription") => void; onLater: () => void }) {
  const gift = billing.giftUsd !== null ? `$${billing.giftUsd.toFixed(2).replace(/\.00$/, "")}` : null;
  const title = t("run.aiBillingPromptTitle");
  return (
    <div className="cli-login-overlay acct-setup-overlay ai-billing-overlay" role="dialog" aria-modal="true" aria-label={title}>
      <div className="cli-login-modal acct-setup-card">
        <div className="cli-login-modal-title">{title}</div>
        <div className="cli-login-intro">{t("run.aiBillingPromptBody")}</div>
        {error !== null && <div className="cli-login-modal-state err">{error || t("run.aiBillingFailed")}</div>}
        <div className="ai-billing-choice">
          <button className="ai-billing-card primary" disabled={busy} onClick={() => onChoose("platform")}>
            <span className="ai-billing-card-title">{t("run.aiBillingPlatformTitle")}</span>
            <span className="ai-billing-card-body">{gift ? t("run.aiBillingPlatformBody", { usd: gift }) : t("run.aiBillingPlatformBodyNoGift")}</span>
          </button>
          <button className="ai-billing-card" disabled={busy} onClick={() => onChoose("subscription")}>
            <span className="ai-billing-card-title">{t("run.aiBillingSubscriptionTitle")}</span>
            <span className="ai-billing-card-body">{t("run.aiBillingSubscriptionBody")}</span>
          </button>
        </div>
        <div className="cli-login-detail ai-billing-pricing-note">
          {t("run.aiBillingPricingNote")}{" "}
          <a className="ai-billing-pricing" href={AI_GATEWAY_PRICING_URL} target="_blank" rel="noreferrer">
            {t("run.aiBillingPricingLink")}
          </a>
        </div>
        <div className="acct-setup-foot">
          <span className="cli-login-detail">{t("run.accountSetupWhere")}</span>
          <button className="cli-acct-menu-btn" onClick={onLater}>
            {t("run.aiBillingLater")}
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * 无账号引导卡（居中，与登录模态同一套 overlay 视觉）。文案全部走 i18n 键。
 * Meng 2026-08-27：按 provider 分步 —— 两边都欠 = claude 主 CTA + codex 备选；只欠一边 =
 * 标题/正文/CTA 都指名那一边（绑完 claude 引导会再弹一次带你接着绑 codex）。
 */
export function AccountSetupPrompt({ providers, busy, error = null, onAdd, onLater }: { providers: CliAccountProvider[]; busy: boolean; error?: string | null; onAdd: (provider: CliAccountProvider) => void; onLater: () => void }) {
  const primary: CliAccountProvider = providers[0] ?? "claude";
  const both = providers.length > 1;
  const title = both ? t("run.accountSetupTitle") : primary === "codex" ? t("run.accountSetupCodexNextTitle") : t("run.accountSetupClaudeNextTitle");
  const body = both ? t("run.accountSetupBody") : primary === "codex" ? t("run.accountSetupCodexNextBody") : t("run.accountSetupClaudeNextBody");
  return (
    <div className="cli-login-overlay acct-setup-overlay" role="dialog" aria-modal="true" aria-label={title}>
      <div className="cli-login-modal acct-setup-card">
        <div className="cli-login-modal-title">{title}</div>
        <div className="cli-login-intro">{body}</div>
        {error !== null && <div className="cli-login-modal-state err">{error || t("run.cliAccountFailed")}</div>}
        <button className="cli-acct-cta acct-setup-cta" disabled={busy} onClick={() => onAdd(primary)}>
          {primary === "codex" ? t("run.accountSetupCodexCta") : t("run.accountSetupCta")}
        </button>
        {both && (
          <button className="acct-setup-alt" disabled={busy} onClick={() => onAdd("codex")}>
            {t("run.accountSetupCodex")}
          </button>
        )}
        <div className="acct-setup-foot">
          <span className="cli-login-detail">{t("run.accountSetupWhere")}</span>
          <button className="cli-acct-menu-btn" onClick={onLater}>
            {t("run.accountSetupLater")}
          </button>
        </div>
      </div>
    </div>
  );
}
