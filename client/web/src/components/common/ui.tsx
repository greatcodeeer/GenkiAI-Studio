import type { ReactNode } from "react";
import { useEffect } from "react";

export function Avatar({ name, url, className = "" }: { name: string; url?: string; className?: string }) {
  const initial = (name || "?").trim().slice(0, 1).toUpperCase();
  return (
    <div className={`avatar ${className}`} title={name}>
      {url ? <img src={url} alt={name} referrerPolicy="no-referrer" /> : initial}
    </div>
  );
}

/**
 * 通用弹层。`aboveConnectionOverlay` 只给**断线时仍必须弹得出来**的那一类用（目前只有
 * `ConfirmHost`）—— 普通 app 弹层一律留在连接遮罩之下：它们是 `.app-shell` 的后代，断线时
 * 已被 `inert` 冻住，若还画在遮罩之上，用户看到的最上层就是一个点不动的僵死弹层，
 * Reconnecting 与 Retry 全被挡住，界面看着就是卡死（review #1 @ `ab937d7a` 的 major）。
 */
export function Modal({ onClose, children, aboveConnectionOverlay, className }: {
  onClose: () => void;
  children: ReactNode;
  aboveConnectionOverlay?: boolean;
  /** 附加在 `.modal` 卡片上的类（2026-09-17 首用：Auto-Input 设置页 `auto-input-full` 铺满视口，audit @ 0199111f #1 F2） */
  className?: string;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div
      className={`modal-backdrop ${aboveConnectionOverlay ? "modal-above-conn" : ""}`.trim()}
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div className={`modal ${className ?? ""}`.trim()}>{children}</div>
    </div>
  );
}

export function timeShort(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  if (sameDay) return hm;
  return `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}

export function elapsedLabel(from: number, now: number): string {
  const s = Math.max(0, Math.floor((now - from) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return `${m}m${String(s % 60).padStart(2, "0")}s`;
}
