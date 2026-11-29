import { useSyncExternalStore } from "react";
import { confirmDialog, formatMeetingClock, formatMeetingMinutes, meetingRingScale, meetingWeekLeftMs, MEETING_CAP_WARN_MS, MEETING_MAX_MS } from "@genkiai-studio/shared";
import { discardHeldMeeting, meetingRecorderSnapshot, stopMeetingRecording, submitHeldMeeting, subscribeMeetingRecorder } from "../../lib/meeting-recorder.js";
import { t } from "../../i18n.js";
import { IcoMeeting } from "../common/icons.js";

/**
 * 录制中的全屏 HUD。
 *
 * 阻断分两半，缺一半都不算"不可交互"：这层 fixed 遮罩挡指针，而**键盘**要靠 `App` 给
 * `.app-shell` 加 `inert`（与断线遮罩同一套 —— 那边的 review 记过：只盖遮罩时，焦点还在
 * textarea 上的 Enter 照样穿到底下）。
 *
 * 结束控件画在 HUD 内：需求写的是"再次点击开关就结束录制"，而开关本体在 composer 里、
 * 此刻已被阻断 —— 所以这里放一颗同形态的按钮，点它就是"再点一次开关"。
 *
 * **停止之后 HUD 不散场**（T41，Ethan：「录音结束时有继续和取消按钮」）：录音停了、麦克风
 * 也还了，但那段音频还拿在手上，要他自己选交还是不交。阻断继续保持 —— 手上握着一段没有
 * 第二份副本的录音时，让人能回去点别的（尤其是再起一场）只会把它弄丢。
 */
/**
 * 「取消」**必须先过二次确认**（Ethan：「点取消按钮需要二次确认下」）—— 手上那段音频只在
 * 这个页面的内存里，没有第二份，点错一次就是一场会议。
 *
 * 确认框走全站那一份 `ConfirmHost`：它挂在 `.app-shell` **之外**（不吃 inert）且 z-index 110
 * 高过本 HUD 的 88，所以在这层全屏阻断之上照样弹得出来、点得到。
 */
async function discard(clock: string): Promise<void> {
  const ok = await confirmDialog({
    title: t("meeting.discardTitle"),
    body: t("meeting.discardBody", { clock }),
    confirmLabel: t("meeting.discardConfirm"),
    danger: true,
  });
  if (ok) discardHeldMeeting();
}

export function MeetingHud() {
  const rec = useSyncExternalStore(subscribeMeetingRecorder, meetingRecorderSnapshot);
  if (!rec.recording && !rec.finishing && !rec.pending) return null;

  const scale = meetingRingScale(rec.level);
  const clock = formatMeetingClock(rec.elapsedMs);
  // 麦克风下面的两格小字（2026-09-17，Ethan）：本场还剩（90 分钟上限的倒数）· 本周还剩（开场快照 − 本场已录，可为负）。
  // 只在录制中显示；最后 5 分钟本场那格染成提醒色，本周用穿了那格同样提醒色（措辞「超出」）。
  const capLeftMs = Math.max(0, MEETING_MAX_MS - rec.elapsedMs);
  const weekLeftMs = meetingWeekLeftMs(rec.budget, rec.elapsedMs);
  const showMeta = rec.recording && !rec.finishing;

  return (
    <div className="meet-hud" role="dialog" aria-modal="true" aria-label={t("meeting.hudLabel")}>
      <div className="meet-card">
        <div className="meet-viz">
          {/* 三层环共用同一个 level：外层放大系数递增，形成"扩散"观感。
              scale 走 transform（合成层）而不是 width/height —— 后者每帧触发布局。 */}
          <span className="meet-ring r3" style={{ transform: `scale(${1 + (scale - 1) * 1.6})` }} />
          <span className="meet-ring r2" style={{ transform: `scale(${1 + (scale - 1) * 1.3})` }} />
          <span className="meet-ring r1" style={{ transform: `scale(${scale})` }} />
          <span className="meet-core">
            <IcoMeeting size={26} />
          </span>
        </div>

        <div className="meet-clock">{clock}</div>
        <div className="meet-state">{rec.pending ? t("meeting.stopped") : rec.finishing ? t("meeting.finishing") : t("meeting.recording")}</div>
        {showMeta && (
          <div className="meet-meta">
            <span className={capLeftMs <= MEETING_CAP_WARN_MS ? "warn" : undefined}>{t("meeting.metaLeft", { clock: formatMeetingClock(capLeftMs) })}</span>
            {weekLeftMs !== null && (
              <>
                <span className="meet-meta-dot" aria-hidden="true" />
                <span className={weekLeftMs < 0 ? "warn" : undefined}>
                  {weekLeftMs < 0 ? t("meeting.metaWeekOver", { span: formatMeetingMinutes(weekLeftMs) }) : t("meeting.metaWeek", { span: formatMeetingMinutes(weekLeftMs) })}
                </span>
              </>
            )}
          </div>
        )}

        {rec.pending ? (
          <div className="meet-decide">
            <button className="primary meet-go" onClick={() => void submitHeldMeeting()}>
              {t("meeting.continue")}
            </button>
            <button className="meet-drop" onClick={() => void discard(clock)}>
              {t("meeting.discard")}
            </button>
          </div>
        ) : (
          <button className="meet-stop" onClick={() => void stopMeetingRecording()} disabled={rec.finishing}>
            {rec.finishing ? <span className="spinner" /> : <span className="meet-stop-glyph" />}
            {rec.finishing ? t("meeting.finishing") : t("meeting.stop")}
          </button>
        )}
        <div className="meet-hint">{rec.pending ? t("meeting.holdHint", { clock }) : t("meeting.hint")}</div>
      </div>
    </div>
  );
}
