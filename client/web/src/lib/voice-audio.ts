/**
 * 2026-09-08 · 席位语音通话的 **web 音频层**（`VoiceAudioIO`）：麦克风 → AudioWorklet 采成 24 kHz 单声道 PCM16（每片 50 ms，base64）；
 * 回复音频（base64 PCM16@24k）解成 AudioBuffer 按序排队播放；主人开口即丢队列。
 *
 * 回声消除是这一层的头等事（2026-09-08 Ethan 实测：席位念长答案时被「自己说的话」不断打断）：
 *  ① `getUserMedia` 显式 echoCancellation / noiseSuppression / autoGainControl；
 *  ② **播放走 WebRTC 回环**：Chrome 的 AEC 只把「经 WebRTC 播出去的声音」当参考信号，WebAudio 直出扬声器的回复它压不掉——
 *     所以把 AudioContext 的输出接到 `MediaStreamAudioDestinationNode` → 本地两只 `RTCPeerConnection` 回环 → `<audio>` 元素播；
 *     Safari 走系统级 VoiceProcessing，回环同样无害。没有 RTCPeerConnection（老浏览器）时退回直出。
 *  ③ 服务端 session 的 far_field + VAD 阈值是第三道（`server/src/voice/session.ts`）。
 *
 * 采样率：优先 `new AudioContext({ sampleRate: 24000 })`；浏览器不给 24k 时 worklet 里按 `sampleRate` 线性重采样到 24k，播放侧 AudioBuffer 按 24k 建、WebAudio 自己升采样。
 */
import { VOICE_PCM_SAMPLE_RATE, base64ToPcm16, pcm16ToBase64, type VoiceAudioIO } from "@genkiai-studio/shared";

/** worklet 源码（Blob URL 装载，不动 vite 配置）：把任意采样率的单声道 float 重采样到 24k，攒够 `CHUNK` 个样本就以 Int16Array 转交主线程。 */
const CHUNK_SAMPLES = 1200; // 50 ms @ 24k
const WORKLET_SRC = `
class GenkiAIPcmCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.target = ${VOICE_PCM_SAMPLE_RATE};
    this.chunk = ${CHUNK_SAMPLES};
    this.buf = new Int16Array(this.chunk);
    this.n = 0;
    this.muted = false;
    this.pos = 0; // 重采样游标（源样本单位）
    this.prev = 0;
    this.port.onmessage = (e) => { if (e.data && e.data.type === "mute") this.muted = !!e.data.muted; };
  }
  push(s) {
    const v = s < -1 ? -1 : s > 1 ? 1 : s;
    this.buf[this.n++] = v < 0 ? v * 0x8000 : v * 0x7fff;
    if (this.n === this.chunk) {
      const out = this.buf;
      this.buf = new Int16Array(this.chunk);
      this.n = 0;
      if (!this.muted) this.port.postMessage(out, [out.buffer]);
    }
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    const ratio = sampleRate / this.target;
    if (Math.abs(ratio - 1) < 1e-6) {
      for (let i = 0; i < ch.length; i++) this.push(ch[i]);
      return true;
    }
    // 线性插值重采样：pos 落在 [prev, ch[0..]] 之间
    let pos = this.pos;
    while (pos < ch.length) {
      const i = Math.floor(pos);
      const frac = pos - i;
      const a = i - 1 >= 0 ? ch[i - 1] : this.prev;
      const b = ch[i];
      this.push(a + (b - a) * frac);
      pos += ratio;
    }
    this.pos = pos - ch.length;
    this.prev = ch[ch.length - 1];
    return true;
  }
}
registerProcessor("genkiai-pcm-capture", GenkiAIPcmCapture);
`;

type Loopback = { out: AudioNode; close: () => void; ready: Promise<void> };

/** 播放链接到 WebRTC 回环（Chrome AEC 只认 WebRTC 播出的声音作参考）；没有 RTCPeerConnection 就直出。 */
function attachOutput(ctx: AudioContext): Loopback {
  const gain = ctx.createGain();
  if (typeof RTCPeerConnection === "undefined" || typeof ctx.createMediaStreamDestination !== "function") {
    gain.connect(ctx.destination);
    return { out: gain, close: () => gain.disconnect(), ready: Promise.resolve() };
  }
  const dest = ctx.createMediaStreamDestination();
  gain.connect(dest);
  const a = new RTCPeerConnection();
  const b = new RTCPeerConnection();
  let closed = false;
  a.onicecandidate = (e) => {
    if (!closed && e.candidate) void b.addIceCandidate(e.candidate).catch(() => undefined);
  };
  b.onicecandidate = (e) => {
    if (!closed && e.candidate) void a.addIceCandidate(e.candidate).catch(() => undefined);
  };
  const el = document.createElement("audio");
  el.autoplay = true;
  b.ontrack = (e) => {
    if (closed) return;
    el.srcObject = e.streams[0] ?? new MediaStream([e.track]);
    void el.play().catch(() => undefined);
  };
  for (const track of dest.stream.getAudioTracks()) a.addTrack(track, dest.stream);
  // Return ownership before the first negotiation await, so stop() can close a
  // stalled loopback immediately and late promises cannot reconnect its output.
  const ready = (async () => {
    try {
      const offer = await a.createOffer();
      if (closed) return;
      await a.setLocalDescription(offer);
      if (closed) return;
      await b.setRemoteDescription(offer);
      if (closed) return;
      const answer = await b.createAnswer();
      if (closed) return;
      await b.setLocalDescription(answer);
      if (closed) return;
      await a.setRemoteDescription(answer);
    } catch {
      if (closed) return;
      // 回环建不起来（极少见）⇒ 直出，通话照常，只是 AEC 差一些
      a.close();
      b.close();
      gain.disconnect();
      gain.connect(ctx.destination);
    }
  })();
  return {
    out: gain,
    ready,
    close: () => {
      if (closed) return;
      closed = true;
      gain.disconnect();
      a.close();
      b.close();
      el.srcObject = null;
    },
  };
}

export function createWebVoiceAudio(): VoiceAudioIO {
  let stream: MediaStream | null = null;
  let ctx: AudioContext | null = null;
  let worklet: AudioWorkletNode | null = null;
  let source: MediaStreamAudioSourceNode | null = null;
  let sink: GainNode | null = null;
  let loopback: Loopback | null = null;
  let nextAt = 0;
  const playing = new Set<AudioBufferSourceNode>();
  let muted = false;
  let stopped = false;

  return {
    async prepare() {
      if (stopped) throw new Error("The call has ended.");
      if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) throw new Error("no microphone access on this origin");
      let acquiredStream: MediaStream;
      try {
        // 回声消除 / 降噪 / 自动增益显式打开（多数浏览器缺省即开，写明是为了不依赖缺省）：席位外放念答案时麦克风收到的残响
        // 是「自己打断自己」的来源，浏览器侧 AEC 是第一道，服务端 far_field + VAD 阈值是第二道
        acquiredStream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      } catch {
        throw new Error("mic_denied");
      }
      if (stopped) {
        for (const track of acquiredStream.getTracks()) track.stop();
        throw new Error("The call has ended.");
      }
      stream = acquiredStream;
      const Ctor = (globalThis as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext }).AudioContext ?? (globalThis as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctor) throw new Error("this browser has no WebAudio");
      try {
        ctx = new Ctor({ sampleRate: VOICE_PCM_SAMPLE_RATE });
      } catch {
        ctx = new Ctor();
      }
      if (!ctx.audioWorklet) throw new Error("this browser has no AudioWorklet");
      const url = URL.createObjectURL(new Blob([WORKLET_SRC], { type: "text/javascript" }));
      try {
        await ctx.audioWorklet.addModule(url);
      } finally {
        URL.revokeObjectURL(url);
      }
      if (stopped) throw new Error("The call has ended.");
      loopback = attachOutput(ctx);
      await loopback.ready;
      if (stopped) throw new Error("The call has ended.");
      void ctx.resume().catch(() => undefined);
    },
    start(onChunk) {
      if (!ctx || !stream || stopped) return;
      source = ctx.createMediaStreamSource(stream);
      worklet = new AudioWorkletNode(ctx, "genkiai-pcm-capture", { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1 });
      worklet.port.onmessage = (e) => {
        const data = e.data as Int16Array | null;
        if (!data || muted) return;
        onChunk(pcm16ToBase64(data));
      };
      worklet.port.postMessage({ type: "mute", muted });
      // worklet 必须挂到 destination 才会被拉着跑；零增益 sink 不出声
      sink = ctx.createGain();
      sink.gain.value = 0;
      source.connect(worklet);
      worklet.connect(sink);
      sink.connect(ctx.destination);
    },
    play(b64) {
      if (!ctx || !loopback || stopped) return;
      const pcm = base64ToPcm16(b64);
      if (pcm.length === 0) return;
      const buf = ctx.createBuffer(1, pcm.length, VOICE_PCM_SAMPLE_RATE);
      const ch = buf.getChannelData(0);
      for (let i = 0; i < pcm.length; i++) ch[i] = pcm[i]! / 0x8000;
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(loopback.out);
      const at = Math.max(ctx.currentTime + 0.02, nextAt);
      src.start(at);
      nextAt = at + buf.duration;
      playing.add(src);
      src.onended = () => playing.delete(src);
    },
    flush() {
      for (const s of playing) {
        try {
          s.stop();
        } catch {
          /* 已停 */
        }
      }
      playing.clear();
      nextAt = 0;
    },
    setMuted(m) {
      muted = m;
      worklet?.port.postMessage({ type: "mute", muted: m });
      for (const track of stream?.getAudioTracks() ?? []) track.enabled = !m;
    },
    stop() {
      if (stopped) return;
      stopped = true;
      this.flush();
      for (const track of stream?.getTracks() ?? []) track.stop();
      try {
        source?.disconnect();
        worklet?.disconnect();
        sink?.disconnect();
      } catch {
        /* 已断 */
      }
      loopback?.close();
      void ctx?.close().catch(() => undefined);
      stream = null;
      ctx = null;
      worklet = null;
      source = null;
      sink = null;
      loopback = null;
    },
  };
}
