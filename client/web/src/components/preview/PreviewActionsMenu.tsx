import { useEffect, useRef } from "react";
import { api, confirmDialog, confirmResetSimulator, useActiveProjectStore, useAuthStore, useConnectionStore, useToastStore } from "@genkiai-studio/shared";
import type { PreviewCaps } from "@genkiai-studio/shared";
import { t } from "../../i18n.js";

/** Preview 动作菜单（header 齿轮弹出）— 与 iOS ActionSheet 同一套动作：
 *  Web: Start/Restart/Stop Dev Server + Refresh/Open in New Tab；
 *  iPhone: Boot/Shut Down/Reset Simulator。破坏性动作红色。 */
export function PreviewActionsMenu({
  projectId,
  mode,
  caps,
  onRefresh,
  onClose,
}: {
  projectId: string;
  mode: "web" | "iphone";
  caps: PreviewCaps | null;
  onRefresh: () => void;
  onClose: () => void;
}) {
  const webSession = useActiveProjectStore((s) => s.webSession);
  const deviceSession = useActiveProjectStore((s) => s.deviceSession);
  const push = useToastStore((s) => s.push);

  const mounted = useRef(true);
  const pending = useRef(false);
  const identity = useRef({ token: useAuthStore.getState().token, serverUrl: useAuthStore.getState().serverUrl }).current;
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const sameAccount = () => useAuthStore.getState().token === identity.token && useAuthStore.getState().serverUrl === identity.serverUrl;
  const sameContext = () => sameAccount() && useConnectionStore.getState().ready && useActiveProjectStore.getState().projectId === projectId;
  const current = () => mounted.current && sameContext();
  const act = (fn: () => Promise<unknown>) => {
    if (pending.current || !current()) return;
    pending.current = true;
    // The menu intentionally unmounts on click. Track the operation's context separately:
    // leaving and returning to the same room/account must not revive an obsolete error.
    let reportable = true;
    const invalidate = () => { if (!sameContext()) reportable = false; };
    const unsubscribe = [useAuthStore.subscribe(invalidate), useActiveProjectStore.subscribe(invalidate), useConnectionStore.subscribe(invalidate)];
    onClose();
    void fn().catch((err) => { if (reportable && sameContext()) push({ tone: "error", text: err instanceof Error ? err.message : String(err) }); })
      .finally(() => unsubscribe.forEach(stop => stop()));
  };

  const available = caps ? (mode === "web" ? caps.web : caps.ios) : false;
  const session = mode === "web" ? webSession : deviceSession;
  const running = session?.status === "ready" || session?.status === "starting";

  const row = (label: string, onClick: () => void, danger = false) => (
    <button type="button" className={`hp-row preview-act ${danger ? "danger" : ""}`} onClick={onClick}>
      <span className="s">{label}</span>
    </button>
  );

  return (
    <div className="hist-pop preview-menu">
      {!available ? (
        <div className="hp-title">{mode === "web" ? t("preview.menu.noWeb") : t("preview.menu.noIos")}</div>
      ) : mode === "web" ? (
        <>
          {row(t("preview.menu.refresh"), () => {
            onClose();
            onRefresh();
          })}
          {webSession?.publicUrl && row(t("preview.menu.openTab"), () => {
            onClose();
            // 这一行**只对公网会话出现**（`c714b3b5` 起）：开的就是另一个 origin 的 publicUrl。
            // 母舰那半不再给"新标签打开"——同源顶层标签会把项目 JS 放进 Studio 的鉴权源，
            // 能力路径由面板内的沙箱 iframe 承担（判据见 web-preview-public / web-preview-referer）。
            if (current() && webSession?.publicUrl) window.open(webSession.publicUrl, "_blank", "noreferrer");
          })}
          {running
            ? [
                row(t("preview.menu.restartWeb"), () =>
                  act(async () => {
                    await api.stopWebPreview(projectId);
                    if (sameAccount() && useConnectionStore.getState().ready) await api.startWebPreview(projectId);
                  }),
                ),
                row(t("preview.menu.stopWeb"), () => act(() => api.stopWebPreview(projectId)), true),
              ]
            : row(t("preview.menu.startWeb"), () => act(() => api.startWebPreview(projectId)))}
        </>
      ) : (
        <>
          {running
            ? row(t("preview.menu.shutdownSim"), () => act(() => api.stopDevicePreview(projectId)), true)
            : row(t("preview.menu.bootSim"), () => act(() => api.startDevicePreview(projectId)))}
          {row(
            t("preview.menu.resetSim"),
            // **先过二次确认**（bugfind #1 @ `3034a276`）：这一条不是"删一行记录"，
            // 是**抹掉整台设备的内容**（装好的 App、登录态、本地数据）。
            // 红色按钮是提示、不是确认 —— iOS 那边此前也只标了 destructiveButtonIndex。
            () => { if (current()) void confirmDialog(confirmResetSimulator()).then((ok) => ok && current() && act(() => api.resetDevicePreview(projectId))); },
            true,
          )}
        </>
      )}
    </div>
  );
}
