/**
 * 手机实时画面：在自己的、没共享的 Assistant 房间里，主人看着手机、直接操作。
 * 三处用它：标题行的手机键打开（铺满聊天中区，有关闭键，Esc 关）；手机接管卡（`phoneTakeover`）弹着时铺在卡下面（卡浮在上面，答卡即收）；
 * iPhone 插件页连上以后铺满弹窗的内容区（不给 `onClose`：没有自己的关闭键，弹窗的 × 关）。
 * 挂不挂由调用方定（聊天区看 `usePhoneView` 与 `canUseIphoneInRoom`：离开房间、主机没了、这只共享了 ⇒ 卸掉；插件页看主机与手机检查）；这里挂上即连、卸载即关，
 * 自己只在人点 Retry 时重连。
 *
 * 传输：`/ws/phoneview?room=iphone:<userId>`（`api.phoneViewWsUrl`；`room` = 成员的 iPhone 插件房间 `plugins.iphone.room`，不是聊天房间），二进制帧 `[u32 BE 头长][头 JSON {w,h,dropped?}][JPEG]` 与 Live View 同一种，
 * 收到即 ack、再交给 frame-sink（只画最新一帧）。文字帧 hello / state 换状态，err 记下原话（服务端随后关连接）。卸载即关 WS。
 * 同一个人只有一台设备收画面：别处在看（viewing: "elsewhere"）⇒ 罩一层「Show here」，点了发 `claim`。打开（挂上 / Retry 重连）的那条连接
 * 服务端当场认作活跃的，不用发任何东西；别的时候画面只跟 `claim` 走 —— 非活跃观看端的输入服务端直接丢掉（review round 3），不会把画面换过来。
 *
 * 画面：canvas 按手机的长宽比放进画面区（contain，JS 算尺寸，不靠 object-fit），坐标 = 画出来那张图里的比例（`phone-gesture.ts`）。
 * 手势：按下 → 抬起分成 tap / long / swipe（同一个模块）。打字：隐藏 input 承接（含输入法的组字），Backspace / Enter 走 key。
 * 工具条：Home、Keyboard（聚焦 / 收起隐藏 input；触屏上就是弹出系统键盘）、Close（有关闭回调时）。鼠标点画面也聚焦它，触屏不聚焦（不然每点一下都弹键盘）。
 * 罩层：每个状态各一层（`phoneOverlay`）：connecting 菊花、offline / no_host / outdated 一句话、error / ended + Retry（= restart）、
 * idle_released + Resume（= restart）、elsewhere + Show here（= claim）、连接断了 + Retry（= 重连）。
 * 操作的闸（`phoneCanDrive`，review round 2）：只有「连着、live、这里在收画面」时手势 / 键 / 字 / Home 才发；判据读 `modelRef`（服务端一帧到就同步改），
 * 不等重绘。闸关着时隐藏输入框收起、禁用、清空（组字也作废）、进行中的手势作废 —— 这些输入发了服务端也只会丢掉，不能让人以为生效了；
 * 画面换到这台只能点「Show here」。
 */
import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { api, useAuthStore, type PhoneViewClientMsg, type PhoneViewErrMsg, type PhoneViewInput, type PhoneViewServerMsg } from "@genkiai-studio/shared";
import { IcoHomeBar, IcoKeyboard, IcoSpinner, IcoX } from "../common/icons.js";
import { t } from "../../i18n.js";
import { createFrameSink, parseBinaryFrame } from "./frame-sink.js";
import { classifyGesture, containRect, type Rect } from "./phone-gesture.js";
import { PHONE_VIEW_INITIAL, phoneCanDrive, phoneOverlay, phoneTextChunks, phoneViewOnServer, type PhoneAction, type PhoneViewModel } from "./phone-view-model.js";

const NO_SIZE = { w: 0, h: 0 };

/**
 * useState 顺序：model / retryTick / hasFrame / typing / img（帧的像素尺寸）/ box（画面区尺寸）。
 */
export function PhoneViewCard({ room, onClose }: { room: string; onClose?: () => void }) {
  const serverUrl = useAuthStore((s) => s.serverUrl);
  const token = useAuthStore((s) => s.token);
  const [model, setModel] = useState<PhoneViewModel>(PHONE_VIEW_INITIAL);
  const [retryTick, setRetryTick] = useState(0);
  const [hasFrame, setHasFrame] = useState(false);
  const [typing, setTyping] = useState(false);
  const [img, setImg] = useState(NO_SIZE);
  const [box, setBox] = useState(NO_SIZE);

  const rootRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const keyInputRef = useRef<HTMLInputElement>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const imgRef = useRef(NO_SIZE);
  const drawn = useRef(false);
  const composing = useRef(false);
  const gesture = useRef<{ id: number; x0: number; y0: number; t0: number; moved: number } | null>(null);
  /** 最新的模型（服务端的帧一到就同步写，操作的闸读它，不等重绘）。 */
  const modelRef = useRef<PhoneViewModel>(model);
  const commit = useCallback((next: PhoneViewModel) => {
    modelRef.current = next;
    setModel(next);
  }, []);

  /** 控制帧（ack / claim / restart）：连着就发。 */
  const send = useCallback((msg: PhoneViewClientMsg) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  }, []);
  /** 操作手机的输入：只在能操作时发（`phoneCanDrive`），别处在看 / 不是 live / 断了 ⇒ 丢掉。 */
  const sendInput = useCallback((input: PhoneViewInput) => {
    if (phoneCanDrive(modelRef.current)) send(input);
  }, [send]);

  useEffect(() => {
    commit(PHONE_VIEW_INITIAL);
    setHasFrame(false);
    drawn.current = false;
    const canvas = canvasRef.current;
    if (canvas) canvas.getContext("2d")?.clearRect(0, 0, canvas.width, canvas.height);
    if (!token) {
      commit({ ...PHONE_VIEW_INITIAL, link: "closed" });
      return;
    }
    const ws = new WebSocket(api.phoneViewWsUrl(room));
    ws.binaryType = "arraybuffer";
    wsRef.current = ws;
    const sink = createFrameSink(
      () => (wsRef.current === ws ? canvasRef.current : null),
      () => {
        if (drawn.current || wsRef.current !== ws) return;
        drawn.current = true;
        setHasFrame(true);
      },
    );
    ws.onmessage = (ev) => {
      if (wsRef.current !== ws) return;
      if (ev.data instanceof ArrayBuffer) {
        // 收到即 ack，再解码（解码慢只会覆盖暂存、画最新的）
        if (ws.readyState === WebSocket.OPEN) ws.send('{"t":"ack"}');
        const f = parseBinaryFrame(ev.data);
        if (!f) return;
        const { w, h } = f.header;
        if (w && h && (w !== imgRef.current.w || h !== imgRef.current.h)) {
          imgRef.current = { w, h };
          setImg({ w, h });
        }
        sink.push(f.jpeg);
        return;
      }
      let msg: PhoneViewServerMsg | PhoneViewErrMsg;
      try {
        msg = JSON.parse(String(ev.data)) as PhoneViewServerMsg | PhoneViewErrMsg;
      } catch {
        return;
      }
      if (msg && (msg.t === "hello" || msg.t === "state" || msg.t === "err")) commit(phoneViewOnServer(modelRef.current, msg));
    };
    const lost = () => {
      if (wsRef.current === ws && modelRef.current.link !== "closed") commit({ ...modelRef.current, link: "closed" });
    };
    ws.onclose = lost;
    ws.onerror = lost;
    return () => {
      wsRef.current = null;
      ws.close();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [room, serverUrl, token, retryTick]);

  // 画面区的尺寸（canvas 按它等比放）
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const sync = () => setBox((b) => (b.w === stage.clientWidth && b.h === stage.clientHeight ? b : { w: stage.clientWidth, h: stage.clientHeight }));
    sync();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(sync);
    ro.observe(stage);
    return () => ro.disconnect();
  }, []);

  // 标题行打开的（有关闭回调）：打开即聚焦卡片，Esc 马上能关
  useEffect(() => {
    if (onClose) rootRef.current?.focus({ preventScroll: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const overlay = phoneOverlay(model, hasFrame);
  const showing = overlay.kind === "none";
  const live = phoneCanDrive(model);

  // 闸关上（别处在看 / 不是 live / 断了）：隐藏输入框收起并清空、组字作废、进行中的手势作废（输入框同时 disabled）
  useEffect(() => {
    if (live) return;
    gesture.current = null;
    composing.current = false;
    const el = keyInputRef.current;
    if (el) {
      el.value = "";
      if (document.activeElement === el) el.blur();
    }
    setTyping(false);
  }, [live]);
  const fit = containRect({ left: 0, top: 0, width: box.w, height: box.h }, img.w || model.screen?.w || 0, img.h || model.screen?.h || 0);

  // ── 手势：按下 → 抬起；坐标按画出来的那张图（canvas 的框与图同比例，再按像素尺寸 contain 一次兜底） ──
  const drawnRect = (canvas: HTMLCanvasElement): Rect => {
    const r = canvas.getBoundingClientRect();
    return containRect({ left: r.left, top: r.top, width: r.width, height: r.height }, canvas.width, canvas.height);
  };
  const onPointerDown = (e: PointerEvent<HTMLCanvasElement>) => {
    if (!phoneCanDrive(modelRef.current) || !e.isPrimary || e.button !== 0 || gesture.current) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    gesture.current = { id: e.pointerId, x0: e.clientX, y0: e.clientY, t0: e.timeStamp, moved: 0 };
    // 鼠标 / 笔点画面 ⇒ 键盘直达手机；触屏不聚焦（每点一下都弹系统键盘），用工具条的 Keyboard
    if (e.pointerType !== "touch") keyInputRef.current?.focus({ preventScroll: true });
  };
  const onPointerMove = (e: PointerEvent<HTMLCanvasElement>) => {
    const g = gesture.current;
    if (!g || g.id !== e.pointerId) return;
    g.moved = Math.max(g.moved, Math.hypot(e.clientX - g.x0, e.clientY - g.y0));
  };
  const onPointerUp = (e: PointerEvent<HTMLCanvasElement>) => {
    const g = gesture.current;
    if (!g || g.id !== e.pointerId) return;
    gesture.current = null;
    const input = classifyGesture({ x0: g.x0, y0: g.y0, t0: g.t0, x1: e.clientX, y1: e.clientY, t1: e.timeStamp, moved: g.moved }, drawnRect(e.currentTarget));
    if (input) sendInput(input);
  };
  const onPointerCancel = (e: PointerEvent<HTMLCanvasElement>) => {
    if (gesture.current?.id === e.pointerId) gesture.current = null;
  };

  // ── 打字：隐藏 input 承接可打印字与输入法，Backspace / Enter 走 key ──
  const sendText = (text: string) => {
    for (const chunk of phoneTextChunks(text)) sendInput({ t: "text", text: chunk });
  };
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (composing.current || e.nativeEvent.isComposing) return;
    if (e.key === "Backspace") {
      e.preventDefault();
      sendInput({ t: "key", key: "backspace" });
    } else if (e.key === "Enter") {
      e.preventDefault();
      sendInput({ t: "key", key: "enter" });
    }
  };
  /** 输入框里的字发出去并清空；闸关着时照样清空、不发（不攒着，抢回画面后也不补发）。 */
  const flushInput = (el: HTMLInputElement) => {
    const value = el.value;
    el.value = "";
    if (value) sendText(value);
  };
  const toggleKeyboard = () => {
    const el = keyInputRef.current;
    if (!el || !phoneCanDrive(modelRef.current)) return;
    if (document.activeElement === el) el.blur();
    else el.focus({ preventScroll: true });
  };

  const act = (what: PhoneAction) => {
    if (what === "reconnect") setRetryTick((n) => n + 1);
    else if (what === "claim") send({ t: "claim" });
    else {
      send({ t: "restart" });
      commit({ ...modelRef.current, state: "connecting", reason: undefined });
    }
  };

  return (
    <div
      ref={rootRef}
      className="lv-card pv-card"
      data-testid="phone-view"
      data-state={model.link === "closed" ? "closed" : model.elsewhere ? "elsewhere" : model.state}
      tabIndex={-1}
      onKeyDown={(e) => {
        if (e.key !== "Escape" || !onClose) return;
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }}
    >
      <div className="lv-card-bar">
        {/* 按下不抢焦点：打字中按 Home 键盘不收；Keyboard 键按 activeElement 开 / 收 */}
        <button type="button" className="lv-tool" title={t("pv.home")} aria-label={t("pv.home")} disabled={!live} data-testid="phone-view-home"
          onMouseDown={(e) => e.preventDefault()} onClick={() => sendInput({ t: "key", key: "home" })}>
          <IcoHomeBar size={14} />
        </button>
        <button type="button" className={typing ? "lv-tool on" : "lv-tool"} title={t("pv.keyboard")} aria-label={t("pv.keyboard")} aria-pressed={typing} disabled={!live} data-testid="phone-view-keyboard"
          onMouseDown={(e) => e.preventDefault()} onClick={toggleKeyboard}>
          <IcoKeyboard size={14} />
        </button>
        <span className="pv-title">{t("pv.title")}</span>
        {showing && (
          <span className="lv-card-live">
            <span className="lv-preview-dot" /> LIVE
          </span>
        )}
        {onClose && (
          <button type="button" className="lv-tool" title={t("pv.close")} aria-label={t("pv.close")} data-testid="phone-view-close" onClick={onClose}>
            <IcoX size={14} />
          </button>
        )}
      </div>
      <div className="pv-stage" ref={stageRef}>
        <canvas
          ref={canvasRef}
          className="pv-canvas"
          data-testid="phone-view-canvas"
          style={showing ? { left: fit.left, top: fit.top, width: fit.width, height: fit.height } : { display: "none" }}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerCancel}
          onLostPointerCapture={onPointerCancel}
          onContextMenu={(e) => e.preventDefault()}
        />
        {overlay.kind === "spinner" && (
          <div className="pv-overlay" role="status" data-testid="phone-view-overlay">
            <IcoSpinner size={16} />
            <span>{t(overlay.text)}</span>
          </div>
        )}
        {overlay.kind === "message" && (
          <div className="pv-overlay" role="status" data-testid="phone-view-overlay">
            <span>{t(overlay.text)}</span>
            {overlay.reason && <span className="pv-reason">{overlay.reason}</span>}
            {overlay.action && (
              <button type="button" className="ghost" data-testid={`phone-view-${overlay.action.do}`} onClick={() => act(overlay.action!.do)}>
                {t(overlay.action.label)}
              </button>
            )}
          </div>
        )}
        {/* 隐藏输入：视觉不可见但可聚焦；字与输入法组好的字发给手机，发完清空 */}
        <input
          ref={keyInputRef}
          className="lv-keyinput"
          aria-label={t("pv.keyboard")}
          data-testid="phone-view-keyinput"
          disabled={!live}
          autoCapitalize="off"
          autoCorrect="off"
          autoComplete="off"
          spellCheck={false}
          onFocus={() => setTyping(true)}
          onBlur={() => setTyping(false)}
          onKeyDown={onKeyDown}
          onInput={(e) => {
            if (!composing.current) flushInput(e.currentTarget);
          }}
          onCompositionStart={() => (composing.current = true)}
          onCompositionEnd={(e) => {
            composing.current = false;
            flushInput(e.currentTarget);
          }}
        />
      </div>
    </div>
  );
}
