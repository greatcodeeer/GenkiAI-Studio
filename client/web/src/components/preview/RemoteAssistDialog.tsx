import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api, ApiError, confirmDialog, REMOTE_HOST_LIMIT, REMOTE_LABEL_MAX, remoteHostTitle, useActiveProjectStore, useAuthStore, useToastStore } from "@genkiai-studio/shared";
import type { RemoteArtifactInfo, RemoteBlockedMachine, RemoteHostInfo, RemoteJobInfo, RemoteJobState, RemotePairIssue } from "@genkiai-studio/shared";
import { WorkspaceDialog } from "../common/WorkspaceDialog.js";
import { timeShort } from "../common/ui.js";
import { t, type I18nKey } from "../../i18n.js";

/**
 * Remote Instance · 主机控制面板（research/remote-assist-plan-2026-10-12.md §6）：地球菜单的「Remote Instance」打开「全部主机」页签，
 * 菜单里的主机行打开那台的页签。页签 = 全部主机（n/6）· 每台一个 · 「＋ Create」（选 Windows / Linux / macOS、起备注名、点 Create ⇒
 * 主机当场进表、占一个名额、状态「等待连接」，跳到它的页签给安装命令）。
 * 人人（Ethan 2026-10-13 组员也能创建）：创建与待接入主机的安装命令 / 换码、主机与作业的状态、每台主机自己的急停（那台的页签里；全部主机卡片上有任务在跑时也有）；
 * owner 另有改名 / 截屏 / 删除、作业输出（进度行与日志）、收回信任（Untrust）、被永久拒绝的机器表（Create 页签底部，Unblock）。
 * 权限以服务端为准（非 owner 打这几条一律 403 owner_only）—— 这里只是不画、也不打那几个端点。
 * 重新接入批准（Ethan 2026-10-13）：机器开机后第一次连上来 ⇒ 琥珀点「asks to reconnect」，那台的页签说「在聊天里等批准」+ 机器密钥；
 * 决定只在聊天卡上做（Allow / Trust this machine / Deny / Permanently deny），面板不另放按钮。新字段全是可选的，老服务端没有就照旧。
 */

/** 线上值就是 Go 的 GOOS：macOS = `darwin`。 */
export type RemoteOs = "windows" | "linux" | "darwin";
export type RemoteArch = "amd64" | "arm64";
/** 面板停在哪个页签：全部主机 / 创建 / 某台主机。 */
export type RemoteView = "all" | "create" | `host:${string}`;
export const remoteHostView = (hostId: string): RemoteView => `host:${hostId}`;
type Target = keyof RemotePairIssue["commands"];

const targetOf = (os: RemoteOs, arch: RemoteArch): Target =>
  os === "windows" ? "windows" : os === "darwin" ? (arch === "amd64" ? "darwinAmd64" : "darwinArm64") : arch === "arm64" ? "linuxArm64" : "linuxAmd64";
/** 换系统时架构回到那个系统的缺省：macOS = arm64（Apple silicon），其余 = amd64。 */
export const remoteDefaultArch = (os: RemoteOs): RemoteArch => (os === "darwin" ? "arm64" : "amd64");
/** 要选架构的系统（Windows 只有 x64）。 */
const hasArch = (os: RemoteOs): boolean => os === "linux" || os === "darwin";
const OS_LABEL: Record<RemoteOs, I18nKey> = { windows: "remote.create.windows", linux: "remote.create.linux", darwin: "remote.create.darwin" };
const archLabel = (os: RemoteOs, arch: RemoteArch): I18nKey =>
  os === "darwin" ? (arch === "amd64" ? "remote.install.darwinAmd64" : "remote.install.darwinArm64") : arch === "arm64" ? "remote.install.arm64" : "remote.install.amd64";
const isRemoteOs = (os: string): os is RemoteOs => os === "windows" || os === "linux" || os === "darwin";
/**
 * 手里的配对码 + Create 时选的系统与架构（只在这一端记）。不认 darwin 的老服务端给这台记空系统，
 * 广播一到垫上的那台就被换掉 ⇒ 待接入页签按这里记的系统显示，不退回 Windows 的命令。
 */
export type RemoteHeldCode = RemotePairIssue & { asked?: { os: RemoteOs; arch: RemoteArch } };

const ACTIVE: ReadonlySet<RemoteJobState> = new Set<RemoteJobState>(["queued", "sent", "running"]);
/** 还没到终态（queued / sent / running）：日志要接着拉、Stop / Kill 要亮。 */
export const remoteJobActive = (state: RemoteJobState): boolean => ACTIVE.has(state);

const STATE_KEY: Record<RemoteJobState, I18nKey> = {
  queued: "remote.state.queued",
  sent: "remote.state.sent",
  running: "remote.state.running",
  done: "remote.state.done",
  failed: "remote.state.failed",
  killed: "remote.state.killed",
  timeout: "remote.state.timeout",
  lost: "remote.state.lost",
};
/** 徽标色档：跑着 / 等着 / 成了 / 坏了（failed · killed · timeout · lost 同一档）。 */
export const remoteStateTone = (state: RemoteJobState): "run" | "wait" | "ok" | "bad" =>
  state === "running" ? "run" : state === "queued" || state === "sent" ? "wait" : state === "done" ? "ok" : "bad";

/** 主机的状态点：等批准重新接入 = 琥珀（ask，要人决定，压过在线），在线 = 绿（on），等待连接 = 蓝（wait），离线 = 灰（地球菜单的主机行同用）。 */
export const remoteDotClass = (host: Pick<RemoteHostInfo, "online" | "pending" | "awaiting">): string =>
  `remote-dot${host.awaiting ? " ask" : host.online ? " on" : host.pending ? " wait" : ""}`;

export function remoteAgo(ts: number, now: number): string {
  const s = Math.max(0, Math.floor((now - ts) / 1000));
  if (s < 5) return t("remote.ago.now");
  if (s < 60) return t("remote.ago.seconds", { n: s });
  if (s < 3600) return t("remote.ago.minutes", { n: Math.floor(s / 60) });
  if (s < 86400) return t("remote.ago.hours", { n: Math.floor(s / 3600) });
  return t("remote.ago.days", { n: Math.floor(s / 86400) });
}

/** 作业用时：没开跑 ⇒ —；跑着的按 now 走。 */
export function remoteSpan(job: Pick<RemoteJobInfo, "startedAt" | "endedAt">, now: number): string {
  if (job.startedAt === null) return "—";
  const s = Math.max(0, Math.floor(((job.endedAt ?? now) - job.startedAt) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
}

/** 在线 / 离线（多久前见过 / 从没见过）/ 等待连接 / 等批准重新接入（多久前开始问的；已接入的那条连接还在 ⇒ 前面带 online）。 */
export function remotePresence(host: Pick<RemoteHostInfo, "online" | "lastSeenAt" | "pending" | "awaiting">, now: number): string {
  if (host.pending) return t("remote.hosts.waiting");
  if (host.awaiting) {
    const asking = t("remote.hosts.asking", { ago: remoteAgo(host.awaiting.since, now) });
    return host.online ? `${t("remote.hosts.online")} · ${asking}` : asking;
  }
  if (host.online) return t("remote.hosts.online");
  return `${t("remote.hosts.offline")} · ${host.lastSeenAt === null ? t("remote.hosts.neverSeen") : t("remote.hosts.lastSeen", { ago: remoteAgo(host.lastSeenAt, now) })}`;
}

/**
 * 一台主机的一行状态（地球菜单的主机行与「全部主机」卡片共用）：等待连接 ⇒ 就这一句；有没终态的作业 ⇒ 最新那条「标题 · 状态 用时」（还有别的 ⇒ +n）；
 * 没有 ⇒ 在线 · 空闲。离线的前面总带「离线 · 多久前见过」，等批准的前面总带「asks to reconnect · 多久前」（作业照离线排着）。只用广播里有的字段：输出（lastLine）不在这里。
 */
export function remoteHostStatus(host: RemoteHostInfo, now: number): string {
  if (host.pending) return remotePresence(host, now);
  const active = host.jobs.filter((j) => remoteJobActive(j.state));
  const job = active[0];
  const live = host.online && !host.awaiting;
  if (!job) return live ? `${t("remote.hosts.online")} · ${t("remote.hosts.idle")}` : remotePresence(host, now);
  const head = `${job.title || job.id} · ${t(STATE_KEY[job.state])}${job.startedAt !== null ? ` ${remoteSpan(job, now)}` : ""}`;
  const more = active.length > 1 ? ` · ${t("remote.hosts.more", { n: active.length - 1 })}` : "";
  return live ? `${head}${more}` : `${remotePresence(host, now)} · ${head}${more}`;
}

/** 手里有码的那几台里，已经不等了的：连上了（不再 pending）或不在表里了（被删）。 */
export const remoteSettledHosts = (coded: readonly string[], hosts: RemoteHostInfo[]): string[] =>
  coded.filter((id) => !hosts.some((h) => h.id === id && h.pending));

/** 备注名的近似规范形（服务端 normalizeLabel 为准）：查重用，不区分大小写。 */
const labelKey = (raw: string): string => raw.normalize("NFC").replace(/\s+/gu, " ").trim().toLowerCase();

const sizeLabel = (n: number): string => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / (1024 * 1024)).toFixed(1)} MB`);
const messageOf = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));
const labelErrorOf = (cause: unknown): string => (cause instanceof ApiError && cause.code === "label_taken" ? t("remote.label.taken") : messageOf(cause));
const EMPTY_HOSTS: RemoteHostInfo[] = [];

/** 秒针：`on` 为假时停（地球菜单只在打开时走）。 */
export function useNow(ms: number, on = true): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), ms);
    return () => window.clearInterval(timer);
  }, [ms, on]);
  return now;
}

export function RemoteAssistDialog({ projectId, view: requested, onView, onClose }: {
  projectId: string;
  /** 受控：地球菜单与页签都改它。 */
  view: RemoteView;
  onView: (view: RemoteView) => void;
  onClose: () => void;
}) {
  const owner = useAuthStore((s) => !!s.user?.spaceAdmin);
  // 主机表的唯一实时源是 `remoteAssist` 帧 / 快照；换房那一刻 store 里可能还是上一间的 ⇒ 只认本项目
  const storeHosts = useActiveProjectStore((s) => (s.projectId === projectId ? s.remoteHosts : EMPTY_HOSTS));
  const push = useToastStore((s) => s.push);
  const [os, setOs] = useState<RemoteOs>("windows");
  const [arch, setArch] = useState<RemoteArch>("amd64");
  const [label, setLabel] = useState("");
  /** 签到手的配对码，按待接入主机记（码只在签的那一下给得出来）。 */
  const [codes, setCodes] = useState<Record<string, RemoteHeldCode>>({});
  /** 老服务端的码不绑主机（回包没有 hostId）⇒ 命令留在 Create 页签里。 */
  const [legacy, setLegacy] = useState<RemotePairIssue | null>(null);
  /** 正在签码：`"create"` / `"legacy"` / 那台主机的 id。 */
  const [issuing, setIssuing] = useState<string | null>(null);
  const [issueError, setIssueError] = useState<{ at: string; text: string } | null>(null);
  /** 刚建的那台：主机表的帧（300 ms 合并）到之前先按回包垫上，页签不闪回全部主机。 */
  const [awaiting, setAwaiting] = useState<RemoteHostInfo | null>(null);
  const [fallback, setFallback] = useState<{ basis: RemoteHostInfo[]; hosts: RemoteHostInfo[] } | null>(null);
  const [hostsError, setHostsError] = useState<string | null>(null);
  const [busyHost, setBusyHost] = useState<string | null>(null);
  const [openJob, setOpenJob] = useState<{ id: string; hostId: string; seed: RemoteJobInfo | null } | null>(null);
  const now = useNow(1000);
  const mounted = useRef(false);
  /** 每个去处（`"create"` / `"legacy"` / 主机 id）各记各的请求序号：在别的页签换码不会吞掉还没回来的 Create。 */
  const issueSeq = useRef<Record<string, number>>({});
  const hostsAsked = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  // store 空着（快照还没带上 / 老服务端）⇒ 打开时拉一次；之后 store 一换（来了帧）就以 store 为准
  useEffect(() => {
    if (hostsAsked.current || storeHosts.length) return;
    hostsAsked.current = true;
    const basis = storeHosts;
    api.getRemoteHosts(projectId)
      .then((value) => { if (mounted.current) setFallback({ basis, hosts: value.hosts }); })
      .catch((cause) => { if (mounted.current) setHostsError(messageOf(cause)); });
  }, [projectId, storeHosts]);
  const baseHosts = fallback && fallback.basis === storeHosts ? fallback.hosts : storeHosts;
  const hostsKnown = storeHosts.length > 0 || fallback !== null;
  const listed = useMemo(() => (awaiting && !baseHosts.some((h) => h.id === awaiting.id) ? [...baseHosts, awaiting] : baseHosts), [baseHosts, awaiting]);
  useEffect(() => { if (awaiting && baseHosts.some((h) => h.id === awaiting.id)) setAwaiting(null); }, [awaiting, baseHosts]);

  // owner · 进度行（lastLine）属于输出：广播与进房快照不带（成员也在房里）⇒ 主机表一变就去主人的 `/hosts` 补一份，至多每 2 s 一次
  const [lines, setLines] = useState<Record<string, string>>({});
  const linePull = useRef({ busy: false, dirty: false, last: 0, timer: 0 });
  const pullLines = useCallback(() => {
    const s = linePull.current;
    if (!mounted.current) return;
    if (s.busy) { s.dirty = true; return; }
    const wait = s.last + 2000 - Date.now();
    if (wait > 0) {
      if (!s.timer) s.timer = window.setTimeout(() => { s.timer = 0; pullLines(); }, wait);
      return;
    }
    s.busy = true;
    s.last = Date.now();
    api.getRemoteHosts(projectId)
      .then((value) => {
        if (!mounted.current) return;
        const next: Record<string, string> = {};
        for (const h of value.hosts) for (const j of h.jobs) if (j.lastLine) next[j.id] = j.lastLine;
        setLines(next);
      })
      .catch(() => { /* 进度行只是锦上添花：拉不到就不显示 */ })
      .finally(() => {
        s.busy = false;
        if (s.dirty) { s.dirty = false; pullLines(); }
      });
  }, [projectId]);
  useEffect(() => { if (owner) pullLines(); }, [owner, storeHosts, pullLines]);
  useEffect(() => () => window.clearTimeout(linePull.current.timer), []);
  const hosts = useMemo(
    () => (owner ? listed.map((h) => ({ ...h, jobs: h.jobs.map((j) => (lines[j.id] ? { ...j, lastLine: lines[j.id] } : j)) })) : listed),
    [owner, listed, lines],
  );
  const limit = REMOTE_HOST_LIMIT;
  /** 主机表里有哪几台：永久拒绝会删掉那台 ⇒ 这一串一变，owner 的「Blocked machines」重拉一次。 */
  const hostIds = hosts.map((h) => h.id).join(",");

  // 页签：那台被删了 / 不在了 ⇒ 回全部主机（主机表还没到手时先等）
  const wantHost = requested.startsWith("host:") ? requested.slice(5) : null;
  const viewHost = wantHost ? hosts.find((h) => h.id === wantHost) ?? null : null;
  const view: RemoteView = wantHost ? (viewHost || !hostsKnown ? requested : "all") : requested;
  const go = (next: RemoteView) => { setOpenJob(null); onView(next); };

  // 手里有码的那台连上了 ⇒ 提示一下、丢掉用过的码；那台被删了 ⇒ 码也丢掉
  useEffect(() => {
    const done = remoteSettledHosts(Object.keys(codes), hosts);
    if (!done.length) return;
    for (const id of done) {
      const host = hosts.find((h) => h.id === id);
      if (host) push({ tone: "success", text: t("remote.create.joined", { name: remoteHostTitle(host) }) });
    }
    setCodes((prev) => {
      const next = { ...prev };
      for (const id of done) delete next[id];
      return next;
    });
  }, [hosts, codes, push]);

  /** 开始签一枚码：同一去处后发的盖掉先发的；回 `current()` = 这一发还算数。 */
  const beginIssue = (key: string) => {
    const seq = (issueSeq.current[key] ?? 0) + 1;
    issueSeq.current[key] = seq;
    setIssuing(key);
    setIssueError(null);
    return () => mounted.current && issueSeq.current[key] === seq;
  };
  const endIssue = (key: string) => setIssuing((cur) => (cur === key ? null : cur));
  /** 点 Create（Ethan 2026-10-12）：主机当场进表、占一个名额，跳到它的页签看安装命令；名字随它走，机器接入后就叫它。 */
  const createHost = () => {
    const current = beginIssue("create");
    const pick = { os, arch: hasArch(os) ? arch : ("amd64" as const) };
    api.issueRemotePairCode(projectId, { label, os: pick.os, ...(hasArch(pick.os) ? { arch: pick.arch } : {}) })
      .then((value) => {
        if (!current()) return;
        const hostId = value.hostId;
        if (!hostId) { setLegacy(value); return; }
        setLabel("");
        setCodes((prev) => ({ ...prev, [hostId]: { ...value, asked: pick } }));
        setAwaiting({ id: hostId, label: value.label ?? "", name: "", os: pick.os, arch: pick.arch, user: "", version: "", online: false, lastSeenAt: null, enrolledAt: Date.now(), jobs: [], pending: true });
        go(remoteHostView(hostId));
      })
      .catch((cause) => { if (current()) setIssueError({ at: "create", text: labelErrorOf(cause) }); })
      .finally(() => { if (current()) endIssue("create"); });
  };
  /** 给待接入的那台换一枚新码（旧码作废）；老服务端的不绑主机的码 ⇒ 再签一枚。 */
  const newCode = (hostId: string | null) => {
    const key = hostId ?? "legacy";
    const current = beginIssue(key);
    api.issueRemotePairCode(projectId, hostId ? { hostId } : { label: legacy?.label ?? "" })
      .then((value) => {
        if (!current()) return;
        // 换码不丢 Create 时选的系统
        if (hostId) setCodes((prev) => { const asked = prev[hostId]?.asked; return { ...prev, [hostId]: asked ? { ...value, asked } : value }; });
        else setLegacy(value);
      })
      .catch((cause) => { if (current()) setIssueError({ at: hostId ?? "create", text: messageOf(cause) }); })
      .finally(() => { if (current()) endIssue(key); });
  };
  const startOver = () => {
    for (const key of ["create", "legacy"]) issueSeq.current[key] = (issueSeq.current[key] ?? 0) + 1;
    setLegacy(null);
    setIssuing(null);
    setIssueError(null);
  };

  const shoot = async (host: RemoteHostInfo) => {
    if (busyHost) return;
    setBusyHost(host.id);
    try {
      const { job } = await api.remoteScreenshot(projectId, host.id);
      if (mounted.current) setOpenJob({ id: job.id, hostId: host.id, seed: job });
    } catch (cause) {
      if (mounted.current) push({ tone: "error", text: t("remote.hosts.shotFailed", { err: messageOf(cause) }) });
    } finally {
      if (mounted.current) setBusyHost(null);
    }
  };
  const remove = async (host: RemoteHostInfo) => {
    const name = remoteHostTitle(host);
    const ok = await confirmDialog({
      title: t("remote.hosts.deleteTitle", { name }),
      body: t(host.pending ? "remote.hosts.deletePendingBody" : "remote.hosts.deleteBody"),
      confirmLabel: t("remote.hosts.delete"),
      danger: true,
    });
    if (!ok) return;
    try {
      await api.revokeRemoteHost(projectId, host.id);
      if (mounted.current) setAwaiting((a) => (a?.id === host.id ? null : a));
      push({ tone: "success", text: t("remote.hosts.deleted", { name }) });
    } catch (cause) {
      push({ tone: "error", text: t("remote.hosts.deleteFailed", { err: messageOf(cause) }) });
    }
  };

  let body;
  if (view === "create") {
    const taken = !legacy && !!labelKey(label) && hosts.some((h) => !!h.label && labelKey(h.label) === labelKey(label));
    body = <>
      <RemoteCreateSection legacy={legacy} issuing={issuing} error={issueError?.at === "create" ? issueError.text : null} os={os} arch={arch} label={label} taken={taken}
        onOs={(next) => { if (next !== os) setArch(remoteDefaultArch(next)); setOs(next); }} onArch={setArch} onLabel={setLabel} onCreate={createHost} onNewCode={() => newCode(null)} onStartOver={startOver}
        used={hosts.length} limit={limit} ready={hostsKnown} now={now} />
      {owner && <RemoteBlockedSection projectId={projectId} hostIds={hostIds} now={now} />}
    </>;
  } else if (wantHost && view !== "all") {
    if (!viewHost) body = <p className="remote-muted">{hostsError ? t("remote.hosts.loadFailed", { err: hostsError }) : t("remote.hosts.loading")}</p>;
    else if (openJob && owner && !viewHost.pending && openJob.hostId === viewHost.id) {
      const live = viewHost.jobs.find((j) => j.id === openJob.id) ?? null;
      body = <RemoteJobView projectId={projectId} jobId={openJob.id} job={live ?? openJob.seed} backLabel={remoteHostTitle(viewHost)} now={now} onBack={() => setOpenJob(null)}
        estop={<RemoteEstop projectId={projectId} host={viewHost} />} />;
    } else {
      body = <RemoteHostDetail key={viewHost.id} projectId={projectId} host={viewHost} hosts={hosts} owner={owner} now={now} busy={busyHost}
        onOpenJob={(job) => setOpenJob({ id: job.id, hostId: viewHost.id, seed: job })} onShot={(host) => void shoot(host)} onDelete={(host) => void remove(host)}
        code={codes[viewHost.id] ?? null} issuing={issuing === viewHost.id} issueError={issueError?.at === viewHost.id ? issueError.text : null} onNewCode={() => newCode(viewHost.id)} />;
    }
  } else {
    body = <RemoteOverview projectId={projectId} hosts={hosts} owner={owner} now={now} loading={!hostsKnown && !hostsError} error={hostsError}
      onOpenHost={(host) => go(remoteHostView(host.id))} onCreate={() => go("create")} />;
  }

  return <WorkspaceDialog title={t("remote.title")} onClose={onClose}>
    <div className="remote-tabbar" role="tablist" aria-label={t("remote.tabs.label")}>
      <button type="button" role="tab" aria-selected={view === "all"} className={view === "all" ? "on" : ""} data-testid="remote-tab-all" onClick={() => go("all")}>
        {t("remote.tabs.all", { used: hosts.length, limit })}
      </button>
      {hosts.map((host) => {
        const tab = remoteHostView(host.id);
        return <button key={host.id} type="button" role="tab" aria-selected={view === tab} className={view === tab ? "on" : ""} title={remoteHostStatus(host, now)} data-testid={`remote-tab-host-${host.id}`} onClick={() => go(tab)}>
          <span className={remoteDotClass(host)} aria-hidden="true" />
          <span className="remote-tab-name">{remoteHostTitle(host)}</span>
        </button>;
      })}
      <button type="button" role="tab" aria-selected={view === "create"} className={`remote-tab-create${view === "create" ? " on" : ""}`} data-testid="remote-tab-create" onClick={() => go("create")}>
        {t("remote.tabs.create")}
      </button>
    </div>
    <div className="remote-assist" data-testid="remote-assist" data-view={view}>{body}</div>
  </WorkspaceDialog>;
}

/**
 * 一台主机的急停（Ethan 2026-10-12：按主机分开）：停这台上没结束的任务，之后 10 秒内这台不接新任务；AI 这一轮照跑、别的主机不动。
 * 一按就发、不再确认，成员也能按；按完面板不收，看得到作业停下来。compact = 全部主机卡片上的小号。
 */
export function RemoteEstop({ projectId, host, compact, onStart, onDone }: { projectId: string; host: RemoteHostInfo; compact?: boolean; onStart?: () => void; onDone?: () => void }) {
  const push = useToastStore((s) => s.push);
  const [stopping, setStopping] = useState(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const name = remoteHostTitle(host);
  const stop = async () => {
    if (stopping) return;
    setStopping(true);
    onStart?.();
    try {
      const r = await api.emergencyStop(projectId, host.id);
      const done = r.jobs ? t("remote.estopJobs", { name, n: r.jobs }) : t("remote.estopNothing", { name });
      push({ tone: r.jobs ? "success" : "info", text: r.pending ? `${done} · ${t("remote.estopPending", { n: r.pending })}` : done });
    } catch (cause) {
      push({ tone: "error", text: t("remote.estopFailed", { err: messageOf(cause) }) });
    } finally {
      if (mounted.current) setStopping(false);
      onDone?.();
    }
  };
  return <button type="button" className={`remote-estop${compact ? " compact" : ""}`} disabled={stopping} aria-busy={stopping} title={t("remote.estopHint", { name })}
    aria-label={compact ? t("remote.estopOn", { name }) : undefined} data-testid={`remote-estop-${host.id}`} onClick={() => void stop()}>
    {stopping ? t("remote.estopBusy") : t(compact ? "remote.estopShort" : "remote.estop")}
  </button>;
}

/** owner · 收回「Trust this machine」（Trusted 标签旁边）：这台机器下次开机又要项目里有人在聊天卡上批准。一按就发、不确认 —— 不断开、不删东西，
 *  想再信任就在下次的卡上点 Trust this machine。帧到了 Trusted 标签自己消失。 */
function RemoteUntrust({ projectId, host }: { projectId: string; host: RemoteHostInfo }) {
  const push = useToastStore((s) => s.push);
  const [busy, setBusy] = useState(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const untrust = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await api.untrustRemoteHost(projectId, host.id);
      push({ tone: "success", text: t("remote.trust.untrusted", { name: remoteHostTitle(host) }) });
    } catch (cause) {
      push({ tone: "error", text: t("remote.trust.untrustFailed", { err: messageOf(cause) }) });
    } finally {
      if (mounted.current) setBusy(false);
    }
  };
  return <button type="button" disabled={busy} aria-busy={busy} title={t("remote.trust.untrustHint")} data-testid="remote-untrust" onClick={() => void untrust()}>
    {t("remote.trust.untrust")}
  </button>;
}

/** 「全部主机」：每台一张卡（点开 ⇒ 那台的页签）—— 状态点、名字、主机名 / 系统、一行状态；owner 多一行输出末行；有任务在跑 ⇒ 卡边上带这台的急停。 */
export function RemoteOverview({ projectId, hosts, owner, now, loading, error, onOpenHost, onCreate }: {
  projectId: string;
  hosts: RemoteHostInfo[];
  owner: boolean;
  now: number;
  loading: boolean;
  error: string | null;
  onOpenHost: (host: RemoteHostInfo) => void;
  onCreate: () => void;
}) {
  return <section className="remote-section remote-overview" aria-label={t("remote.tabs.allLabel")}>
    {hosts.length === 0 && (error
      ? <p className="workspace-error" role="alert">{t("remote.hosts.loadFailed", { err: error })}</p>
      : <p className="remote-muted" data-testid="remote-hosts-empty">{loading ? t("remote.hosts.loading") : t("remote.hosts.empty")}</p>)}
    {hosts.length === 0 && !loading && !error && <button type="button" className="primary remote-create-first" data-testid="remote-create-first" onClick={onCreate}>{t("remote.hosts.createFirst")}</button>}
    {hosts.map((host) => {
      const last = owner ? host.jobs.find((j) => remoteJobActive(j.state) && j.lastLine)?.lastLine : undefined;
      const busy = host.jobs.some((j) => remoteJobActive(j.state));
      return <div key={host.id} className="remote-card-row">
        <button type="button" className="remote-card" data-host={host.id} data-testid={`remote-card-${host.id}`} onClick={() => onOpenHost(host)}>
          <span className="remote-card-head">
            <span className={remoteDotClass(host)} aria-hidden="true" />
            <strong>{remoteHostTitle(host)}</strong>
            <small>{host.label && host.name ? `${host.name} · ` : ""}{host.os}{host.arch ? `/${host.arch}` : ""}</small>
          </span>
          <span className={`remote-card-status${host.pending ? " wait" : host.awaiting ? " ask" : ""}`}>{remoteHostStatus(host, now)}</span>
          {last && <span className="remote-job-last">{last}</span>}
        </button>
        {busy && <RemoteEstop projectId={projectId} host={host} compact />}
      </div>;
    })}
  </section>;
}

function StateBadge({ job }: { job: RemoteJobInfo }) {
  const tone = remoteStateTone(job.state);
  const exit = job.exit !== null && job.state !== "running" && job.state !== "queued" && job.state !== "sent" ? ` ${job.exit}` : "";
  return <span className={`remote-badge remote-badge--${tone}`} data-state={job.state}>{t(STATE_KEY[job.state])}{exit}</span>;
}

/**
 * 一台主机的页签：名字（owner 可就地改名）、状态、这台的急停（已接入的；人人可按）、owner 的 Screenshot（已接入的）/ Rename / Delete；
 * 名字下的标签：Trusted（owner 旁边一颗 Untrust）、Update genkiai-assist（老程序）；
 * 等待连接 ⇒ 安装命令（RemotePendingSection）；已接入 ⇒ 等批准时先说「在聊天里等批准」+ 机器密钥（换了密钥标红）、主机名 / 系统 / 用户 / 版本 / 配对时间 / 机器密钥、
 * 老程序的更新命令、离线时「怎么再启动」（等批准的不算离线：它连着，只是还没放进来）、作业（owner 点开看输出）。
 */
export function RemoteHostDetail({ projectId, host, hosts, owner, now, busy, onOpenJob, onShot, onDelete, code, issuing, issueError, onNewCode }: {
  projectId: string;
  host: RemoteHostInfo;
  hosts: RemoteHostInfo[];
  owner: boolean;
  now: number;
  busy: string | null;
  onOpenJob: (job: RemoteJobInfo) => void;
  onShot: (host: RemoteHostInfo) => void;
  onDelete: (host: RemoteHostInfo) => void;
  /** 这台待接入主机手里有的配对码。 */
  code: RemoteHeldCode | null;
  issuing: boolean;
  issueError: string | null;
  onNewCode: () => void;
}) {
  const push = useToastStore((s) => s.push);
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const taken = draft !== null && !!labelKey(draft) && hosts.some((h) => h.id !== host.id && !!h.label && labelKey(h.label) === labelKey(draft));
  const save = async () => {
    if (draft === null || saving || taken) return;
    setSaving(true);
    setRenameError(null);
    try {
      const r = await api.renameRemoteHost(projectId, host.id, draft);
      if (!mounted.current) return;
      setDraft(null);
      push({ tone: "success", text: t("remote.label.renamed", { name: remoteHostTitle(r.host) }) });
    } catch (cause) {
      if (mounted.current) setRenameError(labelErrorOf(cause));
    } finally {
      if (mounted.current) setSaving(false);
    }
  };
  return <section className="remote-section remote-host-detail" data-host={host.id} data-testid="remote-host-detail">
    <div className="remote-host-row">
      <span className={remoteDotClass(host)} aria-hidden="true" />
      {draft === null
        ? <div className="remote-host-main">
            <strong>{remoteHostTitle(host)}</strong>
            <small className={host.awaiting ? "ask" : host.online ? "remote-online" : host.pending ? "wait" : "remote-offline"}>{remotePresence(host, now)}</small>
            {(host.trusted || host.outdated) && <span className="remote-host-tags">
              {host.trusted && <span className="remote-tag remote-tag--ok" title={t("remote.trust.tagHint")} data-testid="remote-trusted">{t("remote.trust.tag")}</span>}
              {host.trusted && owner && <RemoteUntrust projectId={projectId} host={host} />}
              {host.outdated && <span className="remote-tag remote-tag--warn" data-testid="remote-outdated">{t("remote.update.title")}</span>}
            </span>}
          </div>
        : <form className="remote-rename" onSubmit={(event) => { event.preventDefault(); void save(); }}>
            <input value={draft} maxLength={REMOTE_LABEL_MAX} autoFocus aria-label={t("remote.label.name")} placeholder={host.name || t("remote.create.labelPlaceholder")} data-testid="remote-rename-input"
              onChange={(event) => { setDraft(event.target.value); setRenameError(null); }} />
            <button type="submit" className="primary" disabled={saving || taken} data-testid="remote-rename-save">{t("common.save")}</button>
            <button type="button" disabled={saving} data-testid="remote-rename-cancel" onClick={() => { setDraft(null); setRenameError(null); }}>{t("common.cancel")}</button>
          </form>}
      {owner && draft === null && <div className="remote-host-actions">
        {!host.pending && <button type="button" disabled={!!busy} aria-busy={busy === host.id} data-testid="remote-shot" onClick={() => onShot(host)}>{t("remote.hosts.screenshot")}</button>}
        <button type="button" data-testid="remote-rename" onClick={() => setDraft(host.label ?? "")}>{t("remote.label.rename")}</button>
        <button type="button" className="danger-btn" data-testid="remote-delete" onClick={() => onDelete(host)}>{t("remote.hosts.delete")}</button>
      </div>}
      {!host.pending && draft === null && <RemoteEstop projectId={projectId} host={host} />}
    </div>
    {draft !== null && <p className={taken || renameError ? "remote-warn" : "remote-muted"} role={taken || renameError ? "alert" : undefined}>
      {taken ? t("remote.label.taken") : renameError ? t("remote.label.renameFailed", { err: renameError }) : t("remote.label.hint")}
    </p>}
    {host.pending ? <RemotePendingSection host={host} code={code} issuing={issuing} error={issueError} onNewCode={onNewCode} now={now} /> : <>
      {/* 决定在聊天卡上做（Ethan 2026-10-13）：这里只说在等、给出机器密钥让人对着卡核一眼 */}
      {host.awaiting && <div className="remote-notice remote-await" role="status" data-testid="remote-awaiting">
        <strong>{t("remote.await.title")}</strong>
        <p>{t("remote.await.body")}</p>
        {host.fingerprint && <p>{t("remote.host.key")} <code data-testid="remote-awaiting-key">{host.fingerprint}</code></p>}
        {host.awaiting.keyChanged && <p className="remote-await-changed" role="alert" data-testid="remote-key-changed">{t("remote.await.keyChanged")}</p>}
      </div>}
      <dl className="remote-facts">
        <dt>{t("remote.host.hostname")}</dt><dd>{host.name || "—"}</dd>
        <dt>{t("remote.host.system")}</dt><dd>{host.os}/{host.arch}</dd>
        <dt>{t("remote.host.user")}</dt><dd>{host.user || "—"}</dd>
        <dt>{t("remote.host.version")}</dt><dd>{host.version || "—"}</dd>
        <dt>{t("remote.host.paired")}</dt><dd>{remoteAgo(host.enrolledAt, now)}</dd>
        {host.fingerprint && !host.awaiting && <><dt>{t("remote.host.key")}</dt><dd><code data-testid="remote-key">{host.fingerprint}</code></dd></>}
      </dl>
      {/* 老程序（hello 不带机器密钥）：照常可用，但重启后不会来要批准 ⇒ 给更新命令（保留配对、更新完就用它启动，离线时也就顺带启动了） */}
      {host.outdated && host.commands && <>
        <h3>{t("remote.update.title")}</h3>
        <p className="remote-lead">{t("remote.update.lead")}</p>
        <RemoteCommandCopy command={host.commands.update} id="remote-update" />
      </>}
      {!host.online && !host.awaiting && !host.outdated && <RemoteStartAgain host={host} />}
      <h3>{t("remote.host.jobs")}</h3>
      {host.jobs.length === 0 && <p className="remote-muted">{t("remote.host.noJobs")}</p>}
      {!owner && host.jobs.length > 0 && <p className="remote-muted">{t("remote.hosts.ownerOnlyLogs")}</p>}
      {host.jobs.length > 0 && <ul className="remote-jobs">
        {host.jobs.map((job) => {
          const line = <>
            <span className="remote-job-line">
              <span className="remote-job-title">{job.title || job.id}</span>
              <StateBadge job={job} />
              <span className="remote-job-span">{remoteSpan(job, now)}</span>
            </span>
            {owner && job.lastLine && <span className="remote-job-last">{job.lastLine}</span>}
          </>;
          return <li key={job.id} data-job={job.id}>
            {owner
              ? <button type="button" className="remote-job" title={t("remote.job.open")} onClick={() => onOpenJob(job)}>{line}</button>
              : <div className="remote-job">{line}</div>}
          </li>;
        })}
      </ul>}
    </>}
  </section>;
}

/** 系统与架构的分段选择。`systems` = 给哪几个系统（缺省三个都给；iPhone Assistant 的连接只给 macOS / Linux）。 */
export function OsArchPicker({ os, arch, onOs, onArch, systems = ["windows", "linux", "darwin"] }: {
  os: RemoteOs;
  arch: RemoteArch;
  onOs: (os: RemoteOs) => void;
  onArch: (arch: RemoteArch) => void;
  systems?: readonly RemoteOs[];
}) {
  return <div className="remote-tabs">
    <div className="preview-seg remote-seg" role="radiogroup" aria-label={t("remote.install.osTabs")}>
      {systems.map((value) => (
        <button key={value} type="button" role="radio" aria-checked={os === value} className={os === value ? "on" : ""} data-testid={`remote-os-${value}`} onClick={() => onOs(value)}>
          {t(OS_LABEL[value])}
        </button>
      ))}
    </div>
    {/* 架构：Linux 先 x86_64，macOS 先 Apple silicon（各自的缺省在前） */}
    {hasArch(os) && <div className="preview-seg remote-seg" role="radiogroup" aria-label={t("remote.install.archTabs")}>
      {(os === "darwin" ? (["arm64", "amd64"] as const) : (["amd64", "arm64"] as const)).map((value) => (
        <button key={value} type="button" role="radio" aria-checked={arch === value} className={arch === value ? "on" : ""} data-testid={`remote-arch-${value}`} onClick={() => onArch(value)}>
          {t(archLabel(os, value))}
        </button>
      ))}
    </div>}
  </div>;
}

/**
 * 环境要求与「重启之后」：Windows 登录时自启（任务计划程序，Ethan 2026-10-20）、主目录的 restart.bat 手动起，Linux 装用户单元开机自启，
 * macOS 装 LaunchAgent 登录时自启；每次开机第一次连上来要项目批准。macOS 截屏要人在系统设置里给录屏权限，每次更新后再给一次。
 */
function RemoteReqs({ os }: { os: RemoteOs }) {
  return <ul className="remote-reqs">
    <li>{t(os === "windows" ? "remote.req.windows" : os === "darwin" ? "remote.req.darwin" : "remote.req.linux")}</li>
    {os === "darwin" && <li data-testid="remote-req-screen-recording">{t("remote.req.screenRecording")}</li>}
    <li>{t("remote.req.console")}</li>
    <li>{t("remote.req.user")}</li>
    <li>{t(os === "windows" ? "remote.req.restartWindows" : os === "darwin" ? "remote.req.restartDarwin" : "remote.req.restartLinux")}</li>
    <li>{t("remote.req.approval")}</li>
    {os === "windows" && <li>{t("remote.req.smartScreen")}</li>}
  </ul>;
}

/** 二进制校验和：relay `/dl/` 同路径 `.sha256`（允许跨源）；同一个地址整页只取一次，取不到写 —。 */
const SUMS = new Map<string, Promise<string | null>>();
const sumOf = (url: string): Promise<string | null> => {
  let got = SUMS.get(url);
  if (!got) {
    got = fetch(`${url}.sha256`)
      .then((res) => (res.ok ? res.text() : Promise.reject(new Error(`HTTP ${res.status}`))))
      .then((body) => /^[0-9a-f]{64}\b/i.exec(body.trim())?.[0]?.toLowerCase() ?? null)
      .catch(() => null);
    SUMS.set(url, got);
  }
  return got;
};

/** 离线的已接入主机「怎么再启动」：标题 + 按系统一句 + commands.start（Copy）。服务端没给命令 ⇒ 不画。 */
export function RemoteStartAgain({ host }: { host: Pick<RemoteHostInfo, "os" | "commands"> }) {
  if (!host.commands?.start) return null;
  return <>
    <h3>{t("remote.start.title")}</h3>
    <p className="remote-lead">{t(host.os === "windows" ? "remote.start.windows" : host.os === "darwin" ? "remote.start.darwin" : "remote.start.linux")}</p>
    <RemoteCommandCopy command={host.commands.start} id="remote-start" />
  </>;
}

/** 已接入主机的一行命令（「怎么再启动」/ 更新 genkiai-assist，服务端按那台的系统拼好）+ Copy。不带码、不过期。 */
function RemoteCommandCopy({ command, id }: { command: string; id: string }) {
  const push = useToastStore((s) => s.push);
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(copyTimer.current), []);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
      window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setCopied(false), 1600);
    } catch {
      push({ tone: "error", text: t("remote.install.copyFailed") });
    }
  };
  return <div className="remote-cmd">
    <pre data-testid={`${id}-command`}><code>{command}</code></pre>
    <button type="button" className="remote-copy" data-testid={`${id}-copy`} onClick={() => void copy()}>{t(copied ? "remote.install.copied" : "remote.install.copy")}</button>
  </div>;
}

/** 一枚配对码的安装命令（按选的系统给一行）+ Copy、有效期、New code、等接入、直链与 sha256。 */
export function RemotePairCommand({ issue, os, arch, issuing, onNewCode, onStartOver, now }: {
  issue: RemotePairIssue;
  os: RemoteOs;
  arch: RemoteArch;
  issuing: boolean;
  onNewCode: () => void;
  /** 只有老服务端（码不绑主机）才有「重来」。 */
  onStartOver?: () => void;
  now: number;
}) {
  const push = useToastStore((s) => s.push);
  const [copied, setCopied] = useState(false);
  const [sum, setSum] = useState<{ url: string; value: string | null } | null>(null);
  const copyTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(copyTimer.current), []);
  const target = targetOf(os, arch);
  // darwin 两项老服务端没有 ⇒ 不给命令、写一句说明
  const command = issue.commands[target] ?? "";
  const binary = issue.binaries[target];
  const binaryUrl = binary ? `${issue.downloadBase}/${binary}` : null;
  useEffect(() => {
    if (!binaryUrl) return;
    let stale = false;
    void sumOf(binaryUrl).then((value) => { if (!stale) setSum({ url: binaryUrl, value }); });
    return () => { stale = true; };
  }, [binaryUrl]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
      window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setCopied(false), 1600);
    } catch {
      push({ tone: "error", text: t("remote.install.copyFailed") });
    }
  };
  const expired = issue.expiresAt <= now;
  const minutesLeft = Math.max(1, Math.ceil((issue.expiresAt - now) / 60000));
  return <>
    <p className="remote-lead">{t(os === "windows" ? "remote.install.runWindows" : os === "darwin" ? "remote.install.runDarwin" : "remote.install.runLinux")}</p>
    {command
      ? <div className={`remote-cmd${expired ? " expired" : ""}`}>
          <pre data-testid="remote-command"><code>{command}</code></pre>
          <button type="button" className="remote-copy" data-testid="remote-copy" disabled={expired} onClick={() => void copy()}>{t(copied ? "remote.install.copied" : "remote.install.copy")}</button>
        </div>
      : <p className="remote-warn" data-testid="remote-no-command">{t("remote.install.noCommand")}</p>}
    <div className="remote-meta">
      <span className={expired ? "remote-warn" : undefined}>
        {expired ? t("remote.install.expired") : t("remote.install.expires", { time: timeShort(issue.expiresAt), n: minutesLeft })}
      </span>
      <button type="button" disabled={issuing} data-testid="remote-new-code" onClick={onNewCode}>{t("remote.install.newCode")}</button>
      {onStartOver && <button type="button" disabled={issuing} data-testid="remote-start-over" onClick={onStartOver}>{t("remote.create.startOver")}</button>}
    </div>
    {!expired && <p className="remote-waiting" role="status" data-testid="remote-waiting">{issue.label ? t("remote.create.waitingNamed", { name: issue.label }) : t("remote.create.waiting")}</p>}
    {binary && binaryUrl && <dl className="remote-download">
      <dt>{t("remote.install.download")}</dt>
      <dd><a href={binaryUrl} target="_blank" rel="noreferrer" download>{binary}</a></dd>
      <dt>SHA-256</dt>
      <dd><code data-testid="remote-sha256">{sum?.url !== binaryUrl ? "…" : sum.value ?? "—"}</code></dd>
    </dl>}
  </>;
}

/**
 * 「＋ Create」（组员与 owner 都有，Ethan 2026-10-13）：选 Windows / Linux / macOS（Linux 再分 amd64 / arm64，macOS 再分 Apple silicon / Intel）、起备注名、点 Create ⇒ 主机进表（等待连接）、面板跳到它的页签给安装命令。
 * 老服务端不建主机、只给一枚不绑主机的码（回包没有 hostId）⇒ 命令留在这里，带「重来」。
 */
export function RemoteCreateSection({ legacy, issuing, error, os, arch, label, taken, onOs, onArch, onLabel, onCreate, onNewCode, onStartOver, used, limit, ready, now }: {
  legacy: RemotePairIssue | null;
  /** 正在签码：`"create"` / `"legacy"` / 某台主机的 id（那台的页签里转圈）。 */
  issuing: string | null;
  error: string | null;
  os: RemoteOs;
  arch: RemoteArch;
  label: string;
  /** 名字和项目里别的主机撞了（服务端 409 为准）。 */
  taken: boolean;
  onOs: (os: RemoteOs) => void;
  onArch: (arch: RemoteArch) => void;
  onLabel: (label: string) => void;
  onCreate: () => void;
  onNewCode: () => void;
  onStartOver: () => void;
  used: number;
  limit: number;
  /** 主机表到手了：名额与撞名要它做底。 */
  ready: boolean;
  now: number;
}) {
  const full = used >= limit;
  return <section className="remote-section remote-create" aria-label={t("remote.tabs.createLabel")}>
    <p className="remote-lead">{t("remote.create.lead", { used, limit })}</p>
    <OsArchPicker os={os} arch={arch} onOs={onOs} onArch={onArch} />
    <label className="remote-label-field">
      <span>{t("remote.label.name")}</span>
      <input value={legacy ? legacy.label ?? "" : label} maxLength={REMOTE_LABEL_MAX} disabled={!!legacy || !!issuing} placeholder={t("remote.create.labelPlaceholder")} data-testid="remote-label-input"
        onChange={(event) => onLabel(event.target.value)} />
    </label>
    <p className={taken ? "remote-warn" : "remote-muted"} role={taken ? "alert" : undefined}>{taken ? t("remote.label.taken") : t("remote.label.hint")}</p>
    {full && !legacy && <p className="remote-warn" data-testid="remote-hosts-full">{t("remote.install.hostsFull", { limit })}</p>}
    {!legacy && <button type="button" className="primary remote-create-btn" disabled={!!issuing || full || taken || !ready} aria-busy={issuing === "create"} data-testid="remote-create" onClick={onCreate}>
      {issuing === "create" ? t("remote.create.busy") : t("common.create")}
    </button>}
    {error && <p className="workspace-error" role="alert">{t("remote.create.failed", { err: error })}</p>}
    {legacy && <RemotePairCommand issue={legacy} os={os} arch={arch} issuing={issuing === "legacy"} onNewCode={onNewCode} onStartOver={onStartOver} now={now} />}
    <RemoteReqs os={os} />
  </section>;
}

/**
 * owner ·「Blocked machines (n)」（Create 页签底部）：在聊天卡上被 Permanently deny 的机器（按机器密钥指纹），它们不能再重新接入、也不能拿新码配对；
 * 每行一颗 Unblock（不确认：解封只是放开，配对仍要新码）。打开时拉一次，主机表里的主机一增一减（永久拒绝会删那台）再拉；
 * 空的 / 老服务端（没有这个端点）/ 拉不到 ⇒ 整段不画；成员根本不挂它（服务端对别人 403 owner_only）。
 */
export function RemoteBlockedSection({ projectId, hostIds, now }: { projectId: string; hostIds: string; now: number }) {
  const push = useToastStore((s) => s.push);
  const [machines, setMachines] = useState<RemoteBlockedMachine[] | null>(null);
  /** 正在解封的那台（指纹）。 */
  const [busy, setBusy] = useState<string | null>(null);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    let stale = false;
    api.getRemoteBlocked(projectId)
      .then((value) => { if (!stale) setMachines(value.machines); })
      .catch(() => { /* 老服务端没有这个端点 / 拉不到：不画这一段 */ });
    return () => { stale = true; };
  }, [projectId, hostIds]);
  if (!machines?.length) return null;
  const unblock = async (machine: RemoteBlockedMachine) => {
    if (busy) return;
    setBusy(machine.fingerprint);
    try {
      const r = await api.unblockRemoteMachine(projectId, machine.fingerprint);
      if (mounted.current) setMachines(r.machines);
      push({ tone: "success", text: t("remote.blocked.unblocked", { name: machine.title || machine.fingerprint }) });
    } catch (cause) {
      push({ tone: "error", text: t("remote.blocked.unblockFailed", { err: messageOf(cause) }) });
    } finally {
      if (mounted.current) setBusy(null);
    }
  };
  return <section className="remote-section remote-blocked" aria-label={t("remote.blocked.label")} data-testid="remote-blocked">
    <h3>{t("remote.blocked.title", { n: machines.length })}</h3>
    <p className="remote-muted">{t("remote.blocked.lead")}</p>
    <ul className="remote-blocked-list">
      {machines.map((machine) => <li key={machine.fingerprint} data-fingerprint={machine.fingerprint}>
        <span className="remote-blocked-main">
          <strong>{machine.title || "—"}</strong>
          <small>{machine.os ? `${machine.os} · ` : ""}<code>{machine.fingerprint}</code></small>
          <small>{t("remote.blocked.by", { ago: remoteAgo(machine.at, now), by: machine.by })}</small>
        </span>
        <button type="button" disabled={!!busy} aria-busy={busy === machine.fingerprint} data-testid={`remote-unblock-${machine.fingerprint}`} onClick={() => void unblock(machine)}>
          {t("remote.blocked.unblock")}
        </button>
      </li>)}
    </ul>
  </section>;
}

/**
 * 等待连接的那台：安装命令（码只在签的那一下拿得到 —— 重开面板后点一下换一枚新的，旧的作废）；组员与 owner 一样（Ethan 2026-10-13 组员也能创建）。
 * 系统在 Create 时就定了，这里只读显示、不能换（选错了让 owner 删掉重建）。服务端没记下系统（os 空）时，用这一端在 Create 时记在码旁边的系统；
 * 两边都没有才给选。
 */
export function RemotePendingSection({ host, code, issuing, error, onNewCode, now }: {
  host: RemoteHostInfo;
  code: RemoteHeldCode | null;
  issuing: boolean;
  error: string | null;
  onNewCode: () => void;
  now: number;
}) {
  const asked = isRemoteOs(host.os) ? null : code?.asked ?? null;
  const fixed = isRemoteOs(host.os) || !!asked;
  const [pickOs, setOs] = useState<RemoteOs>("windows");
  const [pickArch, setArch] = useState<RemoteArch>("amd64");
  const os: RemoteOs = isRemoteOs(host.os) ? host.os : asked ? asked.os : pickOs;
  // 记下的架构不认得 ⇒ 那个系统的缺省
  const arch: RemoteArch = asked ? asked.arch : fixed ? (host.arch === "arm64" || host.arch === "amd64" ? host.arch : remoteDefaultArch(os)) : pickArch;
  const pick = (next: RemoteOs) => { if (next !== pickOs) setArch(remoteDefaultArch(next)); setOs(next); };
  return <div className="remote-section remote-pending" data-testid="remote-pending">
    {fixed
      ? <dl className="remote-facts">
          <dt>{t("remote.host.system")}</dt>
          <dd data-testid="remote-pending-system">{t(OS_LABEL[os])}{hasArch(os) ? ` ${t(archLabel(os, arch))}` : ""}</dd>
        </dl>
      : <OsArchPicker os={os} arch={arch} onOs={pick} onArch={setArch} />}
    {code
      ? <RemotePairCommand issue={code} os={os} arch={arch} issuing={issuing} onNewCode={onNewCode} now={now} />
      : <>
          <p className="remote-muted" data-testid="remote-pending-nocode">{t("remote.pending.noCode")}</p>
          <button type="button" className="primary remote-create-btn" disabled={issuing} aria-busy={issuing} data-testid="remote-get-code" onClick={onNewCode}>
            {issuing ? t("remote.create.busy") : t("remote.pending.getCode")}
          </button>
        </>}
    {error && <p className="workspace-error" role="alert">{t("remote.install.issueFailed", { err: error })}</p>}
    <RemoteReqs os={os} />
  </div>;
}

type Seg = { fd: "out" | "err"; text: string };
/** 弹层里留的输出上限（字符）：作业最多 64 MiB，全塞进 DOM 会把页面拖死；超了丢最早的，并标注。 */
const MAX_LOG_CHARS = 1_000_000;

function appendLog(prev: { segs: Seg[]; clipped: boolean }, out: string, err: string): { segs: Seg[]; clipped: boolean } {
  const segs = prev.segs.slice();
  for (const [fd, text] of [["out", out], ["err", err]] as const) {
    if (!text) continue;
    const last = segs.at(-1);
    if (last && last.fd === fd) segs[segs.length - 1] = { fd, text: last.text + text };
    else segs.push({ fd, text });
  }
  let total = segs.reduce((n, s) => n + s.text.length, 0);
  let clipped = prev.clipped;
  while (total > MAX_LOG_CHARS && segs.length) {
    const head = segs[0]!;
    const over = total - MAX_LOG_CHARS;
    if (head.text.length <= over) { segs.shift(); total -= head.text.length; }
    else { segs[0] = { fd: head.fd, text: head.text.slice(over) }; total -= over; }
    clipped = true;
  }
  return { segs, clipped };
}

async function downloadArtifact(projectId: string, jobId: string, name: string): Promise<void> {
  const { res, sessionDead } = await api.fetchAuthed(api.remoteArtifactUrl(projectId, jobId, name));
  if (sessionDead) return; // 票已死：终态遮罩由 fetchAuthed 接管（T229），不再叠 toast
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const href = URL.createObjectURL(await res.blob());
  const a = document.createElement("a");
  a.href = href;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(href), 60_000);
}

/** owner · 一条作业（在那台主机的页签里打开）：输出（跑着的每 2 s 追加，err 另一种颜色）、Stop / Kill 与这台的急停、截断与错误提示、产物（图像内嵌预览，其余下载）。 */
export function RemoteJobView({ projectId, jobId, job: liveJob, backLabel, now, onBack, estop }: {
  projectId: string;
  jobId: string;
  /** 主机表里的实时那份（帧推来的）；不在表里（刚截屏 / 主机已撤）⇒ 用日志回包里的。 */
  job: RemoteJobInfo | null;
  /** 返回钮上的字：这台主机的名字。 */
  backLabel: string;
  now: number;
  onBack: () => void;
  /** 这台主机的急停：看着输出出岔子时就在手边（停这台全部任务，不只这一条）。 */
  estop?: ReactNode;
}) {
  const push = useToastStore((s) => s.push);
  const [log, setLog] = useState<{ segs: Seg[]; clipped: boolean }>({ segs: [], clipped: false });
  const [fetched, setFetched] = useState<RemoteJobInfo | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [logError, setLogError] = useState<string | null>(null);
  const [signal, setSignal] = useState<"term" | "kill" | null>(null);
  const box = useRef<HTMLPreElement>(null);
  const stick = useRef(true);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    let alive = true;
    let timer: number | undefined;
    let cursor = { out: 0, err: 0 };
    let settled = false;
    setLog({ segs: [], clipped: false });
    setLoaded(false);
    setLogError(null);
    stick.current = true;
    const pull = async (): Promise<void> => {
      try {
        const r = await api.remoteJobLog(projectId, jobId, cursor);
        if (!alive) return;
        cursor = r.next;
        setFetched(r.job);
        setLoaded(true);
        setLogError(null);
        if (r.out || r.err) setLog((prev) => appendLog(prev, r.out, r.err));
        // 一发至多 256 KiB：没追上已收字节就立刻接着拉
        if (r.next.out < r.job.bytes.out || r.next.err < r.job.bytes.err) { timer = window.setTimeout(() => void pull(), 50); return; }
        if (remoteJobActive(r.job.state)) { timer = window.setTimeout(() => void pull(), 2000); return; }
        // 终态帧可能先于最后一块输出到：再收一次尾
        if (!settled) { settled = true; timer = window.setTimeout(() => void pull(), 2000); }
      } catch (cause) {
        if (!alive) return;
        setLogError(messageOf(cause));
        // 4xx（不是 owner / 作业不在了）不重试；网络抖动隔 4 s 再拉
        if (!(cause instanceof ApiError && cause.status >= 400 && cause.status < 500)) timer = window.setTimeout(() => void pull(), 4000);
      }
    };
    void pull();
    return () => { alive = false; window.clearTimeout(timer); };
  }, [projectId, jobId]);

  // 人停在底部才跟着滚；往上翻了就不打扰
  useLayoutEffect(() => {
    const el = box.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [log]);

  const job = liveJob ?? fetched;
  const active = !!job && remoteJobActive(job.state);
  const send = async (kind: "term" | "kill") => {
    if (signal) return;
    setSignal(kind);
    try {
      const r = await api.signalRemoteJob(projectId, jobId, kind);
      if (r.pending && mounted.current) push({ tone: "info", text: t("remote.job.signalPending") });
    } catch (cause) {
      if (mounted.current) push({ tone: "error", text: t("remote.job.signalFailed", { err: messageOf(cause) }) });
    } finally {
      if (mounted.current) setSignal(null);
    }
  };

  return <section className="remote-section remote-job-view" data-testid="remote-job-view">
    <div className="remote-job-head">
      <button type="button" className="ghost remote-back" data-testid="remote-job-back" onClick={onBack}>← {backLabel}</button>
      {(active || estop) && <div className="remote-job-actions">
        {active && <>
          <button type="button" disabled={!!signal} data-testid="remote-stop" onClick={() => void send("term")}>{t("remote.job.stop")}</button>
          <button type="button" className="danger-btn" disabled={!!signal} data-testid="remote-kill" onClick={() => void send("kill")}>{t("remote.job.kill")}</button>
        </>}
        {estop}
      </div>}
    </div>
    <div className="remote-job-line remote-job-summary">
      <strong className="remote-job-title">{job?.title || jobId}</strong>
      {job && <StateBadge job={job} />}
      {job && <span className="remote-job-span">{remoteSpan(job, now)}</span>}
    </div>
    {job?.error && <p className="remote-notice remote-notice--error" role="alert">{job.error}</p>}
    {job?.truncated && <p className="remote-notice">{t("remote.job.truncated")}</p>}
    {log.clipped && <p className="remote-notice">{t("remote.job.clipped")}</p>}
    <pre className="remote-log" ref={box} data-testid="remote-log"
      onScroll={(event) => { const el = event.currentTarget; stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24; }}>
      {log.segs.length
        ? log.segs.map((seg, i) => <span key={i} className={seg.fd === "err" ? "remote-log-err" : undefined}>{seg.text}</span>)
        : <span className="remote-muted">{!loaded ? t("remote.job.loading") : job && !active ? t("remote.job.noOutputDone") : t("remote.job.noOutput")}</span>}
    </pre>
    {logError && <p className="workspace-error" role="alert">{t("remote.job.logFailed", { err: logError })}</p>}
    {job && job.artifacts.length > 0 && <div className="remote-artifacts">
      <h3>{t("remote.job.artifacts")}</h3>
      {job.artifacts.map((artifact) => PREVIEW_TYPES.has(artifact.type)
        ? <RemoteArtifactImage key={`${artifact.name}:${artifact.sha256}`} projectId={projectId} jobId={jobId} artifact={artifact} />
        : <RemoteArtifactFile key={`${artifact.name}:${artifact.sha256}`} projectId={projectId} jobId={jobId} artifact={artifact} />)}
    </div>}
  </section>;
}

function RemoteArtifactFile({ projectId, jobId, artifact }: { projectId: string; jobId: string; artifact: RemoteArtifactInfo }) {
  const push = useToastStore((s) => s.push);
  const [busy, setBusy] = useState(false);
  return <div className="remote-artifact">
    <span className="remote-artifact-name" title={`sha256 ${artifact.sha256}`}>{artifact.name}</span>
    <span className="remote-muted">{sizeLabel(artifact.bytes)}</span>
    <button type="button" disabled={busy} onClick={() => {
      setBusy(true);
      downloadArtifact(projectId, jobId, artifact.name)
        .catch((cause) => push({ tone: "error", text: t("remote.job.downloadFailed", { name: artifact.name, err: messageOf(cause) }) }))
        .finally(() => setBusy(false));
    }}>{t("common.download")}</button>
  </div>;
}

/** 能内嵌预览的产物类型。位图走 blob URL（类型按白名单重设，不信回包）；SVG 只走 data: URL 进 `<img>`（不跑脚本），不给点开链接 —— 产物内容由主机决定，
 *  同源 blob 文档里的 SVG 脚本能读登录票（AUDIT #11-1）。与 library/FileViewer 的 svgDataUrl 同一个做法。 */
const RASTER_TYPES: ReadonlySet<string> = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const PREVIEW_TYPES: ReadonlySet<string> = new Set([...RASTER_TYPES, "image/svg+xml"]);

function svgDataUrl(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return `data:image/svg+xml;base64,${btoa(bin)}`;
}

/** 图像产物内嵌预览：带 Bearer 取回 → 位图 blob URL（卸载时回收）/ SVG data: URL。 */
function RemoteArtifactImage({ projectId, jobId, artifact }: { projectId: string; jobId: string; artifact: RemoteArtifactInfo }) {
  const push = useToastStore((s) => s.push);
  const svg = !RASTER_TYPES.has(artifact.type);
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    let obj: string | null = null;
    const ctrl = new AbortController();
    void (async () => {
      try {
        const { res, sessionDead } = await api.fetchAuthed(api.remoteArtifactUrl(projectId, jobId, artifact.name), { signal: ctrl.signal });
        if (sessionDead || !alive) return;
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const buf = await res.arrayBuffer();
        if (!alive) return;
        if (svg) setSrc(svgDataUrl(buf));
        else {
          obj = URL.createObjectURL(new Blob([buf], { type: artifact.type }));
          setSrc(obj);
        }
      } catch (cause) {
        if (alive) setFailed(messageOf(cause));
      }
    })();
    return () => {
      alive = false;
      ctrl.abort();
      if (obj) URL.revokeObjectURL(obj);
    };
  }, [projectId, jobId, artifact.name, artifact.type, svg]);
  return <figure className="remote-artifact remote-artifact-image">
    {src
      ? svg ? <img src={src} alt={artifact.name} /> : <a href={src} target="_blank" rel="noreferrer"><img src={src} alt={artifact.name} /></a>
      : <div className="remote-artifact-placeholder">{failed ? t("remote.job.previewFailed", { err: failed }) : t("remote.job.imageLoading")}</div>}
    <figcaption>
      <span className="remote-artifact-name" title={`sha256 ${artifact.sha256}`}>{artifact.name}</span>
      <span className="remote-muted">{sizeLabel(artifact.bytes)}</span>
      {src && (svg
        ? <button type="button" className="remote-artifact-dl" onClick={() => {
            downloadArtifact(projectId, jobId, artifact.name).catch((cause) => push({ tone: "error", text: t("remote.job.downloadFailed", { name: artifact.name, err: messageOf(cause) }) }));
          }}>{t("common.download")}</button>
        : <a className="remote-artifact-dl" href={src} download={artifact.name}>{t("common.download")}</a>)}
    </figcaption>
  </figure>;
}
