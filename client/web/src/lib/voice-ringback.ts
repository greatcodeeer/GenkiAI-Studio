/**
 * 席位通话的拨号音（web，Ethan 2026-10-29）：shared 的拨号音循环（24 kHz PCM16，`@genkiai-studio/shared/voice-ringback`）解成 AudioBuffer，
 * 用一个独立的 AudioContext 循环播放，与通话音频层互不相干。必须在用户点「通话」的同一个调用栈里起：浏览器只在用户手势里放行出声。
 * 停止时 40 ms 渐弱再关，接通那一下不爆音。没有 Web Audio（node 探针）或任何一步出错 ⇒ null，不响——铃声不许拖垮通话。
 */
import { VOICE_RINGBACK_SAMPLE_RATE, voiceRingbackCycleFloat32 } from "@genkiai-studio/shared/voice-ringback";

const FADE_S = 0.04;

export function startRingback(): { stop(): void } | null {
  const Ctx = globalThis.AudioContext ?? (globalThis as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctx) return null;
  let ctx: AudioContext | null = null;
  let source: AudioBufferSourceNode;
  let gain: GainNode;
  try {
    ctx = new Ctx();
    const samples = voiceRingbackCycleFloat32();
    const buffer = ctx.createBuffer(1, samples.length, VOICE_RINGBACK_SAMPLE_RATE);
    buffer.getChannelData(0).set(samples);
    source = ctx.createBufferSource();
    source.buffer = buffer;
    source.loop = true;
    gain = ctx.createGain();
    source.connect(gain);
    gain.connect(ctx.destination);
    source.start();
    void ctx.resume().catch(() => {});
  } catch {
    void ctx?.close().catch(() => {});
    return null;
  }
  const live = ctx;
  let stopped = false;
  return {
    stop() {
      if (stopped) return;
      stopped = true;
      const end = live.currentTime + FADE_S;
      try {
        gain.gain.setValueAtTime(gain.gain.value, live.currentTime);
        gain.gain.linearRampToValueAtTime(0, end);
        source.stop(end);
      } catch {
        /* 已停 */
      }
      setTimeout(() => void live.close().catch(() => {}), FADE_S * 1000 + 60);
    },
  };
}
