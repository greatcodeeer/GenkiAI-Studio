/**
 * 2026-09-16 · **web 口述**（Ethan：web 端也要加入语音识别；入口是输入框卡第二行的口述键）。
 *
 * 与 iOS 的「按住说话」是同一条服务端链（`/voice/dictate/prepare` + `/voice/dictate/take`，平台火山极速版转写），
 * 但交互按鼠标的习惯做成**点一下开始、再点一下停止**：录音期间输入区是红点 + 计时 + 频谱 + 停止 + 取消，
 * 停止后识别中（口述键换成菊花、点它或按 Esc 取消，输入框照常可打字），文字接到输入框草稿末尾。失败不丢录音：出重试 / 取消，
 * 同一张回执重试（服务端幂等，不重复计费）。
 *
 * **活在组件之外**：理由与会议录音（`meeting-recorder.ts`）相同 —— Composer 会被三选一渲染卸载，一次口述要横跨
 * "开始 → 停止 → 识别到岸"。文本到岸走 `appendDraftText`（写存档 + 广播），挂载中的 Composer 认领。
 *
 * 2026-09-17（Ethan「跑到屏幕顶部去了，不好看」）：录音中的画面**就地长在 Composer 的输入区**（`DictationField`：红点 + 计时 +
 * 随声音变化的频谱 + 停止 / 取消），第二行左边的几颗不渲染、发送键禁用。频谱的数据源在这里（麦克风流 → `AnalyserNode`，
 * `dictationAnalyser()`），画面每帧来读；Composer 挂载即把根元素登记为**宿主**（`registerDictationHost(el)`），App 顶层的
 * `DictationBar` 只在没有任何**可见**宿主时兜底——文件页签把 Composer 卸掉、或窄窗切到 Workspace 页把整个 `.chat` display:none
 * 藏起（Composer 仍挂着，audit @ 7ef2c5bd #1）的那段。audit @ a6b6d150 #1 的顾虑仍成立：停止 / 取消不能随 Composer 消失或
 * 被藏起、麦克风也不能悄悄录到 10 分钟。
 */
import { api, ApiError, composerDraftKey, DICTATION_UNAVAILABLE_TEXT, dictationFailureText, dictationPreflightBlocked, useActiveProjectStore, useAuthStore, useToastStore, MEETING_BITRATE, MEETING_SAMPLE_RATE } from "@genkiai-studio/shared";
import type { DictationTakeReceipt } from "@genkiai-studio/shared";
import { meetingRecordingSupported, pickMime } from "./meeting-recorder.js";
import { appendDraftText } from "./composer-draft.js";
import { t } from "../i18n.js";

/** 与 iOS 同口径：短于这个时长视为误触，不转写、不花钱。 */
export const DICTATION_MIN_MS = 700;
/** 到点自动收尾并转写（不是丢）。 */
export const DICTATION_MAX_MS = 10 * 60 * 1000;
/** 平台整发 75 s、Studio 95 s、Cloudflare 100 s —— 这一发等到 100 s 就是等无可等。 */
export const DICTATION_REQUEST_TIMEOUT_MS = 100_000;

export type DictationPhase = "idle" | "recording" | "transcribing" | "failed";
export interface DictationState {
  phase: DictationPhase;
  elapsedMs: number;
  /** failed 时的措辞（服务端原话或本地判定） */
  error: string | null;
  attempts: number;
}

const IDLE: DictationState = { phase: "idle", elapsedMs: 0, error: null, attempts: 0 };
let state: DictationState = IDLE;
const listeners = new Set<() => void>();
function emit(next: Partial<DictationState>): void {
  state = { ...state, ...next };
  for (const l of listeners) l();
}
export function subscribeDictation(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
export const dictationSnapshot = (): DictationState => state;
export const dictationActive = (): boolean => state.phase !== "idle";

/**
 * 宿主登记：Composer 挂载时把自己的根元素登记进来、卸载时注销。有**可见**宿主 ⇒ 进行中的画面在它的输入区里
 * （`DictationField`），顶部的 `DictationBar` 不出现；没有可见宿主 ⇒ `DictationBar` 兜底，停止 / 取消仍够得着。
 *
 * 「可见」而不是「挂着」（audit @ 7ef2c5bd #1）：窄窗（≤900px）切到 Workspace 页时 `ChatPane` 并不卸载，只是整个 `.chat`
 * 被 `display: none` 藏起——Composer 还挂着、`DictationField` 却看不见，只按「有没有宿主」算就两头都没有控件。
 * 判据 `hostVisible`：display:none（含祖先）的元素没有 client rect；变化由一只 ResizeObserver 送来（元素或祖先切到
 * display:none / 切回来都会触发一次尺寸通知），与其它状态一样走同一组 listeners 广播
 * （`useSyncExternalStore(subscribeDictation, dictationHosted)`）。没有 ResizeObserver 的环境（渲染探针）只按登记时那一次判。
 */
export const hostVisible = (el: Element): boolean => el.getClientRects().length > 0;
const hosts = new Map<Element, boolean>();
let hostObserver: ResizeObserver | null = null;
function observeHosts(): ResizeObserver | null {
  if (hostObserver || typeof ResizeObserver === "undefined") return hostObserver;
  hostObserver = new ResizeObserver((entries) => {
    let changed = false;
    for (const e of entries) {
      if (!hosts.has(e.target)) continue;
      const visible = hostVisible(e.target);
      if (hosts.get(e.target) !== visible) {
        hosts.set(e.target, visible);
        changed = true;
      }
    }
    if (changed) for (const l of listeners) l();
  });
  return hostObserver;
}
export function registerDictationHost(el: Element | null): () => void {
  if (!el) return () => undefined;
  hosts.set(el, hostVisible(el));
  observeHosts()?.observe(el);
  for (const l of listeners) l();
  return () => {
    hosts.delete(el);
    hostObserver?.unobserve(el);
    for (const l of listeners) l();
  };
}
export const dictationHosted = (): boolean => {
  for (const visible of hosts.values()) if (visible) return true;
  return false;
};

interface Live {
  stream: MediaStream;
  recorder: MediaRecorder;
  chunks: Blob[];
  ticker: ReturnType<typeof setInterval>;
  startedAt: number;
  draftKey: string;
  projectId: string;
  mime: string;
  /** 停止后是转写还是丢弃（取消先记在这里，`onstop` 时再看） */
  outcome: "transcribe" | "discard";
  /** 频谱源：麦克风流 → AnalyserNode（Composer 里的频谱每帧读它）；WebAudio 开不起来时为 null，只少画面、不影响录音 */
  audioCtx: AudioContext | null;
  analyser: AnalyserNode | null;
}
/** 频谱柱要看的那一段频率（人声在 5 kHz 以下）——画面按它把 bin 分组，与 `analyser.fftSize` 一起定分辨率。 */
export const DICTATION_SPECTRUM_HZ = 5000;
/** 录音中的频谱源；不在录 / WebAudio 不可用 ⇒ null（画面画一排静止的点）。 */
export const dictationAnalyser = (): AnalyserNode | null => live?.analyser ?? null;

function openAnalyser(stream: MediaStream): Pick<Live, "audioCtx" | "analyser"> {
  let audioCtx: AudioContext | null = null;
  try {
    audioCtx = new AudioContext();
    const analyser = audioCtx.createAnalyser();
    analyser.fftSize = 1024; // @48 kHz 每 bin 46.9 Hz：5 kHz 以内 ~106 个 bin，够分成几十根柱
    analyser.smoothingTimeConstant = 0.7;
    audioCtx.createMediaStreamSource(stream).connect(analyser);
    // 自动播放策略（audit @ 7ef2c5bd N1）：这里在 getUserMedia 的授权弹窗之后才建上下文，点击的 transient activation 可能已过期，
    // 新建的上下文会停在 suspended（getByteFrequencyData 恒零 ⇒ 频谱一排静点、无任何报错）。有 sticky activation 时 resume
    // 立即生效；没有也只是被拒、无副作用。
    void audioCtx.resume().catch(() => undefined);
    return { audioCtx, analyser };
  } catch {
    // 半建的上下文也要关（audit @ 7ef2c5bd #2）：new 成功后 createAnalyser / createMediaStreamSource（stream 无音轨）/ connect
    // 任一抛错，丢掉引用就是漏一只硬件 AudioContext——Chrome 有数量上限，漏几次后连 new 都会抛
    closeAnalyser(audioCtx);
    return { audioCtx: null, analyser: null };
  }
}
function closeAnalyser(audioCtx: AudioContext | null): void {
  if (audioCtx) void audioCtx.close().catch(() => undefined);
}
interface Take {
  blob: Blob;
  mime: string;
  draftKey: string;
  projectId: string;
  receipt?: DictationTakeReceipt;
  controller: AbortController | null;
}
let live: Live | null = null;
/**
 * 已经 `recorder.stop()`、还没等到 `onstop` 的那段（audit @ a6b6d150 #3）：这段间隙里 `live` 与 `take` 都是 null，
 * 从前 Cancel 在这里只 `emit(IDLE)` 就走了，随后 `onstop` 照常建 take 上传一次"已被取消"的录音。现在取消要能标到它。
 */
let stopping: Live | null = null;
let take: Take | null = null;
let starting = false;

function releaseStream(stream: MediaStream): void {
  for (const track of stream.getTracks()) track.stop();
}

/** 点一下开始：开麦 → MediaRecorder。忙（在录 / 在识别 / 失败待决）⇒ 不起第二段。 */
export async function startDictation(): Promise<void> {
  if (live || stopping || take || starting) return;
  const push = useToastStore.getState().push;
  const st = useActiveProjectStore.getState();
  const projectId = st.projectId;
  if (!projectId) return;
  if (dictationPreflightBlocked(useAuthStore.getState().capabilities.dictation)) {
    push({ tone: "error", text: DICTATION_UNAVAILABLE_TEXT });
    return;
  }
  if (!meetingRecordingSupported()) {
    push({ tone: "error", text: t("meeting.needsSecureContext") });
    return;
  }
  starting = true;
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, sampleRate: MEETING_SAMPLE_RATE, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
  } catch (err) {
    starting = false;
    push({ tone: "error", text: err instanceof Error && err.name === "NotAllowedError" ? t("meeting.micDenied") : t("meeting.micFailed") });
    return;
  }
  try {
    const mime = pickMime();
    const recorder = new MediaRecorder(stream, { ...(mime ? { mimeType: mime } : {}), audioBitsPerSecond: MEETING_BITRATE });
    const chunks: Blob[] = [];
    recorder.ondataavailable = (e) => {
      if (e.data.size > 0) chunks.push(e.data);
    };
    const startedAt = Date.now();
    const draftKey = composerDraftKey(projectId, st.activeChatRoom) ?? projectId;
    const cur: Live = {
      stream,
      recorder,
      chunks,
      startedAt,
      draftKey,
      projectId,
      mime: mime || recorder.mimeType || "audio/webm",
      outcome: "transcribe",
      ticker: setInterval(() => {
        if (live !== cur) return;
        emit({ elapsedMs: Date.now() - startedAt });
        if (Date.now() - startedAt >= DICTATION_MAX_MS) void stopDictation();
      }, 200),
      ...openAnalyser(stream),
    };
    recorder.onstop = () => void handleStopped(cur);
    try {
      recorder.start(250);
    } catch (err) {
      // 录音器没起来就不许公布"在录"（与会议录音同一条教训）：把刚开的频谱源也一起收掉
      clearInterval(cur.ticker);
      closeAnalyser(cur.audioCtx);
      throw err;
    }
    live = cur;
    emit({ phase: "recording", elapsedMs: 0, error: null, attempts: 0 });
  } catch (err) {
    releaseStream(stream);
    push({ tone: "error", text: err instanceof Error ? err.message : t("meeting.micFailed") });
  } finally {
    starting = false;
  }
}

/** 再点一下：停录，交去识别。 */
export async function stopDictation(): Promise<void> {
  const cur = live;
  if (!cur) return;
  live = null;
  stopping = cur; // 直到 handleStopped 接手为止，取消都还找得到这段
  clearInterval(cur.ticker);
  emit({ phase: "transcribing", elapsedMs: Date.now() - cur.startedAt });
  try {
    if (cur.recorder.state !== "inactive") cur.recorder.stop();
    else void handleStopped(cur);
  } catch {
    void handleStopped(cur);
  }
}

async function handleStopped(cur: Live): Promise<void> {
  if (stopping === cur) stopping = null;
  releaseStream(cur.stream);
  closeAnalyser(cur.audioCtx);
  const elapsedMs = Date.now() - cur.startedAt;
  if (cur.outcome === "discard") {
    emit(IDLE);
    return;
  }
  const push = useToastStore.getState().push;
  if (elapsedMs < DICTATION_MIN_MS || cur.chunks.length === 0) {
    emit(IDLE);
    push({ tone: "info", text: t("dictation.tooShort") });
    return;
  }
  const blob = new Blob(cur.chunks, { type: cur.mime });
  take = { blob, mime: blob.type || cur.mime, draftKey: cur.draftKey, projectId: cur.projectId, controller: null };
  await transcribe(take);
}

async function transcribe(job: Take): Promise<void> {
  if (take !== job || job.controller) return;
  const controller = new AbortController();
  job.controller = controller;
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, DICTATION_REQUEST_TIMEOUT_MS);
  emit({ phase: "transcribing", error: null, attempts: state.attempts + 1 });
  const push = useToastStore.getState().push;
  try {
    // 回执一次准备、跨重试复用：服务端按回执幂等，重试不会再转一遍、不重复计费
    if (!job.receipt) job.receipt = await api.prepareDictation(job.projectId, controller.signal);
    if (take !== job || controller.signal.aborted) return;
    const text = (await api.dictate(job.projectId, job.blob, job.mime, controller.signal, job.receipt)).trim();
    if (take !== job || controller.signal.aborted) return;
    take = null;
    emit(IDLE);
    if (!text) push({ tone: "info", text: t("dictation.noSpeech") });
    else appendDraftText(job.draftKey, text);
  } catch (err) {
    if (take !== job) return;
    if (controller.signal.aborted && !timedOut) return; // 用户取消：cancelDictation 已收尾
    const message = dictationFailureText({
      ...(err instanceof ApiError ? { status: err.status } : {}),
      message: timedOut ? t("dictation.timedOut") : err instanceof Error && err.message ? err.message : t("dictation.failed"),
      dictationCapable: useAuthStore.getState().capabilities.dictation === true,
    });
    // 终态码（过期 / 不可确认 / 冲突 …）与其余失败在 web 上都停在"失败待决"：条上留重试 / 取消，人来定
    emit({ phase: "failed", error: message });
  } finally {
    clearTimeout(timer);
    job.controller = null;
  }
}

/** 失败后手动重试（同一段录音、同一张回执）。 */
export async function retryDictation(): Promise<void> {
  const job = take;
  if (!job || job.controller || state.phase !== "failed") return;
  await transcribe(job);
}

/** 取消：录音中 ⇒ 停录丢弃；刚停、`onstop` 未到 ⇒ 标丢弃（到了就不建 take）；识别中 ⇒ 中止请求并丢弃；失败待决 ⇒ 丢弃。 */
export function cancelDictation(): void {
  const cur = live;
  if (cur) {
    live = null;
    clearInterval(cur.ticker);
    cur.outcome = "discard";
    try {
      if (cur.recorder.state !== "inactive") cur.recorder.stop();
      else void handleStopped(cur);
    } catch {
      void handleStopped(cur);
    }
    return;
  }
  const held = stopping;
  if (held) {
    // Stop 已发出、onstop 还没回：只能标记，让 handleStopped 按 discard 收尾（它才是释放 stream 的那一方）
    held.outcome = "discard";
    emit(IDLE);
    return;
  }
  const job = take;
  if (job) {
    take = null;
    job.controller?.abort();
  }
  emit(IDLE);
}
