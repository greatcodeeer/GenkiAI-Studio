/**
 * T244 · 席位实时语音通话的全屏通话面（web）。挂在 `App` 顶层（与 MeetingHud 同一层级、同 z-index 88）：
 * 席位 bloub 小脸（说 / 想 ⇒ 忙碌态，听 ⇒ 等待态）+ 计时 + 「正在查…」/ 已记录轮数 + 静音 / 挂断；终态（挂断 / 断网 / 断线 / 上游断 / 到时 / 失败）
 * 明确说原因，点「关闭」才退场——不静默消失。
 * 2026-10-29 Ethan：接通前是**拨号态**——小脸换成三点等待（`voiceAvatarState` connecting ⇒ thinking），写「Calling…」，不走计时；
 * 拨号音与接通 / 挂断的震动在 `lib/voice-call.ts`。
 * 2026-09-08 Ethan：通话面**不再实时显示字幕**——转写只落进席位房的对话（主人右 / 席位左，带语音标记），挂断后在房里看。
 */
import { useEffect, useState, useSyncExternalStore } from "react";
import { VOICE_CALL_LIMIT_MINUTES, formatVoiceClock, useStaffStore, voiceAvatarState, voiceEndReasonKey } from "@genkiai-studio/shared";
import { avatarOf } from "@genkiai-studio/shared/bloub";
import { BloubAvatar } from "../common/BloubAvatar.js";
import { IcoMic, IcoMicOff, IcoPhoneOff } from "../common/icons.js";
import { dismissVoiceCall, hangupVoiceCall, subscribeVoiceCall, toggleVoiceMute, voiceCallSnapshot } from "../../lib/voice-call.js";
import { t } from "../../i18n.js";

function useClock(startedAt: number | null, live: boolean): string {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!live) return;
    const iv = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(iv);
  }, [live]);
  return startedAt ? formatVoiceClock((live ? now : Date.now()) - startedAt) : "00:00";
}

export function VoiceCallPane() {
  const call = useSyncExternalStore(subscribeVoiceCall, voiceCallSnapshot);
  const staffs = useStaffStore((s) => s.staffs);
  const live = !!call && call.phase === "live";
  const clock = useClock(call?.startedAt ?? null, live);
  if (!call) return null;
  const staff = staffs.find((x) => x.id === call.staffId);
  // 接通前是拨号态：三点小脸 + 「Calling…」，计时不显示——联通了（live）才开始走
  const connecting = call.phase === "connecting";
  const stateText =
    connecting
      ? t("voice.calling")
      : call.phase === "ended"
        ? t(voiceEndReasonKey(call.reason ?? "hangup"), { min: VOICE_CALL_LIMIT_MINUTES })
        : call.delegating > 0
          ? t("voice.delegating")
          : call.activity === "listening"
          ? t("voice.listening")
          : call.activity === "thinking"
            ? t("voice.thinking")
            : call.activity === "speaking"
              ? t("voice.speaking")
              : t("voice.idle");
  return (
    <div className={`voice-pane ${call.phase}`} role="dialog" aria-modal="true" aria-label={t("voice.call", { name: staff?.name ?? "Assistant" })}>
      <div className="voice-card">
        <div className={`voice-face ${call.activity}`}>
          {staff ? <BloubAvatar avatar={avatarOf(staff)} state={voiceAvatarState(call.activity, call.phase, call.delegating)} size={132} animate={call.phase !== "ended"} title={staff.name} /> : null}
        </div>
        <div className="voice-name">{staff?.name ?? "Assistant"}</div>
        <div className="voice-state" data-phase={call.phase} data-testid={connecting ? "voice-connecting" : undefined}>
          {stateText}
        </div>
        {/* 2026-10-29 Ethan「画面跳动了一下」：计时行与本周时长行从拨号起就占位——拨号时计时隐藏（仍不走），时长行没数据先画「– of – min」，接通 / 签发回来只换字不插行 */}
        <div className={connecting ? "voice-clock pending" : "voice-clock"} aria-hidden={connecting || undefined}>
          {clock}
        </div>
        {call.phase === "live" && call.timeWarning ? <div className="voice-warn">{t("voice.timeWarning", { min: VOICE_CALL_LIMIT_MINUTES })}</div> : null}
        {call.memoryDegraded ? <div className="voice-warn memory">{t("voice.memoryDegraded")}</div> : null}
        <div className="voice-turns" data-turns={call.turns}>
          {call.turns > 0 ? t("voice.turnsRecorded", { n: call.turns }) : t("voice.turnsHint")}
        </div>
        {call.budget ? (
          <div className="voice-budget" data-testid="voice-budget">
            {/* 2026-09-13 · 通话按本周分钟（每人每周 60 分钟）；老服务端只回美元两格时沿用旧句 */}
            {typeof call.budget.callSec === "number" && typeof call.budget.callLimitSec === "number"
              ? t("voice.callTime", { used: Math.round(call.budget.callSec / 60), limit: Math.round(call.budget.callLimitSec / 60) })
              : t("voice.budget", { spent: call.budget.spentUsd.toFixed(2), limit: call.budget.limitUsd.toFixed(2) })}
          </div>
        ) : call.phase !== "ended" ? (
          <div className="voice-budget pending" data-testid="voice-budget">
            {t("voice.callTime", { used: "–", limit: "–" })}
          </div>
        ) : null}
        {call.phase === "ended" ? (
          <div className="voice-ended">
            {call.error ? <div className="voice-err">{call.error}</div> : null}
            <button type="button" className="voice-btn close" onClick={dismissVoiceCall}>
              {t("voice.close")}
            </button>
          </div>
        ) : (
          <div className="voice-actions">
            <button type="button" className={`voice-btn mute ${call.muted ? "on" : ""}`} onClick={toggleVoiceMute} title={call.muted ? t("voice.unmute") : t("voice.mute")} aria-label={call.muted ? t("voice.unmute") : t("voice.mute")} aria-pressed={call.muted}>
              {call.muted ? <IcoMicOff size={20} /> : <IcoMic size={20} />}
            </button>
            <button type="button" className="voice-btn hangup" onClick={hangupVoiceCall} title={t("voice.hangup")} aria-label={t("voice.hangup")}>
              <IcoPhoneOff size={22} />
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
