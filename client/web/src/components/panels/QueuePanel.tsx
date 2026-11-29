import { useEffect, useRef, useState } from "react";
import { useQueueOp, type QueueOpKind } from "../../lib/queue-op.js";
import { useArchivedQueuePage } from "../../lib/archived-queue.js";
import {
  addQueueItem,
  aiLaneBusy,
  pauseRun,
  parkedRunLabel,
  playTargetType,
  queueReorderLocked,
  runControls,
  runElsewhereType,
  runLiveState,
  runnablePending,
  removeQueueItem,
  pinQueueItem,
  sortQueueForDisplay,
  unresolvedCountOf,
  startRun,
  stopRun,
  updateQueueItem,
  parseStaffRoom,
  issueTargetProjectId,
  useActiveProjectStore,
  confirmDeleteQueueItem,
  confirmDialog,
  phasesForType,
  statusDataPending,
  useTranslateToggle,
  useConnectionStore,
} from "@genkiai-studio/shared";
import type { QueueItem, QueueItemType, RunControl, RunControlReason, RunLiveState, RunPhase } from "@genkiai-studio/shared";
import { IcoPause, IcoPlay, IcoSpinner, IcoStop } from "../common/icons.js";
import { isSubmitEnter } from "../common/keyboard.js";
import { useIsDemo } from "../common/DemoBand.js";
import { LangToggle } from "../common/LangToggle.js";
import { Modal } from "../common/ui.js";
import { Loading } from "../common/loading.js";
import { entryUsageLabel, RunUsageSummary } from "./RunUsageSummary.js";
import { t } from "../../i18n.js";

const PHASE_LABEL: Record<RunPhase, Parameters<typeof t>[0]> = {
  bugfind: "queue.phase.bugfind",
  fix: "queue.phase.fix",
  implement: "queue.phase.implement",
  review: "queue.phase.review",
};
// 阶段顺序来自 shared 的唯一来源（`run-phases.ts`）——这里从前是硬编码的第二份拷贝，
// 编排器加一个阶段而这里忘了改，表现是进度条**少画一格**（不报错，只是看不见正在跑的那段）。
const ARCHIVE_PAGE_SIZE = 20;
const ARCHIVE_DATE_FORMAT = new Intl.DateTimeFormat("en", {
  year: "numeric",
  month: "short",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
});

// bug/feature 子 tab 按项目记忆（T100，2026-08-15 用户拍板）：与 PanelColumn 的看板 tab
// 同一个治法同一个键式 —— localStorage 按 projectId 各存一份；QueuePanel 随看板 tab 卸载
// 重挂、切项目，两条路径都从这里还原，项目之间互不串染。
const issueTypeKey = (projectId: string) => `genkiai.issueType.${projectId}`;
function savedIssueType(projectId: string | null): QueueItemType | null {
  if (!projectId) return null;
  try {
    const v = localStorage.getItem(issueTypeKey(projectId));
    return v === "bug" || v === "feature" ? v : null;
  } catch {
    return null;
  }
}

/**
 * T127 · parked（等额度重置）横幅 —— 与手按的暂停必须分得开。文案走 shared 的
 * `parkedRunLabel` 唯一来源（与 iOS 逐字同一句）；`undefined` ⇒ null ⇒ 整行不出现。
 *
 * **受 props 而不是读 store**（与 `QuotaToolRow` 同型）：渲染探针要能对**真组件**断言，
 * 而读 store 的组件在探针进程里会撞上双模块实例（seed 到 A、组件读 B，测了个寂寞）。
 */
export function RunParkedNote({ parkedUntil }: { parkedUntil?: number | null }) {
  const label = parkedRunLabel(parkedUntil);
  if (!label) return null;
  return (
    <span className="run-parked" title={t("queue.parkedTitle")} role="status">
      {label}
    </span>
  );
}

/** Issue tab 内容体：冗余的 "Issue" 标题头已移除（tab 本身就是标题，2026-07-09 用户拍板）。 */
export function QueuePanel({ selectedType, onSelectType, showTypeTabs = true }: { selectedType?: QueueItemType; onSelectType?: (type: QueueItemType) => void; showTypeTabs?: boolean } = {}) {
  const queue = useActiveProjectStore((s) => s.queue);
  const run = useActiveProjectStore((s) => s.run);
  const turn = useActiveProjectStore((s) => s.turn);
  const projectId = useActiveProjectStore((s) => s.projectId);
  // B25 · snapshot 未落地（冷启动/切项目弱网窗口）时列表区走加载指示；判据唯一来源在 shared，
  // 落地后空数组才允许渲染真实空态文案。
  // 2026-08-31：席位房间显示的是项目队列的保留切片——就绪判据换 statusDataPending，
  // 席位快照的等待窗口不再把现成内容盖成菊花。
  const pending = useActiveProjectStore(statusDataPending);
  const aiTyping = useActiveProjectStore((s) => s.aiTyping);
  const runStartRequestedAt = useActiveProjectStore((s) => s.runStartRequestedAt);
  // 2026-10-28 · 演示账号：Auto-Run 起跑服务端拒（run.start）⇒ Run 键不画；别人起的一轮在飞（非 idle）时 Pause / Stop 照常在场
  const demo = useIsDemo();
  // 挂载帧由 lazy initializer 还原（重挂路径）；切项目由下面的 effect 还原
  const [localType, setTypeState] = useState<QueueItemType>(() => savedIssueType(projectId) ?? "feature");
  useEffect(() => {
    setTypeState(savedIssueType(projectId) ?? "feature");
  }, [projectId]);
  const type = selectedType ?? localType;
  const setType = (next: QueueItemType) => {
    onSelectType?.(next);
    setTypeState(next);
    if (projectId) {
      try {
        localStorage.setItem(issueTypeKey(projectId), next);
      } catch {
        /* 隐私模式等写失败：本次挂载期内仍生效，只是不记忆 */
      }
    }
  };
  const [addOpen, setAddOpen] = useState(false);
  const [showArchived, setShowArchived] = useState(false);
  const [archivedPage, setArchivedPage] = useState(0);
  // 2026-08-25 二调（用户指令）：按钮组两种模式**统一显示**——P1a 的 Easy 隐藏被推翻。
  // 八调九批：席位房间的 Issue 跟着项目走（Issue 与 Status 一样，切换人物不重置；store 侧 queue 已入 Status 保留集）。
  // 2026-09-12（Ethan）：席位房里**不再只读、不再挂「read-only here」那句提示**——动作目标改为 shared `issueTargetProjectId`
  // （席位房 = 跟随的上一个项目；store 对它保持 follow 订阅，列表与 run 态在线更新），按钮组、置顶 / 编辑 / 归档与项目房同一套。
  // 唯一的空态：从未进过任何项目（没有可跟随的目标）⇒ 不画按钮组，列表位一句「Open a project once…」。
  const staffRoom = !!(projectId && parseStaffRoom(projectId));
  const hasTarget = useActiveProjectStore((s) => issueTargetProjectId(s) !== null);
  // 2026-10-10 Ethan（直改）· 没选项目不是「加载中」：auth.ok 对账完（ready，与 RunStatusPanel 的 noProject 同一判据）
  // 或快照已到而没有目标项目 ⇒ 列表位盖「Please select a project」；只有冷启动（ready 未到、快照未到）才转菊花。
  const ready = useConnectionStore((s) => s.ready);
  const noTarget = !hasTarget && (ready || !pending);
  const loading = pending && !noTarget;
  // T249 · 拖拽排序退场：行首改一次性置顶（shared `pinQueueItem`），影子序 / 拖拽中间态一并撤掉。
  const listRef = useRef<HTMLDivElement>(null);

  // 未解决在上、已了结在下（T15）——稳定分区，组内次序仍是用户拖出来的 orderIdx
  const visibleQueue = sortQueueForDisplay(queue.filter((q) => q.type === type && q.status !== "archived"));
  // 已归档的条目有两种来路。新服务端（`queueArchived` 有值）：快照里只有条数，条目按页取。
  // 旧服务端（`queueArchived` 是 null）：条目就在 `queue` 里，本地筛、本地分页。
  const queueArchived = useActiveProjectStore((s) => s.queueArchived);
  const archiveProjectId = useActiveProjectStore((s) => issueTargetProjectId(s));
  const localArchived = queueArchived === null ? queue.filter((q) => q.type === type && q.status === "archived").sort((a, b) => b.updatedAt - a.updatedAt) : null;
  const archivedTotal = queueArchived ? queueArchived[type] : (localArchived?.length ?? 0);
  const archivedPageCount = Math.ceil(archivedTotal / ARCHIVE_PAGE_SIZE);
  const currentArchivedPage = archivedPageCount > 0 ? Math.min(archivedPage, archivedPageCount - 1) : 0;
  const remoteArchived = useArchivedQueuePage({
    enabled: showArchived && queueArchived !== null && archivedTotal > 0,
    projectId: archiveProjectId,
    type,
    page: currentArchivedPage,
    pageSize: ARCHIVE_PAGE_SIZE,
    count: archivedTotal,
  });
  const archivedPageItems = localArchived ? localArchived.slice(currentArchivedPage * ARCHIVE_PAGE_SIZE, (currentArchivedPage + 1) * ARCHIVE_PAGE_SIZE) : remoteArchived.items;
  // Run 闸：AI 车道被占着时点下去会真的开跑然后卡在 runExclusive 等锁（bugfind #1 (B)）——
  // 判据下沉 shared 的 aiLaneBusy，与 mobile QueueSection 同源，别再各拼一套
  // 席位房里 turn / aiTyping 是席位自己的（Assistant 在打字 ≠ 项目引擎在忙），跟随项目的引擎车道这里不可知 ⇒ 按不忙算：
  // 真忙时服务端照旧排队起跑，只是少一句「对话结束后开始」的悬停说明。
  const busy = staffRoom ? false : aiLaneBusy({ turn, aiTyping });
  const active = run.state === "running" || run.state === "stopping";
  // 运行中的类型高亮（Issue tab 同款绿）：切到另一类时也能看见哪边在跑
  const runningType = active ? run.itemType : undefined;
  // tab 上的未解决数——T91 起收进 shared 的 `unresolvedCountOf`，与 iOS 那两颗 chip 同一个函数
  // （此前这里是内联 filter、iOS 没有数字；再各写一份就是第三处口径）
  const featOpen = unresolvedCountOf(queue, "feature");
  const bugOpen = unresolvedCountOf(queue, "bug");
  const doneCount = active ? run.totals.done : visibleQueue.filter((q) => q.status === "done").length;
  const runningCount = run.currentItemIds?.length ?? (run.currentItemId ? 1 : 0);
  const total = active ? doneCount + run.totals.failed + run.totals.pending + runningCount : visibleQueue.length;
  // T44：run/pause/stop 改成常驻图标组（T46 起在面板第一行**靠左**，右边是归档+增加那组），
  // 判据全部来自 shared 的 `runControls`，
  // 与 iOS `RunControlGroup` 同源 —— 两端各写一份必然漂开（T42/T43 刚栽过两轮）。
  // play 跑哪一类由 `playTargetType` 决定（暂停中要接着原来那条跑，不是"你正在看的那一类"），
  // 可跑条数也必须按那个类型数。
  const runTarget = playTargetType(run, type);
  // `pauseRequested` 必须从**服务端广播的 run 状态**里取（T49 R1）——
  // 端上自己记"我点过 pause"的话，别的成员看不到、刷新一次就没了，而请求其实还未决。
  // T245 · 「在跑」标识（与 iOS 同源 runLiveState）：点下 Run 立刻 starting 转圈（本端已请求、等服务端 ack），
  // 服务端 running 帧到了换 running 转圈 + 文案；此前只有 play 变灰、pause/stop 亮起，用户看不出「已经在跑」。
  const live = runLiveState(run, runStartRequestedAt);
  const runCtl = runControls({
    runState: run.state,
    busy,
    pendingOfTarget: runnablePending(queue, runTarget),
    pauseRequested: run.pauseRequested,
    canContinue: run.canContinue,
    continuableTypes: run.continuableTypes,
    targetType: runTarget,
    startRequested: live === "starting",
  });
  // T154 · run 一在飞（含 paused/parked），**本次批次的成员**不许再拖着重排 —— 判据下沉
  // shared 的 `queueReorderLocked`，与 mobile QueueSection 同源。**刻意不复用上面那个
  // `active`**：它是 `running || stopping`，漏了 paused，而暂停时那一轮并没有结束。
  // T161 · **逐项问**：从前这里算出一个 run 级常量灌给每一行，于是 run 之后新增的 item
  // 与另一类型页签里的 item 也全被锁上（AUDIT `2326be1b`）。锁与否是**这一行**的属性，
  // 与紧邻的 `runningNow` 同形。
  const groupedNow = (run.currentItemIds?.length ?? 0) > 1;
  // 这一轮在**另一类**页签里（看着 Feature、跑着 Bug）：按钮组亮着、列表却对不上 ⇒ 列表上方一行指路条，
  // 说清这几颗钮此刻在管谁、正在跑哪一条，点一下过去（Ethan 2026-09-22）。判据在 shared，与 `runTarget` 同一组状态。
  const elsewhere = runElsewhereType(run, type);
  const elsewhereIds = run.currentItemIds ?? (run.currentItemId ? [run.currentItemId] : []);
  const elsewhereItem = elsewhere ? queue.find((q) => q.id === elsewhereIds[0]) : undefined;
  const elsewhereKey: Parameters<typeof t>[0] = run.state === "paused" ? "queue.elsewherePaused" : run.state === "stopping" ? "queue.elsewhereStopping" : "queue.elsewhereRunning";
  const runTitleKey: Parameters<typeof t>[0] = runTarget === "bug" ? "queue.runBugsTitle" : "queue.runFeaturesTitle";
  // 八调九批：席位房间显示的就是项目队列——空态与项目态同一句
  const emptyKey: Parameters<typeof t>[0] = type === "bug" ? "queue.emptyBugs" : "queue.emptyFeatures";

  return (
    <section className="panel queue-panel">

    {/* 2026-08-25 二调～五调（用户逐步指令收敛的定形）：第一行 = FEATURE/BUG 切换独占；
        第二行 = Run/Pause/Stop（带字，居左）与 归档/Add（纯图标，居右）**同一横排**、同高。
        两种模式统一显示（P1a 的 Easy 隐藏已推翻）；席位房间跟着上一个项目、同一套按钮（2026-09-12），
        只有没有可跟随的目标项目时整条 .run-bar 不画。 */}
    {showTypeTabs && <div className="q-add">
      <div className="row1">
        {/* FEATURE 在左（更重要），BUG 在右 */}
        <div className="type-toggle">
          <button
            className={`${type === "feature" ? "on-feat" : ""} ${runningType === "feature" ? "run-live" : ""}`.trim()}
            onClick={() => {
              setType("feature");
              setArchivedPage(0);
            }}
          >
            {t("common.feature")}
            {featOpen > 0 ? `(${featOpen})` : ""}
          </button>
          <button
            className={`${type === "bug" ? "on-bug" : ""} ${runningType === "bug" ? "run-live" : ""}`.trim()}
            onClick={() => {
              setType("bug");
              setArchivedPage(0);
            }}
          >
            {t("common.bug")}
            {bugOpen > 0 ? `(${bugOpen})` : ""}
          </button>
        </div>
      </div>
    </div>}

    {hasTarget && (
    <div className="run-bar">
      {(!demo || run.state !== "idle") && <div className="icon-group" role="group" aria-label={t("queue.runGroup")}>
        {!demo && <RunGroupButton
          ctl={runCtl.play}
          onClick={() => startRun(runTarget)}
          name={live === "starting" ? t("queue.liveStarting") : live === "running" ? t("queue.liveRunning") : live === "stopping" ? t("queue.liveStopping") : run.state === "paused" || run.continuableTypes?.includes(runTarget) ? t("queue.runContinue") : t("queue.run")}
          whenEnabled={t(runTitleKey)}
          className="btn-play"
          icon={live ? <IcoSpinner size={12} /> : <IcoPlay size={12} />}
          live={live}
        />}
        <RunGroupButton
          ctl={runCtl.pause}
          onClick={() => pauseRun()}
          name={t("queue.pause")}
          whenEnabled={t(groupedNow ? "queue.pauseGroupTitle" : "queue.pauseTitle")}
          className="btn-pause"
          icon={<IcoPause size={11} />}
          whenPulsing={t(groupedNow ? "queue.pauseGroupPending" : "queue.pausePending")}
        />
        <RunGroupButton
          ctl={runCtl.stop}
          onClick={() => stopRun()}
          name={t("queue.stop")}
          whenEnabled={t("queue.stopTitle")}
          className="btn-stop"
          icon={<IcoStop size={11} />}
          whenPulsing={t("queue.stopPending")}
        />
      </div>}
      <RunParkedNote parkedUntil={run.parkedUntil} />
      {/* 归档 + 增加（五调定形：与 Run/Pause/Stop 同一横排、居右；纯图标同高，
          条数/说明在 title/aria）。选中态铺强调底色；aria-pressed 保留。
          整条 .run-bar 只在没有目标项目时整体隐藏，这里无需再逐颗判。 */}
      <div className="icon-group issue-actions" role="group" aria-label={t("queue.issueActions")}>
        <button
          className={`q-archive-btn ${showArchived ? "on" : ""}`.trim()}
          title={t("queue.archivedItems", { count: archivedTotal })}
          aria-label={t("queue.archivedItems", { count: archivedTotal })}
          aria-pressed={showArchived}
          onClick={() => {
            setShowArchived((value) => !value);
            setArchivedPage(0);
          }}
        >
          <ArchiveToggleIcon />
        </button>
        <button className="q-new-btn" title={t("queue.openAdd")} aria-label={t("queue.openAdd")} onClick={() => setAddOpen(true)}>
          <AddQueueIcon />
        </button>
      </div>
    </div>
    )}
    {active && total > 0 && (
      <div className="run-progress">
        <div style={{ width: `${(doneCount / total) * 100}%` }} />
      </div>
    )}

    {elsewhere && hasTarget && (
      <button
        className="run-elsewhere"
        data-state={run.state}
        title={t("queue.elsewhereTitle", { type: t(`common.${elsewhere}`) })}
        onClick={() => {
          setType(elsewhere);
          setArchivedPage(0);
        }}
      >
        <span className="run-elsewhere-state">{t(elsewhereKey, { type: t(`common.${elsewhere}`) })}</span>
        {elsewhereItem && (
          <span className="run-elsewhere-item">
            {elsewhereItem.title}
            {elsewhereIds.length > 1 ? ` +${elsewhereIds.length - 1}` : ""}
          </span>
        )}
        <span className="run-elsewhere-go">{t("queue.elsewhereView")}</span>
      </button>
    )}

    {addOpen && (
      <AddQueueModal
        initialType={type}
        onClose={() => setAddOpen(false)}
        onSubmit={(itemType, title, detail) => {
          // 发不出去就把弹层留在原地（send 已弹断线 toast）——内容还在输入框里，改好网络再点一次
          if (!addQueueItem(itemType, title, detail)) return false;
          setType(itemType);
          setAddOpen(false);
          return true;
        }}
      />
    )}

    <div className="q-list" ref={listRef}>
      {noTarget && <div className="q-empty">{t("queue.selectProject")}</div>}
      {loading && <Loading className="pad" />}
      {!pending && hasTarget && visibleQueue.length === 0 && <div className="q-empty">{t(emptyKey)}</div>}
      {!pending && <>
      {visibleQueue.map((item) => (
        <QueueCard
          key={item.id}
          item={item}
          locked={queueReorderLocked(run, item)}
          runningNow={active && (run.currentItemIds?.includes(item.id) ?? run.currentItemId === item.id)}
          orphaned={item.status === "running" && !active}
        />
      ))}
      {showArchived && (
        <div className="q-archive-inline">
          {archivedTotal === 0 && <div className="q-empty">{t("queue.emptyArchived")}</div>}
          {remoteArchived.status === "loading" && archivedPageItems.length === 0 && <Loading className="pad" />}
          {remoteArchived.status === "failed" && (
            <div className="q-archive-pager">
              <span>{t("queue.archivedLoadFailed")}</span>
              <button onClick={remoteArchived.retry}>{t("queue.retry")}</button>
            </div>
          )}
          {archivedPageItems.map((item) => (
            <QueueCard key={item.id} item={item} runningNow={false} archivedAtLabel={formatArchivedAt(item.updatedAt)} />
          ))}
          {archivedPageCount > 1 && (
            <div className="q-archive-pager">
              <button disabled={currentArchivedPage === 0} onClick={() => setArchivedPage((p) => Math.max(0, p - 1))}>
                {t("queue.prevPage")}
              </button>
              <span>{t("queue.pageStatus", { page: currentArchivedPage + 1, pages: archivedPageCount })}</span>
              <button disabled={currentArchivedPage >= archivedPageCount - 1} onClick={() => setArchivedPage((p) => Math.min(archivedPageCount - 1, p + 1))}>
                {t("queue.nextPage")}
              </button>
            </div>
          )}
        </div>
      )}
      </>}
    </div>
    </section>
  );
}

function AddQueueIcon() {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" aria-hidden="true">
      <path fill="currentColor" d="M17 19.22H5V7h7V5H3v16h16v-9h-2z" />
      <path fill="currentColor" d="M19 2h-2v3h-3c.01.01 0 2 0 2h3v2.99c.01.01 2 0 2 0V7h3V5h-3zM7 9h8v2H7zm0 3v2h8v-2h-3zm0 3h8v2H7z" />
    </svg>
  );
}

/** 为什么不能按 —— 只进 title/aria-label，不上屏（按钮上屏的是名字；化繁为简 P0 起
 *  名字可见、原因仍走悬停——原因句太长，上屏会把分段组撑爆）。 */
const REASON_KEY: Record<RunControlReason, Parameters<typeof t>[0] | null> = {
  ok: null,
  busy: "queue.runBusyTitle",
  starting: "queue.runStartingTitle",
  empty: "queue.addFirst",
  running: "queue.whyRunning",
  "not-running": "queue.whyNotRunning",
  stopping: "queue.whyStopping",
};

/**
 * 组里的一颗。
 *
 * **`name` 任何时候都在**（review #1(T44) minor）：上一版置灰时把 `aria-label` 整个换成了
 * 「为什么不能按」，于是读屏念出来的是"Auto-Run isn't running"——**用户根本不知道这是
 * 三颗里的哪一颗**。iOS 那边天生没这个问题（`accessibilityLabel` 放名字、`accessibilityHint`
 * 放原因，两个属性各管各的），HTML 只有一个可及名，所以这里必须**拼**而不是**换**。
 * 可用时 `detail` 说"按下去会发生什么"，不可用时说"为什么不能按"。
 */
function RunGroupButton({
  ctl,
  onClick,
  name,
  whenEnabled,
  className,
  icon,
  whenPulsing,
  live,
}: {
  ctl: RunControl;
  onClick: () => void;
  name: string;
  whenEnabled: string;
  className: string;
  icon: React.ReactNode;
  /** 脉冲时的说明 —— "闪"只对看得见的人有效，读屏用户要在标签里读到同一条信息。 */
  whenPulsing?: string;
  /** T245 · play 位的「在跑」标识：starting / running / stopping ⇒ `data-live`（转圈实色，见 panels.css；类名表达式是 T49 钉死的，不往里加） */
  live?: RunLiveState | null;
}) {
  const why = REASON_KEY[ctl.reason];
  // **脉冲态优先**：它说的是"你点的那件事还在进行中"，比"为什么不能按"更要紧
  // （`stopping` 时按钮既禁用又脉冲，只说"正在停止中所以不能按"会丢掉进行中的那一半）。
  // 有 reason 文案就用它，不再看 enabled（与 iOS 的 REASON_HINT 同规则）：disabled 时它是
  // "为什么不能按"，enabled 时（目前只有 busy——2026-08-18 起 play 在 AI 忙时照样可按）
  // 它是"按下去会发生什么"的后果说明（排队、对话结束后自动开始）。
  const detail = ctl.pulsing && whenPulsing ? whenPulsing : why ? t(why) : whenEnabled;
  const label = detail ? `${name} — ${detail}` : name;
  // 脉冲类名**由 ctl 决定**，不看点击（T49 R2/R5）：谁该脉冲是 shared 那个纯函数算的，
  // 两端同源；服务端没受理的点击不会让它亮。`aria-busy` 给读屏用户同一条信息 ——
  // "闪"只对看得见的人有效。
  return (
    <button
      className={`${className}${ctl.pulsing ? " run-pulsing" : ""}`}
      data-live={live ?? undefined}
      onClick={onClick}
      disabled={!ctl.enabled}
      title={label}
      aria-label={label}
      aria-busy={ctl.pulsing || undefined}
    >
      {icon}
      {/* 化繁为简 P0（2026-08-25 用户拍板）：可见文字回归——T44②「只留图标」被推翻，触屏
          拿不到 title/aria，三颗无字按钮对不懂的人是三个谜。name 与 aria 同源，原因仍走 title。 */}
      <span className="run-btn-label">{name}</span>
    </button>
  );
}

function LockIcon() {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" width="22" height="22" viewBox="0 0 24 24" aria-hidden="true">
      <path
        fill="currentColor"
        d="M12 2a5 5 0 0 0-5 5v3H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2h-1V7a5 5 0 0 0-5-5m-3 5a3 3 0 1 1 6 0v3H9zm3 7a1.5 1.5 0 0 1 .75 2.8V18a.75.75 0 0 1-1.5 0v-1.2A1.5 1.5 0 0 1 12 14"
      />
    </svg>
  );
}

function RetryIcon() {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
      <path d="M3 3v5h5" />
    </svg>
  );
}

function ArchiveIcon() {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" width="17" height="17" viewBox="0 0 24 24" aria-hidden="true">
      <path fill="currentColor" d="M12 10.577q-.213 0-.357.143t-.143.357v4.2l-1.746-1.746q-.14-.14-.344-.15t-.364.15t-.16.354t.16.354l2.388 2.388q.243.242.566.242t.566-.242l2.388-2.388q.14-.141.15-.345t-.15-.363t-.354-.16t-.354.16L12.5 15.277v-4.2q0-.213-.143-.357T12 10.577m-7-2.77v10.578q0 .269.173.442t.443.173h12.769q.269 0 .442-.173t.173-.442V7.808zM5.77 20q-.672 0-1.221-.549T4 18.231V7.486q0-.292.093-.55t.28-.475l1.558-1.87q.217-.293.543-.442T7.173 4h9.616q.372 0 .708.149t.553.441l1.577 1.91q.187.217.28.485q.093.267.093.56V18.23q0 .671-.549 1.22t-1.22.549zM5.38 6.808H18.6L17.27 5.21q-.097-.096-.222-.153T16.788 5H7.192q-.134 0-.26.058t-.22.154zM12 13.404" />
    </svg>
  );
}

/** T154 · 队列锁（MynaUI `lock-circle`，Ethan 在需求里贴的素材；iOS 侧同一份 path）。
 *  描边跟 `currentColor`，尺寸与拖拽柄同级。 */
function QueueLockIcon() {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" aria-hidden="true">
      <g fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.5">
        <path d="M21 12a9 9 0 1 1-18 0a9 9 0 0 1 18 0" />
        <path d="M14.004 10.947V8.925c0-2.641-4.008-2.491-4.008 0v2.021m-.994 0h5.996c.553 0 1.002.453 1.002 1.011v3.032c0 .558-.449 1.011-1.002 1.011H9.002A1.006 1.006 0 0 1 8 14.99v-3.033c0-.558.449-1.01 1.002-1.01" />
      </g>
    </svg>
  );
}

function ArchiveToggleIcon() {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" aria-hidden="true">
      <path fill="currentColor" d="M14.5 11c.28 0 .5.22.5.5V13H9v-1.5c0-.28.22-.5.5-.5zm5.5 2.55V10h-2v3.06c.69.08 1.36.25 2 .49M21 9H3V3h18zm-2-4H5v2h14zM8.85 19H6v-9H4v11h5.78c-.24-.39-.46-.81-.64-1.25zM17 18c-.56 0-1 .44-1 1s.44 1 1 1s1-.44 1-1s-.44-1-1-1m6 1c-.94 2.34-3.27 4-6 4s-5.06-1.66-6-4c.94-2.34 3.27-4 6-4s5.06 1.66 6 4m-3.5 0a2.5 2.5 0 0 0-5 0a2.5 2.5 0 0 0 5 0" />
    </svg>
  );
}

function EditIcon() {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" aria-hidden="true">
      <path fill="currentColor" d="M5 18h4.24a1 1 0 0 0 .71-.29l6.92-6.93L19.71 8a1 1 0 0 0 0-1.42l-4.24-4.29a1 1 0 0 0-1.42 0l-2.82 2.83l-6.94 6.93a1 1 0 0 0-.29.71V17a1 1 0 0 0 1 1m9.76-13.59l2.83 2.83l-1.42 1.42l-2.83-2.83ZM6 13.17l5.93-5.93l2.83 2.83L8.83 16H6ZM21 20H3a1 1 0 0 0 0 2h18a1 1 0 0 0 0-2" />
    </svg>
  );
}

function formatArchivedAt(value: number): string {
  return ARCHIVE_DATE_FORMAT.format(new Date(value));
}

function AddQueueModal({
  initialType,
  initialTitle = "",
  initialDetail = "",
  modalTitle = t("queue.addModalTitle"),
  submitLabel = t("common.add"),
  onClose,
  onSubmit,
  onDelete,
  onArchive,
  busy = null,
}: {
  initialType: QueueItemType;
  initialTitle?: string;
  initialDetail?: string;
  modalTitle?: string;
  submitLabel?: string;
  onClose: () => void;
  /** 返回「帧有没有真的发出去」：false = 弹层留着、输入不清（bugfind #2 —— 断线时照关照清，
   *  用户刚打的标题详情就凭空没了；口径同 sendChat 的 `5a14f6eb0`）。 */
  onSubmit: (type: QueueItemType, title: string, detail: string) => boolean;
  onDelete?: () => void;
  /** 归档不做乐观关闭：成功后权威 queue 广播会把卡片移入归档区并卸载弹层；
   *  断线或服务端拒绝时没有广播，弹层原地保留，不能把失败伪装成成功。 */
  onArchive?: () => void;
  /** 2026-09-08 · 正在等服务端确认的那颗动作：按钮换转圈、整组禁用；确认到了由父级关弹层，被拒 / 超时由 useQueueOp 收转圈。 */
  busy?: QueueOpKind | null;
}) {
  const [type, setType] = useState<QueueItemType>(initialType);
  const [title, setTitle] = useState(initialTitle);
  const [detail, setDetail] = useState(initialDetail);
  const canAdd = title.trim().length > 0;
  const add = () => {
    const nextTitle = title.trim();
    if (!nextTitle) return;
    onSubmit(type, nextTitle, detail.trim());
  };

  return (
    <Modal onClose={busy ? () => undefined : onClose}>
      <div className="queue-add-modal">
        <div className="qam-head">
          <b>{modalTitle}</b>
        </div>
        <div className="type-toggle qam-type">
          <button className={type === "feature" ? "on-feat" : ""} onClick={() => setType("feature")}>
            {t("common.feature")}
          </button>
          <button className={type === "bug" ? "on-bug" : ""} onClick={() => setType("bug")}>
            {t("common.bug")}
          </button>
        </div>
        <label className="qam-field">
          <span>{t("queue.describeLabel")}</span>
          <input
            autoFocus
            placeholder={type === "bug" ? t("queue.bugPlaceholder") : t("queue.featurePlaceholder")}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            onKeyDown={(e) => {
              if (isSubmitEnter(e)) add();
            }}
          />
        </label>
        <label className="qam-field">
          <span>{t("queue.detailsLabel")}</span>
          <textarea placeholder={t("queue.detailPlaceholder")} value={detail} onChange={(e) => setDetail(e.target.value)} />
        </label>
        <div className="qam-actions" role="group" aria-label={`${modalTitle} actions`}>
          {onDelete && (
            <button className="qam-delete" onClick={onDelete} disabled={!!busy} aria-busy={busy === "delete" || undefined} data-busy={busy === "delete" ? "1" : undefined}>
              {busy === "delete" ? <IcoSpinner size={12} /> : t("common.delete")}
            </button>
          )}
          {onArchive && (
            <button className="qam-archive" onClick={onArchive} disabled={!!busy} aria-busy={busy === "archive" || undefined} data-busy={busy === "archive" ? "1" : undefined}>
              {busy === "archive" ? <IcoSpinner size={12} /> : t("queue.archive")}
            </button>
          )}
          <button onClick={onClose} disabled={!!busy}>
            {t("common.cancel")}
          </button>
          <button className="primary" onClick={add} disabled={!canAdd || !!busy} aria-busy={busy === "save" || undefined} data-busy={busy === "save" ? "1" : undefined}>
            {busy === "save" ? <IcoSpinner size={12} /> : submitLabel}
          </button>
        </div>
      </div>
    </Modal>
  );
}

// export：usage-ledger 渲染探针要渲染**真正的承载行**（只渲染子组件 RunUsageSummary 挡不住
// 「接线时把 runLog 过滤了再传」这类改动 —— grade#1 R2 反例）
/** T249 · 行首「置顶」图标：箭头顶到横线（一次性移到最前）。 */
function QueuePinIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 3h10" />
      <path d="M8 13V6" />
      <path d="M5 9l3-3 3 3" />
    </svg>
  );
}

export function QueueCard({
  item,
  runningNow,
  phaseLabel = (phase: RunPhase) => t(PHASE_LABEL[phase]),
  archivedAtLabel,
  orphaned = false,
  locked = false,
}: {
  item: QueueItem;
  runningNow: boolean;
  phaseLabel?: (phase: RunPhase) => string;
  archivedAtLabel?: string;
  /** T154 · 有一轮在飞（`queueReorderLocked`）——行首那一格换成锁（T249 起那一格是置顶按钮，不再是拖拽柄）。
   *  **只换这一格**：归档/重试/running/本地保存中那几支照旧。 */
  locked?: boolean;
  /** running 状态但编排器空闲 = 进程重启/崩溃遗留的孤儿 —— 给解卡重试按钮而非转圈 */
  orphaned?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  // 2026-09-08 · Save / Delete / Archive 等服务端确认：Save 的确认 = 权威 queue 帧里这条的 type/title/detail 与提交值一致；
  // Delete / Archive 的确认 = 这张卡从当前列表卸载（归档卡在另一个列表重挂）。被拒 / 超时由 useQueueOp 收转圈。
  const op = useQueueOp();
  const [expect, setExpect] = useState<{ type: QueueItemType; title: string; detail: string } | null>(null);
  useEffect(() => {
    if (op.busy === "save" && expect && item.type === expect.type && item.title === expect.title && item.detail === expect.detail) {
      op.done();
      setExpect(null);
      setEditOpen(false);
    }
  }, [op, expect, item.type, item.title, item.detail]);
  const phases = phasesForType(item.type);
  const activeIdx = item.phase ? phases.indexOf(item.phase) : -1;
  const completed = item.status === "done" || item.status === "archived";
  const canArchive = item.status === "done";
  const archived = item.status === "archived";
  // 本地乐观行（bugfind #2）：服务端还不认识这个 id，拖拽/编辑/删除都只会打空 —— 全关掉，
  // 只留内容与一行状态提示。ack 到达后这一行**原地换成权威 id**（ok，于是这些入口自然
  // 解锁）或标红（拒收）—— 见 stores.ts 的 `queue.ack` 与 review #10。
  const localSave = item.localSave;
  const editable = !localSave && item.status !== "done" && item.status !== "running" && item.status !== "archived";
  // 2026-09-21 · 混语 team 时标题行右端给一颗「翻译」按钮：点一下把标题与正文翻成我的语言、再点回原文。
  // 译文只进显示 —— 编辑 / 删除回路仍认原文
  const lang = useTranslateToggle(item.projectId, [item.title, item.detail]);
  const detailText = lang.tr(item.detail).trim();
  const titleText = lang.tr(item.title);

  return (
    <div
      className={`q-item ${item.status} ${runningNow ? "running" : ""} ${localSave ? `local-${localSave}` : ""}`}
      data-qid={item.id}
      onClick={() => setOpen((v) => !v)}
    >
      <div className={`top ${item.source ? "has-src" : ""}`}>
        {localSave ? (
          <span className="q-local-mark" title={localSave === "saving" ? t("queue.saving") : t("queue.saveFailed")}>
            {localSave === "saving" ? "⋯" : "!"}
          </span>
        ) : item.status === "pending" ? (
          locked ? (
            // 锁态**不挂 pointer-down**：入口本身消失，而不是"还能按但什么都不做"
            <span className="q-lock" title={t("queue.lockedWhileRunning")} aria-label={t("queue.lockedWhileRunning")}>
              <QueueLockIcon />
            </span>
          ) : (
            // T249 · 一次性置顶（Ethan 2026-09-10）：拖拽柄退场，行首就是这颗按钮；动作只有 shared 的 pinQueueItem（无状态位、无取消）
            <button
              type="button"
              className="q-pin"
              title={t("queue.pinToTop")}
              aria-label={t("queue.pinToTop")}
              onClick={(e) => {
                e.stopPropagation();
                pinQueueItem(item.id);
              }}
            >
              <QueuePinIcon />
            </button>
          )
        ) : canArchive ? (
          <button
            className="archive-btn"
            title={t("queue.archive")}
            aria-label={t("queue.archive")}
            disabled={op.busy === "archive"}
            aria-busy={op.busy === "archive" || undefined}
            onClick={(e) => {
              e.stopPropagation();
              if (updateQueueItem(item.id, { status: "archived" })) op.start("archive");
            }}
          >
            {op.busy === "archive" ? <IcoSpinner size={12} /> : <ArchiveIcon />}
          </button>
        ) : archived ? (
          <span className="archive-mark" title={t("queue.archived")}>
            <ArchiveIcon />
          </span>
        ) : item.status === "failed" || item.status === "cancelled" || orphaned ? (
          <button
            className="retry-btn"
            title={orphaned ? t("queue.requeueTitle") : t("queue.retryTitle")}
            aria-label={t("queue.retry")}
            onClick={(e) => {
              e.stopPropagation();
              updateQueueItem(item.id, { status: "pending" });
            }}
          >
            <RetryIcon />
          </button>
        ) : (
          <span style={{ width: 17 }} />
        )}
        {/* 2026-09-24 Ethan（直改）· 来源标签从标题右侧挪到标题**上方**（没有就不渲染、不占位）；运行转圈也不再挤在标题行，
            搬到下面 phase-row 的右端（更小）。标题于是拿回整行宽度。 */}
        <span className="q-title-wrap">
          {/* genkiai-issue 同步来的条目带来源标签（`--source getder`），一眼分清手工建的与同步来的 */}
          {item.source && (
            <span className="q-src" title={t("queue.sourceTitle", { source: item.source, name: item.createdByName })}>
              {item.source}
            </span>
          )}
          <span className={`title ${item.status === "done" ? "strike" : ""}`} title={titleText}>
            {titleText}
          </span>
        </span>
        <LangToggle lang={lang} />
      </div>
      {archivedAtLabel && <div className="archive-time">{t("queue.archivedAt", { time: archivedAtLabel })}</div>}

      {(item.status === "running" || (open && item.runLog.length > 0)) && (
        <div className="phase-row">
          {phases.map((p, i) => (
            <span key={p} className={`phase-step ${i === activeIdx ? "active" : ""} ${activeIdx > i || completed ? "passed" : ""}`}>
              {i === activeIdx && !orphaned && <span className="spinner" style={{ width: 9, height: 9, borderWidth: 1.5 }} />}
              {phaseLabel(p)}
            </span>
          ))}
          <RunUsageSummary runLog={item.runLog} />
          {item.status === "running" && !orphaned && <span className="spinner q-run-spinner" aria-label={t("queue.liveRunning")} />}
        </div>
      )}

      {open && (
        <div className="q-expanded" onClick={(e) => e.stopPropagation()}>
          {detailText && (
            <div className="q-detail-block">
              <div className="q-detail-label">{t("queue.detailsLabel")}</div>
              <div className="q-detail-text">{detailText}</div>
            </div>
          )}
          {item.runLog.map((l, i) => {
            const usage = entryUsageLabel(l); // T64：该轮用量后缀（降级条目只有时长，无台账则空串不渲染）
            return (
              <div key={i} className="detail" style={{ color: "var(--text-3)", fontSize: 12 }}>
                <b style={{ color: "var(--text-2)" }}>{l.phase}</b> · {l.summary.slice(0, 200)}
                {usage && <span style={{ whiteSpace: "nowrap", opacity: 0.85 }}> · {usage}</span>}
              </div>
            );
          })}
          {item.error && <div className="err">{item.error}</div>}
          {editable && (
            <div className="q-item-actions">
              <button
                className="edit-action"
                onClick={(e) => {
                  e.stopPropagation();
                  setEditOpen(true);
                }}
                title={t("queue.edit")}
                aria-label={t("queue.edit")}
              >
                <EditIcon />
              </button>
            </div>
          )}
        </div>
      )}
      {editOpen && (
        <div onClick={(e) => e.stopPropagation()}>
          <AddQueueModal
            initialType={item.type}
            initialTitle={item.title}
            initialDetail={item.detail}
            modalTitle={t("queue.editModalTitle")}
            submitLabel={t("common.save")}
            onClose={() => setEditOpen(false)}
            busy={op.busy}
            onSubmit={(itemType, title, detail) => {
              if (!updateQueueItem(item.id, { type: itemType, title, detail })) return false;
              // 不再乐观关闭（2026-09-08）：Save 键转圈，等权威 queue 帧回来这条与提交值一致才关
              const same = item.type === itemType && item.title === title && item.detail === detail;
              if (same) {
                setEditOpen(false);
                return true;
              }
              setExpect({ type: itemType, title, detail });
              op.start("save");
              return true;
            }}
            onDelete={async () => {
              // **先过二次确认**（bugfind #1 @ `3034a276`）：条目连着它的 detail 与 runLog
              // 一起没，且不可撤销。文案取 shared 唯一事实源，与 iOS 同一句。
              if (!(await confirmDialog(confirmDeleteQueueItem(item.title)))) return;
              // Delete 键转圈，等这条从 queue 帧里消失（本卡卸载）才算关；被拒 / 超时收转圈留在编辑态
              if (removeQueueItem(item.id)) op.start("delete");
            }}
            onArchive={() => {
              // 只负责投递，等服务端 queue 广播把同一 id 真正移入归档区后，当前 QueueCard 卸载才关闭弹层。
              // send=false 或服务端拒绝都留在编辑态；2026-09-08 起等的期间 Archive 键转圈。
              if (updateQueueItem(item.id, { status: "archived" })) op.start("archive");
            }}
          />
        </div>
      )}
    </div>
  );
}
