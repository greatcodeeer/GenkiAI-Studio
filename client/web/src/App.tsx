import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { localizeServerMessage, refreshMeta, setSpaceGoneHandler, studioTabTitle, useAskBadgeStore, useAuthStore, useToastStore } from "@genkiai-studio/shared";
import { LoginView } from "./views/LoginView.js";
import { StudioView } from "./views/StudioView.js";
import { AdminGate } from "./views/AdminView.js";
import { ConfirmHost } from "./components/common/ConfirmHost.js";
import { WebPushNotice } from "./components/common/WebPushNotice.js";
import { ConnectionOverlay, useConnectionState } from "./components/common/ConnectionOverlay.js";
import { usePhoneBrowserHint } from "./PhoneBrowser.js";
import { MeetingHud } from "./components/chat/MeetingHud.js";
import { VoiceCallPane } from "./components/chat/VoiceCallPane.js";
import { DictationBar } from "./components/chat/DictationBar.js";
import { t, useI18nState } from "./i18n.js";
import { setDraftScope } from "./lib/composer-draft.js";
import { nodeMetaOf, nodeRootLanding, STUDIO_PATH } from "./lib/node-admin.js";
import { meetingRecorderSnapshot, subscribeMeetingRecorder } from "./lib/meeting-recorder.js";
import { subscribeVoiceCall, voiceCallSnapshot } from "./lib/voice-call.js";

/** /api/meta 没有超时：请求挂着不回时，等这么久就不再等，按「不知道是不是节点」就地画 Studio。 */
const LANDING_META_WAIT_MS = 5_000;

export function App() {
  useI18nState();
  const hydrated = useAuthStore((s) => s.hydrated);
  const token = useAuthStore((s) => s.token);
  const toasts = useToastStore((s) => s.toasts);
  const pushToast = useToastStore((s) => s.push);
  // 遮罩状态的单一来源：既决定遮罩显不显示，也决定底层子树要不要 inert
  const conn = useConnectionState();
  // 录制中的 HUD 与断线遮罩共用同一套阻断：**fixed 遮罩只挡指针**，键盘要靠 inert
  // （断线遮罩那边 review #3 抓过：焦点还在 textarea 上时 Enter 照样穿到底下）。
  // `pending` 也算"在场"（T41）：录音停了但那段音频还拿在手上等他选继续/取消 ——
  // 此刻放开底下的界面，人第一件能做的事就是再起一场录音，手上那段就没了。
  const meetingActive = useSyncExternalStore(subscribeMeetingRecorder, () => {
    const s = meetingRecorderSnapshot();
    return s.recording || s.finishing || s.pending;
  });
  // T244 · 通话面在场（连接中 / 进行中 / 终态）时同样阻断底下的壳（键盘靠 inert）
  const voiceActive = useSyncExternalStore(subscribeVoiceCall, () => voiceCallSnapshot() !== null);
  // 标题栏说清「这是谁的 Space」（Ethan 2026-09-09）：`GenkiAI · olaf369`。
  // index.html 里的静态 <title> 只是 meta 到达之前的占位；母舰没有 tenant ⇒ 仍是「GenkiAI Studio」。
  const tenant = useAuthStore((s) => s.meta?.tenant ?? null);
  // 有卡片弹出时标签页结尾缀 🟠（Ethan 2026-09-12：「GenkiAI · pioneer 🟠」，切走了也一眼看出有东西要确认）。
  // 判据 = 服务端按人算的 `askBadge`（shared `useAskBadgeStore`，auth.ok / proj 帧每次 ask 集合变动都下发；
  // 登出归零）—— 与 app 图标角标同一事实源，不在端上自己数 pendingAsks。左栏顶部仍是 `studioTitle`，不缀。
  const askBadge = useAskBadgeStore((s) => s.badge);
  // 2026-11-05 · 节点 owner 从 `/` 进管理页（nodeRootLanding）。selector 只取标量：整个 meta 每次刷新都会带着 StudioView 重画
  const isNode = useAuthStore((s) => (s.meta ? !!nodeMetaOf(s.meta).node : null));
  const role = useAuthStore((s) => s.user?.role ?? null);
  const metaFailed = useAuthStore((s) => s.metaRefresh?.state === "failed");
  const landingSettled = useRef(false);
  const [metaWaitOver, setMetaWaitOver] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => {
      if (!landingSettled.current) setMetaWaitOver(true);
    }, LANDING_META_WAIT_MS);
    return () => clearTimeout(timer);
  }, []);
  useEffect(() => {
    document.title = studioTabTitle(tenant, askBadge);
  }, [tenant, askBadge]);

  // 2026-09-11 · Space 被删（relay 关闭码 / 探针，见 shared `markSpaceGone`）：shared 已清票清地址，这里只决定去哪。
  // 旧版 iPad App（2026-10-28 前的包）的网页壳里主框架被钉死在本 space origin，跳门户会被壳拦成外链 ⇒ 改成通知原生退场；
  // 现在的 App 走原生壳、不嵌 web；普通浏览器直接跳门户目录；
  // 母舰 / 直连没有门户 ⇒ 留在登录页（吐司已说明）。
  useEffect(() => {
    setSpaceGoneHandler(() => {
      const bridge = (window as unknown as { ReactNativeWebView?: { postMessage(s: string): void } }).ReactNativeWebView;
      if (bridge) {
        bridge.postMessage(JSON.stringify({ type: "genkiai-space-gone" }));
        return;
      }
      const portal = useAuthStore.getState().meta?.portalUrl;
      if (portal) window.location.assign(portal);
    });
    return () => setSpaceGoneHandler(null);
  }, []);

  useEffect(() => {
    void refreshMeta();
    // OAuth 失败回跳：登录卡片上显示持久横幅（未受邀 = 无权限提示）
    const err = new URLSearchParams(location.search).get("auth_error");
    if (err) {
      useAuthStore.setState({ authError: localizeServerMessage(err) });
      history.replaceState(null, "", "/");
    }
  }, [pushToast]);

  // 手机浏览器（2026-10-29 起不再整页拦下，见 PhoneBrowser.tsx）：打 html[data-phone]，登录后吐一次司提示 iOS App 的推送 / 听写 / 通话。
  usePhoneBrowserHint(!!token);

  // 水合期此前是 `return null`（白屏），现在交给遮罩转圈 —— 用户要的"没加载完不要先显示默认值"，
  // 反面也包括"什么都不显示"。水合完成前不能碰 setDraftScope / StudioView（token 还未定）。
  if (!hydrated) return <ConnectionOverlay state={conn} />;

  // 草稿绑定当前账号（review #5 major）：`switchAccount` 是同标签页 reload，
  // sessionStorage 会活下来 —— 不绑账号的话，A 在共享项目里的草稿会出现在 B 眼前。
  // **必须在 <StudioView/> 之前**：Composer 是在挂载那一刻惰性读草稿的，
  // 作用域晚一步设，读到的就是上一个账号那桶。这里是幂等的模块级 setter，可在 render 阶段调。
  setDraftScope(token);

  // 2026-11-04 · `/reset?token=` 走登录页的重置表。浏览器里若还存着一张已作废的票（别处用过重置链接、或被 owner 收掉），开机握手 auth.err 会亮起
  // 会话遮罩并把壳 inert，表就点不到了（review#3）：这条路上不画遮罩、不 inert；设完 completeLogin 换票后整页重起（LoginView）。
  const resetRoute = location.pathname === "/reset";

  // 落点每次登录只判一次（登出就重置）：已经在 Studio 里的成员被提成 owner，不能当场被拽去管理页。
  // replaceState 放在 render 里同 setDraftScope：幂等，紧接着下面读 pathname 就是新路径，不多画一帧 Studio。
  if (!token) {
    // 刚登出：/studio 不留在地址栏，下次登录按入口算。一开机就没登录时照留（书签、已清参的推送深链），登录后就是要进 Studio
    if (landingSettled.current && location.pathname === STUDIO_PATH) history.replaceState(null, "", "/");
    landingSettled.current = false;
  }
  const landing = token && !resetRoute && !landingSettled.current ? nodeRootLanding(location, { isNode, role, metaFailed: metaFailed || metaWaitOver }) : null;
  if (token && landing !== "wait") landingSettled.current = true;
  if (landing === "/admin") history.replaceState(null, "", landing);

  return (
    <>
      {/* `inert` 是"全屏阻断"里真正管用的那一半：fixed 遮罩只挡得住指针，挡不住键盘 ——
          断线前若焦点还在 Composer 的 textarea 上，Enter 照样穿到底下（review #3 的 major）。
          inert 让整棵子树不可聚焦、不可点击、读屏也划不进去。
          外层用 `display:contents`（见 theme.css）：inert 是 DOM 语义、不依赖布局，这样包一层
          不会切断 .studio 赖以撑满视口的高度链。 */}
      {/* React 19 把 inert 当**布尔** prop 处理：传 `""` 会被判成 falsy、属性根本不渲染
          （实测 `hasAttribute("inert") === false`），必须传真布尔。 */}
      <div className="app-shell" inert={(!resetRoute && conn.show) || meetingActive || voiceActive}>
        {/* 2026-10-30 自节点 · `/admin` 与 `/admin/<section>` = 节点管理页（owner 且 meta.node；其余身份看到一张「无权限」卡，见 AdminGate；分区路由见 adminSectionOf）。
            2026-11-04 · `/reset?token=` = 密码重置链接：已登录也画登录页的重置表（owner 给自己发的链接多半在已登录的浏览器里打开；设完 completeLogin 换票）
            landing === "wait" 期间不挂 Studio（不用先挂再卸）：开机阶段上面还盖着 ConnectionOverlay，盖子先走了就看到这行 Loading */}
        {token && !resetRoute ? landing === "wait" ? <div className="admin-loading">{t("common.loading")}</div> : location.pathname === "/admin" || location.pathname.startsWith("/admin/") ? <AdminGate /> : <StudioView /> : <LoginView />}
      </div>
      {/* 遮罩排在 ConfirmHost / toast-host **之前**：它全屏阻断，但确认框与吐司必须还能盖在
          它上面 —— 否则断线时弹出的确认框被自己人挡住就成了死局（iOS T18 同一处理）。/reset 路上不画（见上）。 */}
      {!resetRoute && <ConnectionOverlay state={conn} />}
      {/* 录制 HUD 与断线遮罩的上下关系由 **z-index** 定（88 < 90，见 theme.css 的分层图）：
          真断线时那层要盖在录音 HUD 上面 —— 此刻上传必然发不出去，得让人看到是断了，
          而不是对着一个还在计时的录音界面等。这里的 DOM 次序不承担这件事。 */}
      <MeetingHud />
      <VoiceCallPane />
      {/* 2026-09-16 · Web 口述的**兜底条**也在这一层（audit @ a6b6d150 #1）：它不是阻断层、不进 inert 判据。2026-09-17 起进行中的
          画面正常在 Composer 里（录音 / 失败待决是输入区的 DictationField，识别中是口述键上的菊花），这条只在没有**可见** Composer 时出现——文件页签把 Composer 卸掉、或窄窗切到
          Workspace 页把 .chat 藏起（audit @ 7ef2c5bd #1）；所以它必须活在 Composer 之外，停止 / 取消不能随 Composer 消失或被藏起。 */}
      <DictationBar />
      <ConfirmHost />
      <div className="toast-host">
        {token && <WebPushNotice />}
        {toasts.map((t) => (
          <div key={t.id} className={`toast ${t.tone}`}>
            {t.text}
          </div>
        ))}
      </div>
    </>
  );
}
