import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { IcoCancel01, IcoGoBackward10, IcoGoForward10, IcoPauseHuge, IcoPlayHuge, IcoReadAloud, IcoSpinner } from "../common/icons.js";
import { speechPlayer, useSpeechLoaded, useSpeechSnapshot, type SpeechSnapshot } from "../../lib/speech-player.js";
import { speechClock, speechRateLabel, spokenSpeechClock, SPEECH_SKIP_SEC } from "../../lib/speech-timeline.js";
import { t } from "../../i18n.js";

/** 播放条收起的动画时长（与 app.css `.speech-bar` 的退场过渡同值）。 */
const BAR_EXIT_MS = 200;

/**
 * 回复下方的朗读键（2026-11-26 Ethan）：只在 Assistant 房的 AI 回复组尾那一行。
 * 平时与翻译钮同一档灰（--text-3），这条回复装在播放器里时点亮成主题绿。
 */
export function SpeechKey({ replyId, roomId, roomKey, text }: { replyId: string; roomId: string; roomKey: string; text: string }) {
  const loaded = useSpeechLoaded(replyId);
  return (
    <button
      type="button"
      className={loaded ? "speech-key on" : "speech-key"}
      aria-label={t("speech.readAloud")}
      title={t("speech.readAloud")}
      onClick={(e) => {
        e.stopPropagation();
        speechPlayer.toggle({ id: replyId, roomId, roomKey, text });
      }}
    >
      <IcoReadAloud size={16} />
    </button>
  );
}

/**
 * 播放条的停靠位：盖在聊天消息流顶端（标题行正下方）、不推动列表，胶囊之外不挡滚动。
 * `roomKey` = 当前这一页（Assistant 房 + 页签，`speechRoomKey`）；不在 Assistant 房时为 null。
 * 换房 / 换页签 / 离开 Assistant 房 / 这块聊天区被卸下或藏起（窄窗切到 Workspace）⇒ 停下关掉。
 */
export function SpeechBarDock({ roomKey }: { roomKey: string | null }) {
  const dockRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    speechPlayer.leave(roomKey);
  }, [roomKey]);
  useEffect(() => () => speechPlayer.close(), []);
  useEffect(() => {
    const el = dockRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    // display:none（含祖先）的元素没有 client rect；切过去 / 切回来都会来一次尺寸通知
    const ro = new ResizeObserver(() => {
      if (el.getClientRects().length === 0) speechPlayer.close();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return (
    <div className="speech-dock" ref={dockRef}>
      <SpeechBar />
    </div>
  );
}

/** 播放条本体：播放 / 暂停 · 已播时间 ··· 后退 10 s · 前进 10 s · 倍速 | 关闭。 */
export function SpeechBar() {
  const snap = useSpeechSnapshot();
  const open = snap.status !== null;
  // 收起的那 0.2 s 里接着画关掉前的最后一帧
  const lastRef = useRef<SpeechSnapshot>(snap);
  if (open) lastRef.current = snap;
  const view = open ? snap : lastRef.current;
  const barRef = useRef<HTMLDivElement>(null);
  const { mounted, shown } = usePresence(open, BAR_EXIT_MS, barRef);
  if (!mounted || view.status === null) return null;
  const rate = speechRateLabel(view.rate);
  const loading = view.status === "loading";
  const playing = view.status === "playing";
  return (
    <div ref={barRef} className={shown ? "speech-bar on" : "speech-bar"} role="toolbar" aria-label={t("speech.readAloud")}>
      <button
        type="button"
        className="speech-btn speech-play"
        aria-label={playing || loading ? t("speech.pause") : t("speech.play")}
        aria-busy={loading || undefined}
        onClick={() => speechPlayer.playPause()}
      >
        {loading ? <IcoSpinner size={20} /> : playing ? <IcoPauseHuge size={22} /> : <IcoPlayHuge size={22} />}
      </button>
      <span className="speech-time" role="timer" aria-label={spokenSpeechClock(view.time)}>
        {speechClock(view.time)}
      </span>
      <span className="speech-gap" />
      <button type="button" className="speech-btn speech-skip" aria-label={t("speech.back")} onClick={() => speechPlayer.skip(-SPEECH_SKIP_SEC)}>
        <IcoGoBackward10 size={22} />
      </button>
      <button type="button" className="speech-btn speech-skip" aria-label={t("speech.forward")} onClick={() => speechPlayer.skip(SPEECH_SKIP_SEC)}>
        <IcoGoForward10 size={22} />
      </button>
      <button type="button" className="speech-btn speech-rate" aria-label={t("speech.rate", { rate })} onClick={() => speechPlayer.cycleRate()}>
        {rate}
      </button>
      <span className="speech-divider" aria-hidden />
      <button type="button" className="speech-btn speech-close" aria-label={t("speech.close")} onClick={() => speechPlayer.close()}>
        <IcoCancel01 size={18} />
      </button>
    </div>
  );
}

/** 出现 / 收起的两拍：挂上那一刻先按起始样式（透明、上移 8px）算一遍样式，再加 `.on`，过渡才走得起来；
 *  收起时先摘 `.on`、过渡走完再卸下。不靠 requestAnimationFrame：后台标签页里它不跑，播放条会一直透明。 */
function usePresence(open: boolean, exitMs: number, ref: RefObject<HTMLElement | null>): { mounted: boolean; shown: boolean } {
  const [mounted, setMounted] = useState(open);
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (open) {
      setMounted(true);
      return;
    }
    setShown(false);
    const timer = window.setTimeout(() => setMounted(false), exitMs);
    return () => window.clearTimeout(timer);
  }, [open, exitMs]);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!open || shown || !el) return;
    // 读一次布局 = 强制按当前（起始）样式算一遍；紧接着的这次提交改成 .on，浏览器从起始值过渡过去
    void el.getBoundingClientRect();
    setShown(true);
  });
  return { mounted: mounted || open, shown };
}
