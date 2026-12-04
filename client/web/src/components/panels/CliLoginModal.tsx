import type { ReactNode } from "react";
import { cliAccountDisplayName, cliProviderLabel } from "@genkiai-studio/shared";
import type { CliAccountProvider, CliAccountView } from "@genkiai-studio/shared";
import { t } from "../../i18n.js";

/**
 * 居中登录引导模态（2026-08-21 Ethan：「点击添加不要只是列表里多一行，屏幕中心大气地引导
 * ——正在添加 xx 账号，请在浏览器打开链接，把结果贴到输入框」）。add 与 signin 共用：
 * 标题按 mode 区分；链接 + （codex）设备码 / （claude、gemini）授权码回贴框 + 终局态。Gemini 的 add 标题是「Sign in with Google」，
 * 引导语说 Google 登录后把 antigravity.google 页上的授权码贴回来（Antigravity CLI 的登录）。
 * 不做点背景关闭 —— 关闭语义是"取消登录（add 还会摘草稿行）"，必须是明确的按钮动作。
 */
export function CliLoginModal({
  mode,
  provider,
  account,
  codeDraft,
  setCodeDraft,
  busy,
  actionError,
  onCode,
  onClose,
  onLabel,
}: {
  mode: "add" | "signin";
  provider: CliAccountProvider;
  account: CliAccountView;
  codeDraft: string;
  setCodeDraft: (v: string) => void;
  busy: boolean;
  /** 最近一次账号动作的失败文案（shared store 的 error；"" = 失败但无文案 ⇒ 用兜底人话）。 */
  actionError?: string | null;
  onCode: (code: string) => void;
  onClose: () => void;
  /**
   * 2026-09-26 · 签成后可选：把邮箱填成账号名。只在 claude 且账号没有邮箱（令牌签入）时画输入框；不传 ⇒ 不画。
   * 没有单独的保存键：Done（或输入框里回车）提交——填了 ⇒ onLabel(名字)，宿主改名成功才收场、失败经 actionError 端回来；
   * 没填 ⇒ onClose。改名在途（busy）Done 禁用、提交不出动作。
   */
  onLabel?: (label: string) => void;
}) {
  const login = account.login;
  const name = cliAccountDisplayName(account);
  const title = mode === "add" ? (provider === "gemini" ? t("run.cliAddTitleGoogle") : t("run.cliAddTitle", { provider: cliProviderLabel(provider) })) : t("run.cliLoginTitle", { name });
  let body: ReactNode;
  if (login?.status === "success") {
    const askLabel = !!onLabel && provider === "claude" && !account.email;
    body = (
      <>
        <div className="cli-login-modal-state ok">{t("run.cliLoginSuccess", { name })}</div>
        {mode === "add" && <div className="cli-login-detail">{t("run.cliLoginAddedNote")}</div>}
        {askLabel && (
          // 非受控 form（组件保持无 hook，布局探针把它当函数调）；提交键是下面的 Done（form 属性挂过来）
          <form
            id={LABEL_FORM_ID}
            className="cli-login-label-entry"
            onSubmit={(e) => {
              e.preventDefault();
              // 改名在途：disabled 的输入框不进 FormData，再提交会读成空名、不等改名就收场
              if (busy) return;
              const label = String(new FormData(e.currentTarget).get("label") ?? "").trim();
              if (label) onLabel!(label);
              else onClose();
            }}
          >
            <div className="cli-login-detail">{t("run.cliLoginLabelHint")}</div>
            <input className="cli-login-label-input" name="label" type="email" placeholder={t("run.cliLoginLabelPlaceholder")} disabled={busy} autoComplete="email" maxLength={80} />
            {/* 改名失败时宿主不收场：失败文案端在这里，名字还留在框里可重试 */}
            {actionError !== null && actionError !== undefined && <div className="cli-login-modal-state err">{actionError || t("run.cliAccountFailed")}</div>}
          </form>
        )}
        <div className="cli-login-modal-actions">
          {askLabel ? (
            <button type="submit" form={LABEL_FORM_ID} className="cli-acct-cta" disabled={busy}>
              {t("run.cliLoginDone")}
            </button>
          ) : (
            <button className="cli-acct-cta" onClick={onClose}>
              {t("run.cliLoginDone")}
            </button>
          )}
        </div>
      </>
    );
  } else if (login?.status === "failed") {
    body = (
      <>
        <div className="cli-login-modal-state err">{t("run.cliLoginFailed", { name })}</div>
        {login.message && <div className="cli-login-detail">{login.message}</div>}
        {mode === "add" && <div className="cli-login-detail">{t("run.cliLoginAddAbortNote")}</div>}
        <div className="cli-login-modal-actions">
          <button className="cli-acct-menu-btn" onClick={onClose}>
            {t("run.cliLoginDismiss")}
          </button>
        </div>
      </>
    );
  } else {
    // 账号动作（起登录、交授权码）的失败文案与链接互不挤占：有输入框就画在输入框下一行，没有就跟在链接（或「准备中」的位置）后面
    const awaitingCode = login?.status === "awaiting_code";
    // 等码时码被拒还有第二路：CLI 拒了码再问，服务端把它的原话（OAuth error: …）放进视图的 message、经轮询带回（贴错码时链接可能已被清掉）。
    // 等码态的 message 只来自这条路（交码与接入端确认都会把它清空），所以它与这一次动作的失败画在同一行，动作的失败优先
    const refusal = awaitingCode && login?.message ? login.message : null;
    const failureText = actionError !== null && actionError !== undefined ? actionError || t("run.cliAccountFailed") : refusal;
    const failure = failureText !== null ? <div className="cli-login-modal-state err">{failureText}</div> : null;
    body = (
      <>
        <div className="cli-login-intro">{t(provider === "gemini" ? "run.cliLoginIntroGoogle" : "run.cliLoginIntro")}</div>
        {login?.url ? (
          <a className="cli-acct-cta cli-login-link" href={login.url} target="_blank" rel="noreferrer">
            {t("run.cliLoginOpenLink")}
          </a>
        ) : failure && !awaitingCode ? null : (
          <div className="cli-login-detail">{t("run.cliLoginStarting")}</div>
        )}
        {!awaitingCode && failure}
        {login?.userCode && (
          <div className="cli-login-modal-code">
            <div className="cli-login-detail">{t("run.cliLoginDeviceHint")}</div>
            <code>{login.userCode}</code>
          </div>
        )}
        {awaitingCode && (
          // T133（Ethan：「字太小、不大气；输入框大一点，按钮在下一行」）：输入框独占整行、提交按钮在下一行
          // 整行宽主色——与标题同级的视觉权重。行为契约原样：onCode(草稿) 后清空、disabled = busy || 空草稿。
          // 交码失败（服务端拒收、agent 没能转交、CLI 拒了码）的文案在输入框正下方一行，链接照常在上面。
          <div className="cli-login-code-entry">
            <input
              className="cli-login-code-input"
              value={codeDraft}
              placeholder={t("run.cliLoginCodeHint")}
              onChange={(e) => setCodeDraft(e.target.value)}
              disabled={busy}
              autoComplete="one-time-code"
              autoFocus
            />
            {failure}
            <button
              className="cli-acct-cta cli-login-submit"
              disabled={busy || !codeDraft.trim()}
              onClick={() => {
                onCode(codeDraft);
                setCodeDraft("");
              }}
            >
              {t("run.cliLoginCodeSubmit")}
            </button>
          </div>
        )}
        <div className="cli-login-modal-actions">
          <button className="cli-acct-menu-btn" disabled={busy} onClick={onClose}>
            {t("run.cliLoginCancel")}
          </button>
        </div>
      </>
    );
  }
  return (
    <div className="cli-login-overlay" role="dialog" aria-modal="true" aria-label={title}>
      <div className="cli-login-modal">
        <div className="cli-login-modal-title">{title}</div>
        {mode === "add" && login?.status !== "success" && <div className="cli-login-modal-sub">{t("run.cliAddNickname", { name })}</div>}
        {body}
      </div>
    </div>
  );
}

const LABEL_FORM_ID = "cli-login-label-form";
