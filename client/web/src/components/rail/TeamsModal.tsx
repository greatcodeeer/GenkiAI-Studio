import { useEffect, useMemo, useState } from "react";
import { api, confirmDialog, useAuthStore, useProjectsStore, useToastStore } from "@genkiai-studio/shared";
import type { TeamDetail, TeamSeats } from "@genkiai-studio/shared";
import { Avatar, Modal } from "../common/ui.js";
import { IcoX } from "../common/icons.js";
import { MemberVoicePrint } from "./MemberVoicePrint.js";
import { isSubmitEnter } from "../common/keyboard.js";
import { t } from "../../i18n.js";
import { nodeMetaOf } from "../../lib/node-admin.js";

/** 团队管理（owner）：建组 / 邀请入组 / 开放项目 / 移除成员。
 *  普通成员打开时只读展示自己所属的组。 */
export function TeamsModal({ onClose }: { onClose: () => void }) {
  const me = useAuthStore((s) => s.user);
  // 2026-11-04 用户名制 · 自节点上登录名可以是用户名（已注册成员按用户名直接进组）；Space / 母舰仍只收邮箱
  const passwordAuth = useAuthStore((s) => !!nodeMetaOf(s.meta).passwordAuth);
  const loginOk = (v: string): boolean => (passwordAuth ? /^[a-z0-9][a-z0-9._-]{1,31}$/i.test(v.trim()) || v.includes("@") : v.includes("@"));
  const projects = useProjectsStore((s) => s.projects);
  // 主项目仅 admin 组可见，不进普通团队的分配列表
  const assignable = projects.filter((p) => !p.isMain);
  const push = useToastStore((s) => s.push);
  const [teams, setTeams] = useState<TeamDetail[]>([]);
  // AUDIT 97670409 #3 · 未过滤的全量（含 Admin 组）：席位豁免要按服务端同一口径算，Admin 只在显示层过滤
  const [allTeams, setAllTeams] = useState<TeamDetail[]>([]);
  // 2026-09-13 · 席位数（档位成员上限）：null = 不设上限（母舰 / 老服务端）
  const [seats, setSeats] = useState<TeamSeats | null>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [email, setEmail] = useState("");
  const [newTeam, setNewTeam] = useState("");
  const [creating, setCreating] = useState(false);
  const isOwner = me?.role === "owner";
  const seatsFull = !!seats && seats.limit !== null && seats.used >= seats.limit;
  // AUDIT bdfcb7e8 #9 · 已在席的人（任一团队的成员 / 未认领邀请、owner 自己）再进别的团队不占新席位（服务端同一豁免）：满席只拦**新邮箱**
  const seatEmails = useMemo(
    () => new Set([...allTeams.flatMap((t) => [...t.members.map((m) => m.email.toLowerCase()), ...(t.invites ?? []).map((i) => i.email.toLowerCase())]), ...(me?.email ? [me.email.toLowerCase()] : [])]),
    [allTeams, me?.email],
  );
  const needsSeat = seatsFull && !seatEmails.has(email.trim().toLowerCase());

  const reload = async () => {
    try {
      // Admin 组是系统组（不支持邀请/配置），管理面板不展示
      const out = await api.teamsWithSeats();
      const list = out.teams.filter((t) => !t.isAdmin);
      setAllTeams(out.teams);
      setTeams(list);
      setSeats(out.seats);
      setActiveId((cur) => (list.some((t) => t.id === cur) ? cur : (list[0]?.id ?? null)));
    } catch {
      /* toast 由全局 err 兜底 */
    }
  };
  useEffect(() => {
    void reload();
  }, []);

  const active = teams.find((t) => t.id === activeId) ?? null;

  const createTeam = async () => {
    const name = newTeam.trim();
    if (!name) return setCreating(false);
    try {
      const t = await api.createTeam(name);
      setNewTeam("");
      setCreating(false);
      await reload();
      setActiveId(t.id);
    } catch (err) {
      push({ tone: "error", text: err instanceof Error ? err.message : t("common.createFailed") });
    }
  };

  const invite = async () => {
    if (!active || !loginOk(email)) return;
    // AUDIT 97670409 #3 · 回车路径与按钮同一道闸：满席的新邮箱在这里就停（不发一次注定 400 的请求）
    if (needsSeat && seats && seats.limit !== null) {
      push({ tone: "error", text: t("teams.seatsFull", { used: seats.used + 1, limit: seats.limit + 1, plan: seats.name ?? seats.tier ?? "" }) });
      return;
    }
    const addr = email.trim();
    try {
      const out = await api.inviteToTeam(active.id, addr);
      push({
        tone: "success",
        text: out.joined ? t("teams.memberAdded", { name: out.user?.name ?? addr, team: active.name }) : t("teams.invited", { email: addr, team: active.name }),
      });
      setEmail("");
      await reload();
    } catch (err) {
      push({ tone: "error", text: err instanceof Error ? err.message : t("common.inviteFailed") });
    }
  };

  const toggleProject = async (projectId: string) => {
    if (!active || active.isAdmin) return;
    const adding = !active.projectIds.includes(projectId);
    const next = adding ? [...active.projectIds, projectId] : active.projectIds.filter((p) => p !== projectId);
    // 乐观更新
    setTeams((ts) => ts.map((t) => (t.id === active.id ? { ...t, projectIds: next } : t)));
    try {
      await api.setTeamProjects(active.id, next);
      const name = projects.find((p) => p.id === projectId)?.name ?? projectId;
      push({ tone: "success", text: adding ? t("teams.projectAdded", { project: name, team: active.name }) : t("teams.projectRemoved", { project: name, team: active.name }) });
    } catch (err) {
      push({ tone: "error", text: err instanceof Error ? err.message : t("common.saveFailed") });
      await reload();
    }
  };

  return (
    <Modal onClose={onClose}>
      <div className="teams-modal">
        <div className="teams-side">
          <div className="teams-side-head">{t("teams.title")}</div>
          {teams.map((t) => (
            <div key={t.id} className={`teams-side-item ${t.id === activeId ? "on" : ""}`} onClick={() => setActiveId(t.id)}>
              <span className="name">{t.name}</span>
              <span className="count">{t.members.length}</span>
            </div>
          ))}
          {isOwner &&
            (creating ? (
              <input
                autoFocus
                placeholder={t("teams.teamNamePlaceholder")}
                value={newTeam}
                onChange={(e) => setNewTeam(e.target.value)}
                onKeyDown={(e) => {
                  if (isSubmitEnter(e)) void createTeam();
                  if (e.key === "Escape") setCreating(false);
                }}
                onBlur={() => void createTeam()}
                style={{ margin: "6px 8px", fontSize: 13 }}
              />
            ) : (
              <button className="ghost" style={{ margin: "6px 8px", borderStyle: "dashed", borderWidth: 1 }} onClick={() => setCreating(true)}>
                {t("teams.newTeam")}
              </button>
            ))}
        </div>

        <div className="teams-main">
          {!active ? (
            <div className="q-empty">{t("teams.empty")}</div>
          ) : (
            <>
              <div className="teams-main-head">
                <b>{active.name}</b>
                <span className="spacer" />
                {isOwner && (
                  <button
                    className="ghost team-del"
                    onClick={async () => {
                      const ok = await confirmDialog({
                        title: t("teams.deleteTitle", { name: active.name }),
                        body: t("teams.deleteBody"),
                        confirmLabel: t("common.delete"),
                        danger: true,
                      });
                      if (!ok) return;
                      await api.deleteTeam(active.id);
                      push({ tone: "success", text: t("teams.deleted", { name: active.name }) });
                      await reload();
                    }}
                  >
                    {t("common.delete")}
                  </button>
                )}
              </div>

              <div className="section-label">{t("teams.members", { count: active.members.length })}</div>
              {active.members.map((m) => (
                <div key={m.id} className="member-row">
                  <Avatar name={m.name} url={m.avatarUrl} />
                  <b>{m.name}</b>
                  <span className="em">{m.email}</span>
                  {/* 声纹就挂在邮箱后面（Ethan 第五次拍板）。admin 组不给 ——
                      它是系统组，服务端对它的所有子路由一律 admin_team，点了只会报错。 */}
                  {!active.isAdmin && (
                    <MemberVoicePrint
                      teamId={active.id}
                      userId={m.id}
                      memberName={m.name}
                      print={(active.voicePrints ?? []).find((v) => v.userId === m.id)}
                      canEdit={isOwner}
                      onChanged={reload}
                    />
                  )}
                  {m.role === "owner" && <span className="tag mint">{t("common.owner")}</span>}
                  {isOwner && !(active.isAdmin && m.id === me?.id) && m.id !== me?.id && (
                    <button
                      className="ghost"
                      title={t("teams.removeMember")}
                      onClick={async () => {
                        // 二次确认（Ethan 2026-08-01）：这颗 × 就挨着声纹控件，误点的代价是
                        // 把人和他录好的声纹一起删掉（T40 的 A 案），而两者都不可撤销。
                        const ok = await confirmDialog({
                          title: t("teams.removeMemberTitle", { name: m.name, team: active.name }),
                          body: t("teams.removeMemberBody"),
                          confirmLabel: t("teams.removeMemberConfirm"),
                          danger: true,
                        });
                        if (!ok) return;
                        await api.removeTeamMember(active.id, m.id);
                        await reload();
                      }}
                    >
                      <IcoX size={13} />
                    </button>
                  )}
                </div>
              ))}
              {(active.invites ?? []).map((i) => (
                <div key={i.id} className="member-row pending">
                  <span className="avatar pend">@</span>
                  <b>{i.email}</b>
                  <span className="em">{t("teams.invitedPending")}</span>
                  {isOwner && (
                    <button
                      className="ghost"
                      title={t("teams.revokeInvite")}
                      onClick={async () => {
                        await api.removeInvite(i.id);
                        push({ tone: "success", text: t("teams.revoked", { email: i.email }) });
                        await reload();
                      }}
                    >
                      <IcoX size={13} />
                    </button>
                  )}
                </div>
              ))}
              {isOwner && (
                <div className="invite-form" data-seats={seats ? `${seats.used}/${seats.limit ?? "∞"}` : undefined}>
                  <input
                    placeholder={passwordAuth ? t("teams.loginPlaceholder") : t("teams.emailPlaceholder")}
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    onKeyDown={(e) => {
                      if (isSubmitEnter(e)) void invite();
                    }}
                  />
                  <button className="primary" onClick={() => void invite()} disabled={!loginOk(email) || needsSeat} data-testid="team-invite-btn">
                    {t("teams.invite")}
                  </button>
                </div>
              )}
              {/* 2026-09-13 · 档位席位；满了说清出路（移人 / 撤邀），不设上限的机器不画。2026-10-12 Ethan：显示含主人的账号总数
                  （线上的 used / limit 仍是 owner 之外的人数，这里各加 owner 一个：Standard 共 6、Pro 共 20，与邮箱上限同数） */}
              {seats && seats.limit !== null && (
                <div className={`section-label seats${seatsFull ? " full" : ""}`} data-testid="team-seats">
                  {seatsFull
                    ? t("teams.seatsFull", { used: seats.used + 1, limit: seats.limit + 1, plan: seats.name ?? seats.tier ?? "" })
                    : t("teams.seats", { used: seats.used + 1, limit: seats.limit + 1, plan: seats.name ?? seats.tier ?? "" })}
                </div>
              )}

              {!active.isAdmin && (
                <>
                  <div className="section-label">{t("teams.projectsOpen", { open: active.projectIds.length, total: assignable.length })}</div>
                  <div className="teams-projects">
                    {assignable.map((p) => (
                      <label key={p.id} className="teams-proj-row">
                        <input
                          type="checkbox"
                          checked={active.projectIds.includes(p.id)}
                          disabled={!isOwner}
                          onChange={() => void toggleProject(p.id)}
                        />
                        <span>{p.name}</span>
                      </label>
                    ))}
                  </div>
                </>
              )}
            </>
          )}
        </div>
      </div>
    </Modal>
  );
}
