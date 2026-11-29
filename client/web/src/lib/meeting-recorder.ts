/**
 * 会议录音的录制侧（web）—— 麦克风、电平、计时、上传，全在这里；HUD 只读它的状态。
 *
 * **为什么活在组件之外**：录制中整页被 `inert` 阻断，HUD 挂在 `App` 顶层，而开关在
 * `Composer` 里 —— 两个不同子树要看同一份状态。而且 `Composer` 会被 web 的三选一渲染
 * （chat / preview / history）卸载，录制状态放它的 state 里等于随时可能被销毁。
 *
 * **secure context**：`navigator.mediaDevices` 在非 HTTPS 且非 localhost 的 origin 下
 * **根本不存在**（不是调用失败，是属性 undefined）。Studio 平时用 tailnet
 * `http://100.x.x.x:9800` 打开，那条路开麦必失败 —— 所以按钮点下去之前就判，
 * 给一句能照着做的话（改用 `http://localhost:9800`），而不是让人对着不动的 HUD 等。
 */
import { api, canStartMeeting, composerInputsLocked, meetingOpening, parseStaffRoom, submitMeeting, useActiveProjectStore, useToastStore, MEETING_BITRATE, MEETING_MAX_MS, MEETING_SAMPLE_RATE, type MeetingOpening, type VoiceWeekBudget } from "@genkiai-studio/shared";
import { keepScreenAwake, releaseScreenAwake } from "./screen-awake.js";
import { t } from "../i18n.js";

export interface MeetingRecorderState {
  /** 正在录 → HUD 在场且整页 inert */
  recording: boolean;
  /** 已按停止、正在收尾/上传（HUD 仍在场，避免"点了没反应"） */
  finishing: boolean;
  /**
   * **待决**：录音已经停下、音频拿在手上，等人选「继续」还是「取消」（T41，Ethan：
   * "录音结束时有继续和取消按钮"）。
   *
   * 这一位在场时**麦克风已经还掉了** —— 人按下停止的那一刻录制就真的结束了，
   * 不该为了等他做决定继续占着麦克风（前几轮 review 反复栽的就是"归还只写在正常
   * 收尾那一条路上"）。此刻手上只剩内存里的一段 blob。
   *
   * **待决期间刷新/关掉页面 = 放弃这一段**（blob 只在内存里，没有落盘）。这与声纹那条
   * "关掉面板 = 放弃这次录制"是同一条约定，且待决态整页 inert、HUD 在场，人要走掉得
   * 主动去按 ⌘R。**没有加 `beforeunload` 拦一道**：那会给 Studio 引入一个全局的
   * "离开此网站？"行为，是单独一件事，不该在这里顺手做。
   */
  pending: boolean;
  elapsedMs: number;
  /** 归一化电平 0..1（驱动脉冲环） */
  level: number;
  /**
   * 2026-09-17 · **开场那一刻**的本周会议分钟快照（`GET /api/me/meeting-budget`）：HUD 据它算「本周还剩」
   * （= 开场剩余 − 本场已录，可为负）。null = 这台 Studio 不设额度 / 开场时没查到（照常开场，服务端转写前还会核一次）。
   */
  budget: VoiceWeekBudget | null;
}

const IDLE: MeetingRecorderState = { recording: false, finishing: false, pending: false, elapsedMs: 0, level: 0, budget: null };

/** 开场前查本周分钟最多等这么久：查不到就照常开场（服务端转写前还会核一次），别让人对着不动的按钮等。 */
const BUDGET_LOOKUP_TIMEOUT_MS = 4_000;

interface BudgetLookup {
  budget: VoiceWeekBudget | null;
  opening: string | null;
}
/** 这段录音的开场授权槽：起录时钉下；查询晚于 4 s 才回来的授权也补进来（同一个对象一路带到提交，`Held` 持有它）。 */
interface OpeningSlot {
  current: MeetingOpening | null;
}

/**
 * 开场前看一眼本周会议分钟（2026-09-17，Ethan：额度只闸开场——用完了就不开新场，开了场照常处理到底）。
 * `first` = 4 s 内的结果（超时 ⇒ `{ null, null }`：照常开场，服务端转写前还会核一次）；`full` = 请求本身的结果——**超时不作废**：
 * 晚回来的授权仍补进这段录音（audit @ 486bc1ba 第四轮 F1'''：从前 race 一过就把它丢了，那场会议就成了没有授权的「照常开场」）。
 * `opening`（第三版）：平台签的开场授权，本周还开得了才有；老服务端没有这一格 ⇒ null（提交不带，服务端按当前余额兜底）。
 */
function lookupMeetingBudget(): { first: Promise<BudgetLookup>; full: Promise<BudgetLookup> } {
  const full: Promise<BudgetLookup> = api.getMeetingBudget().then(
    (out) => ({ budget: out?.budget ?? null, opening: out?.opening ?? null }),
    () => ({ budget: null, opening: null }),
  );
  const first = Promise.race([full, new Promise<BudgetLookup>((resolve) => setTimeout(() => resolve({ budget: null, opening: null }), BUDGET_LOOKUP_TIMEOUT_MS))]);
  return { first, full };
}

let state: MeetingRecorderState = IDLE;
const listeners = new Set<() => void>();

function emit(next: Partial<MeetingRecorderState>): void {
  state = { ...state, ...next };
  for (const l of listeners) l();
}

export function subscribeMeetingRecorder(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function meetingRecorderSnapshot(): MeetingRecorderState {
  return state;
}

/** 这个浏览器/这个 origin 到底能不能开麦（见文件头 secure context 那段）。 */
export function meetingRecordingSupported(): boolean {
  return typeof navigator !== "undefined" && !!navigator.mediaDevices?.getUserMedia && typeof MediaRecorder !== "undefined";
}

// ── 录制期的活动部件（全部随一次录制生灭）─────────────────────────────────────

interface Live {
  stream: MediaStream;
  recorder: MediaRecorder;
  chunks: Blob[];
  audioCtx: AudioContext;
  analyser: AnalyserNode;
  frame: number;
  ticker: ReturnType<typeof setInterval>;
  startedAt: number;
  /** 录制发起时钉死的项目 —— 上传落哪个项目认它，不认"此刻是谁" */
  projectId: string;
  mime: string;
}

let live: Live | null = null;

/** 录完还没交出去的那一段（`pending` 期间手上拿着的全部东西）。 */
interface Held {
  blob: Blob;
  mime: string;
  elapsedMs: number;
  /** 录制发起时钉死的项目 —— 中途切走项目也不改它（见 `submitHeldMeeting`） */
  projectId: string;
  /** 录制发起时所在的标签页（同一条钉死纪律） */
  room: string;
  /** 开场授权槽（audit @ e55c402a F1 / 第四轮 F1'''）：随提交带给服务端，证明这场是有余额时开的；晚到的授权在提交前仍会补进来 */
  opening: OpeningSlot;
}
let held: Held | null = null;

/** 停下来之后的去向，由 `endRecording` 写、`handleStopped` 读（中间隔着 `onstop` 回调）。 */
let afterStop: "ask" | "submit" = "ask";

// ── 屏幕常亮（Ethan 2026-08-01：「录音时要保持屏幕常亮」）────────────────────────
//
// 会议一录就是几十分钟，中间没人碰屏幕 —— 屏幕一暗，人会以为录音也停了；
// 更实际的是 **移动端 Safari 锁屏后会暂停页面的音频采集**。所以录制期间钉住 wake lock。
//
// **必须能重新拿**：切到别的标签页、系统锁屏，浏览器都会自己释放它，回到前台不会自动补上。
// 所以除了起录时请求一次，还挂了一个 `visibilitychange` —— 回到前台且仍在录，就再要一次。
// T244 · wake lock 本体抽到 `screen-awake.ts`（会议录音与席位语音通话共用；世代号语义逐字不变）

if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && state.recording) void keepScreenAwake();
  });
}

/**
 * 浏览器实际支持的容器：Chrome/Firefox → webm/opus；Safari → mp4/aac。两者 API 都收。
 *
 * **导出给声纹录音复用**（review #6 major）：那边原先硬写了 `"audio/mp4"` 当最后兜底，
 * 而一个三种都不支持的浏览器会让 `new MediaRecorder` 直接抛 —— 那时麦克风已经拿到手了。
 * "这个浏览器能录什么"只该有一处答案。
 */
export function pickMime(): string {
  const candidates = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"];
  for (const m of candidates) {
    if (MediaRecorder.isTypeSupported(m)) return m;
  }
  return ""; // 交给浏览器默认；扩展名按 blob.type 兜
}

function extOf(mime: string): string {
  if (mime.includes("webm")) return "webm";
  if (mime.includes("mp4") || mime.includes("m4a")) return "m4a";
  if (mime.includes("ogg")) return "ogg";
  return "webm";
}

/** 采样一帧电平：时域 RMS（不是频域峰值 —— 峰值对单一频点过敏，人声观感抖）。 */
function sampleLevel(analyser: AnalyserNode, buf: Float32Array<ArrayBuffer>): number {
  analyser.getFloatTimeDomainData(buf);
  let sum = 0;
  for (let i = 0; i < buf.length; i++) sum += buf[i]! * buf[i]!;
  const rms = Math.sqrt(sum / buf.length);
  // 人声常态 RMS 落在 0.02～0.2，×5 抬到可用量程后再夹（曲线由 meetingRingScale 负责）
  return Math.min(1, rms * 5);
}

function teardown(): void {
  // **常亮在这里还，而且排在 `if (!live)` 之前**：它是随"正在录"生灭的，
  // 与麦克风同一族资源。写在下面的话，`live` 已经是 null 的那些路径就会把屏幕一直钉亮。
  releaseScreenAwake();
  if (!live) return;
  cancelAnimationFrame(live.frame);
  clearInterval(live.ticker);
  for (const track of live.stream.getTracks()) track.stop();
  void live.audioCtx.close().catch(() => {
    /* 已关就已关 */
  });
  live = null;
}

/**
 * **忙态锁必须在这里再查一次**（review #1 minor，T37 的同一课）：按钮的 `disabled` 只在
 * 按钮上成立，而 T39 在它后面插了一层**菜单** —— 用户点开菜单、还没选之前完全可能开始忙
 * （AI 起了一轮 / 会议流水线接手了另一场），那时那颗 disabled 早就放行过了。
 * T37 review #1 抓的正是这一类（"锁挂在入口而不是按钮上"），iOS 的异步 picker 同理。
 * 判据取 shared 的唯一事实源 `composerInputsLocked`，别在这里另写一份 `busy || meetingBusy`。
 */
/**
 * **正在启动**（同步认领，第一个 `await` 之前置位）。
 *
 * 光看 `live` 挡不住重入：`live` 要到 `recorder.start()` 之后才装，而在那之前隔着权限框、
 * 设备预热 —— **那几秒里 `live` 还是 null**，第二次点击照样进得来，造出第二个录音器并把
 * `live` 覆盖掉，**第一个录音器和它的麦克风流就此脱离 stop 路径**（review #9 major）。
 * 声纹录音器 #5 已经吃过同一课（那边叫 `claimed`），会议这两个当时没跟上。
 */
let starting = false;

export async function startMeetingRecording(): Promise<void> {
  // **这道闸门必须盖住"一次录音从起到交"的全部四段**（review #1(T41) major）：
  //  `starting` 启动窗口 → `live` 录制中 → `held` 待决 → `state.finishing` 收尾/上传。
  //
  // `held` 那一格：待决期间 `live` 已经是 null（麦克风在停止那一刻就还了），只看
  // `live || starting` 的话第二场起得来，**手上那段直接变成谁也够不到的孤儿**。
  //
  // **`state.finishing` 那一格是我上一版漏掉的**：`submitHeldMeeting` 一进门就同步
  // `held = null`，随后 `await api.upload(…)` 要跑几十秒 —— 那期间 `live`/`held`/`starting`
  // 全是 null/false，第二场照样起得来；等第一场上传完 `emit(IDLE)`，**正在录的那一场的状态位
  // 被一起抹掉** ⇒ HUD 消失、麦克风却还开着、也再没有东西能停它（review #7/#9 那一族的又一格）。
  //
  // **这里看状态位是安全的**，与"不能看 `recording`"不矛盾：`finishing` 的两个置位点
  // （`endRecording` / `submitHeldMeeting`）都在各自第一个 `await` **之前**同步 emit，
  // 不存在"还没置起来"的窗口 —— 它本身就是那个同步认领。
  //
  // 待决/上传期间 HUD 全屏 inert、按钮本来就点不到，但闸门不能建在"UI 到不了"上面 —— review #9 的同一课。
  if (live || starting || held || state.finishing) return;
  starting = true;
  try {
    await startMeetingRecordingInner();
  } finally {
    starting = false;
  }
}

async function startMeetingRecordingInner(): Promise<void> {
  const st = useActiveProjectStore.getState();
  const projectId = st.projectId;
  // 发起页在这里钉死（与 projectId 同纪律）：录音期间切页不改归属
  const room = st.activeChatRoom;
  const push = useToastStore.getState().push;
  if (!projectId) return;
  if (composerInputsLocked({ turnActivity: st.turn.activity, meetingStage: st.meeting.stage })) {
    push({ tone: "info", text: t("composer.turnBusy") });
    return;
  }
  if (!meetingRecordingSupported()) {
    push({ tone: "error", text: t("meeting.needsSecureContext") });
    return;
  }
  // **开场闸**（2026-09-17）：本周会议分钟用完了就不开新场——在要麦克风之前判，别拿到麦克风再退回去。
  // 口吻是「用完了、周一再开」，不是报错（info 色）。查不到就照常开场：服务端转写前还会核一次。
  // **席位房不过这道闸**（audit @ c650d1d3 F1''）：Assistant 房的「录一段发给它」走服务端 `transcribeSolo`（单人口述，不计、不扣会议分钟），
  // 会议额度与它无关——不查、不拦、不带授权，HUD 也不显示「本周还剩」。
  const lookup = parseStaffRoom(projectId) ? null : lookupMeetingBudget();
  const { budget, opening } = lookup ? await lookup.first : { budget: null, opening: null };
  if (!canStartMeeting(budget)) {
    push({ tone: "info", text: t("meeting.weekUsedUp", { used: Math.round((budget?.meetingSec ?? 0) / 60), limit: Math.round((budget?.meetingLimitSec ?? 0) / 60) }) });
    return;
  }
  // 开场授权钉在闸放行的这一刻（audit @ e55c402a F1 / 第二轮 F1'：平台签的不透明串，客户端只搬运）：跟 projectId / room 一样随这段录音走到提交。
  // 查询超过 4 s 才回来的授权（照常开场那条路）也补进同一个槽——只要这段录音还没交出去（第四轮 F1'''）
  const openingSlot: OpeningSlot = { current: meetingOpening(opening) };
  if (lookup && !openingSlot.current) void lookup.full.then((late) => { if (openingSlot.current === null) openingSlot.current = meetingOpening(late.opening); });
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        sampleRate: MEETING_SAMPLE_RATE,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
  } catch (err) {
    // 拒权限 / 没有输入设备 / 被别的应用占用，都走这里
    push({ tone: "error", text: err instanceof Error && err.name === "NotAllowedError" ? t("meeting.micDenied") : t("meeting.micFailed") });
    return;
  }

  // **麦克风的归还点**：`getUserMedia` 已经成功、流在手上，而下面这一段 —— `new MediaRecorder`、
  // `new AudioContext`、`createMediaStreamSource` —— 每一句都可能抛（浏览器不支持某个容器、
  // 音频上下文被策略挡住…）。抛出去而没人还流的话，**麦克风一直开着，而 HUD 从来没出现过，
  // 人连"正在录"都看不到，更没有东西能停它**（review #7 major）。
  // `live` 一接手，归还权就转给 `stopMeetingRecording`，这里不再插手。
  let audioCtx: AudioContext | null = null;
  try {
    const mime = pickMime();
    const recorder = new MediaRecorder(stream, { ...(mime ? { mimeType: mime } : {}), audioBitsPerSecond: MEETING_BITRATE });
    const chunks: Blob[] = [];
    recorder.ondataavailable = (e) => {
      if (e.data.size > 0) chunks.push(e.data);
    };
    recorder.onstop = () => void handleStopped(chunks, projectId, room, mime || recorder.mimeType, openingSlot);

    audioCtx = new AudioContext();
    const analyser = audioCtx.createAnalyser();
    analyser.fftSize = 512;
    audioCtx.createMediaStreamSource(stream).connect(analyser);
    const buf = new Float32Array(new ArrayBuffer(analyser.fftSize * 4));

    // **先起录音器，再公布状态**（review #8 major）：`recorder.start()` 可能**同步抛**，
    // 而 `live` / ticker / HUD 一旦装好，catch 里那句 `if (!live)` 就不成立了 ——
    // 结果是**录音器没起来，界面却显示"正在录"、计时器一直跑**，人点停还会再抛一次。
    // 顺序换过来之后，抛错时 `live` 还没接手，下面的 catch 就能把麦克风和 AudioContext 都收掉。
    recorder.start(1_000); // 1s 一片：崩溃时已落的片子还在，不至于整场丢

    const startedAt = Date.now();
    live = {
      stream,
      recorder,
      chunks,
      audioCtx,
      analyser,
      frame: 0,
      ticker: setInterval(() => {
        if (!live) return;
        const elapsedMs = Date.now() - live.startedAt;
        emit({ elapsedMs });
        // 到点自动收尾（上限的意义就在于不让一场忘了停的录音把接口撑爆）。
        // **这一条直接提交，不进待决态**：到点是系统替他收的尾，人多半已经不在屏幕前，
        // 停在"等你点继续"上等于把一场 90 分钟的会议挂着不处理（见 `endRecording`）。
        if (elapsedMs >= MEETING_MAX_MS) {
          push({ tone: "info", text: t("meeting.capReached") });
          void endRecording("submit");
        }
      }, 250),
      startedAt,
      projectId,
      mime: mime || recorder.mimeType,
    };

    const tick = (): void => {
      if (!live) return;
      // 取两位小数：原始 rAF 值几乎每帧都变，四舍五入后大量帧不产生 setState
      const level = Math.round(sampleLevel(analyser, buf) * 100) / 100;
      if (level !== state.level) emit({ level });
      live.frame = requestAnimationFrame(tick);
    };

    emit({ recording: true, finishing: false, pending: false, elapsedMs: 0, level: 0, budget });
    live.frame = requestAnimationFrame(tick);
    void keepScreenAwake();
  } catch (err) {
    // **`live` 没接手才由这里还** —— 接手之后归还权归 `stopMeetingRecording`，
    // 这里再插一手会把一场正在跑的录音掐掉。
    if (!live) {
      for (const track of stream.getTracks()) track.stop();
      void audioCtx?.close().catch(() => undefined);
      emit(IDLE);
    }
    push({ tone: "error", text: err instanceof Error ? err.message : t("meeting.micFailed") });
  }
}

/**
 * 停止录制。**停下来之后干什么由 `after` 定**：
 *  - `"ask"`（人点了停止）→ 进待决态，让他选「继续」还是「取消」；
 *  - `"submit"`（到点自动收尾）→ 直接交出去，人可能已经不在屏幕前了。
 *
 * 无论哪一条，`handleStopped` 都会**先还麦克风**再谈下一步。
 */
function endRecording(after: "ask" | "submit"): void {
  if (!live || state.finishing) return;
  afterStop = after;
  emit({ finishing: true, level: 0 });
  live.recorder.stop(); // onstop → handleStopped
}

/** 人点了「停止」：录音结束，音频留在手上等他决定（T41）。 */
export async function stopMeetingRecording(): Promise<void> {
  endRecording("ask");
}

/** 录音器真的停下之后 —— 麦克风在这里归还，音频转交给 `held`。 */
async function handleStopped(chunks: Blob[], projectId: string, room: string, mime: string, opening: OpeningSlot): Promise<void> {
  const elapsedMs = live ? Date.now() - live.startedAt : state.elapsedMs;
  // **归还排在最前面**：录制到此为止，等人做决定的那段时间不该继续占着麦克风
  // （前几轮 review 的同一课：归还不能只写在"正常收尾"那一条路上）。
  teardown();
  const blob = new Blob(chunks, { type: mime || "audio/webm" });
  if (blob.size === 0) {
    useToastStore.getState().push({ tone: "error", text: t("meeting.emptyRecording") });
    emit(IDLE);
    return;
  }
  held = { blob, mime: blob.type || mime || "audio/webm", elapsedMs, projectId, room, opening };
  if (afterStop === "submit") {
    await submitHeldMeeting();
    return;
  }
  emit({ recording: false, finishing: false, pending: true, elapsedMs, level: 0 });
}

/** 「继续」：把手上这段交出去 —— 上传 → 交服务端流水线。 */
export async function submitHeldMeeting(): Promise<void> {
  // **闸门看 `held` 本身、而且是同步认领**——不看 `state.finishing`：到点自动收尾那条路
  // 进来时它还是 true（`endRecording` 刚设的），看状态位会把自动提交整条堵死。
  // `held = null` 同步生效，重复点「继续」的第二次直接早退（review #5/#9 的同一课）。
  const take = held;
  if (!take) return;
  held = null;
  emit({ recording: false, pending: false, finishing: true, level: 0 });
  const push = useToastStore.getState().push;
  try {
    const name = `meeting-${new Date().toISOString().replace(/[:.]/g, "-")}.${extOf(take.mime)}`;
    const ref = await api.upload(take.projectId, name, take.blob, take.mime);
    // 提交也认**起点钉死的那个项目**（不是"此刻的活动项目"）—— 上传落在 A、提交报 B 的话
    // 服务端 uploads 根校验必然拒收，整场录音就丢了（review #1 minor）
    if (!submitMeeting(take.projectId, ref, take.elapsedMs, take.room, take.opening.current)) push({ tone: "error", text: t("meeting.submitFailed") });
    emit(IDLE);
  } catch (err) {
    // **上传失败退回待决态，而不是把录音丢掉**：音频还在手上，让他能再点一次「继续」。
    // 这正是待决态顺带买到的东西 —— 从前这里一抛，一场会议就没了。
    held = take;
    emit({ finishing: false, pending: true });
    push({ tone: "error", text: err instanceof Error ? err.message : t("meeting.uploadFailed") });
  }
}

/**
 * 「取消」：丢掉手上这段。**不可撤销** —— blob 只在内存里，没有第二份副本，
 * 所以调用方必须先过一道二次确认（Ethan：「点取消按钮需要二次确认下」）。
 */
export function discardHeldMeeting(): void {
  held = null;
  emit(IDLE);
}
