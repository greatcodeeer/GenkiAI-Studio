import { useState } from "react";
import {
  addCronJob,
  describeCronSchedule,
  describeNextRun,
  confirmDeleteCronJob,
  confirmDialog,
  removeCronJob,
  updateCronJob,
  useActiveProjectStore,
  CRON_INTERVAL_CHOICES,
  CRON_WEEKDAY_LABELS,
  CRON_HOUR_CHOICES,
  CRON_MINUTE_CHOICES,
  MAX_CRON_JOBS_PER_PROJECT,
  type CronSchedule,
} from "@genkiai-studio/shared";
import { t } from "../../i18n.js";
import { IcoX } from "../common/icons.js";
import { useIsDemo } from "../common/DemoBand.js";

/**
 * 定时任务面板（Review 段）。
 *
 * 到点做的事就是**以你的名义在 Chat 里 @GenkiAI 一次** —— 所以这里编辑的是一段"指令"，
 * 不是什么独立的任务脚本。忙的时候它会像手动 @ 一样进队列等着。
 * **例外：带 `action` 的内建动作**（T48 起）到点在服务端直接执行一条写死的命令、
 * 什么都不发进 Chat，它的 `prompt` 只作说明用。列表里必须标出来 —— 否则 owner 会以为
 * 自己打开的只是一条聊天提醒，而实际上那是一次 20GB 的备份。
 *
 * 只提供预设三档（用户拍板：不要 cron 表达式输入框）。
 */

type Draft = { title: string; prompt: string; note: string; schedule: CronSchedule };

const EMPTY_DRAFT: Draft = { title: "", prompt: "", note: "", schedule: { kind: "daily", hour: 9, minute: 0 } };

export function CronPanel() {
  const projectId = useActiveProjectStore((s) => s.projectId);
  const jobs = useActiveProjectStore((s) => s.cronJobs);
  const running = useActiveProjectStore((s) => s.cronRunning);
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT);
  const [open, setOpen] = useState(false);
  /** 正在编辑哪一条（null = 新建）。编辑复用同一张表单，避免两套输入控件各漂各的。 */
  const [editing, setEditing] = useState<string | null>(null);
  // 2026-10-28 · 演示账号：cron.add / update / remove 服务端全拒 ⇒ 新建键换成一句说明，已有的几条只读（不画编辑 / 删除，开关置灰）
  const demo = useIsDemo();
  const now = Date.now();

  if (!projectId) return <div className="q-empty" style={{ paddingTop: 40 }}>{t("panel.noProject")}</div>;

  const closeForm = () => {
    setDraft(EMPTY_DRAFT);
    setEditing(null);
    setOpen(false);
  };

  /**
   * 删除**先过二次确认**（bugfind #1 @ `3034a276`）。从前是 `removeCronJob(job.id)` 直接调 ——
   * 而它一路走到服务端的 `deleteCronJob`，是**持久删除**。定时任务是"你以为它每天在跑"的东西：
   * 误删之后不会有任何东西提醒你它没了。文案取 shared 那份唯一事实源，**与 iOS 同一句**。
   */
  const askThenRemove = async (job: { id: string; title: string }): Promise<void> => {
    if (await confirmDialog(confirmDeleteCronJob(job.title))) removeCronJob(job.id);
  };

  const startEdit = (jobId: string) => {
    const job = jobs.find((j) => j.id === jobId);
    if (!job) return;
    setDraft({ title: job.title, prompt: job.prompt, note: job.note ?? "", schedule: job.schedule });
    setEditing(job.id);
    setOpen(true);
  };

  // 正在编辑的这条是不是内建动作 —— 它的 prompt 只作说明用，改了不生效。
  const editingAction = editing ? jobs.find((j) => j.id === editing)?.action : undefined;

  const submit = () => {
    if (!draft.title.trim() || !draft.prompt.trim()) return;
    // 发不出去就不关表单、不清草稿（口径同 composer：断线时用户打的内容不能凭空消失）
    const ok = editing
      ? updateCronJob(editing, { title: draft.title.trim(), prompt: draft.prompt.trim(), note: draft.note, schedule: draft.schedule })
      : addCronJob(draft.title.trim(), draft.prompt.trim(), draft.schedule, draft.note);
    if (!ok) return;
    closeForm();
  };

  const setSchedule = (patch: Partial<Record<string, number | string>>) =>
    setDraft((d) => ({ ...d, schedule: { ...d.schedule, ...patch } as CronSchedule }));

  return (
    <div className="cron-panel">
      <div className="cron-head">
        {/* **只在"没开表单"时才因上限禁用**：开着表单时这颗键是 Cancel，禁掉就把表单困死了
            （mobile 那边一开始就是对的，是 web 这份写漏了 —— review #1 minor） */}
        {demo ? (
          <div className="cron-demo-note">{t("demo.cronOff")}</div>
        ) : (
          <button
            className="primary cron-new"
            disabled={!open && jobs.length >= MAX_CRON_JOBS_PER_PROJECT}
            onClick={() => (open ? closeForm() : setOpen(true))}
          >
            {open ? t("common.cancel") : t("cron.new")}
          </button>
        )}
      </div>

      {open && !demo && (
        <div className="cron-form">
          <input
            className="cron-input"
            placeholder={t("cron.titlePlaceholder")}
            value={draft.title}
            onChange={(e) => setDraft((d) => ({ ...d, title: e.target.value }))}
          />
          {/* 内建动作的 prompt 只作说明用（服务端跑的是写死的命令）—— 摆一句实话，
              别让人改完以为改了行为。改期 / 改名仍然有效，所以只置灰这一格。 */}
          {editingAction && <div className="cron-action-note">{t("cron.actionNote", { action: editingAction })}</div>}
          <textarea
            className="cron-input cron-prompt"
            rows={3}
            placeholder={t("cron.promptPlaceholder")}
            value={draft.prompt}
            disabled={!!editingAction}
            onChange={(e) => setDraft((d) => ({ ...d, prompt: e.target.value }))}
          />
          {/* 备注（T124）：prompts 的一部分，到点随正文原样下发；可空。想定输出语言写这里
              （cron 回合已不带任何语言预设） */}
          <textarea
            className="cron-input cron-note"
            rows={2}
            placeholder={t("cron.notePlaceholder")}
            value={draft.note}
            disabled={!!editingAction}
            onChange={(e) => setDraft((d) => ({ ...d, note: e.target.value }))}
          />
          <div className="cron-row">
            <select className="cron-input" value={draft.schedule.kind} onChange={(e) => {
              const kind = e.target.value as CronSchedule["kind"];
              const minute = draft.schedule.minute;
              setDraft((d) => ({
                ...d,
                schedule:
                  kind === "daily" ? { kind, hour: 9, minute }
                  : kind === "weekly" ? { kind, weekday: 1, hour: 9, minute }
                  : { kind, hours: 6, minute },
              }));
            }}>
              <option value="daily">{t("cron.kindDaily")}</option>
              <option value="weekly">{t("cron.kindWeekly")}</option>
              <option value="interval">{t("cron.kindInterval")}</option>
            </select>

            {draft.schedule.kind === "weekly" && (
              <select className="cron-input" value={draft.schedule.weekday} onChange={(e) => setSchedule({ weekday: Number(e.target.value) })}>
                {CRON_WEEKDAY_LABELS.map((label, i) => (
                  <option key={label} value={i}>{label}</option>
                ))}
              </select>
            )}

            {draft.schedule.kind === "interval" ? (
              <select className="cron-input" value={draft.schedule.hours} onChange={(e) => setSchedule({ hours: Number(e.target.value) })}>
                {CRON_INTERVAL_CHOICES.map((h) => (
                  <option key={h} value={h}>{t("cron.everyNHours", { n: h })}</option>
                ))}
              </select>
            ) : (
              <select className="cron-input" value={draft.schedule.hour} onChange={(e) => setSchedule({ hour: Number(e.target.value) })}>
                {CRON_HOUR_CHOICES.map((h) => (
                  <option key={h} value={h}>{String(h).padStart(2, "0")}</option>
                ))}
              </select>
            )}

            <select className="cron-input" value={draft.schedule.minute} onChange={(e) => setSchedule({ minute: Number(e.target.value) })}>
              {CRON_MINUTE_CHOICES.map((m) => (
                <option key={m} value={m}>:{String(m).padStart(2, "0")}</option>
              ))}
            </select>
          </div>
          <button className="primary" onClick={submit} disabled={!draft.title.trim() || !draft.prompt.trim()}>
            {editing ? t("common.save") : t("cron.save")}
          </button>
        </div>
      )}

      {jobs.length === 0 && !open && !demo && <div className="q-empty" style={{ paddingTop: 30 }}>{t("cron.empty")}</div>}

      {jobs.map((job) => {
        // **编辑态要参与列表投影**（bugfind #1 @ `3034a276`）：`editing` 从前只影响提交路径
        // （Save/Create 文案 + update 分支），**从不影响展示** —— 点了编辑之后，同一条 job
        // 一边在上方表单里当 draft、一边原样留在下方列表，看起来像有两份。
        // Ethan 拍板保留而不是隐藏：位置感不跳，且看得见"我在改哪一条"。**与 iOS 同形。**
        const isEditing = editing === job.id;
        return (
        <div key={job.id} className={`cron-item ${job.enabled ? "" : "off"} ${isEditing ? "editing" : ""}`}>
          <div className="cron-item-head">
            {/* 独立 cron 席位（2026-09-01）在跑：行首黄点闪烁（与顶栏任务按钮同款语义） */}
            {running.includes(job.id) && <span className="cron-running-dot" title={t("cron.runningNow")} />}
            <span className="cron-title">{job.title}</span>
            {job.action && <span className="cron-action-tag">{t("cron.actionTag")}</span>}
            {isEditing && <span className="cron-editing-tag">{t("cron.editingNow")}</span>}
            {/* 编辑期间这几个入口一律置灰：这一条此刻的真相在上方表单里，
                在这里改开关/再点编辑/删掉它，都会与那份 draft 打架 */}
            {/* 编辑：把这条载进上面那张表单（改期/改指令都在这里，不必删了重建） */}
            {!demo && <>
            <button className="ghost cron-edit" title={t("cron.edit")} onClick={() => startEdit(job.id)} disabled={isEditing}>
              {t("cron.edit")}
            </button>
            <button
              className="ghost cron-x"
              title={t("cron.remove")}
              disabled={isEditing}
              onClick={() => void askThenRemove(job)}
            >
              <IcoX size={12} />
            </button>
            </>}
          </div>
          <div className="cron-meta">
            <span>{describeCronSchedule(job.schedule)}</span>
            {/* 停用时不显示"下次触发"——那是假信息（它根本不会跑） */}
            {job.enabled && <span className="cron-next">· {describeNextRun(job.nextRunAt, now)}</span>}
          </div>
          {/* **内建动作必须自报家门**（review #1）：这一条到点不发 Chat，而是在服务端直接
              执行一条写死的命令。上面那句通用 hint 对它是**假的**，而 owner 正是要在这里
              把「每日备份」打开 —— 界面必须说清楚他打开的是什么。 */}
          {job.action && <div className="cron-action-note">{t("cron.actionNote", { action: job.action })}</div>}
          <div className="cron-prompt-preview">{job.prompt}</div>
          <label className="cron-toggle">
            <input type="checkbox" checked={job.enabled} disabled={isEditing || demo} onChange={(e) => updateCronJob(job.id, { enabled: e.target.checked })} />
            {job.enabled ? t("cron.enabled") : t("cron.disabled")}
          </label>
        </div>
        );
      })}
    </div>
  );
}
