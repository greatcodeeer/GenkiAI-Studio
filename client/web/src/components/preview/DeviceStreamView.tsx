import { useCallback, useEffect, useRef, useState } from "react";
import { api, useActiveProjectStore, useToastStore } from "@genkiai-studio/shared";
import type { PreviewCaps } from "@genkiai-studio/shared";
import { IcoHomeBar, IcoRotateCw, IcoSmartphone, IcoSpinner } from "../common/icons.js";
import { isSubmitEnter } from "../common/keyboard.js";
import { t } from "../../i18n.js";

/** serve-sim WS 触摸帧：1 字节 tag(0x03) + JSON {type,x,y}，坐标归一化 0..1（左上原点）。 */
const TOUCH_TAG = 0x03;
function encodeTouch(type: "begin" | "move" | "end", x: number, y: number): Uint8Array {
  const json = new TextEncoder().encode(JSON.stringify({ type, x, y }));
  const frame = new Uint8Array(1 + json.length);
  frame[0] = TOUCH_TAG;
  frame.set(json, 1);
  return frame;
}

/** 「预览 · iPhone」— 极简：caps 门禁 + 过程态状态条 + 全幅实时流。
 *  生命周期动作在 header 齿轮菜单；画面上只留悬浮交互条（键入/Home/旋转）。 */
export function DeviceStreamView({ projectId, caps, refreshTick }: { projectId: string; caps: PreviewCaps | null; refreshTick: number }) {
  const session = useActiveProjectStore((s) => s.deviceSession);
  const push = useToastStore((s) => s.push);
  const [busy, setBusy] = useState(false);
  const [aspect, setAspect] = useState(9 / 19.5);
  const [landscape, setLandscape] = useState(false);
  const [text, setText] = useState("");

  const base = api.devicePreviewUrl(projectId);
  const ready = session?.status === "ready";

  // ── WS 手势通道（懒建 + 断线重建；open 前缓冲避免首触丢失） ──────────────
  const wsRef = useRef<WebSocket | null>(null);
  const wsQueue = useRef<Uint8Array[]>([]);
  const sendTouch = useCallback(
    (type: "begin" | "move" | "end", x: number, y: number) => {
      const frame = encodeTouch(type, Math.min(1, Math.max(0, x)), Math.min(1, Math.max(0, y)));
      let ws = wsRef.current;
      if (!ws || ws.readyState === WebSocket.CLOSING || ws.readyState === WebSocket.CLOSED) {
        ws = new WebSocket(base.replace(/^http/, "ws") + "ws");
        ws.binaryType = "arraybuffer";
        ws.onopen = () => {
          for (const f of wsQueue.current.splice(0)) ws!.send(f);
        };
        ws.onclose = () => {
          wsQueue.current = [];
        };
        wsRef.current = ws;
      }
      if (ws.readyState === WebSocket.OPEN) ws.send(frame);
      else wsQueue.current.push(frame);
    },
    [base],
  );
  useEffect(() => {
    return () => {
      wsRef.current?.close();
      wsRef.current = null;
      wsQueue.current = [];
    };
  }, [projectId]);

  // ── 指针 → 归一化触摸（move 用 rAF 合帧） ────────────────────────────────
  const imgRef = useRef<HTMLImageElement>(null);
  const pointerDown = useRef(false);
  const pendingMove = useRef<{ x: number; y: number } | null>(null);
  const rafId = useRef<number | null>(null);

  const normalize = (e: { clientX: number; clientY: number }): { x: number; y: number } | null => {
    const rect = imgRef.current?.getBoundingClientRect();
    if (!rect || rect.width === 0 || rect.height === 0) return null;
    return { x: (e.clientX - rect.left) / rect.width, y: (e.clientY - rect.top) / rect.height };
  };
  const flushMove = () => {
    rafId.current = null;
    const p = pendingMove.current;
    if (p && pointerDown.current) sendTouch("move", p.x, p.y);
    pendingMove.current = null;
  };
  const onPointerDown = (e: React.PointerEvent<HTMLImageElement>) => {
    const p = normalize(e);
    if (!p) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    pointerDown.current = true;
    sendTouch("begin", p.x, p.y);
  };
  const onPointerMove = (e: React.PointerEvent<HTMLImageElement>) => {
    if (!pointerDown.current) return;
    pendingMove.current = normalize(e);
    rafId.current ??= requestAnimationFrame(flushMove);
  };
  const onPointerEnd = (e: React.PointerEvent<HTMLImageElement>) => {
    if (!pointerDown.current) return;
    pointerDown.current = false;
    if (rafId.current !== null) {
      cancelAnimationFrame(rafId.current);
      rafId.current = null;
      pendingMove.current = null;
    }
    const p = normalize(e);
    if (p) sendTouch("end", p.x, p.y);
  };

  // ── REST 动作 ────────────────────────────────────────────────────────────
  const run = (fn: () => Promise<unknown>) => {
    setBusy(true);
    fn()
      .catch((err) => push({ tone: "error", text: err instanceof Error ? err.message : String(err) }))
      .finally(() => setBusy(false));
  };
  const boot = () => run(() => api.startDevicePreview(projectId));
  const pressHome = () => run(() => api.sendDeviceInput(projectId, "button", "home"));
  const rotate = () => {
    const next = !landscape;
    setLandscape(next);
    run(() => api.sendDeviceInput(projectId, "rotate", next ? "landscape_left" : "portrait"));
  };
  const sendText = () => {
    const value = text.trim();
    if (!value) return;
    // 已知缺口：输入框先清空再发，发送失败只弹 toast、打的字就丢了；失败时 setText(value) 还原即可。
    setText("");
    run(() => api.sendDeviceInput(projectId, "type", value));
  };

  // ── 状态分支 ─────────────────────────────────────────────────────────────
  if (caps === null) {
    return (
      <div className="pane-center">
        <IcoSpinner size={20} />
      </div>
    );
  }

  if (!caps.ios) {
    return (
      <div className="preview-empty">
        <div className="device-error">{t("preview.scene.noIosTitle")}</div>
        <div className="device-error-detail">{t("preview.scene.noIosSub")}</div>
      </div>
    );
  }

  if (session?.status === "error" && session.errorCode !== "ios_no_app") {
    return (
      <div className="preview-empty">
        <div className="device-error">{t("preview.device.failed")}</div>
        <div className="device-error-detail">{session.error ?? ""}</div>
        <button className="primary device-start-btn" disabled={busy} onClick={boot}>
          {t("preview.device.retry")}
        </button>
      </div>
    );
  }

  if (session?.status === "starting") {
    return (
      <div className="pane-col">
        <div className="pane-strip">
          <IcoSpinner size={12} />
          <span>{session.detail ?? "Starting…"}</span>
        </div>
        <div className="pane-center" />
      </div>
    );
  }

  if (!ready) {
    return (
      <div className="preview-empty">
        <div className="device-error">{t("preview.sim.off")}</div>
        <div className="device-error-detail">{t("preview.sim.offSub")}</div>
        <button className="primary device-start-btn" disabled={busy} onClick={boot}>
          {busy ? <IcoSpinner size={13} /> : <IcoSmartphone size={13} />}
          {t("preview.sim.boot")}
        </button>
      </div>
    );
  }

  return (
    <div className="device-view">
      <div className="device-stage">
        <div className="device-shell">
          {/* MJPEG 长连接：浏览器原生渲染 multipart 流；指针事件在 img 上归一化转发 */}
          <img
            key={`stream-${refreshTick}`}
            ref={imgRef}
            src={`${base}stream.mjpeg`}
            alt={session.deviceName}
            draggable={false}
            style={{ aspectRatio: String(aspect) }}
            onLoad={(e) => {
              const el = e.currentTarget;
              if (el.naturalWidth > 0 && el.naturalHeight > 0) setAspect(el.naturalWidth / el.naturalHeight);
            }}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerEnd}
            onPointerCancel={onPointerEnd}
          />
        </div>
        <div className="device-overlay">
          <input
            className="device-overlay-input"
            placeholder={t("preview.device.textPlaceholder")}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (isSubmitEnter(e)) void sendText();
            }}
          />
          <button className="ghost" title={t("preview.device.home")} disabled={busy} onClick={pressHome}>
            <IcoHomeBar size={14} />
          </button>
          <button className="ghost" title={t("preview.device.rotate")} disabled={busy} onClick={rotate}>
            <IcoRotateCw size={14} />
          </button>
        </div>
      </div>
    </div>
  );
}
