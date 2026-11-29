import { useEffect, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import {
  api,
  confirmDialog,
  confirmRemoveMyVoice,
  formatMeetingClock,
  meetBotDisplayName,
  meetBotLive,
  meetBotMyVoiceAccess,
  meetBotRole,
  meetBotVoiceChoice,
  meetBotVoiceLangFor,
  meetBotVoiceSamplePath,
  startMeetBot,
  stopMeetBot,
  teamsMeetingUrl,
  useActiveProjectStore,
  useAuthStore,
  useProjectsStore,
  MEETBOT_BRIEF_MAX_CHARS,
  MEETBOT_DEFAULT_ROLE,
  MEETBOT_DEFAULT_VOICE,
  MEETBOT_MY_VOICE,
  MEETBOT_ROLES,
  MEETBOT_URL_MAX_CHARS,
  MEETBOT_VOICE_LANGS,
  MEETBOT_VOICE_MAX_MS,
  MEETBOT_VOICE_MIN_MS,
  MEETBOT_VOICE_SCRIPTS,
  type MeetBotInfo,
  type MeetBotMyVoice,
  type MeetBotMyVoiceAccess,
  type MeetBotMyVoiceView,
  type MeetBotVoiceLang,
  type MeetBotResult,
  type MeetBotRole,
  type MeetBotStartOptions,
} from "@genkiai-studio/shared";
import { IcoMeeting, IcoMic, IcoSpinner, IcoStop, IcoX } from "../common/icons.js";
import { Modal } from "../common/ui.js";
import { t } from "../../i18n.js";
import { cancelVoiceSample, recordVoiceSample, stopVoiceSample, subscribeVoiceSample, voiceSampleSnapshot, type VoiceSampleSpec } from "../../lib/voiceprint-recorder.js";

/**
 * T351 · Teams 参会的 web 入口与状态卡。
 * 参会本身不碰麦克风、摄像头、屏幕：机器人整个跑在 host 上，web 只发开始 / 离开，再画状态。
 * 唯一用麦克风的是「我的声音」：人在对话框里朗读一段，录下来交给服务端训练成自己的音色（一次，之后每场都能选）。
 * 三块都是纯展示组件 + 薄的接线层，探针（scripts/meetbot-probe.tsx）直接喂状态渲染。
 * 对话框里的角色、音色、会前交代只在服务端认它们时画（项目列表里的 `meetbotRoles`）：旧的服务端会按演讲者开，选了别的角色就骗了人。
 */

/** 回执失败时给人看的一句话：服务端给了原因就用它，本端的两种（断线 / 超时）换成本地文案。 */
export function meetBotFailureText(result: MeetBotResult): string {
  if (result.message) return result.message;
  if (result.code === "offline") return t("meetbot.offline");
  if (result.code === "timeout") return t("meetbot.timeout");
  return t("meetbot.failed");
}

/** 状态的那一行字。记录员和「为我发声」在后面写明角色（演讲者不写，它在共享时写「sharing the screen」）。 */
export function meetBotStateText(info: Pick<MeetBotInfo, "state" | "sharing" | "role">): string {
  const role = info.role === "recorder" ? t("meetbot.state.roleRecorder") : info.role === "delegate" ? t("meetbot.state.roleDelegate") : "";
  if (info.state === "joined") return t("meetbot.state.joined") + (info.sharing ? t("meetbot.state.sharing") : "") + role;
  return t(`meetbot.state.${info.state}`) + role;
}

// ── 上一次选的角色和音色（按人存在这台设备上；会前交代不存） ──────────

const CHOICE_KEY = "genkiai.meetbot.choice";

export interface MeetBotChoice {
  role: MeetBotRole;
  voice: string;
}

/** 存着的值不在现在的列表里 ⇒ 用默认的。音色只有两项：「我的声音」只在这个人能用它时认（`mineAllowed`），别的都是默认音色。 */
export function meetBotChoiceFrom(raw: unknown, mineAllowed = false): MeetBotChoice {
  const o = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  return { role: meetBotRole(o["role"]) ?? MEETBOT_DEFAULT_ROLE, voice: meetBotVoiceChoice(o["voice"], mineAllowed) };
}

function readChoice(userId: string, mineAllowed: boolean): MeetBotChoice {
  try {
    return meetBotChoiceFrom(JSON.parse(localStorage.getItem(`${CHOICE_KEY}.${userId}`) ?? "null"), mineAllowed);
  } catch {
    return meetBotChoiceFrom(null, mineAllowed);
  }
}

function writeChoice(userId: string, choice: MeetBotChoice): void {
  try {
    localStorage.setItem(`${CHOICE_KEY}.${userId}`, JSON.stringify(choice));
  } catch {
    /* 存不了（隐私模式、配额）：下次用默认的 */
  }
}

// ── 会议按钮的二选一菜单 ──────────────────────────────────────────────

export function MeetingPickMenu({ botLive, onRecord, onJoin, popRef }: { botLive: boolean; onRecord: () => void; onJoin: () => void; popRef?: RefObject<HTMLDivElement | null> }) {
  return (
    <div className="meet-menu mb-menu" ref={popRef} role="menu" aria-label={t("meetbot.menuLabel")}>
      <button type="button" role="menuitem" className="mb-menu-record" onClick={onRecord}>
        <strong>{t("meetbot.record")}</strong>
        <small>{t("meetbot.recordHint")}</small>
      </button>
      <button type="button" role="menuitem" className="mb-menu-join" disabled={botLive} title={botLive ? t("meetbot.busy") : undefined} onClick={onJoin}>
        <strong>{t("meetbot.join")}</strong>
        <small>{botLive ? t("meetbot.busy") : t("meetbot.joinHint")}</small>
      </button>
    </div>
  );
}

// ── 我的声音 ──────────────────────────────────────────────────────────

/**
 * 录「我的声音」样本的规格：10 到 25 秒。音质比声纹样本高（不降噪、不压到 16 kHz）：训练出来的音色像不像，看的就是这段录音的细节。
 * AI 在回话时也能录（`duringTurn`）：对话框开着的时候聊天常常正忙。
 */
export const MY_VOICE_SAMPLE: VoiceSampleSpec = {
  minMs: MEETBOT_VOICE_MIN_MS,
  targetMs: MEETBOT_VOICE_MAX_MS,
  maxMs: MEETBOT_VOICE_MAX_MS,
  audio: { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: true },
  bitrate: 128_000,
  duringTurn: true,
};

/** 这一块此刻在做什么。`recording` = 在录；`training` = 样本已交，等服务端训练完；`removing` = 在删。 */
export type MeetBotMinePhase = "idle" | "recording" | "training" | "removing";

/** 「我的声音」碰外面的那几件事（接线层给真的；探针不给，这一块就只画不动）。 */
export interface MeetBotMyVoiceIo {
  load(): Promise<MeetBotMyVoiceView>;
  /** 录一段。null = 取消 / 太短 / 录不了（录音器自己已经说过原因）。 */
  record(): Promise<{ blob: Blob; mime: string } | null>;
  stopRecording(): void;
  cancelRecording(): void;
  train(lang: MeetBotVoiceLang, blob: Blob, mime: string): Promise<MeetBotMyVoiceView>;
  /** 一次已经交上去、还没回来的训练（对话框关掉再打开时接着等它）。没有 ⇒ null。 */
  pending?(): Promise<MeetBotMyVoiceView> | null;
  remove(): Promise<MeetBotMyVoiceView>;
  sample(): Promise<ArrayBuffer>;
  confirmRemove(): Promise<boolean>;
}

/** 已经交上去、还没回来的那一次训练。它活得比对话框久：对话框在训练中途关掉再打开，新的那一只接着等同一个结果。 */
let pendingTraining: Promise<MeetBotMyVoiceView> | null = null;

const liveMyVoiceIo: MeetBotMyVoiceIo = {
  load: () => api.meetBotMyVoice(),
  record: () => recordVoiceSample({ ...MY_VOICE_SAMPLE, tooShortText: t("meetbot.mine.tooShort") }),
  stopRecording: stopVoiceSample,
  cancelRecording: cancelVoiceSample,
  train: (lang, blob, mime) => {
    const run = api.trainMeetBotMyVoice(lang, blob, mime);
    pendingTraining = run;
    const clear = (): void => {
      if (pendingTraining === run) pendingTraining = null;
    };
    run.then(clear, clear);
    return run;
  },
  pending: () => pendingTraining,
  remove: () => api.deleteMeetBotMyVoice(),
  sample: () => api.meetBotMyVoiceSample(),
  confirmRemove: () => confirmDialog(confirmRemoveMyVoice()),
};

/**
 * 选了「My voice」之后音色那一格下面的一块（纯展示）。
 *   还没录（或点了 Record again）：一句提示、朗读的语种、要读的那一段、Record。录的时候是 Stop 加秒数，交上去之后是 Creating your voice…
 *   录好了：一句「ready」、Record again（次数用完就不给）、Remove。试听用音色那一行的 Play sample。
 */
export function MeetBotMyVoiceBlock({ mine, phase, rerecord, lang, elapsedMs, error, disabled, onLang, onRecord, onStop, onRerecord, onCancelRerecord, onRemove }: {
  /** null = 还没读到。 */
  mine: MeetBotMyVoice | null;
  phase: MeetBotMinePhase;
  /** 已经有音色，人点了 Record again。 */
  rerecord: boolean;
  lang: MeetBotVoiceLang;
  elapsedMs: number;
  error: string | null;
  /** 整块不可点（正在发起参会）。 */
  disabled: boolean;
  onLang: (lang: MeetBotVoiceLang) => void;
  onRecord: () => void;
  onStop: () => void;
  onRerecord: () => void;
  onCancelRerecord: () => void;
  onRemove: () => void;
}) {
  const errorLine = error && (
    <div className="mb-field-error" role="alert">
      {error}
    </div>
  );
  if (!mine) {
    return (
      <div className="mb-mine">
        {!error && <small className="mb-hint">{t("meetbot.mine.loading")}</small>}
        {errorLine}
      </div>
    );
  }
  const busy = phase !== "idle";
  if (mine.state === "ready" && !rerecord) {
    const spent = mine.trainingsLeft === 0;
    return (
      <div className="mb-mine" data-mine="ready">
        <small className="mb-hint">{spent ? t("meetbot.mine.spent") : t("meetbot.mine.ready")}</small>
        <div className="mb-mine-actions">
          {!spent && (
            <button type="button" className="ghost mb-again" disabled={disabled || busy} onClick={onRerecord}>
              {t("meetbot.mine.again")}
            </button>
          )}
          <button type="button" className="ghost mb-remove" disabled={disabled || busy} onClick={onRemove}>
            {phase === "removing" ? <IcoSpinner size={12} /> : null}
            {t("meetbot.mine.remove")}
          </button>
        </div>
        {errorLine}
      </div>
    );
  }
  return (
    <div className="mb-mine" data-mine={phase === "idle" ? "record" : phase}>
      <small className="mb-hint">{t("meetbot.mine.hint")}</small>
      <div className="mb-seg" role="radiogroup" aria-label={t("meetbot.mine.langLabel")}>
        {MEETBOT_VOICE_LANGS.map((l) => (
          <button key={l} type="button" role="radio" aria-checked={l === lang} className={`mb-seg-item${l === lang ? " on" : ""}`} data-lang={l} disabled={disabled || busy} onClick={() => onLang(l)}>
            {t(`meetbot.mine.lang.${l}`)}
          </button>
        ))}
      </div>
      <blockquote className="mb-script" lang={lang === "zh" ? "zh-CN" : lang}>
        {MEETBOT_VOICE_SCRIPTS[lang]}
      </blockquote>
      <div className="mb-mine-actions">
        {phase === "recording" ? (
          <button type="button" className="ghost mb-rec on" onClick={onStop}>
            <IcoStop size={11} />
            {t("meetbot.mine.stop", { time: formatMeetingClock(elapsedMs) })}
          </button>
        ) : phase === "training" ? (
          <button type="button" className="ghost mb-rec" disabled>
            <IcoSpinner size={12} />
            {t("meetbot.mine.training")}
          </button>
        ) : (
          <button type="button" className="ghost mb-rec" disabled={disabled || busy} onClick={onRecord}>
            <IcoMic size={12} />
            {t("meetbot.mine.record")}
          </button>
        )}
        {rerecord && phase === "idle" && (
          <button type="button" className="ghost mb-again-cancel" disabled={disabled} onClick={onCancelRerecord}>
            {t("common.cancel")}
          </button>
        )}
      </div>
      {errorLine}
    </div>
  );
}

// ── 粘贴链接的对话框 ──────────────────────────────────────────────────

export function MeetBotJoinDialog({ operatorName, roles = false, myVoice = null, myVoiceIo, uiLang, onClose, onJoin, onChoice, initialText = "", initialError = null, initialWaiting = false, initialRole = MEETBOT_DEFAULT_ROLE, initialVoice = MEETBOT_DEFAULT_VOICE, initialBrief = "", initialMine = null, initialMinePhase = "idle", initialMineRerecord = false, initialMineError = null }: {
  operatorName: string;
  /** 服务端认角色、音色和会前交代（项目列表里的 `meetbotRoles`）。false ⇒ 只有链接那一格，发起时不带这三样。 */
  roles?: boolean;
  /**
   * 「我的声音」对这个人开不开（项目列表里的 `meetbotMyVoice`）。音色那一格只有两项：Default 和 My voice。
   * `allowed` ⇒ 两项都能选。`locked` ⇒ My voice 灰掉，下面写一句原因。null ⇒ 这台 Studio 不提供：不画音色那一格，用默认音色。
   */
  myVoice?: MeetBotMyVoiceAccess | null;
  /** 「我的声音」碰外面的那几件事。不给 ⇒ 只画不动（探针）。 */
  myVoiceIo?: MeetBotMyVoiceIo;
  /** 界面语言（定朗读的语种的缺省值）。 */
  uiLang?: string | null;
  onClose: () => void;
  /** 发 `meetbot.start` 并等回执。`options` 只在 `roles` 时给。 */
  onJoin: (url: string, options?: MeetBotStartOptions) => Promise<MeetBotResult>;
  /** 角色或音色换了（接线层把它存下来）。 */
  onChoice?: (choice: MeetBotChoice) => void;
  /** 以下三个只给探针用：静态渲染不能打字、不能点。 */
  initialText?: string;
  initialError?: string | null;
  initialWaiting?: boolean;
  /** 打开时的角色和音色（接线层给上一次选的）。 */
  initialRole?: MeetBotRole;
  initialVoice?: string;
  initialBrief?: string;
  /** 以下四个只给探针用：「我的声音」的状态、这一块在做什么、是不是点了 Record again、那一行错误。 */
  initialMine?: MeetBotMyVoice | null;
  initialMinePhase?: MeetBotMinePhase;
  initialMineRerecord?: boolean;
  initialMineError?: string | null;
}) {
  const [text, setText] = useState(initialText);
  const [waiting, setWaiting] = useState(initialWaiting);
  const [error, setError] = useState<string | null>(initialError);
  const [role, setRole] = useState<MeetBotRole>(initialRole);
  const [voice, setVoice] = useState(initialVoice);
  const [brief, setBrief] = useState(initialBrief);
  // ── 我的声音：状态读一次（对话框打开时），录、训练、删都在这一块里做完。只有能用的人（`allowed`）才碰外面 ──
  const mineAllowed = myVoice === "allowed";
  const io = mineAllowed ? myVoiceIo : undefined;
  const [mine, setMine] = useState<MeetBotMyVoice | null>(initialMine);
  const [minePhase, setMinePhase] = useState<MeetBotMinePhase>(initialMinePhase);
  const [mineRerecord, setMineRerecord] = useState(initialMineRerecord);
  const [mineError, setMineError] = useState<string | null>(initialMineError);
  const [mineLang, setMineLang] = useState<MeetBotVoiceLang>(() => meetBotVoiceLangFor(uiLang));
  const recorder = useSyncExternalStore(subscribeVoiceSample, voiceSampleSnapshot, voiceSampleSnapshot);
  // 卸载之后不再动状态，正在录的那一段丢掉（对话框关了，人看不到任何回执：不能在那之后静默交上去一段录音）
  const alive = useRef(true);
  const recordingMine = useRef(false);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      if (recordingMine.current) io?.cancelRecording();
    };
  }, [io]);
  // 每一次写（训练成功、删除成功）加一：在它之前发出去的那次读回来得晚，说的是旧的状态，不作数
  const mineGen = useRef(0);
  const applyMine = (voice: MeetBotMyVoice) => {
    mineGen.current++;
    setMine(voice);
    if (voice.lang) setMineLang(voice.lang);
    setMineRerecord(false);
    // 写成了：之前留着的那一行报错（比如打开时那一次读没读到）说的是旧的状态，不留
    setMineError(null);
  };
  // 读一次状态。每一次读都编号：只有最近的那一次、而且读的途中没有写成过（训练、删除）才落地。
  // 不编号的话，打开时发的那一次读可能比后来的读晚到，把新的答案盖回去
  // 成功和失败两条回调用同一个判据：一次过时的读，它的报错也不能落到已经更新的状态上。
  // `opening`：打开对话框时的那一次读。只有它把朗读的语种换成已存音色的语种；之后的读不动人选的语种
  const mineReads = useRef(0);
  const readMine = ({ opening = false, onFail }: { opening?: boolean; onFail?: (err: unknown) => void } = {}) => {
    if (!io) return;
    const seq = ++mineReads.current;
    const gen = mineGen.current;
    const current = () => alive.current && seq === mineReads.current && gen === mineGen.current;
    io.load().then(
      (view) => {
        if (!current()) return;
        setMine(view.voice);
        if (opening && view.voice.lang) setMineLang(view.voice.lang);
      },
      (err: unknown) => {
        if (current()) onFail?.(err);
      },
    );
  };
  // 训练没成：服务端可能已经把训练之前的那一条作废了（这个人变回「没录过」）。手里的状态不再作数：
  // 先当成还没读到（选着 My voice 时 Join 不能点），再读一次，读到了才算。报错的那句话留着。读不到 ⇒ 停在没读到，重开对话框再读
  const unconfirmMine = () => {
    setMine(null);
    readMine();
  };
  useEffect(() => {
    if (!io) return;
    let gone = false;
    const failed = (err: unknown) => {
      if (!gone) setMineError(err instanceof Error && err.message ? err.message : t("meetbot.mine.failed"));
    };
    readMine({ opening: true, onFail: failed });
    // 上一次打开时交上去的训练还没回来：这一只接着等它（不然它成功了，这里却一直停在「没录过」）
    const inFlight = io.pending?.() ?? null;
    if (inFlight) {
      setMinePhase("training");
      inFlight
        .then(
          (view) => {
            if (!gone) applyMine(view.voice);
          },
          (err: unknown) => {
            failed(err);
            if (!gone) unconfirmMine();
          },
        )
        .finally(() => {
          if (!gone) setMinePhase((phase) => (phase === "training" ? "idle" : phase));
        });
    }
    return () => {
      gone = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只在打开时读一次
  }, [io]);

  // 试听：一只 <audio>。预置音色放的是 web 发布产物里的静态样本；「我的声音」的那一段要带登录票取回来再放。换音色、点 Join、关对话框都停
  const [sampling, setSampling] = useState(false);
  const player = useRef<HTMLAudioElement | null>(null);
  const sampleUrl = useRef<string | null>(null);
  const sampleGen = useRef(0);
  const stopSample = () => {
    sampleGen.current++;
    const audio = player.current;
    player.current = null;
    if (audio) {
      audio.onended = null;
      audio.onerror = null;
      audio.pause();
    }
    if (sampleUrl.current) URL.revokeObjectURL(sampleUrl.current);
    sampleUrl.current = null;
    setSampling(false);
  };
  useEffect(() => stopSample, []);
  const playSample = (src: string) => {
    const audio = new Audio(src);
    audio.onended = stopSample;
    audio.onerror = stopSample;
    player.current = audio;
    void audio.play().catch(stopSample);
  };
  // 音色只有两项。选着「我的声音」而这个人现在不能用它（项目列表变了）⇒ 按默认音色算。选项、试听、发起帧用同一个值
  const chosen = voice === MEETBOT_MY_VOICE && mineAllowed ? MEETBOT_MY_VOICE : MEETBOT_DEFAULT_VOICE;
  const toggleSample = () => {
    if (sampling) return stopSample();
    if (chosen !== MEETBOT_MY_VOICE) {
      setSampling(true);
      return playSample(meetBotVoiceSamplePath(chosen));
    }
    if (!io) return;
    const gen = ++sampleGen.current;
    setSampling(true);
    setMineError(null);
    io.sample().then(
      (bytes) => {
        // 取回来的时候人已经点了停、换了音色或关了对话框 ⇒ 不放
        if (gen !== sampleGen.current || !alive.current) return;
        sampleUrl.current = URL.createObjectURL(new Blob([bytes], { type: "audio/wav" }));
        playSample(sampleUrl.current);
      },
      () => {
        if (gen !== sampleGen.current || !alive.current) return;
        stopSample();
        setMineError(t("meetbot.mine.sampleFailed"));
      },
    );
  };
  const pickRole = (next: MeetBotRole) => {
    setRole(next);
    setError(null);
    onChoice?.({ role: next, voice });
  };
  const pickVoice = (next: string) => {
    if (next === chosen) return;
    stopSample();
    // 正在录的时候不让换（下拉是禁用的）。真换成了 ⇒ 这一段丢掉：Stop 键随那一块一起没了，不能让它接着录、到点自己交上去
    if (recordingMine.current) io?.cancelRecording();
    setVoice(next);
    onChoice?.({ role, voice: next });
  };
  const recordMine = async () => {
    if (!io || minePhase !== "idle" || recordingMine.current) return;
    stopSample();
    setMineError(null);
    setMinePhase("recording");
    recordingMine.current = true;
    try {
      const got = await io.record();
      recordingMine.current = false;
      if (!got || !alive.current) return;
      setMinePhase("training");
      let view: MeetBotMyVoiceView;
      try {
        view = await io.train(mineLang, got.blob, got.mime);
      } catch (err) {
        // 交上去了而训练没成：只有这一种失败会动服务端的状态（录音自己没录成的不会）
        if (alive.current) {
          setMineError(err instanceof Error && err.message ? err.message : t("meetbot.mine.failed"));
          unconfirmMine();
        }
        return;
      }
      if (!alive.current) return;
      applyMine(view.voice);
    } catch (err) {
      if (alive.current) setMineError(err instanceof Error && err.message ? err.message : t("meetbot.mine.failed"));
    } finally {
      recordingMine.current = false;
      if (alive.current) setMinePhase("idle");
    }
  };
  // 删除的确认框叠在这只对话框上面。两只都听 Escape：按 Escape 取消删除时，这一只不能跟着关掉
  const confirming = useRef(false);
  const removeMine = async () => {
    if (!io || minePhase !== "idle" || confirming.current) return;
    confirming.current = true;
    let yes = false;
    try {
      yes = await io.confirmRemove();
    } finally {
      confirming.current = false;
    }
    if (!yes || !alive.current) return;
    stopSample();
    setMineError(null);
    setMinePhase("removing");
    try {
      const view = await io.remove();
      if (!alive.current) return;
      applyMine(view.voice);
    } catch (err) {
      if (alive.current) setMineError(err instanceof Error && err.message ? err.message : t("meetbot.mine.failed"));
    } finally {
      if (alive.current) setMinePhase("idle");
    }
  };
  const usingMine = roles && chosen === MEETBOT_MY_VOICE;
  const mineReady = mine?.state === "ready";
  // 选了「我的声音」而它还没录好（或正在录、训练、删）⇒ 不能发起：服务端也会拒，这里先不让人白点
  const mineBlocksJoin = usingMine && (!mineReady || minePhase !== "idle");
  const url = teamsMeetingUrl(text);
  const notTeams = text.trim().length > 0 && !url;
  const join = async () => {
    if (!url || waiting || mineBlocksJoin) return;
    stopSample();
    setWaiting(true);
    setError(null);
    const result = await onJoin(url, roles ? { role, voice: chosen, ...(role === "delegate" ? { brief } : {}) } : undefined);
    setWaiting(false);
    if (result.ok) onClose();
    else setError(meetBotFailureText(result));
  };
  // 等回执时不许关：关了就看不到失败原因（回执照样会到，状态卡会接着画）。
  // 录音中、训练中可以关：录音当场丢掉；已经交上去的那一次训练照常做完，下次打开就是录好的
  const close = () => {
    if (!waiting && !confirming.current) onClose();
  };
  const shown: MeetBotRole = roles ? role : MEETBOT_DEFAULT_ROLE;
  const explain = t(shown === "recorder" ? "meetbot.explainRecorder" : shown === "delegate" ? "meetbot.explainDelegate" : "meetbot.explain", { name: meetBotDisplayName(operatorName, shown) });
  return (
    <Modal onClose={close}>
      <div className="confirm-dialog mb-dialog" role="dialog" aria-modal="true" aria-label={t("meetbot.dialogTitle")}>
        <div className="cd-title">{t("meetbot.dialogTitle")}</div>
        <label className="mb-field">
          <span>{t("meetbot.fieldLabel")}</span>
          <textarea
            className="mb-input"
            rows={4}
            value={text}
            maxLength={MEETBOT_URL_MAX_CHARS * 4}
            placeholder={t("meetbot.fieldPlaceholder")}
            aria-invalid={notTeams || undefined}
            aria-describedby={notTeams ? "mb-not-teams" : undefined}
            autoFocus
            spellCheck={false}
            onChange={(e) => {
              setText(e.target.value);
              setError(null);
            }}
          />
        </label>
        {notTeams && (
          <div id="mb-not-teams" className="mb-field-error" role="alert">
            {t("meetbot.notTeams")}
          </div>
        )}
        {roles && (
          <>
            <div className="mb-field">
              <span id="mb-role-label">{t("meetbot.role.label")}</span>
              <div className="mb-seg" role="radiogroup" aria-labelledby="mb-role-label">
                {MEETBOT_ROLES.map((r) => (
                  <button key={r} type="button" role="radio" aria-checked={r === role} className={`mb-seg-item${r === role ? " on" : ""}`} data-role={r} disabled={waiting} onClick={() => pickRole(r)}>
                    {t(`meetbot.role.${r}`)}
                  </button>
                ))}
              </div>
              <small className="mb-hint">{t(`meetbot.role.${role}Hint`)}</small>
            </div>
            {myVoice && (
              <div className="mb-field">
                <span id="mb-voice-label">{t("meetbot.voice.label")}</span>
                <div className="mb-voice-row">
                  <div className="mb-seg" role="radiogroup" aria-labelledby="mb-voice-label">
                    <button type="button" role="radio" aria-checked={chosen !== MEETBOT_MY_VOICE} className={`mb-seg-item${chosen !== MEETBOT_MY_VOICE ? " on" : ""}`} data-voice="default" disabled={waiting || minePhase !== "idle"} onClick={() => pickVoice(MEETBOT_DEFAULT_VOICE)}>
                      {t("meetbot.voice.default")}
                    </button>
                    <button type="button" role="radio" aria-checked={chosen === MEETBOT_MY_VOICE} className={`mb-seg-item${chosen === MEETBOT_MY_VOICE ? " on" : ""}`} data-voice="mine" disabled={!mineAllowed || waiting || minePhase !== "idle"} aria-describedby={mineAllowed ? undefined : "mb-voice-locked"} onClick={() => pickVoice(MEETBOT_MY_VOICE)}>
                      {t("meetbot.voice.mine")}
                    </button>
                  </div>
                  <button type="button" className="ghost mb-sample" aria-pressed={sampling} disabled={usingMine && (!mineReady || mine?.hasSample === false || minePhase !== "idle")} onClick={toggleSample}>
                    {sampling ? t("meetbot.voice.stop") : t("meetbot.voice.play")}
                  </button>
                </div>
                {!mineAllowed && (
                  <small id="mb-voice-locked" className="mb-hint">
                    {t("meetbot.voice.ownerOnly")}
                  </small>
                )}
                {usingMine && (
                  <MeetBotMyVoiceBlock
                    mine={mine}
                    phase={minePhase}
                    rerecord={mineRerecord}
                    lang={mineLang}
                    elapsedMs={recorder.elapsedMs}
                    error={mineError}
                    disabled={waiting}
                    onLang={setMineLang}
                    onRecord={() => void recordMine()}
                    // 麦克风还在起（权限框开着）时点 Stop：录音器还停不了，按放弃处理，不然它起来之后照录
                    onStop={() => (recorder.recording ? io?.stopRecording() : io?.cancelRecording())}
                    onRerecord={() => {
                      stopSample();
                      setMineError(null);
                      setMineRerecord(true);
                    }}
                    onCancelRerecord={() => {
                      setMineError(null);
                      setMineRerecord(false);
                    }}
                    onRemove={() => void removeMine()}
                  />
                )}
              </div>
            )}
            {role === "delegate" && (
              <label className="mb-field">
                <span>{t("meetbot.brief.label")}</span>
                <textarea className="mb-input mb-brief" rows={3} value={brief} maxLength={MEETBOT_BRIEF_MAX_CHARS} placeholder={t("meetbot.brief.placeholder")} disabled={waiting} onChange={(e) => setBrief(e.target.value)} />
              </label>
            )}
          </>
        )}
        <div className="cd-body mb-explain">{explain}</div>
        {error && (
          <div className="mb-error" role="alert">
            {error}
          </div>
        )}
        <div className="cd-actions">
          <button type="button" className="mb-cancel" onClick={close} disabled={waiting}>
            {t("common.cancel")}
          </button>
          <button type="button" className="primary mb-join" onClick={() => void join()} disabled={!url || waiting || mineBlocksJoin}>
            {waiting ? t("meetbot.joining") : t("meetbot.joinButton")}
          </button>
        </div>
      </div>
    </Modal>
  );
}

// ── 状态卡 ────────────────────────────────────────────────────────────

export function MeetBotCard({ info, now, leaving, error, onLeave, onDismiss, labels }: {
  info: MeetBotInfo;
  now: number;
  leaving: boolean;
  error: string | null;
  onLeave?: () => void;
  onDismiss?: () => void;
  labels?: { card: string; state: string; elapsed: string };
}) {
  const live = meetBotLive(info);
  return (
    <div className={`mb-card${live ? " live" : ""}`} data-state={info.state} role="status" aria-label={labels?.card ?? t("meetbot.cardLabel")}>
      <span className="mb-icon" aria-hidden="true">
        <IcoMeeting size={16} />
      </span>
      <div className="mb-body">
        <div className="mb-line">
          <span className="mb-state">{labels?.state ?? meetBotStateText(info)}</span>
          {live && (
            <span className="mb-clock" role="timer" aria-live="off" title={labels?.elapsed ?? t("meetbot.elapsed")} aria-label={labels?.elapsed ?? t("meetbot.elapsed")}>
              {formatMeetingClock(now - info.startedAt)}
            </span>
          )}
        </div>
        {info.note && (
          <div className="mb-note" title={info.note}>
            {info.note}
          </div>
        )}
        {error && (
          <div className="mb-error" role="alert">
            {error}
          </div>
        )}
      </div>
      {live && onLeave && (
        <button type="button" className="mb-leave" onClick={onLeave} disabled={leaving} aria-label={t("meetbot.leaveLabel")}>
          {leaving ? t("meetbot.leaving") : t("meetbot.leave")}
        </button>
      )}
      {!live && onDismiss && (
        <button type="button" className="ghost mb-dismiss" onClick={onDismiss} title={t("meetbot.dismiss")} aria-label={t("meetbot.dismiss")}>
          <IcoX size={14} />
        </button>
      )}
    </div>
  );
}

/** 接线层：读当前项目房的参会状态，秒表每秒走一次。席位房不画（store 里那一格恒 null）。 */
export function MeetBotCardHost() {
  const projectId = useActiveProjectStore((s) => s.projectId);
  const info = useActiveProjectStore((s) => s.meetbot);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [leaving, setLeaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const live = meetBotLive(info);
  useEffect(() => {
    if (!live) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [live]);
  // 换一场（或换房）就清掉上一场的失败字
  const botId = info?.id ?? null;
  useEffect(() => {
    setError(null);
    setLeaving(false);
  }, [botId, projectId]);
  if (!info || !projectId) return null;
  // 关掉只在本端藏起这一场；之后 host 发 `bot: null` 清掉它
  if (!live && dismissed === info.id) return null;
  const leave = async () => {
    if (leaving) return;
    setLeaving(true);
    setError(null);
    const result = await stopMeetBot(projectId);
    // 回执到时人已经换了房间 ⇒ 这句不属于眼前这张卡
    if (useActiveProjectStore.getState().projectId !== projectId) return;
    setLeaving(false);
    if (!result.ok) setError(meetBotFailureText(result));
  };
  return <MeetBotCard info={info} now={now} leaving={leaving} error={error} onLeave={() => void leave()} onDismiss={() => setDismissed(info.id)} />;
}

/** 接线层：机器人的名字读登录用户，开始走 store。角色和音色记着这个人上一次选的；服务端不认角色时不画那几格，不提供「我的声音」时不画音色那一格。 */
export function MeetBotJoinDialogHost({ projectId, onClose }: { projectId: string; onClose: () => void }) {
  const name = useAuthStore((s) => s.user?.name ?? "");
  const userId = useAuthStore((s) => s.user?.id ?? "");
  const uiLang = useAuthStore((s) => s.user?.lang ?? null);
  const roles = useProjectsStore((s) => s.projects.find((p) => p.id === projectId)?.meetbotRoles === true);
  const myVoice = useProjectsStore((s) => meetBotMyVoiceAccess(s.projects.find((p) => p.id === projectId)?.meetbotMyVoice));
  const [choice] = useState(() => readChoice(userId, myVoice === "allowed"));
  return (
    <MeetBotJoinDialog
      operatorName={name}
      roles={roles}
      myVoice={myVoice}
      myVoiceIo={liveMyVoiceIo}
      uiLang={uiLang}
      initialRole={choice.role}
      initialVoice={choice.voice}
      onClose={onClose}
      onJoin={(url, options) => startMeetBot(projectId, url, options)}
      onChoice={(next) => writeChoice(userId, next)}
    />
  );
}
