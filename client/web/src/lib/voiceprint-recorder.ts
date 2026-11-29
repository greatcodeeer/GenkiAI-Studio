/**
 * 声纹样本的录制侧（web）—— 录一小段（默认 6 秒，硬上限 10 秒），把字节交回调用方。
 * Teams 参会的「我的声音」用的也是这一只录音器，规格不同（`VoiceSampleSpec`）。两处共用一个单例：同一时间只录一段。
 *
 * **与会议录音刻意分成两个模块**：会议那条是"整页 inert + HUD + 90 分钟 + 到点自动停"的
 * 重流程，声纹这条是"在成员行上按一下、录几秒、录完直接交"。把它挤进 `meeting-recorder` 会让那条
 * 本来就绕的状态机再多一个分支；共用的只有那两个采样常量与"能不能录"的判断。
 *
 * **时长窗口是 API 定的**（2~10 秒）：这里录到 `VOICEPRINT_TARGET_MS` 自动停，落在窗口正中，
 * 给编码收尾与 250ms 轮询误差留足余量。真正的裁决在服务端（ffprobe 实测 + ffmpeg 硬裁），
 * 客户端这份只求"别录出一段一看就不合法的"。
 */
import { composerAttachLocked, composerInputsLocked, MEETING_BITRATE, MEETING_SAMPLE_RATE, useActiveProjectStore, useToastStore, VOICEPRINT_MAX_MS, VOICEPRINT_MIN_MS, VOICEPRINT_TARGET_MS } from "@genkiai-studio/shared";
import { t } from "../i18n.js";
import { meetingRecordingSupported, pickMime } from "./meeting-recorder.js";

/**
 * 这一次录制的规格。不给 ⇒ 声纹样本的那一套（6 秒、16 kHz、24 kbps）。
 * 另一个用它的是 Teams 参会的「我的声音」（`MY_VOICE_SAMPLE`，components/chat/MeetBot.tsx）：录得更长、音质更高。
 */
export interface VoiceSampleSpec {
  /** 短于它不交（就地说一句）。 */
  minMs: number;
  /** 录到它自动停。 */
  targetMs: number;
  /** 交回的时长的上限（服务端另裁）。 */
  maxMs: number;
  /** 太短时说的那一句。 */
  tooShortText?: string;
  /** 采音的约束。不给 ⇒ 声纹的那一套。 */
  audio?: MediaTrackConstraints;
  /** 编码的码率。不给 ⇒ 会议录音的码率。 */
  bitrate?: number;
  /** 回合在跑时也能录（AI 在回话不妨碍人录自己的声音）。会议流水线在处理时照旧不能录。 */
  duringTurn?: boolean;
}

const VOICEPRINT_SPEC: VoiceSampleSpec = { minMs: VOICEPRINT_MIN_MS, targetMs: VOICEPRINT_TARGET_MS, maxMs: VOICEPRINT_MAX_MS };

export interface VoiceSampleState {
  /** **正在启动**：已经认领、但录音器还没起来（权限框 / 设备预热那几秒）。
   *  这一位存在的唯一理由是**让启动窗口在 UI 上看得见** —— 三轮 review 里反复出问题的
   *  就是"那几秒 `recording` 还是 false"，按钮不置灰、守卫不生效（review #5/#9）。 */
  starting: boolean;
  recording: boolean;
  /** 已按停/到点，正在编码上传 */
  finishing: boolean;
  elapsedMs: number;
}

const IDLE: VoiceSampleState = { starting: false, recording: false, finishing: false, elapsedMs: 0 };
let state: VoiceSampleState = IDLE;
const listeners = new Set<() => void>();

function emit(next: Partial<VoiceSampleState>): void {
  state = { ...state, ...next };
  for (const l of listeners) l();
}

export function subscribeVoiceSample(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function voiceSampleSnapshot(): VoiceSampleState {
  return state;
}

let stopNow: (() => void) | null = null;
/**
 * 这一次录制的编号 —— **在第一个 `await` 之前同步认领**。
 *
 * 为什么不能用 `state.recording` 当"有没有人在录"：**启动窗口**（权限框弹出、设备预热）
 * 里它还是 `false`，而那恰恰是最容易被关掉面板的几秒。上一版就栽在这里 ——
 * `cancelVoiceSample` 看 `state.recording` 直接早退，取消被吞掉，录音照跑、事后照样入库。
 */
let session = 0;
/** 有一次录制正在进行（**含启动窗口**）。第二行想插进来时靠它挡。 */
let claimed = false;
/** 被放弃的那一次的编号。用编号而不是布尔位：布尔位会被下一次录制的复位抹掉。 */
let cancelledSession = -1;

/** 录制中时提前收尾（用户点「停」）。到点会自动停，这只是让他能早一点结束。 */
export function stopVoiceSample(): void {
  stopNow?.();
}

/**
 * **放弃这一次录制** —— 停掉录音器，并且**把录到的东西丢掉**（`recordVoiceSample` 返回 null）。
 *
 * 存在的理由：录音器是模块级单例，而唯一的「停」按钮长在那一行上。面板一关，按钮就没了，
 * 录音器却还在跑 —— 到点自停之后那次 enroll 会照常发出去，**在人已经关掉面板之后，
 * 静默往库里写进一条他的录音**。那是这条路上最不该发生的事，所以卸载时必须走这里。
 *
 * **判据是 `claimed` 而不是 `state.recording`**：启动窗口里后者还是 false（见 `session`）。
 * 那时 `stopNow` 也还是 null —— 靠编号兜住，启动一完成就会看到自己已被放弃。
 */
export function cancelVoiceSample(): void {
  if (!claimed) return;
  cancelledSession = session;
  stopNow?.();
}

/**
 * 录一段声纹样本，**把字节交回给调用方**。返回 null = 取消 / 不支持 / 出错（已 toast）。
 *
 * **这里不上传**（与会议录音刻意不同）：声纹按 team 存，而上传通道是按项目的 ——
 * 借道某个项目的 uploads 区会让"这段音频归谁"多一个说法，也会留下"传上去了但没建成"
 * 的中间态。调用方拿到 blob 后一次 `api.enrollVoicePrint(teamId, …)` 交上去就完事。
 */
export async function recordVoiceSample(spec: VoiceSampleSpec = VOICEPRINT_SPEC): Promise<{ blob: Blob; mime: string; durationMs: number } | null> {
  // **同步认领**（第一个 await 之前）：`state.recording` 在启动窗口里还是 false，
  // 拿它当闸门会让第二行在权限框还开着的时候也进来，两条一起录。
  if (claimed) return null;
  const mySession = ++session;
  claimed = true;
  emit({ starting: true });
  try {
    return await runVoiceSample(mySession, spec);
  } finally {
    claimed = false;
    emit({ starting: false });
  }
}

async function runVoiceSample(mySession: number, spec: VoiceSampleSpec): Promise<{ blob: Blob; mime: string; durationMs: number } | null> {
  const push = useToastStore.getState().push;
  // 与会议录音同一条咽喉守卫（见 meeting-recorder 的那段说明）：面板可以一直开着，
  // 而忙态随时可能在开着的时候到来
  const st = useActiveProjectStore.getState();
  if (spec.duringTurn ? composerAttachLocked({ meetingStage: st.meeting.stage }) : composerInputsLocked({ turnActivity: st.turn.activity, meetingStage: st.meeting.stage })) {
    push({ tone: "info", text: t("composer.turnBusy") });
    return null;
  }
  if (!meetingRecordingSupported()) {
    push({ tone: "error", text: t("meeting.needsSecureContext") });
    return null;
  }
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: spec.audio ?? { channelCount: 1, sampleRate: MEETING_SAMPLE_RATE, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
  } catch (err) {
    push({ tone: "error", text: err instanceof Error && err.name === "NotAllowedError" ? t("meeting.micDenied") : t("meeting.micFailed") });
    return null;
  }
  // **麦克风的唯一归还点**：`getUserMedia` 之后的每一条出口 —— 正常收尾、启动窗口里被放弃、
  // `new MediaRecorder` 抛错 —— 都从这里过。原先只在"录完"那一条上还，于是构造录音器抛错时
  // **麦克风一直开着，而界面上只显示了一个 Failed**（review #6 major）。
  // 一个归还点，漏不掉；分散在各条出口上，漏一条就是一盏关不掉的录音灯。
  let released = false;
  const releaseMic = (): void => {
    if (released) return;
    released = true;
    for (const track of stream.getTracks()) track.stop();
  };

  try {
    // **启动窗口里被放弃了**（权限框那几秒人把面板关了）—— 麦克风由 finally 归还
    if (cancelledSession === mySession) return null;
    // 容器交给 `pickMime`（与会议录音同一处答案）：三种都不支持时它返回空串 ⇒ **不传
    // `mimeType`**、由浏览器自己挑。硬写 "audio/mp4" 兜底会让那种浏览器上 `new MediaRecorder`
    // 直接抛，而那时麦克风已经在手上了。
    const mime = pickMime();
    const recorder = new MediaRecorder(stream, { ...(mime ? { mimeType: mime } : {}), audioBitsPerSecond: spec.bitrate ?? MEETING_BITRATE });
    const chunks: Blob[] = [];
    recorder.ondataavailable = (e) => {
      if (e.data.size > 0) chunks.push(e.data);
    };

    const startedAt = Date.now();
    const done = new Promise<number>((resolveDone) => {
      recorder.onstop = () => resolveDone(Date.now() - startedAt);
    });
    // **先起录音器，再装计时器和状态**（review #8 major）：`recorder.start()` 可能**同步抛**，
    // 而 ticker 一旦跑起来、状态一旦是 recording，抛错时外层 finally 只还麦克风 ——
    // **计时器会一直跑，界面卡在"正在录"**。顺序换过来，抛错时这两样都还没装。
    recorder.start(250);

    const ticker = setInterval(() => {
      const elapsedMs = Date.now() - startedAt;
      emit({ elapsedMs });
      // 到点自动停：目标时长落在窗口正中；**硬上限那条留给服务端裁**（`-t`），
      // 客户端只负责不让人录出一段一看就超的
      if (elapsedMs >= spec.targetMs) stopNow?.();
    }, 100);

    let stopped = false;
    stopNow = () => {
      if (stopped) return;
      stopped = true;
      emit({ finishing: true });
      try {
        recorder.stop();
      } catch {
        /* 已经停了 */
      }
    };

    emit({ starting: false, recording: true, finishing: false, elapsedMs: 0 });
    const elapsedMs = await done;

    clearInterval(ticker);
    stopNow = null;

    try {
      // **放弃的那次一个字节都不往外交**（面板已经关了，人不会再看到任何回执）
      if (cancelledSession === mySession) return null;
      const blob = new Blob(chunks, { type: mime });
      if (blob.size === 0) {
        push({ tone: "error", text: t("meeting.emptyRecording") });
        return null;
      }
      // 太短就地拒：省掉一次上传 + 一次转码，也省掉"看着它转了半天才说不行"
      if (elapsedMs < spec.minMs) {
        push({ tone: "error", text: spec.tooShortText ?? t("voice.tooShort") });
        return null;
      }
      return { blob, mime: blob.type || mime, durationMs: Math.min(elapsedMs, spec.maxMs) };
    } catch (err) {
      push({ tone: "error", text: err instanceof Error ? err.message : String(err) });
      return null;
    } finally {
      emit(IDLE);
    }
  } finally {
    releaseMic();
  }
}
