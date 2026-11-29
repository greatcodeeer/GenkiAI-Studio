import { useEffect, useRef, useState } from "react";
import { api } from "@genkiai-studio/shared";
import type { GitCommitInfo } from "@genkiai-studio/shared";
import { DiffView } from "../common/DiffView.js";
import { Loading, useMinLoading } from "../common/loading.js";
import { t } from "../../i18n.js";

export interface HistState {
  branches: string[];
  /** 仓库真实所在分支（标绿参照） */
  current: string;
  /** 正在查看的分支（仅查看，不动仓库） */
  viewing: string;
  commits: GitCommitInfo[];
  hash: string | null;
}

/** 主区域「历史」视图的数据钩子 —— 状态放 ChatPane，头部按钮与正文共用。 */
export function useHistory(projectId: string | null, active: boolean) {
  const [hist, setHist] = useState<HistState | null>(null);
  const [branchLoading, setBranchLoading] = useState(false);
  const loadedFor = useRef<string | null>(null);
  const branchSeq = useRef(0);

  useEffect(() => {
    if (!active || !projectId) return;
    if (loadedFor.current === projectId && hist) return;
    loadedFor.current = projectId;
    ++branchSeq.current;
    setBranchLoading(false);
    setHist(null);
    let dead = false;
    void (async () => {
      const b = await api.gitBranches(projectId).catch(() => null);
      if (dead) return;
      if (!b) {
        setHist({ branches: [], current: "", viewing: "", commits: [], hash: null });
        return;
      }
      const commits = await api.gitLog(projectId, undefined, b.current).catch(() => []);
      if (dead) return;
      setHist({ branches: b.branches, current: b.current, viewing: b.current, commits, hash: commits[0]?.hash ?? null });
    })();
    return () => {
      dead = true;
      ++branchSeq.current;
      loadedFor.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, projectId]);

  // 切项目允许重载
  useEffect(() => {
    if (loadedFor.current !== projectId) setHist(null);
  }, [projectId]);

  /** 切换查看的分支（仅查看，不动仓库）。快速连切时旧请求后到只丢弃，不清最新一次的加载态。 */
  const viewBranch = async (branch: string) => {
    if (!projectId || !hist) return;
    const seq = ++branchSeq.current;
    setHist({ ...hist, viewing: branch, commits: [], hash: null });
    setBranchLoading(true);
    const commits = await api.gitLog(projectId, undefined, branch).catch(() => []);
    if (seq !== branchSeq.current) return;
    setBranchLoading(false);
    setHist((cur) => (cur && cur.viewing === branch ? { ...cur, commits, hash: commits[0]?.hash ?? null } : cur));
  };

  const viewCommit = (hash: string) => setHist((cur) => (cur ? { ...cur, hash } : cur));

  return { hist, branchLoading, viewBranch, viewCommit };
}

/** 主区域大屏 patch 展示。 */
export function HistoryPane({ projectId, hist, branchLoading = false }: { projectId: string; hist: HistState | null; branchLoading?: boolean }) {
  const [patch, setPatch] = useState("");
  const [loading, setLoading] = useState(false);
  const hash = hist?.hash ?? null;

  useEffect(() => {
    if (!hash) {
      setPatch("");
      return;
    }
    let dead = false;
    setLoading(true);
    void api
      .gitShow(projectId, hash)
      .then((r) => !dead && setPatch(r.diff))
      .catch(() => !dead && setPatch(t("chat.patchFailed")))
      .finally(() => !dead && setLoading(false));
    return () => {
      dead = true;
    };
  }, [projectId, hash]);

  const histLoading = useMinLoading(!hist);
  const patchLoading = useMinLoading(loading);
  // !hist 兜底必须保留：切项目瞬间 hist 被置空，而 min-loading 的翻转在下一帧
  if (histLoading || !hist) {
    return (
      <div className="history-pane center">
        <Loading text={t("chat.loadingHistory")} />
      </div>
    );
  }
  if (!hist.branches.length) return <div className="history-pane center"><div className="gf-hint">{t("chat.notGitRepo")}</div></div>;

  const cur = hist.commits.find((c) => c.hash === hash);
  return (
    <div className="history-pane">
      {cur && (
        <div className="hist-meta">
          <code>{cur.hash}</code>
          <b>{cur.subject}</b>
          <span className="spacer" />
          <span className="w">{hist.viewing} · {cur.when}</span>
        </div>
      )}
      <div className="hist-body">
        {branchLoading ? (
          <Loading text={t("chat.loadingHistory")} className="pad" />
        ) : patchLoading ? (
          <Loading text={t("chat.loadingPatch")} className="pad" />
        ) : !hash ? (
          <div className="gf-hint">{t("chat.selectCommit")}</div>
        ) : (
          <DiffView text={patch} />
        )}
      </div>
    </div>
  );
}
