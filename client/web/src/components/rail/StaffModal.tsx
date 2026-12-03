import { effortLabel, useAssistantPin } from "@genkiai-studio/shared";
/**
 * StaffModal —— Assistant（席位）管理弹窗。
 *
 * 2026-09-07 Ethan 拍板共享 Staff 整体退役：从前的管理面五项（巡视 cron / 可见收窄 / 预算 / 静默 / 启停）
 * 随之删除，只剩 名字 / 头像（2026-09-08 bloub）/ 职责 prompt / 模型 + T237 的长期记忆管理面 + 删除。任何成员建/管/删自己的
 * Assistant（服务端只认主人）——这里不做权限判断。
 */
import { useEffect, useRef, useState } from "react";
import { addStaffConfirmed, api, confirmDialog, isMyAide, removeStaff, setStaffMuted, setStaffPin, staffRoomKey, startNewChatFor, updateStaffConfirmed, useActiveProjectStore, useAuthStore, usePluginsStore, useProjectsStore, useServerErrorStore, useStaffStore, useTeamsStore, type StaffInfo } from "@genkiai-studio/shared";
import type { StaffMemorySummary } from "@genkiai-studio/shared/types";
import { AVATAR_COLORS, AVATAR_EXPRESSIONS, AVATAR_SHAPES, avatarOf, COLOR_BY_ID, pickUnusedAvatarColor, type ResolvedAvatar } from "@genkiai-studio/shared/bloub";
import { BloubAvatar } from "../common/BloubAvatar.js";
import { IcoRoomClean, IcoRoomMute, IcoRoomPin } from "../common/icons.js";
import { sharingHistoryNote } from "../plugins/plugin-model.js";
import { t } from "../../i18n.js";

/** 弹窗右上角的席位房三动作（2026-09-24 Ethan 直改：从 Assistant 行搬来，行尾按钮太多挤掉名字）。
 *  图标与顺序照 iOS `RoomSettingsActions`：clean → pin → mute；选中态同款 accent 底。状态从 store 现读（弹窗开着时切换要立即反映）。
 *  清空：按**这只席位的房间键**发 chat.new（不依赖该房是否活跃）。忙态守卫：活跃房沿用 ContextRow.canReset 同一条判据即时禁用；
 *  非活跃房由服务端 engine_busy 拒绝 + toast（既有）。AUDIT a75dfcfd #5 · 清空整房归主人（服务端同样拒成员的 chat.new）：共享来的席位不给这颗钮。 */
/** 「Clear this chat?」确认 ⇒ 按这只席位的房间键发 chat.new。设置弹窗的清空钮与聊天卡标题行的清空钮（ChatWorkspaceHeader）共用。 */
export function confirmClearStaffChat(staffId: string): void {
  void confirmDialog({
    title: t("chat.clearStaffConfirmTitle"),
    body: t("chat.clearStaffConfirmBody"),
    confirmLabel: t("chat.clearStaff"),
  }).then((ok) => {
    if (ok) startNewChatFor(staffRoomKey(staffId));
  });
}

export function StaffRoomActions({ staff }: { staff: StaffInfo }) {
  const me = useAuthStore((s) => s.user);
  const current = useStaffStore((s) => s.staffs.find((x) => x.id === staff.id)) ?? staff;
  const active = useProjectsStore((s) => s.activeId) === staffRoomKey(current.id);
  const aiTyping = useActiveProjectStore((st) => st.aiTyping);
  const turnActivity = useActiveProjectStore((st) => st.turn.activity);
  const clearBusy = active && (aiTyping || turnActivity !== "idle");
  const requestClear = () => {
    if (clearBusy) return;
    confirmClearStaffChat(current.id);
  };
  return (
    <span className="staff-room-actions" data-testid="staff-room-actions">
      {isMyAide(current, me?.id) && (
        <button
          type="button"
          className="staff-clear-btn"
          disabled={clearBusy}
          aria-label={t("chat.clearStaff")}
          title={clearBusy ? t("chat.clearStaffBusy") : t("chat.clearStaffTitle")}
          onClick={requestClear}
        >
          <IcoRoomClean size={16} />
        </button>
      )}
      <button
        type="button"
        className={`staff-pin-btn ${current.pinned ? "on" : ""}`}
        aria-pressed={!!current.pinned}
        title={current.pinned ? t("rail.unpin") : t("rail.pin")}
        onClick={() => setStaffPin(current.id, !current.pinned)}
      >
        <IcoRoomPin size={16} />
      </button>
      <button
        type="button"
        className={`staff-mute-btn ${current.muted ? "on" : ""}`}
        aria-pressed={!!current.muted}
        title={current.muted ? t("rail.staffNotifyOff") : t("rail.staffNotifyOn")}
        onClick={() => setStaffMuted(current.id, !current.muted)}
      >
        <IcoRoomMute size={16} />
      </button>
    </span>
  );
}

export function StaffModal({ staff, onClose }: { staff: StaffInfo | null; onClose: () => void }) {
  const [name, setName] = useState(staff?.name ?? "");
  const [prompt, setPrompt] = useState(staff?.prompt ?? "");
  // 2026-09-17 Ethan：Assistant 不在这里选模型 —— 跑的是目录的 staff 默认档 + 它的 effort：管理员在 Model configuration 的
  // Assistant 块定了就是那一档（服务端把它写进目录：`defaultFor: ["staff"]` + `assistantEffort`），没定就是发布默认（high）。
  // 这里只把钉的是什么用小字标出来（取服务端 meta 的目录 = 这台 Studio 真正跑的那档），保存不带 model。
  const pin = useAssistantPin();
  // 2026-09-08 Ethan · 头像（bloub）：编辑 = 该席位现有头像（老记录按 id 兜底）；新建 = 圆 / 中性 + 我名下还没用过的颜色
  //（与服务端自动分配同一判据，所以预览里看到的就是建出来的那枚）。
  const me = useAuthStore((s) => s.user);
  // selector 只取 store 里的稳定引用（`s.staffs`），派生数组在组件里算：zustand v5 的 selector 若每次返回新数组，
  // useSyncExternalStore 会判快照永远不同而无限重渲（Maximum update depth exceeded）——2026-09-08 web 端「点设置页面空白」正是它。
  const staffs = useStaffStore((s) => s.staffs);
  const usedColors = staffs.filter((x) => isMyAide(x, me?.id)).map((x) => avatarOf(x).color);
  const [avatar, setAvatar] = useState<ResolvedAvatar>(() => (staff ? avatarOf(staff) : { shape: "cercle", color: pickUnusedAvatarColor(usedColors), expression: "neutre" }));
  // 2026-09-11 Ethan（直改⑳）· 可见范围：私人（空）/ 共享给勾选的 team。候选 = teams store 里我所在的组（owner 收全部组、
  // 成员收所属组；members 在场时按成员资格再筛一遍——服务端照样校验）。整份随 Save 一起写回（staff.update.patch.teamIds）。
  const teams = useTeamsStore((s) => s.teams);
  const shareableTeams = teams.filter((tm) => !tm.members || tm.members.some((m) => m.id === me?.id));
  const [teamIds, setTeamIds] = useState<string[]>(() => staff?.teamIds ?? []);
  const toggleTeam = (id: string) => setTeamIds((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]));
  // 可见范围下面总多一句：共享之后队友看得到之前的消息；服务端给了哪几格插件就接上从邮箱 / iPhone 读到的东西，
  // 有 iPhone 这一格时再说明「共享过的 Assistant 不能再用 iPhone，改回私人也一样」（`sharingHistoryNote`）。
  const plugins = usePluginsStore((s) => s.plugins);
  const historyHint = sharingHistoryNote(plugins);
  // T237 · 席位记忆管理面（只有主人打得开这个弹窗；服务端再按 ownerUserId 判一次）
  const [memory, setMemory] = useState<StaffMemorySummary | null>(null);
  const [memoryBusy, setMemoryBusy] = useState(false);
  const [memoryNote, setMemoryNote] = useState<string>("");
  const [confirmClear, setConfirmClear] = useState(false);
  const loadMemory = async () => {
    if (!staff) return;
    setMemoryBusy(true);
    setMemoryNote("");
    try {
      setMemory(await api.staffMemorySummary(staff.id));
    } catch (err) {
      setMemory(null);
      setMemoryNote(t("staff.memoryFailed", { reason: err instanceof Error ? err.message : String(err) }));
    } finally {
      setMemoryBusy(false);
    }
  };
  const clearMemory = async () => {
    if (!staff) return;
    setMemoryBusy(true);
    setMemoryNote("");
    try {
      await api.staffMemoryClear(staff.id);
      setConfirmClear(false);
      setMemoryNote(t("staff.memoryCleared"));
      setMemory(await api.staffMemorySummary(staff.id));
    } catch (err) {
      setMemoryNote(t("staff.memoryFailed", { reason: err instanceof Error ? err.message : String(err) }));
    } finally {
      setMemoryBusy(false);
    }
  };

  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const save = async () => {
    if (!name.trim() || saving) return;
    setSaving(true);
    setSaveError("");
    try {
      if (!staff) await addStaffConfirmed(name.trim(), prompt.trim() || undefined, undefined, avatar);
      else await updateStaffConfirmed(staff.id, { name: name.trim(), prompt, avatar, teamIds });
      onClose();
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : "Save failed");
    } finally {
      setSaving(false);
    }
  };

  // 删除发出后等结果：这只从 staff 帧里消失 ⇒ 关弹窗；服务端拒了（err 帧，原话走全局 toast）⇒ 弹窗留着、删除钮放开
  const [removing, setRemoving] = useState(false);
  const removeErrSeq = useRef(0);
  const errSeq = useServerErrorStore((s) => s.seq);
  const listed = useStaffStore((s) => !!staff && s.staffs.some((x) => x.id === staff.id));
  useEffect(() => {
    if (removing && !listed) onClose();
  }, [removing, listed, onClose]);
  useEffect(() => {
    if (removing && errSeq !== removeErrSeq.current) setRemoving(false);
  }, [removing, errSeq]);

  const del = async () => {
    if (!staff || saving || removing) return;
    const ok = await confirmDialog({
      title: t("settings.deleteTitle", { name: staff.name }),
      body: t("staff.deleteBody"),
      confirmLabel: t("common.delete"),
      danger: true,
      requiredText: staff.name,
    });
    if (!ok) return;
    removeErrSeq.current = useServerErrorStore.getState().seq;
    if (removeStaff(staff.id)) setRemoving(true);
  };

  // 2026-09-24 audit#1 major · 共享来的席位（非主人）：只给个人的置顶 / 静音 + 一句说明，与 iOS StaffSheet 非主人分支同构；
  // 编辑表单、记忆、删除、清空一律不出现（服务端同样只认主人）。hooks 都在上面无条件跑过，这里分支安全。
  if (staff && !isMyAide(staff, me?.id)) {
    return (
      <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
        <div className="modal staff-modal staff-modal-shared" data-testid="staff-modal-shared">
          <div className="staff-modal-head">
            <h3>{t("staff.editTitle", { name: staff.name })}</h3>
            <StaffRoomActions staff={staff} />
          </div>
          <p className="hint">{t("staff.sharedMemberHint")}</p>
          <div className="modal-actions">
            <div className="spacer" />
            <button className="ghost" onClick={onClose}>
              {t("common.close")}
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal staff-modal">
        <div className="staff-modal-head">
          <h3>{staff ? t("staff.editTitle", { name: staff.name }) : t("staff.newTitle")}</h3>
          {staff && <StaffRoomActions staff={staff} />}
        </div>

        <label className="fld">
          <span>{t("staff.name")}</span>
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder={t("staff.namePh")} maxLength={40} />
        </label>

        <div className="fld staff-avatar-fld" data-testid="staff-avatar">
          <span>{t("staff.avatar")}</span>
          <div className="staff-avatar-editor">
            <div className="staff-avatar-preview">
              <BloubAvatar avatar={avatar} size={96} title={name || t("staff.avatar")} />
            </div>
            <div className="staff-avatar-pickers">
              <div className="staff-avatar-row">
                <span className="hint">{t("staff.avatarShape")}</span>
                <div className="staff-avatar-options">
                  {AVATAR_SHAPES.map((id) => (
                    <button type="button" key={id} className={`staff-avatar-opt ${avatar.shape === id ? "on" : ""}`} title={id} onClick={() => setAvatar({ ...avatar, shape: id })}>
                      <BloubAvatar avatar={{ ...avatar, shape: id }} size={34} animate={false} />
                    </button>
                  ))}
                </div>
              </div>
              <div className="staff-avatar-row">
                <span className="hint">{t("staff.avatarColor")}</span>
                <div className="staff-avatar-options">
                  {AVATAR_COLORS.map((id) => (
                    <button
                      type="button"
                      key={id}
                      className={`staff-avatar-swatch ${avatar.color === id ? "on" : ""}`}
                      title={id}
                      style={{ background: COLOR_BY_ID.get(id)?.hex }}
                      onClick={() => setAvatar({ ...avatar, color: id })}
                    />
                  ))}
                </div>
              </div>
              <div className="staff-avatar-row">
                <span className="hint">{t("staff.avatarExpression")}</span>
                <div className="staff-avatar-options">
                  {AVATAR_EXPRESSIONS.map((id) => (
                    <button type="button" key={id} className={`staff-avatar-opt ${avatar.expression === id ? "on" : ""}`} title={id} onClick={() => setAvatar({ ...avatar, expression: id })}>
                      <BloubAvatar avatar={{ ...avatar, expression: id }} size={34} animate={false} frozenAt={1.4} />
                    </button>
                  ))}
                </div>
              </div>
            </div>
          </div>
        </div>

        <label className="fld">
          <span>{t("staff.prompt")}</span>
          {/* T164 · 12 行（Ethan 2026-08-23 拍板 B）。**拖拽由 CSS 显式关掉** —— 从前这一格
              从没声明过 `resize`，用的是浏览器 UA 默认 `resize: both`，等于把决定权让给了 UA。 */}
          <textarea value={prompt} onChange={(e) => setPrompt(e.target.value)} rows={12} placeholder={t("staff.promptPh")} />
        </label>

        <div className="fld">
          <span>{t("staff.model")}</span>
          {/* 2026-09-17 Ethan：不再从名单里选（T164 的下拉退役）。钉的是目录的 staff 默认档 + 它的 effort（没有档位的模型只写模型名），
              只读一行小字（Ethan：不要第二行说明）；没有任何输入控件，服务端也不再从这里收 model。 */}
          <p className="hint" data-testid="staff-model">{pin.effort ? t("staff.modelPinned", { model: pin.label, effort: effortLabel(pin.effort) }) : pin.label}</p>
        </div>

        {staff && (
          <div className="fld staff-visibility" data-testid="staff-visibility">
            <span>{t("staff.visibility")}</span>
            <p className="hint">{t("staff.visibilityHint")}</p>
            <p className="hint" data-testid="staff-visibility-history">{historyHint}</p>
            <p className="staff-share-state" data-testid="staff-visibility-state">
              {teamIds.length === 0 ? t("staff.visibilityPrivate") : t("staff.visibilityShared", { teams: shareableTeams.filter((tm) => teamIds.includes(tm.id)).map((tm) => tm.name).join(", ") || String(teamIds.length) })}
            </p>
            {shareableTeams.length === 0 ? (
              <p className="hint">{t("staff.visibilityNoTeams")}</p>
            ) : (
              <div className="staff-share-list">
                {shareableTeams.map((tm) => (
                  <label key={tm.id} className="staff-share-team">
                    <input type="checkbox" checked={teamIds.includes(tm.id)} onChange={() => toggleTeam(tm.id)} data-testid={`staff-share-${tm.id}`} />
                    <span>{tm.name}</span>
                  </label>
                ))}
              </div>
            )}
          </div>
        )}

        {staff && (
          <div className="fld staff-memory" data-testid="staff-memory">
            <span>{t("staff.memory")}</span>
            <p className="hint">{t("staff.memoryHint")}</p>
            <div className="staff-memory-actions">
              <button type="button" className="ghost" disabled={memoryBusy} onClick={() => void loadMemory()} data-testid="staff-memory-summary">
                {memory ? t("staff.memoryRefresh") : t("staff.memorySummary")}
              </button>
              {confirmClear ? (
                <button type="button" className="danger" disabled={memoryBusy} onClick={() => void clearMemory()} data-testid="staff-memory-clear-confirm">
                  {t("staff.memoryClearConfirm")}
                </button>
              ) : (
                <button type="button" className="ghost danger-ghost" disabled={memoryBusy} onClick={() => setConfirmClear(true)} data-testid="staff-memory-clear">
                  {t("staff.memoryClear")}
                </button>
              )}
            </div>
            {memoryNote && <p className="hint staff-memory-note">{memoryNote}</p>}
            {memory && (
              <div className="staff-memory-summary">
                <p className="hint">{t("staff.memoryCounts", { l0: memory.counts.l0Lines, l1: memory.counts.l1, l2: memory.counts.l2, l3: memory.counts.l3, vectors: memory.counts.vectors })}</p>
                {memory.fragments.length === 0 && memory.recent.length === 0 && <p className="hint">{t("staff.memoryEmpty")}</p>}
                {memory.fragments.length > 0 && (
                  <>
                    <p className="hint">{t("staff.memoryFragments")}</p>
                    <ul className="staff-memory-list">
                      {memory.fragments.map((f) => (
                        <li key={f.memoryId} title={f.timestamp}>
                          {f.text}
                        </li>
                      ))}
                    </ul>
                  </>
                )}
                {memory.recent.length > 0 && (
                  <>
                    <p className="hint">{t("staff.memoryRecent")}</p>
                    <ul className="staff-memory-list">
                      {memory.recent.slice(-8).map((m, i) => (
                        <li key={`${m.timestamp ?? ""}-${i}`} title={m.timestamp}>
                          <b>{m.role}:</b> {m.content.length > 200 ? `${m.content.slice(0, 200)}…` : m.content}
                        </li>
                      ))}
                    </ul>
                  </>
                )}
              </div>
            )}
          </div>
        )}

        <div className="modal-actions">
          {staff && <button className="ghost danger-ghost" disabled={saving || removing} onClick={() => void del()} data-testid="staff-delete">
            {t("staff.delete")}
          </button>}
          <div className="spacer" />
          <button className="ghost" onClick={onClose}>
            {t("common.cancel")}
          </button>
          {saveError && <p role="alert">{saveError}</p>}
          <button onClick={save} disabled={!name.trim() || saving}>
            {staff ? t("common.save") : t("staff.create")}
          </button>
        </div>
      </div>
    </div>
  );
}
