import { useEffect, useRef } from "react";
import { api, useActiveProjectStore } from "@genkiai-studio/shared";
import type { PreviewCaps } from "@genkiai-studio/shared";
import { IcoSpinner } from "../common/icons.js";
import { t } from "../../i18n.js";

/** 「预览 · Web」— 极简单视图：无工具条（动作在 header 齿轮菜单），caps 门禁 +
 *  过程态状态条 + 全幅 iframe（母舰）/ 「打开预览」入口卡（租户公网模式）。打开即自动 ensure（服务端管端口/生命周期，防串台）。
 *
 *  2026-09-11（Ethan 拍板，AUDIT 40db3e75 之后定型）：租户反馈面板内嵌白屏，根因在 iframe 这一层（沙箱 opaque origin 下
 *  storage/cookie 抛错、非 vite 框架的绝对路径资产打到 Studio 根上），与他们猜的 frame-ancestors 无关。但「同源新标签」不能做——
 *  项目 JS 会跑进 Studio 的鉴权源。定型：会话带 `publicUrl`（租户实例：工作机上的接入端在安全组放开的端口段上开一道带 token 的门 `/__gk/<token>`，dev server 只绑回环 —— 2026-09-24 W1 决议 35，3-4 闸搬进接入端）⇒ 只给
 *  外部打开的入口卡（另一个 origin，与 Studio 什么都不共享）；不带（母舰）⇒ 仍是沙箱 iframe（不给 allow-same-origin），
 *  剥前缀模式下的绝对路径由服务端按 Referer 回路由（web-preview-proxy `handleRefererRouted`），iframe 里同样生效。 */
export function PreviewPane({ caps, refreshTick }: { caps: PreviewCaps | null; refreshTick: number }) {
  const projectId = useActiveProjectStore((s) => s.projectId)!;
  const webSession = useActiveProjectStore((s) => s.webSession);
  const autoStarted = useRef(false);

  // 全自动：有场景且无会话（或此前是"没前端"空态）→ 后台起；真故障不循环
  useEffect(() => {
    if (!caps?.web || autoStarted.current) return;
    if (webSession && webSession.errorCode !== "web_no_app") return;
    autoStarted.current = true;
    void api.startWebPreview(projectId).catch(() => {});
  }, [projectId, caps, webSession]);

  if (caps === null) {
    return (
      <div className="pane-center">
        <IcoSpinner size={20} />
      </div>
    );
  }

  if (!caps.web) {
    return (
      <div className="preview-empty">
        <div className="device-error">{t("preview.scene.noWebTitle")}</div>
        <div className="device-error-detail">{t("preview.scene.noWebSub")}</div>
      </div>
    );
  }

  if (webSession?.status === "error" && webSession.errorCode !== "web_no_app") {
    return (
      <div className="preview-empty">
        <div className="device-error">{t("preview.app.failed")}</div>
        <div className="device-error-detail">{webSession.error ?? ""}</div>
        <button className="primary device-start-btn" onClick={() => void api.startWebPreview(projectId).catch(() => {})}>
          {t("preview.device.retry")}
        </button>
      </div>
    );
  }

  if (!webSession || webSession.status !== "ready") {
    return (
      <div className="pane-col">
        <div className="pane-strip">
          <IcoSpinner size={12} />
          <span>{webSession?.detail ?? "Starting dev server…"}</span>
        </div>
        <div className="pane-center" />
      </div>
    );
  }

  const publicUrl = webSession.publicUrl;
  if (publicUrl) {
    const openPreview = () => {
      // 先记一笔活跃（ensure 对已就绪会话只 touch），再同步 window.open —— 弹窗拦截只放行用户手势里的同步调用
      void api.startWebPreview(projectId).catch(() => {});
      window.open(publicUrl, "_blank", "noreferrer");
    };
    return (
      <div className="preview-empty preview-open" key={`open-${refreshTick}-${publicUrl}`}>
        <div className="device-error">{t("preview.open.title")}</div>
        <div className="device-error-detail">{t("preview.open.hint")}</div>
        <button className="primary device-start-btn" onClick={openPreview} data-testid="preview-open-btn">
          {t("preview.open.button")}
        </button>
        <div className="preview-open-meta">{publicUrl}</div>
        <div className="preview-open-meta">{t("preview.open.meta", { framework: webSession.framework, dir: webSession.appDir, port: webSession.port })}</div>
      </div>
    );
  }
  return (
    <div className="preview-frame">
      {/* 与 Studio 同源：绝不给 allow-same-origin（防偷 token + 项目间 storage 隔离）。
          沙箱 iframe = opaque origin，SameSite cookie 一律不发 —— 一切流量走 nonce 能力路径 */}
      <iframe
        key={`app-${refreshTick}-${webSession.nonce ?? ""}`}
        src={api.webPreviewUrl(projectId, webSession.nonce)}
        title="Web preview"
        sandbox="allow-scripts allow-forms allow-popups allow-modals"
      />
    </div>
  );
}
