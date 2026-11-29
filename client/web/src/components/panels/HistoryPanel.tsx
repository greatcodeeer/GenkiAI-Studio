import { useEffect, useRef, useState } from "react";
import { api, useConnectionStore } from "@genkiai-studio/shared";
import { WorkspaceDialog } from "../common/WorkspaceDialog.js";
import { DiffView } from "../common/DiffView.js";
import { Loading } from "../common/loading.js";
import { useHistory } from "../chat/HistoryPane.js";
import { t } from "../../i18n.js";

/** History is a list in Review; the full patch and project docs open on demand. */
export function HistoryPanel({ projectId }: { projectId: string }) {
  const { hist, branchLoading, viewBranch } = useHistory(projectId, true);
  const [patch, setPatch] = useState<{ title: string; text: string | null } | null>(null);
  const [docs, setDocs] = useState(false);
  const seq = useRef(0);
  const ready = useConnectionStore(s => s.ready);
  useEffect(() => () => { ++seq.current; }, []);
  useEffect(() => { if (!ready) { ++seq.current; setPatch(null); setDocs(false); } }, [ready]);
  const openCommit = async (hash: string, title: string) => {
    const id = ++seq.current;
    setPatch({ title, text: null });
    try {
      const result = await api.gitShow(projectId, hash);
      if (id === seq.current) setPatch({ title, text: result.diff });
    } catch {
      if (id === seq.current) setPatch({ title, text: t("chat.patchFailed") });
    }
  };
  return <section className="workspace-history">
    <div className="history-toolbar">
      <label title={t("chat.viewBranch")}><span>Branch</span><select aria-label={t("chat.viewBranch")} value={hist?.viewing ?? ""} disabled={!hist?.branches.length || !ready}
        onChange={event => { ++seq.current; setPatch(null); void viewBranch(event.target.value); }}>
        {!hist?.branches.length && <option value="">—</option>}
        {hist?.branches.map(branch => <option key={branch} value={branch}>{branch}</option>)}
      </select></label>
      <button className="ghost" aria-label="Project docs" title="Project docs" onClick={() => setDocs(true)} disabled={!ready}>
        <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><rect x="3" y="2" width="18" height="20" rx="5" /><path d="M7 7h8M7 12h3" /></svg>
      </button>
    </div>
    <div className="history-commits">
      {!hist || branchLoading ? <Loading className="pad" /> : !hist.branches.length ? <div className="q-empty">{t("chat.notGitRepo")}</div> : !hist.commits.length ? <div className="q-empty">{t("chat.noCommits")}</div> :
        hist.commits.map(commit => <button key={commit.hash} className="history-commit" disabled={!ready} onClick={() => void openCommit(commit.hash, commit.subject)}>
          <code>{commit.hash.slice(0, 7)}</code><span><strong>{commit.subject}</strong><small>{commit.when}</small></span>
        </button>)}
    </div>
    {patch && <WorkspaceDialog title={patch.title} wide onClose={() => { ++seq.current; setPatch(null); }}>
      <div className="workspace-document">{patch.text === null ? <Loading className="pad" /> : <DiffView text={patch.text} />}</div>
    </WorkspaceDialog>}
    {docs && <WorkspaceDialog title="Project docs" wide onClose={() => setDocs(false)}><ProjectDocs projectId={projectId} /></WorkspaceDialog>}
  </section>;
}

function ProjectDocs({ projectId }: { projectId: string }) {
  const [doc, setDoc] = useState("STATUS.md");
  const [result, setResult] = useState<{ doc: string; content: string } | null>(null);
  useEffect(() => {
    let alive = true;
    void api.doc(projectId, doc).then(value => { if (alive) setResult({ doc, content: value.content || `No ${doc} in this project yet.` }); })
      .catch(() => { if (alive) setResult({ doc, content: `Could not load ${doc}. Reopen to retry.` }); });
    return () => { alive = false; };
  }, [projectId, doc]);
  return <>
    <div className="workspace-review-tabs" role="tablist" aria-label="Project documents">{["STATUS.md", "PLAN.md", "VERIFY.md"].map(name =>
      <button key={name} role="tab" aria-selected={doc === name} className={doc === name ? "on" : ""} onClick={() => setDoc(name)}>{name.replace(".md", "")}</button>)}</div>
    <div className="workspace-document">{result?.doc === doc ? <pre>{result.content}</pre> : <Loading className="pad" />}</div>
  </>;
}
