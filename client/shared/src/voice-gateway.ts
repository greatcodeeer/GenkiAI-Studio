/**
 * 2026-09-08 · 席位语音通话的**传输核心**（web / iOS 共用；零平台依赖）：Vercel AI Gateway 的 Realtime WebSocket + 本端音频层。
 *
 * 为什么从 WebRTC 直连 OpenAI 改成这样（Ethan 拍板方案 B + 网关 key）：语音的钱要从 Vercel AI Gateway 走（每用户每日预算记在 Studio 服务端），
 * 而网关的 Realtime 只有 WebSocket（没有 WebRTC、没有 OpenAI 兼容的 `client_secrets` / `calls`），于是：
 *  - 服务端用网关 key 换一枚短期 `vcst_…`（`POST /v1/realtime/client-secrets`），客户端以握手子协议 `ai-gateway-auth.<secret>` 开 WebSocket；
 *  - 网关**原样**把客户端发的 OpenAI 原生事件转给 OpenAI（`session.update` / `input_audio_buffer.append` / `conversation.item.create` / `response.create` …），
 *    回来的每条事件裹一层 `{type: 规范化名, …, raw: OpenAI 原生事件}`——2026-09-08 用真 key 实测；控制器与这里都只认 `raw`（`unwrapRealtimeEvent`）；
 *  - 音频不再走媒体轨：麦克风由平台音频层采成 24 kHz 单声道 PCM16，每片 base64 进 `input_audio_buffer.append`；回复音频从 `response.output_audio.delta`
 *    取出来排队播放；主人开口（`input_audio_buffer.speech_started`，server VAD）⇒ 丢掉排队未播的音频（打断立刻生效，不等模型那边 cancel）。
 *  - 网关不绑 session：建连后第一条就是 `session.update`（席位人格 + 记忆摘要 instructions、输入转写、far_field + server VAD、四个函数工具，
 *    载荷来自签发回执 `grant.session`），然后才开始送麦克风音频——顺序进同一条 socket，网关按序转，不会用缺省 instructions 抢答。
 *
 * 会话硬限（网关侧）：25 分钟、5 分钟空闲、建连后 30 秒内必须开口（`session.update` 立刻发，天然满足）。控制器在 24.5 分钟主动收尾。
 */
import type { VoiceSessionGrant } from "./types.js";
import { unwrapRealtimeEvent, voiceGatewayProtocols, type RealtimeEvent, type VoiceCallController, type VoiceTransport } from "./voice-call.js";

/** 平台音频层（web：AudioWorklet + WebAudio；iOS：本地 Expo 模块 `GenkiAIVoiceAudio`）。所有方法幂等、不抛（`prepare` 除外）。 */
export interface VoiceAudioIO {
  /** 要麦克风 + 准备播放链（可能弹权限；拒绝 ⇒ reject 一句可读错误）。在开 WebSocket **之前**调：拿不到麦克风就不建连。 */
  prepare(): Promise<void>;
  /** 开始把麦克风的 PCM16@24k base64 片段交出来（每片 ≈ 50 ms）。静音时不交。 */
  start(onChunk: (b64: string) => void): void;
  /** 一段回复音频（base64 PCM16@24k）排到播放队尾。 */
  play(b64: string): void;
  /** 主人开口打断：丢掉排队未播的音频。 */
  flush(): void;
  setMuted(muted: boolean): void;
  /** Optional device diagnostics; event names only, no payload or audio. */
  diagnostic?(event: string): void;
  /** Subscribe before prepare; the platform reports a fixed, user-readable fatal error.
   * A latched terminal error is replayed to a late subscriber. */
  onError?(listener: (message: string) => void): () => void;
  /** 停采集、停播放、还麦克风。幂等。 */
  stop(): void;
}

/** 两端 `WebSocket` 的公共子集（浏览器 / React Native 都是这个形状；探针用假的）。回调参数放宽到 any：DOM 与 RN 的事件类型不同，这里只读 data / code / reason。 */
export interface VoiceWebSocketLike {
  readyState: number;
  protocol?: string;
  /* eslint-disable @typescript-eslint/no-explicit-any */
  onopen: ((ev: any) => void) | null;
  onmessage: ((ev: any) => void) | null;
  onclose: ((ev: any) => void) | null;
  onerror: ((ev: any) => void) | null;
  /* eslint-enable @typescript-eslint/no-explicit-any */
  send(data: string): void;
  close(code?: number, reason?: string): void;
}
export type VoiceWebSocketCtor = new (url: string, protocols?: string[]) => VoiceWebSocketLike;

export interface OpenVoiceGatewayOpts {
  grant: Pick<VoiceSessionGrant, "clientSecret" | "wsUrl" | "session">;
  audio: VoiceAudioIO;
  ctrl: VoiceCallController;
  WebSocketImpl: VoiceWebSocketCtor;
}

const WS_OPEN = 1;

/**
 * 开到网关的 Realtime WebSocket，把它接成控制器的 `VoiceTransport`：open ⇒ `session.update` → 麦克风开始送 → `ctrl.attach`（进 live）；
 * 每条事件拆 `raw` ⇒ 音频层（播放 / 打断）+ 控制器；close ⇒ 停音频 + `ctrl.onTransportClosed`（非 1000 带可读原因）。
 * 返回的 transport 由控制器的 `end()` 收（关 socket + 停音频），平台层不必再管。
 */
export function openVoiceGateway(opts: OpenVoiceGatewayOpts): VoiceTransport {
  const { grant, audio, ctrl } = opts;
  const ws = new opts.WebSocketImpl(grant.wsUrl, voiceGatewayProtocols(grant.clientSecret));
  let closedByUs = false;
  let lastError = "";
  let connectTimer: ReturnType<typeof setTimeout> | undefined;
  let responseId = "";
  const interrupted = new Set<string>();
  const transport: VoiceTransport = {
    sendEvent: (event) => {
      if (ws.readyState !== WS_OPEN) return false;
      try {
        ws.send(JSON.stringify(event));
        return true;
      } catch {
        return false;
      }
    },
    setMuted: (muted) => audio.setMuted(muted),
    close: () => {
      closedByUs = true;
      clearTimeout(connectTimer);
      audio.stop();
      try {
        ws.close(1000, "hangup");
      } catch {
        /* 已关 */
      }
    },
  };
  // Own the pending transport too: hangup during a stalled handshake must stop
  // capture/socket immediately, without waiting for an onopen that may never come.
  ctrl.attach(transport, false);
  if (ctrl.isEnded()) return transport;
  connectTimer = setTimeout(() => ctrl.fail("The voice connection did not open in time — try again."), 15_000);
  ws.onopen = () => {
    clearTimeout(connectTimer);
    if (ctrl.isEnded()) {
      transport.close();
      return;
    }
    // 先配 session（人格 / 记忆 / 转写 / VAD / 工具），再开麦——同一条 socket 按序转，模型不会用缺省 instructions 抢答
    transport.sendEvent({ type: "session.update", session: grant.session });
    audio.start((b64) => {
      transport.sendEvent({ type: "input_audio_buffer.append", audio: b64 });
    });
    ctrl.attach(transport);
  };
  ws.onmessage = (e: { data?: unknown }) => {
    if (closedByUs || ctrl.isEnded()) return;
    let parsed: RealtimeEvent | null = null;
    try {
      const j: unknown = JSON.parse(String(e?.data ?? ""));
      if (j && typeof j === "object" && typeof (j as { type?: unknown }).type === "string") parsed = j as RealtimeEvent;
    } catch {
      parsed = null;
    }
    if (!parsed) return;
    const ev = unwrapRealtimeEvent(parsed);
    if (["input_audio_buffer.speech_started", "input_audio_buffer.speech_stopped", "response.created", "response.done"].includes(ev.type)) audio.diagnostic?.(ev.type);
    if (ev.type === "response.done") {
      const status = (ev["response"] as { status?: unknown } | undefined)?.status;
      if (status === "cancelled" || status === "failed") audio.diagnostic?.(`response.${status}`);
    }
    if (ev.type === "response.created") {
      const response = ev["response"] as { id?: unknown } | undefined;
      responseId = typeof response?.id === "string" ? response.id : "";
    }
    if (ev.type === "response.output_audio.delta") {
      const id = typeof ev["response_id"] === "string" ? ev["response_id"] : responseId;
      if (interrupted.has(id)) return;
      const delta = ev["delta"];
      if (typeof delta === "string" && delta) audio.play(delta);
      return;
    }
    if (ev.type === "input_audio_buffer.speech_started") {
      if (responseId) interrupted.add(responseId);
      if (interrupted.size > 128) interrupted.delete(interrupted.values().next().value!);
      audio.flush();
    }
    ctrl.handleRealtimeEvent(ev);
  };
  ws.onerror = (e: unknown) => {
    const msg = e && typeof e === "object" && typeof (e as { message?: unknown }).message === "string" ? (e as { message: string }).message : "";
    if (msg) lastError = msg;
  };
  ws.onclose = (e: { code?: unknown; reason?: unknown } | null | undefined) => {
    if (closedByUs) return;
    clearTimeout(connectTimer);
    closedByUs = true;
    audio.stop();
    const code = typeof e?.code === "number" ? e.code : 0;
    const reason = typeof e?.reason === "string" ? e.reason : "";
    const detail = code && code !== 1000 ? `voice gateway closed (${code}${reason ? `: ${reason.slice(0, 80)}` : lastError ? `: ${lastError.slice(0, 80)}` : ""})` : undefined;
    ctrl.onTransportClosed(detail);
  };
  return transport;
}

/** base64 ⇄ Int16 PCM 的两端共用小工具（web 的 AudioWorklet 出来是 Int16Array；iOS 原生层自己编解码，不用这两个）。 */
export function pcm16ToBase64(samples: Int16Array): string {
  const bytes = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x2000) bin += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + 0x2000)));
  return btoa(bin);
}
export function base64ToPcm16(b64: string): Int16Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Int16Array(bytes.buffer, 0, Math.floor(bytes.length / 2));
}
