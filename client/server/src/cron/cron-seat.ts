import { reviewEnvironment, reviewEnvFiles, reviewModelSecrets } from "../project-settings.js";
import { effortForModel } from "@genkiai-studio/shared/models";
import { normalizeEffortSetting } from "@genkiai-studio/shared/effort";
/**
 * **定时任务独立席位**（2026-09-01 Meng 拍板直改）—— 定时任务不再「像人一样在 Chat 里
 * @ 一次」，而是**到点即起一个一次性 CLI 轮**，与主 chat 完全并行、上下文完全隔离。
 *
 * 设计要点（拍板原文的实现位）：
 *  - **每次执行都是全新 CLI**：cron 各发之间无上下文依赖，长活会话在这里只有成本没有收益。
 *    进程跑完即收（`seat_recycle`），不留任何跨发状态。
 *  - **丢弃语义**：本项目已有一个 cron 轮在途（含挂着 ask 卡等人）⇒ 新到点的任务**直接丢弃**
 *    （log info 留痕），不排队、不持有 —— held 队列的 cron 支线随之退役。
 *  - **与主 chat 并行**：席位有自己的 nonce（`ChatTurnRegistry` 天然支持多 entry），
 *    ask / queue_items / genkiai-cron 回环全按 chat 席同一套准入走。
 *  - **单写租约不变**：要动工作树先并入引擎单飞道（与 chat 全权限轮同构）；
 *    道被占（Auto-Run / chat 全权限轮在途）⇒ 本发降级只读跑，不等、不抢。
 *  - **产出**：过程不留观（不落库）；每一轮在任务面 Logs 里恒**一条**、同 id 原地更新（`run-log.ts`，经 `postTaskLog`
 *    落 hub 定的任务房）：起跑「开始执行」→ 收尾 🍺 完成 + 最终正文 / 🛑 停止（谁停的、重启打断）/ ⚠️ 失败、顺延。
 *    ask 卡照常可交互（归 task 房由 hub 按 origin 判）。
 *
 * 与 `scheduler.ts` 的分工：调度器只管「什么时候到点」，本模块只管「到点后怎么跑」。
 */
import { entryExists, entryIsDirectoryStrict, existingEntries } from "../units/fs.js";
import type { ShutdownWorkload } from "../shutdown.js";
import { TASK_ROOM, type CronJob } from "@genkiai-studio/shared/types";
import type { StudioConfig } from "../config.js";
import { internalAskUrlFor } from "../config.js";
import { expectedMcpServers, mcpConfigJson, primeSeatLibrary } from "../engine/mcp-config.js";
import { CliStreamSession, type CancelReason, type EngineSession } from "../engine/cli-session.js";
import { CodexAppSession } from "../engine/codex-session.js";
import { GeminiAcpSession, mcpLauncherOf } from "../engine/gemini-session.js";
import { seatEnforcesSettings } from "../domains/seat.js";
import type { CodexPluginInstallHost } from "../engine/codex-plugin-install.js";
import type { ChatTurnLease, ChatTurnRegistry } from "../chat/chat-turns.js";
import { libraryPolicy } from "../library/policy.js";
import { unitScopeOf } from "../units/registry.js";
import { domainSeatContext, domainSeatPromptSection, domainSeatSettingsJson, type DomainSeatContext, type DomainSeatDeps } from "../domains/index.js";
import { MAIN_PROJECT_ID } from "../projects.js";
import { providerForModel, type ModelProvider } from "../models.js";
import { cliUsageProviderOf, currentCatalog, customTransportEnv, transportOf } from "../model-config.js";
import { redactSecrets } from "@genkiai-studio/shared/redact";
import { newId } from "../ids.js";
import { AskTally, AskWaitClock } from "../ask-wait-clock.js";
import { createLogger, type Span } from "../log.js";
import { attributeCliFailure } from "../failure-attribution.js";
import type { CloseFacts } from "../engine/cli-session.js";
import { claudeSeatSilenceWatch, stallTimeoutOverrideMs } from "../engine/cli-session.js";
import { seatMachinePath, seatRulePath, seatToolPathsFor } from "../engine/seat-files.js";
import { workMachineDown } from "../agent-client/boot.js";
import { LINK_OUTCOME_TEXT, linkOutcomeOf, type LinkOutcome } from "../agent-client/child.js";
import { CronTurnWindows, isRoutineCronTurnEnd, type TurnSample } from "./turn-window.js";
import { TurnWorkClock, slowVsBaseline, workBreakdown } from "./turn-work.js";
import { laneBlockFields, type ExternalLaneHolder, type LaneBlock } from "../engine/lane-block.js";
import type { CronRunLedger } from "./run-ledger.js";
import { cloudBrowserPromptSection } from "../live-view.js";
import { requesterClockLine, stripEchoedClockLine } from "../requester-time.js";
import { notifyIdLine, type NotifyIdOf } from "../notify-sync.js";
import { cronRunDeferred, cronRunDone, cronRunFailed, cronRunStarted, cronRunStopped, type CronRunLogPayload, type CronRunLogRef } from "./run-log.js";

const log = createLogger("cron-seat");

/** 轮内静默看门狗（ask 人等豁免由 cli-session 内建）：Claude 流与 chat 席同一档 `claudeSeatSilenceWatch`
 *  （罩住 CLI 自己的判卡死 + 非流式重发，2026-09-23）；这里只剩 Codex 流沿用的旧 180s。 */
const CODEX_TURN_IDLE_TIMEOUT_MS = 180_000;

/** mock 引擎的假轮时长（冒烟用；生产 claude 引擎不读它）。 */
const MOCK_TURN_MS = Number(process.env["STUDIO_CRON_SEAT_MOCK_MS"] ?? "") || 150;
/** T248 · mock 假轮注入用的真实额度拒绝文案（2026-09-09 poly-weather 任务面逐字；stdout tail 截短）。 */
export const MOCK_FAIL_LIMIT_TEXT =
  "CLI turn errored (success, api_error_status=429): You've reached your Fable limit. Switch to another model, or manage usage credits at claude.ai/settings/usage?from=cc_cli_limit_message, to continue. | stdout tail: {\"type\":\"rate_limit_event\",\"rate_limit_info\":{\"status\":\"allowed\",\"rateLimitType\":\"five_hour\",\"overageStatus\":\"rejected\"}}";
/** T222 · 每 job 摘要窗口宽度（与 hub 连接摘要同宽）；测试可经 env 注入缩短（生产不设）。 */
const CRON_TURN_WINDOW_MS = Number(process.env["STUDIO_CRON_TURN_WINDOW_MS"] ?? "") || 3_600_000;
/** T309 · 免打基线落盘的 kv 键（turn-window.ts `BaselineStore`）。 */
export const CRON_BASELINE_KV_KEY = "cron:window-baseline";
/** T240 · 摘要免打的基线回看宽度 / 垫底窗口数（测试经 env 注入缩短；语义不变）。 */
export const CRON_BASELINE_MS = Number(process.env["STUDIO_CRON_BASELINE_MS"] ?? 24 * 60 * 60_000);
export const CRON_MIN_BASELINE_WINDOWS = Number(process.env["STUDIO_CRON_MIN_BASELINE_WINDOWS"] ?? 3);

const ASK_USER_TOOL = "mcp__genkiai-ask-user__ask_user";
const QUEUE_ITEMS_TOOL = "mcp__genkiai-ask-user__queue_items";
/** 与对话席同一工具面：cron 席也带 GENKIAI_CHAT_SEAT=1，ask-user MCP 照样注册 cron_items（定时任务的 AI 入口，随请求带担保凭据）。 */
const CRON_ITEMS_TOOL = "mcp__genkiai-ask-user__cron_items";
const FILE_BUG_TOOL = "mcp__genkiai-ask-user__file_bug";
/** 只读降级轮的内置工具面（与 chat 席 READONLY_TOOLS 同款；phase_gate 同样断在源头）。 */
const READONLY_TOOLS = ["Read", "Glob", "Grep", "WebSearch", "WebFetch"] as const;
const EXTRA_DISALLOWED = ["mcp__genkiai-ask-user__phase_gate"] as const;

/** 直改㉞ · `skipped_host_updating`：自更新切换期准入闸关着，本发跳过（与「席位忙则丢弃」同一纪律：不排队、不持有；下一次到点在新 release 上跑）。
 *  2-5 · `deferred_unreachable`：这个项目的工作机此刻连不上（「工作机连不上」）⇒ 本发不起轮、不记失败，**顺延**：调度器把它拨到一分钟后重试
 *  （不晚于下一次正常时刻），工作机回来的那一分钟里就跑（scheduler.ts）。 */
/** R8-CRON-1 · `skipped_author_gone` 不出自席位：hub.fireCronJob 在交给席位之前发现作者已不能访问项目 ⇒ 停用任务、本发不跑。 */
export type CronFireOutcome = "started" | "dropped_busy" | "skipped_no_project" | "skipped_host_updating" | "deferred_unreachable" | "skipped_author_gone";

/** drop 行的 title 截断上限（随 fire 路径从 ws-hub 迁来，语义原样）。 */
export const CRON_DROP_TITLE_MAX_CODE_POINTS = 80;

/** 日志字段按 Unicode code point 截，不把 emoji/扩展字符从代理对中间切开。 */
export function cronDropLogTitle(title: string): string {
  return Array.from(title).slice(0, CRON_DROP_TITLE_MAX_CODE_POINTS).join("");
}

export interface CronSeatDeps {
  cfg: StudioConfig;
  /** T309 · 窗口摘要免打基线的落盘口（`cron:window-baseline` 一个键）：给了 ⇒ 基线跨重启保留；不给（夹具）⇒ 只在内存。 */
  baselineKv?: { kvGet(key: string): string | null | undefined; kvSet(key: string, value: string): void };
  chatTurns: ChatTurnRegistry;
  /** 2026-09-10 · Codex 插件安装确认卡（cron 席跑 codex 时同样弹卡；缺席 ⇒ 照旧 cancel）。 */
  codexPluginHost?: CodexPluginInstallHost;
  /** 2026-10-23 · relay Notify 通道：席位 env `GENKIAI_NOTIFY_URL`；null = 没接 relay。 */
  notifyUrl?: string | null;
  /** 2026-10-23 · 任务创建者的 notify id（起轮帧一行；notify-sync.ts）。缺席 / 没回 ⇒ 不写。 */
  notifyIdOf?: NotifyIdOf;
  /** 2026-09-17 · 共享域（domains/seat.ts `domainSeatContext` 的两条依赖；cron 席此前不持 db）：`db` = 域 / 成员的查询面
   *  （传整个 StudioDb 即可），`allProjects` = 全部项目清单（studio.ts 传 `() => registry.list()`）。两者都可选只为存量夹具：
   *  任一缺席 ⇒ 空上下文（不挂、不注入、不写 settings），warn 一次。 */
  db?: DomainSeatDeps["db"];
  allProjects?: DomainSeatDeps["allProjects"];
  getProjectPath: (projectId: string) => string | null;
  /** 项目级 Dev 模型覆写（projects_meta.model；未设 = cfg.model）—— 定时任务席随 Dev 模型，与对话席同源（2026-10-13 Chat 并入 Dev）。 */
  devModelOf: (projectId: string) => string | null | undefined;
  devEffortOf?: (projectId: string) => string | null | undefined;
  reviewSettingsOf?: (projectId: string) => { model: string; effort: string };
  /** 2026-10-05 · 项目设置的子代理下限段（project-settings.ts `subagentFloorSection`，每轮现读）；缺席 = 不注入。 */
  subagentFloorOf?: (projectId: string) => string;
  /** 引擎道空闲判定 + 单飞占道（与 chat 席同一对闭包，主 wiring 传同一份）。主 wiring 的 engineFree = `laneBlockOf(p) === null`。 */
  engineFree: (projectId: string) => boolean;
  /** T313 · 道不空时的原因与占道者（lane-block.ts，主 wiring 必传）：降级的那一轮并进 turn end。缺席（存量夹具）⇒ 行里没有这两格。 */
  laneBlockOf?: (projectId: string) => LaneBlock | null;
  /** `holder`：本席占道期间自报的 turnId / jobId / 等卡（另一席此刻降级时由 `laneHolderOf` 读到）。 */
  holdEngineLane: <T>(projectId: string, detail: string, fn: () => Promise<T>, holder?: ExternalLaneHolder) => Promise<T>;
  /** 占道后的写权复查（audit#1 @ cc37d2e5 [0] hotfix）：Auto-Run 在途且未让路 = 不许写。
   *  语义对齐 chat 席 `runBlocksHeld`（runActive && !runYielding）——**绝不能**在道内复查
   *  engineFree：`runExternalExclusive` 进回调前已把本席记 busy，复查必假 ⇒ 真引擎下
   *  cron 席恒被降级只读（mock 分支不占道，冒烟当时测不到，正是它漏网的原因）。 */
  runBlocksWrite: (projectId: string) => boolean;
  /** T313 · 占道后复查判了不许写时的那一格（`{blockedBy:"autorun", holder:{itemId}}`，与 runBlocksWrite 同一事实源）。缺席 ⇒ 不带。 */
  autorunBlockOf?: (projectId: string) => LaneBlock | null;
  /** 任务面 Logs 里这一轮的那一条（`run-log.ts`：英文罐头 + 占位，hub 按创建者 `createdBy` 的 Output Lang 翻后落库）：
   *  `ref.createdAt` 为 null 是首发（返回落库的 createdAt），之后同 id 原地更新正文（房间归属由 hub 决定）。 */
  postTaskLog: (projectId: string, ref: CronRunLogRef, log: CronRunLogPayload, turnId: string, createdBy: string, run?: { jobId: string; title: string }) => number;
  /** 运行集变化（起跑/收尾）→ hub 重播 cron 帧（客户端任务钮的蓝灯）与项目列表（项目行的 `taskLive`）。 */
  onRunningChanged: (projectId: string) => void;
  /** 任务创建者记下的本机时区（`users.tz`）：报时行按它出（requester-time.ts）。缺席 / 认不出 ⇒ 主机时区。 */
  userTzOf?: (userId: string) => string | null | undefined;
  /**
   * 这条任务到点起的轮替谁跑（云浏览器只开他的，browser-access.ts）：任务现在这份内容是创建者本人亲手写下或担保的才有（db `authored_by`）——
   * AI 入口（`genkiai-cron`）建 / 改的任务当场生效，归属到的那位真人就是起那一轮的人才记他（http.ts `vouchedActor`），否则没人担保。
   * 没人担保 ⇒ null，这一轮不开任何人的浏览器。缺席 = 恒无。
   */
  browserPrincipalOf?: (job: CronJob) => { id: string; name: string } | null;
  /** 2026-10-23 · 到点产出要推给谁（notify id 给谁）：创建者是真人就是他；Assistant 替项目建的任务创建者是 `staff:<id>`（不是人），
   *  则给那只 Assistant 的主人（review @ 461dd2d9 [3]）。缺席 ⇒ 按创建者字面取（staff 作者拿不到 token）。 */
  notifyPrincipalOf?: (job: CronJob) => { id: string; name: string } | null;
  /** 直改㉞ · 切换期准入闸（`HostDrainGate.closed`）：闸关 ⇒ 到点的任务本发跳过（`skipped_host_updating`）。缺席 = 闸恒开。 */
  hostDraining?: () => boolean;
  /** 在途账本（`run-ledger.ts`）：起轮记一条、收尾摘掉；被关停截断的那一轮记录留着，新进程启动时据它给处置。缺席 = 不记（存量夹具）。 */
  runLedger?: CronRunLedger;
  /** 2026-10-12 · 远程主机的本轮段（remote-assist/prompt.ts）：项目配了主机 ⇒ 到点那一轮带现状，没有 ⇒ ""。缺席 = 不注入。 */
  remoteSectionFor?: (projectId: string) => string;
}

interface SeatEntry {
  projectId: string;
  jobId: string;
  title: string;
  turnId: string;
  startedAt: number;
  /** mock 假轮的中断把手；真引擎轮为 null（取消走 session.cancel）。 */
  abortMock: (() => void) | null;
  session: EngineSession | null;
  cancelled: boolean;
  /** 这一轮是被关停截断的（`shutdown()` 置位）：收尾时不摘账本记录 —— 那条记录是留给下一个进程的。 */
  shutdownCut: boolean;
  /** 这一轮的结果已定（引擎轮跑完 / 抛了，且不是被取消的）：账本当场摘掉、`shutdown()` 不再把它标成被打断 —— 否则关停恰落在 sendMessage
   *  之后、`seat_recycle` 收进程之前的那段里，下一个进程把已经跑完的这一发再跑一次（副作用翻倍）。 */
  outcomeFinal: boolean;
  /** T216 · 本轮写权（真引擎轮定格；mock 假轮 null）—— 随 turn end 行出，与 CLI closed 的 closeContext 同值。 */
  fullAccess: boolean | null;
  /** T313 · 降级只读的原因与占道者（定写权那一刻取）；写道轮 / mock 假轮 null。 */
  laneBlock: LaneBlock | null;
  /** T216 · 冷启动读数（cli-session 在 ready 时定格，收尾时读走）。turn end 是 cron 轮唯一的
   *  默认通道收尾行 —— 常规回收的 `CLI closed` 已降 debug，readyMs/三段不挂这里就读不到。 */
  coldStart: { readyMs: number | null; breakdown: Record<string, number> | null } | null;
  /** T316 ③ · 本轮工具调用计时（tool_use → tool_result 按 id 配对；问人的工具不算，那段在 askWaitMs）—— turn end 的 breakdown 由它拆出 modelMs / toolMs。 */
  work: TurnWorkClock;
  /** T233 · 真引擎轮的关停事实（收尾前从 session 读走）—— turn end 的 reason 由它 + 错误文案定。 */
  lastClose?: CloseFacts | null;
  /** T309 · 这一轮 CLI 进程的 pid（工作机上的号，`onPidChange` 记最后一个非空值）：接入端把常规收尾的起 / 退行落 debug 之后，
   *  failed 的 turn end 行靠它对到 `agent.proc` 的进程行。mock 假轮 / 没起来 ⇒ 无。 */
  pid?: number;
  /** T222 grade#1 R3 · 本轮 `run()` 的收尾 promise（turn end 落行 + 窗口入账都在它里面）：
   *  关停要等它，否则 `flushAll()` 跑在 `windows.record()` 之前，被取消的那轮记进冲刷之后的新窗、从关停摘要里消失。 */
  settled: Promise<void>;
  /** 这一轮的生命周期记录：`cron task turn start`（阶段行）开，`cron task turn end` 收；收尾代码本身抛了、终局行还没打出去时，
   *  由 fire() 兜底的那条 WARN 收。base = projectId / jobId（这一轮的每一行都以这两格开头）。目录不在而跳过的那一发不开。 */
  span: Span | null;
  /** 任务面 Logs 里这一轮的那一条（run-log.ts）：id 在 fire 时铸，首发后记 createdAt。 */
  log: CronRunLogRef;
  /** 引擎轮的最终正文（收尾并进 🍺 那一条；取消的轮不投）。 */
  replyText: string;
  /** 取消归因（cancelProject）：🛑 那一条据此说谁停的 / 被重启打断；dispose（删项目）后不再写 Logs。T326 起也进 turn end（cancelReason / cancelBy）。 */
  cancelReason: CancelReason | null;
  cancelBy: string | null;
  /** 这一发是到点那一次（1）还是重启后补的重跑（2）—— 在途账本 `begin` 给的；没接账本 ⇒ 1。turn end 的 disposition 据此判「再被截断还重不重跑」。 */
  attempt: number;
}

/**
 * T233 · cron 轮非 done 收尾的归因（纯函数，守卫直验）：
 *  - cancelled ⇒ `cancelled:<CancelReason>`（原因不明 ⇒ `cancelled`），errClass 恒 `cancelled`（不是失败，不走失败分类表）；
 *    T326 起另带 cancelReason / cancelBy（人点停止时的发起人）/ disposition（会不会重跑，`cronCancelDisposition`）——
 *    此前 Restart services 截断与人点停止在终局行上同形（reason "cancelled" / errClass "other"），原因只在阶段行、去向要等下一个进程开机；
 *  - 2-5 · 轮跑到一半链路那一侧断了（`linkOutcomeOf`：工作机连不上 / 控制面不可达）⇒ reason 与 errClass 都是那个类别 —— 这一轮记 `deferred`，
 *    不记失败、不投失败正文（顺延到下一次正常时刻）；
 *  - session 判死（killedBy:"stall"）或错误文案点名 turn stalled ⇒ `stalled`；
 *  - 进程带非零退出码 ⇒ `exit_code:<N>`；其余 ⇒ `error`。
 * errClass 走 `attributeCliFailure` 同一张分类表（rate_limit / spend_limit / auth / upstream / client_error / other —— T261 起 other 只留抠不到状态码的）。
 */
export interface CronTurnEnding {
  reason: string;
  errClass: string;
  /** T248 · 从失败文案抠到的 HTTP 状态码（`attributeCliFailure` 算出的那个，不再只取 category）；抠不到就是 null，不造数。 */
  apiErrorStatus: number | null;
  /** T248 · 失败正文头 200 字符（经 `redactSecrets`）——此前正文只投任务面，日志里 15 连败一个字都读不到。 */
  err: string;
  /** T250 · 只在 reason:"stalled" 时有：判死那一刻的最后一次工具名 / 进程树最深一条命令（session 的 closeFacts().stall；
   *  取不到如实 null）。此前要去 pm2-err 对同秒的 `turn stalled` WARN 才拼得上「卡在哪条命令」。 */
  lastTool?: string | null;
  deepestChild?: string | null;
  /** T326 · 只在 cancelled 时有：谁取消的（restart_shutdown / user_stop / dispose …；不明 ⇒ null）、人点停止时的发起人、会不会重跑。 */
  cancelReason?: CancelReason | null;
  cancelBy?: string | null;
  disposition?: CronCancelDisposition;
}

/** T326 · 取消的轮会不会重跑（turn end 的 disposition）。 */
export type CronCancelDisposition = "rerun" | "drop";

/**
 * T326 · 被取消那一轮的去向（纯函数，守卫直验）：
 *  - `rerun`：被关停截断（`shutdownCut`：账本带 interrupted 留给下一个进程）且是到点那一发（attempt 1）—— 下一个进程开机按
 *    scheduler.ts 的处置规则补跑一次；这期间任务被删 / 停用、或下一次正常时刻已到，开机会改判 skipped。
 *    终判是同 turnId 的 `cron run interrupted by restart {disposition}` 那一行；
 *  - `drop`：其余 —— 人点停止 / 删项目（账本当场摘）、被截断的本身已是重跑（开机判 second_interruption）。
 */
export function cronCancelDisposition(entry: { shutdownCut: boolean; attempt: number }): CronCancelDisposition {
  return entry.shutdownCut && entry.attempt < 2 ? "rerun" : "drop";
}

/**
 * T326 · 这一轮记不记 cancelled：取消要先于结果。结果已定（`markOutcomeFinal`：sendMessage 已返回或已抛，账本已摘）之后才到的取消 ——
 * 关停落在回收进程（`session.cancel(0, "seat_recycle")`）那一下 —— 不改结果：照记 done / failed，Logs 照投 🍺 / ⚠️，下一个进程也不重跑。
 */
export function cronCancelledFirst(entry: { cancelled: boolean; outcomeFinal: boolean }): boolean {
  return entry.cancelled && !entry.outcomeFinal;
}

/** T248 · turn end 行里的失败正文：与投任务面的 `failure` 同源，脱敏后截 200 字符。 */
export const CRON_TURN_ERR_MAX_CHARS = 200;

/** 准备阶段被取消时抛的错误文案：`run()` 按 `entry.cancelled` 记 outcome cancelled，不投失败正文。 */
const CRON_PREP_CANCELLED = "cron turn cancelled while the turn was being prepared";

export function cronTurnEndReason(input: {
  cancelled: boolean;
  failure: string;
  close: CloseFacts | null;
  link?: LinkOutcome | null;
  /** T326 · cancelled 时的归因三格（entry.cancelReason / cancelBy + cronCancelDisposition）。类型上必填：新的调用点不能漏掉取消归因
   *  （冒烟从 dist 直调时可缺 ⇒ 原因 null、去向 drop）。 */
  cancel: { reason: CancelReason | null; by: string | null; disposition: CronCancelDisposition };
}): CronTurnEnding {
  const attributed = attributeCliFailure(input.failure);
  const errClass = attributed.category;
  const tail = { errClass, apiErrorStatus: attributed.apiErrorStatus, err: redactSecrets(input.failure).slice(0, CRON_TURN_ERR_MAX_CHARS) };
  if (input.cancelled) {
    const why = input.cancel?.reason ?? null;
    return {
      reason: why ? `cancelled:${why}` : "cancelled",
      errClass: "cancelled",
      apiErrorStatus: null,
      err: tail.err,
      cancelReason: why,
      ...(input.cancel?.by ? { cancelBy: input.cancel.by } : {}),
      disposition: input.cancel?.disposition ?? "drop",
    };
  }
  if (input.link) return { reason: input.link, ...tail, errClass: input.link, apiErrorStatus: null };
  if (input.close?.killedBy === "stall" || /turn stalled/i.test(input.failure)) {
    // T250 · stalled 行自描述：现场随 CloseFacts.stall 带过来（判死那一刻定格），没有就如实 null、不编
    return { reason: "stalled", ...tail, lastTool: input.close?.stall?.lastTool ?? null, deepestChild: input.close?.stall?.deepestChild ?? null };
  }
  if (typeof input.close?.code === "number" && input.close.code !== 0) return { reason: `exit_code:${input.close.code}`, ...tail };
  // String.match 而非 RegExp.exec：cron/ 目录的「起进程原语只此一处」守卫按字面找 exec(（cron-action ⑱）
  const m = input.failure.match(/exit(?:ed)?(?: with)? (?:code )?(\d+)/i);
  if (m) return { reason: `exit_code:${m[1]}`, ...tail };
  return { reason: "error", ...tail };
}

export class CronSeat {
  /** projectId → 在途 cron 轮（每项目至多一个 —— 丢弃语义的账本）。 */
  private turns = new Map<string, SeatEntry>();
  private stopped = false;
  /** T222 · 每 (project, job) 一窗的轮次摘要；常规轮的逐轮行折掉后，这一行是本族在默认通道的终局行（窗口 span 归 CronTurnWindows）。 */
  private windows: CronTurnWindows;
  /** 2026-09-17 · 共享域：`deps.db` / `deps.allProjects` 缺席只 warn 一次（存量夹具直构不带它们） */
  private warnedNoDomainDeps = false;
  /** 2-5 · 因工作机连不上顺延着的 job → 这一段顺延的 span：第一次顺延开（事件行 info）、之后每分钟的重试是它的阶段行（debug，断几个小时也只一条 info），
   *  工作机回来后的那一发收（`cron task firing after a deferral …`）。 */
  private deferredJobs = new Map<string, Span>();

  constructor(private deps: CronSeatDeps) {
    const kv = deps.baselineKv;
    this.windows = new CronTurnWindows(
      CRON_TURN_WINDOW_MS,
      // 摘要行是窗口 span 的终局行，由 CronTurnWindows 在冲刷时写（免打判据 judgeWindow 按每 job 近期基线算）；这里不另观察
      () => undefined,
      Date.now,
      CRON_BASELINE_MS,
      CRON_MIN_BASELINE_WINDOWS,
      // T309 · 基线跨重启保留（Studio 的 kv）；夹具直构不给 ⇒ 只在内存（与从前同义）
      kv
        ? {
            load: () => {
              const raw = kv.kvGet(CRON_BASELINE_KV_KEY);
              return raw ? JSON.parse(raw) : null;
            },
            save: (history) => kv.kvSet(CRON_BASELINE_KV_KEY, JSON.stringify(history)),
          }
        : undefined,
    );
  }

  /** 2026-09-17 · 共享域上下文（domains/seat.ts 一处算，三席同用）。主项目入域只拿域目录，没入域 ⇒ 空上下文；
   *  db / allProjects 任一缺席（存量夹具）⇒ 空上下文，只 warn 一次不刷屏。 */
  private async domainContextFor(projectId: string, enforceable: boolean): Promise<DomainSeatContext> {
    const { db, allProjects } = this.deps;
    if (!db || !allProjects) {
      if (projectId !== MAIN_PROJECT_ID && !this.warnedNoDomainDeps) {
        this.warnedNoDomainDeps = true;
        log.warn("shared domains: deps.db / deps.allProjects missing — cron seat runs without domain mounts", { projectId });
      }
      return { addDirs: [], promptSection: "", allowanceLines: [], settings: null, denyRules: [], fingerprint: "none", domains: [], siblings: [] };
    }
    return domainSeatContext({ cfg: this.deps.cfg, db, allProjects }, projectId, { enforceable });
  }

  /** 客户端闪烁位的数据源：此刻在跑的 job id（每项目 0/1 个）。 */
  runningJobIds(projectId: string): string[] {
    const entry = this.turns.get(projectId);
    return entry ? [entry.jobId] : [];
  }

  /** 调度器到点入口。丢弃/跳过都在这里留痕，调用方不需要分支。 */
  fire(job: CronJob): CronFireOutcome {
    if (this.stopped) return "dropped_busy";
    const projectId = job.projectId;
    // 直改㉞ · 切换期准入闸：自更新已进快照 / 切换 / 重启 ⇒ 本发跳过（起了也只会被重启砍掉；不排队、不持有，
    // 与「席位忙则丢弃」同一纪律）。下一次到点在新 release 上照常跑。
    if (this.deps.hostDraining?.()) {
      log.info("cron task skipped — host is switching releases (drain gate closed); the next scheduled fire runs on the new release", {
        projectId,
        jobId: job.id,
        title: cronDropLogTitle(job.title),
      });
      return "skipped_host_updating";
    }
    const prev = this.turns.get(projectId);
    if (prev) {
      // 拍板原文：「如果 task 当前被阻塞了，新的 task 直接丢弃」—— 不排队、不持有。
      log.info("cron task dropped — a task turn is already running for this project", {
        projectId,
        jobId: job.id,
        title: cronDropLogTitle(job.title),
        runningJobId: prev.jobId,
        runningForMs: Date.now() - prev.startedAt,
      });
      return "dropped_busy";
    }
    const projectPath = this.deps.getProjectPath(projectId);
    if (!projectPath) {
      log.warn("cron task skipped — project path missing", { projectId, jobId: job.id });
      return "skipped_no_project";
    }
    // 2-5 · 工作机连不上：本发不起轮（起了也只会在第一次碰文件 / spawn 时 EUNREACHABLE，还会被误记成「项目目录不在」或失败）⇒ 顺延，不记失败
    if (workMachineDown({ projectId })) {
      const deferral = this.deferredJobs.get(job.id);
      const deferredMsg = `cron task deferred — ${LINK_OUTCOME_TEXT.machine_unreachable}; retried shortly, not counted as a failed run`;
      const deferredFields = { title: cronDropLogTitle(job.title), reason: "machine_unreachable" };
      // 同一段断线里第一次顺延 = 事件行（info），之后的重试 = 这段顺延的阶段行（debug）
      if (deferral) deferral.stage(deferredMsg, deferredFields);
      else {
        const opened = log.span("cron deferral", { fields: { projectId, jobId: job.id } });
        this.deferredJobs.set(job.id, opened);
        opened.event(deferredMsg, deferredFields);
      }
      return "deferred_unreachable";
    }
    const deferral = this.deferredJobs.get(job.id);
    if (deferral) {
      this.deferredJobs.delete(job.id);
      deferral.end("cron task firing after a deferral — the work machine is reachable again", { title: cronDropLogTitle(job.title) });
    }
    const entry: SeatEntry = {
      projectId,
      jobId: job.id,
      title: job.title,
      turnId: newId("t"),
      startedAt: Date.now(),
      abortMock: null,
      session: null,
      cancelled: false,
      shutdownCut: false,
      outcomeFinal: false,
      attempt: 1,
      fullAccess: null,
      laneBlock: null,
      coldStart: null,
      work: new TurnWorkClock(),
      settled: Promise.resolve(),
      span: null,
      log: { id: newId("m"), createdAt: null },
      replyText: "",
      cancelReason: null,
      cancelBy: null,
    };
    // 占位同步落（忙判据的原子性：同一项目同一时刻只有一发）；盘上「项目目录在不在」要经缝（async）问，挪进 settle 链的第一步 ——
    // 拆分 1-7：fire() 仍是调度器同步调的入口，目录缺席不再能同步回 skipped_no_project（调度器本来就把它记成 fired），改为
    // 占位后查、缺席即收摊（记同一行 warn、不起轮、不记 turn start；finally 照常补一次 running 广播，值与之前相同）。
    this.turns.set(projectId, entry);
    // 在途账本与占位同一拍落：从这里到收尾之间进程没了，新进程读得到这一轮
    const ledgerRecord = this.deps.runLedger?.begin(
      { jobId: job.id, projectId, title: job.title, createdBy: job.createdBy, kind: "turn", startedAt: entry.startedAt, turnId: entry.turnId },
      job.lastRunAt ?? entry.startedAt,
    );
    entry.attempt = ledgerRecord?.attempt ?? 1;
    entry.settled = this.startIfProjectPresent(job, entry, projectPath)
      .catch((err) => {
        // run() 自身已按路径收尾；这里只兜底「收尾代码本身抛了」的残余 —— turn end 还没打出去时，这条 WARN 就是这一轮的终局行
        const crashed = "cron task turn crashed outside its own settle path";
        if (entry.span && !entry.span.ended) entry.span.end(crashed, { err: String(err) }, { level: "warn" });
        else log.warn(crashed, { projectId, jobId: job.id, err: String(err) });
      })
      .finally(() => {
        if (this.turns.get(projectId) === entry) this.turns.delete(projectId);
        // 被关停截断的那一轮不摘：记录带着 interrupted 留给下一个进程
        if (!entry.shutdownCut) this.deps.runLedger?.end(job.id);
        this.deps.onRunningChanged(projectId);
      });
    return "started";
  }

  /**
   * fire() 占位之后的第一步：项目目录在（按父目录身份经 unitFsFor 问，与从前 existsSync 同权限面）才起轮。故障 ≠ 不在（决议 33，2-5 review）：
   * 只有 ENOENT / ENOTDIR 算目录不在（跳过这一发）；问不清（接入端没配这个根 ENXIO、EACCES、问到一半链路断了 …）交给 `run()` 同一处收尾 ——
   * 链路那一侧的按 `linkOutcomeOf` 记 deferred，其余记失败、投失败正文，不再被当成「项目目录不在」静默跳过。
   */
  private async startIfProjectPresent(job: CronJob, entry: SeatEntry, projectPath: string): Promise<void> {
    const projectId = job.projectId;
    const present = await entryIsDirectoryStrict(projectPath).catch((err: unknown) => ({ fault: err }));
    if (present === false) {
      log.warn("cron task skipped — project path missing", { projectId, jobId: job.id });
      if (this.turns.get(projectId) === entry) this.turns.delete(projectId);
      return;
    }
    this.deps.onRunningChanged(projectId);
    // T222 · 这一轮的 span 从这里开；turn start 是它的阶段行：每一格都在 turn end / 摘要行上 ⇒ debug
    entry.span = log.span("cron turn", { fields: { projectId, jobId: job.id } });
    entry.span.stage("cron task turn start", { title: job.title, turnId: entry.turnId });
    await this.run(job, entry, projectPath, present === true ? null : present);
  }

  /** `preflight` = 起轮前那一问的故障（见上）：当作这一轮的第一个错误抛进同一个收尾。 */
  private async run(job: CronJob, entry: SeatEntry, projectPath: string, preflight: { fault: unknown } | null = null): Promise<void> {
    const projectId = job.projectId;
    const startedAt = entry.startedAt;
    const instruction = composeCronInstruction(job);
    // 2026-10-25 Ethan · 任务面 Logs 里这一轮的那一条先落「started」（run-log.ts：英文罐头，hub 按创建者 Output Lang 翻）；收尾在下面原地改成 🍺 / 🛑 / ⚠️
    this.postRunLog(job, entry, this.runLogStarted(job, entry, false));
    // 这一轮替谁跑（云浏览器只开他的）：判据见 deps.browserPrincipalOf
    const browserUser = this.deps.browserPrincipalOf?.(job) ?? null;
    // nonce 与本发轮同生死（per-进程语义与 chat 席逐字一致）：mock 假轮也持真租约 ——
    // /internal/ask、genkiai-cron、queue_items 的准入面在两种引擎下同一条判据。
    // T279 · 等人答卡的时长另记（并集口径见 ask-wait-clock.ts）：收尾行拆成 askWaitMs / activeMs，慢判据与窗口基线只看 activeMs
    const askWait = new AskWaitClock();
    // T318 B4 · 这一轮答过的卡（逐张 askId / by / chars / waitMs）：进 turn end 的 `asks`，记下了的短卡 `ask answered` 降 debug
    const askTally = new AskTally();
    const lease = this.deps.chatTurns.issue(
      projectId,
      {
        onAskOpen: () => {
          askWait.opened();
          entry.session?.setExternalAskWaiting?.(true);
        },
        onAskClose: () => {
          askWait.closed();
          entry.session?.setExternalAskWaiting?.(askWait.open > 0);
        },
        onAskAnswered: (facts) => askTally.note(facts),
      },
      // jobId ⇒ 本轮 ask 的终态行带 jobId / turnId（chatTurns.attributionOf 拼 turnRef）
      { origin: "cron", label: job.title, jobId: job.id, ...(browserUser ? { browserFor: browserUser.id } : {}) },
      entry.turnId,
      { turnActive: true }, // 一次性席位：进程即轮（root 通道的轮活性判据；cron 轮本身从不放行 root）
    );
    let outcome: TurnSample["outcome"] = "failed";
    let failure = "";
    let link: LinkOutcome | null = null;
    try {
      if (preflight) throw preflight.fault;
      // 起轮前认一次账：fire() 占位后、这里之前的 await（目录检查）里被取消的 ⇒ 不进准备阶段（mock 假轮同判）
      if (entry.cancelled) throw new Error(CRON_PREP_CANCELLED);
      if (this.deps.cfg.engine === "mock") {
        // mock 引擎才把 nonce 打进日志（生产 claude 引擎绝不落盘）：E2E 冒烟靠它
        // 以真 /internal/ask 门驱动席位 ask 卡。
        log.info("cron seat mock turn", { projectId, jobId: job.id, turnId: entry.turnId, key: lease.key });
        await this.runMockTurn(entry, job.prompt);
      } else if (this.deps.engineFree(projectId)) {
        // 单写租约：道空闲 ⇒ 占引擎单飞道跑全权限轮（期间 run/review 排队，与 chat 席同构）。
        // 占道复查只问「run 在途且未让路」（等锁期间 run 可能已启动，此刻拿到的是它两轮
        // 之间的空隙——活跃 run 的树绝不能写）；道本身已保证独占，其余情形写权成立。
        // T313 · 占道期间自报的那几格：另一席此刻降级时说得出是哪一轮、是不是在等人答卡
        const holder: ExternalLaneHolder = () => ({ seat: "cron", turnId: entry.turnId, jobId: job.id, askWaiting: askWait.open > 0, askWaitMs: askWait.waitMs() });
        await this.deps.holdEngineLane(projectId, `GenkiAI · cron ${job.title}`, () => {
          const fullAccess = !this.deps.runBlocksWrite(projectId);
          if (!fullAccess) entry.laneBlock = this.deps.autorunBlockOf?.(projectId) ?? null;
          return this.runRealTurn(job, entry, projectPath, instruction, lease, fullAccess);
        }, holder);
      } else {
        // 道被占（引擎锁 / 本项目一轮在占道 / Auto-Run 在途）⇒ 本发降级只读并行跑，不等不抢。
        // T313 · 原因与占道者同一拍取（与上面的 engineFree 之间没有 await），并进 turn end
        entry.laneBlock = this.deps.laneBlockOf?.(projectId) ?? null;
        await this.runRealTurn(job, entry, projectPath, instruction, lease, false);
      }
      // T326 · 取消要先于结果才算 cancelled（cronCancelledFirst）：结果已定之后、回收进程那一下才到的关停不改结果
      outcome = cronCancelledFirst(entry) ? "cancelled" : "done";
    } catch (err) {
      // 2-5 · 轮跑到一半链路那一侧断了（工作机连不上 / 控制面不可达）：不是任务失败 —— 记 deferred、不投失败正文，顺延到下一次正常时刻
      link = cronCancelledFirst(entry) ? null : linkOutcomeOf(err);
      outcome = cronCancelledFirst(entry) ? "cancelled" : link ? "deferred" : "failed";
      failure = err instanceof Error ? err.message : String(err);
    } finally {
      lease.release();
    }
    const endedAt = Date.now();
    const ms = endedAt - startedAt;
    // T279 · 租约已释放、收尾时还开着的卡不会再报收口 ⇒ 那一段截到此刻（取 min 防时钟回拨把 activeMs 算成负）
    const askWaitMs = Math.min(ms, askWait.waitMs(endedAt));
    const activeMs = ms - askWaitMs;
    // T216 · cron 轮**唯一**的默认通道收尾行：身份（seat/fullAccess，与 CLI closed 的 closeContext 同值）
    // + 冷启动（readyMs/三段，ready 时定格）。常规回收的 CLI closed 折掉（engine/routine.ts
    // `ROUTINE_CRON_CLOSE`），这些格不在这里，默认通道就读不到；`seat:"cron"` 也让
    // `grep '"seat":"cron"' | grep readyMs` 这条复核命令在降档后仍然对得上每一轮。
    // T222 · 常规轮（turn-window.ts `isRoutineCronTurnEnd`）的 turn end 折掉、由本窗摘要承载；failed/cancelled/慢轮仍 info、字段不变。
    // T288 · 只读快轮的 done 也仍 info：道被占、写不了的空跑不许和真跑完的一轮折成同一个 done。
    // T279 · ms 仍是起轮到收尾的墙钟；askWaitMs = 期间至少一张卡开着的总长，activeMs = ms − askWaitMs（等人不算慢）。
    const readyMs = entry.coldStart?.readyMs ?? null;
    // T316 ③ · 活跃时间拆成 模型来回 / 工具执行（工具按 tool_use → tool_result 配对计时；问人的那段在 askWaitMs）；比该 job 近 24h 基线 p50
    // 慢 5 倍的一轮即时落 INFO（带 breakdown 与 baselineP50Ms），不等窗口摘要 —— IMD 05:05 那轮 280 s（p50 11.7 s）从前只有总 ms
    const work = workBreakdown(activeMs, readyMs, entry.work.settle(endedAt));
    const baselineP50Ms = this.windows.baselineP50Of(projectId, job.id);
    const slow = slowVsBaseline(activeMs, baselineP50Ms);
    // T233 · outcome≠done 必带 reason/errClass（AUDIT 28bcaf70：只看 out.log 不知道 failed 是被 stall 杀的还是退了码）；done 不带
    // T326 · cancelled 的归因三格（谁取消的 / 谁点的 / 会不会重跑）从 entry 取，阶段行 `cron task turn cancelled` 的格全部在这一行
    const ending = outcome === "done" ? null : cronTurnEndReason({
      cancelled: outcome === "cancelled",
      failure,
      close: entry.lastClose ?? null,
      link,
      cancel: { reason: entry.cancelReason, by: entry.cancelBy, disposition: cronCancelDisposition(entry) },
    });
    // T318 B4 · 这一轮答过的卡进这一行（封账：之后才到的作答不再算这一轮接了账）；带了卡的一轮这一行就是它们的终局行 ⇒ info
    const asks = askTally.closeFields();
    // 这一轮 span 的终局行：常规轮折掉（无 parent —— 承载它的窗口摘要在 CronTurnWindows 里、窗口还没冲；这一轮的数经下面的 windows.record 入账）
    const routineEnd = isRoutineCronTurnEnd({ outcome, activeMs, fullAccess: entry.fullAccess, slowVsBaseline: slow, asksAnswered: askTally.answered });
    (entry.span ??= log.span("cron turn", { fields: { projectId, jobId: job.id } })).end("cron task turn end", {
      title: job.title, turnId: entry.turnId, outcome, ms, askWaitMs, activeMs,
      seat: "cron",
      fullAccess: entry.fullAccess,
      // T313 · 只读轮带降级原因与占道者（engine_locked / session_busy / autorun + 席位、turnId、heldMs、askWaiting …）；写道轮的行形状不变
      ...(entry.fullAccess === false ? laneBlockFields(entry.laneBlock) : {}),
      readyMs,
      // T316 ③ · 真引擎轮恒带 breakdown = 冷启动三段（ready 时定格的，有就带）+ modelMs / toolMs / toolCalls / slowestTool；mock 假轮照旧不带
      ...(entry.fullAccess !== null ? { breakdown: { ...(entry.coldStart?.breakdown ?? {}), ...work } } : {}),
      ...(slow ? { baselineP50Ms } : {}),
      ...asks,
      ...(ending ? { reason: ending.reason, errClass: ending.errClass } : {}),
      // T326 · 取消的轮自带原因 / 发起人（人点停止时）/ 去向：Restart services 截断一轮 cron 时，默认通道这一行读得出谁取消的、会不会重跑
      ...(ending?.cancelReason !== undefined ? { cancelReason: ending.cancelReason, ...(ending.cancelBy ? { cancelBy: ending.cancelBy } : {}), disposition: ending.disposition } : {}),
      // T248 · 归因的另两位：状态码（抠不到 null）与正文头 200 字符——与任务面那条 ⚠️ 同源，默认通道一行就能读出原因
      ...(ending ? { apiErrorStatus: ending.apiErrorStatus, ...(ending.err ? { err: ending.err } : {}) } : {}),
      // T250 · stalled 行自带现场：最后一次工具名 + 进程树最深一条命令（非 stalled 收尾行零新增）
      ...(ending?.reason === "stalled" ? { lastTool: ending.lastTool ?? null, deepestChild: ending.deepestChild ?? null } : {}),
      // T309 · failed（含 stalled）行带这一轮的进程 pid：接入端的 session spawned / exited 常规收尾落 debug 之后，按 pid 对得回进程行（取不到如实 null）
      ...(outcome === "failed" ? { pid: entry.pid ?? null } : {}),
    }, { fold: routineEnd });
    // 每一轮恰入账一次（与逐轮行降不降无关）
    this.windows.record(projectId, job.id, job.title, { outcome, ms, activeMs, readyMs, fullAccess: entry.fullAccess, blockedBy: entry.fullAccess === false ? (entry.laneBlock?.blockedBy ?? null) : null });
    // Logs 那一条收尾（同 id 原地更新）：🍺 完成 + 最终正文 / 🛑 停止 / ⚠️ 失败、顺延。过程虽不留观，起止与结果必须有人看得见。
    if (outcome === "done") this.postRunLog(job, entry, cronRunDone(job.title, ms, entry.replyText));
    else if (outcome === "cancelled") this.postRunLog(job, entry, cronRunStopped(job.title, ms, { reason: entry.cancelReason, by: entry.cancelBy }));
    else if (outcome === "deferred") this.postRunLog(job, entry, cronRunDeferred(job.title, ms));
    else this.postRunLog(job, entry, cronRunFailed(job.title, failure));
  }

  /** Logs 那一条的落库口：首发记下 createdAt，之后同 id 原地更新；hub 按创建者语言翻。删项目（dispose）后不再往已删的房里写。 */
  private postRunLog(job: CronJob, entry: SeatEntry, log: CronRunLogPayload): void {
    if (entry.cancelReason === "dispose") return;
    // T350 · 任务 id 与任务名随行写进 `meta.cronRun`（行内回复按它认这是哪个任务的哪一轮）
    entry.log.createdAt = this.deps.postTaskLog(entry.projectId, entry.log, log, entry.turnId, job.createdBy, { jobId: job.id, title: job.title });
  }

  /** 起跑行（不带 emoji）；`readOnly` 为真时第二段点名占道者（`entry.laneBlock`，T313 判读）。 */
  private runLogStarted(job: CronJob, entry: SeatEntry, readOnly: boolean): CronRunLogPayload {
    return cronRunStarted({
      title: job.title,
      startedAt: entry.startedAt,
      tz: this.deps.userTzOf?.(job.createdBy) ?? null,
      readOnly: readOnly ? entry.laneBlock : null,
      readOnlyUnknown: readOnly && !entry.laneBlock,
    });
  }

  /** mock 引擎假轮（冒烟专用）：定时 resolve，可被 cancel 打断；最终正文照真路径并进 Logs 那一条。 */
  private runMockTurn(entry: SeatEntry, prompt = ""): Promise<void> {
    // T248 · 冒烟注入：prompt 里 `[mock:fail:limit]` ⇒ 按真实 Fable 额度拒绝文案失败；`[mock:fail]` / `[mock:fail:plain]` ⇒ 无状态码的失败
    const failVariant = prompt.match(/\[mock:fail(?::([a-z]+))?\]/)?.[1] ?? (prompt.includes("[mock:fail") ? "plain" : null);
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        entry.abortMock = null;
        if (failVariant !== null && !entry.cancelled) {
          rejectPromise(new Error(failVariant === "limit" ? MOCK_FAIL_LIMIT_TEXT : "CLI turn errored (error): mock failure without status"));
          return;
        }
        if (!entry.cancelled) {
          entry.replyText = `(mock cron done) ${entry.title}`;
        }
        resolvePromise();
      }, MOCK_TURN_MS);
      entry.abortMock = () => {
        clearTimeout(timer);
        entry.abortMock = null;
        resolvePromise();
      };
    });
  }

  private async runRealTurn(
    job: CronJob,
    entry: SeatEntry,
    projectPath: string,
    instruction: string,
    lease: ChatTurnLease,
    fullAccess: boolean,
  ): Promise<void> {
    const cfg = this.deps.cfg;
    const projectId = job.projectId;
    // audit @ 2deeb563 F0 · 回落分支也按活目录归一（reviewSettingsOf 那条已经是 currentCatalog）
    const review = this.deps.reviewSettingsOf?.(projectId) ?? { model: cfg.reviewModel, effort: effortForModel(cfg.reviewModel, cfg.reviewEffort, currentCatalog()) };
    const devModel = this.deps.devModelOf(projectId) ?? cfg.model;
    // 2026-09-22 · `custom` = Space 自建端点：Claude CLI 传输 + `customTransportEnv`
    const provider: ModelProvider = providerForModel(devModel);
    // W7（决议 41 ②）· 单元私有 library：spawn 前先以单元身份扫私有根（一次性会话每轮现扫，TTL 内不重扫）
    const unit = unitScopeOf(projectId);
    await primeSeatLibrary(unit);
    const skillsDirs = [cfg.skillsRoot, ...libraryPolicy().customSkillsRoots(unit)];
    // 2026-09-17 · 共享域上下文：一次性会话每次 spawn 现算一份（挂载 / --settings / 提示段同源）；主项目只拿域目录。
    // enforceable：claude CLI / mock 引擎会执行 --settings deny；Codex / Gemini 不读 settings ⇒ 兄弟项目不挂（review #9）。
    const dctx = await this.domainContextFor(projectId, seatEnforcesSettings(provider, cfg.engine));
    // 拆分 1-7：「在不在」经 entryExists / existingEntries（按父目录身份经 unitFsFor 问，与从前 existsSync 同权限面）
    const addDirs = [
      ...(await existingEntries(skillsDirs)),
      ...(cfg.libraryRoot && (await entryExists(cfg.libraryRoot)) ? [cfg.libraryRoot] : []),
      // 域目录（读写）+ crossRead 下的兄弟项目目录（只读，靠 --settings deny 钉住）；helper 已过滤，这里再兜一道
      ...(await existingEntries(dctx.addDirs)),
    ];
    // 认账点：上面这几次 await 期间 entry.session 还是 null，删项目 / 关停的 cancelProject 只落得下 entry.cancelled，没有进程可杀。
    // 不在这里认账，醒来就照样挂会话、sendMessage，起一轮谁也停不掉的全权限轮（review #14 major）。认账点到 sendMessage 之间
    // 不许再有 await：会话一挂上，之后的 cancel 由 session 自己收（spawn 在途就等它起来再杀，sendTurn 见 cancelRequested 不发）。
    if (entry.cancelled) throw new Error(CRON_PREP_CANCELLED);
    // 生成的 deny 规则：1-8 起只渲染内容，会话 spawn 前经接入端写进席位临时区（`--settings` 给工作机上的路径）；
    // 主项目（不发 deny）/ 无规则 ⇒ null ⇒ 不传（deny 在 bypass 下照样生效）。
    // 规则内容里的路径按工作机的布局写（seatRulePath，1-8 review major 2）
    const settings = domainSeatSettingsJson(dctx, seatRulePath({ projectId })) ?? undefined;
    // 2-7 · 席位侧工具（MCP config 里的 ask-user-server、PATH 里的 genkiai-*）按接入端报的包目录拼：与规则路径同一时刻、同一条链路
    const tools = seatToolPathsFor(cfg, { projectId });
    const allowedMcp = [ASK_USER_TOOL, QUEUE_ITEMS_TOOL, CRON_ITEMS_TOOL, ...(projectId === MAIN_PROJECT_ID ? [FILE_BUG_TOOL] : [])];
    // 传输三选一：codex ⇒ app-server；gemini ⇒ ACP；claude 与自建端点 ⇒ Claude CLI（只有它吃 `--tools` / `--allowedTools` 与静默包络）
    const claudeTransport = transportOf(provider) === "claude";
    const Session = provider === "codex" ? CodexAppSession : provider === "gemini" ? GeminiAcpSession : CliStreamSession;
    const silenceWatch = claudeTransport ? claudeSeatSilenceWatch() : null;
    const session: EngineSession = new Session({
      projectId,
      currentTurnId: () => (this.turns.get(projectId) === entry ? entry.turnId : null),
      closeContext: () => ({ seat: "cron", jobId: job.id, fullAccess }),
      // T309 · 常规周期席：接入端把这只进程的起与干净的树杀收尾落 debug（终局行是下面的 turn end，failed 的那几行带 pid）
      routineSeat: true,
      onPidChange: (pid) => {
        if (pid !== null) entry.pid = pid;
      },
      cwd: projectPath,
      addDirs,
      settings,
      model: devModel,
      // Gemini 席的 ask-user 服务由 CLI 在会话请求里才起（gemini-session.ts `vouchGate`）：担保凭据的领取只在那个请求里开放；Claude / Codex 席的服务随进程起，不给
      ...(provider === "gemini" ? { vouchGate: lease.vouchGate, libraryDir: cfg.libraryRoot, mcpLauncher: mcpLauncherOf(tools) } : {}),
      // audit @ 2deeb563 F0 · effort 按活目录归一（自建模型 / 裁剪后的名单）
      effort: effortForModel(devModel, normalizeEffortSetting(this.deps.devEffortOf?.(projectId) ?? cfg.effort), currentCatalog()),
      // audit @ 2deeb563 F2 · 额度归因：自建端点 ⇒ null（撞限只落日志，不进切号 / 重启的自愈闸）；Codex 传输忽略
      usageProvider: cliUsageProviderOf(provider),
      // Gemini 不给这一格 ⇒ 会话自己的 45 min：ACP agent 在一次工具调用期间不发任何事件（开始一条、结束一条），
      // Codex 的 180 s 会把跑得久的命令当成卡死
      ...(silenceWatch ? { idleTimeoutMs: silenceWatch.idleTimeoutMs } : provider === "codex" ? { idleTimeoutMs: CODEX_TURN_IDLE_TIMEOUT_MS } : {}),
      // T250 · 停滞阈值沿用 cli-session 默认（30min，与别的席同值）；只认 STUDIO_STALL_MS 这一个全局覆盖口（冒烟缩秒）。
      stallTimeoutMs: stallTimeoutOverrideMs(),
      // T250 · **只有 cron 席**开「后台任务产出算进展」：夜巡 sweep 以后台任务逐条流出结果，agent 只能阻塞等
      // （B26 不算进展）—— CLI < 2.1.277 是 TaskOutput；≥ 2.1.277 该工具被摘，实测（2.1.278，2026-09-21）改成前台 Bash
      // 轮询那份 .output，等待形状的判据收在 `tool-contract.ts` 的 `classifyBlockedWait`，两种形状同判。
      // .output 文件在长就续命，没长（Smallville 形状）照样 30min 判死。
      bgOutputProgress: true,
      bypassPermissions: fullAccess,
      sandboxMode: fullAccess ? "danger-full-access" : "read-only",
      mcpConfig: mcpConfigJson(cfg, unit, "engine", tools), // 1-8：内容，spawn 前写进席位临时区
      expectedMcpServers: expectedMcpServers(cfg, unit),
      mcpEnabledTools: ["ask_user", "queue_items", "cron_items", ...(projectId === MAIN_PROJECT_ID ? ["file_bug"] : [])],
      pluginHost: this.deps.codexPluginHost,
      pluginHostSeat: "cron",
      // cron 轮的一切产出钉任务页（与 hub 里「cron 的卡钉任务页」同一口径；这张卡 origin 是 local、那条规则认不出它，得自己钉）
      pluginHostRoom: () => TASK_ROOM,
      pluginHostQuietUnread: true, // 2026-09-22 · 定时任务的插件安装留痕也不打对勾（与 postCronTaskLog / postCronTaskNotice 同口径）
      ...(claudeTransport && !fullAccess
        ? { toolsWhitelist: [...READONLY_TOOLS, ...allowedMcp], allowedTools: ["WebSearch", "WebFetch", ...allowedMcp] }
        : {}),
      extraDisallowedTools: [...EXTRA_DISALLOWED],
      toolContract: { mcpServer: "genkiai-ask-user", mcpTools: ["ask_user"] }, // 2026-09-21 · init 工具面对账
      // 一次性会话：**不开**轮内追加门（没有任何路径会往 cron 轮里并消息）。
      // sessionKey 必须是 `studio:<pid>` 形态 —— /internal/ask 按它路由项目，验身靠
      // GENKIAI_TURN_KEY nonce（与 chat 席两轮并行互不相扰，nonce 表天然多 entry）。
      sessionKey: `studio:${projectId}`,
      internalAskUrl: internalAskUrlFor(cfg),
      timezone: cfg.timezone,
      envFiles: reviewEnvFiles(), // 1-8 · review CLI 的合并模型目录（GENKIAI_MODEL_CATALOG_PATH → 席位临时区里那份）
      seatSecrets: reviewModelSecrets(review), // 自建端点 Review model 的 key：只走 secrets（不进 env 增量）
      extraEnv: {
        ...(silenceWatch?.env ?? {}), // 部署者没设才注入的 CLI 超时默认（设了的经 process.env 原样到场）；与 idleTimeoutMs 同源同刻算
        ...reviewEnvironment({ reviewModel: review.model, reviewEffort: review.effort }, cfg),
        // 2026-09-22 · 自建端点：Claude CLI 改打 ANTHROPIC_BASE_URL（+ token）；按本轮 model id 反查它那条端点（可多条），claude/codex ⇒ 空
        ...customTransportEnv(devModel),
        GENKIAI_TURN_KEY: lease.key,
        ...(this.deps.notifyUrl ? { GENKIAI_NOTIFY_URL: this.deps.notifyUrl } : {}),
        GENKIAI_PROJECT_ID: projectId,
        GENKIAI_PROJECT_IS_MAIN: projectId === MAIN_PROJECT_ID ? "1" : "0",
        GENKIAI_STUDIO_PORT: String(cfg.port),
        // ask-user MCP 按这枚宿主标记注册 queue_items / cron_items —— cron 席与 chat 席同一工具面。
        GENKIAI_CHAT_SEAT: "1",
        // 2-7：接入端包里的 bin/（genkiai-* 回环 CLI、sudo / xcodebuild 垫片）—— 工作机上的路径；母舰上就是 Studio 发布树旁边那份
        PATH: `${tools.binDir}:${process.env["PATH"] ?? ""}`,
      },
      // T216 · cron 席不打自己的 spawn 复述行（pid/model/fullAccess）：它的每一格别处都有 —— pid/model 在
      // cli-session 进程 span 的 `Spawning CLI`/`CLI ready`（阶段行）与 `CLI closed` 上，jobId/fullAccess 经
      // closeContext 上 `CLI closed`、也上 `cron task turn end`（T189「复述行不留」）。
      callbacks: {
        onToolUse: (name, input, outOfTurn, toolUseId) => {
          if (outOfTurn) return;
          entry.work.use(toolUseId ?? null, name, Date.now(), input); // T316 ③ · 工具计时起点（T318 · 带入参摘要）
          this.deps.chatTurns.recordAnomalyToolUse(lease.key, name, input, toolUseId ?? null);
        },
        onToolResult: (toolUseId, output, isError, outOfTurn) => {
          if (outOfTurn) return;
          entry.work.result(toolUseId, Date.now(), { isError, output }); // T316 ③ · 按 id 配对收口（T318 · is_error + 首行判超时）
          this.deps.chatTurns.recordAnomalyToolResult(lease.key, toolUseId, output, isError);
        },
      },
    });
    entry.session = session;
    entry.fullAccess = fullAccess;
    // 只读轮：Logs 那一条补一行「本轮只读、被谁占道」（laneBlock 在调用方取好了）
    if (!fullAccess) this.postRunLog(job, entry, this.runLogStarted(job, entry, true));
    try {
      // 云浏览器段只给全权限轮（只读轮跑不了 cloak）
      const browserUser = fullAccess ? (this.deps.browserPrincipalOf?.(job) ?? null) : null;
      const prompt = cronSeatPrompt(job, projectPath, instruction, fullAccess, {
        domain: dctx,
        ...(browserUser ? { browser: cloudBrowserPromptSection(browserUser) } : {}),
        // 2026-10-23 · 推送身份（relay Notify）：到点的产出要推给建任务的人就用它；Assistant 替项目建的任务给它主人（notifyPrincipalOf）
        // T350 · token 带这一轮的 Logs 行 id（`entry.log.id`，到点时铸好）：席位只管写 --body，点开推送就落到这一轮那一行
        ...(this.deps.notifyIdOf ? { notify: notifyIdLine(this.deps.notifyPrincipalOf?.(job) ?? { id: job.createdBy, name: job.createdByName }, this.deps.notifyIdOf, projectId, { row: entry.log.id }) } : {}),
        // 子代理下限段同样只给全权限轮（只读轮起不了子代理）
        ...(fullAccess && this.deps.subagentFloorOf ? { subagentFloor: this.deps.subagentFloorOf(projectId) } : {}),
        // 报时行：到点那一刻按创建者的时区现算（定时产出的读者就是建任务的人）
        clock: requesterClockLine({ name: job.createdByName, tz: this.deps.userTzOf?.(job.createdBy) ?? undefined }),
        remote: this.deps.remoteSectionFor?.(projectId) ?? "",
      });
      const out = await session.sendMessage(prompt).finally(() => this.markOutcomeFinal(job, entry));
      const text = stripEchoedClockLine(out.text).trim(); // 模型照着补在尾部的 [Time] 报时行不落时间线（T303）
      entry.replyText = text; // 收尾并进 Logs 那一条（取消的轮不投正文，见 run() 收尾）
    } finally {
      // T216 · 收尾前读走就绪读数（ready 时定格，cancel 不清它）—— 挂到 turn end 行。
      entry.coldStart = session.readyStats?.() ?? null;
      entry.lastClose = session.closeFacts?.() ?? null; // T233 · killedBy 此刻已定（stall/cancel）
      entry.session = null;
      // 一次性席位：轮完即收进程（nonce 注销在 run() 的 finally——挂着的卡按孤儿语义被回收器撤）。
      await session.cancel(0, "seat_recycle").catch(() => undefined);
    }
  }

  /** 引擎轮的结果已定（跑完或抛了；被取消 / 已被关停截断的不算 —— 那是 shutdown / 删项目的事，账本按它们的语义走）：当场摘账本，之后的关停不再把它标成被打断。 */
  private markOutcomeFinal(job: CronJob, entry: SeatEntry): void {
    if (entry.cancelled || entry.shutdownCut) return;
    entry.outcomeFinal = true;
    this.deps.runLedger?.end(job.id);
  }

  /** 这个项目此刻有没有在跑的定时任务轮（急停回执用）。 */
  isRunning(projectId: string): boolean {
    return this.turns.has(projectId);
  }

  /** 项目级取消（删除项目 / 关停；Stop、急停与 New Chat 不涉及本席；调用方给归因）。
   *  已知缺口：准备阶段（还没有 session）只置 `entry.cancelled` 就返回，不等这一轮收尾。这一轮不会起（`runRealTurn` 的认账点），
   *  但删项目时它的收尾（turn end 行、`runLedger.end`、`onRunningChanged` 广播）可能落在删目录之后。
   *  修法是这时返回 `entry.settled`（限时 5s，同对话席）；2026-10-13 Ethan 定只做认账点，这一条先不做。 */
  cancelProject(projectId: string, reason: CancelReason, by: string | null = null): Promise<void> {
    const entry = this.turns.get(projectId);
    if (!entry) return Promise.resolve();
    entry.cancelled = true;
    entry.cancelReason = reason;
    entry.cancelBy = by; // task.stopAll 的发帖人：🛑 那一条点名
    entry.abortMock?.();
    const wait = entry.session?.cancel(0, reason).catch(() => undefined) ?? Promise.resolve();
    // T326 · 阶段行：原因 / 发起人 / 去向都并进同轮 turn end（默认通道的终局行）⇒ debug
    log.debug("cron task turn cancelled", { projectId, jobId: entry.jobId, turnId: entry.turnId, reason });
    return wait as Promise<void>;
  }

  /** 关停收口：取消全部在途 cron 轮（进程树由 cli-session 收尾链负责）。 */
  /**
   * T247 · 关停账本的第三席供数：signal 受理那一刻在飞的 cron 轮，每条一个条目（seat:"cron"，jobId / turnId 与
   * `cron task turn start/end` 行同一个）。每条在途轮持有自己的一次性会话（真引擎 CLI 或 mock 把手），`shutdown()` 会逐条
   * cancel ⇒ 每条计 1 个 cancelledSessions。与另两席同一取数时机：在任何 shutdown task 跑之前（studio.ts 的 shutdown 闭包开头）。
   */
  shutdownWorkload(): ShutdownWorkload {
    const inflight = [...this.turns.values()];
    return {
      cancelledSessions: inflight.length,
      unfinishedTurns: inflight.map((e) => ({ seat: "cron" as const, projectId: e.projectId, jobId: e.jobId, turnId: e.turnId })),
    };
  }

  /** 2026-09-12 直改㉝ · 自更新 busy 闸的第三席：此刻在飞的 cron 轮数（`turns` 表 = 每项目至多一条）。 */
  inFlightCount(): number {
    return this.turns.size;
  }

  async shutdown(): Promise<void> {
    this.stopped = true;
    // 先抓住在途轮（`fire()` 的 finally 会在收尾时把它们从表里删掉）
    const inflight = [...this.turns.values()];
    // 先在账本上标记、再去 cancel：标记是同步写库，关停预算耗尽（等不到下面的收尾）也已经落了
    const cutAt = Date.now();
    for (const e of inflight) {
      if (e.outcomeFinal) continue; // 结果已定、只剩收进程：不是被打断（账本已摘），下一个进程不重跑
      e.shutdownCut = true;
      this.deps.runLedger?.patch(e.jobId, { interrupted: { at: cutAt, ms: cutAt - e.startedAt } });
    }
    await Promise.all(inflight.map((e) => this.cancelProject(e.projectId, "restart_shutdown")));
    // T222 grade#1 R3 · cancel 只是让 CLI 退出；被取消那轮的 turn end 与窗口入账在 `run()` 的收尾里。
    // 等它们**真正收尾**再冲刷 —— 否则 flushAll 跑在 record 之前，被取消的轮从关停摘要里消失。
    await Promise.all(inflight.map((e) => e.settled));
    // 关停前把未满窗口的摘要冲出去
    this.windows.flushAll();
  }

  /** 冒烟用：还在攒的摘要窗口数（生产无人读）。 */
  openSummaryWindows(): number {
    return this.windows.openWindows();
  }
}

/** 到点指令的唯一拼法：prompt 原文 + 空行 + 备注**原文**（边缘空白保留；空 note 零附加）
 *  —— 与旧投递路径逐字同形（T124 契约随迁）。 */
export function composeCronInstruction(job: Pick<CronJob, "prompt" | "note">): string {
  return `${job.prompt}${job.note ? `\n\n${job.note}` : ""}`;
}

/**
 * 席位系统提示词（纯函数，冒烟从 dist 断言）：隔离席身份 + 工具纪律（立案只走 queue_items）
 * + 输出去向 + 创建者归因。**零语言指令**（T124 冻结契约随迁：定时轮不按
 * 创建者账号语言盖指令 —— 想定语言写在 note 里，它是指令原文的一部分）。
 */
export function cronSeatPrompt(
  job: Pick<CronJob, "projectId" | "title" | "createdByName">,
  /** Studio 视角的项目目录：点名时经翻译口换成席位那台机器上的（5-2，与引擎席 project-session 的 promptPath 同一个）。 */
  projectPath: string,
  instruction: string,
  fullAccess: boolean,
  // 2026-09-17 · 可选第 5 参（cron-flow-smoke 从 dist 按 4 参断言，签名向后兼容）：共享域上下文（`domainSeatContext()`），段非空时插在
  // 「## The scheduled task instruction」之前；缺省 / 空段 = 逐字不变。
  sections: { domain?: Pick<DomainSeatContext, "promptSection" | "promptView">; browser?: string; notify?: string; subagentFloor?: string; clock?: string; remote?: string } = {},
): string {
  const isMain = job.projectId === MAIN_PROJECT_ID;
  const ctx = { projectId: job.projectId };
  const domain = sections.domain ? domainSeatPromptSection(sections.domain, seatRulePath(ctx)) : "";
  const domainBlock = domain ? `\n\n${domain}` : "";
  return `You are GenkiAI's **scheduled-task seat** for the project at \`${seatMachinePath(ctx, projectPath)}\` (your cwd). This turn was fired by the scheduled task "${job.title}" (created by ${job.createdByName}) — it runs in an isolated one-shot session, fully separate from the project's main chat: you cannot see the chat history, and your streamed output is not shown anywhere.

Discipline:
- Do the task below NOW, entirely within this turn. No human is watching live — never idle-wait, never promise follow-up work.
- To file Feature/Bug work items, call the \`${QUEUE_ITEMS_TOOL}\` tool (action "create").
- \`${ASK_USER_TOOL}\` is available when a human decision is genuinely required; the card reaches the team and blocks until answered.
- \`genkiai-cron\` CLI is on PATH to manage scheduled tasks (e.g. remove a single-purpose relay job once its event has completed).
- \`genkiai-issue\` CLI is on PATH to mirror an external tracker into the Feature/Bug board idempotently (\`upsert --type bug|feature --key <source>:<id> --title ... --body-file ... [--source <name>]\`; \`update --key ... --status done\` when the external task completes). Prefer it over \`${QUEUE_ITEMS_TOOL}\` create for recurring syncs: the key guarantees no duplicates however often this task runs, and its JSON output (\`created: true|false\`) tells you what to report.
- Your FINAL text reply is posted to the project's task feed (not the main chat). That feed is read-only: nobody can answer a question there, so ask anything you need from a human through \`${ASK_USER_TOOL}\` and never end the reply with a question. Keep it to the outcome; if the task says to report back, that report is your final reply.
${fullAccess ? "" : "- THIS run is read-only (the project's write lane is busy): Read/Glob/Grep/WebSearch/WebFetch and the MCP tools above only. Do not attempt edits or Bash; report what you found instead. The `genkiai-cron` / `genkiai-issue` CLIs are NOT reachable this run (they need Bash): if the task is an external-tracker sync, skip the write half and say so — the next fire will catch up. Do NOT fall back to `" + QUEUE_ITEMS_TOOL + "` create for synced items: that dedupes by title, not by the stable key, and is exactly the duplicate source genkiai-issue exists to prevent.\n"}${isMain ? "- This is the GenkiAI main project: NEVER run pm2 restart/stop, exit a daemon, or restart any GenkiAI service yourself. The only activation path is the owner's Restart services control on the separate ops page (https://ops.rsi.am).\n" : ""}
Never print or expose secrets (nothing from any KEYS.md goes into replies, logs or tracked files); read a KEYS.md only when the task needs that credential (see Shared Domains).${domainBlock}${sections.browser ? `\n\n${sections.browser.trimEnd()}` : ""}${sections.notify ? `\n\n${sections.notify.trimEnd()}` : ""}${sections.remote ? `\n\n${sections.remote.trimEnd()}` : ""}${sections.subagentFloor ? `\n\n${sections.subagentFloor}` : ""}

## The scheduled task instruction
${instruction}${sections.clock ? `\n\n${sections.clock}` : ""}`;
}
