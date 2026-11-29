/**
 * T351 · 聊天里的 HTML 面板块（research/html-render-and-teams-join-plan-2026-11-16.md §A4 / §C3「客户端」）。
 * 一条消息的 `meta.panel` 解析得出 ⇒ MessageList 用这个块替掉正文。项目房和 Assistant 房同一份。
 * 标题栏：标题、状态字、「按本屏重画」。页面用登录态取回 HTML 文本，放进隔离的 iframe。
 * 页面整张露出来：页面区的高就是内容的高。页面不接鼠标和触摸（上面盖一层透明的罩子），滚的是聊天。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { api, localizeServerMessage, sendPanelRedraw, useToastStore } from "@genkiai-studio/shared";
import { panelNeedsRedraw, panelPagePath, type PanelMeta } from "@genkiai-studio/shared/panel";
import { IcoRotateCw, IcoSpinner } from "../common/icons.js";
import { t } from "../../i18n.js";

export type PanelPageLoader = (room: string, id: string, version: number) => Promise<string>;

/** 一个版本写下后不再变：按 房间 + id + 版本 记在内存里。 */
const pageCache = new Map<string, string>();
/** 同一页面同时只取一次。 */
const pageInflight = new Map<string, Promise<string>>();

function pageKey(room: string, id: string, version: number): string {
  return `${room}\u0000${id}\u0000${version}`;
}

/** 默认的取页面：与图片、文件 chip 同一个带身份的取回口。 */
const fetchPanelPage: PanelPageLoader = async (room, id, version) => {
  const { res } = await api.fetchAuthed(panelPagePath(room, id, version));
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
};

function loadPage(loader: PanelPageLoader, room: string, id: string, version: number): Promise<string> {
  const key = pageKey(room, id, version);
  const hit = pageCache.get(key);
  if (hit !== undefined) return Promise.resolve(hit);
  let p = pageInflight.get(key);
  if (!p) {
    p = loader(room, id, version).then(
      (html) => {
        pageCache.set(key, html);
        pageInflight.delete(key);
        return html;
      },
      (err: unknown) => {
        pageInflight.delete(key);
        throw err;
      },
    );
    pageInflight.set(key, p);
  }
  return p;
}

export function HtmlPanelBlock({
  room,
  panel,
  platform = "web",
  initialHtml,
  loader = fetchPanelPage,
}: {
  /** 房间键：项目 id 或 `staff:<id>`。 */
  room: string;
  panel: PanelMeta;
  /** 这一端的平台（决定要不要「按本屏重画」）。 */
  platform?: string;
  /** 探针用：直接给页面正文，不去取。 */
  initialHtml?: string;
  /** 探针用：换掉取页面的方式。 */
  loader?: PanelPageLoader;
}) {
  const push = useToastStore((s) => s.push);
  const key = pageKey(room, panel.id, panel.version);
  const ready = panel.state === "ready";
  // 页面正文连同它的键一起存：键变了旧正文就不算数
  const [page, setPage] = useState<{ key: string; html: string } | null>(() => {
    const html = initialHtml ?? pageCache.get(key);
    return html === undefined ? null : { key, html };
  });
  const [loadError, setLoadError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [redrawing, setRedrawing] = useState(false);
  const [height, setHeight] = useState<number | null>(null);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const html = page && page.key === key ? page.html : null;

  // 画好之后取页面（drawing → ready 是同一条消息原地更新，同一个块实例会走到这里）
  useEffect(() => {
    if (!ready || html !== null) return;
    let live = true;
    setLoadError(false);
    loadPage(loader, room, panel.id, panel.version).then(
      (text) => {
        if (live) setPage({ key, html: text });
      },
      () => {
        if (live) setLoadError(true);
      },
    );
    return () => {
      live = false;
    };
  }, [ready, html, key, room, panel.id, panel.version, loader, attempt]);

  // 量页面高度：内容的全高，没有上限。量不出来 ⇒ null，CSS 给默认高
  const measure = useCallback(() => {
    const frame = iframeRef.current;
    if (!frame) return;
    let h = 0;
    try {
      const doc = frame.contentDocument;
      const root = doc?.documentElement;
      if (root) {
        // 内容比 iframe 高 ⇒ scrollHeight；放得下 ⇒ 根元素自己的高度（scrollHeight 不会小于视口，块就缩不回去）
        const viewport = frame.clientHeight;
        h = root.scrollHeight > viewport ? root.scrollHeight : Math.ceil(root.getBoundingClientRect().height);
      }
    } catch {
      h = 0;
    }
    setHeight(h > 0 ? h : null);
  }, []);

  // iframe 加载完：量高度，并拦掉页面里的链接（不许把 iframe 导到别处）
  const onLoad = useCallback(() => {
    try {
      const doc = iframeRef.current?.contentDocument;
      doc?.addEventListener("click", (e) => {
        const target = e.target as Element | null;
        if (target?.closest?.("a[href]")) e.preventDefault();
      });
    } catch {
      /* 拿不到文档就只量高度 */
    }
    measure();
  }, [measure]);

  // 窗口变了（防抖）、块的宽度变了：重量
  useEffect(() => {
    if (html === null) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onResize = () => {
      clearTimeout(timer);
      timer = setTimeout(measure, 150);
    };
    window.addEventListener("resize", onResize);
    let lastWidth = wrapRef.current?.clientWidth ?? 0;
    const ro =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver((entries) => {
            const w = Math.round(entries[0]?.contentRect.width ?? 0);
            // 只认宽度：高度是自己设的，认高度会来回量
            if (w === lastWidth) return;
            lastWidth = w;
            onResize();
          });
    if (ro && wrapRef.current) ro.observe(wrapRef.current);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("resize", onResize);
      ro?.disconnect();
    };
  }, [html, measure]);

  const redraw = async () => {
    if (redrawing) return;
    setRedrawing(true);
    const result = await sendPanelRedraw(room, panel.id);
    if (alive.current) setRedrawing(false);
    if (result.ok) return; // 新块会作为一条新消息到
    push({
      tone: "error",
      text:
        result.code === "offline"
          ? t("panel.redrawOffline")
          : result.code === "timeout"
            ? t("panel.redrawTimeout")
            : result.message
              ? localizeServerMessage(result.message)
              : t("panel.redrawFailed"),
    });
  };

  const title = panel.title || t("panel.untitled");
  const showRedraw = panelNeedsRedraw(panel, platform);

  let body;
  if (panel.state === "drawing") {
    body = (
      <div className="hp-placeholder" aria-busy="true">
        <IcoSpinner size={18} />
      </div>
    );
  } else if (panel.state === "failed") {
    body = (
      <div className="hp-failed" role="status">
        <div className="hp-failed-title">{t("panel.failed")}</div>
        {panel.error && <div className="hp-failed-detail">{panel.error}</div>}
      </div>
    );
  } else if (html === null) {
    body = loadError ? (
      <div className="hp-load-error" role="status">
        <span className="hp-load-error-text">{t("panel.loadFailed")}</span>
        <button type="button" className="hp-retry" aria-label={t("panel.retry")} onClick={() => setAttempt((n) => n + 1)}>
          {t("panel.retry")}
        </button>
      </div>
    ) : (
      <div className="hp-placeholder" aria-busy="true">
        <IcoSpinner size={18} />
      </div>
    );
  } else {
    body = (
      <div className="hp-page" style={height !== null ? { height } : undefined}>
        {/*
          sandbox 只给 allow-same-origin：页面里没有脚本，同源对页面自己没有用处；
          父页面要靠它读 contentDocument 的 scrollHeight 来定块的高度。
          不加 allow-scripts、allow-forms、allow-popups 或任何别的项。
        */}
        <iframe ref={iframeRef} className="hp-frame" sandbox="allow-same-origin" srcDoc={html} title={title} onLoad={onLoad} />
        {/* 透明罩子盖住页面：滚轮和触摸落到聊天上，页面自己不滚 */}
        <div className="hp-shield" aria-hidden="true" />
      </div>
    );
  }

  return (
    <div className={`hp-card hp-${panel.state}`} ref={wrapRef} data-panel-id={panel.id} data-panel-version={panel.version}>
      <div className="hp-bar">
        <span className="hp-title" title={title}>
          {title}
        </span>
        {panel.state === "drawing" && <span className="hp-state">{t("panel.drawing")}</span>}
        {panel.state === "failed" && <span className="hp-state hp-state-failed">{t("panel.failedLabel")}</span>}
        {showRedraw && (
          <button type="button" className="hp-redraw" aria-label={t("panel.redraw")} title={t("panel.redraw")} disabled={redrawing} onClick={() => void redraw()}>
            {redrawing ? <IcoSpinner size={12} /> : <IcoRotateCw size={12} />}
            <span>{t("panel.redraw")}</span>
          </button>
        )}
      </div>
      {body}
    </div>
  );
}
