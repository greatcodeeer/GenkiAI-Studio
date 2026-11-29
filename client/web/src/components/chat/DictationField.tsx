import { useEffect, useRef } from "react";
import { IcoStop, IcoX } from "../common/icons.js";
import { cancelDictation, dictationAnalyser, DICTATION_SPECTRUM_HZ, retryDictation, stopDictation, type DictationState } from "../../lib/dictation.js";
import { t } from "../../i18n.js";

/**
 * 2026-09-17 · **Web 口述录音中的输入区**（Ethan「按住说话触发的时候怎么跑到屏幕顶部去了，不好看」）：
 * 点口述键 ⇒ Composer 把 textarea 换成这一条 —— 红点 + 计时 + **随声音变化的频谱** + 停止 / 取消；
 * 第二行左边的几颗不渲染、发送键禁用（都在 Composer 里按 `dictField` / `dictating` 收口）。失败待决也在同一位置：
 * 失败措辞 + 重试；取消一直在最右。Esc = 取消。识别中（2026-10-14 Ethan）不在这里：textarea 照常在场，
 * 只有 Composer 的口述键换成菊花，点它取消；Esc 取消由 Composer 在识别中自己监听。
 *
 * 数据源不在这里：麦克风流与 `AnalyserNode` 活在 `lib/dictation.ts`（`dictationAnalyser()`），本组件只每帧读、画。
 * Composer 被卸载（文件页签）或被藏起（窄窗切到 Workspace 页，整个 `.chat` display:none、Composer 仍挂着）时这一条看不见了，
 * 那段由 App 顶层的 `DictationBar` 兜底（宿主按**可见**与否登记，见 dictation.ts；audit @ 7ef2c5bd #1）。
 */
export function DictationField({ dict }: { dict: DictationState }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") cancelDictation();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const secs = Math.floor(dict.elapsedMs / 1000);
  const clock = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}`;
  return (
    <div className={`dict-field ${dict.phase}`} role="group" aria-label={t("talk.dictate")} data-phase={dict.phase}>
      {dict.phase === "recording" ? (
        <>
          <span className="dict-dot" aria-hidden="true" />
          <span className="dict-clock" aria-label={t("dictation.recording")}>{clock}</span>
          <DictationSpectrum />
          <button type="button" className="talk-option dict-stop" data-kind="dictate-stop" title={t("dictation.stop")} aria-label={t("dictation.stop")} onClick={() => void stopDictation()}>
            <IcoStop size={13} />
          </button>
        </>
      ) : (
        <>
          <span className="dict-status dict-error" title={dict.error ?? undefined}>{dict.error}</span>
          <span className="dict-fill" />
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

/** 频谱柱：3px 宽 + 3px 间隙（CSS 像素），根数按画布宽度定；高度沿中线对称，静音时是一排 2px 的点。 */
const BAR_W = 3;
const BAR_GAP = 3;

/**
 * 随声音变化的频谱（canvas，rAF 每帧读 `AnalyserNode.getByteFrequencyData`）。
 * 只看 5 kHz 以下（`DICTATION_SPECTRUM_HZ`），bin 按 1.6 次幂分组——低频段 bin 密、高频段疏，
 * 每根柱子覆盖的频带随频率变宽，人声的观感才不会挤在左边几根上。颜色取自元素自身的 `color`（CSS 定 var(--accent)，
 * 深浅色主题各自成立）；分辨率按 devicePixelRatio 走。没有频谱源（WebAudio 开不起来）就画静止的一排点。
 */
export function DictationSpectrum() {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const g = canvas.getContext("2d");
    if (!g) return;
    let frame = 0;
    let buf: Uint8Array<ArrayBuffer> | null = null;
    const fit = () => {
      const dpr = window.devicePixelRatio || 1;
      const { width, height } = canvas.getBoundingClientRect();
      canvas.width = Math.max(1, Math.round(width * dpr));
      canvas.height = Math.max(1, Math.round(height * dpr));
    };
    fit();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(fit) : null;
    ro?.observe(canvas);
    const draw = () => {
      frame = requestAnimationFrame(draw);
      const dpr = window.devicePixelRatio || 1;
      const W = canvas.width;
      const H = canvas.height;
      const bw = BAR_W * dpr;
      const gap = BAR_GAP * dpr;
      const n = Math.max(1, Math.floor((W + gap) / (bw + gap)));
      const levels = new Float32Array(n);
      const analyser = dictationAnalyser();
      if (analyser) {
        if (!buf || buf.length !== analyser.frequencyBinCount) buf = new Uint8Array(new ArrayBuffer(analyser.frequencyBinCount));
        analyser.getByteFrequencyData(buf);
        const nyquist = analyser.context.sampleRate / 2;
        const bins = Math.max(n, Math.min(buf.length, Math.round((DICTATION_SPECTRUM_HZ / nyquist) * buf.length)));
        for (let i = 0; i < n; i++) {
          const from = Math.floor(bins * (i / n) ** 1.6);
          const to = Math.max(from + 1, Math.floor(bins * ((i + 1) / n) ** 1.6));
          let peak = 0;
          for (let k = from; k < to && k < buf.length; k++) peak = Math.max(peak, buf[k]!);
          levels[i] = peak / 255;
        }
      }
      g.clearRect(0, 0, W, H);
      g.fillStyle = getComputedStyle(canvas).color;
      const mid = H / 2;
      const minH = 2 * dpr;
      const x0 = (W - (n * bw + (n - 1) * gap)) / 2;
      for (let i = 0; i < n; i++) {
        const h = Math.max(minH, levels[i]! * H);
        g.beginPath();
        g.roundRect(x0 + i * (bw + gap), mid - h / 2, bw, h, bw / 2);
        g.fill();
      }
    };
    draw();
    return () => {
      cancelAnimationFrame(frame);
      ro?.disconnect();
    };
  }, []);
  return <canvas ref={ref} className="dict-spectrum" aria-hidden="true" />;
}
