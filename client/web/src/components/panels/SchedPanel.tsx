import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import {
  chatSeatActiveInRoom,
  clearTaskUnread,
  cronRunMetaOf,
  hydratedTaskFeeds,
  hydrateTaskFeed,
  isAiAuthorId,
  localizeServerMessage,
  logReplyOf,
  parseStaffRoom,
  sendTaskReply,
  taskLogThreads,
  taskLogTime,
  taskReplyAvailability,
  TASK_REPLY_MAX_CHARS,
  TASK_ROOM,
  useActiveProjectStore,
  useProjectsStore,
} from "@genkiai-studio/shared";
import type { ChatMessage, CronRunMeta, CronRunState, TaskLogThread } from "@genkiai-studio/shared";
import { CronPanel } from "./CronPanel.js";
import { Markdown } from "../chat/MessageList.js";
import { IcoReply, IcoSpinner, IcoX } from "../common/icons.js";
import { isSubmitEnter } from "../common/keyboard.js";
import { getTaskReplyDraft, setTaskReplyDraft } from "../../lib/task-reply-draft.js";
import { useTaskFocus } from "../../lib/workspace-navigation.js";
import { t, type I18nKey } from "../../i18n.js";

/** 行与回复的正文超过这个长度或行数就先折起来（T350）。 */
const FOLD_CHARS = 900;
const FOLD_LINES = 14;
/** 通知点开后那一行的高亮保留多久。 */
const FOCUS_HIGHLIGHT_MS = 2600;

const RUN_STATE_KEY: Record<CronRunState, I18nKey> = {
  running: "task.runState.running",
  done: "task.runState.done",
  stopped: "task.runState.stopped",
  failed: "task.runState.failed",
  deferred: "task.runState.deferred",
};

/**
 * 任务面（聊天卡右上角任务键打开，ChatWorkspaceHeader 的 `TaskOverlay` 把它盖在整张聊天卡上）。
 *  - 2026-10-14 Ethan：不再是小弹窗里的 TASKS / LOGS 双子 tab —— 左栏 TASKS = 定时任务清单（CronPanel 原样复用，
 *    行首带运行中指示），右栏 LOGS = 运行结果（task 房消息 = Auto-Run 过程输出与定时任务每轮那一条起止行，只呈现最近 72 小时、不随 New Chat 清空），
 *    两栏同时在场。聊天卡窄于 640px 时上下叠放（容器查询，见 panels.css）。
 *  - 任务 ask 卡 2026-09-16 起不在这里：cron / Auto-Run 的卡与聊天起的卡同一条队，统一弹在
 *    项目聊天窗口（web `AskCards`、shared `askQueueOf`）。
 *  - 2026-10-20 Ethan · Assistant 房与项目同形：定时任务到点那发与席位回复落本房的任务房（服务端 deliverStaffRoomText），
 *    LOGS 栏同样按 room=task 补水（staff 房 REST /messages 带 room）；不推送、不推进未读，提醒只剩任务钮的小点。
 *  - T350（research/logs-reply-plan-2026-11-16.md）· 行内回复：一轮定时任务的那一行（`meta.cronRun`）右上角有回复键，
 *    点开是任务面内部的输入层（`TaskReplyDialog`）。人的回复与 AI 的回答（`meta.logReply`）挂在那一行下面，默认收起，行上显示回复数。
 *    长正文折叠，正文按 Markdown 渲染。通知点开时带来的行（`useTaskFocus`）滚到视野内并高亮。项目房与 Assistant 房是同一套组件。
 */
export function SchedPanel() {
  const projectId = useActiveProjectStore((s) => s.projectId);
  const messages = useActiveProjectStore((s) => s.messages);
  const held = useActiveProjectStore((s) => s.chatPending.held);
  // 答话的那一席此刻正在任务房里出活（对话席的行内回复轮 / Assistant 席位的轮）：回复串里最后一条还是人的话的那一行画三点
  const answering = useActiveProjectStore((s) => chatSeatActiveInRoom(s, TASK_ROOM));
  // 聊天不归对话席的阶段（服务端 `ProjectInfo.taskReply === false`）回复键置灰；Assistant 房恒可回复
  const replyOff = useProjectsStore((s) => (projectId && !parseStaffRoom(projectId) ? s.projects.find((p) => p.id === projectId)?.taskReply === false : false));
  // LOGS 只留 72 小时内（Meng 2026-09-01）：更旧的行仍在库里，不进这个面。回复串挂在行下面，行出了窗口就一起不显示（shared `taskLogThreads`）
  const threads = taskLogThreads(messages);
  // T205 · 补水完成前 LOGS 栏走菊花：空态不许抢跑。初值看 hydratedTaskFeeds：同项目重进不再闪。
  const [hydrated, setHydrated] = useState(() => !projectId || hydratedTaskFeeds.has(projectId));
  // audit#1 [1]：快照只带全局 120 条尾——面板挂载即按 room=task 独立补水（席位房也补：定时任务回执落本房任务房）
  useEffect(() => {
    if (!projectId) return;
    if (hydratedTaskFeeds.has(projectId)) {
      setHydrated(true);
      return;
    }
    setHydrated(false);
    void hydrateTaskFeed(projectId).then(() => setHydrated(true));
  }, [projectId]);
  // 面板可见 = task 房已读；新产出到达或某条原地更新（定时任务那一条起跑 → 🍺 / 🛑）、回复串里来了新回答时保持已读（弹层时代同语义）
  const taskFeedMark = threads.reduce((acc, th) => th.replies.reduce((a, r) => Math.max(a, taskLogTime(r)), Math.max(acc, taskLogTime(th.row))), 0);
  useEffect(() => clearTaskUnread(), [taskFeedMark]);

  // T350 · 展开的回复串（行 id）、正在回复的行、通知点开后高亮的行
  const [openThreads, setOpenThreads] = useState<ReadonlySet<string>>(() => new Set());
  const [replyRow, setReplyRow] = useState<string | null>(null);
  const [highlight, setHighlight] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const focus = useTaskFocus((s) => s.focus);
  const focusRow = focus && focus.projectId === projectId ? focus.row : null;
  const focusFound = !!focusRow && threads.some((th) => th.row.id === focusRow);
  // 换房间：输入层、展开状态和定位都不带过去。只在房间真的变了才重置，挂载那一次不跑（review#55 [0]）：
  // Logs 已缓存时任务面一挂上就能接到通知的定位，挂载时的重置会把刚接到的定位、高亮和展开的回复串冲掉。
  // 这个 effect 写在定位的两个 effect 前面：同一次提交里换房间与新定位一起到时，先重置、后接定位。
  const [focusTarget, setFocusTarget] = useState<{ row: string; seq: number } | null>(null);
  const prevProjectRef = useRef(projectId);
  useEffect(() => {
    if (prevProjectRef.current === projectId) return;
    prevProjectRef.current = projectId;
    setReplyRow(null);
    setOpenThreads(new Set());
    setHighlight(null);
    setFocusTarget(null);
  }, [projectId]);
  // 两步走（review#54 [0]）：第一步只把意图从 store 接到本地状态并清掉 store。清 store 会让这个 effect 的依赖变化、清理函数重跑，
  // 所以滚动和高亮的定时器不能挂在这一步上。第二步由本地状态 `focusTarget` 驱动，它的清理只在下一次定位或卸载时跑。
  useEffect(() => {
    if (!focusRow || !hydrated) return;
    // 这一行在窗口里 ⇒ 展开它的回复串、滚过去、高亮；不在（滚出 72 小时或已删）⇒ 只清意图，任务面照常打开
    useTaskFocus.setState({ focus: null });
    if (!focusFound) return;
    setOpenThreads((prev) => new Set(prev).add(focusRow));
    setFocusTarget({ row: focusRow, seq: Date.now() });
  }, [focusRow, focusFound, hydrated]);
  useEffect(() => {
    if (!focusTarget) return;
    const row = focusTarget.row;
    setHighlight(row);
    const frame = requestAnimationFrame(() => {
      scrollRef.current?.querySelector<HTMLElement>(`[data-msg="${CSS.escape(row)}"]`)?.scrollIntoView({ block: "center", behavior: "smooth" });
    });
    const timer = setTimeout(() => setHighlight((cur) => (cur === row ? null : cur)), FOCUS_HIGHLIGHT_MS);
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
    };
  }, [focusTarget]);

  // 还在持有队列里等对话席的回复（没落时间线）：挂在它那一行下面，标「排队中」
  const queued = useMemo(() => {
    const byRow = new Map<string, ChatMessage[]>();
    for (const m of held ?? []) {
      const row = logReplyOf(m.meta)?.row;
      if (row) byRow.set(row, [...(byRow.get(row) ?? []), m]);
    }
    return byRow;
  }, [held]);

  if (!projectId) return <div className="q-empty" style={{ paddingTop: 40 }}>{t("panel.noProject")}</div>;
  const tasksCol = (
    <div className="sched-col" data-col="tasks">
      <div className="sched-col-head">{t("task.tabTasks")}</div>
      <div className="sched-scroll">
        <CronPanel />
      </div>
    </div>
  );
  const replying = replyRow ? threads.find((th) => th.row.id === replyRow) : undefined;
  const toggleThread = (row: string) =>
    setOpenThreads((prev) => {
      const next = new Set(prev);
      if (next.has(row)) next.delete(row);
      else next.add(row);
      return next;
    });
  return (
    <section className="panel sched-panel sched-split">
      {tasksCol}
      <div className="sched-col" data-col="logs">
        <div className="sched-col-head">{t("task.tabLogs")}</div>
        <div className="sched-scroll" ref={scrollRef}>
          {!hydrated ? (
            <div className="q-empty sched-loading" style={{ paddingTop: 40 }}>
              <span className="spinner" />
            </div>
          ) : (
            <div className="task-feed full">
              {threads.length === 0 && <div className="q-empty">{t("task.feedEmpty")}</div>}
              {/* 最新的在最上（与 iOS Logs 同序） */}
              {[...threads].reverse().map((th) => (
                <TaskLogRow
                  key={th.row.id}
                  thread={th}
                  queued={queued.get(th.row.id) ?? EMPTY}
                  open={openThreads.has(th.row.id)}
                  highlight={highlight === th.row.id}
                  replyOff={replyOff}
                  answering={answering}
                  onToggle={() => toggleThread(th.row.id)}
                  onReply={() => setReplyRow(th.row.id)}
                />
              ))}
            </div>
          )}
        </div>
      </div>
      {replying && (
        <TaskReplyDialog
          projectId={projectId}
          row={replying.row}
          onClose={() => setReplyRow(null)}
          onSent={() => {
            setOpenThreads((prev) => new Set(prev).add(replying.row.id));
            setReplyRow(null);
          }}
        />
      )}
    </section>
  );
}

const EMPTY: readonly ChatMessage[] = [];

/** Logs 的一行：作者、时间、回复键（只有一轮定时任务的那一行有）、正文、回复串。 */
function TaskLogRow({ thread, queued, open, highlight, replyOff, answering, onToggle, onReply }: {
  thread: TaskLogThread;
  queued: readonly ChatMessage[];
  open: boolean;
  highlight: boolean;
  replyOff: boolean;
  answering: boolean;
  onToggle: () => void;
  onReply: () => void;
}) {
  const m = thread.row;
  const avail = taskReplyAvailability(m.meta);
  const count = thread.replies.length + queued.length;
  const disabled = avail === "running" || replyOff;
  const hint = avail === "running" ? t("task.replyRunning") : replyOff ? t("task.replyPhaseOff") : t("task.reply");
  // 最后一条已落库的回复是人写的、还没有回答，而答话的那一席正在任务房里出活 ⇒ 这一行的回复串末尾画三点
  const last = thread.replies[thread.replies.length - 1];
  const waiting = answering && queued.length === 0 && !!last && !isAiAuthorId(last.authorId);
  return (
    <div className={highlight ? "task-msg task-msg-focus" : "task-msg"} data-msg={m.id}>
      <div className="task-msg-head">
        <span className="task-msg-author">{m.authorName}</span>
        <span className="task-msg-time">{new Date(taskLogTime(m)).toLocaleString()}</span>
        {avail !== "none" && (
          <button type="button" className="task-msg-reply" disabled={disabled} title={hint} aria-label={hint} onClick={onReply}>
            <IcoReply size={15} />
          </button>
        )}
      </div>
      <TaskLogBody text={m.text} className="task-msg-text" />
      {count > 0 && (
        <button type="button" className="task-thread-toggle" aria-expanded={open} onClick={onToggle}>
          {t(count === 1 ? "task.replyCountOne" : "task.replyCount", { count })}
        </button>
      )}
      {open && count > 0 && (
        <div className="task-thread">
          {thread.replies.map((r) => (
            <div key={r.id} className="task-reply" data-msg={r.id}>
              <div className="task-msg-head">
                <span className="task-msg-author">{r.authorName}</span>
                <span className="task-msg-time">{new Date(taskLogTime(r)).toLocaleString()}</span>
              </div>
              <TaskLogBody text={r.text} className="task-reply-text" />
            </div>
          ))}
          {waiting && (
            <div className="task-reply task-reply-typing" aria-label={t("task.replyAnswering")}>
              <span className="typing-dots">
                <span />
                <span />
                <span />
              </span>
            </div>
          )}
          {queued.map((r) => (
            <div key={r.id} className="task-reply task-reply-queued" data-msg={r.id}>
              <div className="task-msg-head">
                <span className="task-msg-author">{r.authorName}</span>
                <span className="task-msg-time">{t("task.replyQueued")}</span>
              </div>
              <TaskLogBody text={r.text} className="task-reply-text" />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** 正文：Markdown 渲染。长正文先折起来，点「展开」看全文。 */
function TaskLogBody({ text, className }: { text: string; className: string }) {
  const long = text.length > FOLD_CHARS || text.split("\n").length > FOLD_LINES;
  const [expanded, setExpanded] = useState(false);
  return (
    <div className={className}>
      <div className={long && !expanded ? "task-fold" : undefined}>
        <Markdown text={text} />
      </div>
      {long && (
        <button type="button" className="task-fold-toggle" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {t(expanded ? "common.collapse" : "task.showMore")}
        </button>
      )}
    </div>
  );
}

/** 输入层副标题：这一轮的状态与结束时间（同一个任务有很多轮，靠它分清是哪一轮）。 */
function runSubtitle(run: CronRunMeta | null, row: ChatMessage): string {
  const at = new Date(run?.endedAt ?? taskLogTime(row)).toLocaleString();
  return run ? `${t(RUN_STATE_KEY[run.state])} · ${at}` : at;
}

/**
 * T350 · 行内回复的输入层。放在任务面内部（`.chat-task-overlay` 里面）：任务面自己拦 Esc 来关闭，所以这里的 Esc 在本层截住，
 * 先关输入层、不关任务面。标题 = 任务名，副标题 = 这一轮的状态与结束时间，下面是这一轮结果的摘要（默认 3 行，可展开）。
 * 只收文字。Enter 发送、Shift+Enter 换行（与聊天输入框同一个判据 `isSubmitEnter`）。草稿按行存，收到服务端的 ok 才清。
 */
function TaskReplyDialog({ projectId, row, onClose, onSent }: { projectId: string; row: ChatMessage; onClose: () => void; onSent: () => void }) {
  const run = cronRunMetaOf(row.meta);
  const [text, setText] = useState(() => getTaskReplyDraft(projectId, row.id));
  const [summaryOpen, setSummaryOpen] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const layerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    inputRef.current?.focus();
    return () => {
      if (previous?.isConnected) previous.focus();
    };
  }, []);
  const change = (value: string) => {
    setText(value);
    setError(null);
    setTaskReplyDraft(projectId, row.id, value);
  };
  const body = text.trim();
  const tooLong = body.length > TASK_REPLY_MAX_CHARS;
  const submit = async () => {
    if (!body || tooLong || sending) return;
    setSending(true);
    setError(null);
    const result = await sendTaskReply(projectId, row.id, body);
    setSending(false);
    if (result.ok) {
      setTaskReplyDraft(projectId, row.id, "");
      onSent();
      return;
    }
    setError(result.code === "offline" ? t("task.replyOffline") : result.code === "timeout" ? t("task.replyTimeout") : result.message ? localizeServerMessage(result.message) : t("task.replyFailed"));
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      e.stopPropagation();
      onClose();
      return;
    }
    if (e.key !== "Tab") return;
    // 焦点留在输入层里（任务面的其余部分被这一层盖着）
    const items = [...(layerRef.current?.querySelectorAll<HTMLElement>("button:not(:disabled), textarea") ?? [])];
    if (items.length === 0) return;
    const first = items[0]!;
    const last = items[items.length - 1]!;
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };
  const title = run?.title || t("task.replyTitle");
  return (
    <div className="task-reply-layer" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }} onKeyDown={onKeyDown}>
      <div ref={layerRef} className="task-reply-dialog" role="dialog" aria-modal="true" aria-label={title}>
        <div className="task-reply-head">
          <div className="task-reply-titles">
            <h2>{title}</h2>
            <span className="task-reply-sub">{runSubtitle(run, row)}</span>
          </div>
          <button type="button" className="task-reply-close" title={t("common.close")} aria-label={t("common.close")} onClick={onClose}>
            <IcoX size={16} />
          </button>
        </div>
        <div className={summaryOpen ? "task-reply-summary open" : "task-reply-summary"}>
          <Markdown text={row.text} />
        </div>
        <button type="button" className="task-fold-toggle" aria-expanded={summaryOpen} onClick={() => setSummaryOpen(!summaryOpen)}>
          {t(summaryOpen ? "common.collapse" : "task.showMore")}
        </button>
        <textarea
          ref={inputRef}
          className="task-reply-input"
          value={text}
          rows={4}
          placeholder={t("task.replyPlaceholder")}
          onChange={(e) => change(e.target.value)}
          onKeyDown={(e) => {
            if (isSubmitEnter(e) && !e.shiftKey) {
              e.preventDefault();
              void submit();
            }
          }}
        />
        <div className="task-reply-foot">
          <span className={error || tooLong ? "task-reply-error" : "task-reply-hint"} role={error || tooLong ? "alert" : undefined}>
            {tooLong ? t("task.replyTooLong", { max: TASK_REPLY_MAX_CHARS }) : (error ?? t("task.replyHint"))}
          </span>
          <button type="button" className="primary task-reply-send" disabled={!body || tooLong || sending} onClick={() => void submit()}>
            {sending ? <IcoSpinner size={14} /> : null}
            {t("common.reply")}
          </button>
        </div>
      </div>
    </div>
  );
}
