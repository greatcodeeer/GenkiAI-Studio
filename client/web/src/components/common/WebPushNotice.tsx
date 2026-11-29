import { useState } from "react";
import { useToastStore } from "@genkiai-studio/shared";
import { disableWebPush, enableWebPush, useWebPushNotice } from "../../lib/push.js";
import { t } from "../../i18n.js";

/** 站点的显示名：Origin 去掉协议（`https://zion.rsi.am` → `zion.rsi.am`），没有 Origin 时服务端记的是 `host:<host>` */
const siteName = (site: string) => site.replace(/^https?:\/\//, "").replace(/^host:/, "");

/**
 * 2026-10-03 · 推送异常的常驻提示（吐司层，`lib/push.ts` 的 `useWebPushNotice`）：
 * 开着却登记失败 ⇒ 说原因，给「重试 / 关掉」；本站没开、别的站点还开着 ⇒ 给「在这里开启」（授权框要这一下点击）。
 * 不自动消失：问题不处理就一直在，处理掉（或点「暂不」）才收。
 */
export function WebPushNotice() {
  const { failed, otherSite } = useWebPushNotice();
  const pushToast = useToastStore((s) => s.push);
  const [busy, setBusy] = useState(false);
  if (!failed && !otherSite) return null;

  const turnOn = async () => {
    setBusy(true);
    try {
      const state = await enableWebPush();
      if (state === "denied") pushToast({ tone: "error", text: t("account.notifDenied") });
      else if (state === "on") pushToast({ tone: "success", text: t("push.noticeOn") });
    } catch (err) {
      useWebPushNotice.setState({ failed: err instanceof Error && err.message ? err.message : String(err), otherSite: null });
    } finally {
      setBusy(false);
    }
  };
  const turnOff = async () => {
    setBusy(true);
    await disableWebPush();
    setBusy(false);
  };

  return (
    <div className={`toast push-notice${failed ? " error" : ""}`} role="status">
      <span className="push-notice-text">{failed ? t("push.noticeFailed", { reason: failed }) : t("push.noticeOtherSite", { site: siteName(otherSite!) })}</span>
      <span className="push-notice-actions">
        <button type="button" className="primary" disabled={busy} onClick={() => void turnOn()}>
          {failed ? t("push.noticeRetry") : t("push.noticeTurnOn")}
        </button>
        <button type="button" className="ghost" disabled={busy} onClick={() => void turnOff()}>
          {failed ? t("push.noticeTurnOff") : t("push.noticeNotNow")}
        </button>
      </span>
    </div>
  );
}
