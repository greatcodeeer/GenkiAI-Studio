/**
 * 对话席（ChatAssistant）在跑的那一轮的 **nonce 表** —— 与引擎那张
 * （`ProjectSessionManager.engineKeys`）**刻意分家**。
 *
 * ## 为什么不能共用引擎那一张
 * `rotateEngineKey` 是 **per-project 单枚**：每起一个引擎 CLI 进程就把项目那一格覆盖掉。
 * 而对话席的只读降级轮**可以与引擎轮并行**（引擎忙 → 聊天轮自动降级只读，见 assistant.respond）。
 * 共用一张表的话，一次聊天 @ 就会把**正在跑的引擎轮**那枚 nonce 挤掉 ⇒ 引擎侧的
 * ask / phase_gate / genkiai-cron 全线 403，人机回路当场断掉。
 * 所以：两套 key 空间 + 两条判据，谁也别想覆盖谁。
 *
 * ## 生命周期：per-进程，进程退出即 delete
 * 引擎那枚 nonce 靠"下一轮换新的"作废旧的；对话轮**可能很久都没有下一轮**（没人 @ 就没有），
 * 而 ask-user MCP 自带 60 秒断线重试 —— 一个上一轮留下的僵尸 MCP 会一直重试。
 * 所以对话轮的 nonce 在**子进程退出的那一刻**就删掉，不等下一轮来覆盖。
 *
 * ## 它同时是"作答活性"的判据
 * `/internal/ask` 注册对话席的卡时，`liveConsumer` 就绑这枚 nonce：nonce 还在 = 那个
 * `claude -p` 子进程还活着 = 还有人在等这个答案。轮内的任何变化（工具调用、又流了一段文本）
 * 都不会动它 —— 与 `liveEngineTurnToken` 同一条语义：**绑轮身份，不绑"项目有没有轮在跑"**。
 */
import type { AskAnswerFacts } from "../ask-wait-clock.js";
import type { AskAttribution } from "@genkiai-studio/shared/ask-origin";
import type { BrowserBound, BrowserTurn, TurnMailBinding } from "../browser-access.js";
import { newId } from "../ids.js";
import { AnomalyTurnEvidence, missingAnomalyEvidence, type AnomalyEvidenceSnapshot } from "../anomaly-evidence.js";
import { createLogger } from "../log.js";

const log = createLogger("chat-turn");

/**
 * ## 这里曾经有一个 `ASK_PENDING_MAX_MS = 30 分钟`，已被删除（2026-07-31，bugfind #1）
 *
 * 它的作用是"对话席的卡挂满 30 分钟就撤回并向模型投 EXPIRED"。删掉的原因有两条，**都要记住**：
 *
 * 1. **用户拍板的语义是「没人点就一直等，不要任何默认到点执行」**。任何按时间到点的撤回都违背它，
 *    所以**不许把它改成一个更大的数字** —— 要的是没有时限。
 * 2. 它当初还基于一个**错误前提**：我以为"引擎席没有时限、所以隔夜 phase_gate 能等到第二天"，
 *    于是把 30 分钟当成对话席专属的合理折中。真相是（bugfind #1 @ `1e2a825d`）
 *    **claude CLI 自己有一根 idle 看门狗**（stdio 默认 1800000ms，独立于 `MCP_TOOL_TIMEOUT`，
 *    长轮询期间不发 progress 就会到点 abort）—— 两席都活不过 30 分钟，那个"阴性对照"本身是假的。
 *    治本是在两处 spawn env 上 `CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT=0`，不是在服务端加时限。
 *
 * **已知代价（用户已知悉）**：一张没人应答的卡 = 一个 claude 子进程长期挂起，
 * 回收只剩「有人回答 / 项目取消 / 服务重启」三条路。这与引擎席原有语义一致。
 * 消费者活性检查（轮已死 → 拒投 `orphaned`）**保留**：它跟时限无关，是"点了没反应"的治本位。
 */

/** 对话轮子进程要挂的两个钩子（ask 挂起 ⇒ 静默看门狗必须让路——换轨后由会话层的
 *  `setExternalAskWaiting` 宿主腿承接，见 cli-session 的 B41 两腿豁免）。 */
export interface ChatTurnHooks {
  /** 有一张属于本轮的 ask 挂起了。 */
  onAskOpen(): void;
  /** 那张 ask 收口了（作答 / 撤回 / 过期 / socket 断）。 */
  onAskClose(): void;
  /** T318 B4 · 那张 ask 被人答了：席位把它的 `{askId, by, chars, waitMs}` 记进自己的收尾行（`asks`），记下了回 true。
   *  实现了它 ⇒ `attributionOf` 交出的 turnRef 带 `noteAnswered`，记下了的短卡 `ask answered` 降 debug；不实现 / 回 false ⇒ 照旧 info。 */
  onAskAnswered?(facts: AskAnswerFacts): boolean;
  /** Host-owned read-only context, bound to this stream's provider and capabilities.
   * Only an active turn can invoke it; no filesystem or project identity comes from the model. */
  readContext?(query: Record<string, unknown>): { status: number; body: unknown };
}

interface ChatTurnEntry {
  projectId: string;
  /** Studio 时间线里的真实 turnId；异常归档由 nonce 反查，调用方不得自报。 */
  turnId: string;
  hooks: ChatTurnHooks;
  openAsks: number;
  /** 本轮的 ask 来源身份（bugfind #1）：**绑在轮上而不是绑在项目上** —— 与 nonce 同生命
   *  周期，进程退出即随 entry 一起消失，不会被下一轮读到上一轮的来源。 */
  attribution: TurnAttribution;
  /** T81 host-owned raw tool call/result sequence for this exact nonce lifetime. */
  anomalyEvidence: AnomalyTurnEvidence;
  /** 2026-09-10 · **这枚 nonce 此刻有没有一轮在跑**（AUDIT cfd65326 #1）。持久对话席的 nonce 与进程同生死、跨多轮不换，
   *  "nonce 命中"只证明进程还活着 —— root 这种按轮放行的东西必须另问"轮结束没"。`beginTurn` 置真、`endTurn` 置假；
   *  一次性席位（cron）进程即轮，issue 时以 `turnActive: true` 声明从 issue 起算活。 */
  turnActive: boolean;
  /** 本轮起点（ms，`beginTurn` 那一刻；一次性席位 = issue 那一刻）；没有活轮 = 0。root 通道拿它比调用子树的起始时刻。 */
  turnBeganAt: number;
  /** 2026-10-10 · 本轮选定的邮箱（browser-access.ts `TurnMailBinding`）：只对 `turnId` 那一轮有效，`beginTurn` / `endTurn` 清。 */
  mail: { turnId: string; binding: TurnMailBinding } | null;
}

/** 提卡那一轮的身份（服务端独有：不上卡、不进线协议）。ask 终态行靠它对上同一轮的收尾行：
 *  cron 轮（T279）= jobId + turnId，对上 `cron task turn end`；对话轮（T289）只有 turnId，对上 `CLI closed` / `Codex app-server closed`。 */
export interface AskTurnRef {
  jobId?: string;
  turnId: string;
  /** T318 B4 · 这一轮的席位接账（见 `ChatTurnHooks.onAskAnswered`）：AskRegistry 作答时调，记下了回 true；没有 ⇒ 没人接账。 */
  noteAnswered?: (facts: AskAnswerFacts) => boolean;
}

/** 起轮方报给注册表的来源：cron 轮多报一位 `jobId`（与 entry 的 turnId 一起拼成 `turnRef`）；`browserFor` = 这一轮替谁跑（云浏览器准入，browser-access.ts）。两位都只留在服务端。 */
export type TurnAttribution = AskAttribution & { jobId?: string } & BrowserBound;

/** `attributionOf` 交给 ask 注册路的来源：有一轮在跑就多带 `turnRef`，其余与 `AskAttribution` 相同（卡上只取 origin/label/askerId）。 */
export type ServerAskAttribution = AskAttribution & { turnRef?: AskTurnRef };

/** 绑在一把键上的担保扣住开关与封口（vouch-credential.ts 文件头「扣住」「封口」）。没给担保凭据表时三个都是空操作。 */
export interface VouchGate {
  hold(): void;
  open(): void;
  seal(): void;
}

/** `issue()` 交回给调用方的把手：env 里要发的那枚 key + 退出时的注销 + 这把 key 的担保扣住开关（只有 Gemini 席用）。 */
export interface ChatTurnLease {
  key: string;
  release(): void;
  vouchGate: VouchGate;
}

export class ChatTurnRegistry {
  private byKey = new Map<string, ChatTurnEntry>();

  /** `vouch`：担保凭据表（vouch-credential.ts）—— 租约释放即这枚 nonce 退役，它领过的那枚秘密一起作废。冒烟可不给。 */
  constructor(private readonly vouch?: { forget(key: string): void; hold(key: string): void; open(key: string): void; seal(key: string): void }) {}

  /** 起一个对话席子进程：发一枚 nonce（进 `GENKIAI_TURN_KEY`），返回带注销的把手。
   *  `attribution` = 这一轮是被什么带起来的（定时任务 / 某人在聊天里说话），省略 = `chat`。 */
  issue(projectId: string, hooks: ChatTurnHooks, attribution?: TurnAttribution, turnId = "", opts?: { turnActive?: boolean }): ChatTurnLease {
    const key = newId("ck");
    this.byKey.set(key, {
      projectId,
      turnId,
      hooks,
      openAsks: 0,
      attribution: attribution ?? { origin: "chat" },
      anomalyEvidence: new AnomalyTurnEvidence(),
      // 一次性席位（cron：进程即轮）由调用方声明从 issue 起就活；持久对话席缺省不活，活性由 beginTurn / endTurn 拨
      turnActive: opts?.turnActive === true,
      turnBeganAt: opts?.turnActive === true ? Date.now() : 0,
      mail: null,
    });
    let released = false;
    const vouch = this.vouch;
    return {
      key,
      // 租约释放后不再扣、不再封：`forget` 已经清掉这把键，再 hold / seal 会留下一条永不解除的记录
      vouchGate: {
        hold: () => {
          if (!released) vouch?.hold(key);
        },
        open: () => vouch?.open(key),
        seal: () => {
          if (!released) vouch?.seal(key);
        },
      },
      release: () => {
        if (released) return;
        released = true;
        const entry = this.byKey.get(key);
        this.byKey.delete(key);
        this.vouch?.forget(key);
        // 进程带着挂起的卡死掉：卡的 liveConsumer 下一拍就判 false，回收器 30s 内撤它
        if (entry && entry.openAsks > 0) {
          log.info("chat turn exited with pending ask(s) — they will be reaped as orphans", { projectId, openAsks: entry.openAsks });
        }
      },
    };
  }

  /**
   * **持久对话席**（2026-08-28 换轨）：会话进程跨多轮存活，同一枚 nonce 与进程同生死
   * （per-进程语义逐字不变——`release()` 仍在进程退出那一刻调）；每轮开跑时把归属与
   * turnId 换成本轮的，并重置异常证据 —— 证据的语义仍然按轮，不随进程累积。
   */
  beginTurn(key: string, attribution: TurnAttribution, turnId: string): void {
    const entry = this.byKey.get(key);
    if (!entry) return;
    entry.attribution = attribution;
    entry.turnId = turnId;
    entry.anomalyEvidence = new AnomalyTurnEvidence();
    entry.turnActive = true;
    entry.turnBeganAt = Date.now();
    entry.mail = null;
  }

  /**
   * 2026-09-10 · 轮的**终结点**（AUDIT cfd65326 #1）：归属回落成无人的 `chat`、turnId 清空、活性置假。
   * 从前轮末什么都不清 —— 主人一轮里留下的后台进程在轮结束后还能顶着主人的归属去要 root；员工轮留下的进程
   * 等到下一次主人 `beginTurn` 换了归属（nonce 不变）也能拿到。ask / cron / push 那些通道不受影响：它们只问 nonce。
   */
  endTurn(key: string): void {
    const entry = this.byKey.get(key);
    if (!entry) return;
    entry.turnActive = false;
    entry.turnBeganAt = 0;
    entry.attribution = { origin: "chat" };
    entry.turnId = "";
    entry.mail = null;
  }

  /** 这枚 nonce 此刻是不是有一轮在跑（不认识的 key = false）。 */
  isTurnActive(key: string | null | undefined): boolean {
    return !!key && (this.byKey.get(key)?.turnActive ?? false);
  }

  /** A persistent process may still hold its nonce after endTurn. Do not let that
   * process retrieve conversation history or workflow state outside an active turn. */
  readContext(key: string | null | undefined, query: Record<string, unknown>): { status: number; body: unknown } | null {
    const entry = key ? this.byKey.get(key) : undefined;
    if (!entry?.turnActive || !entry.hooks.readContext) return null;
    return entry.hooks.readContext(query);
  }

  /** 这枚 nonce 当前那一轮的起点（ms）；没有活轮 / 不认识 ⇒ null。 */
  turnBeganAtOf(key: string | null | undefined): number | null {
    const entry = key ? this.byKey.get(key) : undefined;
    return entry && entry.turnActive && entry.turnBeganAt > 0 ? entry.turnBeganAt : null;
  }

  /** 出示的 nonce 是不是**这个项目此刻某个活着的对话轮**的（僵尸握的是旧的 → false）。 */
  isCurrentTurnKey(projectId: string, key: string | null | undefined): boolean {
    if (!key) return false;
    return this.byKey.get(key)?.projectId === projectId;
  }

  /** 云浏览器准入（browser-access.ts）：这枚 nonce 此刻那一轮替谁跑。不是这个项目的 / 轮已结束 ⇒ null（`endTurn` 把归属清回无人的 `chat`）。 */
  browserTurnOf(projectId: string, key: string | null | undefined): BrowserTurn | null {
    const entry = key ? this.byKey.get(key) : undefined;
    if (!entry || entry.projectId !== projectId || !entry.turnActive) return null;
    return { turnId: entry.turnId, principal: entry.attribution.browserFor ?? null };
  }

  /**
   * 云浏览器准入：别人的话并进了这一轮 ⇒ 发起人当场撤掉（browser-access.ts），其余归属不动。
   * 撤掉了返回原发起人；没有活轮 / 本来就没有 ⇒ null。
   */
  dropBrowserPrincipal(key: string | null | undefined): string | null {
    const entry = key ? this.byKey.get(key) : undefined;
    const dropped = entry?.turnActive ? entry.attribution.browserFor : undefined;
    if (!entry || !dropped) return null;
    const { browserFor: _dropped, ...rest } = entry.attribution;
    entry.attribution = rest;
    return dropped;
  }

  /** 云浏览器准入：并入被明确拒绝（没写进子进程、消息排下一轮）⇒ 把刚撤掉的发起人放回去；没有活轮 ⇒ 不动。 */
  setBrowserPrincipal(key: string | null | undefined, who: string): void {
    const entry = key ? this.byKey.get(key) : undefined;
    if (!entry?.turnActive) return;
    entry.attribution = { ...entry.attribution, browserFor: who };
  }

  /** 2026-10-10 · 邮箱：这枚 nonce 此刻那一轮选定的邮箱（不是这个项目的 / 轮已结束 / 绑定属于上一轮 ⇒ null）。 */
  mailBindingOf(projectId: string, key: string | null | undefined): TurnMailBinding | null {
    const entry = key ? this.byKey.get(key) : undefined;
    if (!entry || entry.projectId !== projectId || !entry.turnActive || !entry.mail || !entry.turnId) return null;
    return entry.mail.turnId === entry.turnId ? entry.mail.binding : null;
  }

  /** 2026-10-10 · 邮箱：把选定结果记到 `turnId` 那一轮上；那一轮已经不是此刻的活轮（选卡期间轮结束 / 换轮）⇒ 不记，回 false。 */
  setMailBinding(projectId: string, key: string | null | undefined, turnId: string, binding: TurnMailBinding): boolean {
    const entry = key ? this.byKey.get(key) : undefined;
    if (!entry || entry.projectId !== projectId || !entry.turnActive || !turnId || entry.turnId !== turnId) return false;
    entry.mail = { turnId, binding };
    return true;
  }

  /** 这个项目此刻有没有对话席子进程在跑（`/internal/ask` 的门卫要区分 409 与 403）。 */
  hasLiveTurn(projectId: string): boolean {
    for (const entry of this.byKey.values()) if (entry.projectId === projectId) return true;
    return false;
  }

  /** 出示这枚 nonce 的那一轮的来源身份（认不出 = 兜底 `chat`；注册路径另有活轮门卫）。
   *  有一轮在跑（turnId 非空：`beginTurn` 置、`endTurn` 清，一次性席位 issue 时给）⇒ 另带 `turnRef`，注册时存进 `PendingAsk`，
   *  ask 终态行据此对上那一轮。cron 轮多一位 jobId（T279）；对话轮只有 turnId，不看 origin（T289：cron-meta 触发的对话轮同样带）。 */
  attributionOf(key: string | null | undefined): ServerAskAttribution {
    const entry = key ? this.byKey.get(key) : undefined;
    if (!entry) return { origin: "chat" };
    const { jobId, browserFor: _browserFor, ...attribution } = entry.attribution;
    const noted = entry.hooks.onAskAnswered;
    return entry.turnId
      ? { ...attribution, turnRef: { ...(jobId ? { jobId } : {}), turnId: entry.turnId, ...(noted ? { noteAnswered: (facts: AskAnswerFacts) => noted.call(entry.hooks, facts) } : {}) } }
      : attribution;
  }

  /** 已经通过 nonce 验身的对话席归档入口用；空串表示旧测试调用方没有提供 turnId。 */
  turnIdOf(key: string | null | undefined): string | null {
    if (!key) return null;
    return this.byKey.get(key)?.turnId || null;
  }

  recordAnomalyToolUse(key: string, name: string, input: unknown, toolUseId?: string | null): void {
    this.byKey.get(key)?.anomalyEvidence.recordToolUse(name, input, toolUseId);
  }

  recordAnomalyToolResult(key: string, toolUseId: string | null, output: unknown, isError: boolean): void {
    this.byKey.get(key)?.anomalyEvidence.recordToolResult(toolUseId, output, isError);
  }

  /** `anchor`（T316 ②）：举报自己说的东西（`anomalyAnchorText`），举证窗按它锚定；不给 ⇒ 只留尾。 */
  anomalyEvidenceOf(key: string | null | undefined, anchor?: string): AnomalyEvidenceSnapshot {
    if (!key) return missingAnomalyEvidence("missing Chat turn nonce");
    return this.byKey.get(key)?.anomalyEvidence.snapshot(anchor) ?? missingAnomalyEvidence("no live Chat turn evidence for this nonce");
  }

  /** ask 挂起 → 暂停该轮的静默看门狗（不这样做，180s 静默必被 SIGTERM，功能天生废）。 */
  askOpened(key: string): void {
    const entry = this.byKey.get(key);
    if (!entry) return;
    entry.openAsks += 1;
    entry.hooks.onAskOpen();
  }

  /** ask 收口 → 重新 arm 看门狗（作答之后流会继续，静默兜底必须回来）。 */
  askClosed(key: string): void {
    const entry = this.byKey.get(key);
    if (!entry) return;
    entry.openAsks = Math.max(0, entry.openAsks - 1);
    entry.hooks.onAskClose();
  }

  /** 诊断/冒烟用。 */
  size(): number {
    return this.byKey.size;
  }
}

/** 两席准入的结论（两套 key 空间各一条判据）。 */
export type AskAdmission =
  | { ok: true; seat: "engine" | "chat" }
  | { ok: false; status: 409 | 403; code: "no_live_turn" | "bad_turn_key"; message: string };

/** 两条门卫共用的输入（**同一组判据来源**：两张 nonce 表 + 两个活性谓词）。 */
export interface SeatInput {
  engineTurnLive: boolean;
  engineKeyOk: boolean;
  chatTurnLive: boolean;
  chatKeyOk: boolean;
}

/**
 * `/internal/ask` 的**幽灵门卫**（纯函数，供 http.ts 与冒烟共用同一张真值表）。
 *
 * 两条判据互不相通：
 * - **引擎席**：必须有真·引擎轮在跑（`hasLiveEngineTurn`）**且** nonce 是当前引擎会话的。
 * - **对话席**：nonce 命中对话轮表即可 —— 那张表 per-进程、进程退出即删，
 *   nonce 还在**本身就等价于**"那个子进程还活着"，不需要再问一次项目状态。
 *
 * **先问"有没有轮"再问"你是谁"**：一张没人等的卡挂起来是纯粹的坏事（能点、能答、
 * 答案却送进无主进程），快速失败最重要。**cron 那条刻意反过来，见 `admitInternalCron`。**
 */
export function admitInternalAsk(input: SeatInput): AskAdmission {
  // 一个轮都没有 = 只可能是上一进程猝死后存活的僵尸 CLI 在断线重试 —— 立即让它快速失败
  if (!input.engineTurnLive && !input.chatTurnLive) {
    return { ok: false, status: 409, code: "no_live_turn", message: "no engine or chat turn is running for this project — stale/orphaned CLI ask rejected" };
  }
  if (input.engineTurnLive && input.engineKeyOk) return { ok: true, seat: "engine" };
  if (input.chatKeyOk) return { ok: true, seat: "chat" };
  // 有轮在跑，但你出示的 nonce 两张表都不认（或压根没带）：僵尸撞上了后来的某一轮
  return {
    ok: false,
    status: 403,
    code: "bad_turn_key",
    message: "stale or missing GENKIAI_TURN_KEY — this ask did not come from the project's current engine or chat session",
  };
}

/**
 * `/internal/cron/*` 的门卫 —— **判据来源与 ask 同源（同一组 `SeatInput`），但按席位分支**。
 *
 * ## cron 为什么从"只认引擎席"放宽到两席（T42，2026-08-01）
 * 原先这里写着"只放宽 ask 这一条，cron 是 durable 且以真人名义发言，不该由一个聊天轮种下"。
 * 放宽的代价必须正面回应：**对话席是任何人在 chat 里 @ 一句就能起的**，把 durable cron 的写权
 * 给它，等于把"种下天天执行的任务"从引擎轮放宽到聊天 —— blast radius 实质变大。
 * 之所以仍然成立，是因为三道约束一条都没松：
 *  1. **回环 only**（`isLoopback`）—— 外网根本到不了这条路；
 *  2. **必须有活的对话轮租约**，而不是"这个项目有没有人在聊天"：判据是 `isCurrentTurnKey`
 *     这枚 per-进程 nonce，`assistant.respond` 在子进程的**每一条**退出路径（spawn 抛错 /
 *     close / error）上都 `release()`，**僵尸手里那把当场作废**；
 *  3. **作者仍由服务端 `hub.actingHumanOf` 解析**，调用方自报的一律不认。
 * 换句话说：能种下 cron 的，只能是"此刻真的活着的那个对话轮子进程本人"，
 * 而它本来就已经能替人说话了 —— 它多出来的权限是"让那句话每天再说一遍"，不是新的身份。
 *
 * ## 为什么**不**复用 ask 那张表的顺序
 * ask 先问"有没有轮"，cron 先问"你是谁"。这不是疏漏，是两条路的语义差别，而且顺序换过来
 * 会**实质降级安全信号**：僵尸拿着旧 nonce 撞进来时，ask 的顺序会先看见"项目里确实有轮在跑"
 * 而回 409 `no_live_turn` —— 把"你不是当前会话"这条真正的拒绝理由盖掉。cron 闸建立时就写着
 * "只问这个项目有没有轮在跑是不够的"，那句话在这里逐字有效。
 * **代价是两个函数**，收益是引擎席的每一格**逐字未变**（放宽前后逐格比对过）。
 *
 * ## 对话席上"轮没了"表现为 403 而不是 409
 * 对话轮的 nonce **与轮同生死**（表 per-进程、退出即删），所以"没有活的对话轮"和"key 不认"
 * 在这一席上**本来就是同一件事** —— 拿不到 409。409 只属于引擎席那一格：
 * "key 还是当前的、但引擎轮已经结束"。这不是少测了一格，是那一格在对话席上不存在。
 *
 * **`/internal/gate` 仍然只认引擎席**：phase_gate 的批准会切项目阶段，那是引擎轮的东西。
 */
export function admitInternalCron(input: SeatInput): AskAdmission {
  // ① **引擎席：两条 AND，与放宽前逐字相同** —— key 对但轮没了 ⇒ 409（不是 403）
  if (input.engineKeyOk) {
    if (!input.engineTurnLive) {
      return { ok: false, status: 409, code: "no_live_turn", message: "no engine turn is running for this project — run genkiai-cron from inside your own turn" };
    }
    return { ok: true, seat: "engine" };
  }
  // ② **对话席：nonce 命中即可** —— 命中本身就等价于"那个子进程还活着"
  if (input.chatKeyOk) return { ok: true, seat: "chat" };
  // ③ 两张表都不认（或压根没带）：僵尸、伪造、跨项目的 key 全落在这里
  return {
    ok: false,
    status: 403,
    code: "bad_turn_key",
    message: "stale or missing GENKIAI_TURN_KEY — only this project's current engine or chat session can change its scheduled tasks",
  };
}

/**
 * T74 `/internal/bug/file` 门卫：与 cron 同属「当前轮发起的即时写入」，所以两席都认且先验
 * nonce；但错误文案必须说 Bug 归档，不能复用 cron 的误导性诊断。
 */
export function admitInternalBugFile(input: SeatInput): AskAdmission {
  if (input.engineKeyOk) {
    if (!input.engineTurnLive) {
      return { ok: false, status: 409, code: "no_live_turn", message: "no engine turn is running for this project — file anomalies from inside the turn that observed them" };
    }
    return { ok: true, seat: "engine" };
  }
  if (input.chatKeyOk) return { ok: true, seat: "chat" };
  return {
    ok: false,
    status: 403,
    code: "bad_turn_key",
    message: "stale or missing GENKIAI_TURN_KEY — only the current main-project engine or chat turn can file an anomaly Bug",
  };
}

/**
 * 2026-09-10 · `/internal/seat/root` 的门卫（AUDIT cfd65326 #1）：与 cron 同一组判据来源，**外加对话席的轮活性**。
 * 引擎席一格不变（key 对 + 轮在跑；key 对轮没了 ⇒ 409）。对话席从前只问 nonce 命中 —— 那只证明持久进程还活着，
 * 而 root 是按**轮**放的：nonce 命中但轮已结束 ⇒ 409 `no_live_turn`（与引擎席同一语义），不再是放行。
 */
export function admitSeatRoot(input: SeatInput & { chatTurnActive: boolean }): AskAdmission {
  if (input.engineKeyOk) {
    if (!input.engineTurnLive) {
      return { ok: false, status: 409, code: "no_live_turn", message: "no engine turn is running for this project — root is only available from inside a live turn" };
    }
    return { ok: true, seat: "engine" };
  }
  if (input.chatKeyOk) {
    if (!input.chatTurnActive) {
      return { ok: false, status: 409, code: "no_live_turn", message: "the chat turn that carried this nonce has ended — root is only available from inside a live turn" };
    }
    return { ok: true, seat: "chat" };
  }
  return {
    ok: false,
    status: 403,
    code: "bad_turn_key",
    message: "stale or missing GENKIAI_TURN_KEY — only this project's current engine or chat turn can ask for root",
  };
}

/** T76 队列控制只属于 Chat 席：引擎/Auto-Run 即使拿着自己的有效 nonce 也不能借此改队列。 */
export function admitInternalQueue(input: SeatInput): AskAdmission {
  if (input.chatKeyOk) return { ok: true, seat: "chat" };
  return {
    ok: false,
    status: 403,
    code: "bad_turn_key",
    message: "stale or missing GENKIAI_TURN_KEY — only this project's current chat turn can manage its queue",
  };
}
