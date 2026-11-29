import { useEffect, useState } from "react";
import { api, logoutAccount, switchAccount, syncMyLang, useAccountsStore, useAuthStore, useToastStore } from "@genkiai-studio/shared";
import type { UserLang } from "@genkiai-studio/shared";
import { Avatar } from "../common/ui.js";
import { IcoMoon, IcoSun } from "../common/icons.js";
import { disableWebPush, enableWebPush, syncWebPushState, webPushState, type WebPushState } from "../../lib/push.js";
import { t, useI18nState } from "../../i18n.js";
import { useIsDemo } from "../common/DemoBand.js";
import { signOutActiveAccount } from "../../lib/sign-out.js";
import { nodeMetaOf } from "../../lib/node-admin.js";

/** Setting 中按需展开的账号区：语言/主题/通知、已登录账号及 Google 登录入口。 */
export function AccountHud() {
  const accounts = useAccountsStore((s) => s.accounts);
  const activeToken = useAuthStore((s) => s.token);
  const user = useAuthStore((s) => s.user);
  const meta = useAuthStore((s) => s.meta);
  const push = useToastStore((s) => s.push);
  const { theme, setTheme } = useI18nState();
  const [savingLang, setSavingLang] = useState<UserLang | null>(null);
  const [notif, setNotif] = useState<WebPushState>(webPushState());
  const [notifBusy, setNotifBusy] = useState(false);
  // 自愈：localStorage 被禁时 opt-in flag 会丢——以真实订阅为准校正开关显示
  useEffect(() => {
    void syncWebPushState().then(setNotif);
  }, []);
  const aiLang: UserLang = user?.lang ?? "en"; // 未设按 English 兜底（与服务端/mobile 一致）
  const changeAiLang = async (lang: UserLang) => {
    if (savingLang || aiLang === lang) return;
    setSavingLang(lang);
    const ok = await syncMyLang(lang);
    if (!ok) push({ tone: "error", text: t("account.aiLanguageFailed") });
    setSavingLang(null);
  };
  const toggleNotif = async (on: boolean) => {
    if (notifBusy || notif === "unsupported") return;
    setNotifBusy(true);
    try {
      if (on) {
        const state = await enableWebPush();
        setNotif(state);
        if (state === "denied") push({ tone: "error", text: t("account.notifDenied") });
      } else {
        await disableWebPush();
        setNotif(webPushState());
      }
    } catch (err) {
      // 失败原因直接给人看（此前只有一句笼统的失败，查不到是哪一步）
      push({ tone: "error", text: err instanceof Error && err.message ? t("account.notifFailedWith", { reason: err.message }) : t("account.notifFailed") });
      setNotif(webPushState());
    } finally {
      setNotifBusy(false);
    }
  };

  // T126 的手动「只留本站点」按钮已退役（2026-08-25 四调，用户指令）：站点级清理改为
  // 订阅登记时服务端自动做（哪个站在用保留哪个站），入口与文案一并撤除。

  return (
    <div className="acct-hud" onClick={(e) => e.stopPropagation()}>
      <div className="acct-section">
        <div className="acct-section-title">{t("account.settings")}</div>
        <div className="acct-setting-row">
          <span className="acct-setting-label">{t("account.outputLang")}</span>
          <span className="acct-segment" role="group" aria-label={t("account.outputLang")}>
            <button
              type="button"
              className={aiLang === "zh-CN" ? "on" : ""}
              disabled={!!savingLang}
              onClick={() => void changeAiLang("zh-CN")}
            >
              {t("account.langChinese")}
            </button>
            <button
              type="button"
              className={aiLang === "en" ? "on" : ""}
              disabled={!!savingLang}
              onClick={() => void changeAiLang("en")}
            >
              {t("account.langEnglish")}
            </button>
          </span>
        </div>
        <div className="acct-setting-row">
          <span className="acct-setting-label">{t("account.theme")}</span>
          <span className="acct-segment" role="group" aria-label={t("account.theme")}>
            <button type="button" className={theme === "light" ? "on" : ""} title={t("account.themeLight")} aria-label={t("account.themeLight")} onClick={() => setTheme("light")}>
              <IcoSun size={13} />
            </button>
            <button type="button" className={theme === "dark" ? "on" : ""} title={t("account.themeDark")} aria-label={t("account.themeDark")} onClick={() => setTheme("dark")}>
              <IcoMoon size={13} />
            </button>
          </span>
        </div>
        {notif !== "unsupported" && (
          <div className="acct-setting-row">
            <span className="acct-setting-label" title={notif === "denied" ? t("account.notifDenied") : undefined}>
              {t("account.notifications")}
            </span>
            <span className="acct-segment" role="group" aria-label={t("account.notifications")}>
              <button type="button" className={notif === "on" ? "on" : ""} disabled={notifBusy} onClick={() => void toggleNotif(true)}>
                {t("account.notifOn")}
              </button>
              <button type="button" className={notif !== "on" ? "on" : ""} disabled={notifBusy} onClick={() => void toggleNotif(false)}>
                {t("account.notifOff")}
              </button>
            </span>
          </div>
        )}
      </div>
      <div className="acct-head">
        <div className="acct-title">{t("account.accounts")}</div>
      </div>
      {accounts.map((a) => {
        const on = a.token === activeToken;
        return (
          <div key={a.token} className={`acct-row ${on ? "on" : ""}`} onClick={() => !on && void switchAccount(a.token)}>
            <span className={`acct-dot ${on ? "on" : ""}`} />
            <Avatar name={a.user.name} url={a.user.avatarUrl} />
            <div className="ai">
              <div className="n">
                <span className="nm">{a.user.name}</span>
                <span className="sp" />
                <button
                  className="ghost out"
                  onClick={(e) => {
                    e.stopPropagation();
                    // 退出当前账号经原生桥（旧版 iPad App 的网页壳里登录在原生，见 lib/sign-out.ts）；退出列表里别的账号只在网页
                    void (on ? signOutActiveAccount(a.token) : logoutAccount(a.token));
                  }}
                >
                  {t("account.logout")}
                </button>
              </div>
              <div className="e">{a.user.email}</div>
            </div>
          </div>
        );
      })}
      {meta?.googleAuth && (
        <a className="acct-add" href={api.googleStartUrl("web")}>
          {t("account.addGoogle")}
        </a>
      )}
    </div>
  );
}

export interface SpaceActionsProps { onTeams: () => void; onModelConfig: () => void; onCapabilities?: () => void }
export function SpaceActions({ onTeams, onModelConfig, onCapabilities }: SpaceActionsProps) {
  const meta = useAuthStore(s => s.meta);
  const user = useAuthStore(s => s.user);
  // 2026-10-28 · 演示账号：不给 Switch（门户的 Spaces 目录 —— 演示账号只有这一个 Space，门户那边还有订阅 / 充值入口）
  const demo = useIsDemo();
  const portalUrl = demo ? undefined : meta?.portalUrl;
  // 2026-10-30 自节点 · owner 在节点上多一颗 Admin（跳 /admin 管理页）；服务端 /api/node/* 另有 owner 闸
  const nodeAdmin = !!nodeMetaOf(meta).node && user?.role === "owner";
  return <div className="settings-space-actions">
        {/* Space 行（Meng 2026-08-28 合并版）：左边就叫 Space，右边两键 ——
            Switch 跳 Spaces 门户目录页（落点由服务端 /api/meta 按这一发请求的 Host 推导：
            从 rsi.am 进来回 rsi.am 门户，T147 同款）；Config 打开 **Model configuration**
            （claude / codex 名单 + 自建端点；2026-09-24 起只剩这一件事 —— T158 的 Space 配置面
            连同多平台绑定与备份段已整体删除）。owner 判断只是不给不相干的人看见入口 —— 真正的闸在
            服务端 `isSpaceAdmin`（直探路由同样 404）。 */}
        {(portalUrl || user?.role === "owner") && (
          <div className="acct-setting-row acct-team-row acct-space-row">
            <span className="acct-setting-label">{t("account.space")}</span>
            <span className="acct-segment acct-actions">
              {portalUrl && (
                <button type="button" title={portalUrl} aria-label={t("account.spacesSwitch")} onClick={() => window.location.assign(portalUrl)}>
                  {t("account.spacesSwitch")}
                </button>
              )}
              {user?.role === "owner" && (
                <button type="button" title={t("rail.modelConfig")} aria-label={t("rail.modelConfig")} onClick={onModelConfig}>
                  Config
                </button>
              )}
              {nodeAdmin && (
                <button type="button" className="acct-node-admin" title={t("admin.title")} aria-label={t("admin.title")} onClick={() => window.location.assign("/admin")}>
                  Admin
                </button>
              )}
            </span>
          </div>
        )}
        {user?.role === "owner" && (
          <div className="acct-setting-row acct-team-row" role="button" title={t("rail.teamManagement")} onClick={onTeams}>
            <span className="acct-setting-label">{t("account.team")}</span>
            <span className="acct-segment">
              <button type="button" aria-label={t("rail.teamManagement")}>
                Config
              </button>
            </span>
          </div>
        )}
        {/* T165 · Skills / MCP 的 Studio 管理面入口（Ethan Q1 拍板；Meng 2026-08-28 合并成
            一个 Capabilities 入口，弹层内 tab 切 Skills / MCP）。仅 Studio 主管理员（owner）
            **渲染**；服务端 /api/library/admin/* 另有 owner 闸 —— 这里不渲染是礼貌，
            那里 403 才是边界。 */}
        {user?.role === "owner" && (
          <div className="acct-setting-row acct-team-row acct-library-caps" role="button" title={t("library.capsTitle")} onClick={() => onCapabilities?.()}>
            <span className="acct-setting-label">{t("library.capsLabel")}</span>
            <span className="acct-segment">
              <button type="button" aria-label={t("library.capsTitle")}>
                Config
              </button>
            </span>
          </div>
        )}

  </div>;
}
