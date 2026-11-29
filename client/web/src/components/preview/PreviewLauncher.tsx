import { useEffect, useRef, useState } from "react";
import { api, confirmDialog, confirmResetPreviewAccess, OPS_PAGE_URL, REMOTE_HOST_LIMIT, remoteHostTitle, useActiveProjectStore, useAuthStore, useConnectionStore, useProjectsStore, useToastStore } from "@genkiai-studio/shared";
import type { PreviewCaps, RemoteHostInfo } from "@genkiai-studio/shared";
import { WorkspaceDialog } from "../common/WorkspaceDialog.js";
import { IcoSettingsCog, IcoSpinner } from "../common/icons.js";
import { PreviewPane } from "./PreviewPane.js";
import { DeviceStreamView } from "./DeviceStreamView.js";
import { PreviewActionsMenu } from "./PreviewActionsMenu.js";
import { RemoteAssistDialog, remoteDotClass, remoteHostStatus, remoteHostView, useNow, type RemoteView } from "./RemoteAssistDialog.js";
import { t } from "../../i18n.js";
import { useIsDemo } from "../common/DemoBand.js";

type Action = "open" | "start" | "restart" | "stop" | "reset";
const EMPTY_HOSTS: RemoteHostInfo[] = [];

const escapeHtml = (raw: string): string =>
  raw.replace(/[&<>"]/g, (ch) => (ch === "&" ? "&amp;" : ch === "<" ? "&lt;" : ch === ">" ? "&gt;" : "&quot;"));

/**
 * 预留标签页里的占位文档。
 *
 * 为什么需要它（2026-09-18，Ethan 在 olaf369 /「方舟」撞到）：为躲弹窗拦截，"Open URL" 必须在点击的同一个
 * 同步任务里就把新标签页开出来 —— 那时公网 URL 还不知道，于是标签页停在 `about:blank`，dev server 起不来时
 * 人看到的就是"点了 Open URL，弹出个 about:blank，然后一直转圈"。地址栏改不了（能力路径还没拿到），
 * 但**页面内容可以**：about:blank 与 Studio 同源，直接把一页写进去，等待有话说、失败有原因。
 */
export function reservedTabPage(title: string, note: string, detail?: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
:root{color-scheme:dark light}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0e0f12;color:#e7e9ee;
font:15px/1.6 ui-sans-serif,-apple-system,"Segoe UI",system-ui,sans-serif}
@media (prefers-color-scheme:light){body{background:#f6f7f9;color:#1a1c20}}
main{max-width:720px;padding:32px 24px;text-align:center}
h1{margin:0 0 10px;font-size:19px;font-weight:600}
p{margin:0;color:#98a0ad;font-size:13px}
pre{margin:22px 0 0;padding:14px 16px;text-align:left;white-space:pre-wrap;overflow-wrap:anywhere;max-height:50vh;overflow:auto;
border-radius:10px;background:rgba(127,127,127,.14);color:#c9ced8;font-size:12px;line-height:1.55}
.dot{width:26px;height:26px;margin:0 auto 18px;border-radius:50%;border:2px solid rgba(127,127,127,.3);border-top-color:#6ea8ff;animation:spin .9s linear infinite}
@keyframes spin{to{transform:rotate(360deg)}}
</style></head><body><main>${detail === undefined ? '<div class="dot"></div>' : ""}
<h1>${escapeHtml(title)}</h1><p>${escapeHtml(note)}</p>${detail ? `<pre>${escapeHtml(detail)}</pre>` : ""}</main></body></html>`;
}

/** 往预留标签页里写一页；写成了返回 true。导航到公网 URL 之后就别再碰它（那已经是别的 origin）。 */
export function paintReservedTab(tab: Window | null, html: string): boolean {
  if (!tab || tab.closed) return false;
  try {
    const doc = tab.document;
    doc.open();
    doc.write(html);
    doc.close();
    return true;
  } catch {
    return false; // 被浏览器接管 / 已经跨源：占位本就是锦上添花
  }
}

/** Looking at available actions never starts a server. Every mutation requires a click. */
export function PreviewLauncher({ projectId, requested, onConsume }: { projectId: string | null; requested: boolean; onConsume: () => void }) {
  const ready = useConnectionStore(s => s.ready);
  // 主项目（GenkiAI 母舰）没有 dev server 可预览，服务控制也不在 Studio 里（独立的 ops.rsi.am 控制页，`client/ops/`）：
  // 主项目的菜单里 Open URL 在新标签页打开 ops 页，没有起停 dev server 与 iPhone 预览；Remote Instance 一组照常（2026-10-12 Ethan）。
  const isMain = useProjectsStore(s => !!projectId && (s.projects.find(p => p.id === projectId)?.isMain ?? false));
  // 实时会话（服务端 `webPreview` 帧的唯一事实源）：菜单据此决定 Open URL 亮不亮、底部写什么。
  // 只认属于本项目的那一份 —— 换房瞬间 store 里可能还挂着上一间的会话。
  const liveSession = useActiveProjectStore(s => s.webSession);
  // Remote Instance 的主机（`remoteAssist` 帧 / 进房快照；成员也有，不带输出）：菜单里每台一行，看得到在不在线、在跑什么
  const remoteHosts = useActiveProjectStore(s => (projectId && s.projectId === projectId ? s.remoteHosts : EMPTY_HOSTS));
  const [menu, setMenu] = useState(false);
  const [loading, setLoading] = useState(true);
  const [caps, setCaps] = useState<PreviewCaps | null>(null);
  const [busy, setBusy] = useState<Action | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [viewer, setViewer] = useState<"web" | "iphone" | null>(null);
  const [viewerMenu, setViewerMenu] = useState(false);
  const [tick, setTick] = useState(0);
  // Remote Instance 主机控制面板（计划 §6）：菜单里「Remote Instance」打开全部主机，主机行打开那台的页签
  const [remoteView, setRemoteView] = useState<RemoteView | null>(null);
  // 2026-10-28 · 演示账号：远程主机的写（/remote-assist*）服务端拒 ⇒ Remote Instance 一组与它的面板都不画
  const demo = useIsDemo();
  // 主机行的「用时 / 多久前见过」：菜单开着才走
  const now = useNow(1000, menu);
  const ref = useRef<HTMLDivElement>(null);
  const inFlight = useRef(false);
  const mounted = useRef(true);
  const presentation = useRef(0);
  const popup = useRef<Window | null>(null);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; ++presentation.current; popup.current?.close(); };
  }, []);
  const closeMenu = () => { ++presentation.current; setMenu(false); };
  const openMenu = () => { setLoading(true); setCaps(null); setError(null); setMenu(true); };
  useEffect(() => {
    if (!ready) { closeMenu(); setViewer(null); setRemoteView(null); popup.current?.close(); }
  }, [ready]);
  // 面板属于打开它的那个项目：换房就收起（下次打开重新取主机表）
  useEffect(() => { setRemoteView(null); }, [projectId]);
  useEffect(() => {
    if (requested && projectId && ready) { openMenu(); onConsume(); }
  }, [requested, projectId, ready, onConsume]);
  useEffect(() => {
    if (!menu || !projectId) return;
    let alive = true;
    let elapsed = false;
    let result: { caps: PreviewCaps } | { error: string } | null = null;
    const reveal = () => {
      if (!alive || !elapsed || !result) return;
      if ("caps" in result) setCaps(result.caps);
      else setError(result.error);
      setLoading(false);
    };
    // Keep the trigger spinning for at least 500 ms, and reveal only a settled menu.
    // Both the timer and response belong to this opening; closing invalidates them.
    const timer = window.setTimeout(() => { elapsed = true; reveal(); }, 500);
    void api.getPreviewCaps(projectId).then(value => { result = { caps: value }; reveal(); })
      .catch(cause => { result = { error: cause instanceof Error ? cause.message : String(cause) }; reveal(); });
    const onDown = (event: MouseEvent) => { if (!ref.current?.contains(event.target as Node)) closeMenu(); };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.stopPropagation(); closeMenu(); ref.current?.querySelector<HTMLButtonElement>("button")?.focus(); }
    };
    window.addEventListener("mousedown", onDown);
    ref.current?.addEventListener("keydown", onKey);
    const node = ref.current;
    return () => { alive = false; window.clearTimeout(timer); window.removeEventListener("mousedown", onDown); node?.removeEventListener("keydown", onKey); };
  }, [menu, projectId]);

  const run = async (action: Action) => {
    if (!projectId || inFlight.current || !ready) return;
    const auth = useAuthStore.getState();
    const sameAccount = () => useAuthStore.getState().token === auth.token && useAuthStore.getState().serverUrl === auth.serverUrl;
    // Operation validity survives menu/room changes, but never an interruption,
    // including a disconnect or identity change reversed before stop resolves.
    let uninterrupted = sameAccount() && useConnectionStore.getState().ready;
    const invalidate = () => { if (!sameAccount() || !useConnectionStore.getState().ready) uninterrupted = false; };
    const unsubscribeAuth = useAuthStore.subscribe(invalidate);
    const unsubscribeConnection = useConnectionStore.subscribe(invalidate);
    const current = () => mounted.current && sameAccount() && useActiveProjectStore.getState().projectId === projectId && useConnectionStore.getState().ready;
    const generation = presentation.current;
    const visible = () => uninterrupted && current() && presentation.current === generation;
    inFlight.current = true;
    setBusy(action); setError(null);
    // Reserve a new tab synchronously in the click so popup blockers do not eat the result.
    // Only a separate-origin public URL is sent there; same-origin previews stay sandboxed.
    const tab = action === "open" ? window.open("about:blank", "_blank") : null;
    // 先铺占位页（同源，写得进去），再断 opener —— 之后送进去的是另一个 origin 的公网 URL，
    // 不能让它经 window.opener 摸回 Studio 的鉴权源。
    paintReservedTab(tab, reservedTabPage("Opening the preview…", "This tab is being handed over to the dev server that is already running."));
    if (tab) tab.opener = null;
    popup.current = tab;
    try {
      if (action === "open") {
        // **Open URL 只打开「已经在服务的东西」**（audit @ 800a9559 #2）：用订阅到的 ready 会话直接导航，
        // 不再打 `POST /web-preview/start` —— 那个端点走的是 `ensure()`，帧一旦陈旧它会**先 stop 再重起**，
        // 既与「起服务归 Start/Restart」的分工相反，也可能把还在服务的会话掀掉。
        const live = useActiveProjectStore.getState().webSession;
        const serving = live && live.projectId === projectId && live.status === "ready" ? live : null;
        if (!serving) throw new Error("The dev server is not serving right now. Start it from this menu, then open the URL.");
        if (serving.publicUrl && /^https?:\/\//.test(serving.publicUrl) && new URL(serving.publicUrl).origin !== window.location.origin && tab && !tab.closed) {
          tab.location.replace(serving.publicUrl);
          popup.current = null;
        } else {
          tab?.close();
          // Includes a blocked popup: the viewer has a fresh, explicit Open action.
          setViewer("web");
        }
        closeMenu();
        return;
      }
      // Reset access（2026-10-23 Ethan）：凭证跨重启保留，只有这一下换 —— 旧链接、开着的标签页当场失效；经典会话在跑由服务端按新凭证重起
      if (action === "reset") {
        await api.rotateWebPreview(projectId);
        if (visible()) useToastStore.getState().push({ tone: "success", text: t("preview.menu.resetAccessDone") });
        return;
      }
      if (action === "restart" || action === "stop") {
        await api.stopWebPreview(projectId);
        if (action === "stop") {
          if (visible()) { closeMenu(); useToastStore.getState().push({ tone: "success", text: "Dev server stopped" }); }
          return;
        }
        // Complete the original restart across a room switch; never across an account change.
        if (!uninterrupted) return;
      }
      const session = await api.startWebPreview(projectId);
      if (!visible()) return;
      if (session.status !== "ready") throw new Error(session.error || "Dev server is still starting. Try again in a moment.");
      // 菜单**留着**：底部状态条会翻成 ready、Open URL 随之亮起 —— 起完还要再点一次地球才看得到，
      // 正是「点了没反应」的另一种写法。
      useToastStore.getState().push({ tone: "success", text: action === "restart" ? "Dev server restarted" : "Dev server started" });
    } catch (cause) {
      // 失败**留在标签页里说清楚**，而不是把它悄悄关掉：人多半正盯着这一页，
      // 空标签自己消失与"转了半天什么也没发生"是同一种体验。写不进去才退回关闭。
      const message = cause instanceof Error ? cause.message : String(cause);
      if (!paintReservedTab(tab, reservedTabPage("The preview could not be opened", "Start the dev server from the preview menu, fix the dev command if it keeps failing, then try Open URL again.", message))) {
        tab?.close();
      }
      if (visible()) setError(message);
    } finally {
      unsubscribeAuth();
      unsubscribeConnection();
      popup.current = null;
      inFlight.current = false;
      if (mounted.current) setBusy(null);
    }
  };

  /** Open URL 会送进新标签页的那条公网入口链接（另一个 origin 的 http(s) 地址）；母舰 / 经典 loopback 会话没有 ⇒ null，没什么可分享。 */
  const shareableUrl = (live: typeof liveSession): string | null =>
    live && live.projectId === projectId && live.status === "ready" && live.publicUrl && /^https?:\/\//.test(live.publicUrl) && new URL(live.publicUrl).origin !== window.location.origin
      ? live.publicUrl : null;

  // Share URL（2026-10-16 Ethan）：把 Open URL 会打开的整条链接复制到剪贴板。按点击那一刻的会话帧取链接（与 Open URL 同一条判据），
  // 帧陈旧 ⇒ 只说明原因；复制成了 ⇒ 收菜单 + toast。不起服务、不碰任何端点。
  const share = async () => {
    if (!projectId || !ready) return;
    const link = shareableUrl(useActiveProjectStore.getState().webSession);
    if (!link) { setError(t("preview.menu.shareNoLink")); return; }
    try {
      await navigator.clipboard.writeText(link);
      closeMenu();
      useToastStore.getState().push({ tone: "success", text: t("preview.menu.shareCopied") });
    } catch {
      setError(t("preview.menu.shareFailed"));
    }
  };

  // 会话属于本项目才算数；换房那一帧 store 里可能还是上一间的。
  const session = projectId && liveSession?.projectId === projectId ? liveSession : null;
  const running = session?.status === "ready" || session?.status === "starting";
  // **URL 没准备好就不让 Open URL 亮**（2026-09-18 Ethan）：从前它兼职"顺手把 dev server 起起来"，
  // 于是点下去先开一个空标签页、再等最长 45 秒 —— 起服务归 Start/Restart，这颗只负责"打开已经在服务的东西"。
  const urlReady = session?.status === "ready";
  // 会话自己的失败（换房回来、或别处停掉的）也要说出来，不能只在刚点过的那一轮里可见。
  const sessionError = session?.status === "error" && session.errorCode !== "web_no_app" ? session.error ?? null : null;
  const shownError = error ?? sessionError;
  const statusLine = busy
    ? t(busy === "open" ? "preview.menu.busyOpen" : busy === "start" ? "preview.menu.busyStart" : busy === "restart" ? "preview.menu.busyRestart" : busy === "reset" ? "preview.menu.busyReset" : "preview.menu.busyStop")
    : !session ? t("preview.menu.statusIdle")
    : session.status === "starting" ? (session.detail || t("preview.menu.statusStarting"))
    // 状态行只写框架与目录，不写公网链接（2026-10-16 Ethan：那条带 token 的长地址不该挂在菜单底下；要链接点 Share URL）
    : session.status === "ready" ? t("preview.menu.statusReady", { where: `${session.framework} · ${session.appDir === "." ? "project root" : session.appDir}` })
    : t("preview.menu.statusFailed");

  return <>
    <div className="workspace-preview" ref={ref}>
      {/* 忙着（起 / 停 / 重启在跑）时地球键照常可按（转圈照画）：收了菜单还能再开去点 Remote Instance（audit 8985da4d #1）；web 那几项仍按 busy 灰 */}
      <button className="ghost workspace-preview-trigger" aria-label={t("chat.preview")} title={t("chat.preview")} aria-expanded={menu && !loading} aria-busy={!!busy || menu && loading}
        disabled={!projectId || !ready} onClick={() => menu ? closeMenu() : openMenu()}>
        {busy || menu && loading ? <IcoSpinner size={22} /> : <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><circle cx="12" cy="12" r="9" /><ellipse cx="12" cy="12" rx="4" ry="9" /><path d="M3 12h18" /></svg>}
      </button>
      {menu && !loading && <div className="workspace-preview-menu" role="group" aria-label={t("preview.menu.title")}>
        {isMain && <button disabled={!!busy} title={t("preview.opsPage")} data-testid="preview-open-url" onClick={() => { closeMenu(); window.open(OPS_PAGE_URL, "_blank", "noopener,noreferrer"); }}>{t("preview.menu.openUrl")}</button>}
        {/* 项目没有 web 应用（caps.web 为 false）：web 两项照常摆出来但灰掉，原因写在 title 与底部状态行；
            Remote Instance 一组只看 caps.remote，不受影响（2026-10-13 Ethan），也不随 web 动作的 busy 灰掉（2026-10-18 Ethan） */}
        {!isMain && caps?.web && <>
          <button disabled={!!busy || !urlReady} title={urlReady ? undefined : t("preview.menu.openWhenReady")} data-testid="preview-open-url" onClick={() => void run("open")}>{t("preview.menu.openUrl")}</button>
          <button disabled={!!busy || !shareableUrl(session)} title={shareableUrl(session) ? undefined : t(urlReady ? "preview.menu.shareNoLink" : "preview.menu.openWhenReady")} data-testid="preview-share-url" onClick={() => void share()}>{t("preview.menu.shareUrl")}</button>
          {running
            ? <button disabled={!!busy} data-testid="preview-restart" onClick={() => void run("restart")}>{t("preview.menu.restartWeb")}</button>
            : <button disabled={!!busy} data-testid="preview-start" onClick={() => void run("start")}>{t("preview.menu.startWeb")}</button>}
          {running && <button disabled={!!busy} className="danger" data-testid="preview-stop" onClick={() => void run("stop")}>{t("preview.menu.stopWeb")}</button>}
          <button disabled={!!busy} className="danger" data-testid="preview-reset-access" onClick={() => void confirmDialog(confirmResetPreviewAccess()).then(ok => { if (ok) void run("reset"); })}>{t("preview.menu.resetAccess")}</button>
        </>}
        {!isMain && caps && !caps.web && <>
          <button disabled title={t("preview.menu.noWeb")} data-testid="preview-open-url">{t("preview.menu.openUrl")}</button>
          <button disabled title={t("preview.menu.noWeb")} data-testid="preview-start">{t("preview.menu.startWeb")}</button>
        </>}
        {!isMain && caps?.ios && <button disabled={!!busy} onClick={() => { closeMenu(); setViewer("iphone"); }}>iPhone preview</button>}
        {/* Remote Instance（计划 §6；Ethan 2026-10-12）：服务端 caps.remote 为真才有这一组（要 https 公网地址与门户下载根）——
            一行打开主机控制面板，下面每台主机一行（状态点、名字、在跑什么；Create 了还没连上的写「waiting to connect」）；Windows / Linux / macOS 在面板的「Create」里选。
            web 动作（起 / 停 / 重启）忙着时这一组照常可点（2026-10-18 Ethan：busy 只灰 web 那几项）：点了收菜单、开面板，忙着的那次动作照旧跑完、只是不再回菜单里报 */}
        {caps?.remote && !demo && <div className="workspace-preview-remote" role="group" aria-label={t("remote.menu.group")}>
          <button title={t("remote.menu.openHint")} data-testid="preview-remote-open" onClick={() => { closeMenu(); setRemoteView("all"); }}>
            <span className="workspace-preview-remote-name">{t("remote.title")}</span>
            <small>{t("remote.menu.count", { used: remoteHosts.length, limit: REMOTE_HOST_LIMIT })}</small>
          </button>
          {remoteHosts.map(host => <button key={host.id} className="workspace-preview-remote-host" data-testid={`preview-remote-host-${host.id}`}
            onClick={() => { closeMenu(); setRemoteView(remoteHostView(host.id)); }}>
            <span className={remoteDotClass(host)} aria-hidden="true" />
            <span className="workspace-preview-remote-text">
              <span className="workspace-preview-remote-name">{remoteHostTitle(host)}</span>
              <small>{remoteHostStatus(host, now)}</small>
            </span>
          </button>)}
        </div>}
        {shownError && <p className="workspace-error" role="alert">{shownError}</p>}
        {/* 弹层底部固定一行当前状态（Ethan 2026-09-18）：起没起、起到哪了、地址是什么，一眼看见 */}
        {!isMain && caps && <p className="workspace-preview-status" role="status" data-testid="preview-status">{caps.web ? statusLine : t("preview.menu.noWeb")}</p>}
      </div>}
    </div>
    {viewer && projectId && ready && <WorkspaceDialog title={viewer === "web" ? "Web preview" : "iPhone preview"} wide onClose={() => { setViewer(null); setViewerMenu(false); }}>
      <div className="workspace-preview-toolbar">
        <button className="ghost" title={t("preview.menu.title")} aria-label={t("preview.menu.title")} onClick={() => setViewerMenu(value => !value)}><IcoSettingsCog size={18} /></button>
        {viewerMenu && <PreviewActionsMenu projectId={projectId} mode={viewer} caps={caps} onRefresh={() => setTick(value => value + 1)} onClose={() => setViewerMenu(false)} />}
      </div>
      <div className="workspace-preview-body">{viewer === "web" ? <PreviewPane caps={caps} refreshTick={tick} /> : <DeviceStreamView projectId={projectId} caps={caps} refreshTick={tick} />}</div>
    </WorkspaceDialog>}
    {remoteView && projectId && ready && !demo && <RemoteAssistDialog key={projectId} projectId={projectId} view={remoteView} onView={setRemoteView} onClose={() => setRemoteView(null)} />}
  </>;
}
