import { memo, useCallback, useEffect, useRef, useState } from "react";
import { ancestorDirs, api, confirmDialog, useActiveProjectStore, useToastStore } from "@genkiai-studio/shared";
import type { GitFileChange, GitStatusView } from "@genkiai-studio/shared";
import { IcoGit, IcoTrash } from "../common/icons.js";
import { DiffView } from "../common/DiffView.js";
import { Modal } from "../common/ui.js";
import { Loading, useMinLoading } from "../common/loading.js";
import { useIsDemo } from "../common/DemoBand.js";
import { t } from "../../i18n.js";

const ST_CLS: Record<string, string> = { M: "m", A: "a", D: "d", R: "r", C: "r", U: "d" };

/** 右键/更多菜单的目标与锚点。 */
interface CtxMenu {
  file: GitFileChange;
  x: number;
  y: number;
}

/** 右栏「改动」tab：未提交改动 + 真实分支切换（激活绿色）→ 点击文件看逐行 diff。
 *  文件右键 = ignore（逐级目录/单文件）/ discard；标题栏 discard all；底部 Review 直通引擎。 */
export function ChangesPanel() {
  const projectId = useActiveProjectStore((s) => s.projectId);
  const turnActivity = useActiveProjectStore((s) => s.turn.activity);
  // 2026-10-28 · 演示账号：独立 review（POST /review）服务端拒 ⇒ 底部 Review 键不画
  const demo = useIsDemo();
  const push = useToastStore((s) => s.push);
  const [st, setSt] = useState<GitStatusView | null>(null);
  const [failed, setFailed] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [diff, setDiff] = useState("");
  const [diffLoading, setDiffLoading] = useState(false);
  const [menu, setMenu] = useState<CtxMenu | null>(null);
  const [ignoreFor, setIgnoreFor] = useState<GitFileChange | null>(null);
  const wtRef = useRef<string | undefined>(undefined);
  const reqSeq = useRef(0);
  // 切换 worktree 期间（选择已换、状态未返回）：Review/discard/单文件操作一律禁用 ——
  // 否则会拿旧树的 wtRef 审错树 / 删错文件（review#worktree 竞态）。
  // ref 镜像给 useCallback 闭包与 refresh 读最新值（state 闭包会读到旧渲染）。
  const [pendingWt, setPendingWt] = useState<string | null>(null);
  const pendingWtRef = useRef<string | null>(null);
  const setPending = (v: string | null) => {
    pendingWtRef.current = v;
    setPendingWt(v);
  };
  // turn-idle 触发的 refresh 捕获的是旧渲染闭包 —— st 走 ref 拿最新值
  const stRef = useRef<GitStatusView | null>(null);
  stRef.current = st;

  const refresh = async (worktree?: string) => {
    if (!projectId) return;
    // 序号防乱序：快速连切 worktree 时，迟到的旧响应不得覆盖新选择
    const seq = ++reqSeq.current;
    try {
      // 切换进行中的无参刷新（工具栏 ↻ / AI idle 自动刷新）必须瞄准待定树，
      // 否则更高序号的旧树响应会作废切换请求、把选择顶回旧树
      const s = await api.gitStatus(projectId, worktree ?? pendingWtRef.current ?? wtRef.current);
      if (seq !== reqSeq.current) return;
      wtRef.current = s.worktree;
      setSt(s);
      setFailed(false);
      setPending(null);
      setSelected((cur) => (cur && !s.files.some((f) => f.path === cur) ? null : cur));
    } catch (err) {
      if (seq !== reqSeq.current) return;
      setPending(null);
      // 已有数据时保留画面，只提示；避免整块变空
      if (stRef.current) push({ tone: "error", text: err instanceof Error ? err.message : t("changes.loadFailed") });
      else setFailed(true);
    }
  };

  // 切项目重置 + 初次加载
  useEffect(() => {
    setSt(null);
    setSelected(null);
    setDiff("");
    setFailed(false);
    setMenu(null);
    setIgnoreFor(null);
    wtRef.current = undefined;
    setPending(null);
    void refresh(undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);

  // AI 忙完自动刷新（改完代码列表即时更新）
  const prevBusy = useRef(false);
  useEffect(() => {
    const busy = turnActivity !== "idle";
    if (prevBusy.current && !busy) void refresh();
    prevBusy.current = busy;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [turnActivity]);

  const pickFile = useCallback(
    async (path: string) => {
      // 切换 worktree 期间列表仍是旧树的文件 —— 禁看/禁操作，防"以为在新树"的误读
      if (!projectId || pendingWtRef.current !== null) return;
      setSelected(path);
      setDiffLoading(true);
      try {
        setDiff((await api.gitDiff(projectId, path, wtRef.current)).diff);
      } catch (err) {
        setDiff(err instanceof Error ? t("changes.fetchFailed", { message: err.message }) : t("changes.fetchFailedShort"));
      }
      setDiffLoading(false);
    },
    [projectId],
  );

  // -uall 下 untracked 逐文件列出，列表可能上千行：行组件 memo 化 + 回调保持稳定，
  // 右键菜单/选中态变化不再整表重渲
  const openMenu = useCallback((f: GitFileChange, x: number, y: number) => {
    if (pendingWtRef.current !== null) return;
    setMenu({ file: f, x, y });
  }, []);

  const toastErr = (err: unknown) => push({ tone: "error", text: err instanceof Error ? err.message : String(err) });

  const discardFile = async (f: GitFileChange) => {
    if (!projectId || pendingWtRef.current !== null) return;
    setMenu(null);
    const ok = await confirmDialog({
      title: t("changes.discardTitle", { file: f.path.split("/").pop() ?? f.path }),
      body: t("changes.discardBody"),
      danger: true,
      confirmLabel: t("changes.discardConfirm"),
    });
    if (!ok) return;
    try {
      await api.gitDiscard(projectId, f.path, wtRef.current);
      if (selected === f.path) {
        setSelected(null);
        setDiff("");
      }
      push({ tone: "success", text: t("changes.discarded") });
      void refresh();
    } catch (err) {
      toastErr(err);
    }
  };

  const discardAll = async () => {
    if (!projectId || !stRef.current || stRef.current.clean || pendingWt !== null) return;
    const ok = await confirmDialog({
      title: t("changes.discardAllTitle"),
      body: t("changes.discardAllBody", { count: stRef.current.files.length }),
      danger: true,
      confirmLabel: t("changes.discardConfirm"),
    });
    if (!ok) return;
    try {
      await api.gitDiscardAll(projectId, wtRef.current);
      setSelected(null);
      setDiff("");
      push({ tone: "success", text: t("changes.discarded") });
      void refresh();
    } catch (err) {
      toastErr(err);
    }
  };

  const ignorePick = async (scope: string, kind: "file" | "dir") => {
    if (!projectId || pendingWtRef.current !== null) return;
    setIgnoreFor(null);
    try {
      await api.gitIgnore(projectId, scope, kind, wtRef.current);
      push({ tone: "success", text: t("changes.ignored", { scope }) });
      void refresh();
    } catch (err) {
      toastErr(err);
    }
  };

  const startReview = async () => {
    if (!projectId || pendingWt !== null) return;
    try {
      await api.startReview(projectId, wtRef.current);
      push({ tone: "success", text: t("changes.reviewQueued") });
    } catch (err) {
      toastErr(err);
      void refresh(); // stale_worktree 等失败后重同步（worktree 列表可能已变）
    }
  };

  const statusLoading = useMinLoading(!st && !failed);
  const diffShown = useMinLoading(diffLoading);
  if (!projectId) return <div className="q-empty" style={{ paddingTop: 40 }}>{t("changes.noProject")}</div>;
  if (statusLoading) return <div className="changes-load"><Loading text={t("changes.load")} /></div>;
  if (failed) return <div className="q-empty" style={{ paddingTop: 40 }}>{t("changes.loadFailedRetry")}</div>;
  if (!st) return <div className="changes-load"><Loading text={t("changes.load")} /></div>;
  if (!st.isRepo) return <div className="q-empty" style={{ paddingTop: 40 }}>{t("changes.notGitRepo")}</div>;

  const totals = st.files.reduce(
    (acc, f) => ({ a: acc.a + (f.additions ?? 0), d: acc.d + (f.deletions ?? 0) }),
    { a: 0, d: 0 },
  );
  const hasFiles = st.files.length > 0;
  const engineBusy = turnActivity !== "idle";
  // 无可审：工作树 clean（无未提交改动）。仅有未 push commit 不点亮 Review——
  // 未 push = 已提交（提交前已过一轮 review），不再重复提审（Ethan 2026-07-21）。
  const nothingToReview = st.clean;

  return (
    <section className="panel changes">
      <div className="panel-head">
        <span className="t">
          <IcoGit size={12} /> {t("changes.title")}
        </span>
        <span className="spacer" />
        <span className="tag" title={`HEAD ${st.head}`}>{st.branch}</span>
        {hasFiles && (
          <button className="ghost gr danger-ghost" title={t("changes.discardAll")} disabled={pendingWt !== null} onClick={() => void discardAll()}>
            <IcoTrash size={12} />
          </button>
        )}
        <button className="ghost gr" title={t("common.refresh")} onClick={() => void refresh()}>
          ↻
        </button>
      </div>

      {st.worktrees.length > 1 && (
        <select
          className="wt-select"
          value={pendingWt ?? st.worktree}
          onChange={(e) => {
            // 旧树的选中 diff / 右键菜单立即失效 —— 列表在响应回来前仍是旧树内容
            setMenu(null);
            setIgnoreFor(null);
            setSelected(null);
            setDiff("");
            setPending(e.target.value);
            void refresh(e.target.value);
          }}
          title={t("changes.worktreeTitle")}
        >
          {st.worktrees.map((w) => (
            <option key={w.path} value={w.path}>
              {w.isMain ? t("changes.mainWorktree") : (w.path.split("/").pop() ?? w.path)} · {w.branch}
            </option>
          ))}
        </select>
      )}

      {/* 未推送 commit = Review 范围的另一半（列表只显示工作树改动）。仅在有未提交改动、
          Review 真会跑时才展示"included in Review"横幅；clean 时 Review 不可用，不再提（Ethan 2026-07-21） */}
      {!st.clean && (st.unpushed ?? 0) > 0 && (
        <div className="gf-unpushed">
          <div className="gf-unpushed-head">⬆ {t("changes.unpushedBanner", { count: st.unpushed! })}</div>
        </div>
      )}
      {st.clean ? (
        <div className="gf-clean">{t("changes.clean")}</div>
      ) : (
        <>
          <div className="gf-summary">
            {t("changes.summary", { count: st.files.length })} <em className="ga">+{totals.a}</em> <em className="gd">−{totals.d}</em>
          </div>
          <div className="gf-list" style={pendingWt !== null ? { opacity: 0.45, pointerEvents: "none" } : undefined}>
            {st.files.map((f) => (
              <FileRow key={f.path} f={f} on={selected === f.path} onPick={pickFile} onMenu={openMenu} />
            ))}
          </div>
        </>
      )}

      {hasFiles && (
        <div className="gf-diff">
          {!selected ? (
            <div className="gf-hint">{t("changes.hint")}</div>
          ) : diffShown ? (
            <Loading />
          ) : (
            <DiffView text={diff} />
          )}
        </div>
      )}

      {!demo && <div className="gf-footer">
        <button
          className="primary gf-review"
          disabled={engineBusy || nothingToReview || pendingWt !== null}
          title={engineBusy ? t("changes.reviewBusy") : nothingToReview ? t("changes.reviewEmpty") : t("changes.reviewHint")}
          onClick={() => void startReview()}
        >
          {t("changes.review")}
        </button>
      </div>}

      {menu && (
        <>
          <div className="gf-ctx-overlay" onMouseDown={() => setMenu(null)} onContextMenu={(e) => (e.preventDefault(), setMenu(null))} />
          <div
            className="gf-ctx"
            style={{ left: Math.min(menu.x, window.innerWidth - 200), top: Math.min(menu.y, window.innerHeight - 96) }}
          >
            {/* .gitignore 只对 untracked 生效——tracked 文件不给 ignore 入口（服务端同规则拒绝） */}
            {menu.file.untracked && (
              <div
                className="hp-row"
                onClick={() => {
                  setIgnoreFor(menu.file);
                  setMenu(null);
                }}
              >
                <span className="s">{t("changes.ignore")}</span>
              </div>
            )}
            <div className="hp-row preview-act danger" onClick={() => void discardFile(menu.file)}>
              <span className="s">{t("changes.discard")}</span>
            </div>
          </div>
        </>
      )}

      {ignoreFor && (
        <Modal onClose={() => setIgnoreFor(null)}>
          <div className="confirm-dialog gf-ignore">
            <div className="cd-title">{t("changes.ignoreTitle")}</div>
            <div className="cd-body">{t("changes.ignoreHint")}</div>
            <div className="gf-ignore-list">
              {ancestorDirs(ignoreFor.path).map((dir) => (
                <button key={dir} className="gf-ignore-opt" onClick={() => void ignorePick(dir, "dir")}>
                  {dir}/
                </button>
              ))}
              <button className="gf-ignore-opt file" onClick={() => void ignorePick(ignoreFor.path, "file")}>
                {ignoreFor.path}
              </button>
            </div>
            <div className="cd-actions">
              <button onClick={() => setIgnoreFor(null)}>{t("common.cancel")}</button>
            </div>
          </div>
        </Modal>
      )}
    </section>
  );
}

const FileRow = memo(function FileRow({
  f,
  on,
  onPick,
  onMenu,
}: {
  f: GitFileChange;
  on: boolean;
  onPick: (path: string) => void;
  onMenu: (f: GitFileChange, x: number, y: number) => void;
}) {
  const idx = f.path.lastIndexOf("/");
  const dir = idx >= 0 ? f.path.slice(0, idx + 1) : "";
  const base = idx >= 0 ? f.path.slice(idx + 1) : f.path;
  return (
    <div
      className={`gf-row ${on ? "on" : ""}`}
      onClick={() => void onPick(f.path)}
      onContextMenu={(e) => {
        e.preventDefault();
        onMenu(f, e.clientX, e.clientY);
      }}
      title={f.path}
    >
      <span className={`gf-st ${ST_CLS[f.status] ?? "m"}`}>{f.status}</span>
      <span className="gf-path">
        {dir && <span className="dir">{dir}</span>}
        {base}
      </span>
      <span className="gf-counts">
        {f.additions != null && f.additions > 0 && <em className="ga">+{f.additions}</em>}
        {f.deletions != null && f.deletions > 0 && <em className="gd">−{f.deletions}</em>}
        {f.additions == null && <em className="gb">{t("common.bin")}</em>}
      </span>
    </div>
  );
});
