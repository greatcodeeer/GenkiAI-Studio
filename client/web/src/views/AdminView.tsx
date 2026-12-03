/**
 * 2026-10-30 自节点 · 节点管理页 `/admin`（research/self-node-docker-plan-2026-10-30.md §2.2「管理页」；服务端 admin-api.ts）。
 *
 * 只给 owner 且这台是自节点（`meta.node`）：App.tsx 把 `/admin` 与 `/admin/*` 分流到 `AdminGate`，其余身份看到「无权限」卡（服务端另有 403 闸）。
 * 形态是管理面板（2026-10-31 Ethan 看过截图后定：照 admin panel 的结构做，分区各自一条路由）：
 *   - 路由：`/admin` = Overview、`/admin/members`、`/admin/ai-key`、`/admin/backups`（`adminSectionOf`）；侧栏导航 pushState 切换，浏览器前进 / 后退走 popstate；
 *     未知子路径按 Overview 画。服务端的 SPA 兜底把这些路径都交给 index.html。
 *   - 顶栏：标题 + 节点名、Enter Studio（去 `STUDIO_PATH`：owner 的入口是管理页，`/` 会送回这里）；窄屏多一颗菜单键；
 *   - 左侧栏（`.admin-rail`）：四个分区的导航（aria-current=page 点亮）+ 节点档案（名字 / id / 运行时长 / iOS 推送 / CLI 账号 / 云浏览器地址）+
 *     底部「版本」块：当前 sha、仓库里 `latest` 的 sha（status.update，admin-api.ts 问镜像仓库的 OCI revision 标签）、Update 键只在两者不同时点亮为主键。
 *     宽屏 sticky 常驻；窄屏（≤ 860px）是点菜单键才从左侧滑出的抽屉（遮罩 / Esc / 点任一项关上）；Enter Studio 两种宽度都在顶栏（2026-11-05 Ethan：owner 的入口是管理页，手机上不能藏）；
 *   - 主栏只画当前路由那一节：Overview = 读数格（CPU / 内存 / 磁盘带 10 格量表，与 ops 页同一种语言；记忆服务 / 接入端 / 最近备份带状态点），
 *     Members = 表格（成员与待认领邀请同一张表：成员列 / 角色段 / 动作列，邀请表在表下），AI key = 左右两半（状态 + 表单），Backups = 快照表格。
 * 不重复画同一个数：容器里 `/` 与 `/data` 常是宿主同一块盘（读数相同）⇒ 合成一格；最近一次备份只在读数格里，快照表是明细。
 * `GET /api/node/status` 每 30 s 轮询；每个动作完了立刻再拉一次。`AdminPanels` 是纯渲染（探针直接喂 status + section 渲），`AdminView` 只管取数、轮询与路由。
 */
import { Fragment, useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react";
import { api, ApiError, confirmDialog, refreshMeta, useAuthStore, useToastStore, type UserLang, type UserRole } from "@genkiai-studio/shared";
import { t } from "../i18n.js";
import { nodeAdmin, nodeMetaOf, STUDIO_PATH, type NodeAdminInvite, type NodeAdminStatus, type NodeAdminUser } from "../lib/node-admin.js";

export const ADMIN_POLL_MS = 30_000;
/** 四个分区 = 四条路由；Overview 住在 `/admin` 本身。 */
export const ADMIN_SECTIONS = ["overview", "members", "ai-key", "backups"] as const;
export type AdminSection = (typeof ADMIN_SECTIONS)[number];
export const adminPath = (s: AdminSection): string => (s === "overview" ? "/admin" : `/admin/${s}`);
/** `/admin/<section>` → 分区；`/admin`、`/admin/`、未知子路径 ⇒ overview。 */
export function adminSectionOf(pathname: string): AdminSection {
  const rest = pathname.replace(/^\/admin\/?/, "").replace(/\/+$/, "");
  return (ADMIN_SECTIONS as readonly string[]).includes(rest) ? (rest as AdminSection) : "overview";
}
/** 没有普通 team 时邀请先建的那一个（admin 组是系统组，不收邀请）。 */
const DEFAULT_INVITE_TEAM = "Members";

const errText = (err: unknown): string => (err instanceof Error && err.message ? err.message : t("common.failed"));
const when = (ms: number | null | undefined): string => (ms ? new Date(ms).toLocaleString() : "—");
/** 读数格里的时间：24 小时制、只到分钟、不带年（格子窄，带 AM / PM 会折行）。 */
const dateShort = (ms: number): string => new Date(ms).toLocaleDateString(undefined, { month: "numeric", day: "numeric" });
const timeShort = (ms: number): string => new Date(ms).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const whenShort = (ms: number | null | undefined): string => (ms ? `${dateShort(ms)} ${timeShort(ms)}` : "—");
const shortSha = (sha: string): string => sha.slice(0, 12);
const gb = (n: number): string => `${n.toFixed(n >= 100 ? 0 : 1)} GB`;
const mb = (n: number): string => (n >= 1024 ? `${(n / 1024).toFixed(1)} GB` : `${Math.round(n)} MB`);
const bytes = (n: number): string => (n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} GB` : n >= 1024 ** 2 ? `${(n / 1024 ** 2).toFixed(1)} MB` : `${Math.max(0, Math.round(n / 1024))} KB`);
const pctOf = (used: number, total: number): number | null => (total > 0 ? Math.max(0, Math.min(100, (used / total) * 100)) : null);
/** 同一读数（used / total 完全相同）的挂载点合成一格：只有一组 ⇒ 标签就叫 Disk；多组 ⇒ 每组列出自己的挂载点。 */
function diskRows(disks: ReadonlyArray<{ mount: string; usedGb: number; totalGb: number }>): Array<{ label: string; used: number; total: number }> {
  const groups = new Map<string, string[]>();
  for (const d of disks) {
    const k = `${d.usedGb}|${d.totalGb}`;
    groups.set(k, [...(groups.get(k) ?? []), d.mount]);
  }
  return [...groups.entries()].map(([k, mounts]) => {
    const [used, total] = k.split("|").map(Number) as [number, number];
    return { label: groups.size === 1 ? t("admin.disk") : `${t("admin.disk")} ${mounts.join(" · ")}`, used, total };
  });
}
function duration(ms: number): string {
  const m = Math.floor(ms / 60_000);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} h ${m % 60} min`;
  return `${Math.floor(h / 24)} d ${h % 24} h`;
}

/** App.tsx 的 `/admin` 落点：owner + 自节点 ⇒ 管理页；否则一张「无权限」卡。 */
export function AdminGate() {
  const meta = useAuthStore((s) => s.meta);
  const user = useAuthStore((s) => s.user);
  // meta 还没到（开机 refreshMeta 在途）⇒ 先转圈，别闪一下「无权限」
  if (!meta) return <AdminPanels status={null} error={null} reload={async () => undefined} section="overview" onNavigate={() => undefined} />;
  if (nodeMetaOf(meta).node && user?.role === "owner") return <AdminView />;
  return (
    <div className="login-view">
      <div className="login-card admin-noaccess">
        <h1>{t("admin.noAccessTitle")}</h1>
        <p className="login-hint">{meta && !nodeMetaOf(meta).node ? t("admin.notNode") : t("admin.noAccessBody")}</p>
        <button type="button" className="primary login-dev-btn" onClick={() => window.location.assign(STUDIO_PATH)}>
          {t("admin.enterStudio")}
        </button>
      </div>
    </div>
  );
}

export function AdminView() {
  const [status, setStatus] = useState<NodeAdminStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [section, setSection] = useState<AdminSection>(() => adminSectionOf(globalThis.location?.pathname ?? "/admin"));
  const reload = useCallback(async () => {
    try {
      setStatus(await nodeAdmin.status());
      setError(null);
    } catch (err) {
      setError(errText(err));
    }
  }, []);
  useEffect(() => {
    void reload();
    const timer = setInterval(() => void reload(), ADMIN_POLL_MS);
    return () => clearInterval(timer);
  }, [reload]);
  // 浏览器前进 / 后退：路径变了就换分区
  useEffect(() => {
    const onPop = () => setSection(adminSectionOf(window.location.pathname));
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);
  const navigate = useCallback((s: AdminSection) => {
    const path = adminPath(s);
    if (window.location.pathname !== path) history.pushState(null, "", path);
    setSection(s);
  }, []);
  return <AdminPanels status={status} error={error} reload={reload} section={section} onNavigate={navigate} />;
}

/** 主栏的一节：小标题（大写字距）+ 可选的一句元信息 + 右侧动作。 */
function Section({ id, title, meta, actions, children }: { id: string; title: string; meta?: ReactNode; actions?: ReactNode; children: ReactNode }) {
  return (
    <section id={id} className="admin-section" aria-label={title}>
      <header className="admin-section-head">
        <h2>{title}</h2>
        {meta !== undefined && meta !== null ? <span className="admin-section-meta">{meta}</span> : null}
        {actions ? <div className="admin-section-actions">{actions}</div> : null}
      </header>
      {children}
    </section>
  );
}

/** 读数格：小标签 + 大数（可带状态点）+ 一行副文 + 可选 10 格量表（≥ 85% 变红）。 */
function Tile({ label, value, sub, pct, tone }: { label: string; value: ReactNode; sub?: ReactNode; pct?: number | null; tone?: "ok" | "bad" }) {
  const hot = typeof pct === "number" && pct >= 85;
  return (
    <div className={`admin-tile${hot ? " hot" : ""}`}>
      <div className="admin-tile-label">{label}</div>
      <div className="admin-tile-value">
        {tone ? <span className={`admin-dot ${tone}`} aria-hidden="true" /> : null}
        {value}
      </div>
      {sub !== undefined ? <div className="admin-tile-sub">{sub}</div> : null}
      {pct !== undefined ? <Meter pct={pct} /> : null}
    </div>
  );
}
function Meter({ pct }: { pct: number | null }) {
  const on = pct === null ? 0 : pct <= 0 ? 0 : Math.max(1, Math.min(10, Math.round(pct / 10)));
  return (
    <div className="admin-meter" aria-hidden="true">
      {Array.from({ length: 10 }, (_, i) => (
        <i key={i} className={i < on ? "on" : undefined} />
      ))}
    </div>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="admin-fact">
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="acct-setting-row admin-row">
      <span className="acct-setting-label">{label}</span>
      <span className="admin-row-value">{children}</span>
    </div>
  );
}

export function AdminPanels({ status, error, reload, section, onNavigate }: { status: NodeAdminStatus | null; error: string | null; reload: () => Promise<void>; section: AdminSection; onNavigate: (s: AdminSection) => void }) {
  const me = useAuthStore((s) => s.user);
  const push = useToastStore((s) => s.push);
  const [busy, setBusy] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  useEffect(() => {
    if (!menuOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenuOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [menuOpen]);
  const run = async (tag: string, fn: () => Promise<void>): Promise<void> => {
    if (busy) return;
    setBusy(tag);
    try {
      await fn();
    } catch (err) {
      push({ tone: "error", text: errText(err) });
    } finally {
      setBusy(null);
      await reload();
    }
  };

  // 2026-11-04 · 自动更新开关（方案 B）：服务端 kv，status 每拍带回来
  const setAutoUpdate = (enabled: boolean) =>
    run("auto-update", async () => {
      const r = await nodeAdmin.setAutoUpdate(enabled);
      push({ tone: "info", text: !r.autoUpdate.enabled ? t("admin.autoUpdateOff") : status?.can.backup ? t("admin.autoUpdateOn") : t("admin.autoUpdateNoBackup") });
    });

  const update = () =>
    run("update", async () => {
      const ok = await confirmDialog({ title: t("admin.updateTitle"), body: t(status?.can.backup ? "admin.updateBody" : "admin.updateBodyNoBackup"), confirmLabel: t("admin.update") });
      if (!ok) return;
      try {
        let r = await nodeAdmin.update();
        if (!r.ok && r.code === "backup_failed") {
          const force = await confirmDialog({ title: t("admin.updateBackupFailedTitle"), body: t("admin.updateBackupFailedBody", { detail: r.backup?.detail ?? "" }), confirmLabel: t("admin.updateAnyway"), danger: true });
          if (!force) return;
          r = await nodeAdmin.update(true);
        }
        push({ tone: r.ok ? "info" : "error", text: r.ok ? t("admin.updateStarted") : (r.message ?? t("common.failed")) });
      } catch (err) {
        // 更新器换的若是本容器，这一发会在回执前断掉 —— 断连 = 更新在跑，不是失败
        if (err instanceof ApiError && err.status === 0) push({ tone: "info", text: t("admin.updateStarted") });
        else throw err;
      }
    });

  if (!status) {
    // 没有 status 就没有侧栏和菜单键，顶栏只有标题和 Enter Studio
    return (
      <div className="admin-view">
        <AdminHead name={null} />
        <div className="admin-loading">{error ? <div className="login-error">{error}</div> : t("common.loading")}</div>
      </div>
    );
  }
  const s = status;
  const host = s.host;
  const health = s.memory.health;
  // 老服务端（没有 update 字段的镜像）⇒ 按「查不到」画，页面不崩
  const u: NodeAdminStatus["update"] = s.update ?? { imageRef: null, latestSha: null, available: null, checkedAt: null, error: null, checking: false };
  // 自动更新的一行读数：最近一次尝试（起了 / 没起成）优先，否则最近一拍为什么没动
  const a = s.autoUpdate ?? null;
  // 没有更新器 ⇒ 勾选不画，读数也不画（自动更新那一拍在 no-updater 就停了，不查镜像仓库）
  const autoLine = s.updater && a?.enabled
    ? !s.can.backup || a.lastOutcome === "no-backup"
      ? t("admin.autoUpdateNoBackup")
      : a.lastAttempt
        ? t(a.lastAttempt.result === "started" ? "admin.autoUpdateStarted" : "admin.autoUpdateFailed", { sha: shortSha(a.lastAttempt.sha), when: whenShort(a.lastAttempt.at), detail: a.lastAttempt.detail ?? "" })
        : a.lastOutcome === "busy"
          ? t("admin.autoUpdateBusy")
          : t("admin.autoUpdateIdle", { minutes: String(Math.max(1, Math.round(a.tickMs / 60_000))) })
    : null;
  const snapshots = [...(s.backup?.snapshots ?? [])].sort((a, b) => b.at - a.at).slice(0, 5);
  // 最近一次成功的那份快照：读数格「Last backup」的副文（日期 · 大小；触发源与完整性在快照表里）
  const latest = snapshots.find((e) => e.integrity === "ok" && e.at === s.backup?.lastSuccessAt) ?? null;
  const sectionLabel: Record<AdminSection, string> = { overview: t("admin.overview"), members: t("admin.members"), "ai-key": t("admin.aiKeyShort"), backups: t("admin.backups") };
  const go = (id: AdminSection) => {
    setMenuOpen(false);
    onNavigate(id);
  };
  return (
    <div className="admin-view">
      <AdminHead name={s.node.name} menuOpen={menuOpen} onMenu={() => setMenuOpen((o) => !o)} />
      {error && <div className="login-error admin-error">{error}</div>}
      <div className="admin-body">
        {menuOpen ? <div className="admin-scrim" onClick={() => setMenuOpen(false)} /> : null}
        <aside className={`admin-rail${menuOpen ? " open" : ""}`} aria-label={t("admin.node")} id="admin-rail">
          <nav className="admin-nav" aria-label={t("admin.sections")}>
            {ADMIN_SECTIONS.map((id) => (
              <a
                key={id}
                href={adminPath(id)}
                aria-current={section === id ? "page" : undefined}
                onClick={(e) => {
                  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
                  e.preventDefault();
                  go(id);
                }}
              >
                {sectionLabel[id]}
              </a>
            ))}
          </nav>
          <dl className="admin-facts">
            <Fact label={t("admin.nodeName")}>{s.node.name}</Fact>
            <Fact label={t("admin.nodeId")}>{s.node.id ? <code>{s.node.id}</code> : t("admin.notRegistered")}</Fact>
            <Fact label={t("admin.uptime")}>{duration(s.uptimeMs)}</Fact>
            <Fact label={t("admin.pushRelay")}>{s.node.relayUrl ? `${s.node.relayUrl}${s.node.pushRegistered ? "" : ` (${t("admin.notRegistered")})`}` : t("admin.pushOff")}</Fact>
            <Fact label={t("admin.cliAccounts")}>{`Claude ${s.cli.claude.accounts.length} · Codex ${s.cli.codex.accounts.length}${s.cli.gemini ? ` · Gemini ${s.cli.gemini.accounts.length}` : ""}`}</Fact>
            <Fact label={t("admin.cloak")}>
              <code>{`${s.cloak.host}:${s.cloak.port}`}</code>
            </Fact>
          </dl>
          <div className="admin-release" aria-label={t("admin.version")}>
            <div className="admin-release-title">{t("admin.version")}</div>
            <dl className="admin-release-rows">
              <Fact label={t("admin.versionCurrent")}>
                <code title={s.build.version}>{s.build.sha ? shortSha(s.build.sha) : s.build.version}</code>
              </Fact>
              <Fact label={t("admin.versionLatest")}>
                {u.latestSha ? <code title={u.imageRef ?? undefined}>{shortSha(u.latestSha)}</code> : u.checking ? <span className="admin-dim">{t("admin.checking")}</span> : <span className="admin-dim" title={u.error ?? undefined}>{t("admin.versionUnknown")}</span>}
              </Fact>
            </dl>
            {u.available !== null ? (
              <div className="admin-release-state">
                <span className={`admin-dot ${u.available ? "warn" : "ok"}`} aria-hidden="true" />
                {u.available ? t("admin.updateAvailable") : t("admin.upToDate")}
              </div>
            ) : null}
            {s.updater ? (
              <button type="button" className={`admin-update${u.available ? " primary" : ""}`} disabled={!!busy} onClick={() => void update()}>
                {busy === "update" ? <span className="spinner" /> : t("admin.update")}
              </button>
            ) : (
              <p className="login-hint admin-note">{t("admin.noUpdater")}</p>
            )}
            {s.updater && a ? (
              <label className="admin-auto-update">
                <input type="checkbox" checked={a.enabled} disabled={!!busy} onChange={(e) => void setAutoUpdate(e.target.checked)} data-testid="admin-auto-update" />
                <span>{t("admin.autoUpdate")}</span>
              </label>
            ) : null}
            {autoLine ? <div className="admin-release-meta">{autoLine}</div> : null}
            {u.checkedAt ? <div className="admin-release-meta">{t("admin.lastChecked", { when: whenShort(u.checkedAt) })}</div> : null}
          </div>
        </aside>

        <main className="admin-main">
          {section === "overview" && (
            <Section id="admin-overview" title={t("admin.overview")} meta={host ? t("admin.sampledAt", { when: when(host.at) }) : t("admin.noReadings")}>
              <div className="admin-tiles">
                {host && (
                  <>
                    <Tile label={t("admin.cpu")} value={host.cpuPct === null ? "—" : `${Math.round(host.cpuPct)}%`} sub={`${host.cpus} CPU`} pct={host.cpuPct} />
                    <Tile label={t("admin.memory")} value={mb(host.memUsedMb)} sub={t("admin.of", { total: mb(host.memTotalMb) })} pct={pctOf(host.memUsedMb, host.memTotalMb)} />
                    {diskRows(host.disks).map((d) => (
                      <Tile key={d.label} label={d.label} value={gb(d.used)} sub={t("admin.of", { total: gb(d.total) })} pct={pctOf(d.used, d.total)} />
                    ))}
                  </>
                )}
                <Tile
                  label={t("admin.memoryService")}
                  value={health ? (health.ok ? t("admin.healthy") : t("admin.unreachable", { detail: health.detail ?? String(health.status ?? "") })) : "—"}
                  sub={health ? t("admin.checkedAt", { when: whenShort(health.at) }) : t("admin.notChecked")}
                  tone={health ? (health.ok ? "ok" : "bad") : undefined}
                />
                {s.agent && <Tile label={t("admin.workMachine")} value={s.agent.state} sub={s.agent.neverConnected ? t("admin.neverConnected") : whenShort(s.agent.since)} tone={s.agent.state === "up" ? "ok" : "bad"} />}
                {s.backup && (
                  <Tile
                    label={t("admin.lastBackup")}
                    value={s.backup.lastSuccessAt ? timeShort(s.backup.lastSuccessAt) : "—"}
                    sub={[s.backup.overdue ? t("admin.overdue") : null, s.backup.lastSuccessAt ? dateShort(s.backup.lastSuccessAt) : null, latest ? bytes(latest.bytes) : null].filter(Boolean).join(" · ") || "—"}
                    tone={s.backup.overdue ? "bad" : s.backup.lastSuccessAt ? "ok" : undefined}
                  />
                )}
              </div>
            </Section>
          )}

          {section === "members" && <MembersSection status={s} me={me?.id ?? null} busy={busy} run={run} />}

          {section === "ai-key" && <AiKeySection status={s} busy={busy} run={run} />}

          {section === "backups" && (
            <Section
              id="admin-backups"
              title={t("admin.backups")}
              actions={
                s.can.backup ? (
                  <button
                    type="button"
                    disabled={!!busy}
                    onClick={() =>
                      void run("backup", async () => {
                        const r = await api.runBackup();
                        push({ tone: r.ok ? "info" : "error", text: r.ok ? t("admin.backupDone") : t("admin.backupFailed", { detail: r.detail }) });
                      })
                    }
                  >
                    {busy === "backup" ? <span className="spinner" /> : t("admin.backupNow")}
                  </button>
                ) : null
              }
            >
              <div className="admin-card">
                {!s.backup ? (
                  <p className="login-hint admin-empty">{t("admin.noBackupLayer")}</p>
                ) : !snapshots.length ? (
                  <p className="login-hint admin-empty">{t("admin.noSnapshots")}</p>
                ) : (
                  <div className="admin-table-wrap">
                    <table className="admin-table admin-table-snapshots">
                      <thead>
                        <tr>
                          <th>{t("admin.time")}</th>
                          <th className="num">{t("admin.size")}</th>
                          <th>{t("admin.trigger")}</th>
                          <th>{t("admin.integrity")}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {snapshots.map((e) => (
                          <tr key={e.id}>
                            <td>{when(e.at)}</td>
                            <td className="num">{bytes(e.bytes)}</td>
                            <td data-th={t("admin.trigger")}>{e.trigger}</td>
                            <td data-th={t("admin.integrity")}>
                              <span className={e.integrity === "ok" ? "admin-ok" : "admin-bad"}>{e.integrity === "ok" ? t("admin.integrityOk") : (e.error ?? e.integrity)}</span>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </Section>
          )}
        </main>
      </div>
    </div>
  );
}

function AdminHead({ name, menuOpen, onMenu }: { name: string | null; menuOpen?: boolean; onMenu?: () => void }) {
  return (
    <header className="admin-head">
      <div className="admin-head-left">
        {onMenu ? (
          <button type="button" className="ghost admin-menu-btn" aria-label={t("admin.menu")} aria-expanded={menuOpen ? "true" : "false"} aria-controls="admin-rail" onClick={onMenu}>
            <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
              <path d="M3 5h12M3 9h12M3 13h12" />
            </svg>
          </button>
        ) : null}
        <div className="admin-title">
          <span>{t("admin.title")}</span>
          {name ? <span className="admin-title-name">{name}</span> : null}
        </div>
      </div>
      <div className="admin-head-actions">
        <button type="button" className="ghost admin-back" onClick={() => window.location.assign(STUDIO_PATH)}>
          {t("admin.enterStudio")}
        </button>
      </div>
    </header>
  );
}
type Run = (tag: string, fn: () => Promise<void>) => Promise<void>;

function MembersSection({ status, me, busy, run }: { status: NodeAdminStatus; me: string | null; busy: string | null; run: Run }) {
  const push = useToastStore((s) => s.push);
  const teams = status.teams.filter((tm) => !tm.isAdmin);
  const [teamId, setTeamId] = useState<string>("");
  // 表下那一个链接框：邀请链接（注册）或密码重置链接，同一处显示、同一个复制键；后发的顶掉先发的。邀请链接的 email 可能是空串（链接邀请没有邮箱）
  const [link, setLink] = useState<{ kind: "invite" | "reset"; id: string; email: string; url: string; expiresAt: number } | null>(null);
  const owners = status.users.filter((u) => u.role === "owner").length;
  const pending = status.invites.filter((i) => !i.claimedAt);

  const makeLink = async (inviteId: string, inviteEmail: string): Promise<void> => {
    const r = await nodeAdmin.inviteLink(inviteId);
    setLink({ kind: "invite", id: inviteId, email: inviteEmail, url: r.url, expiresAt: r.expiresAt });
  };
  // 2026-11-04 用户名制（Ethan：不需要邮箱邀请）· 一键建链接邀请 + 7 天一次性链接，受邀人打开后自己起用户名 + 密码；没有普通 team ⇒ 先建一个（admin 组不收邀请）
  const createLink = () => {
    void run("invite", async () => {
      const target = teamId || teams[0]?.id || (await api.createTeam(DEFAULT_INVITE_TEAM)).id;
      const r = await nodeAdmin.createInviteLink(target);
      setLink({ kind: "invite", id: r.id, email: "", url: r.url, expiresAt: r.expiresAt });
    });
  };
  const revoke = (i: NodeAdminInvite) => {
    void run(`revoke:${i.id}`, async () => {
      const ok = await confirmDialog({ title: t("admin.revokeTitle"), body: t("admin.revokeBody"), confirmLabel: t("admin.revoke"), danger: true });
      if (!ok) return;
      await api.revokeInvite(i.id);
      // 只收掉**这一张**的链接框（review#1：撤 A 不该把还有效的 B 的链接从页面上抹掉）
      setLink((cur) => (cur?.kind === "invite" && cur.id === i.id ? null : cur));
    });
  };
  // 2026-11-04 Ethan · owner 不替人定密码：发一条一次性重置链接（24 h），本人打开自己设；重置自己也走这条（用掉链接时这台也会登出，拿新密码再登）
  const resetLink = (u: NodeAdminUser) => {
    void run(`pw:${u.id}`, async () => {
      const r = await nodeAdmin.resetLink(u.id);
      setLink({ kind: "reset", id: u.id, email: u.email, url: r.url, expiresAt: r.expiresAt });
    });
  };
  const setRole = (u: NodeAdminUser, role: UserRole) => {
    if (u.role === role) return;
    void run(`role:${u.id}`, async () => {
      await nodeAdmin.setRole(u.id, role);
    });
  };
  const remove = (u: NodeAdminUser) => {
    void run(`rm:${u.id}`, async () => {
      const ok = await confirmDialog({ title: t("admin.removeTitle", { name: u.name }), body: t("admin.removeBody", { email: u.email }), confirmLabel: t("admin.remove"), danger: true });
      if (!ok) return;
      await nodeAdmin.removeUser(u.id);
    });
  };
  // 点已点亮的那一项也落库：没选过时点亮的是跟随 owner 的值，点一下才钉住，之后 owner 改自己的语言不再带着它变
  const setDefaultLang = (lang: UserLang) => {
    void run("default-lang", async () => {
      await nodeAdmin.setDefaultLang(lang);
    });
  };
  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      push({ tone: "info", text: t("admin.copied") });
    } catch {
      push({ tone: "error", text: t("admin.copyFailed") });
    }
  };

  return (
    <Section
      id="admin-members"
      title={t("admin.members")}
      actions={
        status.defaultLang ? (
          <div className="admin-default-lang" title={t("admin.defaultLangHint")}>
            <span className="admin-default-lang-label">{t("admin.defaultLang")}</span>
            <span className="acct-segment admin-role" role="group" aria-label={t("admin.defaultLang")} data-testid="admin-default-lang">
              <button type="button" className={status.defaultLang === "zh-CN" ? "on" : ""} disabled={!!busy} onClick={() => setDefaultLang("zh-CN")}>
                {t("account.langChinese")}
              </button>
              <button type="button" className={status.defaultLang === "en" ? "on" : ""} disabled={!!busy} onClick={() => setDefaultLang("en")}>
                {t("account.langEnglish")}
              </button>
            </span>
          </div>
        ) : undefined
      }
    >
      <div className="admin-card">
        <div className="admin-table-wrap">
          <table className="admin-table">
            <thead>
              <tr>
                <th>{t("admin.member")}</th>
                <th>{t("admin.role")}</th>
                <th className="admin-td-actions">
                  <span className="admin-sr-only">{t("admin.actions")}</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {status.users.map((u) => {
                const lastOwner = u.role === "owner" && owners <= 1;
                // 2026-11-05 Ethan · 自己那一行的角色段只读：自己的角色只能由另一个 owner 改。没有放弃 owner 的入口，最后一个 owner 也就降不了（服务端另有 last_owner 闸）
                const self = u.id === me;
                return (
                  <Fragment key={u.id}>
                    <tr>
                      <td>
                        <div className="admin-member-name">
                          {u.name}
                          {self ? <span className="admin-tag">{t("admin.you")}</span> : null}
                          {u.hasPassword === false ? <span className="admin-tag admin-bad">{t("admin.noPassword")}</span> : null}
                        </div>
                        <div className="admin-member-email">{u.email}</div>
                      </td>
                      <td>
                        <span className="acct-segment admin-role" role="group" aria-label={t("admin.role")} title={self ? t("admin.roleSelf") : undefined}>
                          <button type="button" className={u.role === "owner" ? "on" : ""} disabled={!!busy || self} onClick={() => setRole(u, "owner")}>
                            {t("common.owner")}
                          </button>
                          <button type="button" className={u.role === "manager" ? "on" : ""} disabled={!!busy || self} onClick={() => setRole(u, "manager")}>
                            {t("common.member")}
                          </button>
                        </span>
                      </td>
                      <td className="admin-td-actions">
                        {status.can.resetLink && (
                          <button type="button" className="ghost" disabled={!!busy} title={t("admin.resetLinkTitle")} onClick={() => resetLink(u)}>
                            {t("admin.resetPassword")}
                          </button>
                        )}
                        {status.can.removeUser && !self && !lastOwner && (
                          <button type="button" className="ghost admin-remove" disabled={!!busy} onClick={() => remove(u)}>
                            {t("admin.remove")}
                          </button>
                        )}
                      </td>
                    </tr>
                  </Fragment>
                );
              })}
              {pending.map((i) => (
                <tr key={i.id} className="admin-pending">
                  <td>
                    <div className="admin-member-name">
                      {i.email || t("admin.inviteLinkPending")}
                      <span className="admin-tag">{t("admin.invited")}</span>
                    </div>
                    <div className="admin-member-email">
                      {t("admin.invitedBy", { name: i.invitedByName, when: when(i.createdAt) })}
                      {i.expiresAt ? ` · ${t("admin.linkExpires", { when: when(i.expiresAt) })}` : ""}
                    </div>
                  </td>
                  <td>
                    <span className="admin-dim">—</span>
                  </td>
                  <td className="admin-td-actions">
                    <button type="button" className="ghost admin-invite-link" disabled={!!busy} onClick={() => void run(`link:${i.id}`, () => makeLink(i.id, i.email))}>
                      {t("admin.newLink")}
                    </button>
                    <button type="button" className="ghost admin-remove" disabled={!!busy} onClick={() => revoke(i)}>
                      {t("admin.revoke")}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="admin-inline-form admin-invite">
          {teams.length > 1 && (
            <select value={teamId || teams[0]!.id} onChange={(e) => setTeamId(e.target.value)} aria-label={t("admin.inviteTeam")}>
              {teams.map((tm) => (
                <option key={tm.id} value={tm.id}>
                  {tm.name}
                </option>
              ))}
            </select>
          )}
          <button type="button" className="primary" disabled={!!busy} onClick={createLink}>
            {busy === "invite" ? <span className="spinner" /> : t("admin.createInviteLink")}
          </button>
        </div>
        <p className="login-hint admin-note">{teams.length ? t("admin.inviteLinkHint") : t("admin.inviteCreatesTeam", { team: DEFAULT_INVITE_TEAM })}</p>
        {link && (
          <div className="admin-link" role="status">
            <div className="admin-link-head">{t(link.kind === "reset" ? "admin.resetLinkFor" : "admin.linkFor", { email: link.email, when: when(link.expiresAt) })}</div>
            <div className="admin-inline-form">
              <input readOnly value={link.url} aria-label={t(link.kind === "reset" ? "admin.resetLink" : "admin.inviteLink")} onFocus={(e) => e.currentTarget.select()} />
              <button type="button" onClick={() => void copy(link.url)}>
                {t("admin.copy")}
              </button>
            </div>
          </div>
        )}
      </div>
    </Section>
  );
}

function AiKeySection({ status, busy, run }: { status: NodeAdminStatus; busy: string | null; run: Run }) {
  const push = useToastStore((s) => s.push);
  const [key, setKey] = useState("");
  const b = status.billing;
  const state = !b ? t("admin.keyUnavailable") : b.ownKey ? t("admin.keyOwn") : b.hasKey ? t("admin.keyRelay") : t("admin.keyNone");
  const save = (e: FormEvent) => {
    e.preventDefault();
    const k = key.trim();
    if (!k) return;
    void run("key", async () => {
      await nodeAdmin.saveVercelKey(k);
      setKey("");
      await refreshMeta();
      push({ tone: "info", text: t("admin.keySaved") });
    });
  };
  const clear = () =>
    void run("key-clear", async () => {
      const ok = await confirmDialog({ title: t("admin.keyClearTitle"), body: t("admin.keyClearBody"), confirmLabel: t("admin.keyClear"), danger: true });
      if (!ok) return;
      await nodeAdmin.clearVercelKey();
      await refreshMeta();
    });
  return (
    <Section
      id="admin-ai-key"
      title={t("admin.aiKey")}
      actions={
        b?.ownKey ? (
          <button type="button" className="ghost admin-remove" disabled={!!busy} onClick={clear}>
            {t("admin.keyClear")}
          </button>
        ) : null
      }
    >
      <div className="admin-card admin-split">
        <div className="admin-kv">
          <Row label={t("admin.keyState")}>
            <span className={b?.hasKey ? "admin-ok" : undefined}>{state}</span>
          </Row>
          {b && <Row label={t("admin.billingMode")}>{b.mode === "platform" ? t("run.aiBillingModePlatform") : b.mode === "subscription" ? t("run.aiBillingModeSubscription") : "—"}</Row>}
          <p className="login-hint admin-note">{t("admin.keyHint")}</p>
        </div>
        <form className="admin-inline-form admin-key-form" onSubmit={save}>
          <input type="password" value={key} onChange={(e) => setKey(e.target.value)} placeholder={b?.ownKey ? t("admin.keyReplace") : t("admin.keyPlaceholder")} aria-label={t("admin.aiKey")} autoComplete="off" spellCheck={false} />
          <button type="submit" className="primary" disabled={!!busy || key.trim().length < 20}>
            {b?.ownKey ? t("admin.keyReplaceBtn") : t("common.save")}
          </button>
        </form>
      </div>
    </Section>
  );
}
