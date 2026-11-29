/**
 * 化繁为简 七调（2026-08-25 用户指令）· Library 文件查看器 —— 浏览器式多标签占用中栏。
 *
 * - 右栏 Library 点文件 → 这里开标签；标签常驻（首位的 Chat 页签切回对话，不关闭文件）。
 * - 渲染按扩展名：图片 <img>（blob URL；SVG 走 data: URL，见 svgDataUrl）；markdown 走 react-markdown（与消息流同库）；
 *   html 进全沙箱 iframe（sandbox 空集 = 零脚本零同源，只是静态排版）；其余一律尝试按
 *   文本展示（UTF-8 解出来带 NUL 的按二进制拒，给"无法预览"）。
 * - 标签条右侧 Undo / Redo / Edit：Edit 进入 raw 文本编辑（textarea），按钮变 Save；
 *   Undo/Redo 是编辑器自己的快照栈（400ms 合批），Save 经 Library 的原子覆盖上传写回。
 *
 * 每个已开文件的运行态（内容缓存/编辑草稿/快照栈）放模块级 Map——切标签不丢、关标签即清；
 * 组件用 tick 强刷（状态是命令式变更的，不值得为它铺一层 zustand）。
 */
import { useEffect, useMemo, useState } from "react";
import ReactMarkdown from "react-markdown";
import { Document, Page, pdfjs } from "react-pdf";
// vite 的 `?url` 导入：worker 打成独立 .mjs 资产，交给 pdf.js 按 workerSrc 自起模块 worker。
// 历史：`new URL(裸包名, import.meta.url)` 官方配方在本仓 vite 版本下不产资产（回退 index.html，
// text/html MIME 被拒）；一度改走 `?worker` + GlobalWorkerOptions.workerPort 共享单例绕
// 服务端 .mjs MIME 缺口——但共享端口撞上 react-pdf 卸载时不 await 的 destroy()：切走再切回，
// 新 Document 从同一端口取 worker 时它还在销毁中，pdf.js 在 render 里同步 throw
// （"PDFWorker.create - the worker is being destroyed"），整棵 React 树崩成白屏。
// 现在服务端 MIME 表已补 .mjs，workerSrc 路线每个文档各自起/各自终结 worker，无共享无竞态。
import pdfWorkerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { api, closeLibraryFile, domainFolderUpload, libraryFolderUpload, setActiveLibraryFile, useFileViewerStore, useToastStore, renderCode, CODE_VIEW_CSS } from "@genkiai-studio/shared";
import { IcoX } from "../common/icons.js";
import { t } from "../../i18n.js";
import { remarkGfmSafe } from "../../lib/markdown-gfm.js";
import { useIsDemo } from "../common/DemoBand.js";

// 八调九批（用户指令）· PDF 解析走 react-pdf（wojtekmaj/react-pdf，Mozilla pdf.js 内核，
// 两层都是高 stars 库）。workerSrc 只是字符串登记，线程按文档惰性起、随 destroy 终结。
pdfjs.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

const IMG_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  ico: "image/x-icon",
  svg: "image/svg+xml",
};
const extOf = (p: string): string => (p.split(".").pop() ?? "").toLowerCase();
const isImg = (p: string): boolean => extOf(p) in IMG_EXT;
const isMd = (p: string): boolean => /^(md|markdown)$/.test(extOf(p));
const isHtml = (p: string): boolean => /^(html|htm|xhtml)$/.test(extOf(p));
const isPdf = (p: string): boolean => extOf(p) === "pdf";
const dirOf = (p: string): string => p.split("/").slice(0, -1).join("/");
const nameOf = (p: string): string => p.split("/").pop() ?? p;

interface FileState {
  loading: boolean;
  error: string | null;
  /** 文本内容（文本族）；图片族用 blobUrl；PDF 用 bytes；三者都空 + binary = 无法预览 */
  text: string | null;
  /** <img> 的 src：位图是 blob URL；SVG 是 data: URL（revokeObjectURL 对它是空操作） */
  blobUrl: string | null;
  /** PDF 原始字节（react-pdf 的 data 入参；25MB 上限走 libraryFolderFileBytes） */
  bytes: ArrayBuffer | null;
  binary: boolean;
  editing: boolean;
  draft: string;
  hist: string[];
  hIdx: number;
  saving: boolean;
}

const states = new Map<string, FileState>();
const histTimers = new Map<string, ReturnType<typeof setTimeout>>();
let bump: () => void = () => undefined;

const blank = (): FileState => ({ loading: true, error: null, text: null, blobUrl: null, bytes: null, binary: false, editing: false, draft: "", hist: [], hIdx: -1, saving: false });

function stateOf(path: string): FileState {
  let s = states.get(path);
  if (!s) {
    s = blank();
    states.set(path, s);
    void load(path, s);
  }
  return s;
}

async function load(path: string, s: FileState): Promise<void> {
  try {
    const file = useFileViewerStore.getState().files.find((f) => f.path === path);
    // 数据源分流（2026-09-17 起三种）：共享域文件（domainId）先于项目代码（projectId），再落公司库；
    // 前两种的 store path 是 `\0domain/…` / `\0code/…` 合成键，真实相对路径在 sourcePath。
    const src = file?.sourcePath ?? path;
    const bytes = () =>
      file?.domainId ? api.domainFolderFileBytes(file.domainId, src)
      : file?.projectId ? api.projectFileBytes(file.projectId, src)
      : api.libraryFolderFileBytes(path);
    const textContent = () =>
      file?.domainId ? api.domainFolderFileText(file.domainId, src)
      : file?.projectId ? api.projectFileText(file.projectId, src)
      : api.libraryFolderFileText(path);
    if (isImg(path) && !(file?.projectId && extOf(path) === "svg")) {
      const buf = await bytes();
      s.blobUrl = extOf(path) === "svg" ? svgDataUrl(buf) : URL.createObjectURL(new Blob([buf], { type: IMG_EXT[extOf(path)] }));
    } else if (isPdf(path)) {
      s.bytes = await bytes();
    } else {
      const text = await textContent();
      if (text.includes("\u0000")) s.binary = true;
      else s.text = text;
    }
  } catch (err) {
    s.error = err instanceof Error ? err.message : String(err);
  }
  if (states.get(path) !== s) {
    if (s.blobUrl) URL.revokeObjectURL(s.blobUrl);
    return;
  }
  s.loading = false;
  bump();
}

/** A11-1 · SVG 不铸同源 blob URL：`blob:` 继承本站 origin，<img> 里不跑脚本，但右键"在新标签打开图像"就是一个
 *  本站同源的 SVG 文档，脚本照跑、读得到 localStorage 的 token。任一成员都能往库里放 SVG。
 *  data: URL 进 <img> 是图片模式（无脚本、不取外部资源）；被单独打开也只是不透明 origin 的文档，碰不到本站的存储。 */
function svgDataUrl(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return `data:${IMG_EXT.svg};base64,${btoa(bin)}`;
}

/** 关标签清运行态（blob URL 一并回收）；路径失效（移动/删除）时 store 侧调用方负责关标签。 */
function dropState(path: string): void {
  const s = states.get(path);
  if (s?.blobUrl) URL.revokeObjectURL(s.blobUrl);
  const timer = histTimers.get(path);
  if (timer) clearTimeout(timer);
  histTimers.delete(path);
  states.delete(path);
}

useFileViewerStore.subscribe((next) => {
  for (const path of states.keys()) if (!next.files.some((f) => f.path === path)) dropState(path);
});

export function FileTabsBar() {
  const files = useFileViewerStore((s) => s.files);
  const active = useFileViewerStore((s) => s.active);
  const push = useToastStore((s) => s.push);
  // 2026-10-28 · 演示账号：库 / 共享域文件写回服务端拒 ⇒ 撤销 / 重做 / 编辑 / 保存一组不画（只读查看照常）
  const demo = useIsDemo();
  const [, setTick] = useState(0);
  useEffect(() => {
    bump = () => setTick((v) => v + 1);
    return () => {
      bump = () => undefined;
    };
  }, []);
  if (files.length === 0) return null;

  const cur = active ? stateOf(active) : null;
  const activeFile = files.find((f) => f.path === active);
  const codeFile = activeFile?.projectId;
  const editable = !codeFile && !!active && !!cur && !cur.loading && !cur.error && !cur.binary && cur.text !== null;

  const startEdit = () => {
    if (codeFile || !cur || cur.text === null) return;
    cur.editing = true;
    cur.draft = cur.text;
    cur.hist = [cur.text];
    cur.hIdx = 0;
    bump();
  };

  const save = async () => {
    if (codeFile || !active || !cur || cur.saving) return;
    cur.saving = true;
    bump();
    try {
      // 与新建上传同一条原子覆盖路（tmp + rename 顶上），mime 按纯文本走——服务端读出口本就不回 mime。
      // 共享域文件按 domainId 写回它自己的目录（store path 是合成键，真实路径在 sourcePath）。
      const blob = new Blob([cur.draft], { type: "text/plain" });
      if (activeFile?.domainId) {
        const src = activeFile.sourcePath ?? active;
        await domainFolderUpload(activeFile.domainId, dirOf(src), nameOf(src), blob, "text/plain");
      } else {
        await libraryFolderUpload(dirOf(active), nameOf(active), blob, "text/plain");
      }
      cur.text = cur.draft;
      cur.editing = false;
      push({ tone: "success", text: t("viewer.saved", { name: nameOf(active) }) });
    } catch (err) {
      push({ tone: "error", text: err instanceof Error ? err.message : t("viewer.saveFailed") });
    }
    cur.saving = false;
    bump();
  };

  const undo = () => {
    if (!cur || !cur.editing || cur.hIdx <= 0) return;
    cur.hIdx -= 1;
    cur.draft = cur.hist[cur.hIdx]!;
    bump();
  };
  const redo = () => {
    if (!cur || !cur.editing || cur.hIdx >= cur.hist.length - 1) return;
    cur.hIdx += 1;
    cur.draft = cur.hist[cur.hIdx]!;
    bump();
  };

  return (
    <div className="file-tabs">
      <button className={`file-tab home ${active === null ? "on" : ""}`.trim()} onMouseDown={(e) => e.preventDefault()} onClick={() => setActiveLibraryFile(null)}>
        {t("viewer.chatTab")}
      </button>
      <div className="file-tabs-scroll">
        {files.map((f) => (
          <button
            key={f.path}
            className={`file-tab ${active === f.path ? "on" : ""}`.trim()}
            title={f.sourcePath ?? f.path}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setActiveLibraryFile(f.path)}
          >
            <span className="file-tab-name">{f.name}</span>
            <span
              className="file-tab-x"
              title={t("viewer.closeTab")}
              onClick={(e) => {
                e.stopPropagation();
                dropState(f.path);
                closeLibraryFile(f.path);
              }}
            >
              <IcoX size={11} />
            </span>
          </button>
        ))}
      </div>
      {active && !codeFile && !demo && (
        <div className="file-tab-actions">
          <button className="ghost" disabled={!cur?.editing || cur.hIdx <= 0} onClick={undo}>
            {t("viewer.undo")}
          </button>
          <button className="ghost" disabled={!cur?.editing || !cur || cur.hIdx >= cur.hist.length - 1} onClick={redo}>
            {t("viewer.redo")}
          </button>
          {cur?.editing ? (
            <button className="primary" disabled={cur.saving} onClick={() => void save()}>
              {cur.saving ? <span className="spinner" /> : t("viewer.save")}
            </button>
          ) : (
            <button disabled={!editable} onClick={startEdit}>
              {t("viewer.edit")}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function FileViewerBody() {
  const active = useFileViewerStore((s) => s.active);
  const [, setTick] = useState(0);
  // 与 bar 共用同一个 bump（bar 常驻先挂；这里再挂会覆盖——用本地订阅补一条）
  useEffect(() => {
    const prev = bump;
    bump = () => {
      prev();
      setTick((v) => v + 1);
    };
    return () => {
      bump = prev;
    };
  }, []);
  if (!active) return null;
  const s = stateOf(active);

  if (s.loading) return <div className="file-viewer q-empty">…</div>;
  if (s.error) return <div className="file-viewer q-empty">{t("viewer.loadFailed", { detail: s.error })}</div>;

  if (s.editing) {
    return (
      <div className="file-viewer">
        <textarea
          className="fv-editor"
          value={s.draft}
          spellCheck={false}
          onChange={(e) => {
            s.draft = e.target.value;
            // 快照合批：停顿 400ms 才入栈；改动会截断 redo 前路（编辑器惯例）
            const prevTimer = histTimers.get(active);
            if (prevTimer) clearTimeout(prevTimer);
            histTimers.set(
              active,
              setTimeout(() => {
                s.hist = [...s.hist.slice(0, s.hIdx + 1), s.draft];
                s.hIdx = s.hist.length - 1;
                bump();
              }, 400),
            );
            bump();
          }}
        />
      </div>
    );
  }

  if (s.blobUrl) {
    return (
      <div className="file-viewer fv-center">
        <img className="fv-img" src={s.blobUrl} alt={nameOf(active)} />
      </div>
    );
  }
  if (s.bytes && isPdf(active)) {
    return (
      <div className="file-viewer fv-pdf">
        <PdfView key={active} data={s.bytes} />
      </div>
    );
  }
  if (s.binary || s.text === null) return <div className="file-viewer q-empty">{t("viewer.noPreview")}</div>;
  const file = useFileViewerStore.getState().files.find(f => f.path === active);
  if (file?.projectId) return <SourceCode text={s.text} path={file.sourcePath ?? active} />;
  if (isMd(active)) {
    return (
      <div className="file-viewer fv-md md" tabIndex={-1} onKeyDown={selectAllWithin}>
        <ReactMarkdown remarkPlugins={[remarkGfmSafe]}>{s.text}</ReactMarkdown>
      </div>
    );
  }
  if (isHtml(active)) {
    // sandbox 空集：无脚本、无同源、无表单提交——纯静态排版展示（库内 html 是团队内容，
    // 但读出口纪律不因此放松：不执行是硬边界）
    return (
      <div className="file-viewer fv-html">
        <iframe className="fv-iframe" sandbox="" srcDoc={s.text} title={nameOf(active)} />
      </div>
    );
  }
  return (
    <div className="file-viewer" tabIndex={-1} onKeyDown={selectAllWithin}>
      <pre className="fv-pre">{s.text}</pre>
    </div>
  );
}

/** 文本类查看器里 Ctrl / Cmd + A 只选**窗内**（2026-10-15 Ethan：Issue → Review → Code 的代码窗里全选会把窗外的树 / 聊天也带上）：
 *  容器 `tabIndex={-1}`（点一下就聚焦、不进 Tab 序），全选键在容器上截住、选区限定在容器的子树；别的键照常冒泡。 */
export function selectAllWithin(e: React.KeyboardEvent<HTMLElement>): void {
  if ((e.key !== "a" && e.key !== "A") || !(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return;
  const sel = window.getSelection();
  if (!sel) return;
  e.preventDefault();
  sel.selectAllChildren(e.currentTarget);
}

function SourceCode({ text, path }: { text: string; path: string }) {
  const html = useMemo(() => renderCode(text, path), [text, path]);
  return <div className="file-viewer fv-source" aria-label={path} tabIndex={-1} onKeyDown={selectAllWithin}>
    <style>{CODE_VIEW_CSS}</style>
    <div dangerouslySetInnerHTML={{ __html: html }} />
  </div>;
}

/** 八调九批 · PDF 渲染（react-pdf / pdf.js）：整档逐页竖排。data 每次**拷贝**着交
 *  （pdf.js 会 transfer/detach 传入的 buffer——直接给缓存那份，第二次打开就是空档）。 */
function PdfView({ data }: { data: ArrayBuffer }) {
  const [pages, setPages] = useState(0);
  const [file] = useState(() => ({ data: new Uint8Array(data.slice(0)) }));
  return (
    <Document
      file={file}
      onLoadSuccess={(d) => setPages(d.numPages)}
      loading={<div className="q-empty">…</div>}
      error={<div className="q-empty">{t("viewer.noPreview")}</div>}
    >
      {Array.from({ length: pages }, (_, i) => (
        <Page key={i} pageNumber={i + 1} width={820} renderTextLayer={false} renderAnnotationLayer={false} />
      ))}
    </Document>
  );
}
