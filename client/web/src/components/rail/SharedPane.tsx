/**
 * 2026-09-17 · Library → Shared 子 tab（共享域，Ethan 拍板）。
 *
 * - 清单 = 我看得见的共享域（useDomainsStore：auth 后一帧 `domains` 下发、变更再推；进面板时再 GET 一次兜底）：
 *   名字 · N projects · 成员项目小 chip。点一行 ⇒ 该域目录以 `FolderPane` 的 `domain` 数据源展开（可写：上传 /
 *   建目录 / 拖拽 / 右键改名删除，与公司库同一套交互），顶部一条「‹ Shared」回清单。
 * - 管理只给 owner（`canManage` 由服务端按 role 算；iOS 的同一套在 mobile 的 DomainEditSheet）：底部「New shared domain」+ 行内 Edit ⇒
 *   `DomainEditModal`（名字 / cross-read 开关 / 成员项目勾选（含主项目，它入域是单向的）/ 两击确认的 Retire）。写完不等 WS 帧：立刻经 shared 的 `reloadDomains()` 回灌一次（帧到了再灌一次也无害；过了租户边界才回来的清单丢掉）。
 * - 选中的域记在模块级变量：切去别的子 tab 再切回，仍停在那个域。
 * - zustand 红线：selector 只取 `s.domains` / `s.projects`，派生（成员名、候选项目）在组件里算。
 */
import { useEffect, useState } from "react";
import { api, reloadDomains, useAuthStore, useDomainsStore, useProjectsStore, useToastStore } from "@genkiai-studio/shared";
import type { DomainInfo, ProjectInfo } from "@genkiai-studio/shared";
import { FolderPane, LibraryEmpty } from "./LibraryPane.js";
import { useIsDemo } from "../common/DemoBand.js";
import { IcoChevronRight, IcoUsers } from "../common/icons.js";
import { t } from "../../i18n.js";

let lastSelectedDomain: string | null = null;

/** probe 钩子（FolderPane initialMenu 同款理由）：静态渲染跑不了点击，探针经 props 把"选中某域"/"弹窗打开"置成初态。 */
export function SharedPane({ initialSelected, initialEdit }: { initialSelected?: string | null; initialEdit?: "new" | string } = {}) {
  const domains = useDomainsStore((s) => s.domains);
  const projects = useProjectsStore((s) => s.projects);
  const isOwner = useAuthStore((s) => s.user?.role === "owner");
  // 2026-10-28 · 演示账号：共享域的写（/api/domains*）服务端拒 ⇒ 行上的 Edit 不画（域内文件由 FolderPane 自己按只读画）
  const demo = useIsDemo();
  const [selected, setSelectedState] = useState<string | null>(initialSelected === undefined ? lastSelectedDomain : initialSelected);
  const [editing, setEditing] = useState<"new" | DomainInfo | null>(() =>
    initialEdit === "new" ? "new" : initialEdit ? (domains.find((d) => d.id === initialEdit) ?? null) : null,
  );
  useEffect(() => {
    void reloadDomains().catch(() => undefined);
  }, []);
  const setSelected = (id: string | null) => {
    lastSelectedDomain = id;
    setSelectedState(id);
  };
  const current = selected ? (domains.find((d) => d.id === selected) ?? null) : null;
  // 域被撤销 / 不再可见（applyDomains 把它从清单里拿掉）⇒ 自动回清单
  useEffect(() => {
    if (selected && !current) setSelected(null);
  }, [selected, current]);
  const nameOf = (pid: string): string => projects.find((p) => p.id === pid)?.name ?? pid;

  return (
    <>
      {current ? (
        <>
          <div className="library-domain-head">
            <button className="ghost library-domain-back" onClick={() => setSelected(null)}>
              ‹ {t("library.sub.shared")}
            </button>
            <span className="library-domain-title" title={current.id}>
              <IcoUsers size={13} />
              {current.name}
            </span>
            {current.canManage && !demo && (
              <button className="ghost library-domain-edit" onClick={() => setEditing(current)}>
                {t("library.sharedEdit")}
              </button>
            )}
          </div>
          <FolderPane key={current.id} domain={{ id: current.id, name: current.name }} />
        </>
      ) : (
        <>
          <div className="library-list library-domain-list">
            {domains.length === 0 ? (
              <LibraryEmpty icon={<IcoUsers size={20} />} title={t("library.sharedTitle")} sub={t("library.sharedEmpty")} />
            ) : (
              // 2026-10-27 · 与 Folder 同一张分组卡片（duo mockup）：图标块 + 名字 / 「N projects + 成员 chip」+ 行尾 Edit（owner）与 chevron
              <div className="library-group">
                {domains.map((d) => (
                  <div
                    key={d.id}
                    className="library-domain-row"
                    role="button"
                    tabIndex={0}
                    title={d.id}
                    onClick={() => setSelected(d.id)}
                    onKeyDown={(e) => {
                      // 键盘与点击同一条路；焦点在行内 Edit 上时的回车归 Edit 自己
                      if (e.target !== e.currentTarget || (e.key !== "Enter" && e.key !== " ")) return;
                      e.preventDefault();
                      setSelected(d.id);
                    }}
                  >
                    <span className="library-domain-ic">
                      <IcoUsers size={17} />
                    </span>
                    <span className="library-domain-text">
                      <span className="library-domain-name">{d.name}</span>
                      <span className="library-domain-sub">
                        <span className="library-domain-meta">{t("library.sharedProjects", { n: d.projectIds.length })}</span>
                        {d.projectIds.map((pid) => (
                          <span key={pid} className="library-domain-chip" title={pid}>
                            {nameOf(pid)}
                          </span>
                        ))}
                      </span>
                    </span>
                    {d.canManage && !demo && (
                      <button
                        className="row-btn library-domain-edit"
                        title={t("library.sharedEdit")}
                        onClick={(e) => {
                          e.stopPropagation();
                          setEditing(d);
                        }}
                      >
                        {t("library.sharedEdit")}
                      </button>
                    )}
                    <IcoChevronRight size={15} className="library-domain-chev" />
                  </div>
                ))}
              </div>
            )}
          </div>
          {isOwner && (
            <div className="library-new library-domain-new">
              <button onClick={() => setEditing("new")}>{t("library.sharedNew")}</button>
            </div>
          )}
        </>
      )}
      {editing && (
        <DomainEditModal
          domain={editing === "new" ? null : editing}
          projects={projects}
          onClose={() => setEditing(null)}
          onRetired={(id) => {
            if (selected === id) setSelected(null);
          }}
        />
      )}
    </>
  );
}

/** 建域 / 改域弹层。成员候选 = 我看得见的全部项目（2026-10-03 起含主项目：它只拿域目录，不与兄弟互挂 —— 勾选行下一句说明）。
 *  Retire 两击确认（首击只把按钮换成确认文案）；退休 = 服务端把目录改名 `.retired-<ts>`，不删。 */
export function DomainEditModal({ domain, projects, onClose, onRetired }: { domain: DomainInfo | null; projects: ProjectInfo[]; onClose: () => void; onRetired: (id: string) => void }) {
  const push = useToastStore((s) => s.push);
  const [name, setName] = useState(domain?.name ?? "");
  const [crossRead, setCrossRead] = useState(domain?.crossRead ?? true);
  const [members, setMembers] = useState<ReadonlySet<string>>(() => new Set(domain?.projectIds ?? []));
  const [busy, setBusy] = useState(false);
  const [armRetire, setArmRetire] = useState(false);
  const candidates = projects;
  const toggle = (id: string) =>
    setMembers((prev) => {
      const n = new Set(prev);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  const canSave = name.trim().length > 0 && members.size > 0 && !busy;

  const save = async () => {
    if (!canSave) return;
    setBusy(true);
    try {
      const projectIds = candidates.filter((p) => members.has(p.id)).map((p) => p.id);
      const out = domain
        ? await api.updateDomain(domain.id, { name: name.trim(), crossRead, projectIds })
        : await api.createDomain({ name: name.trim(), projectIds, crossRead });
      if (!out.ok) {
        push({ tone: "error", text: out.message ?? t("library.sharedFailed") });
        return;
      }
      await reloadDomains().catch(() => undefined);
      push({ tone: "success", text: t("library.sharedSaved", { name: out.domain?.name ?? name.trim() }) });
      onClose();
    } catch (err) {
      push({ tone: "error", text: err instanceof Error ? err.message : t("library.sharedFailed") });
    } finally {
      setBusy(false);
    }
  };

  const retire = async () => {
    if (!domain || busy) return;
    if (!armRetire) {
      setArmRetire(true);
      return;
    }
    setBusy(true);
    try {
      // 2026-09-17 review：业务失败走 200 + ok:false（如 dir_busy：目录封存失败、库行未动）—— 不能按「没抛」当成功。
      const out: { ok: boolean; code?: string; message?: string } = await api.deleteDomain(domain.id);
      if (!out.ok) {
        push({ tone: "error", text: out.message ?? t("library.sharedFailed") });
        setArmRetire(false);
        return;
      }
      await reloadDomains().catch(() => undefined);
      push({ tone: "success", text: t("library.sharedRetired", { name: domain.name }) });
      onRetired(domain.id);
      onClose();
    } catch (err) {
      push({ tone: "error", text: err instanceof Error ? err.message : t("library.sharedFailed") });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal library-custom-modal library-domain-modal">
        <h3>{domain ? t("library.sharedEditTitle", { name: domain.name }) : t("library.sharedNew")}</h3>
        <label className="fld">
          <span>{t("library.sharedName")}</span>
          <input value={name} autoFocus maxLength={60} placeholder={t("library.sharedNamePh")} onChange={(e) => setName(e.target.value)} />
        </label>
        <label className="fld library-domain-toggle">
          <span>{t("library.sharedCrossRead")}</span>
          <span className="library-domain-check">
            <input type="checkbox" checked={crossRead} onChange={(e) => setCrossRead(e.target.checked)} />
            <span className="library-domain-hint">{t("library.sharedCrossReadHint")}</span>
          </span>
        </label>
        <div className="fld">
          <span>{t("library.sharedMembers")}</span>
          {candidates.length === 0 ? (
            <span className="library-domain-hint">{t("library.sharedNoProjects")}</span>
          ) : (
            <div className="library-domain-members">
              {candidates.map((p) => (
                <label key={p.id} className="library-domain-member" title={p.id}>
                  <input type="checkbox" checked={members.has(p.id)} onChange={() => toggle(p.id)} />
                  <span>{p.name}</span>
                  {p.isMain && <span className="library-domain-hint">{t("library.sharedMainHint")}</span>}
                </label>
              ))}
            </div>
          )}
        </div>
        <div className="modal-actions">
          {domain && (
            <button className="ghost danger library-domain-retire" disabled={busy} onClick={() => void retire()}>
              {armRetire ? t("library.sharedRetireConfirm") : t("library.sharedRetire")}
            </button>
          )}
          <span className="spacer" />
          <button className="ghost" onClick={onClose}>
            {t("common.cancel")}
          </button>
          <button className="primary" disabled={!canSave} onClick={() => void save()}>
            {domain ? t("library.sharedSave") : t("library.create")}
          </button>
        </div>
      </div>
    </div>
  );
}
