/**
 * Ask 注册表 — 挂起中的"需要人回答"的问题的唯一登记处。
 * MCP 长轮询入站（ask-user MCP 的 POST /internal/ask、phase_gate 的 /internal/gate）：
 * 响应挂起直到有人作答，对应 bot 侧 internal-ask-server.ts 的 pendingAsk 语义。
 */
import type { ServerResponse } from "node:http";
import type { AskOption, AskQuestion, AskRequest, GateId } from "@genkiai-studio/shared/types";
import type { MachineId } from "@genkiai-studio/shared/agent-protocol";
import { capList, MAX_ASK_QUESTIONS, salvageToolScaffolding } from "@genkiai-studio/shared/limits";
import { GATE_LABEL } from "./engine/phase.js";
import { normalizeAskAttribution, type AskAttribution, type AskOrigin } from "@genkiai-studio/shared/ask-origin";
import type { BrowserPrincipalHandle } from "./browser-access.js";
import type { AskTurnRef, ServerAskAttribution } from "./chat/chat-turns.js";
import { newId } from "./ids.js";
import { ASK_ANSWERED_QUIET_MS } from "./ask-wait-clock.js";
import { createLogger, type Span } from "./log.js";

const log = createLogger("ask");

/** gate 卡的两个固定按钮（hub 按 label 精确匹配判定 Approve）。 */
export const GATE_APPROVE_LABEL = "Approve";
export const GATE_REJECT_LABEL = "Request changes";

export interface PendingAsk {
  ask: AskRequest;
  /** 把答案送回提问方（HTTP 长轮询写回 / 本地 Promise resolve）。 */
  deliver: (answer: string) => void;
  /** 2026-09-25 决议 38 · 作答前先报「谁点的」（root 审批卡要把批准人写进放行行）；撤回/过期不喊。 */
  onAnswered?: (by: { name: string; id: string | null }, answer: string) => void;
  /**
   * 该 ask 要不要在答案后面附「提问之后的未读聊天」（ws-hub 的 FYI 块）。
   *
   * **只有送给模型的 ask 才要**（MCP register / gate）：那些答案会被模型读，捎上背景有价值。
   * **服务端自己发起的 ask（`registerLocal`）一律不要**：它的答案要被**程序**解析，
   * 附加文本就是注入。会议归档那两轮就踩了这个 —— FYI 块里任何以数字开头的行
   * （`transcriptLine` 是 `作者: 正文`，正文多行时第二行起就在行首）都会被
   * `parseIndexedSelection` 当成又勾了一项，凭空归档用户没选的条目（review #1 major，
   * 实测：只点第 1 项 → 解析出 [0,1,2]）。
   */
  chatContext: boolean;
  /**
   * A4-1 · 这条 ask 的答案是否**驱动引擎/模型轮**（MCP `register` / `registerGate` = 是；`registerLocal` 程序卡 = 否）。
   * 别人替发起人答一张驱动引擎轮的卡时要撤掉项目的云浏览器发起人（ws-hub，browser-access 同口径）；
   * `registerLocal`（会议归档那两轮）的答案是给**程序**解析的、不驱动任何引擎轮，撤了纯属误伤。
   * 与 `chatContext` 分开：**对话席**那条路是 `chatContext=false` 但仍 `modelFacing=true`（答案照样进模型）。
   */
  modelFacing: boolean;
  /**
   * 这条 ask 的**消费者还活着吗**（只有 MCP/gate 那条路有：答案要写回一个还在等的 CLI 轮）。
   *
   * 加这一条是 2026-07-30 bugfind #2 的治本位：注册那一刻有幽灵门卫
   * （`http.ts` 的 `hasLiveEngineTurn`），**作答那一刻却没有** —— 于是"askId 还在 pending、
   * 但它的父 CLI/那一轮已经死了"时，`answer()` 会 delete + deliver + 广播 `ask.done` 全部
   * "成功"：卡片正常消失、看起来点成功了，而答案写进了无主管道，**AI 永远不会继续**。
   * 这正是用户报的"挂久了再点就没作用"的那条静默分支。
   *
   * `registerLocal`（会议归档那两轮）**没有**这一条：它的消费者是本进程里的一个 Promise，
   * 不绑任何引擎轮，绑上就会被误杀。
   *
   * **对话席那条路绑的是对话轮的 nonce**（`ChatTurnRegistry.isCurrentTurnKey`）而不是
   * `liveEngineTurnToken`：两者可以并行，绑错了会在引擎轮结束时把还活着的聊天卡误杀。
   */
  liveConsumer?: () => boolean;
  /**
   * 2-3 · 这张卡的长轮询经**哪台机器**的接入端挂着（`/internal/ask` / `/internal/gate` 准入验过的会话 token 里的机器）。
   * 链路断了、D16 窗口内连回来 ⇒ 卡照挂（cb 桥的处理者跨链路活着，补发的同一个 key 去重）；窗口内没连回来 ⇒
   * `controlPlaneLost(机器)` 按「工作机失去控制面」撤回。没有（服务端自发的卡）⇒ 不随任何机器撤。与 `SeatCaller.machine` 同名同义。
   */
  machine?: MachineId;
  /** 替哪一轮问的（`chatTurns.attributionOf` 在有一轮在跑时给）：终态行带 turnId（cron 轮另带 jobId），
   *  对上同一轮的收尾行（cron：`cron task turn end`；对话轮：`CLI closed` / `Codex app-server closed`）。服务端独有，不上 `AskRequest`、不进线协议。 */
  turnRef?: AskTurnRef;
  /**
   * A4-1 · 这张面向模型的卡所属那一轮的云浏览器发起人把手（读 + 撤，`browser-access.ts`）。起轮方在注册时按**自己那条注册表**绑：
   * 引擎席 / gate = `sessions`（keyed projectId）、项目对话席 = `chatTurns`（keyed 轮 nonce）、Assistant 席 = `staff`（keyed staffId）。
   * ws-hub 作答时据此撤掉**对的那条席**的发起人（别人替发起人答了就撤）——只看引擎注册表会漏掉对话席/Assistant 的卡（review 第 21 轮 ①）。
   * 只有 `modelFacing` 的卡绑；`registerLocal` 程序卡不绑。没绑（旧调用方 / 冒烟桩）⇒ ws-hub 不撤并留一条 warn（不静默降级）。
   */
  browserPrincipal?: BrowserPrincipalHandle;
  /**
   * T240 · 这张卡的生命周期记录：注册开（`ask pending` / `gate pending` 是阶段行，`local ask pending` 是事件行），
   * 卡离开 pending 的那一条收（answered / withdrawn / expired / 拒投孤儿，恰一次）；挂太久的 `ask still pending` 是它的事件行。
   * base 字段 = askId（每一条卡行都以它开头）。三条注册路建卡时开；别处直构的 entry 由 `AskRegistry.cardSpan` 现开。
   */
  span?: Span;
}

/**
 * T240 grade#2 · 一张 gate 卡的五种结局：批准（phase `gate approved`）或没批（hub `gate not approved`：项目已不在 / Request changes /
 * 自由文本 / 相位已变）。每张 gate 卡在默认通道恰一条终局行，五种一律 info；那张卡自己的 `ask answered` 折掉。
 */
export type GateSettleOutcome = "approved" | "project_gone" | "request_changes" | "feedback" | "stale_phase";

/**
 * ## 这里曾经有一个 `expiresAt`（对话席 30 分钟到点撤回），已被删除（2026-07-31，bugfind #1）
 *
 * 用户拍板的语义是 **没人点就一直等，不要任何默认到点执行** —— 所以**不要**把它加回来，
 * 也不要换成一个更大的数字。当初加它还基于一个错误前提（以为引擎席没有时限），
 * 而真相是 claude CLI 自己有一根 idle 看门狗把两席都掐在第 30 分钟，治本在 spawn env 上
 * （`CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT=0`），不在服务端加时限。
 *
 * **回收器保留的是活性那一条**（`liveConsumer`）：轮已经死了就别再往无主管道投递 ——
 * 那是 bugfind #2「点了没反应」的治本位，与时限无关。
 */

/**
 * 宿主撤回一张卡时送给模型的那句话的**唯一拼法**。
 *
 * 模型侧的规则只有一条（`ASK_USER_MCP_HINT`）：**以 `EXPIRED:` 开头 = 宿主撤回、不是人的回答**。
 * 所以每一条撤回理由都必须经这里拼 —— 少一个前缀，那句话读起来就像用户真打了这么一行字，
 * 模型会把它当成决定接着往下做。
 */
export function withdrawalReason(why: string, advice = "do not act on it as though a human had chosen"): string {
  return `EXPIRED: ${why} This is NOT a user answer — ${advice}.`;
}

/**
 * 卡片被撤回时写回长轮询的那句话。
 *
 * 为什么要写点东西、而不是把 socket 一关了之（review #2 major）：撤回路径此前只摘卡、
 * **不收那条 HTTP 长轮询** ⇒ 孤儿 MCP 子进程会永远挂在那次请求上（进程与 socket 一起泄漏），
 * 而回收器让"孤儿"从罕见变成了常态。写一句明确的 EXPIRED 还多一层保险：万一活性判据
 * 误判（把还活着的轮当成孤儿），模型拿到的是"这问题作废了"而**不是无限挂起**，
 * 也绝不会把它当成用户的答案。
 */
const EXPIRED_ANSWER = withdrawalReason(
  "this question was withdrawn because the turn that asked it is no longer running.",
  "if you still need the decision, ask again",
);

/**
 * 2-3 · 「工作机失去控制面」的两句话：给长轮询（模型）的与给人看的。与席位退出分得开 —— 席位退出（`cb.cancel` ⇒ 长轮询断开）只撤卡、
 * 什么也不说；这一条要在卡所在的房间留一句，否则所有者回来只看到卡没了，分不清是席位自己走了还是工作机掉线了。
 * 给模型的这句正常情况下没人读：接入端在同一个窗口到点时已经收掉了会话（还攒着的回调回 503 ECTRLGONE）；只有链路恰在两端到点
 * 之间回来、接入端补发同一个 key 时，cb 桥回放的是它。
 */
const CTRL_GONE_ANSWER = withdrawalReason(
  "this question was withdrawn because the work machine lost contact with the control plane for longer than the disconnect window.",
  "if you still need the decision, ask again",
);
function ctrlGoneNotice(ask: AskRequest): string {
  const what = (ask.header ?? ask.question.split("\n")[0] ?? "").trim().slice(0, 80);
  return `Question withdrawn${what ? ` ("${what}")` : ""}: the work machine lost contact with the control plane and did not reconnect in time, so the session that asked it was stopped. Nothing was answered.`;
}

/**
 * 作答的三种归宿。**不能再用 boolean**：`false` 把"这张卡早没了"和"卡还在但没人接答案"
 * 混成一件事，而后者才是用户看到的"点了 AI 不继续"（前者至少还弹了 toast）。
 */
export type AskAnswerOutcome = "delivered" | "gone" | "orphaned";

/** 这张卡**属于哪一席的那一轮**（T92 grade #1）。回合收尾判断"我这一轮期间弹过卡吗"时，
 *  只能数落在**自己那一席**的卡。项目独立定时席也可以发卡。项目级地数会把同项目里另一条路的卡算进来（会议归档那两轮就是
 *  典型——它是服务端自发的，背后根本没有 CLI 轮）。`null` = 不属于任何 CLI 轮，谁都不该认领。 */
export type AskSeat = "engine" | "chat" | "cron" | null;

export interface AskEvents {
  /** `audience`（决议 38）：推送只发给这几个人（root 审批卡 ⇒ owner）；缺省按 origin / askerId 老规矩。 */
  onAsk(ask: AskRequest, seat: AskSeat, audience?: readonly string[]): void;
  onAnswered(projectId: string, askId: string, answer: string, byName: string, byId?: string): void;
  /** 2-3 · 撤回时要告诉人的那一句（目前只有「工作机失去控制面」）：hub 落在卡所在的房间。其余撤回照旧只经 onAnswered 撤卡。 */
  onWithdrawn?(ask: AskRequest, notice: string): void;
}

/** T240 · 挂起多久未答要打一条 INFO `ask still pending`（缺省 5 分钟；测试经 env 注入缩短，语义不变）。 */
export const ASK_STILL_PENDING_MS = Number(process.env["STUDIO_ASK_STILL_PENDING_MS"] ?? 5 * 60_000);

/**
 * 挂起卡的账本。每一次增删都喊一声 `onChange`（2026-11-14 · `asks` 整表帧的不变量）。
 * 喊在 Map 本身而不是各条注册 / 终局路径上：任何一条路改了 pending 集合，都必经这里，
 * 将来新加的撤回路也漏不掉。重复 set 同一张卡也喊（集合没变，下游按签名去重）。
 */
class PendingLedger extends Map<string, PendingAsk> {
  onChange: (() => void) | null = null;
  override set(key: string, value: PendingAsk): this {
    super.set(key, value);
    this.onChange?.();
    return this;
  }
  override delete(key: string): boolean {
    const had = super.delete(key);
    if (had) this.onChange?.();
    return had;
  }
  override clear(): void {
    const had = this.size > 0;
    super.clear();
    if (had) this.onChange?.();
  }
}

export class AskRegistry {
  private pending = new PendingLedger();
  /** T240 · 每张挂起中的卡一枚「还没人答」计时器（unref）：到点还挂着就打一条 `ask still pending`，终局路径一律清掉 */
  private stillTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private events: AskEvents | null = null;
  /** 项目聊天高水位（单调化时间轴；hub 注入）——注册时刻定格为 ask.chatFloor。 */
  private chatFloorOf: (projectId: string) => number = () => Date.now();
  /**
   * 「这个项目此刻在跑的引擎轮是哪一轮」（没有在跑 → null）——
   * `ProjectSessionManager.liveEngineTurnToken`。
   *
   * **必须是轮身份而不是布尔**（review #1 major）：布尔只能回答"有没有轮在跑"，于是一张
   * 那一轮已经死掉的 ask，只要项目上又起了新的一轮就会被重新判成"可投递" —— 那条
   * "投递进无主管道、AI 永远不继续"的静默分支就又活了。绑 token 才是绑"还有人在等这个答案"。
   *
   * **`null` = 没接线**（不是"没有活轮"）：那时一条也不绑活性，宁可少杀，
   * 也不能因为接线漏了就把合法的卡全过期掉。
   */
  private liveTurnToken: ((projectId: string) => string | null) | null = null;
  /**
   * 3-2（D24）· 「这台机器的链路断了、还在 D16 窗口里」（hub 注入：`machineState(m).state === "reconnecting"`）。经这台机器挂着的卡
   * （`PendingAsk.machine`）在窗口里**不按孤儿回收**：席位在工作机上照跑、接入端攒着回调等重连，卡的归宿由窗口到点的
   * `controlPlaneLost` 决定（写明「工作机失去控制面」），不是回收器那句「轮已结束」。null = 没接线 ⇒ 不豁免（与 liveTurnToken 同理）。
   */
  private linkPending: ((machine: MachineId) => boolean) | null = null;
  private reaper: ReturnType<typeof setInterval> | null = null;

  bind(events: AskEvents, chatFloorOf?: (projectId: string) => number, liveTurnToken?: (projectId: string) => string | null, linkPending?: (machine: MachineId) => boolean): void {
    this.events = events;
    if (chatFloorOf) this.chatFloorOf = chatFloorOf;
    if (liveTurnToken) this.liveTurnToken = liveTurnToken;
    if (linkPending) this.linkPending = linkPending;
  }

  /**
   * 注册时定格轮身份，作答/回收时比对同一个 token。
   * 拿不到 token（没接线、或注册那一刻竟然没有活轮）就**不绑**——见 `liveTurnToken` 注释。
   */
  private bindToCurrentTurn(projectId: string): (() => boolean) | undefined {
    const provider = this.liveTurnToken;
    if (!provider) return undefined;
    const token = provider(projectId);
    if (token === null) {
      log.warn("registering an ask while no engine turn is live — liveness not bound", { projectId });
      return undefined;
    }
    return () => provider(projectId) === token;
  }

  /**
   * **周期性回收消费者已死的 ask**（bugfind #2 的第二半）。
   *
   * 只靠 `res.on("close")` 不够：孤儿 MCP 子进程会一直握着那个 socket（父 CLI 已死），
   * close 永远不来 ⇒ 卡片一直挂在屏上等人点，点了还"看起来成功"。这里每 30 秒扫一遍，
   * 让死卡在半分钟内自己消失，而不是等用户去点才发现。
   *
   * 刻意不去 hook「turn 结束」那十几个 `busy = false` 点：那样每加一条退出路径就漏一处，
   * 而这里问的是同一个权威谓词，任何死法都覆盖得到（判据同源，与仓里其它地方一个规矩）。
   */
  startOrphanReaper(intervalMs = 30_000): void {
    if (this.reaper) return;
    this.reaper = setInterval(() => this.reapOrphaned(), intervalMs);
    this.reaper.unref?.();
  }

  stopOrphanReaper(): void {
    if (!this.reaper) return;
    clearInterval(this.reaper);
    this.reaper = null;
  }

  /** 这张卡的 span（见 `PendingAsk.span`）：三条注册路建卡时已开，别处直构的 entry 在这里现开。 */
  private static cardSpan(entry: PendingAsk): Span {
    return (entry.span ??= log.span("ask card", { fields: { askId: entry.ask.id } }));
  }

  /** T240 · 挂起计时：到点仍 pending ⇒ 恰一条 INFO（卡 span 的事件行；等待时长经 terminalFields 同源）；answered / withdrawn / expired 都会先 clearStill。 */
  private armStill(entry: PendingAsk): void {
    const { ask } = entry;
    this.clearStill(ask.id);
    const t = setTimeout(() => {
      this.stillTimers.delete(ask.id);
      if (!this.pending.has(ask.id)) return;
      AskRegistry.cardSpan(entry).event("ask still pending", { ...(ask.gate ? { gate: ask.gate } : {}), ...AskRegistry.terminalFields(entry) });
    }, ASK_STILL_PENDING_MS);
    t.unref();
    this.stillTimers.set(ask.id, t);
  }

  private clearStill(askId: string): void {
    const t = this.stillTimers.get(askId);
    if (!t) return;
    clearTimeout(t);
    this.stillTimers.delete(askId);
  }

  /**
   * 扫掉**消费者已死**的 ask，返回回收条数（导出供冒烟直接驱动，不必等 30 秒）。
   *
   * **判据只有活性这一条**：这里曾经还有一条"到时限就撤"的分支，已随 30 分钟上限一并删除
   * （bugfind #1，2026-07-31）—— 语义是"没人点就一直等"，一张卡只要提问的那一轮还活着，
   * 挂多久都不该被这里碰。
   */
  reapOrphaned(): number {
    let reaped = 0;
    for (const [id, entry] of [...this.pending.entries()]) {
      if (!entry.liveConsumer || entry.liveConsumer()) continue;
      // 3-2 · 卡所经的机器还在断线窗口里：不是孤儿，是在等重连（见 linkPending）
      if (entry.machine && this.linkPending?.(entry.machine)) continue;
      this.pending.delete(id);
      this.clearStill(id);
      // **先把那条长轮询收掉**（review #2 major）：只摘卡不收响应，孤儿 MCP 会永远挂在
      // 那次请求上（进程 + socket 一起泄漏）。deliver 里已带 try/catch，socket 早断了也无害。
      entry.deliver(EXPIRED_ANSWER);
      // 空答案 = 撤回语义（与 res.on("close") 那条路一致）：客户端收到 ask.done 就把卡移掉
      this.events?.onAnswered(entry.ask.projectId, id, "", "system");
      AskRegistry.cardSpan(entry).end("ask expired: the turn that asked it is no longer running", { ...AskRegistry.terminalFields(entry) });
      reaped += 1;
    }
    return reaped;
  }

  /** sessionKey 形如 studio:<projectId>（engine 注入到 CLI 子进程 env）；
   *  staff 席位是 staff:<staffId>，其聊天房间键就是整个 sessionKey（T109 面A，
   *  寻址键 rubric 冻结）——ask 卡照常投进该房间。 */
  static projectIdFromSessionKey(sessionKey: string): string | null {
    if (sessionKey.startsWith("staff:")) return sessionKey;
    return sessionKey.startsWith("studio:") ? sessionKey.slice("studio:".length) : null;
  }

  /** MCP 选项数组宽容归一（string | {label, description}，其余剔除）。 */
  static normalizeOptions(rawOptions: unknown): AskOption[] {
    const options: AskOption[] = [];
    if (Array.isArray(rawOptions)) {
      for (const o of rawOptions) {
        if (typeof o === "string") options.push({ label: o });
        else if (o && typeof o === "object" && typeof (o as { label?: unknown }).label === "string") {
          const obj = o as { label: string; description?: string };
          options.push({ label: obj.label, description: obj.description });
        }
      }
    }
    return options;
  }

  /** HTTP 长轮询响应 → deliver 闭包（写回 {answer} 并结束响应）。 */
  private static httpDeliver(res: ServerResponse, askId: string): (answer: string) => void {
    return (answer: string) => {
      try {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ answer }));
      } catch (err) {
        log.warn("ask response writeback failed", { askId, err: String(err) });
      }
    };
  }

  /**
   * 来源身份 → `AskRequest` 的两个字段（**三条注册路唯一的入口**，bugfind #1）。
   *
   * 归一化（裁长/空串折叠）压在这一处：`register` / `registerLocal` / `registerGate` 各拼一份，
   * 就是下一次"两端形状不一样"的种子 —— 本仓已经为这类漂移付过好几次代价。
   */
  /**
   * T163 · 捞出误落进正文的那次参数投递，并**并回它该在的字段**；捞到了才打一条 WARN。
   *
   * **只打修过的那次**：正常卡一条都不打 —— 每张卡都喊一嗓子是另一种噪音，本仓刚在 T159
   * 上为同一个毛病做过一轮降噪。没有这条 WARN，这道闸就是个悄悄替模型擦屁股的黑箱，
   * 而我们连它多久发生一次都量不出来（`ask pending` 从不记 `question` 摘要）。
   */
  private static salvage(
    fields: { question: string; options?: unknown; questions?: unknown; header?: unknown; multiSelect?: unknown },
    projectId: string,
    /** grade#1 R2 · **这条 WARN 必须认得出是哪一张卡**。没有它，事后翻账只知道"某个项目
     *  修过一次"，对不上具体那张 —— 而这道闸的全部价值就是让这件事可追。
     *  所以 id 在注册路的最前面就发出来（`newId` 先于 salvage），一路带到日志与 `AskRequest`。 */
    askId: string,
  ): { question: string; options?: unknown; questions?: unknown; header?: unknown; multiSelect?: unknown } {
    const out = salvageToolScaffolding(fields.question);
    const names = Object.keys(out.recovered);
    if (names.length === 0) return fields;

    /**
     * **"这个字段到底有没有到"只有一个判据**（review#1 F4）：空数组算**没到**。
     * 从前旁路证据按 `length > 0` 判、还原分支却按 `Array.isArray` 判 —— 同一个问题两套答案，
     * 于是 `options: []` 会让旁路放行、还原却拒绝，那张卡照旧没有按钮。
     */
    const delivered = (v: unknown): boolean => (Array.isArray(v) ? v.length > 0 : v !== undefined && v !== null && v !== "");

    /**
     * grade#1 R1 · **旁路证据：那个字段到底有没有到？**
     *
     * 文本上，"一次真的泄漏"与"把一张坏卡原样引在末尾"可以**逐字节相同** —— 光看文本分不开。
     * 但还有一条不在文本里的证据：**泄漏的成因就是那次投递没送达**。
     * 所以只要正文里点名的那个字段**已经到了**，正文里的那一份就必然是**引用**（模型投递成功了），
     * 这时一个字都不动 —— 这正是判据 R1(d) 要保住的那一侧。
     */
    if (names.some((n) => n in fields && delivered((fields as Record<string, unknown>)[n]))) return fields;

    const merged: Record<string, unknown> = { ...fields };
    const restored: string[] = [];
    let droppedQuestions = 0;
    // **只还原本工具真有的字段**；`<parameter name="zzzNewThing">` 这种照样从正文里清掉，
    // 但**不得凭空造一个字段**出来（判据 R1(c)）—— 所以这里逐个字段按它应有的形状认。
    const takeArray = (name: "options" | "questions"): void => {
      const v = out.recovered[name];
      if (!Array.isArray(v) || delivered(merged[name])) return;
      if (name === "questions") {
        // review#1 F3 · **不许静默截断**。这批 questions 是从正文里捞出来的，
        // 没经过 `/internal/ask` 那道"超量就拒收"的闸；直接落到下面的 `.slice()` 上
        // 等于把"超出的决策问题被静默切掉"这个已修的毛病又放回来。用 `capList` 如实报数。
        const cap = capList(v, MAX_ASK_QUESTIONS);
        droppedQuestions = cap.dropped;
        merged[name] = cap.items;
        restored.push(`questions×${cap.items.length}`);
        return;
      }
      merged[name] = v;
      restored.push(`${name}×${v.length}`);
    };
    takeArray("options");
    takeArray("questions");
    // review#1 F4 · 标量字段同样"要么还原、要么别声称修过"：从前它们被从正文里切掉却从不还原。
    for (const [name, ok] of [["header", (v: unknown) => typeof v === "string" && !!v.trim()], ["multiSelect", (v: unknown) => typeof v === "boolean"]] as const) {
      const v = out.recovered[name];
      if (ok(v) && !delivered(merged[name])) {
        merged[name] = v;
        restored.push(name);
      }
    }

    log.warn("repaired a tool-call parameter delivery that leaked into the card body", {
      askId,
      projectId,
      params: names,
      restored: restored.length > 0 ? restored : null,
      // **超量必须可见**（review#1 F3）：捞出来的问题被上限截掉几个，这里说出来。
      ...(droppedQuestions > 0 ? { droppedQuestions } : {}),
      strippedChars: fields.question.length - out.text.length,
    });
    return { ...merged, question: out.text };
  }

  private static attributionFields(a: AskAttribution, header?: string): { origin: AskOrigin; originLabel?: string; askerId?: string } {
    const n = normalizeAskAttribution(a);
    // T156 · `askerId` 与 label 的折叠规则**无关**：它不是展示字段，是推送要按人投递的身份。
    // label 被折掉（与 header 同字）不该连带把收件人身份也折没。
    const asker = n.askerId ? { askerId: n.askerId } : {};
    // **label 与 header 逐字相同就折掉**（review #3 自查）：卡头是一行，两个 chip 挨着
    // 把同一句话说两遍等于没说。我自己就先踩了 —— `registerLocal` 一度把 `header` 直接
    // 当成 label 传进来（"会议处理失败" + "Studio · 会议处理失败"）。判据放在这个唯一
    // 漏斗里，任何调用方再犯都会被折掉，而不是靠每个调用点自己记得。
    if (!n.label || n.label === (header ?? "").trim()) return { origin: n.origin, ...asker };
    return { origin: n.origin, originLabel: n.label, ...asker };
  }

  /**
   * 三条终态行（answered / withdrawn / expired）的公共字段（T98，**唯一拼装点**）。
   *
   * 计时起点只有一个：注册路盖在 `ask.createdAt` 上的时刻 —— 任何终态路径不得自己
   * 另记起点或用别的时间戳相减（长轮询 res 的建立时刻与它差一个注册前置耗时，混用
   * 就是系统性偏差）；`origin` 逐字取 `ask.origin`（与 pending 行同源，不按当前
   * turn/席位重新推断 —— origin 是数据，pending 打的什么终态就得是什么）。
   * 注册时拿到了 `turnRef` ⇒ 再带 `turnId`（cron 轮另带 `jobId`），与那一轮收尾行的同名字段同值（那一行的
   * `askWaitMs` 是这一轮各卡等待区间的并集，口径见 `ask-wait-clock.ts`）。`turnRef` 只由 `ChatTurnRegistry.attributionOf`
   * 一处给：对话席与 cron 席的卡都有（T279 / T289），这里不按 origin 分支。其余席位（引擎席的 autorun / mention、Assistant 席）
   * 的卡不经这张注册表，不带 turnId。
   */
  private static terminalFields(entry: Pick<PendingAsk, "ask" | "turnRef">) {
    const { ask, turnRef } = entry;
    return {
      waitMs: Date.now() - ask.createdAt,
      origin: ask.origin,
      projectId: ask.projectId,
      ...(turnRef ? { ...(turnRef.jobId ? { jobId: turnRef.jobId } : {}), turnId: turnRef.turnId } : {}),
    };
  }

  /** MCP 长轮询入站：挂起响应，广播 ask 事件；`attribution` 决定 UI 上的来源徽标。
   *  rawQuestions（≥2 条合法项）→ 多问题卡：每问独立作答、一次提交（单问题模型下
   *  引擎把多个问题塞进一段正文，点任一选项整卡被 resolve —— 2026-07-10 实录）。
   *
   *  `seat`：对话席那条路自带活性判据（见 `PendingAsk.liveConsumer`）——它绑的是对话轮 nonce，
   *  不是 `liveEngineTurnToken`；不传 = 引擎席，沿用 `bindToCurrentTurn`。
   *  **两席都没有时间上限**（见 `PendingAsk` 上方那段"这里曾经有一个 expiresAt"）。 */
  register(
    sessionKey: string,
    question: string,
    header: string | undefined,
    rawOptions: unknown,
    multiSelect: boolean,
    rawQuestions: unknown,
    /** 卡是**被什么问出来的**（bugfind #1）：起轮方自报，不再从"跑在哪条道"推。对话席 / cron 席在跑的轮另带 `turnRef`（T279 / T289）。 */
    attribution: ServerAskAttribution,
    res: ServerResponse,
    seat?: { liveConsumer: () => boolean; chatContext: boolean },
    /** Live View（2026-08-29）：browserTakeover = 卡内直接内嵌实时画面（接管请求）。 */
    flags?: {
      browserTakeover?: boolean;
      browserUserId?: string;
      browserUserName?: string;
      browserUserLive?: () => boolean;
      /** 云浏览器同意卡（browser-access.ts）：作答前先报「谁点的、点了什么」—— 放行记在答案送回席位之前。 */
      onAnswered?: (by: { name: string; id: string | null }, answer: string) => void;
      /** 卡下嵌主人 iPhone 插件的实时画面。http.ts 只在这一席此刻用得了主人的 iPhone 时置上（`iphoneTakeoverAllowed`）；这里再兜一道：不是 Assistant 房（`staff:`）的卡一律丢掉。 */
      phoneTakeover?: boolean;
    },
    /** 2-3 · 长轮询经哪台机器的接入端挂着（见 `PendingAsk.machine`）。 */
    machine: MachineId | null = null,
    /** A4-1 · 这张卡所属那一轮的云浏览器发起人把手（见 `PendingAsk.browserPrincipal`）；起轮方按自己那条注册表绑。 */
    browserPrincipal?: BrowserPrincipalHandle,
  ): AskRequest | null {
    const projectId = AskRegistry.projectIdFromSessionKey(sessionKey);
    if (!projectId) return null;

    /**
     * T163 · **模型自由文本进人眼之前过这一道**（判据见
     * `rubrics/qmt5q9lpbbhsoa6IS16abJMFk-…`）。口径与实现都在 shared 的
     * `salvageToolScaffolding` 里 —— 这里只负责"捞到了就并回字段 + 留痕"。
     *
     * 事故形态：模型的一次 `<parameter name="options">…` 投递被上游解析器吞进了 `question`
     * 的值，于是卡片正文长出一串标签、而**三颗按钮根本没到卡上**（生产实锤 `{"options":0}`）。
     * 那段内容是**能解析、形状与 options schema 逐字一致**的 —— 所以这里把它**还原**，
     * 不是只把标签抹掉：只抹标签的话正文干净了、按钮依旧没有，那是把证据也擦了。
     */
    const askId = newId("ask");
    const salvaged = AskRegistry.salvage({ question, options: rawOptions, questions: rawQuestions, header, multiSelect }, projectId, askId);
    question = salvaged.question;
    rawOptions = salvaged.options;
    rawQuestions = salvaged.questions;
    header = typeof salvaged.header === "string" ? salvaged.header : header;
    multiSelect = typeof salvaged.multiSelect === "boolean" ? salvaged.multiSelect : multiSelect;

    let questions: AskQuestion[] | undefined;
    if (Array.isArray(rawQuestions)) {
      const qs = rawQuestions
        .filter((q): q is Record<string, unknown> => !!q && typeof q === "object" && typeof (q as { question?: unknown }).question === "string" && !!String((q as { question: string }).question).trim())
        // **第二道防线**（入口 `/internal/ask` 已按 MAX_ASK_QUESTIONS 拒收超量，见 http.ts）。
        // 留着它是纵深防御 —— 但两处的数字必须同源，各写一个字面量就是下一次漂移的种子。
        // 从前这里是唯一的一道，且**静默**：超出的决策问题被切掉，卡照弹、模型照拿成功。
        .slice(0, MAX_ASK_QUESTIONS)
        // grade#1 R3 · **多问题卡的每一问也要过闸**。顶层 `question` 修好、子问题绕开，
        // 正是 rubric 红线①点名的形态：同一张卡的两种正文，漏一种等于没修。
        .map((q, i) => {
          // review#1 F2 · **子问题也要"清 + 还"**。从前这里只取 `.question`（清干净了）
          // 而把捞出来的 options 丢掉 —— 那正是本 item 要治的"按钮没了"，只是降了一层。
          const sq = AskRegistry.salvage(
            { question: String(q["question"]), options: q["options"], header: q["header"], multiSelect: q["multiSelect"] },
            projectId,
            `${askId}#q${i + 1}`,
          );
          return {
            question: sq.question,
            header: typeof sq.header === "string" ? (sq.header as string) : undefined,
            options: AskRegistry.normalizeOptions(sq.options),
            multiSelect: sq.multiSelect === true,
          };
        });
      if (qs.length >= 2) questions = qs;
    }

    const ask: AskRequest = {
      id: askId,
      projectId,
      question,
      header,
      options: AskRegistry.normalizeOptions(rawOptions),
      multiSelect,
      questions,
      createdAt: Date.now(),
      chatFloor: this.chatFloorOf(projectId),
      ...AskRegistry.attributionFields(attribution, header),
      ...(flags?.browserTakeover ? { browserTakeover: true, browserUserId: flags.browserUserId, browserUserName: flags.browserUserName } : {}),
      ...(flags?.phoneTakeover && projectId.startsWith("staff:") ? { phoneTakeover: true } : {}),
    };
    // 送给模型的 ask：答案后面捎上「提问之后的未读聊天」有价值（见 PendingAsk.chatContext）。
    // **对话席那条路是例外**（seat.chatContext=false）：那个 FYI 块的投递会推进 `chat-run-seen`
    // 水位（"这些聊天已送达引擎"），而对话席根本不是引擎轮 —— 推了就等于让这些消息对下一个
    // 真引擎轮静默消失。对话轮开轮时本来就读过整段转写，不缺这一块。
    const liveConsumer = seat ? seat.liveConsumer : this.bindToCurrentTurn(projectId);
    const browserUserLive = flags?.browserUserLive;
    const entry: PendingAsk = {
      ask,
      deliver: AskRegistry.httpDeliver(res, ask.id),
      chatContext: seat ? seat.chatContext : true,
      modelFacing: true, // register = 送给模型的卡（含对话席）；答案驱动引擎轮
      liveConsumer: browserUserLive ? () => liveConsumer?.() !== false && browserUserLive() : liveConsumer,
      ...(machine ? { machine } : {}),
      ...(attribution.turnRef ? { turnRef: attribution.turnRef } : {}),
      ...(flags?.onAnswered ? { onAnswered: flags.onAnswered } : {}),
      ...(browserPrincipal ? { browserPrincipal } : {}),
    };
    const span = AskRegistry.cardSpan(entry);
    this.pending.set(ask.id, entry);

    // MCP 子进程 socket 断了（CLI 被杀/重启）→ 撤回这条 ask
    res.on("close", () => {
      if (this.pending.has(ask.id) && !res.writableEnded) {
        this.pending.delete(ask.id);
      this.clearStill(ask.id);
        this.events?.onAnswered(projectId, ask.id, "", "system");
        span.end("ask withdrawn because the connection closed", { ...AskRegistry.terminalFields(entry) });
      }
    });

    // 席位就是入口那道门卫判出来的那一位（`seat` 只在 chatSeat 分支传）——不另起判据
    this.events?.onAsk(ask, seat ? "chat" : "engine");
    // T240 · pending 是卡 span 的阶段行（debug）：终局行（answered / withdrawn / expired）接任；挂太久由 still-pending 计时器补一条事件行
    span.stage("ask pending", { projectId, options: ask.options.length, questions: ask.questions?.length ?? 0, origin: ask.origin });
    this.armStill(entry);
    return ask;
  }

  /**
   * **服务端自己发起**的 ask（没有 MCP 子进程、没有长轮询响应可挂）——回填走本地 Promise。
   * 会议流水线的两轮勾选确认用它：卡片渲染、双端广播、作答落库、项目删除时清扫，
   * 全部与 MCP 那条路共用同一套（`answer()` 只认 `deliver`，不关心它写 HTTP 还是 resolve）。
   *
   * 返回的 promise 在有人作答时 resolve 成答案文本；`cancelForProject` 会以清扫理由
   * resolve（**不 reject**）—— 调用方一律按"答案解析不出选中项 = 放弃"处理，
   * 不需要为取消单开一条异常路径。
   */
  registerLocal(opts: {
    projectId: string;
    question: string;
    header?: string;
    options: AskOption[];
    multiSelect: boolean;
    questions?: AskRequest["questions"];
    /** Chat 发起的宿主确认卡必须随那一轮一起失效，不能把答案投给已退出的 MCP。 */
    liveConsumer?: () => boolean;
    /** T109：仅 owner/admin 可作答（staff 建项审批卡）；hub 的 ask.answer 强制。 */
    adminOnly?: boolean;
    /** 决议 B-F1（第5轮）：收窄到本 Space 指定创作者作答（seat-root 提权卡）；hub ask.answer 用 `isSpaceAdmin` 判。 */
    spaceAdminOnly?: boolean;
    /** Ethan 2026-10-13 · **按选项**收窄：这几个选项（按文字）只有本 Space 指定创作者能选，其余人人可选（Remote Instance 重新接入卡的
     *  「Permanently deny」）。整张卡的锁仍是 `adminOnly` / `spaceAdminOnly`；hub ask.answer 用 `isSpaceAdmin` 判，两端卡片按它置灰。 */
    ownerOnlyOptions?: readonly string[];
    /** 显式归属页（audit#2 @ 55028634 F2 · 会议认页）：会议确认卡/重试卡钉回录音发起页。
     *  hub onAsk 对显式页过 knownRoom 校验（页已关 → 回落默认逻辑），缺省走席位归页。 */
    room?: string;
    /** 2026-09-10 · 这张卡**替哪一席问**（Codex 插件安装确认卡：引擎席 / 对话席都会弹）。
     *  缺省沿用老规矩：绑了 liveConsumer 算对话席、没绑谁都不认领。显式给了就按给的记 —— 引擎席弹的卡
     *  若记到对话席名下，`asksRaised` 的"这一轮弹过卡吗"就会答错席。 */
    seat?: AskSeat;
    /** 2026-09-25 决议 38 · 推送收窄到这几个人（root 审批卡 ⇒ 全部 owner）；卡本身仍在房间里对成员可见（adminOnly 锁按钮）。 */
    audience?: readonly string[];
    /** 2026-09-25 决议 38 · 真人作答时先于 `answer` resolve 报一声是谁（撤回 / 过期不报）。 */
    onAnswered?: (by: { name: string; id: string | null }) => void;
    /** T267 review#1 · 这张卡**替哪一轮对话问**：宿主替某个人的对话轮弹的卡（看门狗到点卡）带那一轮的来源身份
     *  （`chatTurns.attributionOf`：真人轮 = chat + askerId，定时轮 = cron），推送随 T156 只推提问人 / 定时全员。
     *  缺省 = `local`（服务端自己问的，全员）。 */
    attribution?: ServerAskAttribution;
    /** 3-2 · 替席位问的宿主确认卡（队列确认 / 员工审批 / seat-root）记下席位所在的机器（准入验过的会话 token 里的，与
     *  `register` 的 `machine` 同义）：那台机器失去控制面时随询问卡一起按同一句撤回。服务端自发的卡不带。 */
    machine?: MachineId | null;
    /** 2026-11-25 · 重启续轮重弹的卡（`chat/restart-resume.ts`）照原样带上原卡的接管标记：云浏览器接管卡仍只有那个人能答、卡里仍嵌实时画面。
     *  `phoneTakeover` 与 `register` 同规矩：不是 Assistant 房（`staff:`）的卡一律丢掉。 */
    takeover?: Pick<AskRequest, "browserTakeover" | "browserUserId" | "browserUserName" | "phoneTakeover">;
  }): { ask: AskRequest; answer: Promise<string> } {
    // T163 · 这条路的正文虽由 Studio 拼装，但里面**嵌着模型写的字**（`requestProjectApproval`
    // 把 staff 自己写的 `reason` 插进去）。今天它落在句中、这道闸对它是 no-op；
    // 但把它一并过闸，"这个 registry 产出的每一张卡都经同一道闸"就成了**构造保证**，
    // 而不是"下一个调用方记得自己加一句"。
    const localId = newId("ask");
    const localQuestion = AskRegistry.salvage({ question: opts.question }, opts.projectId, localId).question;
    const ask: AskRequest = {
      id: localId,
      projectId: opts.projectId,
      question: localQuestion,
      header: opts.header,
      options: opts.options,
      multiSelect: opts.multiSelect,
      ...(opts.questions?.length ? { questions: opts.questions } : {}),
      createdAt: Date.now(),
      chatFloor: this.chatFloorOf(opts.projectId),
      ...(opts.adminOnly ? { adminOnly: true } : {}),
      ...(opts.spaceAdminOnly ? { spaceAdminOnly: true } : {}),
      ...(opts.ownerOnlyOptions?.length ? { ownerOnlyOptions: [...opts.ownerOnlyOptions] } : {}),
      // 服务端自己问的（会议归档那两轮）：背后没有 CLI 轮，来源就是 `local`。
      // **不带 label**：这条路除了"是网关自己在问"之外再没有别的身份可说，
      // 硬塞 header 只会让同一句话在卡头上出现两次（review #3 自查）。
      // 替对话轮问的卡显式给了 attribution ⇒ 按那一轮记（与 CLI 自己弹的卡同源同推送口径）。
      ...AskRegistry.attributionFields(opts.attribution ?? { origin: "local" }, opts.header),
      // 显式归属页先钉在卡上；hub onAsk 校验后定稿（默认页会被抹掉，roomField 惯例）。
      ...(opts.room ? { room: opts.room } : {}),
      ...(opts.takeover?.browserTakeover ? { browserTakeover: true, browserUserId: opts.takeover.browserUserId, browserUserName: opts.takeover.browserUserName } : {}),
      ...(opts.takeover?.phoneTakeover && opts.projectId.startsWith("staff:") ? { phoneTakeover: true } : {}),
    };
    let deliver!: (answer: string) => void;
    const answer = new Promise<string>((resolvePromise) => {
      deliver = resolvePromise;
    });
    // **不要 chat context**：这条 ask 的答案是给程序解析的，附加文本就是注入
    const entry: PendingAsk = {
      ask,
      deliver,
      chatContext: false,
      modelFacing: false, // registerLocal = 程序卡（会议归档/队列确认）：答案给程序解析，不驱动引擎轮
      ...(opts.liveConsumer ? { liveConsumer: opts.liveConsumer } : {}),
      ...(opts.onAnswered ? { onAnswered: opts.onAnswered } : {}),
      ...(opts.machine ? { machine: opts.machine } : {}),
      ...(opts.attribution?.turnRef ? { turnRef: opts.attribution.turnRef } : {}),
    };
    const span = AskRegistry.cardSpan(entry);
    this.pending.set(ask.id, entry);
    // 绑了 liveConsumer = 这张卡随某个对话轮一起生灭（队列归档确认卡）⇒ 算那一轮的；
    // 没绑 = 服务端自己问的（会议归档那两轮），背后没有 CLI 轮 ⇒ 谁都不该认领它
    try {
      this.events?.onAsk(ask, opts.seat !== undefined ? opts.seat : opts.liveConsumer ? "chat" : null, opts.audience);
    } catch (err) {
      // The room can already see and answer this entry. Return its original promise even if publication failed partway.
      log.warn("local ask publication failed after registration", { projectId: ask.projectId, askId: ask.id, errClass: err instanceof Error ? err.name : "unknown" });
    }
    // 服务端自己问的卡：pending 是卡 span 的事件行（info）—— 背后没有席位轮的收尾行替它说话
    span.event("local ask pending", { projectId: opts.projectId, options: ask.options.length, questions: ask.questions?.length ?? 0, ...(opts.audience ? { audience: opts.audience.length } : {}) });
    return { ask, answer };
  }

  /** 阶段门禁请求：复用 ask 通道（长轮询/撤回/徽标全继承），带 gate 标记 + 固定按钮。 */
  registerGate(sessionKey: string, gate: GateId, summary: string, attribution: AskAttribution, res: ServerResponse, machine: MachineId | null = null, browserPrincipal?: BrowserPrincipalHandle): AskRequest | null {
    const projectId = AskRegistry.projectIdFromSessionKey(sessionKey);
    if (!projectId) return null;
    // T163 · **gate 卡也是一张给人看的卡**，同一双眼睛 —— 走同一道闸（判据 R3 红线②
    // 点名的就是"只在 /internal/ask 里就地清一下"那个顺手的弱实现）。
    // 它没有可还原的第二个参数（选项是这里写死的两颗），所以只清不还。
    const gateId = newId("gate");
    const gateSummary = AskRegistry.salvage({ question: summary }, projectId, gateId).question;
    const ask: AskRequest = {
      id: gateId,
      projectId,
      question: gateSummary,
      header: GATE_LABEL[gate],
      options: [
        { label: GATE_APPROVE_LABEL, description: "Record approval and advance the lifecycle" },
        { label: GATE_REJECT_LABEL, description: "Send it back for revision (add feedback below)" },
      ],
      multiSelect: false,
      createdAt: Date.now(),
      // gate 只从引擎席发起，来源就是那一轮的身份（Auto-Run 的阶段门禁 ⇒ `autorun`）
      ...AskRegistry.attributionFields(attribution, GATE_LABEL[gate]),
      gate,
    };
    const entry: PendingAsk = { ask, deliver: AskRegistry.httpDeliver(res, ask.id), chatContext: true, modelFacing: true, liveConsumer: this.bindToCurrentTurn(projectId), ...(machine ? { machine } : {}), ...(browserPrincipal ? { browserPrincipal } : {}) };
    const span = AskRegistry.cardSpan(entry);
    this.pending.set(ask.id, entry);
    res.on("close", () => {
      if (this.pending.has(ask.id) && !res.writableEnded) {
        this.pending.delete(ask.id);
      this.clearStill(ask.id);
        this.events?.onAnswered(projectId, ask.id, "", "system");
        span.end("gate withdrawn because the connection closed");
      }
    });
    // 门禁只从引擎席发起（`/internal/gate` 的两道门卫已判过），席位就是它
    this.events?.onAsk(ask, "engine");
    // 阶段行（debug）：gate 卡的默认通道终局行是 `gate approved` / `gate not approved`
    span.stage("gate pending", { projectId, gate });
    this.armStill(entry);
    return ask;
  }

  /** 挂起中的 ask（hub 判定 gate 专属处理路径用）。 */
  get(askId: string): AskRequest | null {
    return this.pending.get(askId)?.ask ?? null;
  }

  /**
   * 这条 ask 要不要附「提问之后的未读聊天」（见 `PendingAsk.chatContext`）。
   *
   * hub 必须在**收集之前**问这一句，而不是收集完再丢弃：那个 FYI 块的投递同时会推进
   * `chat-run-seen` 水位（"这些聊天已送达引擎"）。不投递却推水位，会让这些消息对下一个
   * 真正的引擎轮**静默消失**。所以调用方跳过的是"收集 + 投递 + 推水位"整套。
   * 未知 askId 一律返回 false（保守：宁可少捎背景，不可注入）。
   */
  wantsChatContext(askId: string): boolean {
    return this.pending.get(askId)?.chatContext === true;
  }

  /**
   * A4-1 · 这条 ask 的答案是否驱动引擎/模型轮（见 `PendingAsk.modelFacing`）。
   * hub 据此决定「别人替发起人作答 ⇒ 撤云浏览器发起人」要不要做——只对 modelFacing 的卡做，
   * `registerLocal` 程序卡不做（撤了会误伤会议归档时在场的无关浏览器轮）。未知 askId ⇒ false（保守）。
   */
  isModelFacing(askId: string): boolean {
    return this.pending.get(askId)?.modelFacing === true;
  }

  /**
   * A4-1 · 这张卡所属那一轮的云浏览器发起人把手（读此刻发起人 + 当场撤回）。只有 `modelFacing` 的卡在注册时绑了一枚；
   * 未知 askId / 程序卡 / 旧调用方没绑 ⇒ null。ws-hub 作答路径据此撤对的那条席，绑不上时留 warn（不静默跳过）。
   */
  browserPrincipalOf(askId: string): BrowserPrincipalHandle | null {
    return this.pending.get(askId)?.browserPrincipal ?? null;
  }

  /** 客户端作答（或编排器自动确认）→ 回填提问方；byId 用于答案消息的头像归属。
   *  deliverText：送回引擎的富文本（如答案 + 未读聊天上下文）——落库/广播仍用原始 answer。 */
  /**
   * **原子占住一张卡**：校验它还在册、消费者还活着，然后立刻从 pending 摘下来。
   *
   * 与 `settle` 拆开是为了 gate（review #1 major）：批准闸会**先改项目相位**再投递答案，
   * 而此前那次投递的返回值被丢掉 ⇒ 一次孤儿点击照样能把相位改掉。现在调用方必须先占住，
   * 占不住就一步副作用都不许做。同时它天然防连点：第二次 claim 只会拿到 `gone`。
   *
   * **投递前必须复查活性**：往一个死掉的消费者投递是**静默失败**（卡片消失、用户以为点成功了，
   * 而 AI 永远不继续）—— 那正是 bugfind #2 的伤口，与后来删掉的那个时限完全是两回事。
   * （T38 review #2 曾建议在这里也查 `expiresAt`，被驳回；随后 bugfind #1 把时限整个删了，
   * 那条讨论就此作废，这里只剩活性一条判据。）
   */
  claim(askId: string, byName: string): { ok: true; claimed: PendingAsk } | { ok: false; outcome: AskAnswerOutcome } {
    const entry = this.pending.get(askId);
    if (!entry) {
      log.info("ask answer arrived for an id that is no longer pending", { askId, by: byName });
      return { ok: false, outcome: "gone" };
    }
    // **投递前复查消费者还活着**（bugfind #2 的治本位）：pending 里有这条，不等于还有人在等它。
    // 父 CLI 死了而孤儿 MCP 还握着 socket 时，照旧投递会"成功"到一个无主管道 ——
    // 卡片消失、用户以为点成功了、而 AI 永远不继续。宁可明说过期，也不要假装成功。
    if (entry.liveConsumer && !entry.liveConsumer()) {
      this.pending.delete(askId);
      this.clearStill(askId);
      // 同上：撤卡的同时把长轮询收掉（不留一条永远挂着的请求）
      entry.deliver(EXPIRED_ANSWER);
      this.events?.onAnswered(entry.ask.projectId, askId, "", "system");
      // review #1 major · 这也是一条终局行（卡在这里消失，WARN）：pending 行是 debug，等待时长 / 来源只能从它还原
      AskRegistry.cardSpan(entry).end("refusing to deliver an answer into an orphaned ask — the engine turn that asked it is gone", {
        by: byName,
        ...(entry.ask.gate ? { gate: entry.ask.gate } : {}),
        ...AskRegistry.terminalFields(entry),
      }, { level: "warn" });
      return { ok: false, outcome: "orphaned" };
    }
    this.pending.delete(askId);
      this.clearStill(askId);
    return { ok: true, claimed: entry };
  }

  /** 把答案投给已占住的那张卡（`claim` 的下半场）。 */
  settle(claimed: PendingAsk, answer: string, byName: string, byId?: string, deliverText?: string): void {
    this.deliverClaimed(claimed, answer, byName, byId, deliverText);
  }

  answer(askId: string, answer: string, byName: string, byId?: string, deliverText?: string): AskAnswerOutcome {
    const got = this.claim(askId, byName);
    if (!got.ok) return got.outcome;
    this.deliverClaimed(got.claimed, answer, byName, byId, deliverText);
    return "delivered";
  }

  private deliverClaimed(entry: PendingAsk, answer: string, byName: string, byId?: string, deliverText?: string): void {
    const askId = entry.ask.id;
    // 纵深防御：`chatContext:false` 的 ask 一律只收原始答案。调用方已经跳过了收集
    // （它还要跳过水位推进，那件事只有它能做），这里再兜一道 —— 将来任何新的
    // `answer(…, deliverText)` 调用点都不必记得这条规矩，注入在闸口就进不来。
    entry.onAnswered?.({ name: byName, id: byId ?? null }, answer);
    entry.deliver(entry.chatContext ? (deliverText ?? answer) : answer);
    this.events?.onAnswered(entry.ask.projectId, askId, answer, byName, byId);
    // 这条日志是 refuter 点出来的缺口：此前 answer 路径**零可观测性** —— 事后无法把一次
    // 真实点击钉到"投递成功 / 卡早没了 / 撞上孤儿"里的哪一条。下次再报同样的症状要能一眼定性。
    // 卡 span 的终局行；**折不折**按谁承载它（折 = debug，无 parent：承载行在别的对象生命周期里，事实经今天的接账带过去）：
    // T240 · gate 的作答由 `gate approved` / `gate not approved`（携 askId / 等待时长 / by）承载 ⇒ 折。
    // T318 B4 · 普通 ask：那一轮的席位记下了这张卡（turnRef.noteAnswered ⇒ 这一行的全部字段原样进它的收尾行 `asks.items`）且等得短
    // （< ASK_ANSWERED_QUIET_MS）⇒ 折；没有席位轮（服务端自己问的 local 卡）、席位账满了没记下、或等了 ≥ 60 s ⇒ 这一行仍是默认通道唯一的终局行（info）。
    // 等待时长只在 terminalFields 里算一次，这里只读它
    const fields = AskRegistry.terminalFields(entry);
    const row = { askId, by: byName, chars: answer.length, ...fields };
    const covered = !entry.ask.gate && entry.turnRef?.noteAnswered?.(row) === true;
    AskRegistry.cardSpan(entry).end("ask answered", row, { fold: !!entry.ask.gate || (covered && fields.waitMs < ASK_ANSWERED_QUIET_MS) });
  }

  /**
   * 2026-11-14 · pending 集合一有增删就回调（hub 的 `asks` 整表帧用）。回调在改账的那一刻同步触发：
   * 调用方自己决定合并（hub 用微任务合并，同一轮里的连环增删只算一次）。传 null 解绑。
   */
  onPendingChanged(listener: (() => void) | null): void {
    this.pending.onChange = listener;
  }

  /** 全部挂起卡（任何房间），按 createdAt 升序、同刻按 id —— `asks` 整表帧的原料，可见性由 hub 裁。 */
  listAll(): AskRequest[] {
    return [...this.pending.values()].map((p) => p.ask).sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  /**
   * 2026-11-25 · 关停时被打断的席位轮还挂着的那张卡（重启续轮 `chat/restart-resume.ts` 记下、新进程重弹）。
   * `roomKey` = projectId / `staff:<id>`，`origin` = 那一席（对话席 `chat`、Assistant 席 `staff`）。只认那一席面向模型的普通询问卡：
   * 不是 gate、不是宿主程序卡（`registerLocal`）、不是云浏览器同意卡（带 `onAnswered`：授权只对那一轮有效，轮没了重弹也授不了权）。
   * 还得是**被打断那一轮**的卡：`turnRef.turnId` 对上 `turnId`（review #3 major #1：项目对话席的轮钥跟进程走、跨轮不换，
   * 上一轮的卡还挂着时 `liveConsumer` 照样判真），且 `liveConsumer` 判真（review #1 major #3：等回收器的死卡）。
   * 关停同步段里在跑的轮还没被取消，它自己的卡两条都过。同房多张取最新一张。没有 ⇒ null。
   */
  openSeatCard(roomKey: string, origin: "chat" | "staff", turnId: string): AskRequest | null {
    let latest: AskRequest | null = null;
    for (const entry of this.pending.values()) {
      const { ask } = entry;
      if (ask.projectId !== roomKey || ask.origin !== origin || ask.gate || !entry.modelFacing || entry.chatContext || entry.onAnswered) continue;
      if (entry.turnRef?.turnId !== turnId || !entry.liveConsumer || !entry.liveConsumer()) continue;
      if (!latest || ask.createdAt >= latest.createdAt) latest = ask;
    }
    return latest;
  }

  listForProject(projectId: string): AskRequest[] {
    return [...this.pending.values()].filter((p) => p.ask.projectId === projectId).map((p) => p.ask);
  }

  countForProject(projectId: string): number {
    return this.listForProject(projectId).length;
  }

  /** 还挂着至少一张 ask 卡的房间集合（项目 id / `staff:<id>`）—— app 图标 badge 的分子：
   *  badge = 用户**可见**的这些房间数（可见性判据在 hub.canAccess，这里只报房间）。 */
  roomsWithPending(): string[] {
    return [...new Set([...this.pending.values()].map((p) => p.ask.projectId))];
  }

  /**
   * T267 · **宿主定点撤回一张自己发起的卡**（看门狗到点卡：等裁决期间 CLI 自己恢复了 / 轮结束了 / 被取消了）。
   *
   * 为什么不交给 `liveConsumer` + 回收器：回收器 30 秒才扫一遍，这半分钟里卡还挂在屏上能点，点了走 `claim` 的
   * 孤儿分支，弹的是「提问的那一轮已经不在了」—— 而那一轮明明还在跑。撤回必须是即时的。
   * 空答案 = 撤回语义（与回收器同一条路）：客户端收到 ask.done 把卡移掉，不落答案消息。
   * 返回是否真撤掉了一张（已被作答 / 已清扫 ⇒ false，调用方不用关心先后）。
   */
  withdraw(askId: string, reason: string): boolean {
    const entry = this.pending.get(askId);
    if (!entry) return false;
    this.pending.delete(askId);
    this.clearStill(askId);
    entry.deliver(reason);
    this.events?.onAnswered(entry.ask.projectId, askId, "", "system");
    AskRegistry.cardSpan(entry).end("ask withdrawn by the host", { ...AskRegistry.terminalFields(entry) });
    return true;
  }

  /**
   * 2-3 · 机器 `machine` 的链路断了、D16 窗口内没连回来（agent-client/boot.ts `onAgentCtrlGone`）：经它挂着的卡（`machine`）按
   * 「工作机失去控制面」撤回 —— 长轮询收到 CTRL_GONE_ANSWER，卡所在房间落一句 ctrlGoneNotice，客户端照常收空答案的 ask.done 移卡。
   * 接入端在同一个窗口到点时收掉会话（还攒着的回调回 503 ECTRLGONE）；这里是控制面那一半，两端都不等对方告知。
   * 窗口内连回来的走不到这里：卡照挂，补发的同一个 key 由 cb 桥去重，断线期间的作答在重连后回放给席位。返回撤掉几张。
   */
  controlPlaneLost(machine: MachineId): number {
    let withdrawn = 0;
    for (const [id, entry] of [...this.pending.entries()]) {
      if (entry.machine !== machine) continue;
      this.pending.delete(id);
      this.clearStill(id);
      entry.deliver(CTRL_GONE_ANSWER);
      this.events?.onAnswered(entry.ask.projectId, id, "", "system");
      this.events?.onWithdrawn?.(entry.ask, ctrlGoneNotice(entry.ask));
      AskRegistry.cardSpan(entry).end("ask withdrawn: the work machine lost the control plane", { machine, ...(entry.ask.gate ? { gate: entry.ask.gate } : {}), ...AskRegistry.terminalFields(entry) });
      withdrawn += 1;
    }
    return withdrawn;
  }

  /**
   * 会话被杀/项目删除时清扫该项目的挂起 ask。
   *
   * **`reason` 会原样落到模型手里**（它就是那次 `ask_user` 工具调用的返回值），所以它必须让模型
   * 一眼认出"这不是人的回答"。口径统一在 `EXPIRED:` 前缀上 —— `ASK_USER_MCP_HINT` 教给模型的
   * 规则只有一条"以 `EXPIRED:` 开头 = 宿主撤回"，任何绕开这个前缀的撤回理由（此前的
   * `"project deleted"`）都会被那条规则漏掉，读起来就像用户真打了这么一句话。
   * 调用方一律走 {@link withdrawalReason} 拼，别自己写裸字符串。
   */
  cancelForProject(projectId: string, reason: string): void {
    for (const [id, entry] of [...this.pending.entries()]) {
      if (entry.ask.projectId !== projectId) continue;
      this.pending.delete(id);
      this.clearStill(id);
      entry.deliver(reason);
      this.events?.onAnswered(projectId, id, reason, "system");
      // review #1 major · 每张被清扫的卡也留一条终局行（与 withdrawn / expired 同形：askId + 等待时长 + 来源；gate 卡带 gate）——
      // 此前这条路零留痕，pending 降 debug 后默认通道就再也还原不出这张卡等了多久
      AskRegistry.cardSpan(entry).end("ask withdrawn because the project was cancelled", { ...(entry.ask.gate ? { gate: entry.ask.gate } : {}), ...AskRegistry.terminalFields(entry) });
    }
  }
}
