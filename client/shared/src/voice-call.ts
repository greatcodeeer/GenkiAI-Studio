/**
 * T244 · Assistant 席位实时语音通话的**控制器**（web / iOS 共用；零平台依赖，node 里可直接驱动——`smoke:assistant-voice` A 段）。
 *
 * 分工：
 *  - 平台层（web `lib/voice-call.ts` / iOS `chat/voiceCall.ts`）只负责传输本体：拿网关短期 secret、要麦克风（各自的音频层：web AudioWorklet、
 *    iOS 本地 Expo 模块 `GenkiAIVoiceAudio`）、经 shared `openVoiceGateway` 开到 Vercel AI Gateway 的 Realtime WebSocket（2026-09-08 起，从前是 WebRTC 直连 OpenAI）、
 *    把 Realtime 事件喂进来（`handleRealtimeEvent`；网关回来的事件外面裹一层 `{type: 规范化名, raw: OpenAI 原生事件}`，这里拆 `raw`）、把 Studio WS 的 `voice.*`
 *    回帧喂进来（`handleFrame`）、把连接态 / 离线事件喂进来；
 *  - 这里负责**状态与纪律**：席位此刻在听 / 在想 / 在说、双侧转写（只作落房来源，通话面不再实时显示）、记忆工具 + `delegate` 委托中转（挂钩②）、轮末转写配对与冲刷（挂钩③）、
 *    每条回复的 usage 上报（`voice.usage` ⇒ 服务端按用户当日记账，到上限以 `budget` 收尾）、网关 25 分钟会话上限（到限前 1 分钟提示、到限自动收尾）、七种收尾原因、
 *    keep-awake 取还成对、**同一个 `end()`** 收一切。
 *
 * 语音脑 = OpenAI Realtime（`VOICE_MODEL` 固定，不设备选）经 Vercel AI Gateway；文字脑不动。
 */
import type { C2S, S2C } from "./protocol.js";
import type { WsStatus } from "./ws-client.js";

/** 语音脑模型（Ethan 2026-09-08 拍板：gpt-realtime-2.1，不设备选切换）。服务端签发与客户端展示同一常量。 */
export const VOICE_MODEL = "gpt-realtime-2.1";
/** 同一个模型在 Vercel AI Gateway 上的 id（签发 / WebSocket `ai-model-id` 用它；展示仍用 `VOICE_MODEL`）。 */
export const VOICE_GATEWAY_MODEL = `openai/${VOICE_MODEL}`;
/**
 * 单次通话上限：Vercel AI Gateway 对每个 Realtime 会话硬限 25 分钟（到点网关自己关；另有 5 分钟空闲断、建连后 30 秒内必须开口）——
 * 我们在 24.5 分钟主动收尾（到限前 1 分钟提示），不等网关单方面断开。从前直连 OpenAI 时是 60 分钟。
 */
export const VOICE_GATEWAY_SESSION_MAX_MS = 25 * 60 * 1000;
export const VOICE_CALL_MAX_MS = VOICE_GATEWAY_SESSION_MAX_MS - 30 * 1000;
export const VOICE_CALL_WARN_BEFORE_MS = 60 * 1000;
/** 通话上限的分钟数（两端文案用它，不再写死「60」）。 */
export const VOICE_CALL_LIMIT_MINUTES = Math.round(VOICE_GATEWAY_SESSION_MAX_MS / 60_000);
/** 网关 Realtime WebSocket 的握手子协议：第一个是版本标记，第二个携带短期 secret（`ai-gateway-auth.<vcst_…>`）；与 `@ai-sdk/gateway` 的 `getGatewayRealtimeProtocols` 同形。 */
export const VOICE_GATEWAY_WS_PROTOCOL = "ai-gateway-realtime.v1";
export function voiceGatewayProtocols(clientSecret: string): string[] {
  return [VOICE_GATEWAY_WS_PROTOCOL, `ai-gateway-auth.${clientSecret}`];
}
/** Realtime 音频线格式（两端采集 / 播放都按它）：24 kHz 单声道 PCM16，事件里 base64。 */
export const VOICE_PCM_SAMPLE_RATE = 24_000;
/**
 * gpt-realtime-2.1 在 Vercel AI Gateway 上的单价（美元 / token；2026-09-08 从网关 `/v1/models` 抄下：input 4e-6、output 24e-6、input_cache_read 4e-7、
 * audio_input 32e-6、audio_output 64e-6）。服务端按它把每条 `response.done` 的 usage 折成美元记账；改价只改这一处。
 */
export const VOICE_PRICES_USD_PER_TOKEN = { textIn: 4e-6, textCachedIn: 4e-7, audioIn: 32e-6, audioCachedIn: 4e-7, textOut: 24e-6, audioOut: 64e-6 } as const;
/** 每用户每日语音预算的缺省（美元；Ethan 2026-09-08 拍板 1 美元）。服务端可用 `ai.vercel_gateway.voice_daily_budget_usd` / `STUDIO_VOICE_DAILY_BUDGET_USD` 覆盖。 */
export const VOICE_DAILY_BUDGET_USD_DEFAULT = 1;
/** 通话中可用的记忆工具（schema 与 genkiai-memory MCP 同义；服务端 `runMemoryTool` 同一张表）。 */
export const VOICE_MEMORY_TOOLS = ["recall", "remember", "forget"] as const;
/**
 * 2026-09-08 Ethan 拍板「方案 A」：语音脑没有搜索 / 读文件 / 项目工具——这些都长在文字脑（Claude CLI 席位）上。
 * `delegate(task)` 把一个查询委托给**同一只席位的文字脑**跑一个不落房的子轮（服务端 `StaffSeat.queryTurn`），
 * 结果文本回填给语音模型口语化转述。实参只有 task；身份仍由服务端按当前用户 + 席位定。
 */
export const VOICE_DELEGATE_TOOL = "delegate" as const;
/** 语音脑可调用的全部函数工具（控制器中转白名单 = 服务端 `voiceToolArgs` 白名单）。 */
export const VOICE_CALL_TOOLS = [...VOICE_MEMORY_TOOLS, VOICE_DELEGATE_TOOL] as const;
/** 回复已结束但主人那段话的转写还没到（OpenAI 文档：输入转写「可能先于或晚于 Response 事件」）：最多等这么久再冲刷，保住房里与记忆里的先后顺序。 */
export const VOICE_TRANSCRIPT_HOLD_MS = 2500;
/** T246 · 每通话记住的 `response.done` id 上限（网关会话硬限 25 分钟，几百条回复封顶；超过丢最早的）。 */
export const VOICE_DONE_IDS_MAX = 512;
export type VoiceMemoryTool = (typeof VOICE_MEMORY_TOOLS)[number];
export type VoiceCallTool = (typeof VOICE_CALL_TOOLS)[number];

/** 控制器往 Studio WS 发的三种帧（工具中转 / 轮末转写 / 每条回复的 usage）。 */
export type VoiceOutFrame = Extract<C2S, { t: "voice.tool" | "voice.turn" | "voice.usage" }>;
export type VoiceTurnFrame = Extract<C2S, { t: "voice.turn" }>;
export type VoiceUsageFrame = Extract<C2S, { t: "voice.usage" }> & { usageId: string; elapsedSec: number };

/** 七种收尾原因：`budget` = 当日语音预算到上限（服务端 `voice.budget exceeded`）。 */
export type VoiceEndReason = "hangup" | "offline" | "ws_lost" | "upstream_lost" | "time_limit" | "failed" | "budget";
export type VoicePhase = "connecting" | "live" | "ended";
/** 席位此刻的处境（通话面小脸态的输入）：listening = 主人在说、thinking = 等回复、speaking = 席位在说。 */
export type VoiceActivity = "idle" | "listening" | "thinking" | "speaking";

export interface VoiceCallState {
  callId: string;
  staffId: string;
  phase: VoicePhase;
  reason: VoiceEndReason | null;
  /** 收尾 / 失败时的可读原因（上游错误文本等）；正常挂断为 null。 */
  error: string | null;
  startedAt: number | null;
  endedAt: number | null;
  muted: boolean;
  /** Studio control channel is recovering; the separate audio connection stays live. */
  studioReconnecting: boolean;
  activity: VoiceActivity;
  /** 双侧转写（2026-09-08 起通话面**不再实时显示**——只作冲刷落房的来源与探针的观测位）：主人 = 最近一段输入转写（完成态）；助手 = 当前回复的流式转写。 */
  userCaption: string;
  assistantCaption: string;
  /** 正在委托文字脑查（`delegate` 已发、结果未回）的次数：>0 ⇒ 通话面显示「正在查…」。 */
  delegating: number;
  /** 服务端**已确认落房**的轮数（`voice.turn.ack ok` / HTTP 兜底成功才计；review#1：发出去不等于收到，通话面「已记录 N 轮」只报确认过的）。 */
  turns: number;
  /** 通话中记忆工具回过 ok:false（记忆不可达）——通话继续，UI 提示。 */
  memoryDegraded: boolean;
  /** 到限前 1 分钟提示位。 */
  timeWarning: boolean;
  /** WS 断时没能立刻送出、已交出箱（或仍留在控制器里）的轮数——转写没丢，只是晚到。 */
  unsentTurns: number;
  /** 记忆可用性（review#1）：签发时的 grant.memory 初始化；工具回帧 unreachable ⇒ 不可用、ok ⇒ 可用；memoryDegraded = unreachable。 */
  memoryState: "on" | "off" | "unreachable";
  /** 当日语音预算（美元）：签发回执初始化，每条 `voice.budget` 回帧更新；null = 老服务端没给。 */
  /** 美元两格是每日口述闸（老服务端只有它们）；2026-09-13 起通话面画 `callSec / callLimitSec`（本周通话分钟，`resetsAt` 毫秒）。 */
  budget: { limitUsd: number; spentUsd: number; callSec?: number; callLimitSec?: number; resetsAt?: number } | null;
}

/** 平台层交给控制器的传输句柄（2026-09-08 起 = 网关 WebSocket + 本端音频层，见 `voice-gateway.ts`）。 */
export interface VoiceTransport {
  /** 往上游发一条 OpenAI Realtime 客户端事件（网关原样转给 OpenAI）；连接未开 ⇒ false。 */
  sendEvent(event: Record<string, unknown>): boolean;
  setMuted(muted: boolean): void;
  close(): void;
}

export interface VoiceKeepAwake {
  acquire(): void;
  release(): void;
}

export interface VoiceCallDeps {
  staffId: string;
  callId: string;
  keepAwake: VoiceKeepAwake;
  /** 发 Studio WS 帧（`voice.tool` / `voice.turn`）；返回 false = WS 不在 ⇒ 工具帧视为 ws_lost 收尾。 */
  sendFrame: (frame: VoiceOutFrame) => boolean;
  /** WS 发不出去的 `voice.turn`（已产生的转写）交给它兜底——平台层先试 HTTP、再进重连出箱；**没有它转写也不丢**（留在控制器 `unsent`）。 */
  queueTurn?: (frame: VoiceTurnFrame) => void;
  /** Takes ownership before sending and retains every report until a persisted ACK,
   * independently of this controller. Required to keep audio live during a Studio outage. */
  queueUsage?: (frame: VoiceUsageFrame) => void;
  onChange?: (state: VoiceCallState) => void;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  maxMs?: number;
  warnBeforeMs?: number;
  /** Recovered connection shares the original call's deadline, including its handshake. */
  deadlineAt?: number;
  /** Opt-in grace for a transient Studio disconnect (iOS). Zero keeps legacy behavior. */
  studioReconnectMs?: number;
}

/** Realtime 服务端事件的最小形状（只取用到的字段；其余原样透传）。 */
export interface RealtimeEvent {
  type: string;
  [k: string]: unknown;
}

/**
 * Vercel AI Gateway 把每条 OpenAI 事件裹成 `{type: 规范化名（session-created / audio-delta / custom …）, …, raw: OpenAI 原生事件}`——
 * 控制器与音频层都只认 OpenAI 原生事件：有 `raw.type` 就拆出来，没有（直连 / 探针喂的原生事件）原样返回。
 */
export function unwrapRealtimeEvent(ev: RealtimeEvent): RealtimeEvent {
  const raw = ev["raw"];
  if (raw && typeof raw === "object" && !Array.isArray(raw) && typeof (raw as { type?: unknown }).type === "string") return raw as RealtimeEvent;
  return ev;
}

/** `response.done` 的 usage 形状（OpenAI Realtime；只取计费要用的分项，缺项按 0）。 */
export interface VoiceUsage {
  input_tokens?: number;
  output_tokens?: number;
  input_token_details?: { text_tokens?: number; audio_tokens?: number; cached_tokens?: number; cached_tokens_details?: { text_tokens?: number; audio_tokens?: number } };
  output_token_details?: { text_tokens?: number; audio_tokens?: number; reasoning_tokens?: number };
}

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);

/**
 * 一条回复的 usage 折成美元（`VOICE_PRICES_USD_PER_TOKEN`）：输入按文本 / 音频分开，缓存命中的那部分按缓存价（cached 是 text/audio 的子集，先减掉）；
 * 输出文本（含 reasoning）与音频分开。非对象 / 全零 ⇒ 0。服务端记账与客户端展示同一函数。
 */
export function voiceUsageCostUsd(usage: unknown): number {
  if (!usage || typeof usage !== "object") return 0;
  const u = usage as VoiceUsage;
  const inD = u.input_token_details ?? {};
  const outD = u.output_token_details ?? {};
  const cachedText = num(inD.cached_tokens_details?.text_tokens);
  const cachedAudio = num(inD.cached_tokens_details?.audio_tokens);
  // 老形状只有 cached_tokens 总数、没有分项 ⇒ 全算成文本缓存（两者同价）
  const cachedOnly = cachedText + cachedAudio === 0 ? num(inD.cached_tokens) : 0;
  const textIn = Math.max(0, num(inD.text_tokens) - cachedText - cachedOnly);
  const audioIn = Math.max(0, num(inD.audio_tokens) - cachedAudio);
  // 没有分项时退回总数：全按文本价（保守但不为零）
  const textInFallback = !inD.text_tokens && !inD.audio_tokens ? num(u.input_tokens) : 0;
  const textOut = num(outD.text_tokens) + num(outD.reasoning_tokens);
  const audioOut = num(outD.audio_tokens);
  const textOutFallback = !outD.text_tokens && !outD.audio_tokens && !outD.reasoning_tokens ? num(u.output_tokens) : 0;
  const p = VOICE_PRICES_USD_PER_TOKEN;
  const usd =
    (textIn + textInFallback) * p.textIn + (cachedText + cachedOnly) * p.textCachedIn + audioIn * p.audioIn + cachedAudio * p.audioCachedIn + (textOut + textOutFallback) * p.textOut + audioOut * p.audioOut;
  return Number.isFinite(usd) && usd > 0 ? usd : 0;
}

/**
 * 通话面把 `activity` 翻成 bloub 头像状态：说 / 想 ⇒ thinking（忙碌），听 ⇒ notify（等待），闲 ⇒ idle。
 * 2026-10-29 Ethan：建连中（`phase === "connecting"`）是**拨号态**——小脸换成三点等待（thinking），配「Calling…」与拨号音；
 * 不用 notify（看着像忙碌中），头像后面也不画波纹（Ethan 23:39「只需要头像换成三个点那种动画」），不走计时。
 * 2026-09-08 Ethan：委托文字脑查询期间（`delegating > 0`，live 下）小脸使用「轨道」（bloub `orbit`），
 * 不再傻等——优先于 activity（模型说着「我查一下」时 activity 仍是 speaking）；建连 / 已收尾不受它影响。
 */
export function voiceAvatarState(activity: VoiceActivity, phase?: VoicePhase, delegating = 0): "idle" | "thinking" | "notify" | "orbit" {
  if (phase === "connecting") return "thinking";
  if (delegating > 0 && phase !== "ended") return "orbit";
  if (activity === "speaking" || activity === "thinking") return "thinking";
  if (activity === "listening") return "notify";
  return "idle";
}

/**
 * 接通 / 挂断的提示边沿（Ethan 2026-10-29「接通和挂断的时候有个比较大的震动」）：平台层每次发布快照都调 `observe`。
 * 同一轮同步发布只看最后一个（微任务里结算）：iOS 上游断线自动重拨时 `ended → connecting` 同步连发，那不是挂断。
 * 一通用户发起的通话只报一次接通（自动重拨接回 live 不再报）；进行中（connecting / live）的通话变成 ended 或被清掉 ⇒ 报一次挂断，
 * 没接通就结束（拨号中挂断、签发失败）也算。
 */
export function createVoiceCallCues(cues: { connected(): void; ended(): void }): { observe(state: VoiceCallState | null): void } {
  let latest: VoiceCallState | null = null;
  let queued = false;
  let active = false;
  let connected = false;
  const settle = (): void => {
    queued = false;
    if (latest && latest.phase !== "ended") {
      active = true;
      if (latest.phase === "live" && !connected) {
        connected = true;
        cues.connected();
      }
      return;
    }
    if (active) cues.ended();
    active = false;
    connected = false;
  };
  return {
    observe(state) {
      latest = state;
      if (queued) return;
      queued = true;
      queueMicrotask(settle);
    },
  };
}

/** 收尾原因 → 可读文案键（两端各自翻译；键在这里钉死，探针按键断）。 */
export function voiceEndReasonKey(reason: VoiceEndReason): string {
  return `voice.ended.${reason}`;
}

const asStr = (v: unknown): string => (typeof v === "string" ? v : "");

export class VoiceCallController {
  state: VoiceCallState;
  private transport: VoiceTransport | null = null;
  private pendingUser: string[] = [];
  private assistantBuf = "";
  /** 已提交（input_audio_buffer.committed）但转写还没到的用户输入 item：非空时 response.done 先按住不冲刷。 */
  private awaitingTranscripts = new Set<string>();
  /**
   * T246 · 已处理过的 `response.done` 的 response.id（每通话有界：超过 VOICE_DONE_IDS_MAX 丢最早的）。上游网关流不保证 exactly-once
   * （2026-09-09 实录：同一 response.done 82ms 内送达两次 ⇒ usage 被扣了两次），同 id 第二次到达整条跳过——不再上报 usage、不再冲刷、不再补催。
   */
  private doneResponseIds = new Set<string>();
  /** 上游重复投递 `response.done` 的次数（可观测：HUD / 探针读 state 用不到，留给日志与冒烟断言）。 */
  duplicateResponseDone = 0;
  private holdTimer: unknown = null;
  /** 已转给服务端、结果未回的工具调用（toolCallId → 工具名）：回帧按它分流——记忆态只跟记忆工具走，delegate 回帧只清「正在查」。 */
  private pendingTools = new Map<string, VoiceCallTool>();
  /**
   * 上游是否有一条回复在生成（`response.created` … `response.done`）。Realtime 一次只许一条活跃回复：活跃期间再发 `response.create`
   * 只会换来 `conversation_already_has_active_response`（回复不建、工具结果永远念不出来）。所以工具结果回填时若回复仍活跃，
   * `response.create` 延后到本条 `response.done` 再发（`responseCreatePending`）；收到那条错误码也同样标记、下一次 done 补发。
   */
  private responseActive = false;
  private responseCreatePending = false;
  /** 已装帧、尚未收到服务端确认的轮（turnId）：ack ok / HTTP 兜底成功各计一次，重复确认不重复计。 */
  private pendingAcks = new Set<string>();
  private turnSeq = 0;
  private warnTimer: unknown = null;
  private endTimer: unknown = null;
  private studioReconnectTimer: unknown = null;
  private queuedTools = new Map<string, Extract<VoiceOutFrame, { t: "voice.tool" }>>();
  private abandonedTools = new Set<string>();
  private usageSeq = 0;
  /** 平台已为这通电话签出 secret（`noteGranted`）：从那一刻起它在平台上占着一整通的预留，收尾必须有回执。 */
  private granted = false;
  private awakeHeld = false;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private readonly maxMs: number;
  private readonly warnBeforeMs: number;

  constructor(private readonly deps: VoiceCallDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = deps.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
    this.maxMs = deps.maxMs ?? VOICE_CALL_MAX_MS;
    this.warnBeforeMs = deps.warnBeforeMs ?? VOICE_CALL_WARN_BEFORE_MS;
    this.state = {
      callId: deps.callId,
      staffId: deps.staffId,
      phase: "connecting",
      reason: null,
      error: null,
      startedAt: null,
      endedAt: null,
      muted: false,
      studioReconnecting: false,
      activity: "idle",
      userCaption: "",
      assistantCaption: "",
      delegating: 0,
      turns: 0,
      memoryDegraded: false,
      timeWarning: false,
      unsentTurns: 0,
      memoryState: "on",
      budget: null,
    };
    // A redial must expire even while waiting for its grant or transport to open.
    if (deps.deadlineAt !== undefined) this.armTimeLimit(deps.deadlineAt);
  }

  private armTimeLimit(deadlineAt: number): void {
    const remaining = Math.max(0, deadlineAt - this.now());
    this.warnTimer = this.setTimer(() => this.emit({ timeWarning: true }), Math.max(0, remaining - this.warnBeforeMs));
    this.endTimer = this.setTimer(() => this.end("time_limit"), remaining);
  }

  /**
   * 签发回执到了（平台层拿到 grant 后第一件事调它，**在**判 `isEnded()` 之前）。平台签发即预留一整通、等这通电话的第一条回执来结算；
   * 等不到就按整通记账。所以没接通就收尾的通话（没麦克风 / 建连失败 / 签发在途时挂断）也要回一条 0 秒的收尾帧 ——
   * 已经收尾 ⇒ 当场补报；还没收尾 ⇒ `end()` 里报。
   */
  noteGranted(): void {
    if (this.granted) return;
    this.granted = true;
    if (this.state.phase === "ended") this.deliverFinalUsage();
  }

  /** 收尾帧：把最后一段接通秒数报给服务端（usage 空、无 responseId）；没接通过就是 0 秒。 */
  private deliverFinalUsage(): void {
    try {
      this.deliverUsage({ t: "voice.usage", staffId: this.state.staffId, callId: this.state.callId, usageId: "final", usage: {}, elapsedSec: this.elapsedSec(), final: true });
    } catch {
      /* WS 不在 */
    }
  }

  /** 签发回执里的当日预算（老服务端没给 ⇒ 不动）。 */
  setBudget(budget: { limitUsd: number; spentUsd: number; week?: { callSec: number; callLimitSec: number; resetsAt: number } } | null | undefined): void {
    if (budget && typeof budget.limitUsd === "number" && typeof budget.spentUsd === "number") {
      const w = budget.week;
      this.emit({
        budget: {
          limitUsd: budget.limitUsd,
          spentUsd: budget.spentUsd,
          ...(w && typeof w.callSec === "number" && typeof w.callLimitSec === "number" ? { callSec: w.callSec, callLimitSec: w.callLimitSec, ...(typeof w.resetsAt === "number" ? { resetsAt: w.resetsAt } : {}) } : {}),
        },
      });
    }
  }

  /** 签发回执里的记忆态（挂钩①的结果）：unreachable ⇒ 通话面一开始就提示「记忆暂不可用」。 */
  setMemoryState(state: "on" | "off" | "unreachable"): void {
    this.emit({ memoryState: state, memoryDegraded: state === "unreachable" });
  }

  /** 没交给出箱的未送轮（deps.queueTurn 缺席时留在这里，平台层可取走）。 */
  readonly unsent: VoiceTurnFrame[] = [];

  /** 终态判定走方法（不走 `state.phase` 直读）：平台层在 await 之间反复问，TS 的属性收窄跨 await 会误判成"永远不可能"。 */
  isEnded(): boolean {
    return this.state.phase === "ended";
  }

  private emit(patch: Partial<VoiceCallState>): void {
    this.state = { ...this.state, ...patch };
    this.deps.onChange?.(this.state);
  }

  /** Transport ready: enter live; recovered connections retain the original deadline. */
  attach(transport: VoiceTransport, ready = true): void {
    if (this.state.phase === "ended") {
      transport.close();
      return;
    }
    this.transport = transport;
    if (this.deps.deadlineAt !== undefined && this.now() >= this.deps.deadlineAt) {
      this.end("time_limit");
      return;
    }
    transport.setMuted(this.state.muted);
    if (ready && !this.awakeHeld) {
      this.awakeHeld = true;
      this.deps.keepAwake.acquire();
    }
    if (ready && this.state.phase === "connecting") {
      const startedAt = this.now();
      if (this.deps.deadlineAt === undefined) this.armTimeLimit(startedAt + this.maxMs);
      // startedAt remains per-connection: usage must not bill the previous leg again.
      this.emit({ phase: "live", startedAt, activity: "idle" });
    }
  }

  /** Realtime 服务端事件（网关 WebSocket 上每条 JSON；裹着 `raw` 的先拆）。 */
  handleRealtimeEvent(wrapped: RealtimeEvent): void {
    if (this.state.phase === "ended") return;
    const ev = unwrapRealtimeEvent(wrapped);
    switch (ev.type) {
      case "input_audio_buffer.speech_started":
        // 主人开口 = 打断（server VAD 自己会截断上游回复）；助手字幕留着，等新回复再换
        this.emit({ activity: "listening" });
        return;
      case "input_audio_buffer.speech_stopped":
        this.emit({ activity: "thinking" });
        return;
      case "input_audio_buffer.committed": {
        // 一段用户输入落成 item：它的转写会异步到（可能晚于本轮回复结束）——记下 item_id，回复结束时据此决定要不要先按住
        const itemId = asStr(ev["item_id"]);
        if (itemId) this.awaitingTranscripts.add(itemId);
        return;
      }
      case "conversation.item.input_audio_transcription.completed": {
        const text = asStr(ev["transcript"]).trim();
        const itemId = asStr(ev["item_id"]);
        if (itemId) this.awaitingTranscripts.delete(itemId);
        if (text) {
          this.pendingUser.push(text);
          this.emit({ userCaption: text });
        }
        // 回复早已结束、正等这段转写 ⇒ 现在可以按先后顺序冲刷了
        if (this.holdTimer !== null && this.awaitingTranscripts.size === 0) this.releaseHeldTurn();
        return;
      }
      case "conversation.item.input_audio_transcription.failed": {
        const itemId = asStr(ev["item_id"]);
        if (itemId) this.awaitingTranscripts.delete(itemId);
        if (this.holdTimer !== null && this.awaitingTranscripts.size === 0) this.releaseHeldTurn();
        return;
      }
      case "response.created":
        // 上一轮还按着等转写就先冲刷它（主人已经开口说下一段了，不能把两轮搅在一起）
        if (this.holdTimer !== null) this.releaseHeldTurn();
        this.responseActive = true;
        this.assistantBuf = "";
        this.emit({ activity: "thinking", assistantCaption: "" });
        return;
      case "response.output_audio_transcript.delta":
        this.assistantBuf += asStr(ev["delta"]);
        this.emit({ activity: "speaking", assistantCaption: this.assistantBuf });
        return;
      case "response.output_audio_transcript.done": {
        const text = asStr(ev["transcript"]);
        if (text) this.assistantBuf = text;
        this.emit({ assistantCaption: this.assistantBuf });
        return;
      }
      case "response.function_call_arguments.done":
        this.relayToolCall(asStr(ev["name"]), asStr(ev["call_id"]), asStr(ev["arguments"]));
        return;
      case "response.done": {
        // T246 · 同一 response.id 的 done 第二次到达 ⇒ 整条跳过（上游重复投递；见 doneResponseIds 注释）
        const doneId = asStr((ev["response"] as { id?: unknown } | undefined)?.["id"]);
        if (doneId) {
          if (this.doneResponseIds.has(doneId)) {
            this.duplicateResponseDone++;
            return;
          }
          this.doneResponseIds.add(doneId);
          if (this.doneResponseIds.size > VOICE_DONE_IDS_MAX) this.doneResponseIds.delete(this.doneResponseIds.values().next().value as string);
        }
        // 只有函数调用、没有正文的回复（工具轮）不冲刷：主人这段话等下一个带正文的回复一起配对。
        // 有正文但主人那段的转写还没到（review#1 major：转写事件可能晚于 Response 事件）⇒ 按住最多 VOICE_TRANSCRIPT_HOLD_MS，
        // 转写一到就冲刷；超时按现有内容冲刷（晚到的那段只能跟下一轮）。
        if (this.assistantBuf.trim().length > 0) {
          if (this.awaitingTranscripts.size > 0) {
            if (this.holdTimer === null) this.holdTimer = this.setTimer(() => this.releaseHeldTurn(), VOICE_TRANSCRIPT_HOLD_MS);
          } else {
            this.flushTurn(false);
          }
        }
        this.responseActive = false;
        this.emit({ activity: "idle" });
        // 回复活跃期间到达的工具结果（或被上游以 already_active 拒过的那次催问）：现在这条回复真的结束了，补发 response.create
        if (this.responseCreatePending) {
          this.responseCreatePending = false;
          this.transport?.sendEvent({ type: "response.create" });
        }
        this.reportUsage(ev);
        return;
      }
      case "error": {
        const err = ev["error"] as { message?: unknown; code?: unknown } | undefined;
        if (asStr(err?.["code"]) === "conversation_already_has_active_response") {
          // 上一条回复还没结束就催了：不算故障，本条 response.done 到时再催一次（工具结果已在会话里，不会丢）
          this.responseActive = true;
          this.responseCreatePending = true;
          return;
        }
        this.emit({ error: asStr(err?.["message"]) || "realtime error" });
        return;
      }
      default:
        return;
    }
  }

  /** The platform outbox owns response usage before any transport attempt. */
  private reportUsage(ev: RealtimeEvent): void {
    const response = ev["response"] as { id?: unknown; usage?: unknown } | undefined;
    const usage = response?.usage;
    if (!usage || typeof usage !== "object") return;
    const responseId = typeof response?.id === "string" ? response.id : undefined;
    const usageId = responseId && responseId.length <= 180 ? `response:${responseId}` : `event:${++this.usageSeq}`;
    this.deliverUsage({ t: "voice.usage", staffId: this.state.staffId, callId: this.state.callId, usageId, ...(responseId ? { responseId } : {}), usage: usage as Record<string, unknown>, elapsedSec: this.elapsedSec() });
  }

  private deliverUsage(frame: VoiceUsageFrame): void {
    if (this.deps.queueUsage) this.deps.queueUsage(frame);
    else {
      const { usageId: _deliveryId, ...legacy } = frame;
      this.deps.sendFrame(legacy); // Legacy embedders retain their immediate-send behavior.
    }
  }

  /** 2026-09-13 · 接通至今的累计秒数（服务端按增量记本周通话分钟）；还没 live 就是 0。 */
  private elapsedSec(): number {
    return this.state.startedAt === null ? 0 : Math.min(VOICE_GATEWAY_SESSION_MAX_MS / 1000, Math.max(0, Math.round((this.now() - this.state.startedAt) / 1000)));
  }

  /** 挂钩②：模型要记忆 / 要委托文字脑查 ⇒ 经 Studio WS 转给服务端（身份由服务端定；这里原样转实参）。 */
  private relayToolCall(name: string, callId: string, rawArgs: string): void {
    let args: Record<string, unknown> = {};
    try {
      const parsed: unknown = rawArgs ? JSON.parse(rawArgs) : {};
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
    } catch {
      args = {};
    }
    if (!callId) return;
    if (!(VOICE_CALL_TOOLS as readonly string[]).includes(name)) {
      this.completeToolCall(callId, `unknown tool: ${name}`);
      return;
    }
    const tool = name as VoiceCallTool;
    const frame: Extract<VoiceOutFrame, { t: "voice.tool" }> = { t: "voice.tool", staffId: this.state.staffId, callId: this.state.callId, toolCallId: callId, tool, args };
    if (!this.deps.sendFrame(frame)) {
      if (!this.deps.studioReconnectMs) { this.end("ws_lost"); return; }
      if (this.queuedTools.size >= 32) { this.end("ws_lost"); return; }
      // Only unsent calls can be retried: remember/forget/delegate may have effects.
      this.queuedTools.set(callId, frame);
      this.onSocketStatus("closed");
      return;
    }
    this.pendingTools.set(callId, tool);
    if (tool === VOICE_DELEGATE_TOOL) this.emit({ delegating: this.state.delegating + 1 });
  }

  /**
   * 把工具结果回填给模型并催下一段回复。回填立刻发（进会话即可）；`response.create` 只在没有活跃回复时立刻发——
   * 模型说着「我查一下」的那条回复还没 done 就催，上游只会回 already_active 而不建新回复，答案就永远念不出来了。
   */
  private completeToolCall(callId: string, output: string): void {
    const t = this.transport;
    if (!t) return;
    t.sendEvent({ type: "conversation.item.create", item: { type: "function_call_output", call_id: callId, output } });
    if (this.responseActive) {
      this.responseCreatePending = true;
      return;
    }
    t.sendEvent({ type: "response.create" });
  }

  /** 按住的那一轮（回复已结束、等转写）现在冲刷；计时器清掉。 */
  private releaseHeldTurn(): void {
    if (this.holdTimer !== null) {
      this.clearTimer(this.holdTimer);
      this.holdTimer = null;
    }
    this.flushTurn(false);
  }

  /** Studio WS 的 `voice.*` 回帧。 */
  handleFrame(frame: S2C): void {
    // 落房回执在通话收尾后也要认（最后一轮 final 冲刷的 ack 一定晚于 ended）
    if (frame.t === "voice.turn.ack" && frame.callId === this.state.callId) {
      if (frame.ok) {
        if (frame.turnId) this.noteTurnPersisted(frame.turnId);
      } else if (this.state.phase !== "ended") {
        this.emit({ error: frame.message ?? "voice turn rejected" });
      }
      return;
    }
    if (this.state.phase === "ended") return;
    if (frame.t === "voice.budget" && frame.callId === this.state.callId) {
      // 服务端记完账回的预算：到上限 ⇒ 以 budget 收尾（待送转写照常冲刷）；否则只更新数字。
      // 2026-09-13 · 通话面画本周分钟（callSec / callLimitSec）；老服务端只回美元两格
      this.emit({
        budget: {
          limitUsd: frame.limitUsd,
          spentUsd: frame.spentUsd,
          ...(typeof frame.callSec === "number" && typeof frame.callLimitSec === "number" ? { callSec: frame.callSec, callLimitSec: frame.callLimitSec, ...(typeof frame.resetsAt === "number" ? { resetsAt: frame.resetsAt } : {}) } : {}),
        },
      });
      if (frame.exceeded) this.end("budget");
      return;
    }
    if (frame.t === "voice.tool.result" && frame.callId === this.state.callId) {
      if (this.abandonedTools.has(frame.toolCallId)) return;
      const tool = this.pendingTools.get(frame.toolCallId);
      this.pendingTools.delete(frame.toolCallId);
      if (tool === VOICE_DELEGATE_TOOL) {
        // 委托子轮回来了（成功 / 超时 / 失败都算回来）：只清「正在查」，记忆态不动
        this.emit({ delegating: Math.max(0, this.state.delegating - 1) });
      } else {
        // 记忆可用性只跟「记忆服务不可达」走（review#1）：缺参 / 未知工具的 ok:false 不算；成功一次即复位
        if (frame.unreachable) this.emit({ memoryDegraded: true, memoryState: "unreachable" });
        else if (frame.ok && this.state.memoryState === "unreachable") this.emit({ memoryDegraded: false, memoryState: "on" });
      }
      this.completeToolCall(frame.toolCallId, frame.text);
    }
  }

  /** 服务端确认这一轮已落房（WS ack ok，或平台层 HTTP 兜底 2xx）：只对本通话装过帧、尚未确认的轮计一次。 */
  noteTurnPersisted(turnId: string): void {
    if (!this.pendingAcks.has(turnId)) return;
    this.pendingAcks.delete(turnId);
    this.emit({ turns: this.state.turns + 1 });
  }

  /** A transient Studio drop must not destroy a healthy, separate voice socket. */
  onSocketStatus(status: WsStatus): void {
    if (this.isEnded()) return;
    if (status === "open") {
      if (this.studioReconnectTimer !== null) this.clearTimer(this.studioReconnectTimer);
      this.studioReconnectTimer = null;
      const recovering = this.state.studioReconnecting;
      this.emit({ studioReconnecting: false });
      if (!recovering) return;
      // Results on the old Studio connection may be lost. Settle those calls
      // explicitly instead of replaying operations which may already have run.
      for (const [id] of this.pendingTools) {
        this.abandonedTools.add(id);
        this.completeToolCall(id, "Studio disconnected before the result arrived. The operation may have completed; do not repeat it automatically.");
      }
      this.pendingTools.clear();
      this.emit({ delegating: 0 });
      while (this.abandonedTools.size > 128) this.abandonedTools.delete(this.abandonedTools.values().next().value!);
      for (const [id, frame] of this.queuedTools) {
        if (!this.deps.sendFrame(frame)) { this.onSocketStatus("closed"); return; }
        this.queuedTools.delete(id);
        this.pendingTools.set(id, frame.tool as VoiceCallTool);
        if (frame.tool === VOICE_DELEGATE_TOOL) this.emit({ delegating: this.state.delegating + 1 });
      }
      return;
    }
    if (!this.deps.studioReconnectMs || !this.deps.queueUsage) { this.end("ws_lost"); return; }
    if (this.studioReconnectTimer !== null) return;
    this.emit({ studioReconnecting: true });
    this.studioReconnectTimer = this.setTimer(() => {
      this.studioReconnectTimer = null;
      this.end("ws_lost");
    }, this.deps.studioReconnectMs);
  }

  onOffline(): void {
    this.end("offline");
  }

  /** WebRTC 本体断了（上游关闭 / ICE failed）：通话已经 live ⇒ 一律是 upstream_lost（错误文本保留作诊断）；还在建连 ⇒ failed。 */
  onTransportClosed(error?: string): void {
    if (this.state.phase === "ended") return;
    if (error) this.emit({ error });
    this.end(this.state.phase === "live" ? "upstream_lost" : error ? "failed" : "upstream_lost");
  }

  /** 建连失败（拿不到 secret / SDP 被拒 / 没有麦克风）。 */
  fail(error: string): void {
    if (this.state.phase === "ended") return;
    this.emit({ error });
    this.end("failed");
  }

  toggleMute(): void {
    if (this.state.phase === "ended") return;
    const muted = !this.state.muted;
    this.transport?.setMuted(muted);
    this.emit({ muted });
  }

  hangup(): void {
    this.end("hangup");
  }

  /**
   * 挂钩③：把配好对的一轮送服务端（落房 + append）。返回是否经 WS 立刻送出。
   * **已产生的转写永远不丢**（grade#1 R4）：WS 不在时这一轮整帧交给 `queueTurn`（平台层：先 HTTP 兜底、失败进重连出箱），
   * 没有出箱就留在 `unsent` 里；缓冲清空的前提是这一轮已经装进了帧，而不是"发出去了"。
   */
  private flushTurn(final: boolean): boolean {
    const user = this.pendingUser.map((s) => s.trim()).filter(Boolean);
    const assistant = this.assistantBuf.trim();
    if (user.length === 0 && !assistant) return false;
    this.pendingUser = [];
    this.assistantBuf = "";
    this.turnSeq += 1;
    const turnId = `${this.state.callId}:${this.turnSeq}`;
    const frame: VoiceTurnFrame = { t: "voice.turn", staffId: this.state.staffId, callId: this.state.callId, turnId, user, assistant, ...(final ? { final: true } : {}) };
    this.pendingAcks.add(turnId);
    if (this.deps.sendFrame(frame)) return true;
    this.unsent.push(frame);
    this.deps.queueTurn?.(frame);
    this.emit({ unsentTurns: this.unsent.length });
    return false;
  }

  /** **一切收尾走这里**：冲刷待送转写 → 关 WebRTC → 归还 keep-awake → 终态 + 原因。幂等。 */
  private end(reason: VoiceEndReason): void {
    if (this.state.phase === "ended") return;
    if (this.studioReconnectTimer !== null) this.clearTimer(this.studioReconnectTimer);
    this.studioReconnectTimer = null;
    this.queuedTools.clear();
    if (this.warnTimer !== null) this.clearTimer(this.warnTimer);
    if (this.endTimer !== null) this.clearTimer(this.endTimer);
    if (this.holdTimer !== null) this.clearTimer(this.holdTimer);
    this.warnTimer = null;
    this.endTimer = null;
    this.holdTimer = null;
    this.pendingTools.clear();
    this.responseActive = false;
    this.responseCreatePending = false;
    // 2026-09-13 · 收尾帧：把最后一段接通秒数报给服务端（本周通话分钟按增量记；usage 空、无 responseId）。
    // Transfer the final cumulative time before disposing audio/subscriptions; the
    // outbox survives this controller and the next automatic redial.
    // 签发过但从没接通的通话同样报（0 秒）：平台靠这条回执结掉签发时的预留（`noteGranted`）。
    if (this.state.startedAt !== null || this.granted) this.deliverFinalUsage();
    // 先把手上的转写送出去：WS 还在就直接发；WS 已断（ws_lost / offline）整帧交出箱，重连后补送——这一轮不丢
    this.flushTurn(true);
    const t = this.transport;
    this.transport = null;
    try {
      t?.close();
    } catch {
      /* 上游已关 */
    }
    if (this.awakeHeld) {
      this.awakeHeld = false;
      this.deps.keepAwake.release();
    }
    this.emit({ studioReconnecting: false, phase: "ended", reason, endedAt: this.now(), activity: "idle", delegating: 0 });
  }
}

/** 通话面上的计时文本（mm:ss；超过一小时带小时位）。 */
export function formatVoiceClock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = String(m).padStart(2, "0");
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}
