import { useEffect, useSyncExternalStore } from "react";
import { IcoSpinner, IcoStop, IcoX } from "../common/icons.js";
import { cancelDictation, dictationHosted, dictationSnapshot, retryDictation, stopDictation, subscribeDictation } from "../../lib/dictation.js";
import { t } from "../../i18n.js";

/**
 * 2026-09-16 · **Web 口述进行中的兜底条**（录音 → 识别中 → 失败），挂在 `App` 顶层，与 `MeetingHud` / `VoiceCallPane` 同一层级。
 *
 * 2026-09-17（Ethan「跑到屏幕顶部去了，不好看」）起它**只是兜底**：正常情况下进行中的画面在 Composer 里（录音 / 失败待决：输入区
 * 换成 `DictationField`；识别中：口述键换成菊花，点它或按 Esc 取消），Composer 挂载即把根元素登记为宿主（`registerDictationHost(el)`），
 * 有**可见**宿主时本条不渲染。只有没有可见宿主的那段——`ChatPane` 打开文件页签把 Composer 卸掉、或窄窗切到 Workspace 页把整个
 * `.chat` display:none 藏起（Composer 仍挂着；audit @ 7ef2c5bd #1：只按「挂没挂」算，那时两头都没有控件）——本条才在视口顶部
 * 出现，那正是 audit @ a6b6d150 #1 的顾虑：录音状态活在 `lib/dictation.ts` 模块层、刻意横跨"开始 → 停止 → 到岸"，停止 / 取消
 * 不能随 Composer 消失或被藏起，否则麦克风悄悄录到 10 分钟才自动转写。它不吃 `.app-shell` 的 inert；Esc = 取消（有可见宿主时由
 * DictationField 接 Esc）。
 * 位置：视口顶部居中的一枚小条（`.talk-pop.dict-live.dict-hud`，fixed），不压输入框。
 */
export function DictationBar() {
  const dict = useSyncExternalStore(subscribeDictation, dictationSnapshot);
  const hosted = useSyncExternalStore(subscribeDictation, dictationHosted);
  const dictating = dict.phase !== "idle" && !hosted;
  useEffect(() => {
    if (!dictating) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") cancelDictation();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [dictating]);
  if (!dictating) return null;

  const secs = Math.floor(dict.elapsedMs / 1000);
  const clock = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}`;
  return (
    <div className={`talk-pop dict-live dict-hud ${dict.phase}`} role="group" aria-label={t("talk.dictate")} data-phase={dict.phase}>
      {dict.phase === "recording" ? (
        <>
          <span className="dict-dot" aria-hidden="true" />
          <span className="dict-clock" aria-label={t("dictation.recording")}>{clock}</span>
          <button type="button" className="talk-option dict-stop" data-kind="dictate-stop" title={t("dictation.stop")} aria-label={t("dictation.stop")} onClick={() => void stopDictation()}>
            <IcoStop size={13} />
            <span>{t("dictation.stop")}</span>
          </button>
        </>
      ) : dict.phase === "transcribing" ? (
        <>
          <IcoSpinner size={14} className="ico-spin" />
          <span className="dict-status">{t("dictation.transcribing")}</span>
        </>
      ) : (
        <>
          <span className="dict-status dict-error" title={dict.error ?? undefined}>{dict.error}</span>
          <button type="button" className="talk-option" data-kind="dictate-retry" title={t("dictation.retry")} onClick={() => void retryDictation()}>
            <span>{t("dictation.retry")}</span>
          </button>
        </>
      )}
      <button type="button" className="talk-option dict-cancel" data-kind="dictate-cancel" title={t("dictation.cancel")} aria-label={t("dictation.cancel")} onClick={cancelDictation}>
        <IcoX size={13} />
      </button>
    </div>
  );
}
