/**
 * Auto-Run 编排器 — Bug/Feature 队列的一键连贯运行状态机。
 *
 *   bug:     bugfind（bugfinder skill）→ fix（治本 + 自证）→ review gate
 *   feature: implement（实现 + 自证）→ review gate
 *
 * 阶段顺序的唯一来源是 shared 的 `phasesForType()`（两端进度条读同一份）。
 *
 * **精简管线（2026-09-13，Ethan 拍板「1+2 全做」）**：`rubric` 相位退役——验收就是条目自身的
 * title + details，实现轮自己产出客观证据（复现、回归测试 fail-before/pass-after、PLAN 块的
 * `Verify:` 行，宿主在 review 闸前真跑）；review 是**唯一**的闸。
 * **验收并进 review（2026-10-25，Ethan 拍板「grade 精简后整段拿掉、并进 review」）**：独立 grader 相位退役，
 * 宿主把条目立项原文随 stdin 交给 reviewer，review 的第 4 条 lens 核每条验收有没有做、有没有证据、
 * 证据问的是不是那句话（三种 fail 记 major、计入 REVIEW_REQUIRED），不造反例；其余判据层 finding 仍不计数。
 * 条目带 `[strict]` 或风险档 high ⇒ review 深度 thorough（`ensureRiskTier`）。
 *
 * review gate = 编排器驱动的收敛环（不再让 prompt 自转）：整个 run 的第一个 review pass
 * 直传 mode=fresh（点击 Build/Fix 按钮 = 换全新 reviewer 视角），其后的所有 pass —— 含
 * 同 item 复审与后续 item —— 一律 mode=resume（review skill 的参数化调用路径，跳过其
 * Step 1 按钮）；回复尾部 REVIEW_REQUIRED>0 就再排一 pass，连续 MAX_GATE_PASSES 个 pass
 * 不收敛 → 升级轮 ask_user（继续 / 调整方案 / **验收通过**），答完重置计数继续。
 *
 * **闸是验收，不是无限对抗审计**（2026-08-05，Ethan 方向修正）：每个阶段存在的意义是防
 * 过度解决与解决不足，不是把简单 item 磨成工程。三条落点：环是有限的（单 item 单闸最多
 * MAX_GATE_TOTAL_PASSES 个 pass，超出预算即记录当前处置并放行，见该常量处的实测账）；人被问得早
 * 且带成本（连续 MAX_GATE_PASSES 个 pass 不收敛即升级，升级卡能当场关闸）；**再排一个 pass
 * 的唯一理由是产品面有争议**（2026-08-10：REVIEW_REQUIRED 全 pass 同一条计数规则——判据层
 * finding 照样当场修+验红，但不计数、不换来第二轮，见 templates.ts 的计数规则）。
 * 在此之前环是真正的 `for(;;)`，而升级卡的选项一个都不能终止它。
 *
 * 暂停 = 收完当前项停；停止 = 立刻中断当前轮。连续 2 项失败自动暂停。
 * 启动时只处理所选类型的 pending 列表；确认事项由 prompt 要求模型在动手前一次性询问。
 */
import { gitExec } from "../git-exec.js";
import { describeAutoPush, type AutoPushResult } from "./auto-push.js";
import { runGateDenial, type RunGateDenial } from "../engine/run-gate.js";
import { HOST_DRAIN_RUN_DENIAL } from "../host-drain.js";
import type { ChatMessage, ProjectAutoRunProgress, QueueItem, QueueItemType, RunGateCheckpoint, RunLogEntry, RunPhase, RunState, RunUsage } from "@genkiai-studio/shared/types";
import { gateIdentity, readGateCheckpoint } from "./gate-checkpoint.js";
import type { PushNote } from "../push.js";
import type { StudioDb } from "../db.js";
import type { ProjectRecord, ProjectRegistry } from "../projects.js";
import { InterruptedError, ProjectSessionManager } from "../engine/project-session.js";
import { isGatePhase, phasesForType } from "@genkiai-studio/shared/run-phases";
import type { GatePhase } from "@genkiai-studio/shared/run-phases";
import {
  buildHostReviewPrompt,
  buildPhasePrompt,
  buildReviewEscalationPrompt,
  parseCaughtByLayer,
  parseMarker,
  parseReviewRequired,
  submitterDirective,
  summarizeForLog,
  PHASE_LABEL,
} from "./templates.js";
import type { GateHost, HostReviewDepth, HostReviewOutcome, ReviewAcceptance } from "./gate-host.js";
import { HOST_GATE_TIMEOUT_MS, isCleanHostReview, isMinorOnlyHostReview, majorFindingCount, seatFlagPath } from "./gate-host.js";
import { changedPathsSince, hasStrictTag, RISK_TIER_ORDER, riskTierOf, type RiskTier, type RiskTierVerdict } from "./risk-tier.js";
import type { WorkGroupPromptContext } from "./templates.js";
import {
  applyGroupingVerification,
  buildGroupingVerificationPrompt,
  groupingAuditLine,
  parseGroupingPlan,
  restoreGroupingPlan,
  singletonGroups,
  type AutoRunGroup,
} from "./run-groups.js";
import { collectChatSince, parseRunSeen } from "../chat/engine-chat.js";
import { RESTART_RESUME_MAX_AGE_MS } from "../chat/restart-resume.js";
import { newId } from "../ids.js";
import { createLogger } from "../log.js";
import type { CliUsageProvider, UsageLimitEvent } from "../cli-usage.js";
import { formatBrowserProviderBlock, parseBrowserProviderFailure } from "./browser-provider.js";
import { formatVerifyResult, logVerifyReused, resolveVerifyPlan, runVerifyScripts, verifyFloorOf, verifyScriptDir, VERIFY_PREPARE_SCRIPT, type VerifyPlan } from "./verify-scripts.js";
import { LINK_OUTCOME_TEXT, linkOutcomeOf } from "../agent-client/child.js";
import { redOnlyRerun, restampAfterHostAudit, scriptSetOf, verifyInputs, verifyRerunReason, type HostAuditShas, type VerifyInputs, type VerifyRunReason } from "./verify-evidence.js";
import { logGateClosedByDecision, logGateVerdict, logItemEnd, logItemStart, logPhaseEnter, logRunEnd, logRunEndShutdown, logRunStart, type GateExit, type RunExitReason, type RunStopInfo } from "./run-telemetry.js";
import type { AskAnswerFacts } from "../ask-wait-clock.js";
import {
  applyRegroupVerification,
  buildRegroupPrompt,
  buildRegroupVerificationPrompt,
  hasRegroupMarker,
  parseRegroupPlan,
  REGROUP_SOURCE_TAG,
  regroupAuditLine,
  regroupedItemDetail,
  type RegroupPlan,
} from "./run-regroup.js";
import { AUTO_RETRY_BACKOFF_MS, AUTO_RETRY_MAX, autoRetryDelayMs, classifyRunFailure, formatWait, splitFailureMessage, type RunFailureVerdict } from "./run-failure.js";
import { redactForLog, redactTailForLog } from "@genkiai-studio/shared/redact";
import { cloudBrowserTurnLine } from "../live-view.js";
import { notifyIdLine } from "../notify-sync.js";
import { formatForPerson, requesterClockLine } from "../requester-time.js";

const log = createLogger("autorun");

/** 2026-09-23 · 等聊天轮收尾超过这个时长才打一行 `auto-run waiting for chat turn to finish`（冒烟可经 env 缩短）。 */
const AUTORUN_IDLE_WAIT_NOTICE_MS = Number(process.env["STUDIO_AUTORUN_IDLE_WAIT_NOTICE_MS"] ?? "") || 60_000;

/** R6-C1 · 撞限自愈里「自动切计费账号」的每项目冷却窗。同一项目上一把自动切还没过这个时长，就不再自动切（降级成
 *  停在当前账号、到点自愈的无候选分支），防一个席位靠伪造额度文本把整个 Space 的账号短时间内换来换去。
 *  切换本就一律先暂停、要人点 Continue，这是在那之上再加的一道纵深（冒烟可经 env 缩短）。 */
const AUTORUN_AUTO_SWITCH_COOLDOWN_MS = Number(process.env["STUDIO_AUTORUN_AUTO_SWITCH_COOLDOWN_MS"] ?? "") || 60_000;

/** T196 · 关停时已落终局行的 item id（跨进程一次性凭证，boot 的孤儿回收靠它不打第二条）。
 *  只影响**打哪条日志**，不参与 requeue 判定 —— reconcileOnBoot 的行为一格不变。 */
const SHUTDOWN_SETTLED_KEY = "autorun:shutdown-settled";

/** 2026-10-10 Ethan · 优雅关停时还在跑的 run（跨进程一次性凭证）：新进程把项照旧重排之后，替点 run 的那个人再点一次 Build / Fix。 */
const RESTART_RESUME_KEY = "autorun:restart-resume";

interface RestartResumeRun {
  projectId: string;
  itemType: QueueItemType;
  starterId: string | null;
  starterName: string;
  at: number;
}

/**
 * 这道闸从**第一个 pass** 到现在花掉的墙钟，写成一句人话（B14 review #2）。
 *
 * 升级轮的 prompt 里那句「说清这些 pass 已经花了多少墙钟」此前**没有任何数据支撑** ——
 * builder 只拿到 `passes` 与 `lastFailed`，于是那句话只能被猜、被略过、或被一个"历史估计"顶掉。
 * 而「带成本地问人」正是 T51 收窄闸门的理由本身：一个 pass 20–50 分钟、一次选择几秒。
 * 数据是现成的 —— `runLog` 每条都带 `at` 与 `phase`，这道闸的起点就是该 phase 的第一条。
 */
export function gateElapsedLabel(item: QueueItem, phase: RunPhase): string {
  const first = item.runLog.find((e) => e.phase === phase);
  if (!first) return "unknown (no run-log entry for this gate)";
  const ms = Math.max(0, Date.now() - first.at);
  const min = Math.round(ms / 60_000);
  if (min < 60) return `${min}m`;
  return `${Math.floor(min / 60)}h ${min % 60}m`;
}

/** T320 · 宿主 Verify 的 runLog 行（真跑 `host verify · …` / 复用 `host verify reused · …`）。 */
export function isHostVerifyEntry(e: RunLogEntry): boolean {
  return e.phase !== "note" && e.phase !== "done" && /^host verify(?: reused)? · /.test(e.summary);
}

/** T320 · 宿主闸管线的计时行（`[pass N · <mode> · host review] …`，以及没被 pass 行认领的
 *  `host pipeline failed · …` / `host pipeline discarded · …`）：带管线墙钟的 durationMs，同样不是引擎轮。 */
export function isHostPipelineEntry(e: RunLogEntry): boolean {
  return e.phase === "review" && /^(?:\[pass \d+ · (?:fresh|resume) · host review\]|host pipeline (?:failed|discarded) · pass \d+ · )/.test(e.summary);
}

/** T64 · run 级用量汇总（"done" 条目）：对**本次 run** 追加的条目逐项求和 ——
 *  总时长 = 各引擎轮 durationMs 之和；token 合计只在至少一条带 usage 时出现
 *  （全程降级的 run 只有总时长，**不伪造 0**）；模型名只在全 run 单一模型时带上。 */
export function runSummaryEntry(runEntries: RunLogEntry[]): RunLogEntry {
  let durationMs = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let hasUsage = false;
  const models = new Set<string>();
  for (const e of runEntries) {
    // T320 · `host verify` 行与宿主管线的 pass 行也带 durationMs（账本要 Verify / reviewer 的墙钟），但它们不是引擎轮：合计口径（= 各引擎轮之和）不收
    if (typeof e.durationMs === "number" && !isHostVerifyEntry(e) && !isHostPipelineEntry(e)) durationMs += e.durationMs;
    if (e.usage) {
      hasUsage = true;
      inputTokens += e.usage.inputTokens;
      outputTokens += e.usage.outputTokens;
      if (e.usage.model) models.add(e.usage.model);
    }
  }
  const usage: RunUsage | undefined = hasUsage
    ? { inputTokens, outputTokens, ...(models.size === 1 ? { model: [...models][0]! } : {}) }
    : undefined;
  const mins = Math.round(durationMs / 60_000);
  const durLabel = mins < 60 ? `${mins}m` : `${Math.floor(mins / 60)}h ${mins % 60}m`;
  return {
    at: Date.now(),
    phase: "done",
    summary: `All phases completed${usage ? ` · Σ ${usage.inputTokens}↑ ${usage.outputTokens}↓ tok` : ""} · ${durLabel}`,
    durationMs,
    ...(usage ? { usage } : {}),
  };
}

type NoticeUi = { tone: "info" | "success" | "warn" | "danger" | "paused" | "running"; icon: "play" | "pause" | "stop" | "alert" | "check" | "flag" | "queue" | "refresh" };

/**
 * 预算/人工出口必须留下可回放的 finding 处置，而不是只留一句“已记录”。若模型按 prompt
 * 给了 Carry-over / Resolved note，就逐字保存；若它漏了处置段，按最新失败 pass fail-closed
 * 生成 Carry-over，完整保留原输出，避免产品/freeze/rubric finding 随放行消失。
 */
function gateExitDisposition(
  phase: GatePhase,
  count: number,
  latestPassText: string,
  reconciliationText?: string,
): string {
  const reconciled = reconciliationText ? summarizeForLog(reconciliationText, reconciliationText.length) : "";
  const headingAt = reconciled.search(/^#{2,6}\s+(?:Carry-over|Resolved review note)\b/im);
  if (headingAt >= 0) return reconciled.slice(headingAt).trim();

  const latest = summarizeForLog(latestPassText, latestPassText.length);
  return `## Carry-over\n\n- Unreconciled ${phase} exit (${count} finding(s) reported unresolved); preserved fail-closed from the latest pass:\n\n${latest || "(latest pass returned no finding text)"}`;
}

/** T94 · 启动一次 run 的人。**整条身份传参**（与 `DeviceTrigger` 同款姿态）：`id` 必填，
 *  拿不到就显式写 `null` —— 少一格编译不过，谁都不能只丢个名字进来然后在下游拿名字反查用户。
 *  `id: null` 的合法来源只有"根本没有人"（如聊天转写里没有人类消息时的兜底）。 */
export interface RunStarter {
  id: string | null;
  name: string;
}

/** 宿主 Verify 一次跑动的结论（T87）。`planned` = 白名单内解析成功的脚本数；`ran` = 真跑完且绿的条数。 */
type VerifyOutcome = NonNullable<RunGateCheckpoint["verify"]>;

/** 已有上次结果却真跑时留给人看的那句 runLog（按 `verifyRerunReason` 的原因各说各的）。 */
const VERIFY_RERUN_NOTE: Record<VerifyRunReason, string> = {
  first: "Host Verify runs for the first time in this work group.",
  no_snapshot: "Host Verify evidence refreshed because the previous snapshot was unavailable (interrupted, unreachable or unreadable inputs).",
  tree_changed: "Host Verify evidence refreshed because the tested code changed.",
  scripts_changed: "Host Verify evidence refreshed because the selected scripts changed.",
  previous_red: "Host Verify reruns because the previous result was not all green; a failed or timed-out result is never reused.",
};

/** One selected-type execution, including Continue/park wakes; separate from phase/log segments. */
interface RunCompletion {
  items: Map<string, "done" | "failed" | null>;
  processed: boolean;
  closed: boolean;
}

interface RunCtl {
  state: RunState["state"];
  itemType: QueueItemType;
  itemIds: string[];
  completion?: RunCompletion;
  preflightPrompted: boolean;
  currentItemId?: string;
  currentItemIds?: string[];
  currentGroupId?: string;
  /** T208 · 本进程内每个 item 的开跑次数（重派/续跑递增）。start 行与异常终局行靠它配对；
   *  跨进程不可得（boot 对账那条 orphan 行不带 attempt —— 与 ms:null 同一条"不冒充"纪律）。 */
  attempts?: Map<string, number>;
  groups?: AutoRunGroup[];
  grouping: boolean;
  /** 2026-09-23 · run 开跑前两段等待的墙钟（等聊天轮收尾 / 分组轮），只挂到本 run **首条** `item start` 上后即清。
   *  T339 · 分两步写：等完聊天轮就存 `idleWaitMs`、分组完再补 `groupingMs` —— 首条 item start 之前被停时，
   *  run end（reason:"stopped"）原样带出已有的那一格或两格；首条 item start 只在两格都齐时读。 */
  preRun?: { idleWaitMs: number; groupingMs?: number };
  /** T339 · 正在 `waitForAssistantIdle` 里等聊天轮收尾（stop 那一刻据此报 `at:"assistant_idle_wait"`）。 */
  waitingAssistantIdle?: boolean;
  /** T339 review #1 · 两段等待各自的开始时刻：dispose 是同步收尾，那一刻某一段还没走完 ⇒ 按这两个时刻补上进行到此刻的时长（`settleActivePreRun`）。 */
  idleWaitStartedAt?: number;
  groupingStartedAt?: number;
  /** T339 · stop / dispose **请求那一刻**拍下的发起方与现场；run end（reason:"stopped"）原样带出。 */
  stopInfo?: RunStopInfo;
  phase?: RunPhase;
  startedAt: number;
  startedByName: string;
  /** T94 · 启动这次 run 的人的**用户 id**（非人触发/解析不到 ⇒ null）。
   *  语言指令要跟这个人走，而**显示名不能用来反查身份** —— 同名或改过名就会取到另一个人，
   *  而 `"Team chat"` 这类兜底串根本不对应任何账号。 */
  startedById: string | null;
  /** T320 · 本组的风险档与它驱动的 review 档位（review 闸入口算一次，每个组开跑时清掉）。`planRisk` = PLAN 块 `Risk:` 行；条目带 `[strict]` 也抬到 thorough。 */
  risk?: RiskTierVerdict & { planRisk: RiskTier | null; depth: HostReviewDepth; securityAngle: boolean; commonBugsPath: string | null; paths: string[] | null };
  /** T320 · 本组已落过 runLog 的 Verify 计划提示（`plan.advisories`，按原文去重；每个组开跑时清掉）。 */
  verifyAdvisoriesSaid?: Set<string>;
  gateCheckpoint?: RunGateCheckpoint;
  /** T99 · 当前组开跑的墙钟起点。**只喂 T88/T99 的 item end 埋点**（失败收尾算整条耗时），
   *  不参与任何判定；每个组开跑时覆写，跑前失败路（如成员快照失配）刻意不读它。 */
  groupStartedAt?: number;
  /** T328 · 本组各相位轮等人答卡的总长（按成员记；`phaseTurn` 经 runExclusive 的 onTurnAsks 累加，组开跑时清零）。只喂 done 的 item end。 */
  askWaitMsByItem?: Map<string, number>;
  /** 当前组开跑时项目仓的 HEAD sha（Ethan 2026-08-14 拍板）：review 闸把主审范围收窄为
   *  `<sha>..HEAD` 的本组产出 + 未提交工作树，不再整座未 push 大山每 pass 重喂。捕获失败
   *  （非 git 仓等）⇒ null，review 回退全量未 push 范围（宽只花钱不漏审）。 */
  groupBaseSha?: string | null;
  stopRequested: boolean;
  pauseRequested: boolean;
  consecutiveFailures: number;
  /** T196 · 本 run **真的推进过几个组**。只喂收尾埋点的出口判别（`nextGroup` 用尽时，
   *  "跑完了"与"一个都没排上"打出的行从前逐字相同 —— 那正是 09:23 那个 run 不可读的原因）。
   *  不参与任何调度判定。 */
  groupsRun: number;
  /** T196 · 本 run 的终局行已落（一个 run start 对一条 run end；paused 出口与 finalizeRun 共用闸）。 */
  runEndLogged?: boolean;
  /**
   * T196 review#1 [minor] · **真正开跑的那个作业单元的身份**（`logItemStart` 用的就是它）。
   * 不能事后从 `ctl.groups` 反推：`nextGroup` 在计划成员已不全 pending 时会**回落成 singleton**
   * 却不改写计划 —— 反推会让终局行挂上原计划的组 id 与早已不在场的成员，与开工行说的不是同一件事。
   * 组作业时为 `{group, members}`，singleton 时为 null（与 `workIdOf` 的取舍逐字同源）。
   */
  executed?: { group: string; members: string[] } | null;
  /** 本次 run 是否已消耗掉唯一的 fresh review pass —— fresh 按 run 粒度：
   *  点击 Build/Fix 按钮后的第一个 review pass 用 fresh，其后（含跨 item）一律 resume；
   *  暂停后再点 Continue/按钮 = 新 ctl = 重新 fresh。 */
  reviewFreshUsed: boolean;
  /** B32/T105：run 仍然活跃，但引擎道已在**组边界**交还，正等待 held FIFO 清空。 */
  yielding: boolean;
  /** stop/dispose 在让路窗口内用它即时唤醒等待，不把外部轮计成 item 失败。 */
  yieldAbort?: AbortController;
  /** T87 · 正在跑的宿主 verify 脚本的 abort 句柄。stop/pause 拿它当场杀掉子进程 ——
   *  否则一条挂死的命令能把整个 run 钉在那儿，而 stop 按钮看上去没反应。 */
  verifyAbort?: AbortController;
  /** T320 · 正在跑的宿主闸管线（reviewer）自己的 abort 句柄。B1 起它与 Verify 同时起跑，两把句柄各管各的 ——
   *  从前共用 `verifyAbort`，并行后后起的一方会把先起的那把覆盖掉，stop 只杀得到一半。stop/pause 两把一起打断（`abortYield`）。 */
  hostGateAbort?: AbortController;
  /** 本 run 的引擎轮**真的起跑了**（onTurnStarted 已回调、runExclusive 还没落定）。
   *  stop() 用它决定要不要 interrupt：busy 时排队的 start（2026-08-18）让"点了 stop 而
   *  引擎道上跑着的是别人的 chat 轮"成为常态窗口 —— 这时 interrupt 只会误杀那条 chat 轮；
   *  排队中的 runExclusive 拿到道后会经 aborted() 自行放弃，不需要打断任何人。 */
  engineTurnInFlight?: boolean;
  /** phaseTurn 手动中断路径刚写过相位定格的成员。stop（放弃这一轮）按既有「stop 后从头」
   *  契约把**这批**定格清掉；失败成员的定格不在此列 —— 那是恢复按钮的续跑入口，必须留。 */
  interruptMarkedItemIds?: string[];
  /** T127 · 本轮期间引擎上报过的额度拒绝（phaseTurn 的异常路径来取）。 */
  pendingUsageLimit?: UsageLimitEvent;
  /** T127 · parked：不是人按的暂停，是在等账号额度重置。number=预计续跑时刻、
   *  null=重置时刻读不到（等人工）、undefined=不是 parked。语义见 shared 的 `RunState.parkedUntil`。 */
  parkedUntil?: number | null;
  /** parked 到点自动续跑的定时器（pause/stop/dispose/续跑落地时清）。 */
  parkTimer?: ReturnType<typeof setTimeout>;
  /** 2026-09-03 · 瞬时失败自动退避重试（`run-failure.ts`）：每个成员在**当前相位上连续**撞上的
   *  瞬时失败次数；相位轮一旦成功即清零。超过 `AUTO_RETRY_MAX` 才走 failGroup 原语义。 */
  autoRetries?: Map<string, number>;
  /** 自动重试已安排：loop 在下一次挑组前先等这么久（毫秒）。成员此刻已回 pending + 相位定格，
   *  loop 顶部按既有续跑语义把同一组再挑起来；等待期间 stop/pause 照常响应。undefined = 无。 */
  retryAfterMs?: number;
  /** 项目已删除：loop 立即静默退出，say()/收尾一律不再写库（防污染同名重建项目） */
  disposed: boolean;
  /** T104 · 关停终局行已发。此后本 run 的收尾**整体冻结**（finalizeRun 不再发日志、
   *  不再 requeue、不再广播）：进程正在死，engine-sessions 关停会把在跑 loop 打崩、
   *  抢跑 crash 收尾——不冻结就是双发终局 + 提前 requeue 抢掉 boot 对账的 warn。 */
  shutdownLogged?: boolean;
}

/** 2026-11-14 · 项目名册要的那一点 run 事实（`listProgressOf`）：state 与（非 idle 时的）`autoRun` 进度。 */
export interface ProjectListProgress {
  state: RunState["state"];
  autoRun?: ProjectAutoRunProgress;
}

export interface OrchestratorDeps {
  db: StudioDb;
  registry: ProjectRegistry;
  sessions: ProjectSessionManager;
  broadcastRun: (projectId: string) => void;
  broadcastQueue: (projectId: string) => void;
  broadcastProjects: () => void;
  persistMessage: (m: ChatMessage) => void;
  /** 组边界的协作让路（T105）：排空该项目两条聊天路由的完整 held FIFO。 */
  drainHeldForYield: (record: ProjectRecord, signal: AbortSignal) => Promise<void>;
  /** run 输出此刻会落在哪个 Chat 标签页（hub.peekTaskRoom，**只探不建**）——只喂
   *  `runStateOf().room` 那一格纯展示投影（发送位忙态按页收窄，Meng 2026-09-01），
   *  不参与任何调度判定。缺席（冒烟直构）/探不出（全部页已接手）⇒ 那一格缺席，
   *  客户端宁缺勿猜。 */
  taskRoomOf?: (projectId: string) => string | null;
  /** 2026-09-13 · 档位的存储含量（GB；relay hello.ok 下发的 plan.storageGb）。缺席 / null ⇒ run-gate 用 env 或缺省 300。 */
  storageQuotaGb?: () => number | null;
  notify?: (projectId: string, note: PushNote) => void;
  /** run 侧 chat-run-seen 水位推进/回滚 → hub 广播 chatPending（消息"已送达引擎"标记刷新） */
  onChatSeenChanged?: (projectId: string) => void;
  /** 「busy 时排队开始」的另一半（2026-08-18 bugfix）：aiLaneBusy 有两个源 —— 引擎道
   *  （runExclusive 排队天然串行）与 **ChatAssistant**（MAINTAIN/主项目的聊天轮，独立
   *  会话、不占引擎锁）。只靠 runExclusive 排队，聊天轮进行中点 play 会让 run 直接
   *  插进对话。判据必须是 `hasTurnInFlight`（含 debounce 起跑窗），不能是 held 计数。 */
  assistantBusy?: (projectId: string) => boolean;
  /** 2026-09-23 · 在途聊天轮的 turnId（等聊天超阈值那一行点名用；没有 ⇒ null）。 */
  assistantTurnId?: (projectId: string) => string | null;
  /** 直改㉞ · 切换期准入闸（`HostDrainGate.closed`）：闸关 ⇒ `start()` 不起 run，聊天里一句 warn（与 run-gate 两条拒绝同形）。缺席 = 闸恒开。 */
  hostDraining?: () => boolean;
  /** T127 · 额度耗尽自愈：选人（同 provider 还有余量的账号）与换人（既有 switch 流水）。
   *  缺席 ⇒ 自愈退化为「只 park，不切账号」——冒烟按格注入，生产在 main.ts 接线。 */
  quotaHeal?: {
    pick: (provider: CliUsageProvider) => { id: string; label: string } | null;
    switchTo: (provider: CliUsageProvider, accountId: string) => { ok: boolean; from: string; message?: string };
  };
  /** W6（决议 40 ⑦）· 撞限留痕要点名「谁烧的」：该 provider 近 7 天 token 用量最高的几个项目（按项目台账）。缺席 ⇒ 留痕不带这一句。 */
  usageLeaders?: (provider: CliUsageProvider) => Array<{ projectId: string; tokens: number }>;
  /** T178 · 闸宿主化：宿主代跑 review 管线。缺席（冒烟、mock 引擎实例）⇒ 闸的
   *  行为与接线前逐字一致（模型自跑管线）；在场时任何一次宿主跑动失败也按 pass 粒度回退。 */
  gateHost?: GateHost;
  /** 2026-09-03 · 瞬时失败自动重试的退避序列（毫秒）。缺席 ⇒ `AUTO_RETRY_BACKOFF_MS`（30s/2m/5m）；
   *  只给冒烟注入毫秒级序列用——`studio.ts` 只在 NODE_ENV=test 经 `testAutoRetryBackoffMs()` 传，生产不传。长度就是重试上限（`AUTO_RETRY_MAX` 同源）。 */
  autoRetryBackoffMs?: readonly number[];
  /** T320 · 宿主 Verify 的脚本跑手（缺席 ⇒ `runVerifyScripts`）。**只给冒烟注入**（verify-parallel 要一个固定耗时、可被 abort 的假跑手
   *  量并行墙钟）；studio.ts 不传。计划解析、指纹、落检查点都照走真代码，换掉的只是起脚本那一步。 */
  runVerify?: typeof runVerifyScripts;
  /** 2026-09-06 · item 收尾自动推送（Ethan：「bug/feature 任务执行结束的时候也要推送」）：done / failed 两条终态
   *  路都调它一次，把项目仓库已提交的领先 commit 推到上游（policy 与 git 细节见 auto-push.ts）。缺席（冒烟直构、
   *  mock 实例）⇒ 不推。返回 skipped ⇒ 无痕；pushed ⇒ item runLog note + info；failed ⇒ note + WARN + 聊天一行，
   *  item 终态与 run 推进都不受影响。 */
  autoPush?: (record: ProjectRecord) => Promise<AutoPushResult>;
  /** 2026-10-12 · 远程主机的本轮段（remote-assist/prompt.ts）：项目配了主机 ⇒ item 的每一段都带现状，没有 ⇒ ""。缺席（冒烟直构）= 不注入。 */
  remoteSectionFor?: (projectId: string) => string;
  /** 2026-10-23 · 这一轮替谁跑的人的 notify id（起轮点名行；notify-sync.ts）。缺席 / 没回 ⇒ 不写。 */
  notifyIdOf?: (userId: string, projectId: string | null) => string | null;
}

export class AutoRunOrchestrator {
  private runs = new Map<string, RunCtl>();
  // At most one unfinished execution per project/type. A different type can run while one is paused.
  private completions = new Map<string, Map<QueueItemType, RunCompletion>>();
  // Parked executions keep their wake-up even while the other type owns the project lane.
  private parkedRuns = new Map<RunCtl, ProjectRecord>();
  // R6-C1 · 每项目上一把「撞限自动切账号」的墙钟、provider 与结果，给 healUsageLimit 的切换做节流（冷却按项目记、
  // 跨 provider 也拦；provider 与结果只决定节流提示怎么说）。按 projectId 存、set 覆写，与 runs 同量级（每项目一条，不单独回收）。
  private lastAutoSwitch = new Map<string, { at: number; ok: boolean; provider: CliUsageProvider }>();
  // 重启续跑：启动对账取出的那批（每项目一条）。`deferred` = 接回的轮还在跑，等它收尾（settleAdoptedItems）再续；`announced` = 对账已经说过「会自动续跑」。
  private restartResume = new Map<string, RestartResumeRun & { deferred: boolean; announced: boolean }>();

  constructor(private deps: OrchestratorDeps) {}

  /**
   * 把一条 note 记进该项目**当前在跑**的那个 item 的 runLog。
   *
   * 目前的用途：引擎侧 init 帧报出 MCP 缺席（`mcp-health.ts`）——
   * 聊天播报由 `ProjectSessionManager` 做，而 runLog 这一半必须落到"是哪个 item 撞上的"，
   * 否则事后翻账只知道"那天有台 MCP 挂了"，不知道**哪一轮因此没能弹卡**。
   * 没有在跑的 item（人手动聊天、非 Auto-Run 场景）就静默跳过 —— 聊天里那条已经说了。
   */
  noteOnCurrentItem(projectId: string, summary: string): void {
    const ctl = this.runs.get(projectId);
    const itemIds = ctl?.currentItemIds ?? (ctl?.currentItemId ? [ctl.currentItemId] : []);
    if (itemIds.length === 0) return;
    for (const itemId of itemIds) {
      const item = this.deps.db.getQueueItem(itemId);
      if (!item) continue;
      item.runLog = [...item.runLog, { at: Date.now(), phase: "note", summary }];
      this.deps.db.updateQueueItem(item);
    }
    this.deps.broadcastQueue(projectId);
  }

  /**
   * T127 · 额度拒绝的落点（`cli-usage.ts` 的 sink 接到这里）。
   *
   * 只**记下来**，不在这里动 run —— 拒绝事件是引擎会话线程上报的，而这一轮的收尾
   * （回滚水位、相位定格）必须由 `phaseTurn` 的异常路径统一做，两边同时改 run 状态
   * 就是两个真相。`phaseTurn` 收到异常时来问这张便签：本轮期间有过额度拒绝吗。
   */
  noteUsageLimit(event: UsageLimitEvent): void {
    // audit @ 2deeb563 F2 · 只认 claude / codex / gemini 三家的额度便签（fail closed）：自建端点在传输层就不上报（usageProvider=null），
    // 万一别的调用点把认不出的 provider 送进来，这里也不能拿它去切账号 / 重启服务。gemini 的便签照收：quota-heal 不给它换人，run 走「没有候选」那一支停下等人续跑。
    if (event.provider !== "claude" && event.provider !== "codex" && event.provider !== "gemini") {
      log.warn("usage limit event with unknown provider — ignored", { provider: event.provider, series: event.series });
      return;
    }
    const projectId = typeof event.fields["projectId"] === "string" ? (event.fields["projectId"] as string) : null;
    if (!projectId) {
      log.warn("usage limit event without projectId — cannot self-heal", { provider: event.provider, series: event.series });
      return;
    }
    const ctl = this.runs.get(projectId);
    if (!ctl) return; // 没有在跑的 run（聊天轮撞上额度）——本项不管，日志照旧
    ctl.pendingUsageLimit = event;
  }

  /**
   * 本轮到底有没有撞上额度拒绝 —— **唯一来源是引擎上报的那张便签**
   * （`noteUsageLimit`，claude/codex 两侧都汇进 `logCliUsageLimitRejection` 那道判真闸）。
   *
   * review#1 · **删掉了"文本兜底"那条**：它在没有便签时把 provider 猜成 `"claude"`，
   * 于是一条 **codex** 的额度拒绝会去动 claude 的注册表——切错账号比不切更糟。
   * 猜不出 provider 就**不自愈**（fail closed），run 照既有失败路走；真额度拒绝一定有便签，
   * 因为两个引擎都在同一处上报。
   */
  private takeUsageLimit(ctl: RunCtl, turnStartedAt: number, turnId: string): UsageLimitEvent | null {
    const noted = ctl.pendingUsageLimit ?? null;
    ctl.pendingUsageLimit = undefined;
    if (!noted) return null;
    // review#1 · **必须归到这一轮**：便签按项目挂，而额度拒绝也可能来自同项目的**聊天轮**
    // （MAINTAIN 助手轮不占引擎锁、与 run 并行）。不做归属就会出现：聊天轮撞额度留下便签 →
    // 稍后 Auto-Run 因为**别的原因**失败 → 被当成额度拒绝去切账号/park。两道闸：
    // ① 有 turnId 就必须等于本轮的（引擎两侧都把 turnId 放进 idFields）；
    // ② 没有 turnId 时退到时间闸——事件必须发生在本轮起跑之后。
    const eventTurnId = typeof noted.fields["turnId"] === "string" ? noted.fields["turnId"] : null;
    if (eventTurnId && turnId && eventTurnId !== turnId) {
      log.info("usage limit event ignored — belongs to another turn", { eventTurnId, turnId });
      return null;
    }
    if (!eventTurnId && noted.at < turnStartedAt) {
      log.info("usage limit event ignored — predates this turn", { at: noted.at, turnStartedAt });
      return null;
    }
    return noted;
  }

  /**
   * 额度耗尽自愈。两条分支，都**不把 item 判失败**（回 pending + 相位定格，与手动暂停同型）：
   * (a) 同 provider 还有余量的账号 ⇒ 走 switch 流水切过去（W6 起不重启：重跑注入 + 凭据版本 +1，新一轮就用新账号），
   *     runLog 与 chat **双处留痕**（点名撞限的项目与本周烧量前几名），然后停在 paused 等人一键续跑 ——
   *     Ethan 2026-08-20 复核维持「续跑要人点」（撞限后自动续跑有连环撞限的放大风险）。
   * (b) 没有可用账号 ⇒ parked：`parkedUntil = resetAt` 到点自己续跑；`resetAt` 读不到就留 null，
   *     停在那儿等人工。
   */
  /**
   * W6 · 「本周烧量」一句：**只点名当前项目**，其余项目只给个数与合计 —— 这句话落进当前项目的 chat / runLog，
   * 而项目成员未必看得见别的项目（review#1 #2：从前直接点了前三名的名字）。没有台账 / 没数据 ⇒ 空串。
   */
  private usageLeadersNote(provider: CliUsageProvider, projectId: string): string {
    const leaders = this.deps.usageLeaders?.(provider) ?? [];
    if (!leaders.length) return "";
    const fmt = (n: number): string => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1_000 ? `${Math.round(n / 1_000)}k` : String(n));
    const mine = leaders.find((l) => l.projectId === projectId)?.tokens ?? 0;
    const others = leaders.filter((l) => l.projectId !== projectId);
    const otherSum = others.reduce((acc, l) => acc + l.tokens, 0);
    const parts = [`this project ${fmt(mine)}`];
    if (others.length) parts.push(`${others.length} other ${others.length === 1 ? "project" : "projects"} ${fmt(otherSum)}`);
    return `; usage this week: ${parts.join(", ")}`;
  }

  private healUsageLimit(record: ProjectRecord, ctl: RunCtl, items: QueueItem[], phase: RunPhase, event: UsageLimitEvent): void {
    const projectId = record.id;
    for (const item of items) {
      item.status = "pending";
      item.phase = null;
      item.resumePhase = phase; // 相位定格：续跑从被拒的这一相位起，不从头
      this.deps.db.updateQueueItem(item);
    }
    // T196 grade#1 R1（同族清扫）· 与手动 interrupt 同形：成员离开 running 却没有终局行。
    this.settleInterrupted(projectId, ctl, items, phase, `Quota exhausted on ${event.provider} (${event.series}) — paused with the phase kept for Continue.`);
    const candidate = this.deps.quotaHeal?.pick(event.provider) ?? null;
    // R6-C1 · 撞限 → 切账号这条链整条由**席位自己的输出流**（CLI result 帧的错误文本 / api_error_status）触发，
    // 席位进程跑在租户单元里、那股流是租户可影响的。真撞限走到这儿没问题，但一个席位不该靠伪造额度文本在短时间内
    // 反复把整个 Space 的计费账号换来换去（切换会让兄弟项目的新轮改记到别的账号上）。切换本就一律先暂停、要人点
    // Continue，已经挡住了自动连环切；这里再加一道每项目冷却：同一项目上一把自动切还没过 COOLDOWN，就**不再自动切**，
    // 降级成"停在当前账号、到点自愈"的无候选分支，只记一笔等人工。节流**只作用于真正改计费身份的 switchTo** ——
    // 下面的暂停 / park / 相位定格这些安全动作一律照走，不受影响。
    const now = Date.now();
    const lastSwitch = this.lastAutoSwitch.get(projectId);
    const switchThrottled = candidate !== null && lastSwitch !== undefined && now - lastSwitch.at < AUTORUN_AUTO_SWITCH_COOLDOWN_MS;
    // **只请求、不自己置 paused**：① 成员刚被放回 pending，loop 下一圈会把同一个组再挑
    // 起来跑 —— 同一条额度拒绝会连环触发（实测两次切换、两轮引擎），所以必须请求暂停；
    // ② 落定交给 loop 那**唯一**的暂停落点做 —— 它同时清掉 pauseRequested，
    // 这是 review#2 立的不变式（`run-controls-smoke` 的「每一处置 paused 都清标记」在守它），
    // 在这里自己置一遍就等于多开一个绕过它的落点。
    ctl.pauseRequested = true;
    this.clearParkTimer(ctl);

    if (candidate && !switchThrottled) {
      // 记在尝试处（成功 / 失败都进冷却，不对失败的切换猛重试）；先记失败，switchTo 回来再补真结果（它要是抛了，就按失败算）
      const attempt = { at: now, ok: false, provider: event.provider };
      this.lastAutoSwitch.set(projectId, attempt);
      const switched = this.deps.quotaHeal!.switchTo(event.provider, candidate.id);
      attempt.ok = switched.ok;
      // 服务端审计：哪个项目触发了这次 Space 级切账号（note 落在触发项目的 runLog/chat，别的项目看不到「我的账号为什么变了」）
      log.info("usage-limit auto-switch", { projectId, provider: event.provider, series: event.series, from: switched.from, to: candidate.label, ok: switched.ok });
      const note = switched.ok
        ? `Quota exhausted on ${event.provider} account "${switched.from}" (${event.series}) while running "${record.name}" (project ${projectId})${this.usageLeadersNote(event.provider, projectId)} — switched to "${candidate.label}"; new turns use it from now on, running turns finish on the old account. Press Continue to resume this run.`
        : `Quota exhausted on ${event.provider} (${event.series}); switching to "${candidate.label}" failed: ${switched.message ?? "unknown error"}. Run is paused.`;
      // 留痕两处：runLog（事后翻账知道是哪一轮撞的）+ chat（更换计费身份必须看得见）
      this.noteOnCurrentItem(projectId, note);
      this.say(projectId, note, { tone: switched.ok ? "running" : "warn", icon: switched.ok ? "play" : "alert" });
      ctl.parkedUntil = switched.ok ? undefined : null;
      this.deps.notify?.(projectId, { body: note.slice(0, 160), tab: "control" });
      this.deps.broadcastQueue(projectId);
      this.deps.broadcastRun(projectId);
      return;
    }

    ctl.parkedUntil = event.resetAt ?? null;
    // 给人看的时刻按启动这次 run 的人的时区写（requester-time.ts；没记到 ⇒ 主机时区），不写 UTC
    const when = ctl.parkedUntil ? formatForPerson(ctl.parkedUntil, ctl.startedById ? this.deps.db.getUserById(ctl.startedById) : null) : null;
    if (switchThrottled) log.info("usage-limit auto-switch throttled — parked instead", { projectId, provider: event.provider, series: event.series, lastSwitchProvider: lastSwitch?.provider ?? null, lastSwitchOk: lastSwitch?.ok ?? null });
    // 账号是 Space 级的（switchTo 换整个 Space 的 provider 账号），冷却按项目记 ⇒ 说「为这个项目换过 Space 的账号」，
    // 点名上一把切的那家（可能不是这次撞限的 provider）；上一把失败就照实说
    const recent = lastSwitch === undefined
      ? ""
      : lastSwitch.ok
        ? `Auto-Run switched this Space's ${lastSwitch.provider} account for this project moments ago, so it did not switch again`
        : `Auto-Run tried to switch this Space's ${lastSwitch.provider} account for this project moments ago and that failed, so it did not try again`;
    // gemini 没有候选不是因为别的账号也满了：quota-heal 从不给它换人（Ethan 2026-12-05：不按 Gemini 额度自动换号）
    const noCandidate = event.provider === "gemini" ? "Gemini accounts are not switched automatically" : "no other account has headroom";
    const note = switchThrottled
      ? (when
          ? `Quota exhausted on ${event.provider} (${event.series}) while running "${record.name}" (project ${projectId}). ${recent} — to avoid rapid account churn it is parked until ${when}, then resumes by itself.`
          : `Quota exhausted on ${event.provider} (${event.series}) while running "${record.name}" (project ${projectId}). ${recent} to avoid rapid account churn. The reset time is unknown, so Auto-Run stays parked — press Continue when the quota is back.`)
      : (when
          ? `Quota exhausted on ${event.provider} (${event.series}) and ${noCandidate} — Auto-Run is parked until ${when}, then resumes by itself.`
          : `Quota exhausted on ${event.provider} (${event.series}) and ${noCandidate}. The reset time is unknown, so Auto-Run stays parked — press Continue when the quota is back.`);
    this.noteOnCurrentItem(projectId, note);
    this.say(projectId, note, { tone: "paused", icon: "pause" });
    this.deps.notify?.(projectId, { body: note.slice(0, 160), tab: "control" });
    if (ctl.parkedUntil !== null) this.armParkTimer(record, ctl, ctl.parkedUntil);
    this.deps.broadcastQueue(projectId);
    this.deps.broadcastRun(projectId);
  }

  private clearParkTimer(ctl: RunCtl): void {
    if (ctl.parkTimer) clearTimeout(ctl.parkTimer);
    ctl.parkTimer = undefined;
    this.parkedRuns.delete(ctl);
  }

  private clearParkedRuns(projectId?: string): void {
    for (const [ctl, record] of this.parkedRuns) {
      if (projectId !== undefined && record.id !== projectId) continue;
      this.clearParkTimer(ctl);
      ctl.parkedUntil = undefined;
    }
  }

  /** 到点自己醒：走的就是「按一次 Continue」那条路（start），所以分组恢复/相位定格/
   *  fresh review 计数全部沿用既有语义，这里不复制一份续跑逻辑。 */
  private armParkTimer(record: ProjectRecord, ctl: RunCtl, until: number): void {
    this.clearParkTimer(ctl);
    this.parkedRuns.set(ctl, record);
    const delay = Math.max(0, until - Date.now());
    ctl.parkTimer = setTimeout(() => {
      ctl.parkTimer = undefined;
      if (this.parkedRuns.get(ctl) !== record) return;
      if (ctl.disposed || ctl.stopRequested || ctl.shutdownLogged || ctl.parkedUntil === undefined) {
        this.clearParkTimer(ctl);
        return;
      }
      const current = this.runs.get(record.id);
      // The reset can precede the loop's pause boundary, or another type can still be running.
      // Keep the original reset deadline visible and retry admission without taking its lane.
      if (ctl.state !== "paused" || (current && (current.state === "running" || current.state === "stopping")) ||
          this.deps.hostDraining?.() || runGateDenial(this.activeRunCount(), this.deps.storageQuotaGb?.() ?? null)) {
        this.armParkTimer(record, ctl, Date.now() + 1000);
        return;
      }
      this.start(record, { id: null, name: "Auto-Run (quota reset)" }, ctl.itemType);
      if (this.parkedRuns.has(ctl)) {
        // No runnable/settleable members remain. start declined, so there is nothing to wake.
        this.clearParkTimer(ctl);
        ctl.parkedUntil = undefined;
        this.deps.broadcastRun(record.id);
        return;
      }
      log.info("parked run resuming after quota reset", { project: record.id, itemType: ctl.itemType });
      this.say(record.id, "Quota window reset — resuming Auto-Run.", { tone: "running", icon: "play" });
    }, delay);
    ctl.parkTimer.unref?.();
  }

  /** 2026-09-10 · 席位 root 通道：此刻在跑的 run 是**谁点的**（userId）；没有在跑的 run ⇒ null。
   *  autorun 轮的归属没有 askerId（它的卡按设计全项目广播），root 放行要的"人"只能从这里取。 */
  runStarterIdOf(projectId: string): string | null {
    const ctl = this.runs.get(projectId);
    return ctl && (ctl.state === "running" || ctl.state === "stopping") ? ctl.startedById : null;
  }

  runStateOf(projectId: string): RunState {
    const ctl = this.runs.get(projectId);
    const totals = this.totalsFor(projectId, ctl);
    // A different type may have replaced the paused controller. Its execution is still continuable.
    // Exclude the current non-paused segment, including the idle broadcast before final settlement.
    const continuableTypes = [...(this.completions.get(projectId) ?? [])]
      .filter(([type, completion]) => completion.processed && !completion.closed &&
        (type !== ctl?.itemType || ctl?.state === "paused"))
      .map(([type]) => type);
    if (!ctl) return { state: "idle", totals, continuableTypes };
    /** run 输出此刻的落页（只探不建；见下方 room 格注释）。 */
    const taskRoom = ctl.state === "running" || ctl.state === "stopping" ? (this.deps.taskRoomOf?.(projectId) ?? null) : null;
    return {
      state: ctl.state,
      currentItemId: ctl.currentItemId,
      currentItemIds: ctl.currentItemIds,
      currentGroupId: ctl.currentGroupId,
      // `batchItemIds` 已废（2026-08-26 活水语义）：run 不再有"冻结批次"这回事 ——
      // 晚到的 pending 一样会被跑到，锁面板的依据只剩 `currentItemIds`（正在跑的那几条）。
      grouping: ctl.state === "running" && ctl.grouping,
      phase: ctl.phase,
      itemType: ctl.itemType,
      startedAt: ctl.startedAt,
      startedByName: ctl.startedByName,
      // **把"已请求暂停"广播出去**（T49）：在此之前它只活在这个进程的内存里，
      // 而 `state` 要等当前 item 收尾才变 `paused` —— 于是点完 pause 的那十几分钟里，
      // 界面上没有任何东西说明请求已经发出去了（需求原话："看不出状态"）。
      //
      // **`&& ctl.state === "running"` 是这个字段的契约本身**（review #2）：它的定义是
      // 「已请求暂停、**但当前 item 还没跑完**」—— 当前 item 还在跑，等价于 state 仍是 running。
      // 实测过四条会让标记残留的路：`pause→stop`（stopping）、`…→finalizeRun`（idle）、
      // 连续失败转 paused、paused 态 stop（idle）——三种状态下都会把一个**陈旧的 true**
      // 广播给所有客户端。下面那几处转移也逐个清了标记（让内存里的值同样属实），
      // 但**靠枚举转移永远补不完**，所以这里用不变式收口：想漏也漏不出去。
      pauseRequested: ctl.state === "running" && ctl.pauseRequested,
      canContinue: ctl.state === "paused" && (totals.pending > 0 ||
        (ctl.completion?.processed === true && !ctl.completion.closed && this.completions.get(projectId)?.get(ctl.itemType) === ctl.completion)),
      continuableTypes,
      // 让路不是暂停/结束：state 始终保持 running，单独广播窗口事实给路由与验收链。
      yielding: ctl.state === "running" && ctl.yielding,
      // T127 · 与 pauseRequested 同一手法：**用不变式收口**而不是逐个转移点去清。
      // parked 的定义是「停着等额度」，所以只有 paused 态才可能带它；任何别的状态下
      // 一个陈旧的 parkedUntil 都会让界面谎报「一会儿自己会醒」。
      ...(ctl.state === "paused" && ctl.parkedUntil !== undefined ? { parkedUntil: ctl.parkedUntil } : {}),
      // 2026-09-01（Meng 报"run 在跑但发送键回常规"）· run 输出此刻的落页（纯展示投影，
      // 发送位忙态按页收窄，taskRoom 在 return 之前求值）。只在 running/stopping 时盖章
      // —— paused/idle 的 run 不在任何页上干活；探不出落页（全部页已接手，下一条输出才会
      // 新建页）⇒ 缺席，宁缺勿猜。
      ...(taskRoom ? { room: taskRoom } : {}),
      totals,
    };
  }

  /**
   * 2026-11-14 · 项目名册（`ProjectInfo.runState` / `autoRun`）用的轻量投影。同步、便宜：
   * idle 项目零查询；有 run 的项目读一遍它自己的队列。不碰 taskRoomOf / continuableTypes（名册用不上）。
   * - `done` = 本 run 已结束的条目（成功 + 失败，口径与 `RunState.totals` 同源 —— 都走 `totalsFromItems`）；
   * - `total` = done + 本类型正在跑的 + 本类型还排着的；
   * - `title` / `phase` = 正在跑的那一组的第一条与此刻的阶段。
   */
  listProgressOf(projectId: string): ProjectListProgress {
    const ctl = this.runs.get(projectId);
    if (!ctl || ctl.state === "idle") return { state: "idle" };
    const items = this.deps.db.listQueue(projectId);
    const totals = this.totalsFromItems(items, ctl);
    const ended = totals.done + totals.failed;
    const running = items.filter((i) => i.type === ctl.itemType && i.status === "running").length;
    const currentId = ctl.currentItemIds?.[0] ?? ctl.currentItemId;
    const title = currentId ? items.find((i) => i.id === currentId)?.title : undefined;
    return {
      state: ctl.state,
      autoRun: {
        state: ctl.state,
        done: ended,
        total: ended + running + totals.pending,
        ...(ctl.phase ? { phase: ctl.phase } : {}),
        ...(title ? { title } : {}),
      },
    };
  }

  private totalsFor(projectId: string, ctl?: Pick<RunCtl, "itemIds" | "itemType" | "completion">): RunState["totals"] {
    return this.totalsFromItems(this.deps.db.listQueue(projectId), ctl);
  }

  private totalsFromItems(items: readonly QueueItem[], ctl?: Pick<RunCtl, "itemIds" | "itemType" | "completion">): RunState["totals"] {
    if (!ctl) {
      return {
        done: items.filter((i) => i.status === "done").length,
        failed: items.filter((i) => i.status === "failed").length,
        pending: items.filter((i) => i.status === "pending").length,
      };
    }
    // 活水语义：done/failed 数**本 run 台账里的成员**（跑一件收编一件），
    // pending 数**该类型此刻的现场**——晚加的 item 让分母当场长出来，而不是被冻结在外。
    const idSet = new Set(ctl.itemIds);
    if (ctl.completion) {
      return { ...this.completionTotals(ctl.completion), pending: items.filter(i => i.type === ctl.itemType && i.status === "pending").length };
    }
    return {
      done: items.filter((i) => idSet.has(i.id) && i.status === "done").length,
      failed: items.filter((i) => idSet.has(i.id) && i.status === "failed").length,
      pending: items.filter((i) => i.type === ctl.itemType && i.status === "pending").length,
    };
  }

  private completionTotals(completion: RunCompletion): { done: number; failed: number } {
    const results = [...completion.items.values()];
    return { done: results.filter(s => s === "done").length, failed: results.filter(s => s === "failed").length };
  }

  private captureCompletion(ctl: RunCtl, items: readonly QueueItem[]): void {
    const completion = ctl.completion;
    if (!completion || completion.closed) return;
    for (const item of items) {
      if (item.type === ctl.itemType && completion.items.has(item.id) && (item.status === "done" || item.status === "failed")) {
        completion.items.set(item.id, item.status);
      }
    }
  }

  private closeCompletion(projectId: string, ctl: RunCtl): void {
    const byType = this.completions.get(projectId);
    if (!ctl.completion || byType?.get(ctl.itemType) !== ctl.completion) return;
    ctl.completion.closed = true;
    byType.delete(ctl.itemType);
    if (byType.size === 0) this.completions.delete(projectId);
  }

  private finishCompletion(projectId: string, ctl: RunCtl, exit: RunExitReason): void {
    const completion = ctl.completion;
    // An old segment's late callback must not close its resumed or replacement execution.
    if (this.runs.get(projectId) !== ctl || !completion || completion.closed || this.completions.get(projectId)?.get(ctl.itemType) !== completion) return;
    const complete = (exit === "completed" || exit === "no_runnable_items") &&
      !ctl.stopRequested && !ctl.pauseRequested && !ctl.disposed && !ctl.shutdownLogged &&
      completion.processed && completion.items.size > 0 && [...completion.items.values()].every(s => s !== null) &&
      !this.deps.db.listQueue(projectId).some(i => i.type === ctl.itemType && (i.status === "pending" || i.status === "running"));
    // Claim once before calling the external outlet, which may synchronously reenter finalization.
    this.closeCompletion(projectId, ctl);
    if (!complete) return;
    const totals = this.completionTotals(completion);
    const label = ctl.itemType === "bug" ? "Bug" : "Feature";
    try {
      this.deps.notify?.(projectId, { body: `${label} run finished: ${totals.done} completed, ${totals.failed} failed.`, tab: "control" });
    } catch (err) {
      log.warn("run completion notification failed", { project: projectId, err: String(err) });
    }
  }

  isActive(projectId: string): boolean {
    const s = this.runs.get(projectId)?.state;
    return s === "running" || s === "stopping";
  }

  /** Auto-Run **自己的**引擎轮此刻真在飞（各 runExclusive 的 onTurnStarted 点亮、轮收尾熄灭；排队等道 / paused / idle 都是 false）。
   *  `task.stopAll` 据此决定任务房里的轮归谁打断：在飞 ⇒ stop() 已打断它；没在飞 ⇒ 占道的是别人的轮（Diff 面板的手工 Review）。 */
  engineTurnInFlight(projectId: string): boolean {
    return this.runs.get(projectId)?.engineTurnInFlight === true;
  }

  /** W8 · 本实例（= 本租户）当前活跃 run 数（并发闸的事实源；paused/parked 不占号）。 */
  activeRunCount(): number {
    let n = 0;
    for (const ctl of this.runs.values()) if (ctl.state === "running" || ctl.state === "stopping") n += 1;
    return n;
  }

  /** T313 · 此刻在跑的 item（组跑是组 leader）：降级只读的席位据此说出被哪一条占着。没在跑 ⇒ null。 */
  currentItemOf(projectId: string): string | null {
    return this.runs.get(projectId)?.currentItemId ?? null;
  }

  /** B22 的例外窗口：只有 Auto-Run 主动打开时，held 消费者才可在 active run 中拿轮。 */
  isYielding(projectId: string): boolean {
    const ctl = this.runs.get(projectId);
    return ctl?.state === "running" && ctl.yielding;
  }

  /** @returns run-gate 拒了就是那条拒绝（播报照旧落聊天；调用方按 `code` 决定要不要另给点击者回执），其余路径一律 null。 */
  start(record: ProjectRecord, starter: RunStarter, itemType: QueueItemType): RunGateDenial | null {
    const byName = starter.name;
    const existing = this.runs.get(record.id);
    if (existing && (existing.state === "running" || existing.state === "stopping")) return null;
    // 直改㉞ · 切换期准入闸：自更新已进快照 / 切换 / 重启 ⇒ 不起 run（第一个引擎轮只会被重启砍掉，item 还会留在 running）。
    // 拒绝必须可见 —— 与下面 run-gate 的两条拒绝同一条播报路。
    if (this.deps.hostDraining?.()) {
      this.say(record.id, HOST_DRAIN_RUN_DENIAL, { tone: "warn", icon: "alert" });
      return null;
    }
    // W8 · pool 双闸（container-lifecycle 唯一判定处）：每租户并发上限（W0b 定标）+
    // 存储超额硬闸（引用池机巡检 du 输出，判据不重测）。缺省（env 不设）恒放行零变更；
    // 拒绝必须可见 —— 点了没反应正是当年禁用按钮被废的理由。
    const gateDenial = runGateDenial(this.activeRunCount(), this.deps.storageQuotaGb?.() ?? null);
    if (gateDenial) {
      this.say(record.id, gateDenial.message, { tone: "warn", icon: "alert" });
      return gateDenial;
    }
    const pending = this.deps.db.listQueue(record.id).filter((i) => i.status === "pending" && i.type === itemType);
    const priorCompletion = this.completions.get(record.id)?.get(itemType);
    // A pause after the last item still needs Continue to settle; it is not an empty new run.
    if (pending.length === 0 && !priorCompletion?.processed) {
      this.say(record.id, `There are no pending ${itemType === "bug" ? "Bug" : "Feature"} items in this list.`, { tone: "warn", icon: "queue" });
      return null;
    }
    // **选件永远读现场**（2026-08-26 Meng 拍板"彻底调整"）：每次 start 都从当前 pending
    // 列表出发，**不再**用 restoreGroupingPlan 的旧批次快照决定"跑谁" —— 那份"凭证"正是
    // "stop 之后新加的 item 再点 Auto-Run 也进不来"的根因。分组计划的**复用**仍在
    // prepareGroups 里（只影响怎么分组，不影响谁被选中）；itemIds 从此只是"本 run 已经
    // 排上/跑过的成员"台账，loop 每一轮都会重新读列表把晚到的 pending 吸进来。
    const selectedItemIds = pending.map((item) => item.id);
    // Manual Continue and timer wake use the same admission path; cancel only this type's old wake.
    for (const [parked, parkedRecord] of this.parkedRuns) {
      if (parkedRecord.id !== record.id || parked.itemType !== itemType) continue;
      this.clearParkTimer(parked);
      parked.parkedUntil = undefined;
    }
    const completion = priorCompletion ?? { items: new Map<string, "done" | "failed" | null>(), processed: false, closed: false };
    for (const id of selectedItemIds) completion.items.set(id, null); // Explicitly requeued failures get a new final outcome, not a second count.
    const byType = this.completions.get(record.id) ?? new Map<QueueItemType, RunCompletion>();
    byType.set(itemType, completion);
    this.completions.set(record.id, byType);
    const ctl: RunCtl = {
      state: "running",
      itemType,
      itemIds: selectedItemIds,
      completion,
      preflightPrompted: false,
      startedAt: Date.now(),
      startedByName: byName,
      startedById: starter.id,
      stopRequested: false,
      pauseRequested: false,
      consecutiveFailures: 0,
      groupsRun: 0,
      reviewFreshUsed: false,
      grouping: true,
      yielding: false,
      disposed: false,
    };
    this.runs.set(record.id, ctl);
    const itemLabel = itemType === "bug" ? "Bug" : "Feature";
    // 播报的流水线**必须**从 phasesForType 生成：这里从前是第四份硬编码拷贝，
    // 早已与真实阶段漂开（它还在说 "bugfinder -> fix -> review"）
    const pipeline = phasesForType(itemType)
      .map((p) => PHASE_LABEL[p])
      .join(" -> ");
    const selectedCount = selectedItemIds.length;
    const groupingNote = selectedCount > 1 ? " Grouping runs before the first phase." : "";
    // busy 时照样受理（2026-08-18 Ethan 拍板）：第一个引擎轮在 runExclusive 里排队，
    // 当前 chat 轮收尾后自动开跑。这里只把播报换成"排队"措辞——点了却毫无表示
    // 正是当年禁用按钮的理由（bugfind #1 (B)），现在用这条播报补上那半。
    // 可选调用：smoke 夹具只带部分 sessions 桩；缺方法按"不忙"处理（只影响播报措辞）。
    // 两个忙碌源都要看：引擎道（runExclusive 自然排队）+ ChatAssistant 聊天轮（loop 入口等）。
    // Auto-Run 只从队列面板的 run.start 起，聊天席起不了 run。
    const queuedBehindChat = this.deps.sessions.isBusy?.(record.id) === true || this.deps.assistantBusy?.(record.id) === true;
    const headline = `${selectedCount} ${itemLabel} item${selectedCount === 1 ? "" : "s"} triggered by ${byName}. Pipeline: ${pipeline}.${groupingNote}`;
    // T245 · **状态帧先于一切播报**：`run{running}` 必须是受理之后客户端收到的第一条项目帧——
    // 按钮组「受理即变」，然后才是「Auto-Run started」那条聊天播报与后面 loop 的日志。
    // 此前播报在前、状态在后：同一 tick 里发出，但顺序上是「日志先到、状态后到」，与用户
    // 看到的「日志在滚、按钮没变」正好同形（2026-09-08 Ethan）。
    this.deps.broadcastRun(record.id);
    this.say(record.id, queuedBehindChat
      ? `Auto-Run queued: ${headline} The engine is finishing the current chat turn — the run starts automatically right after it.`
      : `Auto-Run started: ${headline}`, {
      tone: "running",
      icon: "play",
    });
    // T88 · run 开始埋点。只打日志，不参与任何判定。
    logRunStart(record.id, itemType, selectedItemIds);
    this.deps.broadcastProjects();
    void this.loop(record, ctl).catch((err) => {
      log.error("auto-run loop failed", { project: record.id, err: String(err) });
      // loop 崩溃与正常结束同收尾：不还原 running 项就是"孤儿转圈"（与进程猝死同病）
      try {
        this.finalizeRun(record.id, ctl, "loop_error");
      } catch (finalizeErr) {
        log.error("auto-run finalize failed", { project: record.id, err: String(finalizeErr) });
        ctl.state = "idle";
        this.deps.broadcastRun(record.id);
      }
    });
    return null;
  }

  /** 启动对账：上一进程死亡时正跑着的队列项（DB 里孤儿 running，内存 RunCtl 已随进程消失）
   *  → 还原 pending 可重跑，落审计 runLog + 群发说明。从头重跑，引擎会话经 kv cli-session 恢复上下文。
   *  谁来续：优雅关停（部署 / Push updates / Restart services）时记下的 run（`noteRestartResume`）由新进程替点 run 的人
   *  再点一次（`resumeAfterRestart`，2026-10-10 Ethan）；崩溃 / SIGKILL 没有记录，仍等人按 Build / Fix ——
   *  进程若是被这一轮弄崩的，boot 自动拉引擎就是 crash-loop。 */
  reconcileOnBoot(adopted: ReadonlySet<string> = new Set()): void {
    // 1-3（MAJOR 7）：服务它们的那一轮被接回、还在跑（会话归接入端，Studio 重启没杀它）⇒ 此刻不重排 —— 由接回的轮收尾时交还
    //（settleAdoptedItems），免得接回的 CLI 还在写仓库时同一项被重排、被人按下 Build 再跑一遍
    const running = this.deps.db.listRunningQueueItems();
    const orphans = running.filter((item) => !adopted.has(item.id));
    if (orphans.length < running.length) {
      log.info("boot reconciliation left items whose turn was reattached", { itemIds: running.filter((item) => adopted.has(item.id)).map((item) => item.id) });
    }
    // 重启续跑的记录同样在早返回之前取（读完即删）：idle-hold 中被关停的 run 没有孤儿项，也要续
    this.takeRestartResume(new Set(running.filter((item) => adopted.has(item.id)).map((item) => item.projectId)));
    // T196 · 关停时已经落过终局行的那批（一次性凭证：读一次、清一次）。清空要在早返回**之前**，
    // 否则一次没有孤儿的 boot 会把凭证留到下一次，去误消那时的孤儿终局行。
    let settled: ReadonlySet<string>;
    try {
      const raw = this.deps.db.kvGet(SHUTDOWN_SETTLED_KEY);
      const parsed: unknown = raw ? JSON.parse(raw) : [];
      settled = new Set(Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : []);
    } catch {
      settled = new Set();
    }
    if (settled.size > 0) {
      try {
        this.deps.db.kvSet(SHUTDOWN_SETTLED_KEY, "[]");
      } catch {
        /* 清不掉：下次 boot 再清；代价只是那一次少补一条，配对信息仍在关停那条上 */
      }
    }
    if (orphans.length === 0) return;
    const byProject = new Map<string, QueueItem[]>();
    for (const item of orphans) {
      const list = byProject.get(item.projectId);
      if (list) list.push(item);
      else byProject.set(item.projectId, [item]);
    }
    for (const [projectId, items] of byProject) {
      for (const item of items) {
        const wasPhase = item.phase ?? "?";
        // T196 · 上一个进程没来得及说话就死了 ⇒ 本次 boot 替它把配对行补上。关停时已经落过的
        // 跳过（`settled`）—— 同一次收尾两条行是另一种不可读。**只打日志**，requeue 照旧。
        if (!settled.has(item.id)) {
          logItemEnd(
            projectId,
            { item: item.id },
            "orphan_requeued",
            null, // 起点在上一个进程里，跨进程不可得 —— 不拿 0 冒充"很快"
            item.phase ? { phase: item.phase, ms: null } : null,
            `Previous Studio process died while this item was running (was at ${wasPhase}) — requeued as pending.`,
            { cause: "engine_dead" }, // T208 · attempt 在上一个进程里，跨进程不可得 —— 不冒充
          );
        }
        item.status = "pending";
        // 刻意**不**写 resumePhase（2026-08-18 拍板范围）：重启对账的既有契约是"从头重跑、
        // 引擎上下文经 kv cli-session 续传"；相位续跑只给失败恢复与手动中断两条路。
        item.phase = null;
        item.runLog = [...item.runLog, { at: Date.now(), phase: "note", summary: `Server restarted mid-run (was at ${wasPhase}) — requeued as pending.` }];
        this.deps.db.updateQueueItem(item);
      }
      const label = items.length === 1 ? `"${items[0]!.title}"` : `${items.length} items`;
      const resume = this.restartResume.get(projectId);
      if (resume) resume.announced = true;
      const body = resume
        ? `Auto-Run was interrupted by a server restart: ${label} requeued as pending — resuming automatically; the engine session continues with its prior context.`
        : `Auto-Run was interrupted by a server restart: ${label} requeued as pending. Press Build Features / Fix Bugs to resume — the engine session continues with its prior context.`;
      this.say(projectId, body, { tone: "warn", icon: "alert" });
      // T184 · 重排属任务自动消息，白名单外不推（push-policy.ts 那张表）——聊天播报与广播照旧。
      this.deps.broadcastQueue(projectId);
    }
    // T196 · 计数答不出"是谁" —— 出事时正要查的就是那几个 id（既有两格计数原样保留）。
    log.warn("boot reconciliation requeued orphan running items", {
      projects: byProject.size,
      items: orphans.length,
      projectIds: [...byProject.keys()],
      itemIds: orphans.map((it) => it.id),
    });
  }

  /**
   * 1-3（MAJOR 7）· 接回的轮收尾了：它服务的队列项此刻才还原成 pending（与 reconcileOnBoot 同一套落账 / 说明 / 广播，契约同样是
   * 「从头重跑、上下文经 resume 续」—— 编排器等着的那个 Promise 在上一个进程里，接不回）。只动仍是 running、且本进程没有在跑它的项。
   * 关停时记下了这个 run（重启续跑等的就是这一刻）⇒ 重排之后替点 run 的人再点一次；人在接回的轮上按了停（`interrupted`）⇒ 不续。
   */
  settleAdoptedItems(projectId: string, itemIds: readonly string[], outcome: "finished" | "failed", interrupted = false): void {
    const pending = this.restartResume.get(projectId);
    const resume = pending?.deferred && !interrupted ? pending : undefined;
    if (pending?.deferred) {
      this.restartResume.delete(projectId);
      if (interrupted) log.info("auto-run not resumed after restart: the reattached turn was stopped", { project: projectId });
    }
    if (this.runs.get(projectId)) return; // 本进程已经在跑这个项目（用户在接回的轮收尾前按了 Build）：它的 run 自己管这些项
    const items = itemIds.map((id) => this.deps.db.getQueueItem(id)).filter((item): item is QueueItem => !!item && item.status === "running" && item.projectId === projectId);
    if (!items.length) {
      if (resume) this.resumeRun(resume, "Auto-Run was interrupted by a server restart — resuming automatically.");
      return;
    }
    for (const item of items) {
      const wasPhase = item.phase ?? "?";
      logItemEnd(
        projectId,
        { item: item.id },
        "orphan_requeued",
        null, // 起点在上一个进程里，跨进程不可得
        item.phase ? { phase: item.phase, ms: null } : null,
        `Studio restarted while this item was running (was at ${wasPhase}); its turn was reattached and ${outcome === "finished" ? "finished" : "ended"} — requeued as pending.`,
        { cause: "engine_dead" },
      );
      item.status = "pending";
      item.phase = null;
      item.runLog = [...item.runLog, { at: Date.now(), phase: "note", summary: `Server restarted mid-run (was at ${wasPhase}); the in-flight turn was reattached and ${outcome === "finished" ? "finished" : "ended"} — requeued as pending.` }];
      this.deps.db.updateQueueItem(item);
    }
    const label = items.length === 1 ? `"${items[0]!.title}"` : `${items.length} items`;
    const next = resume ? "resuming automatically;" : "Press Build Features / Fix Bugs to resume —";
    this.say(projectId, `Auto-Run was interrupted by a server restart: the turn that was running was reattached and has ${outcome === "finished" ? "finished" : "ended"}; ${label} requeued as pending. ${next} the engine session continues with its prior context.`, { tone: "warn", icon: "alert" });
    this.deps.broadcastQueue(projectId);
    log.warn("reattached turn settled its queue items", { projectId, outcome, itemIds: items.map((item) => item.id) });
    if (resume) this.resumeRun(resume, null);
  }

  /**
   * 2026-10-10 Ethan · 重启续跑的第一半：关停的同步段（任何 shutdown task 之前，studio.ts）记下此刻在跑的 run —— 哪个项目、
   * 哪一类、谁点的（整份覆盖写，空清单删键）。人按了 stop / pause 的、paused / parked 的不记。只有优雅关停走到这里；
   * 崩溃 / SIGKILL 没有记录，新进程只重排、等人按。永不抛：记不下只是这一次不续，关停照常。
   */
  noteRestartResume(): void {
    const at = Date.now();
    const runs: RestartResumeRun[] = [];
    for (const [projectId, ctl] of this.runs) {
      if (ctl.state !== "running" || ctl.stopRequested || ctl.pauseRequested || ctl.disposed) continue;
      runs.push({ projectId, itemType: ctl.itemType, starterId: ctl.startedById, starterName: ctl.startedByName, at });
    }
    try {
      if (runs.length === 0) this.deps.db.kvDel(RESTART_RESUME_KEY);
      else {
        this.deps.db.kvSet(RESTART_RESUME_KEY, JSON.stringify(runs));
        log.info("running auto-runs noted for resume after restart", { runs: runs.map((r) => ({ projectId: r.projectId, itemType: r.itemType })) });
      }
    } catch (err) {
      log.warn("could not note running auto-runs for resume", { err: err instanceof Error ? err.message : String(err) });
    }
  }

  /** 启动对账里取一次（读完即删），只留结构完整、未过期（`RESTART_RESUME_MAX_AGE_MS`，与对话席重启续轮同一口径）的。 */
  private takeRestartResume(adoptedProjects: ReadonlySet<string>): void {
    let raw: string | null;
    try {
      raw = this.deps.db.kvGet(RESTART_RESUME_KEY);
      if (raw !== null) this.deps.db.kvDel(RESTART_RESUME_KEY);
    } catch {
      return;
    }
    if (raw === null) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      log.warn("auto-run restart resume record unreadable — skipped");
      return;
    }
    if (!Array.isArray(parsed)) return;
    const now = Date.now();
    for (const r of parsed as Array<Partial<RestartResumeRun>>) {
      if (typeof r?.projectId !== "string" || (r.itemType !== "feature" && r.itemType !== "bug") || typeof r.starterName !== "string" ||
          (r.starterId !== null && typeof r.starterId !== "string") || typeof r.at !== "number") continue;
      if (now - r.at > RESTART_RESUME_MAX_AGE_MS) {
        log.info("auto-run not resumed after restart: the restart took too long", { project: r.projectId, ageMs: now - r.at });
        continue;
      }
      this.restartResume.set(r.projectId, { ...(r as RestartResumeRun), deferred: adoptedProjects.has(r.projectId), announced: false });
    }
  }

  /** 重启续跑的第二半（studio.ts：第一次完整对账、引擎解锁之后）。接回的轮还在跑的项目（deferred）等 `settleAdoptedItems`。 */
  resumeAfterRestart(): void {
    for (const [projectId, r] of this.restartResume) {
      if (r.deferred) continue;
      this.restartResume.delete(projectId);
      this.resumeRun(r, r.announced ? null : "Auto-Run was interrupted by a server restart — resuming automatically.");
    }
  }

  /** 替点 run 的那个人再点一次（同一个 `start`：准入闸、分组、播报、语言 / root 归属都照人手按的走）。没东西可跑就不出声。 */
  private resumeRun(r: RestartResumeRun, announce: string | null): void {
    const record = this.deps.registry.get(r.projectId);
    if (!record) {
      log.info("auto-run not resumed after restart: the project is gone", { project: r.projectId });
      return;
    }
    if (this.isActive(r.projectId)) return; // 有人已经按了
    if (!this.deps.db.listQueue(r.projectId).some((item) => item.status === "pending" && item.type === r.itemType)) {
      log.info("auto-run not resumed after restart: no pending items", { project: r.projectId, itemType: r.itemType });
      return;
    }
    if (announce) this.say(r.projectId, announce, { tone: "warn", icon: "alert" });
    log.info("auto-run resumed after restart", { project: r.projectId, itemType: r.itemType });
    this.start(record, { id: r.starterId, name: r.starterName }, r.itemType);
  }

  /**
   * T104 · SIGINT/SIGTERM 关停：给每个在跑 run 落**恰好一条**终局行（`run end` +
   * `reason:"shutdown"` + 被杀时状态），同步 console 写——天然赶在 `shutdown complete`/
   * `process.exit` 之前。bugfind #4 的根因就是 shutdown 任务表没有 orchestrator 参与方：
   * run 终局单点耦合进程内 finalizeRun，idle-hold（item 间等待窗）被杀连一行痕迹都没有。
   *
   * 两形态判别用 **DB 谓词**（本 run 成员里有无 status=running 的行）——与 boot 侧
   * `reconcileOnBoot` 的孤儿判据同一口径：mid-item ⇒ 带 item/phase（组再带 group/members），
   * 下次 boot 照旧 requeue + warn；idle-hold ⇒ item/phase 显式 null + `idle:true`
   * （grouping/yielding 细分标记随行），下次 boot 照旧无孤儿无 warn。
   *
   * **只读 + 打标**：除 `shutdownLogged`（冻结后续收尾防双发/防抢 requeue）外零状态变更——
   * 不碰 DB、不广播；正常 done/failed 路径与 stop/pause 语义零改动。
   */
  logShutdown(): void {
    this.clearParkedRuns();
    // Service closure abandons completion notices, including executions paused under another type.
    this.completions.clear();
    // T196 · 这一批已经落过终局行的 item —— 下次 boot 的孤儿回收要靠它避开第二条
    //（「有且仅有一条」跨进程也得成立）。**这是本方法唯一的 DB 写**，而且只写日志去重凭证、
    // 不碰任何 item 状态：reconcileOnBoot 的 requeue 行为一格不变。写不进去（DB 已挂）就让
    // boot 照常补 —— 宁可重一条也不能丢配对，那一局的 run end 上有 `dbUnavailable` 可供分辨。
    const settledAtShutdown: string[] = [];
    for (const [projectId, ctl] of this.runs) {
      if (ctl.state !== "running" && ctl.state !== "stopping") continue;
      if (ctl.shutdownLogged || ctl.disposed) continue;
      ctl.shutdownLogged = true;
      // DB 读挂了也要落终局行，但**不伪造**（review #1）：rows=null 时身份回退内存态
      // （currentItemId/phase），计数显式 null，行上标 dbUnavailable——「读不到」与
      // 「确实空闲/零完成」在日志里必须分得开。
      let rows: QueueItem[] | null;
      try {
        rows = this.deps.db.listQueue(projectId).filter((it) => ctl.itemIds.includes(it.id));
      } catch {
        rows = null;
      }
      const runningIds = rows ? rows.filter((it) => it.status === "running").map((it) => it.id) : ctl.currentItemId ? [ctl.currentItemId] : [];
      const idle = runningIds.length === 0;
      // T196 · 关停时还在跑的成员各补**一条**配对终局行 —— 它们的 `item start` 悬着，
      // 而这个进程马上就没了。身份用内存态（只有死前拿得到）；末相位耗时不可比 ⇒ null。
      const grouped = ctl.currentGroupId && (ctl.currentItemIds?.length ?? 0) > 1;
      for (const id of runningIds) {
        logItemEnd(
          projectId,
          grouped ? { item: id, group: ctl.currentGroupId!, members: [...ctl.currentItemIds!] } : { item: id },
          "shutdown",
          Date.now() - (ctl.groupStartedAt ?? ctl.startedAt),
          ctl.phase ? { phase: ctl.phase, ms: null } : null,
          "Studio shut down while this item was running — the next boot requeues it as pending.",
          { attempt: ctl.attempts?.get(id), cause: "restart" }, // T208
        );
        settledAtShutdown.push(id);
      }
      logRunEndShutdown(
        projectId,
        ctl.itemIds,
        rows ? rows.filter((it) => it.status === "done").length : null,
        rows ? rows.filter((it) => it.status === "failed").length : null,
        Date.now() - ctl.startedAt,
        {
          item: idle ? null : (ctl.currentItemId ?? runningIds[0] ?? null),
          phase: idle ? null : (ctl.phase ?? null),
          idle,
          ...(idle ? {} : ctl.currentGroupId ? { group: ctl.currentGroupId } : {}),
          ...(!idle && ctl.currentItemIds && ctl.currentItemIds.length > 1 ? { members: [...ctl.currentItemIds] } : {}),
          ...(ctl.grouping ? { grouping: true } : {}),
          ...(ctl.yielding ? { yielding: true } : {}),
          ...(rows === null ? { dbUnavailable: true } : {}),
        },
      );
    }
    if (settledAtShutdown.length > 0) {
      try {
        this.deps.db.kvSet(SHUTDOWN_SETTLED_KEY, JSON.stringify(settledAtShutdown));
      } catch {
        /* 见方法头注：写不进去就让 boot 照常补，宁重勿丢 */
      }
    }
  }

  pause(projectId: string): void {
    const ctl = this.runs.get(projectId);
    if (!ctl || ctl.state !== "running") return;
    ctl.pauseRequested = true;
    // 人按的暂停会顶掉 parked：从此不再自己醒（parkedUntil 清空 ⇒ 界面也不再说"预计续跑"）
    this.clearParkTimer(ctl);
    ctl.parkedUntil = undefined;
    // paused held 队列可能让窗口无限等待；pause 先关窗，当前 group 仍按既有契约收完后落 paused。
    this.abortYield(ctl);
    const target = (ctl.currentItemIds?.length ?? 0) > 1 ? "work group" : "item";
    this.say(projectId, `Pause requested. Auto-Run will stop after the current ${target} finishes.`, { tone: "paused", icon: "pause" });
    this.deps.broadcastRun(projectId);
  }

  /** `origin`（T339）：谁、从哪条入口停的 —— `run.stop` / `task.stopAll` 帧的 `ctx.user.id`，挂到 run end 上（stop 请求本身不另起一行）。 */
  stop(record: ProjectRecord, origin: { by: string | null; via: "run.stop" | "task.stopAll" } = { by: null, via: "run.stop" }): void {
    const ctl = this.runs.get(record.id);
    if (!ctl || (ctl.state !== "running" && ctl.state !== "paused")) return;
    // T339 · 现场要在下面改状态之前拍：stop 之后 loop 会清当前 item / 退出等待窗，收尾时已看不出停在哪一步
    ctl.stopInfo ??= { ...origin, ...this.stopSceneOf(ctl) };
    this.closeCompletion(record.id, ctl);
    ctl.stopRequested = true;
    this.abortYield(ctl);
    this.clearParkTimer(ctl);
    ctl.parkedUntil = undefined;
    // paused 状态没有活着的 loop 收尾 —— 同步终局（review#1 major：否则永久卡 stopping）
    if (ctl.state === "paused") {
      ctl.state = "idle";
      ctl.currentItemId = undefined;
      ctl.currentItemIds = undefined;
      ctl.currentGroupId = undefined;
      ctl.phase = undefined;
      ctl.pauseRequested = false; // 同上（review #2）
      // stop = 放弃这一轮（review#1 major#5）：手动中断留在 pending 成员上的相位定格一并清掉
      // ——「stop 后重跑从头」是 finalizeRun/boot 对账早已成文的契约，这条同族路径不能例外。
      // 只清中断写下的那批；失败成员的定格是恢复按钮的续跑入口，原样保留。
      this.clearInterruptResumeMarks(record.id, ctl);
      this.deps.broadcastRun(record.id);
      this.deps.broadcastProjects();
      this.say(record.id, "Auto-Run stopped.", { tone: "danger", icon: "stop" });
      return;
    }
    ctl.state = "stopping";
    this.deps.broadcastRun(record.id);
    if (ctl.engineTurnInFlight) {
      // 立刻打断在跑的轮（runExclusive 抛 InterruptedError，loop 里收尾）
      this.deps.sessions.interrupt(record, "user");
      this.say(record.id, "Stopping Auto-Run and interrupting the current turn...", { tone: "danger", icon: "stop" });
    } else {
      // run 的轮还没真正起跑（busy 排队 / 组间空隙 / 让路窗）：**不打断** —— 此刻引擎道上
      // 跑着的是别人的 chat 轮（2026-08-18 busy 可点开始让这成为常态窗口），interrupt 会
      // 误杀它。排队中的 runExclusive 拿到道后经 aborted() 看见 stopRequested 自行放弃。
      this.say(record.id, "Stopping Auto-Run — the queued run will not start another turn. The chat turn currently on the engine lane is left untouched.", { tone: "danger", icon: "stop" });
    }
  }

  /** 见 `RunCtl.interruptMarkedItemIds`：stop 语义下清掉手动中断写的相位定格（仅 pending 成员）。 */
  private clearInterruptResumeMarks(projectId: string, ctl: RunCtl): void {
    const ids = ctl.interruptMarkedItemIds;
    ctl.interruptMarkedItemIds = undefined;
    if (!ids?.length || ctl.disposed) return;
    let touched = false;
    for (const id of ids) {
      const item = this.deps.db.getQueueItem(id);
      if (!item || item.status !== "pending" || item.resumePhase == null) continue;
      item.resumePhase = null;
      this.deps.db.updateQueueItem(item);
      touched = true;
    }
    if (touched) this.deps.broadcastQueue(projectId);
  }

  /** 项目删除：静默终止 loop（不写任何消息/队列，否则会污染同名重建项目）。
   *  保留（不删除）map 条目，让 say() 的 disposed 守卫仍能命中；下次 start() 会覆盖它。
   *  T339 · 在跑的 run 仍落**恰一条** run end（reason:"stopped"、via:"dispose"、`by` = 删项目的人）：只是一行日志，不碰消息与队列；
   *  从前 `disposed` 守卫把这一行整个吞掉，删项目停掉的 run 在默认通道里有始无终。
   *  item 中途删项目时 item end 不补（disposed 之后 loop 静默退出），所以这条 run end 会带 span 的 `openChildren:["autorun item"]` 标记。 */
  dispose(projectId: string, origin: { by: string | null } = { by: null }): void {
    this.clearParkedRuns(projectId);
    this.completions.delete(projectId);
    const ctl = this.runs.get(projectId);
    if (!ctl) return;
    if (ctl.state === "running" || ctl.state === "stopping") {
      ctl.stopInfo ??= { by: origin.by, via: "dispose", ...this.stopSceneOf(ctl) };
      this.settleActivePreRun(ctl);
      this.emitRunEnd(projectId, ctl, "stopped");
    }
    ctl.disposed = true;
    ctl.stopRequested = true;
    this.abortYield(ctl);
    this.clearParkTimer(ctl);
    ctl.parkedUntil = undefined;
    ctl.state = "idle";
  }

  /** 同步关窗并唤醒 drain 等待；调用方自己决定是否广播（dispose 刻意不广播）。 */
  private abortYield(ctl: RunCtl): void {
    ctl.yielding = false;
    ctl.yieldAbort?.abort();
    ctl.yieldAbort = undefined;
    // T87 · stop/pause/dispose 三条路都经过这里，所以在跑的 verify 子进程也在这一处被打断。
    ctl.verifyAbort?.abort();
    ctl.verifyAbort = undefined;
    // T320 · 宿主闸管线与 Verify 并行起跑、各持一把句柄：同一处一起打断，stop 不会只杀到一半
    ctl.hostGateAbort?.abort();
    ctl.hostGateAbort = undefined;
  }

  // ── 主循环 ─────────────────────────────────────────────────────────────

  private async loop(record: ProjectRecord, ctl: RunCtl): Promise<void> {
    const projectId = record.id;
    // 「busy 时排队开始」的助手侧（2026-08-18 bugfix，Ethan 实测）：ChatAssistant 聊天轮
    // 不占引擎锁，runExclusive 排队等不到它 —— 不等的话，分组轮/首相位轮会在聊天轮
    // 进行中直接插进对话。任何引擎轮（含 prepareGroups 的分组轮）之前先等聊天收尾；
    // 期间 stop/pause 照常响应。run 已 active ⇒ 新到的 @ 会被 tryHold 持有、不再起新轮，
    // 所以这个等待只等**在途 + 起跑窗**里的，不会被后续消息无限顺延。
    // 2026-09-23 · 两段各自计时：09-22 run start → 首条 item start 之间 11m50s 一行日志都没有，读不出时间花在哪
    const idleT0 = Date.now();
    ctl.idleWaitStartedAt = idleT0;
    ctl.waitingAssistantIdle = true;
    try {
      await this.waitForAssistantIdle(projectId, ctl);
    } finally {
      ctl.waitingAssistantIdle = false;
    }
    const idleWaitMs = Date.now() - idleT0;
    ctl.preRun = { idleWaitMs }; // T339 · 先存下：分组之前就被停时 run end 也带得出这一段
    if (ctl.disposed) return;
    if (ctl.stopRequested) {
      this.finalizeRun(projectId, ctl, "stopped");
      return;
    }
    if (ctl.pauseRequested) {
      ctl.state = "paused";
      ctl.pauseRequested = false;
      this.emitRunEnd(projectId, ctl, "paused_by_request"); // grade#1 R2 · paused 也是一种"没做完"
      this.say(projectId, "Auto-Run paused. Use Continue or start the run again to resume.", { tone: "paused", icon: "pause" });
      this.deps.broadcastRun(projectId);
      this.deps.broadcastProjects();
      return;
    }
    const groupT0 = Date.now();
    ctl.groupingStartedAt = groupT0;
    const grouped = await this.prepareGroups(record, ctl);
    ctl.preRun = { idleWaitMs, groupingMs: Date.now() - groupT0 };
    if (!grouped) {
      // stop/dispose 走完整收尾；其余拒绝路径已落 paused —— 状态一格不动，但**终局行照补**
      // （grade#1 R2：分组这一步就没过时，从前一个字都没有，读日志的人只看得到一条 run start）。
      if (ctl.disposed) return;
      if (ctl.state !== "paused") this.finalizeRun(projectId, ctl, "stopped");
      else this.emitRunEnd(projectId, ctl, "grouping_refused");
      return;
    }
    // T196 · 出口自己报名。默认 "stopped"：循环里除了「没有下一组」那一支，其余 break 全是 stop。
    let exit: RunExitReason = "stopped";
    for (;;) {
      if (ctl.disposed) return; // 项目已删：立即退出，不写任何收尾
      // T104 · 关停终局已发 ⇒ 收尾冻结：进程将死，循环不再推进（不起下一组、不改任何项的状态），finalizeRun 同样冻结
      if (ctl.shutdownLogged) break;
      if (ctl.stopRequested) break;
      if (ctl.pauseRequested) {
        ctl.state = "paused";
        // **请求已被解析，标记就该落下**：状态到了 `paused`，它不再"未决"。
        // 留着的话，脉冲判据就得靠 `state !== "paused"` 这种间接说法去回避它 ——
        // 那是让判据去绕开一个本该归零的事实。
        ctl.pauseRequested = false;
        this.emitRunEnd(projectId, ctl, "paused_by_request"); // 同上：手动 interrupt 转的暂停也走这里
        this.say(projectId, "Auto-Run paused. Use Continue or start the run again to resume.", { tone: "paused", icon: "pause" });
        this.deps.broadcastRun(projectId);
        this.deps.broadcastProjects();
        return;
      }
      const group = this.nextGroup(projectId, ctl);
      if (!group) {
        // 「跑完了」与「一个组都没排上」在这里分家 —— 从前两者打出逐字相同的 run end
        // （09:23:08 那个只有两行的 run 就是后者，而日志读不出来）。
        exit = ctl.groupsRun > 0 ? "completed" : "no_runnable_items";
        const totals = this.runStateOf(projectId).totals;
        const itemLabel = ctl.itemType === "bug" ? "Bug" : "Feature";
        const summary = `${itemLabel} run finished: ${totals.done} completed${totals.failed ? `, ${totals.failed} failed` : ""}.`;
        this.say(projectId, summary, { tone: totals.failed ? "warn" : "success", icon: "flag" });
        // The completion notification is gated/deduplicated by final settlement below.
        break;
      }
      // 台账收编：晚到的成员此刻才进 itemIds（totals 的 done/failed 分子、收尾/关停统计都以它为准）
      for (const id of group.itemIds) if (!ctl.itemIds.includes(id)) ctl.itemIds.push(id);
      for (const id of group.itemIds) ctl.completion?.items.set(id, null);
      const groupsBefore = ctl.groupsRun;
      const ok = await this.runGroup(record, ctl, group);
      if (ctl.completion && ctl.groupsRun > groupsBefore) ctl.completion.processed = true;
      this.captureCompletion(ctl, group.itemIds.flatMap(id => this.deps.db.getQueueItem(id) ?? []));
      ctl.currentItemId = undefined;
      ctl.currentItemIds = undefined;
      ctl.currentGroupId = undefined;
      ctl.phase = undefined;
      if (ctl.disposed) return;
      if (ctl.shutdownLogged) break; // T104 冻结：关停中断的组不算失败、不转暂停、不播报
      if (ctl.stopRequested) break;
      if (ctl.retryAfterMs !== undefined) {
        // 2026-09-03 · 瞬时失败自动重试：成员已回 pending + 相位定格（scheduleAutoRetry），此刻不是
        // 一次失败——**不计入 consecutiveFailures、不开组边界让路窗**（组还没到终态，T105 裁定 B），
        // 只在这里退避等待，然后回到 loop 顶部：nextGroup 把同一组再挑起来、runGroup 按定格相位续。
        // 等待期间 stop/pause/dispose 照常落地（下面三条判断与 loop 顶部同形）。
        const waitMs = ctl.retryAfterMs;
        ctl.retryAfterMs = undefined;
        await this.waitForRetry(ctl, waitMs);
        if (ctl.disposed) return;
        if (ctl.stopRequested) break;
        continue;
      }
      if (ok) {
        ctl.consecutiveFailures = 0;
      } else {
        ctl.consecutiveFailures += 1;
        if (ctl.consecutiveFailures >= 2) {
          ctl.state = "paused";
          ctl.pauseRequested = false; // 已经暂停了，未决的那次 pause 请求就此被吸收（review #2）
          this.emitRunEnd(projectId, ctl, "paused_after_failures"); // grade#1 R2 · 点名没轮到的那些 item
          const failureNoun = (ctl.groups?.some((group) => group.itemIds.length > 1)) ? "work-group failures" : "failures";
          this.say(projectId, `Auto-Run paused after 2 consecutive ${failureNoun}. Check the environment or task descriptions before continuing.`, {
            tone: "warn",
            icon: "alert",
          });
          this.deps.notify?.(projectId, { body: "Auto-Run paused: two consecutive failures — needs your attention.", tab: "control" });
          this.deps.broadcastRun(projectId);
          this.deps.broadcastProjects();
          return;
        }
      }
      // T105 · **组边界让路窗——运行中唯一的 held 放行点**（Ethan 2026-08-15 裁定 B，
      // rubric qmsu16z0je98GAUvDDC2vHRbl R1）：当前组全员终态已落、下一组首轮未起，
      // 在这里排空两条聊天路由的完整 held FIFO（含 cron 与窗中新到，一批一轮：连着的几条人话合成一轮，定时指令各自一轮）。
      // 只在**还有下一组要跑**时开窗——最后一组收尾走既有 run 收尾补投（onRunSettled），
      // 物化帧保持在 run 终局帧之后，held-run-gate/queued-light 的既有顺序断言不改判。
      // pauseRequested 时 yieldToHeld 自身直接放行不开窗：边界即将落 paused，
      // 由 paused 落定后的 onRunSettled 补投（与失败转 paused 同一条投递路）。
      const hasNextGroup = this.nextGroup(projectId, ctl) !== null;
      if (hasNextGroup) {
        await this.yieldToHeld(record, ctl);
        if (ctl.disposed) return;
        if (ctl.stopRequested) break;
      }
    }
    // stop / 完成 收尾
    this.finalizeRun(projectId, ctl, exit);
  }

  /**
   * 下一件活：**每轮重读现场**（2026-08-26 Meng 拍板）。当前 pending 列表按 orderIdx 取
   * 头一项 —— 它在分组计划里且全组成员仍 pending 就整组走计划；否则（晚到的 item、
   * 组员已被单独处理过、计划根本没有它）就作为 singleton 单独跑。
   * 这样：晚加的 item 一定会被跑到（列表不空循环不停）；顺序随时可调（每轮重新排序）；
   * 除了正在跑的那几条，其余 item 的顺序/内容调整都只影响"下一轮选谁"，不炸掉本轮。
   */
  private nextGroup(projectId: string, ctl: RunCtl): AutoRunGroup | null {
    const pending = this.deps.db.listQueue(projectId)
      .filter((i) => i.status === "pending" && i.type === ctl.itemType)
      .sort((a, b) => a.orderIdx - b.orderIdx || a.createdAt - b.createdAt);
    const head = pending[0];
    if (!head) return null;
    const planned = ctl.groups?.find((g) => g.itemIds.includes(head.id));
    if (planned && planned.itemIds.every((id) => this.deps.db.getQueueItem(id)?.status === "pending")) return planned;
    return singletonGroups([head])[0] ?? null;
  }

  /**
   * 冻结快照之后、任何 phase 之前完成分组。多项才询问模型；singleton 不额外起轮，保持
   *  原有单项流水线成本。模型输出必须通过 run-groups 的精确分区合同；回答的解析/schema/
   *  evidence/语义错误整批 fail-safe 为 singleton，并把原因与最终结论同时写入 chat + 每名
   *  成员 runLog。引擎轮自身失败仍暂停，不把基础设施故障伪装成一次有效分组。
   */
  private async prepareGroups(record: ProjectRecord, ctl: RunCtl): Promise<boolean> {
    // 活水语义（2026-08-26）：分组只对"此刻还 pending 的成员"做——期间被删/被完成的直接
    // 出列，**不再**因为快照缺员整个 run 拒跑（选件已经不是快照，凭什么分组还按快照翻脸）。
    const snapshot = ctl.itemIds
      .map((id) => this.deps.db.getQueueItem(id))
      .filter((item): item is QueueItem => !!item && item.status === "pending")
      .sort((a, b) => a.orderIdx - b.orderIdx || a.createdAt - b.createdAt);
    if (snapshot.length === 0) return true; // 没得分（都被处理/删掉了）——loop 自己会按现场收尾

    let groups: AutoRunGroup[];
    let reuseNote = "";
    let fallbackNote = "";
    const restored = await restoreGroupingPlan(snapshot, record.path);
    if (restored) {
      groups = restored;
      reuseNote = "reused the last complete audited partition after pause/stop/restart";
    } else if (snapshot.length === 1) {
      groups = singletonGroups(snapshot);
    } else {
      const pauseAfterTurnFailure = (err: unknown, rollback: () => void): false => {
        rollback();
        if (err instanceof InterruptedError) {
          // T104 同一条纪律（bugfind #1，audit @ a031ee06）：关停终局已发（shutdownLogged）⇒ 收尾冻结。关停的 cancel 把占道的聊天轮
          // 收掉、等道的分组轮随即因 shuttingDown 抛 Interrupted —— 这里若转 paused + broadcastRun，studio 会按「run 落定」kick 提及
          // 路由的 drain，而关停后的 drain 起不了轮 ⇒ 进程退不出（10-09 两天 100% CPU 的孤儿）。进程将死，状态一格不动。
          if (ctl.stopRequested || ctl.disposed || ctl.shutdownLogged) return false;
          ctl.pauseRequested = true;
        } else {
          const detail = String(err instanceof Error ? err.message : err).replace(/\s+/g, " ").slice(0, 240);
          this.say(record.id, `Auto-Run grouping rejected before any phase: ${detail}. Fix the grouping environment and start the run again.`, { tone: "danger", icon: "alert" });
        }
        ctl.grouping = false;
        ctl.state = "paused";
        ctl.pauseRequested = false;
        this.deps.broadcastRun(record.id);
        this.deps.broadcastProjects();
        return false;
      };
      const fallbackToSingletons = (err: unknown): AutoRunGroup[] => {
        const detail = String(err instanceof Error ? err.message : err).replace(/\s+/g, " ").slice(0, 240);
        fallbackNote = `invalid model plan rejected: ${detail}`;
        this.say(
          record.id,
          `Auto-Run grouping proposal rejected before any phase: ${detail}. Continuing this run safely as ${snapshot.length} singleton work group${snapshot.length === 1 ? "" : "s"}.`,
          { tone: "warn", icon: "alert" },
        );
        return singletonGroups(snapshot);
      };
      const ambient = this.withAmbientChat(record.id, `${buildRegroupPrompt(ctl.itemType, snapshot)}\n\n${this.clockLineOf(ctl, snapshot)}`);
      let text: string;
      try {
        text = await this.deps.sessions.runExclusive(record, ambient.prompt, {
          aborted: () => ctl.stopRequested,
          attribution: { origin: "autorun", label: `Grouping ${snapshot.length} ${ctl.itemType} items` },
          // 与 phaseTurn 同一盏灯：分组轮真起跑后 stop() 才可 interrupt；排队等锁时不打断别人的 chat 轮
          onTurnStarted: () => {
            ctl.engineTurnInFlight = true;
          },
        });
        // T105 · 分组轮出口不让路：分组属于"还没轮到任何 pending 消息"的组内前置工作，
        // 首个放行点是第一组完整终态后的组边界（rubric R1 的 S1 哨兵钉的就是这个间隙）。
      } catch (err) {
        return pauseAfterTurnFailure(err, ambient.rollback);
      } finally {
        ctl.engineTurnInFlight = false;
      }
      // T225 · 双合同：分组轮的提示词要的是**打散重组**（AUTORUN_REGROUP，新条目替换旧条目）；
      // 旧的分区形式（AUTORUN_GROUPS，item 原封不动、只定谁一起跑）宿主照旧接受 —— 重启恢复
      // 走的就是它，四支既有冒烟也靠它。两种都解析失败 ⇒ 原条目 singleton 的既有 fail-safe。
      let regroup: RegroupPlan | null = null;
      groups = [];
      try {
        if (hasRegroupMarker(text)) regroup = await parseRegroupPlan(text, snapshot, record.path);
        else groups = await parseGroupingPlan(text, snapshot, record.path);
      } catch (err) {
        groups = fallbackToSingletons(err);
      }
      if (regroup && !fallbackNote) {
        if (regroup.identity) {
          // 拍板④：一一对应就不换 —— 原条目原样继续，只在审计里记一句。
          groups = applyGroupingVerification("", singletonGroups(snapshot));
          reuseNote = "regroup=identity (every item already one work unit; originals kept)";
        } else {
          let verificationText: string;
          try {
            verificationText = await this.deps.sessions.runExclusive(record, buildRegroupVerificationPrompt(ctl.itemType, snapshot, regroup), {
              aborted: () => ctl.stopRequested,
              attribution: { origin: "autorun", label: `Verify regrouping of ${snapshot.length} ${ctl.itemType} items` },
              onTurnStarted: () => {
                ctl.engineTurnInFlight = true;
              },
            });
          } catch (err) {
            return pauseAfterTurnFailure(err, ambient.rollback);
          } finally {
            ctl.engineTurnInFlight = false;
          }
          try {
            regroup = applyRegroupVerification(verificationText, regroup);
          } catch (err) {
            regroup = null;
            groups = fallbackToSingletons(err);
          }
          if (regroup) {
            const created = this.applyRegroup(record, ctl, snapshot, regroup);
            groups = applyGroupingVerification("", singletonGroups(created));
            reuseNote = `regroup=replaced ${snapshot.length} → ${created.length} (originals archived)`;
          }
        }
      } else if (!regroup && !fallbackNote && groups.some((group) => group.itemIds.length > 1)) {
        let verificationText: string;
        try {
          verificationText = await this.deps.sessions.runExclusive(record, buildGroupingVerificationPrompt(ctl.itemType, snapshot, groups), {
            aborted: () => ctl.stopRequested,
            attribution: { origin: "autorun", label: `Verify grouping of ${snapshot.length} ${ctl.itemType} items` },
            onTurnStarted: () => {
              ctl.engineTurnInFlight = true;
            },
          });
          // T105 · 同上：分组核验轮出口也不让路。
        } catch (err) {
          return pauseAfterTurnFailure(err, ambient.rollback);
        } finally {
          ctl.engineTurnInFlight = false;
        }
        try {
          groups = applyGroupingVerification(verificationText, groups);
        } catch (err) {
          groups = fallbackToSingletons(err);
        }
      } else if (!regroup && !fallbackNote) {
        groups = applyGroupingVerification("", groups);
      }
    }

    ctl.groups = groups;
    // 活水语义：itemIds 不再被计划/旧快照收窄 —— 它只是台账，loop 每排上一件就收编一件。
    ctl.grouping = false;
    const selectedIds = groups.flatMap((group) => group.itemIds);
    const at = Date.now();
    for (const group of groups) {
      const context = fallbackNote
        ? `Grouping fallback=${fallbackNote} · `
        : reuseNote ? `Grouping resume=${reuseNote} · ` : "";
      const audit = `${context}${groupingAuditLine(group, selectedIds)}`;
      for (const itemId of group.itemIds) {
        const item = this.deps.db.getQueueItem(itemId);
        if (!item) continue;
        item.runLog = [...item.runLog, { at, phase: "note", summary: audit }];
        this.deps.db.updateQueueItem(item);
      }
    }
    this.deps.broadcastQueue(record.id);
    this.deps.broadcastRun(record.id);
    const lines = groups.map((group, i) => `${i + 1}. ${groupingAuditLine(group, selectedIds)}`).join("\n");
    this.say(
      record.id,
      `Auto-Run grouping complete: ${selectedIds.length} selected item${selectedIds.length === 1 ? "" : "s"} → ${groups.length} work group${groups.length === 1 ? "" : "s"}.${fallbackNote ? ` Safe singleton fallback: ${fallbackNote}.` : reuseNote ? ` ${reuseNote}.` : ""}\n${lines}`,
      { tone: "info", icon: "queue" },
    );
    return true;
  }

  /** run 终局收尾（正常结束 / stop / loop 崩溃共用）：状态归 idle + 还原 running 项为
   *  pending（可重跑）+ 三广播。disposed（项目已删）只归位内存态，不碰库不广播。 */
  private finalizeRun(projectId: string, ctl: RunCtl, exit: RunExitReason): void {
    if (this.runs.get(projectId) !== ctl) return;
    // T104 · 关停终局已发 ⇒ 收尾冻结：进程将死，这里只归位内存态。不发第二条终局、
    // 不 requeue（把孤儿 running 留给下次 boot 的 reconcileOnBoot——它的 warn 语义不变）、
    // 不广播（连接正被 hub.shutdown 收走）。
    if (ctl.shutdownLogged) {
      this.closeCompletion(projectId, ctl);
      ctl.state = "idle";
      return;
    }
    this.abortYield(ctl);
    this.clearParkTimer(ctl);
    ctl.parkedUntil = undefined;
    ctl.state = "idle";
    ctl.currentItemId = undefined;
    ctl.currentItemIds = undefined;
    ctl.currentGroupId = undefined;
    ctl.grouping = false;
    ctl.phase = undefined;
    ctl.pauseRequested = false; // 这一轮结束了，任何未决的 pause 都不再未决（review #2）
    if (ctl.disposed) return; // 项目已删：不碰库、不广播，也就无从统计计数
    const recoveredAt = Date.now();
    // T88 · run 结束埋点：完成/失败计数与总耗时。只读队列做统计，不改任何状态。
    {
      const rows = this.deps.db.listQueue(projectId).filter((it) => ctl.itemIds.includes(it.id));
      // T196 · **先给每个还在 running 的成员一条配对终局行**，再打 run end。它们的 `item start`
      // 悬在那里，而下面那段 requeue 是"下一次"的事 —— 这一次的收场得自己说清楚。
      // `result` 用 `stopped` 而不是 `failed`：把用户主动停止记成失败会污染失败率与告警，
      // 比不写更糟（正是当年没写的原因，见 run-telemetry 的 ItemEndResult 注释）。
      const stoppedReason = exit === "loop_error"
        ? "Auto-Run loop ended unexpectedly before this item finished — requeued as pending."
        : "Auto-Run stopped before this item finished — requeued as pending.";
      for (const it of rows) {
        if (it.status !== "running") continue;
        // review#1 [minor] · 身份取**真正开跑的那个**（`ctl.executed`，与 `logItemStart` 同源），
        // 不从 `ctl.groups` 反推 —— nextGroup 的 singleton 回落不改写计划，反推会让终局行
        // 挂上原计划的组与不在场的成员，开工行与收尾行说的就不是同一件事了。
        const exec = ctl.executed && ctl.executed.members.includes(it.id) ? ctl.executed : null;
        logItemEnd(
          projectId,
          exec && exec.members.length > 1 ? { item: it.id, group: exec.group, members: [...exec.members] } : { item: it.id },
          "stopped",
          recoveredAt - (ctl.groupStartedAt ?? ctl.startedAt),
          it.phase ? { phase: it.phase, ms: null } : null, // 末相位耗时不可比（半途被打断），身份照实带
          stoppedReason,
          { attempt: ctl.attempts?.get(it.id), cause: exit === "loop_error" ? "loop_error" : "run_stop" }, // T208
        );
      }
      // 未处理项 = 台账里既没 done 也没 failed 的（含运行中被打断的、根本没排上的、以及中途被删的）。
      const unprocessed = ctl.itemIds.filter((id) => {
        const row = rows.find((it) => it.id === id);
        return !row || (row.status !== "done" && row.status !== "failed");
      });
      this.emitRunEnd(projectId, ctl, exit, rows, unprocessed);
    }
    for (const it of this.deps.db.listQueue(projectId)) {
      if (it.status === "running" && ctl.itemIds.includes(it.id)) {
        const wasPhase = it.phase ?? "?";
        it.status = "pending";
        // 同 reconcileOnBoot：stop/loop 崩溃 requeue 走"整组从头重试"的既有契约，
        // 不写 resumePhase —— 相位续跑只给失败恢复与手动中断两条路（2026-08-18 拍板范围）。
        it.phase = null;
        it.runLog = [...it.runLog, { at: recoveredAt, phase: "note", summary: `Auto-Run loop ended unexpectedly (was at ${wasPhase}) — requeued as pending for the complete group to retry.` }];
        this.deps.db.updateQueueItem(it);
      }
    }
    // stop 竞态窗（中断转暂停的同拍里用户点了 stop ⇒ 不经 paused 分支、直接走这里收尾）：
    // 中断写下的相位定格同样按「stop 后从头」契约清掉；失败成员的定格不受影响。
    this.clearInterruptResumeMarks(projectId, ctl);
    this.deps.broadcastQueue(projectId);
    this.deps.broadcastRun(projectId);
    this.deps.broadcastProjects();
    this.finishCompletion(projectId, ctl, exit);
  }

  /**
   * **"本轮到此为止、定格相位待续跑"的 item 终局行**（T196 grade#1；出口收一处 = review#1 [major]）。
   * 手动 `chat.interrupt` 与额度耗尽自愈是同一形状：成员回 pending + 写 `resumePhase`，
   * 与 `stopped`（放弃这一轮、从头重跑）不是一回事。
   *
   * **认关停冻结**：`logShutdown` 已经给这一批落过 `shutdown` 终局行，随后引擎收摊抛出的
   * `InterruptedError` 不许再补第二条 —— "有且仅有一条"在关停这条路上同样成立。
   */
  private settleInterrupted(projectId: string, ctl: RunCtl, items: QueueItem[], phase: RunPhase, reason: string, groupId?: string, cause: "interrupt" | "auto_retry" = "interrupt"): void {
    if (ctl.shutdownLogged || ctl.disposed) return;
    const group = groupId ?? ctl.currentGroupId;
    for (const item of items) {
      logItemEnd(
        projectId,
        items.length > 1 && group ? { item: item.id, group, members: items.map((it) => it.id) } : { item: item.id },
        "interrupted",
        ctl.groupStartedAt ? Date.now() - ctl.groupStartedAt : 0,
        { phase, ms: null },
        reason,
        { attempt: ctl.attempts?.get(item.id), cause }, // T208；2026-09-03 加 auto_retry 归因
      );
    }
  }

  /**
   * 2026-09-03 · 瞬时失败自动重试的落点（与额度自愈 / 手动中断同一形状：成员回 pending + 相位定格，
   * **不判 failed**）。返回 `"scheduled"` = 已安排（调用方返 null，loop 在 `retryAfterMs` 后再挑同一组）；
   * `"exhausted"` = 这批成员在本相位的连击已到上限，调用方走 failGroup 原语义。
   * 上限按**同一相位连续**算：相位轮成功即清零（phaseTurn 成功路），所以一条跑四个相位的 item
   * 每个相位各有 AUTO_RETRY_MAX 次机会——而不是整条 item 共享一个小配额被前相位吃光。
   */
  private scheduleAutoRetry(
    projectId: string,
    ctl: RunCtl,
    items: QueueItem[],
    group: AutoRunGroup,
    phase: RunPhase,
    verdict: RunFailureVerdict,
    msg: string,
    turnId: string,
    exit: { code: unknown; signal: unknown; exitKind: string; incident?: string; nth?: number } | null = null,
  ): "scheduled" | "exhausted" {
    const retries = ctl.autoRetries ?? (ctl.autoRetries = new Map<string, number>());
    const attempt = Math.max(0, ...items.map((item) => retries.get(item.id) ?? 0)) + 1;
    const schedule = this.deps.autoRetryBackoffMs ?? AUTO_RETRY_BACKOFF_MS;
    const max = Math.min(AUTO_RETRY_MAX, schedule.length) || AUTO_RETRY_MAX;
    if (attempt > max) return "exhausted";
    const waitMs = autoRetryDelayMs(attempt, schedule);
    const at = Date.now();
    const note = `${verdict.label[0]!.toUpperCase()}${verdict.label.slice(1)} during ${PHASE_LABEL[phase]} — automatic retry ${attempt}/${max} from this phase in ${formatWait(waitMs)} (earlier phases are kept, nothing restarts from scratch): ${redactForLog(msg, 240)}`;
    for (const item of items) {
      retries.set(item.id, attempt);
      item.status = "pending";
      item.phase = null;
      item.resumePhase = phase; // 相位定格：退避后从这一相位续，不从头
      item.runLog = [...item.runLog, { at, phase: "note", summary: note }];
      this.deps.db.updateQueueItem(item);
    }
    // 成员离开 running 必须有终局行（T196 R1 同族）：interrupted + cause=auto_retry，与 start 行配对。
    this.settleInterrupted(projectId, ctl, items, phase, note, group.id, "auto_retry");
    ctl.retryAfterMs = waitMs;
    const workLabel = items.length === 1 ? `"${items[0]!.title}"` : `${items.length}-item group [${items.map((item) => item.id).join(", ")}]`;
    this.say(
      projectId,
      `${workLabel}: ${verdict.label} during ${PHASE_LABEL[phase]} — retrying automatically (${attempt}/${max}) in ${formatWait(waitMs)}, resuming from this phase.`,
      { tone: "warn", icon: "refresh" },
      turnId || undefined,
    );
    // 2026-09-23 · reason 取**开头**（与 runLog note 同口径）：从前 `slice(-300)` 取尾，err 通道里只剩一段 stdout JSON 碎片，
    // 看不到 "CLI exited mid-turn"、code/signal、incident 号；尾巴单独进 `tail`，进程退出事实结构化进 `exit`。
    const { head, tail } = splitFailureMessage(msg);
    log.warn("auto-run transient failure — automatic retry scheduled", {
      project: projectId,
      items: items.map((item) => item.id),
      group: items.length > 1 ? group.id : undefined,
      phase,
      attempt,
      max,
      waitMs,
      kind: verdict.kind,
      reason: redactForLog(head, 300),
      ...(tail ? { tail: redactTailForLog(tail, 300) } : {}),
      ...(exit ? { exit } : {}),
    });
    this.deps.broadcastQueue(projectId);
    this.deps.broadcastRun(projectId);
    return "scheduled";
  }

  /** 退避等待：250ms 一拍轮询 stop/pause/dispose（与 waitForAssistantIdle 同款；事件化要多开三个钩子，
   *  这里一次 run 最多等几分钟，代价可忽略）。任一落下立即返回，由 loop 按各自语义收尾。 */
  private async waitForRetry(ctl: RunCtl, waitMs: number): Promise<void> {
    const until = Date.now() + Math.max(0, waitMs);
    while (!ctl.disposed && !ctl.stopRequested && !ctl.pauseRequested) {
      const left = until - Date.now();
      if (left <= 0) return;
      await new Promise<void>((resolve) => setTimeout(resolve, Math.min(250, left)));
    }
  }

  /**
   * **run 终局行的唯一出口**（T196 grade#1）。`finalizeRun` 与三条 **paused 出口**共用它 ——
   * 计数/未处理项的算法只此一份，且"一个 run start 对一条 run end"由 `runEndLogged` 兜住。
   * 只打日志：不碰状态、不 requeue（paused 出口尤其不能，那会改掉重入行为）。
   */
  private emitRunEnd(projectId: string, ctl: RunCtl, reason: RunExitReason, rows?: QueueItem[], unprocessed?: string[]): void {
    // review#1 [major] · **关停冻结也管这里**：`logShutdown` 是 shutdown 任务表的第一个，
    // 随后 `engine-sessions` 收摊会给在途轮抛 `InterruptedError`（`project-session.ts` 的
    // `shuttingDown` 分支）—— 那一路会把 loop 推到"转暂停"的出口。若不认冻结，一次关停就会
    // 落两条 run end（`shutdown` + `paused_by_request`），把关停误报成人手中断。
    if (ctl.disposed || ctl.runEndLogged || ctl.shutdownLogged) return;
    let list = rows;
    if (!list) {
      try {
        list = this.deps.db.listQueue(projectId).filter((it) => ctl.itemIds.includes(it.id));
      } catch {
        return; // DB 读不到就不伪造计数（与关停那条的 dbUnavailable 同一条纪律）
      }
    }
    const pending = unprocessed ?? ctl.itemIds.filter((id) => {
      const row = list.find((it) => it.id === id);
      return !row || (row.status !== "done" && row.status !== "failed");
    });
    // grade#2 · **`completed` 只留给真的全处理完的那一次**。跑过几组之后，剩下的成员被删/被归档/
    // 被别处处理掉，`nextGroup()` 同样返回 null —— 但那不是"跑完了"，它与"一个组都没排上"是同一件事
    // 的两个极端（都是"没有可跑的了"，只是发生在不同时点）。行里已经点名了剩下谁，reason 不能反过来
    // 说这一趟做完了 —— 那比不说更糟：读的人会停在这一行不再往下查。
    const settled = reason === "completed" && pending.length > 0 ? "no_runnable_items" : reason;
    ctl.runEndLogged = true;
    logRunEnd(
      projectId,
      ctl.itemIds,
      list.filter((it) => it.status === "done").length,
      list.filter((it) => it.status === "failed").length,
      Date.now() - ctl.startedAt,
      { reason: settled, unprocessed: pending, ...(settled === "stopped" ? { stop: this.stopExitOf(ctl) } : {}) },
    );
  }

  /** T339 · stop 请求那一刻的现场：等聊天轮空闲 / 分组 / 让路 / item 中 / 都不是（组间停放）。 */
  private stopSceneOf(ctl: RunCtl): Pick<RunStopInfo, "at" | "item" | "phase" | "group" | "members"> {
    if (ctl.waitingAssistantIdle) return { at: "assistant_idle_wait" };
    if (ctl.grouping) return { at: "grouping" };
    if (ctl.yielding) return { at: "yielding" };
    const item = ctl.currentItemId ?? ctl.currentItemIds?.[0];
    if (!item) return { at: "idle_hold" };
    return {
      at: "mid_item",
      item,
      phase: ctl.phase ?? null,
      ...(ctl.currentGroupId ? { group: ctl.currentGroupId } : {}),
      ...(ctl.currentItemIds && ctl.currentItemIds.length > 1 ? { members: [...ctl.currentItemIds] } : {}),
    };
  }

  /** T339 review #1 · dispose 是同步收尾，不等 loop 走完当前这一段：等聊天轮 / 分组还在进行时，把进行到此刻的那一段补进
   *  `ctl.preRun`（与 loop 在那一段结束时写的是同一个量：段开始时刻 → 此刻），首条 item start 之前删项目的 run end 才带得出它。
   *  stop 不走这里 —— loop 会在这一段结束时自己写下实际时长再收尾。 */
  private settleActivePreRun(ctl: RunCtl): void {
    const now = Date.now();
    if (ctl.waitingAssistantIdle && ctl.idleWaitStartedAt !== undefined) {
      ctl.preRun = { idleWaitMs: now - ctl.idleWaitStartedAt };
    } else if (ctl.grouping && ctl.preRun && ctl.preRun.groupingMs === undefined && ctl.groupingStartedAt !== undefined) {
      ctl.preRun = { ...ctl.preRun, groupingMs: now - ctl.groupingStartedAt };
    }
  }

  /** T339 · run end（reason:"stopped"）的停止字段：请求那一刻的现场 + 首条 item start 之前的等待（`ctl.preRun` 还在 = 首条没开跑）。
   *  没经过 `stop()` / `dispose()` 的 stopped 出口（防御）记 by:null，现场按收尾时取。 */
  private stopExitOf(ctl: RunCtl): RunStopInfo {
    const base = ctl.stopInfo ?? { by: null, via: "run.stop" as const, ...this.stopSceneOf(ctl) };
    return {
      ...base,
      ...(ctl.preRun ? { idleWaitMs: ctl.preRun.idleWaitMs, ...(ctl.preRun.groupingMs !== undefined ? { groupingMs: ctl.preRun.groupingMs } : {}) } : {}),
    };
  }

  /**
   * T225 · 打散重组落地（拍板②③）：按核验过的计划**新建**条目（`source:"grouped"`，提交者/语言沿用
   * 各自 leader 来源，orderIdx = 来源最小序 + 计划内位次，正文尾行记来源指针，runLog 首条是重组审计），
   * 把来源条目**归档**并记「已整合进 <新 id>」，再把 run 台账里的旧 id 换成新 id。返回新条目（已按
   * 执行序排好），调用方把它们当 singleton 计划继续跑 —— 每条新条目都是完整作业单元，不再有多成员组。
   */
  private applyRegroup(record: ProjectRecord, ctl: RunCtl, snapshot: readonly QueueItem[], plan: RegroupPlan): QueueItem[] {
    const at = Date.now();
    const batch = `regroup-${at.toString(36)}`;
    const byId = new Map(snapshot.map((item) => [item.id, item]));
    const created: QueueItem[] = [];
    const targetsOf = new Map<string, string[]>();
    plan.units.forEach((unit, idx) => {
      const sources = unit.sources.map((id) => byId.get(id)!);
      const leader = sources[0]!;
      const item: QueueItem = {
        id: newId("q"),
        projectId: record.id,
        type: ctl.itemType,
        title: unit.title,
        detail: regroupedItemDetail(unit),
        status: "pending",
        orderIdx: Math.min(...sources.map((source) => source.orderIdx)) + idx / 1000,
        createdBy: leader.createdBy,
        createdByName: leader.createdByName,
        ...(leader.submitterId ? { submitterId: leader.submitterId } : {}),
        source: REGROUP_SOURCE_TAG,
        createdAt: at,
        updatedAt: at,
        phase: null,
        resumePhase: null,
        runLog: [{ at, phase: "note", summary: regroupAuditLine(unit, batch) }],
      };
      this.deps.db.insertQueueItem(item);
      this.deps.db.updateQueueItem(item); // insert 只写列；runLog 首条靠 update 落库
      // 担保随来源走：几条来源都是同一位真人亲手写的 ⇒ 重组出来的这条也算他的；混着人 / 有一条没人担保 ⇒ 没有
      const authors = new Set(sources.map((source) => this.deps.db.queueAuthoredBy(source.id)));
      const [author] = authors;
      if (authors.size === 1 && author) this.deps.db.setQueueAuthoredBy(item.id, author);
      created.push(item);
      for (const source of sources) targetsOf.set(source.id, [...(targetsOf.get(source.id) ?? []), item.id]);
    });
    for (const source of snapshot) {
      const targets = targetsOf.get(source.id) ?? [];
      source.status = "archived";
      source.phase = null;
      source.resumePhase = null;
      source.error = undefined;
      source.runLog = [
        ...source.runLog,
        { at, phase: "note", summary: `Grouped into ${targets.join(", ")} by Auto-Run ${batch}; archived — its requirements continue in the grouped item(s).` },
      ];
      this.deps.db.updateQueueItem(source);
    }
    ctl.itemIds = ctl.itemIds.filter((id) => !byId.has(id));
    for (const item of created) ctl.itemIds.push(item.id);
    for (const id of byId.keys()) ctl.completion?.items.delete(id);
    for (const item of created) ctl.completion?.items.set(item.id, null);
    log.info("regroup applied", {
      project: record.id,
      itemType: ctl.itemType,
      batch,
      from: snapshot.length,
      to: created.length,
      items: created.map((item, i) => ({ id: item.id, sources: plan.units[i]!.sources })),
    });
    const lines = created
      .map((item, i) => `${i + 1}. ${item.id} · ${item.title} ← ${plan.units[i]!.sources.join(", ")}`)
      .join("\n");
    this.say(
      record.id,
      `Auto-Run regrouped ${snapshot.length} ${ctl.itemType} item${snapshot.length === 1 ? "" : "s"} into ${created.length} work item${created.length === 1 ? "" : "s"} tagged "${REGROUP_SOURCE_TAG}"; the originals are archived with a pointer to their grouped item. The run continues on the new items.\n${lines}`,
      { tone: "info", icon: "queue" },
    );
    return created;
  }

  /** 一个分组作为唯一作业单元推进全阶段；true=整组 done，false=整组 failed。 */
  private async runGroup(record: ProjectRecord, ctl: RunCtl, group: AutoRunGroup): Promise<boolean> {
    const projectId = record.id;
    const items = group.itemIds
      .map((id) => this.deps.db.getQueueItem(id))
      .filter((item): item is QueueItem => !!item)
      .sort((a, b) => a.orderIdx - b.orderIdx || a.createdAt - b.createdAt);
    const phases = phasesForType(ctl.itemType);
    if (items.length !== group.itemIds.length || items.some((item) => item.status !== "pending" || item.type !== ctl.itemType)) {
      const pending = items.filter((item) => item.status === "pending");
      if (pending.length > 0) this.failGroup(projectId, pending, phases[0]!, "Group membership changed after the run snapshot; refusing a partial group.", undefined, undefined, group.id);
      return false;
    }
    const leader = items[0]!;
    // 相位定格恢复（2026-08-18 Ethan 拍板）：上一次 run 失败/中断时定格的相位，本次直接
    // 从那一相续跑，不从头。**全员一致才续**——组是原子作业单元，任何成员缺定格或定格
    // 不一致都整组从头（宁可重跑，不可跳过某个成员没跑过的相位）。索引 ≤0 与从头等价。
    // 定格只认当前相位链里的相位。退役的 `grade` 定格（2026-10-25 之前失败在 grade 的条目）落到 review：验收核对现在归 review，
    // 重跑一遍 review 比从头跑便宜，也不把那时还没独立复判过的产出直接放行。
    const rawMark: string | null = leader.resumePhase && items.every((it) => it.resumePhase === leader.resumePhase) ? leader.resumePhase : null;
    const resumeMark: RunPhase | null = rawMark === null ? null : (phases as string[]).includes(rawMark) ? (rawMark as RunPhase) : rawMark === "grade" ? "review" : null;
    const isResuming = resumeMark !== null;
    const savedGate = isResuming ? readGateCheckpoint(items) : null;
    const startIdx = resumeMark ? Math.max(0, phases.indexOf(resumeMark)) : 0;
    // 续跑要留痕：事后翻账必须能看出"这一轮没有从头跑"，否则 runLog 里前几相缺失会被读成
    // 漏跑。**一句话两处共用**（runLog note + 聊天播报），不给同一事实两份措辞。
    const resumeNote = startIdx > 0
      ? rawMark !== resumeMark
        ? "Resuming a retired grade checkpoint at Review — the review gate now carries the acceptance check; earlier phases are kept from that run, not re-run."
        : `Resuming from ${PHASE_LABEL[phases[startIdx]!]} — the previous run failed/was interrupted there; earlier phases are kept from that run, not re-run.`
      : null;
    // 组内多提交者时以执行序第一项的语言为统一回复语言；成员身份仍完整写在 group prompt 中。
    const submitterUser = leader.submitterId ? this.deps.db.getUserById(leader.submitterId) : null;
    const submitter = submitterUser ? { name: submitterUser.name, lang: submitterUser.lang } : null;
    // T94 · 卡片是弹给**正在跑它的人**做决定的，所以语言跟启动者走（身份经 id 解析，不查名字）。
    // 解析不到（非人触发 / 已离队）⇒ langOwner 为 null ⇒ submitterDirective 回退提交者，与改动前一致。
    const starterUser = ctl.startedById ? this.deps.db.getUserById(ctl.startedById) : null;
    const langOwner = starterUser ? { name: starterUser.name, lang: starterUser.lang } : null;
    // **算一次、三处共用**（主轮 / 闸的复跑 pass / 升级轮）：各拼各的必然漏，而漏掉的那一处
    // 表现为"前几阶段是我的语言、跑到 review 又变回提交者的语言"——比一直用错更难察觉。
    const directive = submitterDirective(submitter, langOwner);
    ctl.currentItemId = leader.id; // 向后兼容：旧客户端/归因仍拿到组 leader
    ctl.currentItemIds = items.map((item) => item.id);
    ctl.currentGroupId = group.id;
    ctl.gateCheckpoint = savedGate ?? { version: 1, identity: gateIdentity(items), baseSha: null, reviewClosed: false, verify: null };
    // T320 · 风险档与计划提示都按组算 / 按组去重：上一组的不带进这一组（续跑时风险档从检查点里那份起步，review 闸入口照样现算）
    ctl.risk = undefined;
    ctl.verifyAdvisoriesSaid = new Set();
    const groupCtx: WorkGroupPromptContext | undefined = items.length > 1
      ? { id: group.id, items, connection: group.connection, reasons: group.reasons }
      : undefined;
    // T64：本 run 的台账窗口起点 —— runLog 是跨 run 追加的（失败重跑续在同一条上），
    // done 汇总只合计**这一次 run**追加的条目
    const runStartLogIdx = new Map(items.map((item) => [item.id, item.runLog.length]));

    // T104 冻结：关停终局已发（例如关停的 cancel 刚把分组轮收完）⇒ 不再把任何项标成 running —— 标了就成了下次开机的孤儿
    if (ctl.shutdownLogged) return false;
    const markRunningAt = Date.now();
    for (const item of items) {
      item.status = "running";
      item.error = undefined;
      item.resumePhase = null; // 定格已消费：本次收尾（成功/再失败）会重新写它该有的值
      if (resumeNote) item.runLog = [...item.runLog, { at: markRunningAt, phase: "note", summary: resumeNote }];
      this.deps.db.updateQueueItem(item);
    }
    ctl.groupsRun += 1; // T196 · 真的排上了一个组（收尾出口判别只读它）
    if (ctl.completion) ctl.completion.processed = true;
    // T88 · item 开始埋点（组作业时每个成员各一条，都带 group + members）+ 本组耗时起点。
    const groupStartedAt = Date.now();
    ctl.groupStartedAt = groupStartedAt; // T99 · 失败收尾（phaseTurn/failBlockedGroup）也要算得出整条耗时
    ctl.askWaitMsByItem = new Map(items.map((item) => [item.id, 0])); // T328 · 本组的等卡总长从零算
    // review 收窄范围的基准点：本组第一个相位还没跑，此刻的 HEAD 就是「开工前」。
    // 经接入端（1-2 起异步，rev-parse 毫秒级；3-6 起只经唯一的 git 执行口，cwd 在那里换成工作机上的项目目录）；失败 / 连不上落 null ⇒ review 回退旧的全量未 push 范围。
    try {
      const sha = (await gitExec({ projectId }, record.path, ["rev-parse", "HEAD"], { timeoutMs: 5_000 })).trim();
      ctl.groupBaseSha = /^[0-9a-f]{40}$/.test(sha) ? sha : null;
    } catch {
      ctl.groupBaseSha = null;
    }
    if (!isResuming) ctl.gateCheckpoint.baseSha = ctl.groupBaseSha;
    // 续跑只用宿主曾存下的开工基线，不能拿此刻已包含实现的 HEAD 冒充。
    if (isResuming) ctl.groupBaseSha = ctl.gateCheckpoint.baseSha;
    this.saveGateCheckpoint(ctl, items);
    const workIdOf = (item: QueueItem) => (groupCtx ? { item: item.id, group: group.id, members: ctl.currentItemIds ?? [] } : { item: item.id });
    // 与上面**同源**地留下这一轮真正的作业单元身份，供收尾行使用（review#1 [minor]）。
    ctl.executed = groupCtx ? { group: group.id, members: [...(ctl.currentItemIds ?? [])] } : null;
    for (const item of items) {
      // T208 · start 行带 attempt（本进程内第几次开跑）——重派/续跑会再打 start，
      // 没有它，同一 item 的多条 start 与终局在日志里配不上对。
      const attempts = (ctl.attempts ??= new Map());
      const n = (attempts.get(item.id) ?? 0) + 1;
      attempts.set(item.id, n);
      // T222 · 带首个执行相位（续跑 = 续跑相位）：首相位的 phase enter 降 debug，"从哪一相开跑"由这行答。
      const lead = ctl.preRun?.groupingMs !== undefined ? { idleWaitMs: ctl.preRun.idleWaitMs, groupingMs: ctl.preRun.groupingMs } : undefined;
      logItemStart(projectId, workIdOf(item), phases, n, phases[startIdx], lead);
    }
    ctl.preRun = undefined; // 只挂本 run 首条（组作业时首组各成员）
    this.deps.broadcastQueue(projectId);
    const workLabel = items.length === 1 ? `"${leader.title}"` : `${group.id} (${items.length} items: ${items.map((item) => `"${item.title}"`).join(", ")})`;
    const startText = items.length === 1
      ? `Started ${ctl.itemType === "bug" ? "fixing Bug" : "building Feature"}: "${leader.title}" (${phases.map((p) => PHASE_LABEL[p]).join(" -> ")}).`
      : `Started ${ctl.itemType === "bug" ? "fixing Bug" : "building Feature"} work group ${workLabel} (${phases.map((p) => PHASE_LABEL[p]).join(" -> ")}).`;
    this.say(projectId, startText, {
      tone: "running",
      icon: "play",
    });
    if (resumeNote) {
      this.say(projectId, `${workLabel}: ${resumeNote}`, { tone: "info", icon: "play" });
    }

    // T99 · 相位耗时的两个寄存器：enter→enter 墙钟的左端点 + 「刚退出的相位是被 light
    // 跳过的」标记。**都活在本进程内存里**——绝不从持久化时间戳（DB/runLog）跨进程相减，
    // 重启续跑时管线从头跑、首相位 exited=null，宕机窗口天然进不了任何读数（rubric R2）。
    let phaseEnteredAt = 0;
    let phaseSkipped = false;
    // T328 · 闸从哪个出口关的（done 的 item end 带它）；管线里没有闸 / 闸被跳过 ⇒ null
    let gateExit: GateExit | null = null;
    for (let i = startIdx; i < phases.length; i++) {
      const phase = phases[i]!;
      // T104 冻结：关停的 cancel 把在跑的相位轮收成功之后，循环不许推进到下一相位（running 项原样留给下次开机的 reconcileOnBoot）
      if (ctl.shutdownLogged) return false;
      if (ctl.stopRequested) return false;
      // T88 · phase 迁移埋点。**放在既有 `ctl.phase = phase` 之后**——挪动那行的时机会改变
      // stop 到达时的相位语义（rubric R2 红线 1 就是这个形状），埋点不许碰它。
      ctl.phase = phase;
      const enterAt = Date.now();
      // 首个执行相位以 startIdx 为准（续跑时 i 从它起步）：上一相不在本进程里跑过，
      // 既没有可比的 exited 墙钟，也不能声称"从 phases[i-1] 迁移而来"。
      const exited = i === startIdx ? null : { ms: enterAt - phaseEnteredAt, ...(phaseSkipped ? { skipped: true } : {}) };
      for (const item of items) logPhaseEnter(projectId, workIdOf(item), i === startIdx ? null : phases[i - 1]!, phase, exited);
      phaseEnteredAt = enterAt;
      phaseSkipped = false;
      for (const item of items) {
        item.phase = phase;
        this.deps.db.updateQueueItem(item);
      }
      this.deps.broadcastQueue(projectId);
      this.deps.broadcastRun(projectId);

      if (isGatePhase(phase)) {
        // T320 (D) · 风险档在闸入口算一次：此刻实现 / 修复轮已经跑完，diff 才是这一组的产出
        await this.ensureRiskTier(record, ctl, items, group);
        if (ctl.stopRequested || ctl.shutdownLogged) return false;
        const exit = await this.runGate(record, ctl, items, group, phase, `${PHASE_LABEL[phase]} ${i + 1}/${phases.length}`, directive, groupCtx);
        if (!exit) return false;
        gateExit = exit;
        ctl.gateCheckpoint.reviewClosed = true;
        this.saveGateCheckpoint(ctl, items);
        continue;
      }

      const position = `${PHASE_LABEL[phase]} ${i + 1}/${phases.length}`;
      // `i === startIdx` 而非 `i === 0`（review#1 major#3）：续跑时 i 从 startIdx 起步，
      // 钉死 0 会让 prelude 在本组永不触发、preflightPrompted 一直悬空 —— 然后漂到
      // **后续某个组**的首相位中途弹出（batch preflight 只该出现在 run 的第一个引擎轮）。
      const includeBatchPrelude = items.length === 1 && !ctl.preflightPrompted && i === startIdx;
      if (includeBatchPrelude) ctl.preflightPrompted = true;
      const batchItems = includeBatchPrelude ? items : undefined;
      const turn = await this.phaseTurn(
        record,
        ctl,
        items,
        group,
        phase,
        buildPhasePrompt(leader, phase, position, batchItems ? { itemType: ctl.itemType, items: batchItems } : undefined, undefined, groupCtx) + directive,
      );
      if (turn === null) return false;
      const text = turn.text;

      const marker = parseMarker(text);
      if (marker.status === "blocked") {
        return this.failBlockedGroup(projectId, items, phase, marker.reason, turn.turnId, ctl.groupStartedAt, group.id);
      }
      for (const item of items) {
        item.runLog = [...item.runLog, {
          at: Date.now(),
          phase,
          summary: summarizeForLog(text) + (marker.status === "missing" ? " (completion marker was missing; treated as done)" : ""),
          durationMs: turn.durationMs,
          ...(turn.usage ? { usage: turn.usage } : {}),
        }];
        this.deps.db.updateQueueItem(item);
      }
      // T320 (F) · 根因轮回复里的 `CAUGHT_BY_LAYER:` 单独落一条 note（相位条目只留回复尾部 280 字，这一行可能被截掉）：账本按层汇总读它
      const caughtBy = phase === "bugfind" ? parseCaughtByLayer(text) : null;
      if (caughtBy) {
        for (const item of items) {
          item.runLog = [...item.runLog, { at: Date.now(), phase: "note", summary: `CAUGHT_BY_LAYER: ${caughtBy}` }];
          this.deps.db.updateQueueItem(item);
        }
      }
      this.deps.broadcastQueue(projectId);
    }

    // T104 冻结：末相位后面没有「下一相位」的检查点，done 之前再看一眼 —— 关停终局已发 ⇒ 不许把项记成 done、不播报完成
    if (ctl.shutdownLogged) return false;
    const groupMs = Date.now() - groupStartedAt;
    // T99 · 末相位的退出信息：它后面没有下一条 phase enter 来携带，落在 item end 上
    //（light 跳过 review 时 skipped 标记的唯一结构化落点就是这里）。
    const lastExit = { phase: phases[phases.length - 1]!, ms: Date.now() - phaseEnteredAt, ...(phaseSkipped ? { skipped: true } : {}) };
    for (const item of items) {
      item.status = "done";
      item.phase = null;
      item.runLog = [...item.runLog, runSummaryEntry(item.runLog.slice(runStartLogIdx.get(item.id) ?? 0))];
      this.deps.db.updateQueueItem(item);
      // T88/T99；T328 · done 行带闸出口与本组等卡总长
      logItemEnd(projectId, workIdOf(item), "done", groupMs, lastExit, undefined, undefined, { gateExit, askWaitMs: ctl.askWaitMsByItem?.get(item.id) ?? 0 });
    }
    this.captureCompletion(ctl, items);
    this.deps.broadcastQueue(projectId);
    const completedText = items.length === 1
      ? `"${leader.title}" completed, including the review gate.`
      : `${workLabel} completed, including the shared review gate.`;
    this.say(projectId, completedText, { tone: "success", icon: "check" });
    await this.pushAfterItems(record, items);
    return true;
  }

  /** 2026-09-06 · 终态后的自动推送（见 OrchestratorDeps.autoPush）。永不抛、永不改 item 状态；
   *  skipped 静默；pushed/failed 给**这一组每个 item** 各留一条 note（事后翻账能答「这一轮推没推」）。 */
  private async pushAfterItems(record: ProjectRecord, items: QueueItem[]): Promise<void> {
    const push = this.deps.autoPush;
    if (!push) return;
    let result: AutoPushResult;
    try {
      result = await push(record);
    } catch (err) {
      result = { kind: "failed", upstream: "?", commits: 0, head: "?", error: err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200), ms: 0 };
    }
    if (result.kind === "skipped") {
      log.debug("auto-push skipped", { project: record.id, reason: result.reason });
      return;
    }
    if (this.runs.get(record.id)?.disposed) return;
    const summary = describeAutoPush(result);
    const at = Date.now();
    for (const item of items) {
      item.runLog = [...item.runLog, { at, phase: "note", summary }];
      this.deps.db.updateQueueItem(item);
    }
    this.deps.broadcastQueue(record.id);
    const fields = { project: record.id, items: items.map((it) => it.id), upstream: result.upstream, commits: result.commits, head: result.head, ms: result.ms };
    if (result.kind === "pushed") {
      log.info("auto-push after item", fields);
    } else {
      log.warn("auto-push after item failed", { ...fields, error: result.error });
      this.say(record.id, summary, { tone: "warn", icon: "alert" });
    }
  }

  /** Reuse host Verify only for the same inputs after an all-green result (rules: `verifyRerunReason`).
   * PLAN remains the script source, and evidence stays in the existing runLog checkpoint.
   * The floor comes only from scripts that ran red in this run. Entries on the `Verify:` line that cannot run are warned about and
   * skipped — they neither raise the floor nor keep the previous one; when the valid part runs green the result is green (and reusable).
   * The previous floor survives only a run that did not finish (stop / link lost) or a plan with no runnable script at all. */
  private async currentVerify(
    record: ProjectRecord,
    ctl: RunCtl,
    items: QueueItem[],
    group: AutoRunGroup,
    /** T265 · 这次取证服务哪一相第几 pass（进 `host verify` 行）。 */
    at: { phase: RunPhase; pass: number },
  ): Promise<VerifyOutcome> {
    const projectId = record.id;
    const note = (summary: string): void => {
      // T104 冻结：关停把自起的接入端收掉之后，取证读到的是「工作机连不上」—— 那是关停本身，不落进队列项的 runLog
      if (ctl.shutdownLogged) return;
      for (const item of items) {
        item.runLog = [...item.runLog, { at: Date.now(), phase: "note", summary }];
        this.deps.db.updateQueueItem(item);
      }
      this.deps.broadcastQueue(projectId);
    };

    const previous = ctl.gateCheckpoint?.verify;
    /** `dir` = 这一次选定的脚本目录：读计划、算指纹、起脚本用同一个。null ⇒ 让解析自己走「哪里都没有 package.json」那条路。 */
    const readPlan = (dir: string | null) => resolveVerifyPlan({ projectPath: record.path, ...(dir ? { serverDir: dir } : {}) }, { itemIds: group.itemIds, ...(items.length > 1 ? { groupId: group.id } : {}) });
    // 2026-09-24 uid 隔离（决议 33）：PLAN.md / package.json **读故障**（EACCES / 助手不通 …，非"不在"）由 resolver 抛出——
    // 那不是"没写计划"，不能当零脚本放行：压一个失败下限（至少 1、且不低于上次）、不缓存、留痕；计划可读后下一次 pass 重算。
    // `after` = 跑完再读计划时这一趟已经得出的结果：读不到只让输入不可知、不落缓存，这一趟见到的失败照样是证据 —— 下限不许被抹低（2-5 review）。
    const unreadable = (err: unknown, after?: VerifyOutcome): VerifyOutcome => {
      const reason = err instanceof Error ? err.message : String(err);
      const observed = after?.floor ?? 0;
      // 2-5 · 读不到是因为工作机连不上 / 控制面不可达：那不是「计划坏了」，也不是 Verify 红了 —— 不抬闸、不算绿、不落缓存，证据照旧；下一次 pass 重跑
      const link = linkOutcomeOf(err);
      if (link) {
        note(after
          ? `Host Verify ran, but its inputs could not be re-read afterwards: ${LINK_OUTCOME_TEXT[link]}. The results are not cached${observed > 0 ? "; the failures they show stand" : ""}, and Verify reruns on the next pass.`
          : `Host Verify did not run: ${LINK_OUTCOME_TEXT[link]}. Not a Verify failure — the previous evidence stands and Verify reruns on the next pass.`);
        return { floor: Math.max(observed, previous?.floor ?? 0), ran: 0, allGreen: false, planned: 0 };
      }
      note(`Host Verify plan could not be read (${reason}); the gate stays blocked until PLAN.md and package.json are readable. Explicit user acceptance remains available.`);
      return { floor: Math.max(1, observed, previous?.floor ?? 0), ran: 0, allGreen: false, planned: 0 };
    };
    let serverDir: string | null;
    let plan: VerifyPlan;
    let inputs: VerifyInputs | null;
    try {
      // 脚本目录只选这一次：计划、指纹、执行都认它
      serverDir = await verifyScriptDir(record.path);
      plan = await readPlan(serverDir);
      inputs = await verifyInputs({ projectId }, record.path, plan, serverDir);
    } catch (err) {
      return unreadable(err);
    }
    // T320 · 计划提示（`Risk:` 值无效 / 缺 `Revert:` 行 / `Verify:` 行超过 12 支）：每个组每句只落一次 runLog，不抬闸、不挡人
    for (const advisory of plan.advisories ?? []) {
      const said = (ctl.verifyAdvisoriesSaid ??= new Set());
      if (said.has(advisory)) continue;
      said.add(advisory);
      note(advisory);
    }
    const runAt = { item: items[0]!.id, ...(items.length > 1 ? { group: group.id } : {}), phase: at.phase, pass: at.pass };
    const rerun: VerifyRunReason | null = verifyRerunReason(previous, inputs);
    if (rerun === null) {
      if (previous!.planned > 0) {
        logVerifyReused(projectId, runAt, previous!, inputs!);
        // T320 (A) · 复用也进 runLog（账本数真跑 / 复用次数、省下的墙钟）：savedMs = 被复用的那次真跑的耗时
        this.verifyLedgerLine(projectId, items, at.phase, `host verify reused · pass ${at.pass} · savedMs ${previous!.ms ?? 0}`);
      }
      return previous!;
    }
    const fingerprint = inputs?.fingerprint ?? null;
    // 上次红、输入没变：只重跑红的那几支，同一份输入上已经绿的不陪跑（规则见 `redOnlyRerun`）。null = 整套跑
    const only = rerun === "previous_red" ? redOnlyRerun(previous, plan.scripts, VERIFY_PREPARE_SCRIPT) : null;
    const scripts = only ?? plan.scripts;
    const keptGreen = only ? plan.scripts.length - only.length : 0;
    /** `ms` = 这次真跑的墙钟（复用时作 savedMs）。 */
    const persist = (outcome: VerifyOutcome): void => {
      if (!ctl.gateCheckpoint) return;
      ctl.gateCheckpoint.verify = outcome;
      this.saveGateCheckpoint(ctl, items);
    };
    /** `red` = 这一趟红的脚本名：只跟着指纹一起落（下一次同一份输入只重跑它们）。
     *  `fullMs` 同样只跟着指纹落：整套跑 = 这一趟的耗时；只重跑红的 = 沿用上一次记的（没有就不带）。 */
    /** 跑完把输入再读一遍（重新选目录、重新读计划）。起脚本的 package.json 换了地方或换了内容（哪怕是 git 忽略的那种）、
     *  计划变了、任何一个文件变了，指纹都和跑之前的对不上。 */
    const readAfter = async (): Promise<string | null> => {
      const dirAfter = await verifyScriptDir(record.path);
      return (await verifyInputs({ projectId }, record.path, await readPlan(dirAfter), dirAfter))?.fingerprint ?? null;
    };
    /** `known` = 调用方已经读过的「跑完之后的指纹」（或读它时抛的错）：给了就不再读第二次。 */
    const finish = async (outcome: VerifyOutcome, cacheable = true, ms = 0, red: string[] = [], known?: { after: string | null } | { err: unknown }): Promise<VerifyOutcome> => {
      const fullMs = only ? previous?.fullMs : ms;
      let after: string | null;
      try {
        if (known && "err" in known) throw known.err;
        after = known ? known.after : await readAfter();
      } catch (err) {
        // 跑完再读计划失败 ⇒ 输入不可知：不带指纹（下一次必真跑）；这一趟见到的失败照样进检查点 —— 之后计划缺了 / 无效也抹不掉它。
        // 读故障自己的下限（unreadable 的「至少 1」）只管这一趟，不落检查点：它不是脚本红。
        persist({ floor: Math.max(outcome.floor, previous?.floor ?? 0), ran: 0, allGreen: false, planned: 0 });
        return unreadable(err, outcome);
      }
      if (fingerprint !== null && after !== fingerprint && outcome.planned > 0 && cacheable) {
        note("Host Verify inputs changed during execution; those results do not establish the current code's status. A fresh run is required.");
        outcome = { ...outcome, floor: 1, ran: 0, allGreen: false };
      } else if (cacheable && inputs && after === fingerprint) {
        outcome = { ...outcome, fingerprint: inputs.fingerprint, tree: inputs.tree, scriptSet: inputs.scriptSet, sansAudit: inputs.sansAudit, ...(inputs.auditSha ? { auditSha: inputs.auditSha } : {}), phase: at.phase, pass: at.pass, ms, ...(red.length > 0 ? { red } : {}), ...(fullMs !== undefined ? { fullMs } : {}) };
      }
      persist(outcome);
      return outcome;
    };
    if (previous && plan.scripts.length > 0) {
      note(only
        ? `Host Verify reruns the ${only.length} script(s) that were red on these same inputs (${only.join(", ")}); a failed or timed-out result is never reused. The other ${keptGreen} passed on these inputs and are not run again.`
        : VERIFY_RERUN_NOTE[rerun]);
    }
    for (const warning of plan.warnings) note(warning);
    if (plan.scripts.length === 0 || !serverDir) {
      const floor = previous?.floor ?? 0;
      if (floor > 0) note("Host Verify plan is unavailable; the previous failure remains unresolved until a valid verification runs again. Explicit user acceptance remains available.");
      return finish({ floor, ran: 0, allGreen: false, planned: plan.scripts.length });
    }
    if (ctl.stopRequested) return { floor: 0, ran: 0, allGreen: false, planned: plan.scripts.length };

    this.say(projectId, `Running ${scripts.length} host verify script(s) for the current code: ${scripts.join(", ")}${plan.prepare ? ` (after \`${VERIFY_PREPARE_SCRIPT}\`)` : ""}${only ? ` — only the ones that were red; the other ${keptGreen} passed on this same code` : ""}.`, { tone: "info", icon: "flag" });
    // stop/pause 用同一把 abort：正在跑的子进程当场被杀，run 不会卡在挂死的命令上。
    const abort = new AbortController();
    ctl.verifyAbort = abort;
    const startedAt = Date.now();
    let results;
    try {
      results = await (this.deps.runVerify ?? runVerifyScripts)({ projectId }, serverDir, scripts, {
        signal: abort.signal,
        at: runAt,
        evidence: { tree: inputs?.tree ?? null, scriptSet: scriptSetOf(plan), reason: rerun, ...(only ? { planned: plan.scripts.length, keptGreen } : {}) },
        prepare: plan.prepare === true,
      });
    } finally {
      ctl.verifyAbort = undefined;
    }
    // 脚本跑完的那一刻：runLog 那一行的时刻用它（账本按「时刻减耗时」认这一趟占的区间，和宿主管线的区间取并集）。
    // 行是在跑完再读一遍输入之后才写的，拿写的那一刻当时刻，区间就整体往后挪了读输入的那一段
    const endedAt = Date.now();
    const ms = endedAt - startedAt;
    for (const r of results) note(formatVerifyResult(r));

    const aborted = results.some((r) => r.outcome === "aborted");
    // 2-5 · 链路类别（工作机连不上 / 控制面不可达）：这一趟没跑完 —— 与人喊停同一待遇：不抬闸、保留上次的红、不落指纹缓存
    const linkLost = results.find((r) => r.outcome === "machine_unreachable" || r.outcome === "control_plane_unreachable");
    // 计划 warning（跑不了的条目）不算「没跑完」：有效的那部分跑了，结论就是它的结论 —— 不继承上一次的红
    const incomplete = aborted || !!linkLost;
    const floor = Math.max(verifyFloorOf(results), incomplete ? previous?.floor ?? 0 : 0);
    if (plan.warnings.length > 0) {
      const k = plan.ignored ?? plan.warnings.length;
      note(`Host Verify ran the valid part of the plan; ${k} ${k === 1 ? "entry" : "entries"} on the \`Verify:\` line could not be run and were ignored (see the warnings above) — fix the line so the whole plan runs.`);
    }
    // ran 只数**计划脚本里真跑完且绿**的（`verify:prepare` 不算计划脚本）；allGreen = 每一条结果都 passed（含 prepare；
    // aborted/failed/timeout/skipped 都不算 ——pause 半路杀掉的不是证据）。
    // 只重跑红的那几支时：没再跑的那些在同一份输入上是绿的，照样数进 ran（`redOnlyRerun` 已经核过账：绿的支数 + 红的支数 = 计划的支数）
    const ran = keptGreen + results.filter((r) => r.script !== VERIFY_PREPARE_SCRIPT && r.outcome === "passed").length;
    const allGreen = floor === 0 && results.length > 0 && results.every((r) => r.outcome === "passed");
    const bad = results.filter((r) => r.outcome === "failed" || r.outcome === "timeout");
    if (bad.length > 0) {
      this.say(
        projectId,
        `Host verify failed: ${bad.map((r) => `\`${r.script}\` (${r.outcome === "timeout" ? "timed out" : `exit ${r.exitCode}`})`).join(", ")} — this evidence sets the gate floor until changed code is verified again.`,
        { tone: "danger", icon: "alert" },
      );
    }
    if (linkLost) {
      this.say(projectId, `Host verify did not finish: ${LINK_OUTCOME_TEXT[linkLost.outcome as keyof typeof LINK_OUTCOME_TEXT]} — not counted as a Verify failure; it reruns on the next pass.`, { tone: "warn", icon: "alert" });
    }
    // 只重跑红的那几支时行尾加 `red-only N`：N = 这一趟**选中要重跑**的支数（`verify:prepare` 红了的话它们一支都没起，看 failed / 逐脚本的 note）。
    // 再加 `savedMs` = 比整套跑少花的时间（上一次整套跑的耗时减这一趟的）：账本把它并进省下的时间。上一次整套跑的耗时不知道、选中的没有真跑、或者输入在执行途中变了，就不写
    // 选中的没有真跑（`verify:prepare` 红了被跳过、被 stop 掉、链路断了）⇒ 这一趟短不是因为少跑了绿的，不写 savedMs
    const comparable = !incomplete && results.every((r) => r.outcome === "passed" || r.outcome === "failed" || r.outcome === "timeout") && !results.some((r) => r.script === VERIFY_PREPARE_SCRIPT && r.outcome !== "passed");
    // 输入在执行途中变了的那一趟（结果不落缓存）也不写：上一次整套跑量的是另一份输入，两个数不能相减
    let known: { after: string | null } | { err: unknown };
    try {
      known = { after: await readAfter() };
    } catch (err) {
      known = { err };
    }
    const sameInputs = "after" in known && fingerprint !== null && known.after === fingerprint;
    const redOnly = only ? ` · red-only ${only.length}${comparable && sameInputs && previous?.fullMs !== undefined ? ` · savedMs ${Math.max(0, previous.fullMs - ms)}` : ""}` : "";
    // T320 (A) · 真跑一次进 runLog 一条（带 durationMs = 这次真跑的墙钟）：账本据此数真跑次数与耗时，并按时间戳认出与宿主管线的重叠（B1）。
    // failed / timeout 连 `verify:prepare` 一起数（准备脚本红了，计划脚本全是 skipped —— 不数它就看不出这次为什么没有一支过）。
    this.verifyLedgerLine(
      projectId,
      items,
      at.phase,
      `host verify · pass ${at.pass} · scripts ${plan.scripts.length} · passed ${ran} · failed ${results.filter((r) => r.outcome === "failed").length} · timeout ${results.filter((r) => r.outcome === "timeout").length} · ms ${ms} · reason ${rerun}${redOnly}`,
      ms,
      endedAt,
    );
    return finish({ floor, ran, allGreen, planned: plan.scripts.length }, !aborted && !linkLost, ms, bad.map((r) => r.script), known);
  }

  /** T320 (A) · `host verify` / `host verify reused` 的 runLog 行（相位 = 这次取证服务的那道闸；真跑行带 durationMs，不进 done 合计）。
   *  `endedAt` = 真跑结束的那一刻（真跑行给：行可能晚一点才写）。不给 ⇒ 写的这一刻。 */
  private verifyLedgerLine(projectId: string, items: QueueItem[], phase: RunPhase, summary: string, durationMs?: number, endedAt?: number): void {
    const at = endedAt ?? Date.now();
    for (const item of items) {
      item.runLog = [...item.runLog, { at, phase, summary, ...(durationMs !== undefined ? { durationMs } : {}) }];
      this.deps.db.updateQueueItem(item);
    }
    this.deps.broadcastQueue(projectId);
  }

  /** T320 · 宿主 reviewer 读的那棵树的身份 = Verify 口径的 `tree`（git 列出的每个文件的内容，不含脚本集；`verifyInputs`）。
   *  取不到（计划 / 文件读不到、子模块等没有可靠快照的输入）⇒ null。`runGate` 用它判断这一 pass 的 review 结论还绑不绑得住当前的树。 */
  private async reviewTreeOf(record: ProjectRecord, items: QueueItem[], group: AutoRunGroup): Promise<string | null> {
    try {
      const plan = await resolveVerifyPlan({ projectPath: record.path }, { itemIds: group.itemIds, ...(items.length > 1 ? { groupId: group.id } : {}) });
      return (await verifyInputs({ projectId: record.id }, record.path, plan))?.tree ?? null;
    } catch {
      return null;
    }
  }

  /** AUDIT.md 算在 Verify 指纹里，而宿主关 review 闸时自己会写它（`allGreenAudit`）。宿主写之前读到的正是验过的那份、
   *  现在的 AUDIT.md 正是宿主写的那份、别的输入都没动 ⇒ 把检查点的指纹换成写后的那一份，下一次 Verify 刷新照样复用刚才那份全绿。
   *  读不到 / 还有别的变化（包括宿主读之前有人改过 AUDIT.md）⇒ 不动检查点，下一次照常真跑。 */
  private async restampVerifyAfterHostAudit(record: ProjectRecord, ctl: RunCtl, items: QueueItem[], group: AutoRunGroup, shas: HostAuditShas): Promise<void> {
    const cp = ctl.gateCheckpoint;
    if (!cp?.verify?.fingerprint) return;
    try {
      const plan = await resolveVerifyPlan({ projectPath: record.path }, { itemIds: group.itemIds, ...(items.length > 1 ? { groupId: group.id } : {}) });
      const next = restampAfterHostAudit(cp.verify, await verifyInputs({ projectId: record.id }, record.path, plan), shas);
      if (!next) return;
      cp.verify = next;
      this.saveGateCheckpoint(ctl, items);
    } catch {
      // 计划读不到：检查点不动，下一次 Verify 自己会按读故障处理
    }
  }

  /** 交给 reviewer 的立项原文：单成员 = 条目原文；组作业 = 组身份 + 逐成员原文（reviewer 的验收 lens 对着它核，PLAN 的验收框只是实现者的自述）。 */
  private reviewAcceptanceOf(items: QueueItem[], group: AutoRunGroup): ReviewAcceptance {
    const leader = items[0]!;
    if (items.length > 1) {
      return {
        id: group.id,
        title: `${group.id}: ${items.map((item) => item.title).join(" | ")}`,
        detail: group.connection,
        members: items.map((item) => ({ id: item.id, title: item.title, detail: item.detail })),
      };
    }
    return { id: leader.id, title: leader.title, detail: leader.detail };
  }

  /** 值快照随现有 runLog 入库；后续内存更新绝不回写历史检查点。 */
  private saveGateCheckpoint(ctl: RunCtl, items: QueueItem[]): void {
    if (!ctl.gateCheckpoint) return;
    for (const item of items) {
      const previous = item.runLog.findLast((entry) => entry.gateCheckpoint)?.gateCheckpoint;
      if (JSON.stringify(previous) === JSON.stringify(ctl.gateCheckpoint)) continue;
      item.runLog = [...item.runLog, { at: Date.now(), phase: "note", summary: "Host gate checkpoint saved for phase recovery.", gateCheckpoint: structuredClone(ctl.gateCheckpoint) }];
      this.deps.db.updateQueueItem(item);
    }
  }

  /** 既有隔离 smoke 与 singleton 路径的窄兼容入口；生产主循环只调用 runGroup。 */
  private async runItem(record: ProjectRecord, ctl: RunCtl, item: QueueItem): Promise<boolean> {
    return this.runGroup(record, ctl, singletonGroups([item])[0]!);
  }

  /** 升级问人前允许的连续未收敛 pass 数。
   *  取 2：一个闸 pass 实测 20–50 分钟，一次升级卡点选只要几秒 —— 贵的那边应该少做。
   *  两 pass = 一轮找 + 一轮验；验完还不收敛，剩下的分歧值得人看一眼，而不是再烧两轮。 */
  private static readonly MAX_GATE_PASSES = 2;

  /**
   * 一个闸在**单个 item 上**允许的总 pass 数（含升级轮之后的）——超出即停止阻塞，
   * 记录 latest-pass 处置，item 继续往下走。
   *
   * **为什么必须有这个数**（2026-08-05，实测账）：在此之前 `runGate` 是个真正的 `for(;;)`，
   * 出口只有「报数 0 / 标记缺失 / stop / BLOCKED」四个，升级轮命中后只把 `sinceEscalation`
   * 归零就继续排 —— 而升级卡的选项里**没有一个能终止**。于是 runLog 里留下 13 / 10 / 9 pass
   * 这样的项，grade 阶段吃掉整项 72%–87% 的墙钟（B13/B15：7.0h 里 6.1h）。
   *
   * 更要命的是它**没有不动点**：报数曾按「本 pass as found」计，而闸打的是 diff，每个 pass 的修
   * 又往 diff 里加守卫 —— 上一 pass 新写的扫描器正是下一个 fresh grader 的新攻击面
   * （B13/B15 的静态扫描器 180 → 726 行，9 个 pass 的产出 65% 是守卫而非产品代码）。
   * 计数规则那一半在 templates.ts 的 REVIEW_REQUIRED 段治（判据层 finding
   * 一律不计数；2026-08-14 起报数改按**轮末未解决**计 —— 当轮修完且带验证的不再买
   * 确认 pass，实测 [n,0] 形状占了两闸绝大多数轮次，那个 0 pass 是纯确认税）；
   * 这里治的是另一半：**环本身必须是有限的**。
   *
   * 取 4 的依据（2026-08-05 Ethan 方向修正：闸是验收不是无限审计）：一轮找 + 一轮验 +
   * 升级问人后至多再两轮。历史账说产品面在 pass 1 之后几乎不再被质疑（B13/B15 治本 52 分钟，
   * 其后 9 个 pass 的产出 65% 是守卫而非产品代码），预算就该压在「一次对抗审视 + 一次复核」
   * 附近；真没磨完的，升级轮与预算处置都不是静默出口。
   * 必须 > MAX_GATE_PASSES，否则升级轮一次都轮不上（预算检查排在它前面）。
   */
  private static readonly MAX_GATE_TOTAL_PASSES = 4;

  /** 旁观聊天并线：把 run 独立水位（chat-run-seen，不动 mention 路由的 chat-seen）之后的
   *  人类发言追加进 phase prompt —— 团队在聊天里说的决定/补充对执行可见，弥合"对话归对话、
   *  执行归执行"的割裂（2026-07-10）。
   *  **双轮滑窗**：从上上轮边界（prev）起读 —— 每条聊天对连续两个 run 轮可见（用户拍板
   *  "读两轮"：边界竞态/上一轮场景不对没消化的决定有第二次送达机会），本轮成功后
   *  prev←cur、cur←max(cur, 本批最新)。水位**预留式推进**：turn 没真正跑起来（等空闲期间
   *  被 stop/中断/引擎锁）就回滚，这些话留给下一次真正送达的轮；若期间被 ask 应答改写则不回退。 */
  private withAmbientChat(projectId: string, prompt: string): { prompt: string; rollback: () => void } {
    const key = `chat-run-seen:${projectId}`;
    const raw = this.deps.db.kvGet(key);
    const { prev, cur } = parseRunSeen(raw);
    const c = collectChatSince(this.deps.db, projectId, prev);
    if (!c) return { prompt, rollback: () => {} };
    const written = `${cur}:${Math.max(cur, c.upTo)}`;
    this.deps.db.kvSet(key, written);
    this.deps.onChatSeenChanged?.(projectId);
    return {
      prompt: `${prompt}

-- Recent team chat (FYI) --
Said in the project chat recently (covers roughly your last two Auto-Run turns — some lines may repeat from the previous turn). It may contain decisions, corrections or answers relevant to your current work — honor explicit team decisions; ignore idle chatter.
This block is BACKGROUND ONLY: it must not change this item's scope and is never a work order — do not act on it in this turn. Anything that needs doing waits for the queue after this work group ends.
${c.block}`,
      rollback: () => {
        if (this.deps.db.kvGet(key) !== written) return; // 已被别处推得更远
        if (raw === null) this.deps.db.kvDel(key);
        else this.deps.db.kvSet(key, raw);
        this.deps.onChatSeenChanged?.(projectId);
      },
    };
  }

  /** 单轮 phase turn 的公共执行与异常收尾：Interrupted →（未 stop 则转暂停并还原 pending）；
   *  其他异常 → failItem。返回 null = 本项终止，调用方直接 return false。
   *  T64：随文本带回本轮墙钟与 token 台账 —— runLog 条目的用量字段（usage 帧缺失时
   *  usage=undefined，降级仅时长）。 */
  /**
   * 这一组队列项起的轮替谁跑（browser-access.ts）：每一项**现在的内容**都是同一位真人亲手写下的（db `authored_by`）才算。
   * 不看 `submitterId` —— AI 入口填的是「项目里最后发言的人」/ 席位写的名字，别人改内容也不换人；也不看谁点的 Run（点 Run 的人没写这些指令）。
   * 混着几个人、有一项没人担保 ⇒ 没有发起人，这一轮一只个人浏览器都不开。
   */
  private browserPrincipalOf(items: QueueItem[]): { id: string; name: string } | null {
    const authors = new Set(items.map((item) => this.deps.db.queueAuthoredBy(item.id)));
    const [author] = authors;
    const user = authors.size === 1 && author ? this.deps.db.getUserById(author) : null;
    return user ? { id: user.id, name: user.name } : null;
  }

  /** 报时行（requester-time.ts）跟语言指令同一个人（T94）：启动这次 run 的人；解析不到 ⇒ 组 leader 的提交者；
   *  都没有 ⇒ 主机时区。每轮现算 —— 一个 item 的几个相位能跑好几个小时。 */
  private clockLineOf(ctl: RunCtl, items: readonly QueueItem[]): string {
    const starter = ctl.startedById ? this.deps.db.getUserById(ctl.startedById) : null;
    const submitterId = items[0]?.submitterId;
    return requesterClockLine(starter ?? (submitterId ? this.deps.db.getUserById(submitterId) : null));
  }

  private async phaseTurn(
    record: ProjectRecord,
    ctl: RunCtl,
    items: QueueItem[],
    group: AutoRunGroup,
    phase: RunPhase,
    prompt: string,
  ): Promise<{ text: string; durationMs: number; endedAt: number; turnId: string; usage?: RunUsage; askWaitMs: number; asks: AskAnswerFacts[] } | null> {
    const projectId = record.id;
    // 这一轮替谁跑（云浏览器只开他的）：点名行放在最前面，常设系统提示只讲规矩
    const browserUser = this.browserPrincipalOf(items);
    const ambient = this.withAmbientChat(projectId, `${browserUser ? cloudBrowserTurnLine(browserUser) + (this.deps.notifyIdOf ? notifyIdLine(browserUser, this.deps.notifyIdOf, projectId) : "") : ""}${this.deps.remoteSectionFor?.(projectId) ?? ""}${prompt}\n\n${this.clockLineOf(ctl, items)}`);
    const startedAt = Date.now();
    let usage: RunUsage | undefined;
    let turnId = "";
    // T328 · 这一轮等人答卡的总长与答过的卡（runExclusive 收尾回传；没起轮 = 0 / 空）
    let askWaitMs = 0;
    let asks: AskAnswerFacts[] = [];
    try {
      // aborted 谓词：stop 发生在等待空闲的窗口时，不再放行下一段 phase（review#1 minor#5）
      // attribution：**只有这里才是真的 Auto-Run**（bugfind #1）——从前 `autorunTurn` 在
      // 每个引擎轮都置真，把 聊天引擎轮、gate 对账轮、review 轮的卡也标成了 Auto-Run
      const text = await this.deps.sessions.runExclusive(record, ambient.prompt, {
        aborted: () => ctl.stopRequested,
        // 1-3（MAJOR 7）：这一轮服务的队列项进落账 —— Studio 重启、这一轮被接回时，启动对账不重排它们，由接回的轮收尾时交还（settleAdoptedItems）
        queueItems: items.map((item) => item.id),
        attribution: {
          origin: "autorun",
          label: items.length === 1 ? items[0]!.title : `${group.id}: ${items.map((item) => item.title).join(" | ")}`,
          ...(browserUser ? { browserFor: browserUser.id } : {}),
        },
        onTurnUsage: (u) => {
          usage = u;
        },
        onTurnAsks: (a) => {
          askWaitMs = a.askWaitMs;
          asks = a.answered;
          // 抛错的轮也算进本组等卡总长（等过就是等过）
          for (const item of items) ctl.askWaitMsByItem?.set(item.id, (ctl.askWaitMsByItem.get(item.id) ?? 0) + a.askWaitMs);
        },
        onTurnStarted: (id) => {
          turnId = id;
          // 真起轮才亮灯：等锁窗口里 stop() 看见 false ⇒ 不 interrupt（占道的是别人的 chat 轮）
          ctl.engineTurnInFlight = true;
        },
      });
      // T104 冻结：关停终局已发（shutdownLogged）之后才收回来的轮，是被关停的 cancel 收掉的 —— 正文停在半截、没有完成标记，不是这一相位的结果。
      // 不落 runLog、不判标记、不取证、不推进：闸里缺标记按「收敛」放行，放过去就把没审完的项记成 done（smoke:restart B1）。
      // running 项原样留给下次开机的 reconcileOnBoot，重启续跑从这一相位重跑；水位回滚，这批聊天没被消化
      if (ctl.shutdownLogged) {
        ambient.rollback();
        return null;
      }
      // T320 · `endedAt` = 这一轮真正结束的时刻：闸里的引擎 pass 行要等修复轮之后那次 Verify 跑完才落（报数要并上新下限），
      // 行的 `at` 若取落行时刻，账本按 [at − durationMs, at] 画的区间就压到了那次 Verify 上，串行的两段被当成并发算掉一段
      const endedAt = Date.now();
      const durationMs = endedAt - startedAt;
      // T105 · 这里**刻意不让路**：引擎轮出口（phase 之间、gate 的 pass 之间）曾是 B32 的
      // 让路检查点，正是"pending 消息在阶段间隙插队"的根因（bugfind #5 @ bcdd97ce）。
      // Ethan 2026-08-15 裁定 B：held（含 cron）一律等当前工作组完整终态——唯一放行点
      // 在 loop() 的组边界（见 yieldToHeld 调用处）。
      // 2026-09-03 · 相位轮成功 ⇒ 这批成员的瞬时失败连击清零（上限按「同一相位连续」算）。
      for (const item of items) ctl.autoRetries?.delete(item.id);
      return { text, durationMs, endedAt, turnId, usage, askWaitMs, asks };
    } catch (err) {
      // 任何抛错路径 prompt 都没被引擎消化（中断/引擎锁在起轮前抛；轮中失败重发也无害）——
      // 回滚水位，别让这批聊天被永久标记为已读
      ambient.rollback();
      if (err instanceof InterruptedError) {
        // stop() 主动打断：还原 pending 由 loop 收尾统一做。
        // T104 · 关停终局已发（shutdownLogged）⇒ 收尾冻结，这里同样不许动队列项：关停的 cancel 把在跑的轮收成功、循环推进到下一相位、
        // runExclusive 因关停抛 Interrupted —— 转暂停会抢在进程退出前把 running 项改回 pending，下次开机的 reconcileOnBoot 就看不见这个孤儿
        //（1-3 起杀树经接入端、CLI 收尾更快，这条竞速从偶发变成常态）。与 finalizeRun 的冻结同一条纪律
        if (!ctl.stopRequested && !ctl.shutdownLogged) {
          // 用户手动中断但没停 run → 转暂停
          ctl.pauseRequested = true;
          for (const item of items) {
            item.status = "pending";
            item.phase = null;
            item.resumePhase = phase; // 相位定格：Continue 从被打断的相位续跑，不从头
            this.deps.db.updateQueueItem(item);
          }
          // 记下这批中断定格：之后若用户选 stop（放弃这一轮），按「stop 后从头」契约清掉。
          ctl.interruptMarkedItemIds = items.map((item) => item.id);
          // T196 grade#1 R1 · 这条路也让 `item start` 悬着过：成员回了 pending、相位定格待续跑，
          // 而日志里一个字都没有。`interrupted` 与 `stopped` 分开：前者续跑从定格相位起，后者从头。
          this.settleInterrupted(projectId, ctl, items, phase, "Interrupted by hand during this phase — paused with the phase kept for Continue.", group.id);
          this.deps.broadcastQueue(projectId);
        }
        return null;
      }
      const msg = err instanceof Error ? err.message : String(err);
      // T127 · 额度耗尽先于「判失败」：这一轮不是代码错了，是账号没额度了。
      // 走自愈（切账号 / park）并把成员回退成 pending + 相位定格——判成 failed 会让
      // 恢复按钮之后从头再跑一遍，而且 totals 里凭空多一条失败账。
      const limit = this.takeUsageLimit(ctl, startedAt, turnId);
      if (limit) {
        this.healUsageLimit(record, ctl, items, phase, limit);
        return null;
      }
      // 2026-09-03 · 瞬时失败自动退避重试（`run-failure.ts`；Meng：「列表经常跑到结尾失败，彻底杜绝」）。
      // 两周对账 17 次 failed 里 15 次是 529 过载 / CLI 被外杀——重试就好，却统统落 failed 等人按恢复。
      // 排在额度自愈**之后**（额度耗尽不是重试能治的）、failGroup **之前**；上限内成员回 pending +
      // 相位定格，loop 退避后从同一相位续；超上限走下面 failGroup 原语义，错误文案点名重试已用尽。
      const verdict = classifyRunFailure(msg);
      // 2026-09-23 · cli-session 的 mid-turn close reject 随 Error 带结构化 `proc`（code/signal/exitKind + incident/nth）：重试 WARN 直接摊开，不必再从 message 里抠。
      // review A1：API 错误路（`CLI turn errored …: API Error: 529`）的 proc 只有 pid/uptimeMs/turnMs/readyMs —— 进程没退出，不编一个全 null 的 exit。
      const proc = err && typeof err === "object" ? (err as { proc?: Record<string, unknown> }).proc : undefined;
      const exitKind = proc?.["exitKind"];
      const exit = proc && typeof exitKind === "string"
        ? {
          code: proc["code"] ?? null, signal: proc["signal"] ?? null, exitKind,
          ...(typeof proc["incident"] === "string" ? { incident: proc["incident"] } : {}),
          ...(typeof proc["nth"] === "number" ? { nth: proc["nth"] } : {}),
        }
        : null;
      const retry = verdict.kind === "permanent" ? null : this.scheduleAutoRetry(projectId, ctl, items, group, phase, verdict, msg, turnId, exit);
      if (retry === "scheduled") return null;
      const exhausted = retry === "exhausted" ? ` (after ${AUTO_RETRY_MAX} automatic retries — ${verdict.label})` : "";
      for (const item of items) ctl.autoRetries?.delete(item.id);
      // T99 · 这条失败路真实跑过（组已开跑）——item end 的 ms 必须仍是整条 item 墙钟，
      // 此前漏传起点会打出 ms:0（Z1 格实测 1.2s 的失败 run 报 0）。
      this.failGroup(projectId, items, phase, `Execution error${exhausted}: ${msg.slice(0, 300)}`, turnId || undefined, ctl.groupStartedAt, group.id);
      return null;
    } finally {
      ctl.engineTurnInFlight = false;
    }
  }

  /**
   * Auto-Run 的协作让路窗口。run/state 保持原值；只打开 yielding，让 B22 守卫在这个
   * 窗口内放行完整 held FIFO，排空完成才关窗。
   * T105 起唯一调用点是 loop() 的**组边界**（当前组全员终态后、下一组首轮前）——
   * 引擎轮出口/分组轮出口不再让路（那是 bugfind #5 的根因位）。
   */
  /** 等 ChatAssistant 的在途/起跑窗聊天轮收尾（loop 入口唯一调用点）。轮询而非事件：
   *  判据横跨 running/timers/pendingTyping 三个内部集合，事件化要在助手侧开三个钩子；
   *  这里 750ms 一拍、只在「点 play 时正聊着」的窗口内空转，代价可忽略。
   *  stop/pause/dispose 任一落下立即退出，由调用方按各自语义收尾。 */
  private async waitForAssistantIdle(projectId: string, ctl: RunCtl): Promise<void> {
    const t0 = Date.now();
    let noticed = false;
    while (
      !ctl.disposed && !ctl.stopRequested && !ctl.pauseRequested &&
      this.deps.assistantBusy?.(projectId) === true
    ) {
      // 2026-09-23 · 等过阈值恰打一行（点名在等哪一轮）：从前这段 750ms 轮询零日志，run start 之后可以静默十几分钟
      if (!noticed && Date.now() - t0 >= AUTORUN_IDLE_WAIT_NOTICE_MS) {
        noticed = true;
        log.info("auto-run waiting for chat turn to finish", { project: projectId, waitedMs: Date.now() - t0, turnId: this.deps.assistantTurnId?.(projectId) ?? null });
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 750));
    }
  }

  private async yieldToHeld(record: ProjectRecord, ctl: RunCtl): Promise<boolean> {
    if (ctl.disposed || ctl.stopRequested) return false;
    if (ctl.pauseRequested) return true;
    const abort = new AbortController();
    ctl.yielding = true;
    ctl.yieldAbort = abort;
    this.deps.broadcastRun(record.id);
    try {
      await this.deps.drainHeldForYield(record, abort.signal);
    } finally {
      // stop/dispose 可能已同步关窗并换掉句柄；旧窗口不得把新状态写回来。
      if (ctl.yieldAbort === abort) {
        ctl.yieldAbort = undefined;
        ctl.yielding = false;
        if (!ctl.disposed) this.deps.broadcastRun(record.id);
      }
    }
    return !ctl.disposed && !ctl.stopRequested;
  }

  /** 闸的差异面 —— 收敛环本身（排 pass / 记 runLog / 标记缺失放行 / 升级轮）是一份代码，键入 `GatePhase`：
   *  再加一道闸时这张表少配一项是 tsc 错误（phase 数组的三份拷贝就是这么漂开的，见 shared/run-phases.ts）。 */
  private static readonly GATES: Record<
    GatePhase,
    {
      /** 本 pass 报数（null = 标记缺失 → 按收敛放行并记警告，与漏 DONE 同哲学） */
      parse: (text: string) => number | null;
      /** 报数标记名，用于"标记缺失"那条 runLog */
      marker: string;
      /** 人话名字，进聊天播报 */
      noun: string;
      /** 报数 > 0 时那句播报里对"一条"的量词 */
      unit: string;
      /** 未收敛时"再排一轮"的说法（给人读的，进聊天播报）。 */
      again: string;
      escalation: (item: QueueItem, last: number, passes: number, elapsed: string) => string;
    }
  > = {
    // review 是唯一的闸（2026-10-25 起验收核对也在它的 lens 里）；安全阀是连续 MAX_GATE_PASSES 个 pass 不收敛就走升级轮问人，不会无限磨。
    review: {
      parse: parseReviewRequired,
      marker: "REVIEW_REQUIRED",
      noun: "Review",
      unit: "required issue(s)",
      again: "re-review scheduled",
      escalation: buildReviewEscalationPrompt,
    },
  };

  /** 闸的收敛环（编排器驱动）。
   *  review：run 内首个 pass mode=fresh（ctl.reviewFreshUsed 管粒度），其后含跨 item 一律
   *  mode=resume（直传给 review skill，跳过其 Step 1 按钮）。
   *  报数 > 0 → 再排一 pass；连续 MAX_GATE_PASSES 个 pass 不收敛 → 升级轮 ask_user，
   *  答完重置计数继续。返回闸从哪个出口关的（T328 · `GateExit`：收敛 / 人按验收通过 / 总预算），false = 没关上（stop / 失败）。 */
  private async runGate(
    record: ProjectRecord,
    ctl: RunCtl,
    items: QueueItem[],
    group: AutoRunGroup,
    phase: GatePhase,
    positionBase: string,
    /** T94 · 上游算好的提交者尾注（身份 + 语言指令）。**传成品而不是原料**：闸内两处
     *  （复跑 pass / 升级轮）与主轮共用同一根字符串，谁都没有机会各拼一份。 */
    directive: string,
    groupCtx?: WorkGroupPromptContext,
  ): Promise<GateExit | false> {
    const projectId = record.id;
    const leader = items[0]!;
    const cfg = AutoRunOrchestrator.GATES[phase];
    let pass = 0;
    let sinceEscalation = 0;
    for (;;) {
      if (ctl.stopRequested || ctl.shutdownLogged) return false;
      pass += 1;
      sinceEscalation += 1;
      // fresh 按 run 粒度：点击 Build/Fix 后的第一个 review pass 用 fresh，其后一律 resume
      const mode: "fresh" | "resume" = ctl.reviewFreshUsed ? "resume" : "fresh";
      ctl.reviewFreshUsed = true;
      for (const item of items) {
        item.phase = phase;
        this.deps.db.updateQueueItem(item);
      }
      this.deps.broadcastQueue(projectId);
      this.deps.broadcastRun(projectId);

      // ── T178 · 闸宿主化（2026-08-26 Meng 拍板①）：宿主代跑独立管线 ────────────
      // review：宿主跑 prefetch|cli（档位随风险档：low quick / medium standard / high 或 [strict] thorough + 安全角度；standard 起 refuter 投票，
      //        REFUTED 的已拿掉；条目立项原文随 stdin 交给 reviewer，验收 lens 对着它核）
      //        ——0 finding 且机器块完好 ⇒ 机械写 AUDIT.md（继承裁定半区 + 追加全绿行，绝不清账）零引擎轮收口；只剩 minor ⇒ 同样机械收口、
      //        minor 逐条记进 `## Carry-over`（T320 B2）；有 critical / major ⇒ 引擎轮从 SKILL.md Step 3（复核）起步，报数契约与 legacy 同一份。
      // 宿主管线缺席/失败 ⇒ null ⇒ 本 pass 回退 legacy 模型自跑路径（fail-open 到旧行为，闸从不因宿主化变松）。
      //
      // T320 (B1) · **Verify 与宿主管线同时起跑**：从前先等 Verify（实测 10 支约 3.5 分）再起管线，两段墙钟相加；现在一起起、两者都回来才往下判。
      // 管线不改项目树（reviewer / protego 都只读），所以管线跑完后那次 Verify 刷新按指纹复用、不再真跑。两者各持一把 abort 句柄
      //（`ctl.verifyAbort` / `ctl.hostGateAbort`），stop/pause 经 `abortYield` 一起打断。
      // T320 · 闸结论绑定树：管线起跑前记下 Verify 口径的树身份（`verifyInputs().tree`）。并行的 Verify 可能改树
      //（`verify:prepare` 重新生成被跟踪的 client/relay/imd/genki-imd-host.js），那时 reviewer 的 prefetch 读的是改之前的那棵 ——
      // 下面两者都回来后再比一次，变了就作废这份结论。
      const gateTree = this.deps.gateHost ? await this.reviewTreeOf(record, items, group) : null;
      // 读树要等文件系统：喊停可能正落在这一段 —— 那时管线的 abort 句柄还不存在，`abortYield` 打断不到它 ⇒ 起管线之前再看一眼
      if (ctl.stopRequested || ctl.shutdownLogged) return false;
      const pipeline = this.deps.gateHost
        ? this.hostGatePass(record, ctl, items, group, phase, pass, mode)
        : Promise.resolve({ hostReview: null, ms: 0, endedAt: Date.now() });
      let verifyFloor: number;
      try {
        verifyFloor = (await this.currentVerify(record, ctl, items, group, { phase, pass })).floor;
      } catch (err) {
        // Verify 自己炸了（不是红，是异常）：管线不许在后台接着跑 —— 打断、等它收尾，再把异常照旧抛出去
        ctl.hostGateAbort?.abort();
        await pipeline;
        throw err;
      }
      const first = await pipeline;
      let { hostReview, ms: pipelineMs, endedAt: pipelineEndedAt } = first;
      if (ctl.stopRequested || ctl.shutdownLogged) return false;
      // A host reviewer can take minutes; refresh if the tree changed while it was running（没变 ⇒ 按指纹复用，不真跑）。
      verifyFloor = (await this.currentVerify(record, ctl, items, group, { phase, pass })).floor;
      if (ctl.stopRequested || ctl.shutdownLogged) return false;
      if (hostReview) {
        const note = (summary: string): void => {
          for (const item of items) {
            item.runLog = [...item.runLog, { at: Date.now(), phase: "note", summary }];
            this.deps.db.updateQueueItem(item);
          }
          this.deps.broadcastQueue(projectId);
        };
        if (gateTree === null) {
          // 起跑前就取不到树身份（没有 git 清单、子模块 / 嵌套仓等没有可靠快照的输入）：之后的比较无从谈起 ⇒ 不机械关闸，
          // 覆盖记为没认证，引擎复核轮对着当前的树判（与「重跑期间又变了」同一条出口）
          note("Host review not closed mechanically: the tree could not be fingerprinted before the reviewer started (no git file list, or a submodule / nested repository without a reliable snapshot), so its verdict is not bound to the current tree — the engine review turn adjudicates it.");
          hostReview = { ...hostReview, coverageComplete: false };
        } else {
          // T320 · 树在管线跑的时候变了 ⇒ 这份结论审的不是现在这棵树：作废，同一 pass 里对着已经稳定下来的树重跑一次管线
          //（Verify 刚刚按新树刷新过，重跑之后那次刷新按指纹复用）。重跑期间树又变了 / 读不到 ⇒ 不机械关闸（覆盖记为没认证）。
          const settled = await this.reviewTreeOf(record, items, group);
          if (settled !== null && settled !== gateTree) {
            note(`Host review discarded: the tree changed while the reviewer ran (${gateTree.slice(0, 8)} → ${settled.slice(0, 8)}); rerunning the pipeline.`);
            // 作废的那一趟照样占了墙钟：单独一条计时行（at = 它真正结束的时刻），pass 行只带重跑那一趟
            this.hostPipelineLine(projectId, items, phase, `host pipeline discarded · pass ${pass} · reviewer · ms ${first.ms} · reason tree_changed`, first.ms, first.endedAt);
            const again = await this.hostGatePass(record, ctl, items, group, phase, pass, mode);
            hostReview = again.hostReview;
            pipelineMs = again.ms;
            pipelineEndedAt = again.endedAt;
            if (ctl.stopRequested || ctl.shutdownLogged) return false;
            verifyFloor = (await this.currentVerify(record, ctl, items, group, { phase, pass })).floor;
            if (ctl.stopRequested || ctl.shutdownLogged) return false;
            const after = hostReview ? await this.reviewTreeOf(record, items, group) : settled;
            if (hostReview && after !== settled) {
              note(after === null
                ? "Host review not closed mechanically: the tree could not be re-read after the rerun reviewer finished, so its verdict is not bound to the current tree — the engine review turn adjudicates it."
                : `Host review not closed mechanically: the tree changed again while the rerun reviewer ran (${settled.slice(0, 8)} → ${after.slice(0, 8)}) — the engine review turn adjudicates it against the current tree.`);
              hostReview = { ...hostReview, coverageComplete: false };
            }
          } else if (settled === null) {
            note("Host review not closed mechanically: the tree could not be re-read after the reviewer finished, so its verdict is not bound to the current tree — the engine review turn adjudicates it.");
            hostReview = { ...hostReview, coverageComplete: false };
          }
        }
      }
      // review 事实：reviewer 机器块里的 major/critical 数。refuter 判 REFUTED 的 finding 宿主已从结构化清单拿掉（gate-host `splitRefutedFindings`）：
      // 不计 major、不进清洁判定；混合结果时修复 prompt 把它们单列成 informational 段（templates `buildHostReviewPrompt`），这里只留一条 runLog。
      /** 本 pass 宿主 reviewer 仍报的 major 数（进宿主 pass 行）。 */
      const passMajors = hostReview ? majorFindingCount(hostReview.findings) : 0;
      if (hostReview) {
        const refuted = hostReview.refuted ?? [];
        const notes: string[] = [];
        if (refuted.length > 0) {
          notes.push(`Reviewer findings refuted by the verifier (not posted as findings): ${refuted.map((f) => `${f.title} — ${f.refuterNote?.trim() || "(no refuter note)"}`).join("; ")}`);
        }
        // T320 (D) · 安全角度的只读扫描（protego）：没跑成 ⇒ 一条 note（不算 finding、不挡闸）；跑成且有 high ⇒ 已合成 `protego:` major 进清单
        const security = hostReview.security;
        if (security && !security.ran) notes.push(`Protego security scan did not run on review pass ${pass}: ${summarizeForLog(security.report || "no output", 300)} — no security finding was synthesized; the reviewer's own security angle still ran.`);
        else if (security && security.highCount > 0) notes.push(`Protego security scan on review pass ${pass}: ${security.highCount} high finding(s) in the changed files, ${hostReview.findings !== null ? "posted as `protego:` major findings" : "listed in the security report (the reviewer's machine block was damaged, so they are not in the structured list)"}.`);
        for (const summary of notes) {
          for (const item of items) {
            item.runLog = [...item.runLog, { at: Date.now(), phase: "note", summary }];
            this.deps.db.updateQueueItem(item);
          }
        }
        if (notes.length > 0) this.deps.broadcastQueue(projectId);
      }
      if (hostReview) {
        // 2026-09-13 · 红 Verify 不许被「reviewer 零 finding」机械关闸绕过：verifyFloor>0 时照走引擎轮，
        // 报数按 max(自报, floor) 顶上去（下面 legacy 半边的既有语义）。
        const clean = isCleanHostReview(hostReview) && verifyFloor === 0;
        if (clean) {
          // 机械写入必须**继承裁定半区**：覆盖式清账会让 standing-adjudication 账本蒸发、
          // "同条 finding 复报 18 轮"复燃（A 案治的病）。写入失败不改闸的结论——关闸的凭据
          // 是 reviewer 的 0 finding，不是这次落盘；失败如实留痕。
          const audit = await this.deps.gateHost!.allGreenAudit({ projectPath: record.path, projectId: record.id, outcome: hostReview });
          if (audit.shas) await this.restampVerifyAfterHostAudit(record, ctl, items, group, audit.shas);
          const note = `${cfg.noun} closed by the host-run reviewer on pass ${pass}: 0 findings — no engine turn was needed. AUDIT.md ${audit.ok ? "updated mechanically (adjudication ledger inherited verbatim + all-green line appended) and committed" : `mechanical update FAILED: ${audit.detail} — recorded here; the reviewer's clean verdict still closes the gate`}.`;
          for (const item of items) {
            logGateVerdict(projectId, groupCtx ? { item: item.id, group: group.id, members: items.map((i) => i.id) } : { item: item.id }, phase, cfg.marker, 0, 0, pass, /* closes */ true);
            item.runLog = [...item.runLog,
              { at: pipelineEndedAt, phase, summary: `[pass ${pass} · ${mode} · host review] reviewer returned 0 findings (machine block intact)`, durationMs: pipelineMs },
              { at: Date.now(), phase: "note", summary: note },
            ];
            this.deps.db.updateQueueItem(item);
          }
          this.deps.broadcastQueue(projectId);
          this.say(projectId, note, { tone: "success", icon: "check" });
          return "converged";
        }
        // T320 (B2) · **只剩 minor 也机械关闸**：投票之后没有 critical / major、机器块完好、覆盖完整、Verify 绿 ⇒ 不起引擎轮，
        // minor 逐条（标题 / 位置 / reviewer 原文 / refuter 票）写进 AUDIT.md 裁定半区的 `## Carry-over`，与全绿行同一次 pathspec commit。
        // 实测引擎复核轮对只有 minor 的 pass 几乎总是报 0、只多一轮墙钟。`majorFindings` 不因这一 pass 增加（它没有 major）。
        // 写入失败 ⇒ 不关闸、照走引擎复核轮（carry-over 是这条出口唯一的交付物，落不了盘就不能只留在 runLog 里）。
        if (verifyFloor === 0 && isMinorOnlyHostReview(hostReview)) {
          const minors = hostReview.findings!;
          const audit = await this.deps.gateHost!.allGreenAudit({ projectPath: record.path, projectId: record.id, outcome: hostReview, carryOver: minors });
          if (audit.shas) await this.restampVerifyAfterHostAudit(record, ctl, items, group, audit.shas);
          if (audit.ok) {
            const note = `Review closed mechanically on pass ${pass}: ${minors.length} minor finding(s) recorded as carry-over in AUDIT.md — no engine turn.`;
            for (const item of items) {
              logGateVerdict(projectId, groupCtx ? { item: item.id, group: group.id, members: items.map((i) => i.id) } : { item: item.id }, phase, cfg.marker, 0, 0, pass, /* closes */ true);
              item.runLog = [...item.runLog,
                { at: pipelineEndedAt, phase, summary: `[pass ${pass} · ${mode} · host review] reviewer returned ${minors.length} minor finding(s) and no critical/major (machine block intact, coverage complete): ${minors.map((f) => f.title).join("; ")}`, durationMs: pipelineMs },
                { at: Date.now(), phase: "note", summary: note },
              ];
              this.deps.db.updateQueueItem(item);
            }
            this.deps.broadcastQueue(projectId);
            this.say(projectId, `${cfg.noun} closed mechanically on pass ${pass}: ${minors.length} minor finding(s) carried over in AUDIT.md — no engine turn was needed.`, { tone: "success", icon: "check" });
            return "converged";
          }
          const failed = `Review pass ${pass} returned only minor findings, but the mechanical carry-over write FAILED (${audit.detail}) — the engine review turn records them instead.`;
          for (const item of items) {
            item.runLog = [...item.runLog, { at: Date.now(), phase: "note", summary: failed }];
            this.deps.db.updateQueueItem(item);
          }
          this.deps.broadcastQueue(projectId);
        }
      }

      // T320 (A) · 宿主 reviewer 回来了但闸没机械关上（有 critical / major、覆盖或机器块不完整、或 Verify 红）：引擎复核轮之前先落一条宿主 pass 行，
      // 带管线墙钟 —— 否则这一段时间在 runLog 里没有任何条目认领。at = 管线真正结束的时刻（行落在 Verify 刷新之后）。
      if (hostReview) {
        const n = hostReview.findings?.length ?? null;
        const summary = `[pass ${pass} · ${mode} · host review] reviewer returned ${n === null ? "no usable machine block" : `${n} finding(s) (${passMajors} critical/major)`}${hostReview.dropped ? " · some machine output dropped" : ""}${hostReview.coverageComplete ? "" : " · coverage not certified"}${verifyFloor > 0 ? ` · host verify floor=${verifyFloor}` : ""} — the engine review turn follows`;
        for (const item of items) {
          item.runLog = [...item.runLog, { at: pipelineEndedAt, phase, summary, durationMs: pipelineMs }];
          this.deps.db.updateQueueItem(item);
        }
        this.deps.broadcastQueue(projectId);
      }
      const passPosition = `${positionBase} · pass ${pass}`;
      // T320 · 风险档选定的档位 / 安全角度 / ai-common-bugs 随 pass 上下文走：宿主 reviewer 失败 / 不可用、本 pass 回落引擎自跑时（buildPhasePrompt），
      // 引擎的参数化调用带同一套 cli 旗标（宿主那一趟会用的 `--depth=` / `--angle=security` / `--common-bugs=`），不按缺省 standard 关掉高风险组的闸。
      // 路径换成引擎那台机器上的（与宿主 argv 同一个翻译口；换不出 ⇒ 不带这个旗标）。
      const risk = ctl.risk;
      const rvCtx = {
        mode,
        pass,
        ...(ctl.groupBaseSha ? { baseSha: ctl.groupBaseSha } : {}),
        ...(risk ? { depth: risk.depth, securityAngle: risk.securityAngle, commonBugsPath: seatFlagPath({ projectId: record.id }, risk.commonBugsPath) } : {}),
      };
      const prompt = hostReview
        ? buildHostReviewPrompt(leader, passPosition, rvCtx, hostReview, groupCtx)
        : buildPhasePrompt(leader, phase, passPosition, undefined, rvCtx, groupCtx);
      const turn = await this.phaseTurn(record, ctl, items, group, phase, prompt + directive);
      if (turn === null) return false;
      const text = turn.text;

      const marker = parseMarker(text);
      if (marker.status === "blocked") {
        return this.failBlockedGroup(projectId, items, phase, marker.reason, turn.turnId, ctl.groupStartedAt, group.id);
      }
      // Repair turns may change the test inputs. Apply the fresh floor before recording unresolved
      // findings, so a repaired initial failure cannot trigger another pass.（按指纹比：修复轮没改文件就复用上一份全绿）
      verifyFloor = (await this.currentVerify(record, ctl, items, group, { phase, pass })).floor;
      if (ctl.stopRequested || ctl.shutdownLogged) return false;
      // T87 · **客观下限压在模型自报之上**。这一步刻意放在 `count === null`（标记缺失 ⇒ 现行按
      // 收敛放行）与 `count === 0` 两个出口**之前**：只在"parse 出了数字"那条分支上取 max，
      // 模型只要不写这行标记就能把红掉的脚本绕过去 —— 那正是本功能要堵的洞。
      // verifyFloor === 0 时 `count` 与改动前逐字相同（含 null 保持 null），行为零变化。
      const reported = cfg.parse(text);
      const count = verifyFloor > 0 ? Math.max(reported ?? 0, verifyFloor) : reported;
      // T88 · 闸结论埋点：gate 名 + **模型自报的解析值** + pass 序号，`null` 照实打（不 `?? 0`）。
      // `count`（含 T87 客观下限的生效值）作为 `effective` 只在与自报值不同时附上 —— 只打生效值
      // 的话，"模型报 0、宿主顶成 1"这一刻在日志里就看不出来了。埋点只读不回流。
      for (const item of items) {
        // T222 · count 为 null（标记缺失按收敛放行）或 0 ⇒ 本 pass 关闸 ⇒ 结论折入下一条生命周期行；
        // 否则后面是修复轮，verdict 原行仍 info。锚点 `reported, count, pass, …);` 身份不变（telemetry B4）。
        logGateVerdict(projectId, groupCtx ? { item: item.id, group: group.id, members: items.map((i) => i.id) } : { item: item.id }, phase, cfg.marker, reported, count, pass, count === null || count === 0);
      }
      if (verifyFloor > 0 && (reported ?? 0) < verifyFloor) {
        for (const item of items) {
          item.runLog = [...item.runLog, {
            at: Date.now(),
            phase: "note",
            summary: `Host verify evidence overrides the self-reported count on pass ${pass}: model said ${reported === null ? `no ${cfg.marker} marker` : String(reported)}, host-run Verify scripts failed ⇒ ${cfg.marker} treated as ${count}.`,
          }];
          this.deps.db.updateQueueItem(item);
        }
        this.deps.broadcastQueue(projectId);
      }
      for (const item of items) {
        item.runLog = [...item.runLog, {
          // T320 · at = 引擎轮真正结束的时刻（`phaseTurn` 的 endedAt），不是落行时刻：这一行等修复轮之后那次 Verify 跑完才落，
          // 取落行时刻会让账本把串行的「修复轮 → Verify」画成重叠的两段
          at: turn.endedAt,
          phase,
          summary:
            `[pass ${pass} · ${mode}${count === null ? "" : ` · required=${count}`}] ` +
            summarizeForLog(text) +
            (marker.status === "missing" ? " (completion marker was missing; treated as done)" : ""),
          durationMs: turn.durationMs,
          ...(turn.usage ? { usage: turn.usage } : {}),
        }];
        this.deps.db.updateQueueItem(item);
      }
      this.deps.broadcastQueue(projectId);

      if (count === null) {
        for (const item of items) {
          item.runLog = [...item.runLog, { at: Date.now(), phase: "note", summary: `${cfg.marker} marker missing on pass ${pass} — treated as converged.` }];
          this.deps.db.updateQueueItem(item);
        }
        this.deps.broadcastQueue(projectId);
        return "converged";
      }
      if (count === 0) {
        if (pass > 1) this.say(projectId, `${cfg.noun} converged on pass ${pass}: 0 ${cfg.unit}.`, { tone: "success", icon: "check" });
        return "converged";
      }
      // **两个提前出口（预算 / 升级轮）都必须排在"下一 pass 已排"那句播报之前**：
      // 先说"pass N+1 已排"再退出，播报本身就成了假话（聊天里留下一个永远不会发生的
      // pass）。预算路径一开始就修对了；升级轮的人工关闸是后加的出口，同一条理由适用。
      if (pass >= AutoRunOrchestrator.MAX_GATE_TOTAL_PASSES) {
        return this.budgetStopGate(projectId, items, group, phase, cfg, pass, count, text);
      }

      if (sinceEscalation >= AutoRunOrchestrator.MAX_GATE_PASSES) {
        this.say(projectId, `${cfg.noun} has not converged after ${pass} passes — asking how to proceed.`, { tone: "warn", icon: "alert" });
        const escItem = groupCtx
          ? { ...leader, id: group.id, title: `${group.id} (${items.map((item) => item.title).join(" | ")})`, detail: group.connection }
          : leader;
        const escTurn = await this.phaseTurn(record, ctl, items, group, phase, cfg.escalation(escItem, count, pass, gateElapsedLabel(leader, phase)) + directive);
        if (escTurn === null) return false;
        const esc = escTurn.text;
        const escMarker = parseMarker(esc);
        if (escMarker.status === "blocked") {
          return this.failBlockedGroup(projectId, items, phase, escMarker.reason, escTurn.turnId, ctl.groupStartedAt, group.id);
        }
        verifyFloor = (await this.currentVerify(record, ctl, items, group, { phase, pass })).floor;
        if (ctl.stopRequested || ctl.shutdownLogged) return false;
        for (const item of items) {
          item.runLog = [...item.runLog, {
            at: escTurn.endedAt,
            phase,
            summary: `[escalation after pass ${pass}] ${summarizeForLog(esc)}`,
            durationMs: escTurn.durationMs,
            ...(escTurn.usage ? { usage: escTurn.usage } : {}),
          }];
          this.deps.db.updateQueueItem(item);
        }
        this.deps.broadcastQueue(projectId);
        // **人选了「验收通过」这条出口**：升级轮的第三个选项要求按当前树核对每项处置并以
        // 报数 0 收尾（只有仍未解决项才写 carry-over；见 templates.ts）。在此之前升级轮的回复根本没被
        // 解析 —— 两个选项都只能让环继续转，人被问了却没有停止按钮（实测一个 item 问了 4 次）。
        //
        // **只认字面 0，不认标记缺失**：`null` 是"这轮没报数"，把它读成收敛等于让"没答"
        // 与"通过"同义 —— 那正好是本仓最高频的那类缺陷（判据比它那句话少问一层）。
        // pass 轮的缺失放行是另一回事：那里模型确实跑完了闸，只是漏了尾行。
        if (cfg.parse(esc) === 0) {
          const note = `${cfg.noun} closed by decision after pass ${pass} — latest-pass findings were reconciled and their current dispositions recorded.`;
          const disposition = gateExitDisposition(phase, count, text, esc);
          for (const item of items) {
            item.runLog = [...item.runLog, { at: Date.now(), phase: "note", summary: `${note}\n\n${disposition}` }];
            this.deps.db.updateQueueItem(item);
          }
          this.deps.broadcastQueue(projectId);
          this.say(projectId, note, { tone: "success", icon: "check" });
          // T328 · 默认通道这一行答得出：谁放行（升级轮里答的那张卡）、第几 pass、剩几条（最后一 pass 的报数，含宿主 Verify 下限）、等卡多久
          const decision = escTurn.asks.at(-1) ?? null;
          for (const item of items) {
            logGateClosedByDecision(projectId, groupCtx ? { item: item.id, group: group.id, members: items.map((i) => i.id) } : { item: item.id }, {
              gate: phase,
              pass,
              unresolved: count,
              askId: decision?.askId ?? null,
              by: decision?.by ?? null,
              waitMs: escTurn.askWaitMs,
            });
          }
          return "owner_accepted";
        }
        sinceEscalation = 0;
      }
      this.say(projectId, `${cfg.noun} pass ${pass}: ${count} ${cfg.unit} — ${cfg.again} (pass ${pass + 1}).`, { tone: "warn", icon: "alert" });
    }
  }

  /**
   * T320 (B1) · 一个闸 pass 的宿主管线（reviewer），与同一 pass 的 Verify **同时**起跑（调用方 Promise 并行）。
   * 自己一把 abort 句柄（`ctl.hostGateAbort`）：stop/pause 经 `abortYield` 与 Verify 那把一起打断。永不抛：异常按旧语义收成 null
   *（review 回退 legacy 模型自跑路径）。
   * T320 · run 已喊停 ⇒ 不起管线（null、ms 0、不落行）：喊停若落在起跑之前的 await 里（读树、刷安全范围），`abortYield` 那时没有这把句柄可打断，
   * 新起的 reviewer 拿的是一把没人会 abort 的 signal。起了而没拿到判定（失败 / 中止 / 没有判定）⇒ 落一条计时行 `host pipeline failed · …`。
   * `endedAt` = 管线真正结束的时刻（pass 行的 `at` 用它，不用落行时刻）。
   */
  private async hostGatePass(
    record: ProjectRecord,
    ctl: RunCtl,
    items: QueueItem[],
    group: AutoRunGroup,
    phase: GatePhase,
    pass: number,
    mode: "fresh" | "resume",
  ): Promise<{ hostReview: HostReviewOutcome | null; ms: number; endedAt: number }> {
    const gateHost = this.deps.gateHost!;
    const projectId = record.id;
    const cfg = AutoRunOrchestrator.GATES[phase];
    const risk = ctl.risk;
    const refused = (): { hostReview: null; ms: number; endedAt: number } => ({ hostReview: null, ms: 0, endedAt: Date.now() });
    if (ctl.stopRequested) return refused();
    // 句柄先挂上再做起跑前的 await：这段时间里的 stop / pause（`abortYield`）与 Verify 抛异常（runGate 的 catch）都打断得到它
    const abort = new AbortController();
    ctl.hostGateAbort = abort;
    // T320 · 安全扫描的范围每个 pass 现取（档位照用组入口算的那份）：review 修复轮新加 / 新提交的文件也要算进「本组改动」，
    // 否则 protego 在修复文件里的 blocking 命中会被当成范围外丢掉。现取失败 ⇒ 退回组入口那份。
    let securityScope: readonly string[] | null = risk?.paths ?? null;
    if (risk?.securityAngle) {
      securityScope = (await changedPathsSince({ projectId: record.id }, record.path, ctl.groupBaseSha ?? ctl.gateCheckpoint?.baseSha ?? null)) ?? securityScope;
      if (ctl.stopRequested || abort.signal.aborted) {
        if (ctl.hostGateAbort === abort) ctl.hostGateAbort = undefined;
        return refused();
      }
    }
    // 2026-09-01（Meng 报）：宿主管线一跑最长 45 分钟，期间聊天零输出 —— 上一条若恰是
    // warn 调的降档说明，整个 run 看起来就是"报错后死掉"（T198 那次实际活着，被人工打断
    // 两回）。起跑先播一句，面板转圈从此有下文可对照。纯播报，不改任何判定。T320 (D) · 这一句带风险档与档位。
    const reviewDepth = risk ? ` (depth ${risk.depth}${risk.securityAngle ? " + security angle" : ""})` : "";
    this.say(
      projectId,
      `${cfg.noun} pass ${pass}: the host is running the independent reviewer pipeline${reviewDepth} in the background (up to ${Math.round(HOST_GATE_TIMEOUT_MS / 60_000)} min; no chat output until it returns) — the run is alive.${risk ? ` Risk tier: ${risk.tier}.` : ""}`,
      { tone: "running", icon: "play" },
    );
    const startedAt = Date.now();
    let hostReview: HostReviewOutcome | null = null;
    /** 没拿到判定的缘由（进 `host pipeline failed` 行）。 */
    let failure = "no-verdict";
    try {
      hostReview = await gateHost.review({
        projectPath: record.path,
        projectId: record.id,
        fresh: mode === "fresh",
        baseSha: ctl.groupBaseSha ?? null,
        // T320 (D) · 档位随风险档：low → quick、medium → standard、high 或 [strict] → thorough（high 另加安全角度，含 protego 只读扫描，命中只算本组改动里的文件）
        depth: risk?.depth ?? "standard",
        securityAngle: risk?.securityAngle ?? false,
        commonBugsPath: risk?.commonBugsPath ?? null,
        securityScope,
        // 条目立项原文：reviewer 的验收 lens 对着它核（PLAN 的验收框只是实现者的自述）
        acceptance: this.reviewAcceptanceOf(items, group),
        signal: abort.signal,
      });
      if (hostReview && !hostReview.ok) {
        log.warn("host review failed — falling back to the model-run path", { project: projectId, pass, error: hostReview.error });
        this.say(projectId, `Review pass ${pass}: the host reviewer failed; this pass will use the model-run review path.`, { tone: "warn", icon: "alert" });
        hostReview = null;
        failure = "reviewer-failed";
      }
    } catch (err) {
      log.warn("host gate pass failed — falling back to the model-run path", { project: projectId, phase, err: String(err) });
      hostReview = null;
      failure = "error";
    } finally {
      if (ctl.hostGateAbort === abort) ctl.hostGateAbort = undefined;
    }
    // T320 (A) · 管线这一趟的墙钟（量在 review 的 await 两侧）：进这一 pass 的宿主 pass 行的 durationMs，账本据此算 reviewer 的耗时
    const endedAt = Date.now();
    const ms = endedAt - startedAt;
    // T320 · 没拿到判定的一趟（失败、被 stop / pause 打断、没有判定）照样占了墙钟：回落 / 提前退出之前先落一条计时行，
    // 否则账本的闸墙钟与总墙钟里没有这一段（成功的那趟由调用方的 pass 行认领）
    if (!hostReview) {
      this.hostPipelineLine(projectId, items, phase, `host pipeline failed · pass ${pass} · reviewer · ms ${ms} · reason ${abort.signal.aborted ? "aborted" : failure}`, ms, endedAt);
    }
    return { hostReview, ms, endedAt };
  }

  /** T320 · 宿主管线一趟没被 pass 行认领的计时行（`host pipeline failed · …` / `host pipeline discarded · …`；相位 = 闸，at = 那一趟真正结束的时刻）。 */
  private hostPipelineLine(projectId: string, items: QueueItem[], phase: GatePhase, summary: string, durationMs: number, at: number): void {
    for (const item of items) {
      item.runLog = [...item.runLog, { at, phase, summary, durationMs }];
      this.deps.db.updateQueueItem(item);
    }
    this.deps.broadcastQueue(projectId);
  }

  /**
   * T320 (D) · 本组的风险档：第一道闸入口算一次（diff = 组开工基线以来的 tracked 改动 + 未跟踪文件；PLAN 块 `Risk:` 行只能升档），
   * 定 review 的档位（low → quick、medium → standard、high → thorough + 安全角度；条目 title / detail 带 `[strict]` 也抬到 thorough）
   * 与交给 reviewer 的 `ai-common-bugs.json`。runLog 一条 note（`risk tier: <档> — <理由>`，[strict] 另一条），档位存进闸检查点（续跑取不到 diff 时用它，不降档）。
   */
  private async ensureRiskTier(record: ProjectRecord, ctl: RunCtl, items: QueueItem[], group: AutoRunGroup): Promise<void> {
    if (ctl.risk) return;
    const baseSha = ctl.groupBaseSha ?? ctl.gateCheckpoint?.baseSha ?? null;
    const paths = await changedPathsSince({ projectId: record.id }, record.path, baseSha);
    let planRisk: RiskTier | null = null;
    try {
      const plan = await resolveVerifyPlan({ projectPath: record.path }, { itemIds: group.itemIds, ...(items.length > 1 ? { groupId: group.id } : {}) });
      planRisk = plan.risk ?? null;
    } catch {
      // 计划读不到：档位只按路径算；读故障本身由 Verify 那边留痕、压下限
    }
    let verdict: RiskTierVerdict = riskTierOf(paths ?? [], { planRisk });
    const saved = ctl.gateCheckpoint?.risk;
    if (!paths) {
      verdict = { tier: verdict.tier, reasons: ["diff-unavailable", ...verdict.reasons.filter((r) => r !== "no-paths")] };
      if (saved && RISK_TIER_ORDER[saved.tier] > RISK_TIER_ORDER[verdict.tier]) verdict = { tier: saved.tier, reasons: [...saved.reasons] };
    }
    // 2026-10-25 · 提交者标 `[strict]`（从前是独立 grader 的升级信号④）⇒ review 深度 thorough；安全角度仍只跟 high 档走
    const strict = items.some((item) => hasStrictTag(`${item.title}\n${item.detail}`));
    const depth: HostReviewDepth = strict || verdict.tier === "high" ? "thorough" : verdict.tier === "low" ? "quick" : "standard";
    let commonBugsPath: string | null = null;
    try {
      commonBugsPath = (await this.deps.gateHost?.commonBugsPath?.({ projectId: record.id })) ?? null;
    } catch {
      commonBugsPath = null;
    }
    ctl.risk = { ...verdict, planRisk, depth, securityAngle: verdict.tier === "high", commonBugsPath, paths };
    if (ctl.gateCheckpoint) {
      ctl.gateCheckpoint.risk = { tier: verdict.tier, reasons: [...verdict.reasons] };
      this.saveGateCheckpoint(ctl, items);
    }
    const summaries = [`risk tier: ${verdict.tier} — ${verdict.reasons.join(", ")}`, ...(strict ? ["review depth: thorough — the item carries a [strict] tag"] : [])];
    for (const item of items) {
      item.runLog = [...item.runLog, ...summaries.map((summary) => ({ at: Date.now(), phase: "note" as const, summary }))];
      this.deps.db.updateQueueItem(item);
    }
    this.deps.broadcastQueue(record.id);
  }

  /** 闸的预算出口：不再阻塞，item 照常往下走（返回 true = 放行）。
   *  **永远不静默**：runLog 记两条（闸自己的终局 + note）、聊天一条 —— 否则"闸按预算停了"
   *  与"闸磨到底真过了"在事后翻账时长得一模一样。推送自 T184 起不发（白名单外：run 继续
   *  下相位，不是「停下来需要人恢复」）。 */
  private budgetStopGate(
    projectId: string,
    items: QueueItem[],
    group: AutoRunGroup,
    phase: GatePhase,
    cfg: (typeof AutoRunOrchestrator.GATES)[GatePhase],
    pass: number,
    count: number,
    latestPassText: string,
  ): "budget" {
    const workLabel = items.length === 1 ? `"${items[0]!.title}"` : `${group.id} (${items.length} items)`;
    const note = `${cfg.noun} stopped at the ${AutoRunOrchestrator.MAX_GATE_TOTAL_PASSES}-pass budget: ${count} ${cfg.unit} reported still unresolved on pass ${pass} — current dispositions were recorded, ${workLabel} continues to the next phase.`;
    const at = Date.now();
    for (const item of items) {
      item.runLog = [
        ...item.runLog,
        {
          at,
          phase,
          summary: `[budget stop after pass ${pass}] ${count} ${cfg.unit} reported; dispositions recorded\n\n${gateExitDisposition(phase, count, latestPassText)}`,
        },
        { at, phase: "note", summary: note },
      ];
      this.deps.db.updateQueueItem(item);
    }
    this.deps.broadcastQueue(projectId);
    this.say(projectId, note, { tone: "warn", icon: "flag" });
    // T184 · budget stop 不是「停下来需要人恢复」（run 继续下相位），白名单外不推——留痕照旧。
    return "budget";
  }

  private failBlockedGroup(projectId: string, items: QueueItem[], phase: RunPhase, reason: string | undefined, turnId: string, startedAt?: number, groupId?: string): false {
    const detail = reason ?? "unspecified blocker";
    const browserFailure = parseBrowserProviderFailure(detail);
    const error = browserFailure && turnId
      ? formatBrowserProviderBlock({ projectId, itemId: items[0]!.id, turnId, phase }, browserFailure)
      : `BLOCKED：${detail}`;
    return this.failGroup(projectId, items, phase, error, turnId || undefined, startedAt, groupId);
  }

  /** `groupId` 只喂给 T88 的 item 结束埋点（算耗时、补组身份）。`startedAt` 除埋点外还判定
   *  一件事（2026-08-18）：有值 = 组真的跑起来过 ⇒ 写相位定格供恢复续跑；组成员资格那条
   *  前置拒绝路径没有起点（那时组还没真的开跑），传空 = 不定格并清残留。
   *  `resumeAt` 让失败相与续跑相分离（历史上服务组 rubric 契约失败：失败在 grade、能治的是
   *  rubric 相；rubric 退役后暂无调用方传它，保留这条口子给同形的「失败相 ≠ 续跑相」场景）。 */
  private failGroup(projectId: string, items: QueueItem[], phase: RunPhase, error: string, turnId?: string, startedAt?: number, groupId?: string, resumeAt?: RunPhase): false {
    const at = Date.now();
    const members = items.map((item) => item.id);
    for (const item of items) {
      item.status = "failed";
      item.phase = null;
      // 相位定格（2026-08-18 Ethan 拍板）：组真的跑起来过（startedAt 有值）才记——恢复
      // 重跑从失败的相位续（resumeAt 有值时从它续，见方法注释）。跑前拒绝（如成员快照失配，
      // startedAt 为空）没有可续的进度，反而要把上一轮可能残留的定格清掉，防止下次跳过
      // 从没跑过的相位。
      item.resumePhase = startedAt !== undefined ? (resumeAt ?? phase) : null;
      item.error = error;
      item.runLog = [...item.runLog, { at, phase, summary: error }];
      this.deps.db.updateQueueItem(item);
      // T88 · 失败收尾同样要能定位。组作业**必须 group 与 members 一起带** —— 只有成员列表的行
      // 答不出"这是哪一组"，而组失败恰恰是最需要按组回溯的时刻。
      // T99 · 失败收尾的末相位**耗时**不可比（相位可能半途被打断/未知起点）—— `ms` 仍显式 null。
      // T150 · 但**相位身份**在这里是已知事实（`phase` 就是本方法的入参，下面两行的 runLog 与
      // 聊天通知都在用它），失败原因同理（`error` 即 `item.error`）。两者以前一起被丢在
      // 埋点这最后一步：`lastPhase:null` + 无 reason ⇒ 只读日志答不出「死在哪个相位、为什么」。
      // 收口在这一处 = 所有汇进 failGroup 的失败路（执行错误 / 契约失败 / BLOCKED / 成员失配）一并受益。
      logItemEnd(
        projectId,
        items.length > 1 ? { item: item.id, group: groupId, members } : { item: item.id },
        "failed",
        startedAt ? at - startedAt : 0,
        { phase, ms: null },
        error,
      );
    }
    const ctl = this.runs.get(projectId);
    if (ctl) this.captureCompletion(ctl, items);
    this.deps.broadcastQueue(projectId);
    const workLabel = items.length === 1 ? `"${items[0]!.title}"` : `${items.length}-item group [${items.map((item) => item.id).join(", ")}]`;
    const failureText = items.length === 1
      ? `${workLabel} failed during ${PHASE_LABEL[phase]}: ${error}`
      : `${workLabel} failed together during ${PHASE_LABEL[phase]}: ${error}`;
    this.say(projectId, failureText, { tone: "danger", icon: "alert" }, turnId);
    // 2026-09-06 · 失败也推：rubric / audit 等已提交的账本同样该上远端。failGroup 是同步收尾，推送不阻塞它。
    const failedRecord = this.deps.registry.get(projectId);
    if (failedRecord) void this.pushAfterItems(failedRecord, items);
    return false;
  }

  private say(projectId: string, text: string, ui?: NoticeUi, turnId?: string): void {
    if (this.runs.get(projectId)?.disposed) return; // 已删项目不再落库
    this.deps.persistMessage({
      id: newId("m"),
      projectId,
      authorId: "orchestrator",
      authorName: "Auto-Run",
      kind: "run",
      text,
      meta: ui ? { ui } : undefined,
      turnId,
      createdAt: Date.now(),
    });
  }
}
