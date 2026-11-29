/**
 * 聊天附件的应用内查看器（web）—— 气泡里的文件 chip（MessageList `AuthedFileChip`）与输入框上方的附件托盘（Composer `AttachTile`）共用。
 * - `ImageLightbox`：图片灯箱（鉴权取回 → blob URL；滚轮 / 双击缩放，拖拽平移）。
 * - `DocLightbox`：文档灯箱 —— PDF 以 blob URL 放进 `<iframe>`，由浏览器自带的 PDF 查看器渲染；文本族（`TEXT_EXTS`）取回正文直显，
 *   `.md` 走 react-markdown，其余等宽原文；超过 `VIEW_CAP_BYTES` 的不取（与 iOS 同值），给下载。
 * - `openAuthedFile`：不进灯箱的出路（图片 / PDF 新标签页，其余按原名下载）。
 * - `useAuthedObjectUrl`：托盘缩图用的鉴权取回 → blob URL（裸 `<img src>` 带不上 Bearer 头）。
 * 取回一律走 `api.fetchAuthed`（Bearer 先于 cookie，T234；Studio 判票已死的 401 静默，T229）。
 * 扩展名集合与 iOS `chat/AttachmentViewers.tsx`、服务端 `ATTACHMENT_VIEW_TYPES` 的图片项同一集合（smoke:attachment-tray P 段对拍）。
 */
import { useEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import { api, useToastStore } from "@genkiai-studio/shared";
import { IcoDownload, IcoSpinner, IcoX } from "../common/icons.js";
import { t } from "../../i18n.js";
import { remarkGfmSafe } from "../../lib/markdown-gfm.js";

/** 图片扩展名（与服务端 inline 白名单 / iOS IMG_EXTS 同一集合）—— 点击进应用内灯箱。 */
export const IMG_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "heic", "heif"]);
/** 可在应用内直接预览的文本类扩展名（iOS 同一份）。 */
export const TEXT_EXTS = new Set(["md", "txt", "json", "log", "csv", "yml", "yaml", "ts", "tsx", "js", "mjs", "css", "html", "xml", "sh", "toml", "c", "h", "cpp", "hpp", "py", "go", "rs", "java", "swift", "kt", "rb", "sql", "ini", "cfg", "conf", "diff", "patch"]);
/** 文本预览的大小上限（iOS 同值）；大小未知的不按 0 算 —— 未知大小不给文本预览。 */
export const VIEW_CAP_BYTES = 1_000_000;
/** 托盘缩图自动取回的大小上限（iOS 图片卡 `IMAGE_CARD.maxAutoBytes` 同值）；超过的只画图标。 */
export const THUMB_MAX_BYTES = 20_000_000;

export type AttachmentKind = "image" | "pdf" | "text" | "file";

export function extOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

/** 按扩展名分类（不信客户端上报的 mime，与服务端 inline 判定同口径）：image / pdf / text 可预览，file 只能下载。 */
export function attachmentKind(name: string): AttachmentKind {
  const ext = extOf(name);
  if (IMG_EXTS.has(ext)) return "image";
  if (ext === "pdf") return "pdf";
  if (TEXT_EXTS.has(ext)) return "text";
  return "file";
}

/** 这条附件点开能不能在应用内预览：图片 / PDF 一律能；文本要大小已知且不超上限。 */
export function previewable(name: string, size: number | undefined): boolean {
  const kind = attachmentKind(name);
  if (kind === "image" || kind === "pdf") return true;
  if (kind === "text") return typeof size === "number" && size <= VIEW_CAP_BYTES;
  return false;
}

export function fmtSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/** 文件/附件取回必须用 SPA 自己的 Bearer 身份 —— 裸 <a href> 走浏览器 cookie，
 *  cookie 可能属于另一次登录（或不存在），与页面身份劈叉时报 401/403。
 *  走 `api.fetchAuthed`：Studio 身份由 Authorization 决定（Bearer 先于 cookie）；同源 cookie 照常随请求
 *  （T234：relay 前置的 Space 靠子域 cookie 过租户闸，掐掉它点图片就 401 而新标签页正常）；且 Studio 判票已死的 401
 *  在那里进入与 auth.err 同一「会话已失效」终态（T229）—— 这里不再为它弹 `HTTP 401` toast。
 *  图片/PDF 进新标签页（blob URL），其余（含 text/*）按原名下载 ——
 *  blob URL 带不动 charset，文本直显会被浏览器按本地编码猜出乱码。 */
export function openAuthedFile(href: string, name: string, push: (t: { tone: "error"; text: string }) => void): void {
  // 弹窗拦截规避：新标签页必须在点击手势内同步开出，取到数据后再导航
  const win = window.open("", "_blank");
  void (async () => {
    try {
      const { res, sessionDead } = await api.fetchAuthed(href);
      if (sessionDead) {
        win?.close(); // 票已死：会话终态由 fetchAuthed 里的处置接管（遮罩），不再叠一条 toast；其它 401 照常走下面的报错
        return;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const type = res.headers.get("content-type") ?? "";
      const viewable = type.startsWith("image/") || type === "application/pdf";
      if (viewable && win) {
        win.location.replace(url);
      } else {
        win?.close();
        const a = document.createElement("a");
        a.href = url;
        a.download = name;
        a.click();
      }
      setTimeout(() => URL.revokeObjectURL(url), 120_000);
    } catch (err) {
      win?.close();
      push({ tone: "error", text: t("messages.fileOpenFailed", { name, err: err instanceof Error ? err.message : String(err) }) });
    }
  })();
}

/** 应用内图片灯箱：鉴权取回 → blob URL（裸 <img src> 带不上 Bearer 头）。
 *  Esc / 点击背景关闭；下载按钮复用已取回的 blob。
 *  缩放：滚轮/触控板捏合以光标为锚缩放（1–8x），放大后拖拽平移，双击 2.5x/复位。 */
export function ImageLightbox({ href, name, onClose }: { href: string; name: string; onClose: () => void }) {
  const push = useToastStore((s) => s.push);
  const [url, setUrl] = useState<string | null>(null);
  // transform = translate(tx,ty) scale(s)（origin 居中）；wheel 原生监听要最新值，走 ref 镜像
  const [view, setView] = useState({ scale: 1, tx: 0, ty: 0 });
  const viewRef = useRef(view);
  const boxRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{ x: number; y: number; tx: number; ty: number } | null>(null);
  const apply = (scale: number, tx: number, ty: number) => {
    const next = scale <= 1 ? { scale: 1, tx: 0, ty: 0 } : { scale, tx, ty };
    viewRef.current = next;
    setView(next);
  };
  /** 以屏幕点 (clientX,clientY) 为锚，把倍率乘上 factor —— 锚点下的像素保持不动。 */
  const zoomAt = (clientX: number, clientY: number, factor: number) => {
    const el = boxRef.current;
    if (!el) return;
    const { scale: s0, tx: x0, ty: y0 } = viewRef.current;
    const s1 = Math.min(8, Math.max(1, s0 * factor));
    if (s1 === s0) return;
    const rect = el.getBoundingClientRect();
    const px = clientX - (rect.left + rect.width / 2);
    const py = clientY - (rect.top + rect.height / 2);
    const k = s1 / s0;
    apply(s1, px - (px - x0) * k, py - (py - y0) * k);
  };
  useEffect(() => {
    let alive = true;
    let obj: string | null = null;
    // 取数中途关灯箱：abort 掐断请求；已经拿到 blob 的迟到分支不能再走 cleanup
    //（cleanup 早已跑完，revoke 不到）——到货发现已死就地 revoke，防对象 URL 泄漏
    const ctrl = new AbortController();
    void (async () => {
      try {
        const { res, sessionDead } = await api.fetchAuthed(href, { signal: ctrl.signal });
        if (sessionDead) {
          if (alive) onClose(); // 票已死：终态由 fetchAuthed 的处置接管（T229）；其它 401 照常报错
          return;
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const blob = await res.blob();
        if (!alive) return;
        obj = URL.createObjectURL(blob);
        setUrl(obj);
      } catch (err) {
        if (alive) {
          push({ tone: "error", text: t("messages.fileOpenFailed", { name, err: err instanceof Error ? err.message : String(err) }) });
          onClose();
        }
      }
    })();
    return () => {
      alive = false;
      ctrl.abort();
      if (obj) URL.revokeObjectURL(obj);
    };
    // 灯箱每次打开都是全新挂载，取数目标在生命周期内不变 —— 只取一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  // wheel 缩放必须原生非 passive 监听（React 的 onWheel 是 passive，preventDefault 拦不住页面滚动）
  useEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      // 触控板捏合走 ctrlKey wheel，delta 细腻，给更大的增益
      zoomAt(e.clientX, e.clientY, Math.exp(-e.deltaY * (e.ctrlKey ? 0.012 : 0.0022)));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
    // zoomAt 闭包只碰 ref，挂载一次即可
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const download = () => {
    if (!url) return;
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    a.click();
  };
  return (
    <div ref={boxRef} className="img-lightbox" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="il-bar">
        <span className="il-name" title={name}>
          {name}
        </span>
        {view.scale > 1 ? <span className="il-zoom">{view.scale.toFixed(1)}x</span> : null}
        <button className="il-btn" onClick={download} title={t("common.download")} disabled={!url}>
          <IcoDownload size={14} />
        </button>
        <button className="il-btn" onClick={onClose} title={t("common.close")}>
          <IcoX size={14} />
        </button>
      </div>
      {url ? (
        <img
          className={`il-img ${view.scale > 1 ? "zoomed" : ""}`}
          style={{ transform: `translate(${view.tx}px, ${view.ty}px) scale(${view.scale})` }}
          src={url}
          alt={name}
          draggable={false}
          onDoubleClick={(e) => {
            if (viewRef.current.scale > 1) apply(1, 0, 0);
            else zoomAt(e.clientX, e.clientY, 2.5);
          }}
          onPointerDown={(e) => {
            if (viewRef.current.scale <= 1) return;
            e.preventDefault();
            e.currentTarget.setPointerCapture(e.pointerId);
            dragRef.current = { x: e.clientX, y: e.clientY, tx: viewRef.current.tx, ty: viewRef.current.ty };
          }}
          onPointerMove={(e) => {
            const d = dragRef.current;
            if (!d) return;
            apply(viewRef.current.scale, d.tx + e.clientX - d.x, d.ty + e.clientY - d.y);
          }}
          onPointerUp={() => (dragRef.current = null)}
          onPointerCancel={() => (dragRef.current = null)}
        />
      ) : (
        <IcoSpinner size={22} />
      )}
    </div>
  );
}

/** 鉴权取回 → 对象 URL（托盘缩图）。`href` 为 null 不取；失败安静返回 null（调用方画图标兜底，不弹 toast —— 缩图不是主路径）。
 *  卸载 / 换 href 时 abort 在飞请求并 revoke 已建的对象 URL。 */
export function useAuthedObjectUrl(href: string | null): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    setUrl(null);
    if (!href) return;
    let alive = true;
    let obj: string | null = null;
    const ctrl = new AbortController();
    void (async () => {
      try {
        const { res, sessionDead } = await api.fetchAuthed(href, { signal: ctrl.signal });
        if (sessionDead || !res.ok) return;
        const blob = await res.blob();
        if (!alive) return;
        obj = URL.createObjectURL(blob);
        setUrl(obj);
      } catch {
        // 缩图取不回来就只画图标；点开灯箱时那一次取回会把真正的错误报出来
      }
    })();
    return () => {
      alive = false;
      ctrl.abort();
      if (obj) URL.revokeObjectURL(obj);
    };
  }, [href]);
  return url;
}

/** 文档灯箱：PDF 走浏览器自带查看器（blob URL 的 `<iframe>`），文本族取回正文直显（`.md` 渲染 markdown，其余等宽原文）。
 *  外壳与 `ImageLightbox` 同一套（`.img-lightbox` / `.il-bar`）：Esc / 点击背景关闭，工具条有「新标签页打开」与下载。
 *  超过 `VIEW_CAP_BYTES` 的文本不渲染（整段读进内存不值得），给一句说明与下载键。 */
export function DocLightbox({ href, name, kind, onClose }: { href: string; name: string; kind: "pdf" | "text"; onClose: () => void }) {
  const push = useToastStore((s) => s.push);
  const [blob, setBlob] = useState<Blob | null>(null);
  const [url, setUrl] = useState<string | null>(null);
  const [text, setText] = useState<string | null>(null);
  const [tooLarge, setTooLarge] = useState(false);
  useEffect(() => {
    let alive = true;
    let obj: string | null = null;
    const ctrl = new AbortController();
    void (async () => {
      try {
        const { res, sessionDead } = await api.fetchAuthed(href, { signal: ctrl.signal });
        if (sessionDead) {
          if (alive) onClose();
          return;
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const got = await res.blob();
        if (!alive) return;
        setBlob(got);
        if (kind === "pdf") {
          // 浏览器的 PDF 查看器按 MIME 认类型：服务端对 .pdf 回 application/pdf，blob 原样带着
          obj = URL.createObjectURL(got.type === "application/pdf" ? got : new Blob([got], { type: "application/pdf" }));
          setUrl(obj);
        } else if (got.size > VIEW_CAP_BYTES) {
          setTooLarge(true);
        } else {
          // 按 UTF-8 解码直显（不经 blob URL 导航：blob URL 带不动 charset，浏览器会按本地编码猜出乱码）
          setText(await got.text());
        }
      } catch (err) {
        if (alive) {
          push({ tone: "error", text: t("messages.fileOpenFailed", { name, err: err instanceof Error ? err.message : String(err) }) });
          onClose();
        }
      }
    })();
    return () => {
      alive = false;
      ctrl.abort();
      if (obj) URL.revokeObjectURL(obj);
    };
    // 灯箱每次打开都是全新挂载，取数目标在生命周期内不变 —— 只取一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  const download = () => {
    if (!blob) return;
    const obj = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = obj;
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(obj), 120_000);
  };
  const openInTab = () => {
    if (!blob) return;
    // 新对象 URL 给新标签页（灯箱关掉时自己的那只会 revoke）；120 s 后回收，与 openAuthedFile 同款
    const obj = URL.createObjectURL(kind === "pdf" && blob.type !== "application/pdf" ? new Blob([blob], { type: "application/pdf" }) : blob);
    window.open(obj, "_blank", "noopener");
    setTimeout(() => URL.revokeObjectURL(obj), 120_000);
  };
  const loaded = kind === "pdf" ? !!url : text !== null || tooLarge;
  return (
    <div className="img-lightbox doc" onMouseDown={(e) => e.target === e.currentTarget && onClose()} data-testid="doc-lightbox">
      <div className="il-bar">
        <span className="il-name" title={name}>
          {name}
        </span>
        {kind === "pdf" ? (
          <button className="il-btn il-btn-text" onClick={openInTab} disabled={!blob}>
            {t("attachmentPreview.openInTab")}
          </button>
        ) : null}
        <button className="il-btn" onClick={download} title={t("common.download")} aria-label={t("common.download")} disabled={!blob}>
          <IcoDownload size={14} />
        </button>
        <button className="il-btn" onClick={onClose} title={t("common.close")} aria-label={t("common.close")}>
          <IcoX size={14} />
        </button>
      </div>
      {!loaded ? (
        <IcoSpinner size={22} />
      ) : (
        <div className="il-doc">
          {kind === "pdf" && url ? (
            <iframe className="il-doc-frame" src={url} title={name} />
          ) : tooLarge ? (
            <div className="il-doc-note">{t("attachmentPreview.tooLarge", { name, size: fmtSize(blob?.size ?? 0) })}</div>
          ) : extOf(name) === "md" ? (
            <div className="il-doc-md md">
              <ReactMarkdown remarkPlugins={[remarkGfmSafe]}>{text ?? ""}</ReactMarkdown>
            </div>
          ) : (
            <pre className="il-doc-text">{text}</pre>
          )}
        </div>
      )}
    </div>
  );
}
