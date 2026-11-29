import { useState, type FormEvent } from "react";
import { api, completeLogin, useAuthStore, useToastStore, type LoginResult } from "@genkiai-studio/shared";
import { IcoBan } from "../components/common/icons.js";
import { t } from "../i18n.js";
import { nodeMetaOf, passwordLogin, registerWithInvite, resetWithLink, setupNode } from "../lib/node-admin.js";

const GoogleIcon = () => (
  <svg width="16" height="16" viewBox="0 0 48 48" aria-hidden>
    <path fill="#FFC107" d="M43.6 20.1H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.9 1.2 8 3l5.7-5.7C34.3 6.1 29.4 4 24 4 13 4 4 13 4 24s9 20 20 20 20-9 20-20c0-1.3-.1-2.6-.4-3.9z" />
    <path fill="#FF3D00" d="m6.3 14.7 6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.9 1.2 8 3l5.7-5.7C34.3 6.1 29.4 4 24 4 16.3 4 9.7 8.3 6.3 14.7z" />
    <path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z" />
    <path fill="#1976D2" d="M43.6 20.1H42V20H24v8h11.3c-.8 2.3-2.3 4.3-4.1 5.7l6.2 5.2C36.9 39.2 44 34 44 24c0-1.3-.1-2.6-.4-3.9z" />
  </svg>
);

export function LoginView() {
  const meta = useAuthStore((s) => s.meta);
  const authError = useAuthStore((s) => s.authError);
  const push = useToastStore((s) => s.push);
  const [busy, setBusy] = useState(false);

  const devLogin = async () => {
    setBusy(true);
    try {
      const out = await api.devLogin();
      await completeLogin(out.token, out.user);
    } catch (err) {
      push({ tone: "error", text: err instanceof Error ? err.message : t("common.loginFailed") });
    } finally {
      setBusy(false);
    }
  };

  // 2026-10-30 自节点 · 本地账号四张表：凭邀请注册（/register?token=）/ 凭重置链接设新密码（/reset?token=，2026-11-04）> 首启建 owner（setupRequired）> 邮箱 + 密码（passwordAuth）
  const node = nodeMetaOf(meta);
  const linkPath = typeof location !== "undefined" ? location.pathname : "";
  const linkToken = linkPath === "/register" || linkPath === "/reset" ? new URLSearchParams(location.search).get("token") : null;
  const form: LocalForm | null = linkPath === "/register" ? "register" : linkPath === "/reset" ? "reset" : node.setupRequired ? "setup" : node.passwordAuth ? "password" : null;

  return (
    <div className="login-view">
      <div className="login-card">
        <div className="login-logo">
          <img src="/apple-touch-icon.png?v=20260815" alt="" width="44" height="44" />
        </div>
        <h1>{node.node?.name ? node.node.name : "GenkiAI Studio"}</h1>

        <div className="login-actions">
          {authError && (
            <div className="login-error">
              <IcoBan size={13} style={{ marginRight: 6 }} /> {authError}
            </div>
          )}
          {form && <LocalLoginForm form={form} linkToken={linkToken} />}
          {meta?.googleAuth && (
            <a className="login-google" href={api.googleStartUrl("web")}>
              <GoogleIcon />
              {t("login.google")}
            </a>
          )}
          {meta?.devLogin && (
            <button className="primary login-dev-btn" onClick={() => void devLogin()} disabled={busy}>
              {busy ? <span className="spinner" /> : t("login.enterWorkspace")}
            </button>
          )}
          {meta && !meta.googleAuth && !node.passwordAuth && (
            <p className="login-hint">
              {t("login.googleNotConfiguredA")} <code>client/server/data/studio.secrets.json</code> {t("login.googleNotConfiguredB")}
              <code> googleClientId / googleClientSecret</code>
            </p>
          )}
          {!meta && <p className="login-hint">{t("login.gatewayUnavailable")} <code>pnpm dev:server</code></p>}
        </div>
      </div>
      {meta?.tailnetHost && <FallbackCorner host={meta.tailnetHost} />}
    </div>
  );
}

type LocalForm = "password" | "setup" | "register" | "reset";

/**
 * 2026-10-30 自节点 · 本地账号表单（AUTH 的 `/api/auth/password|setup|register|reset`）：成功 ⇒ `completeLogin`（与 dev / Google 同一个落点），错误就地显示。
 * `linkToken` = `/register?token=` 的邀请 token 或 `/reset?token=` 的重置 token（2026-11-04：owner 只发链接，本人在这里设新密码）。
 */
export function LocalLoginForm({ form, linkToken }: { form: LocalForm; linkToken: string | null }) {
  // 登录名 = 用户名或邮箱（2026-11-04 用户名制：自节点不要求邮箱；首启 / 注册时由本人自己起）
  const [login, setLogin] = useState("");
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [setupToken, setSetupToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if ((form === "register" || form === "reset") && !linkToken) {
    return <div className="login-error login-form-error">{form === "reset" ? t("login.resetNoToken") : t("login.registerNoToken")}</div>;
  }
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      // 重置链接在已登录的浏览器里打开（多半是 owner 给自己发的，App.tsx 对 /reset 照画这张表）：此刻内存里是上一账号的项目 / Assistant / 聊天态
      const wasSignedIn = form === "reset" && !!useAuthStore.getState().token;
      let out: LoginResult;
      if (form === "password") out = await passwordLogin(login.trim(), password);
      else if (form === "setup") out = await setupNode(setupToken.trim(), login.trim(), name.trim(), password);
      else if (form === "reset") out = await resetWithLink(linkToken ?? "", password);
      else out = await registerWithInvite(linkToken ?? "", login.trim(), name.trim(), password);
      // 注册 / 首启 / 重置落地后回到根路径（/register?token=、/reset?token= 不该留在地址栏里）
      if (form !== "password" && typeof history !== "undefined") history.replaceState(null, "", "/");
      await completeLogin(out.token, out.user);
      // review#1 · 换身份不能带着上一账号的 store 等新连接慢慢覆盖：completeLogin 已把新票落盘，整页从新票重新起
      if (wasSignedIn && typeof location !== "undefined") location.replace("/");
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : t("common.loginFailed"));
    } finally {
      setBusy(false);
    }
  };
  const title = form === "setup" ? t("login.setupTitle") : form === "register" ? t("login.registerTitle") : form === "reset" ? t("login.resetTitle") : null;
  const hint = form === "setup" ? t("login.setupHint") : form === "register" ? t("login.registerHint") : form === "reset" ? t("login.resetHint") : null;
  const passwordField = (
    <input
      type="password"
      value={password}
      onChange={(e) => setPassword(e.target.value)}
      placeholder={form === "password" ? t("login.password") : t("login.newPassword")}
      aria-label={t("login.password")}
      autoComplete={form === "password" ? "current-password" : "new-password"}
      minLength={form === "password" ? undefined : 8}
      maxLength={200}
      required
    />
  );
  return (
    <form className={`login-form login-form-${form}`} onSubmit={(e) => void submit(e)}>
      {title && <div className="login-form-title">{title}</div>}
      {hint && <p className="login-hint">{hint}</p>}
      {form === "setup" && (
        <input value={setupToken} onChange={(e) => setSetupToken(e.target.value)} placeholder={t("login.setupToken")} aria-label={t("login.setupToken")} autoComplete="off" autoCapitalize="none" spellCheck={false} required />
      )}
      {form !== "reset" && (
        <input
          type="text"
          value={login}
          onChange={(e) => setLogin(e.target.value)}
          placeholder={form === "password" ? t("login.loginName") : t("login.username")}
          aria-label={form === "password" ? t("login.loginName") : t("login.username")}
          autoComplete="username"
          autoCapitalize="none"
          spellCheck={false}
          maxLength={254}
          required
        />
      )}
      {(form === "setup" || form === "register") && <input value={name} onChange={(e) => setName(e.target.value)} placeholder={t("login.name")} aria-label={t("login.name")} autoComplete="name" maxLength={40} required />}
      {passwordField}
      {error && (
        <div className="login-error login-form-error" role="alert">
          <IcoBan size={13} style={{ marginRight: 6 }} /> {error}
        </div>
      )}
      <button type="submit" className="primary login-dev-btn" disabled={busy}>
        {busy ? <span className="spinner" /> : form === "setup" ? t("login.setupSubmit") : form === "register" ? t("login.registerSubmit") : form === "reset" ? t("login.resetSubmit") : t("login.signIn")}
      </button>
    </form>
  );
}

/** 右下角低调的「!」——点开才显示备用入口（Tailscale 网内直连）。 */
function FallbackCorner({ host }: { host: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="login-corner">
      {open && (
        <div className="login-corner-pop">
          <div className="login-corner-title">{t("login.fallbackTitle")}</div>
          <code>{host}</code>
        </div>
      )}
      <button className="login-corner-btn" aria-label={t("login.fallbackLabel")} title={t("login.fallbackLabel")} onClick={() => setOpen((v) => !v)}>
        !
      </button>
    </div>
  );
}
