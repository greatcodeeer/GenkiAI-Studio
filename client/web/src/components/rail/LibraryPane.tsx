/**
 * T165 · Library 面板 —— Folder / Shared / Skills / MCP 四个子 tab（Shared = 共享域，2026-09-17）。
 * 化繁为简 P1（2026-08-25 用户拍板）起从左栏第三 tab 迁入右栏 PanelColumn（ISSUE 之后），
 * 单一居所、两种模式共用；`collapsed` prop（rail 收起态专有）随之退役。文件暂留 rail/ 目录
 * 免得无谓挪动 import 面（它本来就只有一个使用者）。
 *
 * - Folder（T166）：公司知识库 —— 树状列表 + 底部两颗按钮（上传文件 / 创建目录，Q2 拍板），
 *   删除/重命名走条目右键菜单；纯图/扫描件上传给"席位读不了"提示。
 *   iOS 同样可写（底部按钮组：上传/建目录/新建自定义；重命名/删除走长按菜单）——
 *   提示判据 `uploadHintKind` 两端共用 shared 的那一份。
 * - Skills / MCP：租户操作面 = 勾选列表 + 底部「创建自定义」。点行（勾选框以外）打开 `LibraryEntryModal`：
 *   自定义条目可改（slug 不改）、可删；内置条目只读。
 *   **必须档条目不渲染任何可取消它的交互控件**（锁形标记，不是 disabled checkbox）——
 *   真正的闸在服务端（绕过 UI 的写入同样被拒），这里只是不给人一个按了必被拒的控件。
 * - 数据源 = shared 的 useLibraryStore / useLibraryFolderStore（写路由响应回灌）。
 * - Shared（2026-09-17 共享域）：第四个子 tab = 可见共享域清单（SharedPane.tsx）；选中一个域后
 *   `FolderPane` 以 `domain` prop 挂第三种数据源（useDomainFolderStore 按 id 索引，写路由走 domainFolder*）。
 */
import { requestWorkspaceNavigation } from "../../lib/workspace-navigation.js";
import { useDeferredValue, useEffect, useMemo, useRef, useState, type DragEvent as ReactDragEvent } from "react";
import { ProgressPie } from "../common/ProgressPie.js";
import {
  api,
  createLibraryCustom,
  deleteLibraryCustom,
  filterLibraryEntries,
  domainFolderDelete,
  domainFolderMkdir,
  domainFolderRename,
  domainFolderUpload,
  domainPathDeleted,
  domainPathMoved,
  libraryFolderDelete,
  libraryFolderMkdir,
  libraryFolderRename,
  libraryEnvDraft,
  libraryFolderUpload,
  libraryPathDeleted,
  libraryPathMoved,
  openDomainFile,
  openLibraryFile,
  openProjectCodeFile,
  parseLibraryEnv,
  updateLibraryCustom,
  useProjectCode,
  refreshDomainFolder,
  refreshLibrary,
  refreshLibraryFolder,
  toggleLibraryEntry,
  uploadHintKind,
  useDomainFolderStore,
  useLibraryFolderStore,
  useLibraryStore,
  useToastStore,
} from "@genkiai-studio/shared";
import { collectCodeDirs, filterCodeTree, normalizeCodeQuery, useCodeSearchOpen } from "@genkiai-studio/shared";
import type { LibraryEntryDetail, LibraryEntryView, LibraryKindParam, LibraryTreeNodeView } from "@genkiai-studio/shared";
import type { ReactNode } from "react";
import { Loading } from "../common/loading.js";
import { IcoLibrary } from "../common/icons.js";
import { IcoAlertTriangle, IcoChevronRight, IcoDraft, IcoFile, IcoFolder, IcoFolderPlus, IcoLock, IcoPuzzle, IcoUpload, IcoWand } from "../common/icons.js";
import { t } from "../../i18n.js";
import { SharedPane } from "./SharedPane.js";
import { LibrarySearch } from "../common/LibrarySearch.js";
import { useIsDemo } from "../common/DemoBand.js";

const LIBRARY_TAB_KEY = "genkiai.libraryTab";
/** 2026-09-17 · "shared" = 共享域子 tab（Folder 之后）。 */
export type LibrarySubTab = "folder" | "shared" | "skills" | "mcp";

function loadLibraryTab(): LibrarySubTab {
  try {
    const raw = localStorage.getItem(LIBRARY_TAB_KEY);
    return raw === "shared" || raw === "skills" || raw === "mcp" ? raw : "folder";
  } catch {
    return "folder";
  }
}

export function LibraryPane() {
  const [sub, setSubState] = useState<LibrarySubTab>(loadLibraryTab);
  const [shownSub, setShownSub] = useState(sub);
  useEffect(() => {
    if (shownSub === sub) return;
    const timer = setTimeout(() => setShownSub(sub), 250);
    return () => clearTimeout(timer);
  }, [sub, shownSub]);
  const switching = shownSub !== sub;
  const [customFor, setCustomFor] = useState<LibraryKindParam | null>(null);
  const [openEntry, setOpenEntry] = useState<{ kind: LibraryKindParam; entry: LibraryEntryView } | null>(null);
  const [queries, setQueries] = useState({ skills: "", mcp: "" });
  const skill = useLibraryStore((s) => s.skill);
  const mcp = useLibraryStore((s) => s.mcp);
  // T219 · store 的 loaded 是「已取回」的唯一信号：首帧 refreshLibrary 还没发出去，数组为空只是初值，
  // 不是"这里没东西"。未加载 ⇒ 菊花；加载完真空 ⇒ 居中空态；有数据 ⇒ 列表。
  const loaded = useLibraryStore((s) => s.loaded);
  const loadError = useLibraryStore((s) => s.error);
  // 勾选与新建自定义只给 owner / Admin 团队（服务端的闸；这里只是把控件画成只读并说明原因，不让人点了才失败）
  // 2026-10-28 · 演示账号：Library 的写服务端一律拒（/api/library/*）⇒ 与非管理者同样只读
  const demo = useIsDemo();
  const canManage = useLibraryStore((s) => s.canManage) && !demo;
  const push = useToastStore((s) => s.push);
  // review#1 · 按子 tab 重拉：首读失败后切一下子 tab 就是一次重试（配合下面的 Retry 按钮）；
  // 已就绪时多拉一次也只是刷新（失败保持上一份）。
  useEffect(() => {
    if (sub === "skills" || sub === "mcp") void refreshLibrary();
  }, [sub]);
  const setSub = (next: LibrarySubTab) => {
    setSubState(next);
    try {
      localStorage.setItem(LIBRARY_TAB_KEY, next);
    } catch {
      /* 本页内仍生效 */
    }
  };
  const kind: LibraryKindParam | null = sub === "skills" ? "skills" : sub === "mcp" ? "mcp" : null;
  // review#1 · 就绪按**这一份**清单看（写路径只回灌自己那份）；未就绪再分"还在读"与"读失败、可重试"
  const ready = sub === "skills" ? loaded.skill : loaded.mcp;
  const entries = sub === "skills" ? skill : sub === "mcp" ? mcp : [];
  const query = kind ? queries[kind] : "";
  const deferredQuery = useDeferredValue(query);
  const visibleEntries = useMemo(() => filterLibraryEntries(entries, deferredQuery), [entries, deferredQuery]);
  const toggle = (slug: string, enabled: boolean) => {
    void toggleLibraryEntry(kind!, slug, enabled).catch((err: unknown) => {
      push({ tone: "error", text: err instanceof Error ? err.message : t("library.toggleFailed") });
    });
  };

  return (
    // library-home：Library 页签自己的外观（分组卡片 + 56px 行）；Board › Review › Code 复用 FolderPane 但不带它，保持紧凑树
    <div className="library-pane library-home">
      <div className="library-subtabs" role="tablist">
        {(["folder", "shared", "skills", "mcp"] as const).map((k) => (
          <button key={k} role="tab" aria-selected={sub === k} className={sub === k ? "on" : ""} onClick={() => setSub(k)}>
            {t(`library.sub.${k}`)}
          </button>
        ))}
      </div>
      {switching && <div className="library-transition" role="status" aria-label="Loading library"><Loading className="pad" /></div>}
      {!switching && sub === "folder" && <FolderPane />}
      {!switching && sub === "shared" && <SharedPane />}
      {!switching && kind && (
        <>
          <LibrarySearch value={query} onChange={(value) => setQueries((prev) => ({ ...prev, [kind]: value }))} label={t(kind === "skills" ? "library.searchSkills" : "library.searchMcp")} />
          <div className="library-list">
            {!ready ? (
              loadError ? (
                <LibraryEmpty icon={<IcoAlertTriangle size={20} />} title={t("library.loadFailed")} sub={loadError} action={<button onClick={() => void refreshLibrary()}>{t("library.retry")}</button>} />
              ) : (
                <Loading className="pad" />
              )
            ) : visibleEntries.length === 0 ? (
              <LibraryEmpty icon={<IcoLibrary size={20} />} title={t(query.trim() ? "library.codeSearchEmpty" : "library.empty")} />
            ) : (
              <div className="library-group">
                {visibleEntries.map((e) => <LibraryRow key={e.slug} kind={kind} e={e} readOnly={!canManage} onToggle={(next) => toggle(e.slug, next)} onOpen={() => setOpenEntry({ kind, entry: e })} />)}
              </div>
            )}
          </div>
          <div className="library-new">
            {canManage ? <button onClick={() => setCustomFor(kind)}>{t("library.newCustom")}</button> : ready && <div className="library-readonly-note">{t("library.ownerOnly")}</div>}
          </div>
        </>
      )}
      {customFor && <CustomModal kind={customFor} onClose={() => setCustomFor(null)} />}
      {openEntry && <LibraryEntryModal kind={openEntry.kind} entry={openEntry.entry} canManage={canManage} onClose={() => setOpenEntry(null)} />}
    </div>
  );
}

/** T219 · Library 三个子 tab 共用的空态：居中「图标 + 一句短提示（+ 可选副标）」，取代单行灰字 `.rail-empty`。
 *  只在对应 store `loaded === true` 且真空时渲染（未加载走 `Loading`）。 */
export function LibraryEmpty({ icon, title, sub, action }: { icon: ReactNode; title: string; sub?: string; action?: ReactNode }) {
  return (
    <div className="library-empty" role="status">
      <div className="library-empty-icon">{icon}</div>
      <div className="library-empty-title">{title}</div>
      {sub ? <div className="library-empty-sub">{sub}</div> : null}
      {action ? <div className="library-empty-action">{action}</div> : null}
    </div>
  );
}

// ── T166 · Folder 子 tab（公司知识库）────────────────────────────────────────────

/** 上传后的"席位读不了（OCR 将来）"提示行；非图非 PDF 不渲染。 */
export function UploadHint({ name, mime }: { name: string; mime: string }) {
  const kind = uploadHintKind(name, mime);
  if (!kind) return null;
  return <div className="library-upload-note">{t(kind === "image" ? "library.imageHint" : "library.pdfHint")}</div>;
}

interface FolderMenu {
  x: number;
  y: number;
  node: LibraryTreeNodeView;
}

/** Code now lives after History in Issue → Review; retain the brief loading transition. */
export function CodePane() {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setReady(true), 250);
    return () => clearTimeout(timer);
  }, []);
  return <div className="library-pane">{ready ? <ProjectCode /> :
    <div className="library-transition" role="status" aria-label="Loading code"><Loading className="pad" /></div>
  }</div>;
}

function ProjectCode() {
  const code = useProjectCode();
  if (!code.projectId) return <LibraryEmpty icon={<IcoFolder size={20} />} title={t("library.codeSelectProject")} />;
  return <FolderPane key={code.projectId} code={code} />;
}

/** 2026-09-17 · 共享域数据源（FolderPane 第三分支）：只传 id/name，树/就绪/错误由 FolderPane 自己按 id
 *  从 useDomainFolderStore 索引取（`s.trees[id]` 等 —— 稳定引用或原始值，不在 selector 里派生）。 */
export interface FolderDomainSource {
  id: string;
  name: string;
}

/** FolderPane 的写/读操作集：三种数据源（公司库 / 项目代码只读 / 共享域）各绑一份，行内逻辑只认这一组名字。 */
interface FolderOps {
  upload: (...args: Parameters<typeof libraryFolderUpload>) => Promise<void>;
  mkdir: (path: string) => Promise<void>;
  rename: (from: string, to: string) => Promise<void>;
  remove: (path: string) => Promise<void>;
  moved: (from: string, to: string) => void;
  deleted: (path: string) => void;
  open: (path: string) => void;
}

const LIBRARY_OPS: FolderOps = {
  upload: libraryFolderUpload,
  mkdir: libraryFolderMkdir,
  rename: libraryFolderRename,
  remove: libraryFolderDelete,
  moved: libraryPathMoved,
  deleted: libraryPathDeleted,
  open: openLibraryFile,
};

function domainOps(id: string): FolderOps {
  return {
    upload: (dir, name, data, mime, onProgress, signal) => domainFolderUpload(id, dir, name, data, mime, onProgress, signal),
    mkdir: (path) => domainFolderMkdir(id, path),
    rename: (from, to) => domainFolderRename(id, from, to),
    remove: (path) => domainFolderDelete(id, path),
    moved: (from, to) => domainPathMoved(id, from, to),
    deleted: (path) => domainPathDeleted(id, path),
    open: (path) => openDomainFile(id, path),
  };
}

/** probe 钩子（LibraryAdminModal initialEntries 同款理由）：静态渲染跑不了交互，
 *  探针经 props 把右键菜单/上传提示置成打开态来断真实渲染物。
 *  数据源三选一：无 prop = 公司库（可写）；`code` = 项目代码树（只读）；`domain` = 共享域目录（可写，2026-09-17）。 */
export function FolderPane({ initialMenu, initialUpload, code, domain }: { initialMenu?: FolderMenu; initialUpload?: { name: string; mime: string }; code?: ReturnType<typeof useProjectCode>; domain?: FolderDomainSource } = {}) {
  const libraryTree = useLibraryFolderStore((s) => s.tree);
  const domainId = domain?.id ?? "";
  // 共享域：按 id 索引（zustand 红线：selector 只取 store 里现成的引用 / 原始值）
  const domainTree = useDomainFolderStore((s) => s.trees[domainId]);
  const domainLoaded = useDomainFolderStore((s) => s.loaded[domainId]);
  const domainError = useDomainFolderStore((s) => s.errors[domainId]);
  const tree = code ? code.tree : domain ? (domainTree ?? null) : libraryTree;
  // T219 · 树未到（loaded=false / tree=null）不是"空库"：先菊花，回包后再决定空态还是列表
  const libraryLoaded = useLibraryFolderStore((s) => s.loaded);
  const libraryError = useLibraryFolderStore((s) => s.error);
  const treeLoaded = code ? tree !== null : domain ? domainLoaded === true && tree !== null : libraryLoaded && tree !== null;
  const treeError = code ? code.error : domain ? (domainError ?? null) : libraryError;
  const refresh = code ? code.refresh : domain ? () => refreshDomainFolder(domainId) : refreshLibraryFolder;
  const fileUrl = (path: string) => code?.projectId ? api.projectFileUrl(code.projectId, path) : domain ? api.domainFolderFileUrl(domainId, path) : api.libraryFolderFileUrl(path);
  const ops: FolderOps = domain ? domainOps(domainId) : LIBRARY_OPS;
  // 写入口（上传 / 建目录 / 改名 / 删除 / 拖拽移动）：Code 树本来只读；2026-10-28 起演示账号在公司库与共享域也只读（服务端拒这两处的写）
  const demo = useIsDemo();
  const readOnly = !!code || demo;
  const push = useToastStore((s) => s.push);
  const [collapsedDirs, setCollapsedDirs] = useState<ReadonlySet<string>>(new Set());
  // 各目录面共用检索；Code 默认收起，公司库与共享域默认展开。
  const [query, setQuery] = useState("");
  const isCode = !!code;
  const [selectedDir, setSelectedDir] = useState<string>("");
  const [menu, setMenu] = useState<FolderMenu | null>(initialMenu ?? null);
  const [armDelete, setArmDelete] = useState(false);
  const [naming, setNaming] = useState<{ mode: "mkdir" } | { mode: "rename"; node: LibraryTreeNodeView } | null>(null);
  const [lastUpload, setLastUpload] = useState<{ name: string; mime: string } | null>(initialUpload ?? null);
  // 化繁为简 七调 · Finder 式树内拖拽：dragPath = 被拖条目；dropDir = 当前悬停的目标目录
  //（"" = 根，null = 无目标）。悬停已收起目录 500ms 自动展开（Finder 的 spring-loading）。
  const [dragPath, setDragPath] = useState<string | null>(null);
  // 判定走 ref（同步——dragstart 的 setState 未落地前首个 dragover 就到了），state 只管高亮样式
  const dragPathRef = useRef<string | null>(null);
  const [dropDir, setDropDir] = useState<string | null>(null);
  const springRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  // 八调 · 文件焦点行（上传完成 / 点击文件时点亮）——与 selectedDir（上传落点）互不顶替
  const [focusFile, setFocusFile] = useState<string | null>(null);
  // 八调 · 折叠判定认「上一次点击」而非仅"已选中"：中间点过文件/空白/别的行都算打断
  const lastClickRef = useRef<string | null>(null);
  // 八调 · 上传中的占位行（浅色 + Finder 式进度环）；完成后移除并聚焦新文件。
  // 八调三批 · 生命周期升级：字节进度（loaded/total）+ 点进度弹 "2M/123M" 气泡（内含
  // Cancel）；失败不移除——进度环变红叹号，气泡里 Cancel 换 Retry（同一条目原位重传）。
  const [uploads, setUploads] = useState<{ id: number; dir: string; name: string; frac: number; loaded: number; total: number; failed: boolean; file: File }[]>([]);
  const uploadSeq = useRef(0);
  const uploadCtrls = useRef(new Map<number, AbortController>());
  // 打开中的进度气泡（一次一只）：锚定点击点的 fixed 定位——挂在滚动容器里会被裁
  const [uploadPop, setUploadPop] = useState<{ id: number; x: number; y: number } | null>(null);
  useEffect(() => {
    if (uploadPop === null) return;
    const onDown = (e: MouseEvent) => {
      const el = e.target as Element | null;
      if (el?.closest?.(".upload-pop") || el?.closest?.(".upload-ind")) return;
      setUploadPop(null);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [uploadPop]);
  // 新建/上传完成后要滚入视口的新条目路径（树刷新落地后的那次渲染消费）
  const scrollToRef = useRef<string | null>(null);
  useEffect(() => {
    if (code) return;
    if (domain) void refreshDomainFolder(domain.id);
    else void refreshLibraryFolder();
  }, []);
  useEffect(() => {
    const p = scrollToRef.current;
    if (p === null) return;
    scrollToRef.current = null;
    document.querySelector(`.library-folder-tree [data-path="${CSS.escape(p)}"]`)?.scrollIntoView({ block: "nearest" });
  });

  // Code 树默认收起：树每次到货，把**还没见过的**目录一律塞进 collapsedDirs（见过的不再碰，
  // 免得刷新一次就把人手点开的那几层又合上）。seen 只在本面板实例内累积（换项目 = 换 key = 换实例）。
  const seenDirsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!isCode || !tree) return;
    const seen = seenDirsRef.current;
    const fresh = collectCodeDirs(tree.nodes).filter((path) => !seen.has(path));
    if (!fresh.length) return;
    for (const path of fresh) seen.add(path);
    setCollapsedDirs((prev) => {
      const next = new Set(prev);
      for (const p of fresh) next.add(p);
      return next;
    });
  }, [tree, isCode]);
  // effect 要等这一帧画完才落地，所以判定不能只看 collapsedDirs：Code 树里**没见过的**目录
  // 当场就算收起，seed effect 随后把同一批补进 collapsedDirs（自动展开靠 delete 它们生效）。
  const isCollapsed = (path: string) => collapsedDirs.has(path) || (isCode && !seenDirsRef.current.has(path));

  // 匹配/展开规则见 shared/code-tree.ts，iOS 端用的是同一份。
  // 查询过一道 useDeferredValue：一棵树最多 4000 个节点（服务端 CAP），连着敲不必每个
  // 键位都把整棵树重走一遍——输入框先跟上手，过滤结果紧随其后（并在连打时跳过中间值）。
  const deferredQuery = useDeferredValue(query);
  const q = normalizeCodeQuery(deferredQuery);
  const searching = q !== "";
  const filtered = useMemo(() => filterCodeTree(tree?.nodes, searching ? q : ""), [tree, q, searching]);
  // 检索期的展开是一层**临时覆盖**（useCodeSearchOpen），不碰 collapsedDirs：默认展开命中
  // 通路，人手点的盖掉它；换查询/清空整层作废 —— 人手摆的折叠态自然原样回来。
  const { openAt, setOpenAt } = useCodeSearchOpen(q);
  const searchExpanded = (path: string) => openAt(path) ?? filtered.expand?.has(path) ?? false;

  const parentOf = (p: string): string => p.split("/").slice(0, -1).join("/");
  /** 展开 path 自身与全部祖先——新建/上传后的聚焦要保证新条目可见 */
  const expandTo = (path: string) =>
    setCollapsedDirs((prev) => {
      const next = new Set(prev);
      for (let p = path; p; p = parentOf(p)) next.delete(p);
      return next;
    });
  /** 目标目录是否合法：不是自身、不是自身后代、也不是原地不动 */
  const canDropTo = (src: string, dir: string): boolean => src !== dir && !dir.startsWith(`${src}/`) && parentOf(src) !== dir;
  const doMove = (src: string, dir: string) => {
    const to = dir ? `${dir}/${src.split("/").pop()}` : (src.split("/").pop() ?? src);
    ops.rename(src, to)
      .then(() => ops.moved(src, to))
      .catch((err: unknown) => fail(err, "library.folderActionFailed"));
  };
  const dropProps = (dir: string) => ({
    onDragOver: (ev: ReactDragEvent) => {
      const src = dragPathRef.current;
      if (src === null || !canDropTo(src, dir)) return;
      ev.preventDefault();
      ev.dataTransfer.dropEffect = "move";
      if (dropDir !== dir) setDropDir(dir);
    },
    onDragLeave: (ev: ReactDragEvent) => {
      ev.stopPropagation();
      setDropDir((cur) => (cur === dir ? null : cur));
    },
    onDrop: (ev: ReactDragEvent) => {
      ev.preventDefault();
      ev.stopPropagation();
      setDropDir(null);
      const src = dragPathRef.current;
      if (src !== null && canDropTo(src, dir)) doMove(src, dir);
      dragPathRef.current = null;
      setDragPath(null);
    },
  });

  const fail = (err: unknown, fallbackKey: string) => push({ tone: "error", text: err instanceof Error ? err.message : t(fallbackKey) });

  /** 发起/重试一次上传（Retry 复用同一条目 id，原位重传）。 */
  const runUpload = (id: number, dir: string, file: File) => {
    const ctrl = new AbortController();
    uploadCtrls.current.set(id, ctrl);
    setUploads((u) => u.map((x) => (x.id === id ? { ...x, frac: 0, loaded: 0, failed: false } : x)));
    ops.upload(
      dir,
      file.name,
      file,
      file.type || "application/octet-stream",
      (frac, loaded, total) => setUploads((u) => u.map((x) => (x.id === id ? { ...x, frac, loaded, total } : x))),
      ctrl.signal,
    )
      .then(() => {
        // 八调 · 上传完成 → 移除占位、焦点落在新文件上并滚入视口
        const newPath = dir ? `${dir}/${file.name}` : file.name;
        setFocusFile(newPath);
        lastClickRef.current = newPath;
        scrollToRef.current = newPath;
        setLastUpload({ name: file.name, mime: file.type || "" });
        if (!uploadHintKind(file.name, file.type || "")) push({ tone: "success", text: t("library.uploaded", { name: file.name }) });
        setUploads((u) => u.filter((x) => x.id !== id));
      })
      .catch((err: unknown) => {
        if (ctrl.signal.aborted) {
          // 用户取消：静默移除（服务端临时文件自清，不留半截）
          setUploads((u) => u.filter((x) => x.id !== id));
          return;
        }
        // 失败：条目留在原位，进度环变红叹号（气泡里 Cancel 换 Retry）
        setUploads((u) => u.map((x) => (x.id === id ? { ...x, failed: true } : x)));
        fail(err, "library.uploadFailed");
      })
      .finally(() => uploadCtrls.current.delete(id));
  };

  const onPick = (files: File[]) => {
    const dir = selectedDir;
    // 占位行落在目标目录里 → 先保证那个目录展开着，占位才看得见
    expandTo(dir);
    // 多选：每个文件各占一条占位行、各自独立进度/取消/重试（并发上传，浏览器自限同域连接数）
    const entries = files.map((file) => ({ id: ++uploadSeq.current, dir, name: file.name, frac: 0, loaded: 0, total: file.size, failed: false, file }));
    setUploads((u) => [...u, ...entries]);
    for (const e of entries) runUpload(e.id, dir, e.file);
  };

  const openMenu = (ev: React.MouseEvent, node: LibraryTreeNodeView) => {
    ev.preventDefault();
    ev.stopPropagation();
    if (readOnly && node.type === "dir") return;
    setArmDelete(false);
    setMenu({ x: ev.clientX, y: ev.clientY, node });
  };

  // 2026-10-27 · Library 页签（公司库 / 共享域）走 duo mockup 的分组卡片外观：34px 图标块 + 名字 / 说明两行 + 行尾 chevron，
  // 行高 56px，缩进按 18px 一级。Code（只读项目树）保持原来的紧凑树：同一份 DOM，`.library-file-ic` / `.library-file-text`
  // 在它那里是 display: contents，chevron 不渲染，行内元素与从前逐一对应。
  const lib = !code;
  const indent = (depth: number) => (lib ? 12 + depth * 18 : 8 + depth * 14);
  const icoSize = lib ? 18 : 13;
  const rows: React.ReactNode[] = [];
  // 八调 · 上传占位行：浅色 UI + 右侧 Finder 式进度环（行内无数字），挂在目标目录名下。
  // 八调三批：进度环/红叹号可点 → 气泡显示 "2M/123M" + Cancel/Retry（气泡在 JSX 尾部
  // fixed 渲染，挂行内会被滚动容器裁掉）。
  const pushUploadRows = (dir: string, depth: number) => {
    for (const u of uploads) {
      if (u.dir !== dir) continue;
      rows.push(
        <div key={`upload-${u.id}`} className={`library-file-row file uploading ${u.failed ? "failed" : ""}`.trim()} style={{ paddingLeft: indent(depth) }} aria-busy={!u.failed}>
          <span className="library-file-ic">{lib ? <IcoFile size={icoSize} /> : <IcoDraft size={icoSize} />}</span>
          <span className="library-file-text">
            <span className="library-file-name">{u.name}</span>
          </span>
          <span className="library-file-meta">
            <button
              className="upload-ind"
              title={fmtMB(u.loaded) + "/" + fmtMB(u.total)}
              onClick={(ev) => {
                ev.stopPropagation();
                setUploadPop((cur) => (cur?.id === u.id ? null : { id: u.id, x: ev.clientX, y: ev.clientY }));
              }}
            >
              {u.failed ? <IcoAlertTriangle size={12} /> : <ProgressPie frac={u.frac} />}
            </button>
          </span>
        </div>,
      );
    }
  };
  const walk = (nodes: LibraryTreeNodeView[], depth: number) => {
    for (const n of nodes) {
      const collapsed = searching ? !searchExpanded(n.path) : isCollapsed(n.path);
      // Library 文件行的说明 = 大小 · 修改日（mockup "1.2 MB · Oct 24"）；Code 树照旧只给大小
      const meta = n.type === "dir" ? t("library.fileCount", { n: n.fileCount ?? 0 }) : lib && n.mtime ? `${fmtBytes(n.size ?? 0)} · ${fmtDay(n.mtime)}` : fmtBytes(n.size ?? 0);
      rows.push(
        <div
          key={n.path}
          data-path={n.path}
          className={`library-file-row ${n.type} ${(n.type === "dir" ? selectedDir === n.path : focusFile === n.path) ? "sel" : ""} ${dropDir === n.path ? "drop-target" : ""} ${dragPath === n.path ? "dragging" : ""}`.replace(/\s+/g, " ")}
          style={{ paddingLeft: indent(depth) }}
          draggable={!readOnly}
          onDragStart={(ev) => {
            if (readOnly) { ev.preventDefault(); return; }
            ev.dataTransfer.effectAllowed = "move";
            ev.dataTransfer.setData("application/x-genkiai-library-path", n.path);
            dragPathRef.current = n.path;
            setDragPath(n.path);
          }}
          onDragEnd={() => {
            dragPathRef.current = null;
            setDragPath(null);
            setDropDir(null);
            if (springRef.current) clearTimeout(springRef.current);
          }}
          onDragEnter={() => {
            // Finder 的 spring-loading：拖着东西悬停在收起目录上 500ms 自动展开
            if (n.type !== "dir" || dragPathRef.current === null || !isCollapsed(n.path)) return;
            if (springRef.current) clearTimeout(springRef.current);
            springRef.current = setTimeout(() => {
              setCollapsedDirs((prev) => {
                const next = new Set(prev);
                next.delete(n.path);
                return next;
              });
            }, 500);
          }}
          {...(!readOnly && n.type === "dir" ? dropProps(n.path) : {})}
          onClick={() => {
            if (n.type === "dir") {
              // Finder 语义（用户三轮修正后的定形）：折叠只认**连续两次点同一目录**——
              // 从别的目录切换过来、或中间点过文件/列表空白（lastClickRef 被打断）都只
              // 选中＋展开，绝不折叠。选回根只有点 "." 一条路。
              const reclick = selectedDir === n.path && lastClickRef.current === n.path;
              lastClickRef.current = n.path;
              // 人点过 = 见过：seed effect 不得再把它按"新目录"收起（首帧点击也认）
              seenDirsRef.current.add(n.path);
              setFocusFile(null);
              setSelectedDir(n.path);
              if (searching) {
                // 检索态：只改这层临时覆盖（连点两次才收起，与非检索态同一条 Finder 规矩）
                setOpenAt(n.path, reclick ? !searchExpanded(n.path) : true);
                return;
              }
              setCollapsedDirs((prev) => {
                const next = new Set(prev);
                if (reclick) {
                  if (next.has(n.path)) next.delete(n.path);
                  else next.add(n.path);
                } else {
                  next.delete(n.path);
                }
                return next;
              });
            } else {
              // 化繁为简 七调：点文件 → 中栏浏览器式标签页打开（八调起同时点亮焦点行）
              lastClickRef.current = n.path;
              setFocusFile(n.path);
              if (code?.projectId) openProjectCodeFile(code.projectId, n.path);
              else ops.open(n.path);
              requestWorkspaceNavigation("chat", code?.projectId ?? null);
            }
          }}
          onContextMenu={(ev) => openMenu(ev, n)}
        >
          <span className={n.type === "dir" ? "library-file-ic folder" : "library-file-ic"}>
            {n.type === "dir" ? <IcoFolder size={icoSize} /> : lib ? <IcoFile size={icoSize} /> : <IcoDraft size={icoSize} />}
          </span>
          <span className="library-file-text">
            <span className="library-file-name">{n.name}</span>
            <span className="library-file-meta">{meta}</span>
          </span>
          {/* 行尾 chevron：目录展开时转向下（树的展开态一眼可见），文件恒朝右（点开 = 在中栏打开） */}
          {lib && <IcoChevronRight size={15} className={n.type === "dir" && !collapsed ? "library-file-chev open" : "library-file-chev"} />}
        </div>,
      );
      if (n.type === "dir" && !collapsed) {
        if (n.children?.length) walk(n.children, depth + 1);
        pushUploadRows(n.path, depth + 1);
      }
    }
  };
  walk(filtered.nodes, 0);
  pushUploadRows("", 0);

  return (
    <>
      {treeLoaded && <LibrarySearch value={query} onChange={setQuery} label={t("library.codeSearch")} />}
      <div
        className={domain ? "library-list library-folder-tree domain" : "library-list library-folder-tree"}
        data-domain={domain?.id}
        onClick={(ev) => {
          // 八调 · 点列表空白区 = 打断「连续点击」链（下次点已选目录不折叠），并熄灭文件焦点行
          if (ev.target !== ev.currentTarget) return;
          lastClickRef.current = null;
          setFocusFile(null);
        }}
      >
        {/* T219 · 未加载 ⇒ 只画菊花（根行的 "0 files" 也是把初值当事实） */}
        {code && treeLoaded && treeError && <LibraryEmpty icon={<IcoAlertTriangle size={20} />} title={t("library.loadFailed")} sub={treeError} action={<button onClick={() => void refresh()}>{t("library.retry")}</button>} />}
        {!treeLoaded && (treeError
          ? <LibraryEmpty icon={<IcoAlertTriangle size={20} />} title={t("library.loadFailed")} sub={treeError} action={<button onClick={() => void refresh()}>{t("library.retry")}</button>} />
          : <Loading className="pad" />)}
        {/* 分组卡片（Library 外观）：根行当表头 + 各行；Code 树里 .library-group 是 display: contents，排版与从前一致 */}
        {treeLoaded && (
        <div className="library-group">
        {/* 七调 · 根目录行常驻顶部（"."）：上传/建目录的落点要能选回根；也是拖拽回根的落靶 */}
        <div
          className={`library-file-row dir root ${selectedDir === "" ? "sel" : ""} ${dropDir === "" && dragPath !== null ? "drop-target" : ""}`.replace(/\s+/g, " ")}
          style={{ paddingLeft: indent(0) }}
          title={code ? t("library.codeRoot") : domain ? t("library.sharedRoot", { name: domain.name }) : t("library.rootDir")}
          onClick={() => {
            lastClickRef.current = "";
            setFocusFile(null);
            setSelectedDir("");
          }}
          {...(!readOnly ? dropProps("") : {})}
        >
          <IcoFolder size={13} />
          <span className="library-file-name">.</span>
          <span className="library-file-meta">{searching ? t("library.codeSearchCount", { n: filtered.hits }) : t("library.fileCount", { n: tree?.totalFiles ?? 0 })}</span>
        </div>
        {rows}
        </div>
        )}
        {treeLoaded && rows.length === 0 && (searching
          ? <LibraryEmpty icon={<IcoFolder size={20} />} title={t("library.codeSearchEmpty")} sub={t(tree?.truncated ? "library.codeSearchEmptyPartial" : code ? "library.codeSearchEmptyHint" : "library.searchEmptyHint", { q: deferredQuery.trim() })} />
          : <LibraryEmpty icon={<IcoFolder size={20} />} title={t(code ? "library.codeEmpty" : "library.folderEmptyTitle")} sub={readOnly ? undefined : t(domain ? "library.sharedFolderEmptyHint" : "library.folderEmptyHint")} />)}
        {tree?.truncated && <p className="rail-empty">{t("library.codeTruncated")}</p>}
        {lastUpload && <UploadHint name={lastUpload.name} mime={lastUpload.mime} />}
      </div>
      {/* Q2 拍板：底部恰两颗按钮 = 上传文件 + 创建目录（"打开目录"方案取消）。
          2026-10-27 · duo mockup：左次要「New folder」、右主按钮「Upload file」，等宽并排，各带一枚小图标 */}
      {demo && !code && <div className="library-new"><div className="library-readonly-note">{t("demo.libraryReadOnly")}</div></div>}
      {!readOnly && <div className="library-new library-folder-actions">
        <button onClick={() => setNaming({ mode: "mkdir" })}><IcoFolderPlus size={16} />{t("library.newFolder")}</button>
        <button className="primary" onClick={() => fileRef.current?.click()}><IcoUpload size={16} />{t("library.uploadFile")}</button>
        <input
          ref={fileRef}
          type="file"
          multiple
          hidden
          onChange={(ev) => {
            const fs = Array.from(ev.target.files ?? []);
            ev.target.value = "";
            if (fs.length) onPick(fs);
          }}
        />
      </div>}
      {menu && (
        <div className="library-menu-backdrop" onMouseDown={() => setMenu(null)} onContextMenu={(ev) => (ev.preventDefault(), setMenu(null))}>
          <div className="library-context-menu" style={{ left: menu.x, top: menu.y }} onMouseDown={(ev) => ev.stopPropagation()}>
            {/* 八调九批（用户指令）· 下载：鉴权 fetch → blob → <a download>（直接开 URL 会 401；
                目录没有下载）。不走 25MB 预览上限——下载就是要拿整个文件。 */}
            {menu.node.type === "file" && (
              <button
                onClick={() => {
                  const { path, name } = menu.node;
                  setMenu(null);
                  void fetch(fileUrl(path), { headers: api.authHeaders() })
                    .then((res) => {
                      if (!res.ok) throw new Error(`HTTP ${res.status}`);
                      return res.blob();
                    })
                    .then((blob) => {
                      const url = URL.createObjectURL(blob);
                      const a = document.createElement("a");
                      a.href = url;
                      a.download = name;
                      a.click();
                      setTimeout(() => URL.revokeObjectURL(url), 30_000);
                    })
                    .catch((err: unknown) => fail(err, "library.folderActionFailed"));
                }}
              >
                {t("library.download")}
              </button>
            )}
            {!readOnly && <><button
              onClick={() => {
                setNaming({ mode: "rename", node: menu.node });
                setMenu(null);
              }}
            >
              {t("library.rename")}
            </button>
            <button
              className="danger"
              onClick={() => {
                if (!armDelete) {
                  setArmDelete(true);
                  return;
                }
                const path = menu.node.path;
                setMenu(null);
                ops.remove(path)
                  .then(() => ops.deleted(path))
                  .catch((err: unknown) => fail(err, "library.folderActionFailed"));
              }}
            >
              {armDelete ? t("library.deleteConfirm") : t("library.delete")}
            </button></>}
          </div>
        </div>
      )}
      {(() => {
        // 八调三批 · 上传进度气泡：字节数只用 M 一档（用户拍板），运行中 Cancel、失败后 Retry。
        // 条目完成/取消即从 uploads 消失 → 这里查不到就不画，气泡自然收场。
        const u = uploadPop ? uploads.find((x) => x.id === uploadPop.id) : undefined;
        if (!uploadPop || !u) return null;
        return (
          <div className="upload-pop" style={{ left: Math.min(uploadPop.x, window.innerWidth - 190), top: uploadPop.y + 10 }}>
            <span className="upload-pop-bytes">
              {fmtMB(u.loaded)}/{fmtMB(u.total)}
            </span>
            {u.failed ? (
              <button onClick={() => runUpload(u.id, u.dir, u.file)}>{t("library.retry")}</button>
            ) : (
              <button
                onClick={() => {
                  uploadCtrls.current.get(u.id)?.abort();
                  setUploadPop(null);
                }}
              >
                {t("common.cancel")}
              </button>
            )}
          </div>
        );
      })()}
      {naming && (
        <NameModal
          title={t(naming.mode === "mkdir" ? "library.newFolderTitle" : "library.renameTitle")}
          initial={naming.mode === "rename" ? naming.node.name : ""}
          onClose={() => setNaming(null)}
          onSubmit={(name) => {
            const p =
              naming.mode === "mkdir"
                ? (() => {
                    const path = selectedDir ? `${selectedDir}/${name}` : name;
                    // 八调 · 建目录成功 → 焦点落在新目录（选中 + 祖先展开 + 滚入视口）
                    return ops.mkdir(path).then(() => {
                      setSelectedDir(path);
                      setFocusFile(null);
                      lastClickRef.current = path;
                      expandTo(path);
                      scrollToRef.current = path;
                    });
                  })()
                : (() => {
                    const from = naming.node.path;
                    const to = from.split("/").slice(0, -1).concat(name).join("/");
                    // 改名成功同步查看器标签的路径身份（目录改名 = 前缀整体迁移）
                    return ops.rename(from, to).then(() => {
                      ops.moved(from, to);
                    });
                  })();
            p.catch((err: unknown) => fail(err, "library.folderActionFailed"));
            setNaming(null);
          }}
        />
      )}
    </>
  );
}

/** 八调三批 · 字节数只用 M 一档（用户拍板："2M/123M"）：<10M 留一位小数，其余取整。 */
function fmtMB(n: number): string {
  const m = n / 1048576;
  return `${m >= 10 ? Math.round(m) : Math.round(m * 10) / 10}M`;
}

/** 八调 · Finder 式上传进度环：细外圈 + 从 12 点顺时针生长的实心扇形（纯 UI，无数字）。
 *  扇形 = 半径 r、线宽 2r 的圆弧（dasharray 截断）——覆盖 0..2r 的实心饼，经典画法。 */
function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** 文件行说明里的修改日（duo mockup："yesterday" / "Oct 24"）：今天 / 昨天用词，今年 "Oct 24"，往年带年份。
 *  按本地日历日算差（四舍五入吃掉夏令时的 23 / 25 小时日）；未来时间（时钟偏差）直接给日期。 */
function fmtDay(ms: number, now = Date.now()): string {
  const day = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const when = new Date(ms);
  const today = new Date(now);
  const diff = Math.round((day(today) - day(when)) / 86_400_000);
  if (diff === 0) return "today";
  if (diff === 1) return "yesterday";
  return when.toLocaleDateString("en-US", when.getFullYear() === today.getFullYear() ? { month: "short", day: "numeric" } : { month: "short", day: "numeric", year: "numeric" });
}

function NameModal({ title, initial, onClose, onSubmit }: { title: string; initial: string; onClose: () => void; onSubmit: (name: string) => void }) {
  const [name, setName] = useState(initial);
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal library-custom-modal">
        <h3>{title}</h3>
        <label className="fld">
          <span>{t("library.folderName")}</span>
          {/* 八调五批（用户报 bug）：输入法组合中的回车是**选词**不是提交——isComposing /
              keyCode 229（Safari 组合态）都要挡，否则中文输入名字敲字直接触发创建 */}
          <input
            value={name}
            autoFocus
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== "Enter" || e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (name.trim()) onSubmit(name.trim());
            }}
          />
        </label>
        <div className="modal-actions">
          <span className="spacer" />
          <button className="ghost" onClick={onClose}>
            {t("common.cancel")}
          </button>
          <button className="primary" disabled={!name.trim()} onClick={() => onSubmit(name.trim())}>
            {t("library.ok")}
          </button>
        </div>
      </div>
    </div>
  );
}

/** 点行（勾选框以外）= 打开编辑面；勾选框自己吃掉点击，不连带打开。
 *  2026-10-27 · 行的骨架同 Folder（duo mockup）：图标块 + 名字（来源标识紧跟）/ 说明一行 + 行尾控件（勾选框或锁形标记）。
 *  行内只用 span —— 探针按 `<div class="library-row` 切行。 */
function LibraryRow({ kind, e, readOnly, onToggle, onOpen }: { kind: LibraryKindParam; e: LibraryEntryView; readOnly: boolean; onToggle: (next: boolean) => void; onOpen: () => void }) {
  // 说明为空时退到 slug；slug 与名字相同就不重复，行只剩一行名字（仍是 56px，居中）
  const meta = e.description || (e.slug !== e.name ? e.slug : "");
  return (
    <div
      className={`library-row ${e.source} ${e.tier === "required" ? "required" : ""}`}
      title={e.description || e.name}
      role="button"
      tabIndex={0}
      onClick={onOpen}
      onKeyDown={(ev) => {
        if (ev.target !== ev.currentTarget || (ev.key !== "Enter" && ev.key !== " ")) return;
        ev.preventDefault();
        onOpen();
      }}
    >
      <span className="library-row-ic">{kind === "skills" ? <IcoWand size={17} /> : <IcoPuzzle size={17} />}</span>
      <span className="library-row-text">
        <span className="library-row-line">
          <span className="library-name">{e.name}</span>
          <span className={`library-src ${e.source}`}>{t(`library.src.${e.source}`)}</span>
        </span>
        {meta ? <span className="library-row-meta">{meta}</span> : null}
      </span>
      {/* 必须档：锁形**标记**（span，不是任何输入控件）—— 勾选状态恒为开，没有可取消它的交互路径 */}
      {e.tier === "required" ? (
        <span className="library-lock" title={t("library.requiredLocked")}>
          <IcoLock size={14} />
        </span>
      ) : (
        <input type="checkbox" checked={e.enabled} disabled={readOnly} title={readOnly ? t("library.ownerOnly") : undefined} onClick={(ev) => ev.stopPropagation()} onChange={(ev) => onToggle(ev.target.checked)} />
      )}
    </div>
  );
}

/**
 * 点行打开的条目面。owner / Admin 打开时取服务端详情：自定义条目可改（slug 不改）、可删（两击确认，同共享域的 Retire）；
 * 内置条目只读（skill 带 SKILL.md 正文）。其他成员只看列表里已有的几位、不发请求（详情路由与写入同一道闸）。
 * MCP 的 env 服务端只给键名：已有键画成 `KEY=••••••`，原样留着 = 沿用原值（shared 的 parseLibraryEnv）。
 * `initialDetail`：探针钩子（静态渲染跑不了请求），给了就不取。
 */
export function LibraryEntryModal({ kind, entry, canManage, onClose, initialDetail }: { kind: LibraryKindParam; entry: LibraryEntryView; canManage: boolean; onClose: () => void; initialDetail?: LibraryEntryDetail }) {
  const push = useToastStore((s) => s.push);
  const [detail, setDetail] = useState<LibraryEntryDetail | null>(initialDetail ?? null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [name, setName] = useState(initialDetail?.name ?? entry.name);
  const [description, setDescription] = useState(initialDetail?.description ?? entry.description);
  const [workflow, setWorkflow] = useState(initialDetail?.workflow ?? "");
  const [command, setCommand] = useState(initialDetail?.command ?? "");
  const [args, setArgs] = useState((initialDetail?.args ?? []).join("\n"));
  const [env, setEnv] = useState(libraryEnvDraft(initialDetail?.envKeys ?? []));
  const [busy, setBusy] = useState(false);
  const [armDelete, setArmDelete] = useState(false);

  useEffect(() => {
    if (!canManage || initialDetail) return;
    let live = true;
    api.libraryEntryDetail(kind, entry.slug).then(
      (d) => {
        if (!live) return;
        setDetail(d);
        setName(d.name);
        setDescription(d.description);
        setWorkflow(d.workflow ?? "");
        setCommand(d.command ?? "");
        setArgs((d.args ?? []).join("\n"));
        setEnv(libraryEnvDraft(d.envKeys ?? []));
      },
      (err: unknown) => {
        if (live) setLoadError(err instanceof Error ? err.message : t("library.entryLoadFailed"));
      },
    );
    return () => {
      live = false;
    };
  }, [kind, entry.slug, canManage, initialDetail]);

  const editable = canManage && detail?.editable === true;

  const save = async () => {
    if (!editable || !detail || busy) return;
    setBusy(true);
    try {
      const { env: envRec, keepEnv } = parseLibraryEnv(env);
      await updateLibraryCustom(
        kind,
        entry.slug,
        kind === "skills"
          ? // 正文没动就不发：导入包的 SKILL.md 原样留着（服务端写回会规整首尾空白）
            { name, description, ...(!detail.workflowTooLarge && workflow !== (detail.workflow ?? "") ? { workflow } : {}) }
          : { command, args: args.split("\n").map((a) => a.trim()).filter(Boolean), env: envRec, keepEnv, description },
      );
      push({ tone: "success", text: t("library.entrySaved", { slug: entry.slug }) });
      onClose();
    } catch (err) {
      push({ tone: "error", text: err instanceof Error ? err.message : t("library.entrySaveFailed") });
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!editable || busy) return;
    if (!armDelete) {
      setArmDelete(true);
      return;
    }
    setBusy(true);
    try {
      await deleteLibraryCustom(kind, entry.slug);
      push({ tone: "success", text: t("library.entryDeleted", { slug: entry.slug }) });
      onClose();
    } catch (err) {
      push({ tone: "error", text: err instanceof Error ? err.message : t("library.entryDeleteFailed") });
      setArmDelete(false);
    } finally {
      setBusy(false);
    }
  };

  let body: ReactNode;
  if (!canManage) {
    body = (
      <>
        {entry.description ? <p className="library-entry-desc">{entry.description}</p> : null}
        <div className="library-readonly-note">{t("library.ownerOnly")}</div>
      </>
    );
  } else if (loadError) {
    body = <div className="library-entry-error">{loadError}</div>;
  } else if (!detail) {
    body = <Loading className="pad" />;
  } else if (editable) {
    body = (
      <fieldset disabled={busy} className="library-custom-fields">
        {kind === "skills" ? (
          <>
            <label className="fld">
              <span>{t("library.name")}</span>
              <input value={name} onChange={(e) => setName(e.target.value)} />
            </label>
            <label className="fld">
              <span>{t("library.description")}</span>
              <input value={description} onChange={(e) => setDescription(e.target.value)} />
            </label>
            {detail.workflowTooLarge ? (
              <div className="library-import-hint">{t("library.workflowTooLarge")}</div>
            ) : (
              <label className="fld">
                <span>{t("library.workflow")}</span>
                <textarea rows={12} value={workflow} placeholder={t("library.workflowPh")} onChange={(e) => setWorkflow(e.target.value)} />
              </label>
            )}
          </>
        ) : (
          <>
            <label className="fld">
              <span>{t("library.command")}</span>
              <input value={command} placeholder="node /path/to/server.mjs" onChange={(e) => setCommand(e.target.value)} />
            </label>
            <label className="fld">
              <span>{t("library.args")}</span>
              <textarea rows={3} value={args} placeholder={t("library.argsPh")} onChange={(e) => setArgs(e.target.value)} />
            </label>
            <label className="fld">
              <span>{t("library.env")}</span>
              <textarea rows={3} value={env} placeholder="KEY=value" onChange={(e) => setEnv(e.target.value)} />
              {(detail.envKeys ?? []).length > 0 && <span className="library-import-hint">{t("library.envKeepHint")}</span>}
            </label>
            <label className="fld">
              <span>{t("library.description")}</span>
              <input value={description} onChange={(e) => setDescription(e.target.value)} />
            </label>
          </>
        )}
      </fieldset>
    );
  } else {
    body = (
      <>
        {detail.description ? <p className="library-entry-desc">{detail.description}</p> : null}
        {kind === "skills" && (detail.workflowTooLarge || detail.workflow != null) && (
          <label className="fld">
            <span>{t("library.workflow")}</span>
            {detail.workflowTooLarge ? <span className="library-import-hint">{t("library.workflowTooLargeView")}</span> : <textarea rows={12} readOnly value={detail.workflow ?? ""} />}
          </label>
        )}
        <div className="library-readonly-note">{t("library.entryBuiltin")}</div>
      </>
    );
  }

  return (
    <div className="modal-backdrop" onMouseDown={(e) => !busy && e.target === e.currentTarget && onClose()}>
      <div className="modal library-custom-modal library-entry-modal">
        <h3>{entry.name}</h3>
        <div className="library-entry-meta">
          <code>{entry.slug}</code>
          <span className={`library-src ${entry.source}`}>{t(`library.src.${entry.source}`)}</span>
          {entry.tier === "required" && (
            <span className="library-lock" title={t("library.requiredLocked")}>
              <IcoLock size={12} />
            </span>
          )}
        </div>
        {body}
        <div className="modal-actions">
          {editable && (
            <button className="ghost danger library-entry-delete" disabled={busy} onClick={() => void remove()}>
              {armDelete ? t("library.entryDeleteConfirm") : t("library.delete")}
            </button>
          )}
          <span className="spacer" />
          <button className="ghost" disabled={busy} onClick={onClose}>
            {t(editable ? "common.cancel" : "common.close")}
          </button>
          {editable && (
            <button className="primary" disabled={busy || (kind === "mcp" && !command.trim())} onClick={() => void save()}>
              {t("common.save")}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

/** 创建自定义条目：skill 支持正文或 GitHub URL，mcp 使用命令参数。 */
function CustomModal({ kind, onClose }: { kind: LibraryKindParam; onClose: () => void }) {
  const push = useToastStore((s) => s.push);
  const [slug, setSlug] = useState("");
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [workflow, setWorkflow] = useState("");
  const [source, setSource] = useState<"text" | "url">("text");
  const [url, setUrl] = useState("");
  const [command, setCommand] = useState("");
  const [args, setArgs] = useState("");
  const [env, setEnv] = useState("");
  const [busy, setBusy] = useState(false);

  const save = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const payload =
        kind === "skills"
          ? { slug, name, description, ...(source === "url" ? { url: url.trim() } : { workflow }) }
          : {
              slug,
              description,
              command,
              args: args
                .split("\n")
                .map((a) => a.trim())
                .filter(Boolean),
              env: Object.fromEntries(
                env
                  .split("\n")
                  .map((line) => line.trim())
                  .filter((line) => line.includes("="))
                  .map((line) => [line.slice(0, line.indexOf("=")).trim(), line.slice(line.indexOf("=") + 1).trim()]),
              ),
            };
      await createLibraryCustom(kind, payload);
      push({ tone: "success", text: t("library.customCreated", { slug }) });
      onClose();
    } catch (err) {
      push({ tone: "error", text: err instanceof Error ? err.message : t("library.customFailed") });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onMouseDown={(e) => !busy && e.target === e.currentTarget && onClose()}>
      <div className="modal library-custom-modal">
        <h3>{t(kind === "skills" ? "library.newCustomSkill" : "library.newCustomMcp")}</h3>
        {kind === "skills" && <div className="library-source-tabs" role="tablist" aria-label={t("library.skillSource")}>
          {(["text", "url"] as const).map((value) => <button key={value} type="button" role="tab" aria-selected={source === value} className={source === value ? "on" : ""} disabled={busy} onClick={() => setSource(value)}>{t(value === "text" ? "library.sourceText" : "library.sourceUrl")}</button>)}
        </div>}
        <fieldset disabled={busy} className="library-custom-fields">
        {kind === "skills" && source === "url" && <label className="fld">
          <span>{t("library.skillUrl")}</span>
          <input type="url" value={url} placeholder="https://github.com/owner/repo/tree/main/skills/my-skill" onChange={(e) => setUrl(e.target.value)} onBlur={() => {
            if (!slug) {
              try {
                const parsed = new URL(url);
                if (parsed.hostname !== "github.com" || parsed.pathname.split("/").filter(Boolean).length < 2) return;
                const last = parsed.pathname.replace(/\/$/, "").split("/").pop()?.replace(/\.git$/, "").toLowerCase().replace(/[^a-z0-9._-]/g, "-").slice(0, 64);
                if (last) setSlug(last);
              } catch { /* A URL being typed can be incomplete. */ }
            }
          }} />
          <span className="library-import-hint">{t("library.skillUrlHint")}</span>
        </label>}
        <label className="fld">
          <span>{t("library.slug")}</span>
          <input value={slug} placeholder="my-skill" onChange={(e) => setSlug(e.target.value)} />
        </label>
        {kind === "skills" ? (
          <>
            <label className="fld">
              <span>{t("library.name")}</span>
              <input value={name} onChange={(e) => setName(e.target.value)} />
            </label>
            <label className="fld">
              <span>{t("library.description")}</span>
              <input value={description} onChange={(e) => setDescription(e.target.value)} />
            </label>
            {source === "text" && <label className="fld">
              <span>{t("library.workflow")}</span>
              <textarea rows={6} value={workflow} placeholder={t("library.workflowPh")} onChange={(e) => setWorkflow(e.target.value)} />
            </label>}
          </>
        ) : (
          <>
            <label className="fld">
              <span>{t("library.command")}</span>
              <input value={command} placeholder="node /path/to/server.mjs" onChange={(e) => setCommand(e.target.value)} />
            </label>
            <label className="fld">
              <span>{t("library.args")}</span>
              <textarea rows={3} value={args} placeholder={t("library.argsPh")} onChange={(e) => setArgs(e.target.value)} />
            </label>
            <label className="fld">
              <span>{t("library.env")}</span>
              <textarea rows={3} value={env} placeholder="KEY=value" onChange={(e) => setEnv(e.target.value)} />
            </label>
            <label className="fld">
              <span>{t("library.description")}</span>
              <input value={description} onChange={(e) => setDescription(e.target.value)} />
            </label>
          </>
        )}
        </fieldset>
        <div className="modal-actions">
          <span className="spacer" />
          <button className="ghost" disabled={busy} onClick={onClose}>
            {t("common.cancel")}
          </button>
          <button className="primary" disabled={busy || !slug.trim() || (kind === "skills" && source === "url" && !url.trim())} onClick={() => void save()}>
            {t(kind === "skills" && source === "url" ? busy ? "library.importing" : "library.import" : "library.create")}
          </button>
        </div>
      </div>
    </div>
  );
}
