/**
 * Live View 接管：browserTakeover 时云端浏览器铺满聊天中区，问询卡片浮在画面上。
 * 观看与操作都在当前聊天窗口内完成。
 *
 * 顶部左侧工具条（纯图标）：小手 / 放大 / 缩小 / 后退 / 前进 / 刷新。
 * - 小手关时输入恒注入远端：指针/滚轮/键盘直达页面（点画面即聚焦隐藏 input 承接键盘/IME）。
 *   滚轮的 dx / dy 与 DOM `WheelEvent` 同号原样上行（符号约定见 hand-pan.ts）。
 * - 小手开时画面区盖一层薄遮罩，点击/滚轮/键盘都不进网页：拖动 = 移动画面（内容跟手，放大时
 *   先平移画面、到边再滚网页），双指捏合 / 触控板捏合 = 缩放，遮罩上的普通滚轮当拖动。
 * - 缩放是**本端**放大（canvas CSS 宽度 ×zoom，stage 滚动容器承载平移），以锚点为中心
 *   （按钮 = 视口中心，捏合 = 两指中点）；坐标映射按 canvas 实际显示矩形算，与缩放无关。
 *   观看端不发 viewport（不动远端形状 —— 旁观不干扰驾驶方）。
 * - 后退/前进/刷新走服务端 navCmd（CDP 导航历史）。无自定 URL 输入。
 *
 * 传输：/ws/liveview?fmt=bin（二进制帧，2026-10-17）+ frame-sink（只画最新）；**收到即 ack**（解码不进流控往返）。卡片答掉即卸载，WS 随之关闭。
 * 同指纹只有一台设备收画面（Ethan 2026-10-17）：服务端 hello/state 带 `viewing`，"elsewhere" 时罩一层「正在另一台设备上显示」，点一下发 `claim` 换到这里；
 * 有输入也会自动换过来（服务端判）。
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, useAuthStore } from "@genkiai-studio/shared";
import { IcoArrowLeft, IcoArrowRight, IcoHand, IcoRotateCw, IcoSpinner, IcoZoomIn, IcoZoomOut } from "../common/icons.js";
import { t } from "../../i18n.js";
import { createFrameSink, parseBinaryFrame } from "./frame-sink.js";
import { ZOOM_MAX, ZOOM_MIN, clampZoom, fractionAt, handDrag, panToKeep, remoteAt, type Box } from "./hand-pan.js";

type Status = "connecting" | "ready" | "error";

export function LiveViewCard() {
  const serverUrl = useAuthStore(s => s.serverUrl);
  const token = useAuthStore(s => s.token);
  const [status, setStatus] = useState<Status>("connecting");
  const [stateUnavailable, setStateUnavailable] = useState(false);
  // Studio closed this viewer after 2 hours without human or agent activity (live-view.ts LIVEVIEW_IDLE_CODE).
  const [idleReleased, setIdleReleased] = useState(false);
  const [url, setUrl] = useState("");
  const [retryTick, setRetryTick] = useState(0);
  const [zoom, setZoom] = useState(1);
  const [hand, setHand] = useState(false);
  // 历史可用性（服务端 hello/state 随带；首页后退置灰、无前进历史前进置灰）
  const [canGoBack, setCanGoBack] = useState(false);
  const [canGoForward, setCanGoForward] = useState(false);
  // 2026-10-17 · 画面此刻在另一台设备上（服务端 viewing:"elsewhere"；值 = 对方 platform）；null = 在这里
  const [elsewhere, setElsewhere] = useState<string | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const keyInputRef = useRef<HTMLInputElement>(null);
  const remoteSize = useRef({ w: 0, h: 0 });
  const composing = useRef(false);
  // 刷新键双职能（六调，iOS 同语义）：重建连接（重新 attach = 夺回控制权）+ 连上后刷新页面
  const reloadOnReady = useRef(false);

  const send = useCallback((msg: Record<string, unknown>) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  }, []);

  useEffect(() => {
    setStatus("connecting");
    setStateUnavailable(false);
    setIdleReleased(false);
    setUrl("");
    setCanGoBack(false);
    setCanGoForward(false);
    remoteSize.current = { w: 0, h: 0 };
    const canvas = canvasRef.current;
    if (canvas) canvas.getContext("2d")?.clearRect(0, 0, canvas.width, canvas.height);
    if (!token) return;
    setElsewhere(null);
    const ws = new WebSocket(api.liveViewWsUrl({ binary: true }));
    ws.binaryType = "arraybuffer";
    wsRef.current = ws;
    const sink = createFrameSink(() => wsRef.current === ws ? canvasRef.current : null);
    const ack = () => { if (wsRef.current === ws && ws.readyState === WebSocket.OPEN) ws.send('{"t":"ack"}'); };
    ws.onmessage = (ev) => {
      if (wsRef.current !== ws) return;
      if (ev.data instanceof ArrayBuffer) {
        // 二进制帧：收到即 ack，再解码（解码慢只会覆盖暂存、画最新的）
        const f = parseBinaryFrame(ev.data);
        ack();
        if (!f || f.header.t !== "frame") return;
        if (f.header.w && f.header.h) remoteSize.current = { w: f.header.w, h: f.header.h };
        sink.push(f.jpeg);
        return;
      }
      let msg: { t: string; code?: string; data?: string; w?: number; h?: number; url?: string; canGoBack?: boolean; canGoForward?: boolean; viewing?: string; by?: string };
      try {
        msg = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      const applyNavFlags = () => {
        // flags 缺席（历史查询失败的降级 state）时保持上一次按钮态
        if (typeof msg.canGoBack === "boolean") setCanGoBack(msg.canGoBack);
        if (typeof msg.canGoForward === "boolean") setCanGoForward(msg.canGoForward);
      };
      const applyViewing = () => {
        if (msg.viewing === "here") setElsewhere(null);
        else if (msg.viewing === "elsewhere") setElsewhere(msg.by ?? "");
      };
      if (msg.t === "frame") {
        // 老服务端的文本帧：同样收到即 ack
        ack();
        if (msg.w && msg.h) remoteSize.current = { w: msg.w, h: msg.h };
        if (msg.data) sink.push(msg.data);
      } else if (msg.t === "hello") {
        setStatus("ready");
        setUrl(msg.url ?? "");
        applyNavFlags();
        applyViewing();
        if (reloadOnReady.current) {
          reloadOnReady.current = false;
          if (ws.readyState === WebSocket.OPEN) ws.send('{"t":"navCmd","cmd":"reload"}');
        }
      } else if (msg.t === "state") {
        if (typeof msg.url === "string") setUrl(msg.url); // viewing 变化的 state 不带 url
        applyNavFlags();
        applyViewing();
      } else if (msg.t === "err") {
        setStateUnavailable(msg.code === "browser_state_unavailable");
        setIdleReleased(msg.code === "idle_released");
        setStatus("error");
      }
    };
    ws.onclose = () => {
      if (wsRef.current === ws) setStatus("error");
    };
    ws.onerror = () => { if (wsRef.current === ws) setStatus("error"); };
    return () => {
      wsRef.current = null;
      ws.close();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serverUrl, token, retryTick]);

  // ── 指针（恒注入；坐标按帧 CSS 尺寸映射，与本端缩放无关） ─────────
  const toRemote = (e: { clientX: number; clientY: number }): { x: number; y: number } | null => {
    const canvas = canvasRef.current;
    const { w, h } = remoteSize.current;
    if (!canvas || !w || !h) return null;
    const rect = canvas.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return null;
    return {
      x: Math.round(((e.clientX - rect.left) / rect.width) * w),
      y: Math.round(((e.clientY - rect.top) / rect.height) * h),
    };
  };
  const pendingMove = useRef<{ x: number; y: number } | null>(null);
  const rafId = useRef<number | null>(null);
  const flushMove = () => {
    rafId.current = null;
    if (pendingMove.current) send({ t: "pointer", type: "move", ...pendingMove.current });
    pendingMove.current = null;
  };
  const buttonOf = (e: React.PointerEvent): "left" | "middle" | "right" => (e.button === 1 ? "middle" : e.button === 2 ? "right" : "left");
  const onPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const p = toRemote(e);
    if (!p) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    // 聚焦不许滚画面区（2026-10-10 Ethan：放大平移好的画面一点就复原）；input 本身也放在滚动容器外面
    keyInputRef.current?.focus({ preventScroll: true });
    send({ t: "pointer", type: "down", ...p, button: buttonOf(e), clickCount: Math.max(1, e.detail) });
  };
  const onPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    pendingMove.current = toRemote(e);
    rafId.current ??= requestAnimationFrame(flushMove);
  };
  const onPointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const p = toRemote(e);
    if (!p) return;
    send({ t: "pointer", type: "up", ...p, button: buttonOf(e), clickCount: Math.max(1, e.detail) });
  };

  // wheel 要 non-passive 才能 preventDefault；小手关时恒注入远端页面，DOM 与 CDP 同号、不改号
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const p = toRemote(e);
      if (p) send({ t: "wheel", ...p, dx: e.deltaX, dy: e.deltaY });
    };
    canvas.addEventListener("wheel", onWheel, { passive: false });
    return () => canvas.removeEventListener("wheel", onWheel);
  }, [status, send]);

  // ── 缩放（本端）：以视口里的锚点为中心，锚点下的画面内容缩放前后不动。1 倍是 fit、放大是
  // 按宽撑开，尺寸不是线性的，所以锚点记成画面的比例位置，排版以后（layout effect）再按新尺寸
  // 算偏移放回去。zoomRef 是最新请求的倍数（state 可能还没排版）。
  const zoomRef = useRef(1);
  const zoomAnchor = useRef<{ fx: number; fy: number; vx: number; vy: number } | null>(null);
  const contentBox = (): Box | null => {
    const canvas = canvasRef.current;
    if (!canvas || canvas.offsetWidth === 0) return null;
    return { left: canvas.offsetLeft, top: canvas.offsetTop, w: canvas.offsetWidth, h: canvas.offsetHeight };
  };
  const applyZoomAnchor = () => {
    const stage = stageRef.current;
    const box = contentBox();
    const a = zoomAnchor.current;
    if (!stage || !box || !a) return;
    const p = panToKeep(a.fx, a.fy, a.vx, a.vy, box);
    stage.scrollLeft = p.x;
    stage.scrollTop = p.y;
  };
  useLayoutEffect(applyZoomAnchor, [zoom]);
  /** 缩放到 next，视口点 (vx, vy) 下的内容不动；keep = 捏合开始时记下的比例位置。 */
  const zoomAround = (next: number, vx: number, vy: number, keep?: { fx: number; fy: number }) => {
    const stage = stageRef.current;
    const box = contentBox();
    if (stage && box) {
      const f = keep ?? fractionAt(vx, vy, stage.scrollLeft, stage.scrollTop, box);
      zoomAnchor.current = { fx: f.fx, fy: f.fy, vx, vy };
      applyZoomAnchor(); // 倍数不变（双指平移）时 layout effect 不跑，当场放回
    }
    const z = clampZoom(next);
    if (z !== zoomRef.current) {
      zoomRef.current = z;
      setZoom(z);
    }
  };
  const zoomByCenter = (k: number) => {
    const stage = stageRef.current;
    zoomAround(zoomRef.current * k, stage ? stage.clientWidth / 2 : 0, stage ? stage.clientHeight / 2 : 0);
  };

  // ── 小手：画面区盖一层薄遮罩，遮罩下点击 / 滚轮 / 键盘都不进网页。拖动 = 移动画面：内容跟手，
  // 先平移放大的画面，到边以后剩下的量滚远端页面（1 倍没有平移余量，整段都滚页面）。两指捏合
  // = 缩放（两指中点为锚）；遮罩上的 Ctrl+滚轮（Chrome / Firefox 的触控板捏合）与 Safari 的
  // gesture 事件也是缩放，普通滚轮当拖动。远端 wheel 按帧合并，打在视口中心对应的远端坐标。
  const maskRef = useRef<HTMLDivElement>(null);
  const handPtrs = useRef(new Map<number, { x: number; y: number }>());
  const pinch = useRef<{ dist: number; zoom: number; fx: number; fy: number } | null>(null);
  const handWheel = useRef({ dx: 0, dy: 0 });
  const handRaf = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (handRaf.current != null) cancelAnimationFrame(handRaf.current);
    },
    [],
  );
  const flushHandWheel = () => {
    handRaf.current = null;
    const { dx, dy } = handWheel.current;
    handWheel.current = { dx: 0, dy: 0 };
    const stage = stageRef.current;
    const box = contentBox();
    const { w, h } = remoteSize.current;
    if (!stage || !box || !w || !h || (!dx && !dy)) return;
    const p = remoteAt(stage.clientWidth / 2, stage.clientHeight / 2, stage.scrollLeft, stage.scrollTop, box, { w, h });
    send({ t: "wheel", ...p, dx, dy });
  };
  const handDragBy = (dx: number, dy: number) => {
    const stage = stageRef.current;
    const box = contentBox();
    const { w } = remoteSize.current;
    if (!stage || !box || !w) return;
    const pan = { x: stage.scrollLeft, y: stage.scrollTop, maxX: stage.scrollWidth - stage.clientWidth, maxY: stage.scrollHeight - stage.clientHeight };
    const r = handDrag(dx, dy, pan, w / box.w);
    stage.scrollLeft = r.x;
    stage.scrollTop = r.y;
    if (!r.wheelDx && !r.wheelDy) return;
    handWheel.current.dx += r.wheelDx;
    handWheel.current.dy += r.wheelDy;
    handRaf.current ??= requestAnimationFrame(flushHandWheel);
  };
  const stagePoint = (x: number, y: number) => {
    const r = stageRef.current?.getBoundingClientRect();
    return r ? { vx: x - r.left, vy: y - r.top } : null;
  };
  /** 前两个指针的中点（视口坐标）与间距；不足两个返回 null。 */
  const twoFinger = () => {
    const [a, b] = [...handPtrs.current.values()];
    if (!a || !b) return null;
    const m = stagePoint((a.x + b.x) / 2, (a.y + b.y) / 2);
    return m ? { ...m, dist: Math.hypot(a.x - b.x, a.y - b.y) } : null;
  };
  const onHandDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    handPtrs.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (handPtrs.current.size !== 2) return;
    const stage = stageRef.current;
    const box = contentBox();
    const two = twoFinger();
    if (!stage || !box || !two) return;
    const f = fractionAt(two.vx, two.vy, stage.scrollLeft, stage.scrollTop, box);
    pinch.current = { dist: two.dist || 1, zoom: zoomRef.current, ...f };
  };
  const onHandMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const prev = handPtrs.current.get(e.pointerId);
    if (!prev) return;
    handPtrs.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const pz = pinch.current;
    if (pz && handPtrs.current.size >= 2) {
      const two = twoFinger();
      if (two) zoomAround((pz.zoom * two.dist) / pz.dist, two.vx, two.vy, pz);
      return;
    }
    handDragBy(e.clientX - prev.x, e.clientY - prev.y);
  };
  const onHandUp = (e: React.PointerEvent<HTMLDivElement>) => {
    handPtrs.current.delete(e.pointerId);
    if (handPtrs.current.size < 2) pinch.current = null;
  };
  // 遮罩上的滚轮 / Safari gesture 要 non-passive 才能 preventDefault（挡住整页缩放与滚动）。
  // 回调只读 ref 与稳定的 setter，挂一次不会读到旧值。
  useEffect(() => {
    const mask = maskRef.current;
    if (!mask) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const m = stagePoint(e.clientX, e.clientY);
      if (e.ctrlKey && m) zoomAround(zoomRef.current * Math.exp(-e.deltaY / 100), m.vx, m.vy);
      else handDragBy(-e.deltaX, -e.deltaY);
    };
    // Safari 的触控板捏合不发 Ctrl+滚轮，发非标准 gesture 事件（scale 相对手势开始）
    let gestureZoom = 1;
    const onGesture = (e: Event) => {
      e.preventDefault();
      const ge = e as Event & { scale?: number; clientX?: number; clientY?: number };
      if (e.type === "gesturestart") gestureZoom = zoomRef.current;
      const m = stagePoint(ge.clientX ?? 0, ge.clientY ?? 0);
      if (e.type === "gesturechange" && m && typeof ge.scale === "number") zoomAround(gestureZoom * ge.scale, m.vx, m.vy);
    };
    mask.addEventListener("wheel", onWheel, { passive: false });
    mask.addEventListener("gesturestart", onGesture);
    mask.addEventListener("gesturechange", onGesture);
    return () => {
      mask.removeEventListener("wheel", onWheel);
      mask.removeEventListener("gesturestart", onGesture);
      mask.removeEventListener("gesturechange", onGesture);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hand, status]);
  const toggleHand = () => {
    keyInputRef.current?.blur(); // 遮罩下键盘不进网页（input 同时 disabled）；退出后点画面重新聚焦
    handPtrs.current.clear();
    pinch.current = null;
    setHand((v) => !v);
  };

  // ── 键盘：隐藏 input 承接 printable/IME，控制键走 key 事件（点画面即聚焦）。小手开着时
  // input disabled（Tab 也聚焦不到），四个 handler 再各兜一层：一个键、一个字都不发 ──
  const CONTROL = new Set(["Enter", "Backspace", "Tab", "Escape", "Delete", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown"]);
  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (hand || composing.current) return;
    if (CONTROL.has(e.key)) {
      e.preventDefault();
      send({ t: "key", type: "down", key: e.key });
    }
  };
  const onKeyUp = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (hand || composing.current) return;
    if (CONTROL.has(e.key)) {
      e.preventDefault();
      send({ t: "key", type: "up", key: e.key });
    }
  };
  const onInput = (e: React.FormEvent<HTMLInputElement>) => {
    if (composing.current) return;
    const el = e.currentTarget;
    if (hand) el.value = "";
    if (el.value) {
      send({ t: "text", text: el.value });
      el.value = "";
    }
  };
  const onCompositionEnd = (e: React.CompositionEvent<HTMLInputElement>) => {
    composing.current = false;
    const el = e.currentTarget;
    if (hand) el.value = "";
    if (el.value) {
      send({ t: "text", text: el.value });
      el.value = "";
    }
  };

  return (
    <div className="lv-card">
      <div className="lv-card-bar">
        <button className={hand ? "lv-tool on" : "lv-tool"} title={t("lv.hand")} aria-label={t("lv.hand")} aria-pressed={hand} onClick={toggleHand}>
          <IcoHand size={14} />
        </button>
        <button className="lv-tool" title={t("lv.zoomIn")} aria-label={t("lv.zoomIn")} disabled={zoom >= ZOOM_MAX} onClick={() => zoomByCenter(1.25)}>
          <IcoZoomIn size={14} />
        </button>
        <button className="lv-tool" title={t("lv.zoomOut")} aria-label={t("lv.zoomOut")} disabled={zoom <= ZOOM_MIN} onClick={() => zoomByCenter(1 / 1.25)}>
          <IcoZoomOut size={14} />
        </button>
        <button className="lv-tool" title={t("lv.back")} aria-label={t("lv.back")} disabled={!canGoBack} onClick={() => send({ t: "navCmd", cmd: "back" })}>
          <IcoArrowLeft size={14} />
        </button>
        <button className="lv-tool" title={t("lv.forward")} aria-label={t("lv.forward")} disabled={!canGoForward} onClick={() => send({ t: "navCmd", cmd: "forward" })}>
          <IcoArrowRight size={14} />
        </button>
        {/* 刷新双职能（六调）：重建连接（夺回控制权）+ 连上后刷新页面 */}
        <button
          className="lv-tool"
          title={t("lv.refresh")}
          aria-label={t("lv.refresh")}
          onClick={() => {
            reloadOnReady.current = true;
            setRetryTick((n) => n + 1);
          }}
        >
          <IcoRotateCw size={14} />
        </button>
        <span className="lv-card-live">
          <span className="lv-preview-dot" /> LIVE
        </span>
      </div>
      {/* wrap 层只为小手遮罩提供定位锚（stage 自身是滚动容器，absolute 子元素会跟着
          缩放溢出滚走）；flex 收缩链原样传递。 */}
      <div className="lv-stage-wrap">
      {/* 直改㉒：stage 不再按远端画幅定高（aspectRatio 退役）——它吃掉卡内工具条以下全部
          高度；zoom=1 时 canvas 加 .fit 等比 contain 到 stage 里（宽高都不溢出），
          放大后按 zoom 撑宽、容器滚动查看（与从前同）。 */}
      <div className="lv-card-stage" ref={stageRef}>
        {status !== "ready" && (
          <div className="lv-preview-center">
            {status === "connecting" ? (
              <IcoSpinner size={16} />
            ) : (
              <>
                <span>{t(idleReleased ? "lv.idleReleased" : stateUnavailable ? "lv.stateError" : "lv.error")}</span>
                <button className="ghost" onClick={() => setRetryTick((n) => n + 1)}>
                  {t("lv.retry")}
                </button>
              </>
            )}
          </div>
        )}
        <canvas
          ref={canvasRef}
          className={zoom === 1 ? "lv-card-canvas manual fit" : "lv-card-canvas manual"}
          style={status === "ready" ? (zoom === 1 ? undefined : { width: `${zoom * 100}%` }) : { display: "none" }}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
          onContextMenu={(e) => e.preventDefault()}
        />
      </div>
      {/* 2026-10-17 · 画面在另一台设备上：罩层放在 wrap 里、stage 外（与小手遮罩同层）—— stage 是滚动容器，放大平移后罩层会跟着滚出视野（review #3） */}
      {status === "ready" && elsewhere !== null && (
        <button type="button" className="lv-elsewhere" onClick={() => send({ t: "claim" })}>
          {t("lv.elsewhere")}
        </button>
      )}
      {/* 隐藏输入承接键盘/IME —— 视觉不可见但保持可聚焦（点画面即聚焦）；小手开着时 disabled。放在 stage 外面、
          wrap 左上角：在滚动的 stage 里时，聚焦与打字都会让浏览器把它滚进视野，放大平移好的画面回到左上角 */}
      <input
        ref={keyInputRef}
        className="lv-keyinput"
        disabled={hand}
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        onKeyDown={onKeyDown}
        onKeyUp={onKeyUp}
        onInput={onInput}
        onCompositionStart={() => (composing.current = true)}
        onCompositionEnd={onCompositionEnd}
      />
      {hand && status === "ready" ? (
        <div
          ref={maskRef}
          className="lv-hand-mask"
          onPointerDown={onHandDown}
          onPointerMove={onHandMove}
          onPointerUp={onHandUp}
          onPointerCancel={onHandUp}
          onContextMenu={(e) => e.preventDefault()}
        />
      ) : null}
      </div>
      {status === "ready" && url && url !== "about:blank" && <span className="lv-preview-url">{url}</span>}
    </div>
  );
}
