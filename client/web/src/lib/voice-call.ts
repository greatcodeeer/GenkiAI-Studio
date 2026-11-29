/**
 * T244 · 席位实时语音通话的 web 传输层 + 全局状态（HUD 只读它的状态；开关在 Composer 里）。
 *
 * 流程（2026-09-08 起走 Vercel AI Gateway，从前是 WebRTC 直连 OpenAI）：`api.voiceSession(staffId)` 拿网关短期 secret + session 载荷（服务端签发，
 * 长期 key 不经过这里）→ 音频层 `prepare`（getUserMedia + AudioWorklet + 回环播放链）→ shared `openVoiceGateway`：WebSocket（子协议携带 secret）
 * open ⇒ `session.update` → 麦克风 PCM 开始送 → `VoiceCallController.attach`。此后 Realtime 事件、Studio WS 的 `voice.*` 回帧、连接态、离线事件都
 * 喂给控制器；收尾（挂断 / 断网 / WS 断 / 上游断 / 到时 / 预算到限 / 失败）由控制器的同一个 `end()` 收：关 socket、停音频、还麦克风、还 wake lock。
 * 2026-10-29 Ethan：拨号中循环播放拨号音（`voice-ringback.ts`，离开拨号态即停）；接通 / 挂断各震一次（`navigator.vibrate`，
 * 只有支持它的浏览器会震，如安卓 Chrome；iPhone Safari 与桌面浏览器没有这个接口），边沿由 shared `createVoiceCallCues` 判。
 *
 * **为什么活在组件之外**：通话面挂在 `App` 顶层（全屏阻断），开关在 `Composer`；Composer 会被视图切换卸载。与 meeting-recorder 同理。
 */
import { api, queueVoiceTurn, createVoiceCallCues, createVoiceUsageReporter, sendVoiceFrame, onVoiceFrame, openVoiceGateway, useAuthStore, useConnectionStore, VoiceCallController, type VoiceAudioIO, type VoiceCallState } from "@genkiai-studio/shared";
import { keepScreenAwake, releaseScreenAwake } from "./screen-awake.js";
import { createWebVoiceAudio } from "./voice-audio.js";
import { startRingback } from "./voice-ringback.js";
import { t } from "../i18n.js";

/** 音频层工厂（探针换成假的：node 里没有 WebAudio）。 */
let voiceAudioFactory: () => VoiceAudioIO = createWebVoiceAudio;
export function setVoiceAudioFactory(factory: () => VoiceAudioIO): void {
  voiceAudioFactory = factory;
}

type Snapshot = VoiceCallState | null;

let controller: VoiceCallController | null = null;
let snapshot: Snapshot = null;
const listeners = new Set<() => void>();
let cleanup: Array<() => void> = [];
/** 接通 / 挂断的震动：两下，与 iOS 的两记重击同一节奏。 */
const vibrate = (): void => {
  try {
    if (typeof navigator !== "undefined") navigator.vibrate?.([120, 80, 120]);
  } catch {
    /* 没有震动接口 */
  }
};
const cues = createVoiceCallCues({ connected: vibrate, ended: vibrate });
const identityKey = (state: ReturnType<typeof useAuthStore.getState>): string =>
  JSON.stringify([state.user?.id ?? null, state.serverUrl, !!state.token]);
let identityGeneration = 0;
// Keep the generation beyond controller teardown: a late HTTP result must stay
// invalid after an A → B → A switch, even when the call had already ended.
useAuthStore.subscribe((state, previous) => {
  if (identityKey(state) === identityKey(previous)) return;
  identityGeneration++;
  controller?.hangup();
});

function publish(next: Snapshot): void {
  snapshot = next;
  cues.observe(next);
  for (const fn of listeners) fn();
}

export function subscribeVoiceCall(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function voiceCallSnapshot(): Snapshot {
  return snapshot;
}

/** 通话是否在场（连接中 / 进行中；已结束的终态面不算）。 */
export function voiceCallActive(): boolean {
  return !!snapshot && snapshot.phase !== "ended";
}

/** secure context 判定与 meeting-recorder 同一条理由：非 HTTPS / 非 localhost 下 `mediaDevices` 根本不存在。 */
export function voiceCallSupported(): boolean {
  return typeof navigator !== "undefined" && !!navigator.mediaDevices?.getUserMedia && typeof WebSocket !== "undefined";
}

function teardownSubscriptions(): void {
  for (const fn of cleanup) fn();
  cleanup = [];
}

export async function startVoiceCall(staffId: string): Promise<void> {
  if (voiceCallActive()) return;
  const identity = useAuthStore.getState();
  const generation = identityGeneration;
  const ownsIdentity = () => !!identity.token && !!identity.user && generation === identityGeneration
    && identityKey(useAuthStore.getState()) === identityKey(identity);
  const callId = `vc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  let ring: { stop(): void } | null = null;
  const ctrl = new VoiceCallController({
    staffId,
    callId,
    keepAwake: { acquire: () => void keepScreenAwake(), release: releaseScreenAwake },
    sendFrame: (frame) => ownsIdentity() && sendVoiceFrame(frame),
    queueUsage: createVoiceUsageReporter(),
    // WS 不在时已产生的转写不丢（grade#1 R4）：先走 HTTP 兜底（服务端活着、只是 WS 掉了的常见形），再不通进重连出箱
    queueTurn: (frame) => {
      if (!ownsIdentity()) return;
      void api
        .voiceTurn(frame.staffId, { callId: frame.callId, ...(frame.turnId ? { turnId: frame.turnId } : {}), user: frame.user, assistant: frame.assistant, ...(frame.final ? { final: true } : {}) })
        .then(() => {
          // HTTP 兜底成功 = 服务端已落房：与 WS ack 同一条计数口径（review#1）
          if (ownsIdentity() && frame.turnId) ctrl.noteTurnPersisted(frame.turnId);
        })
        .catch(() => { if (ownsIdentity()) queueVoiceTurn(frame); });
    },
    onChange: (state) => {
      if (ring && state.phase !== "connecting") {
        ring.stop();
        ring = null;
      }
      // 只认**当前**通话的控制器：旧通话收尾后迟到的落房确认（HTTP 兜底 2xx / final 轮 ack）仍会让旧控制器 emit——
      // 不许它盖掉已关闭的面或正在进行的新通话，更不许再次拆掉新通话的订阅（review#1 补漏：探针里正是这样把新通话吊死的）
      if (controller !== ctrl) return;
      publish(state);
      if (state.phase === "ended" && !tornDown) {
        tornDown = true;
        teardownSubscriptions();
      }
    },
  });
  let tornDown = false;
  controller = ctrl;
  publish(ctrl.state);
  if (controller !== ctrl || ctrl.isEnded() || !ownsIdentity()) { ctrl.hangup(); return; }
  cleanup.push(onVoiceFrame((frame) => { if (ownsIdentity()) ctrl.handleFrame(frame); }));
  cleanup.push(useConnectionStore.subscribe((s, prev) => (s.status !== prev.status ? ctrl.onSocketStatus(s.status) : undefined)));
  if (typeof window !== "undefined" && typeof document !== "undefined") {
    const onOffline = () => ctrl.onOffline();
    window.addEventListener("offline", onOffline);
    cleanup.push(() => window.removeEventListener("offline", onOffline));
    // 回到前台且仍在通话 ⇒ 再要一次 wake lock（浏览器切后台会自己放掉）
    const onVisible = () => {
      if (document.visibilityState === "visible" && !ctrl.isEnded() && ctrl.state.startedAt !== null) void keepScreenAwake();
    };
    document.addEventListener("visibilitychange", onVisible);
    cleanup.push(() => document.removeEventListener("visibilitychange", onVisible));
  }

  if (!voiceCallSupported()) {
    ctrl.fail(t("voice.insecure"));
    return;
  }
  const audio = voiceAudioFactory();
  if (controller !== ctrl || ctrl.isEnded() || !ownsIdentity()) { audio.stop(); ctrl.hangup(); return; }
  cleanup.push(() => audio.stop());
  // 拨号音：此刻仍在用户点「通话」的同一个调用栈里（第一个 await 之前），浏览器才放行出声
  ring = startRingback();
  try {
    if (!ownsIdentity()) { ctrl.hangup(); return; }
    const grant = await api.voiceSession(staffId);
    ctrl.noteGranted();
    if (ctrl.isEnded()) return;
    ctrl.setMemoryState(grant.memory);
    ctrl.setBudget(grant.budget);
    try {
      await audio.prepare();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(msg === "mic_denied" ? t("voice.micDenied") : msg);
    }
    if (ctrl.isEnded()) {
      audio.stop();
      return;
    }
    // 传输核心（shared）：socket open ⇒ session.update → 开麦 → attach；close ⇒ 停音频 + onTransportClosed；控制器 end() 关它
    openVoiceGateway({ grant, audio, ctrl, WebSocketImpl: WebSocket });
  } catch (err) {
    audio.stop();
    ctrl.fail(err instanceof Error ? err.message : String(err));
  }
}

export function hangupVoiceCall(): void {
  controller?.hangup();
}

export function toggleVoiceMute(): void {
  controller?.toggleMute();
}

/** 终态面上的「关闭」：清掉快照，通话面退场（只在已结束时有效）。 */
export function dismissVoiceCall(): void {
  if (snapshot && snapshot.phase !== "ended") return;
  controller = null;
  publish(null);
}
