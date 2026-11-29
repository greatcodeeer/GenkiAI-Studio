/**
 * 朗读播放器（2026-11-26 Ethan：Assistant 回复的 Read aloud，iOS 与 web 同一套行为，契约见 client/ARCHITECTURE.md）。
 *
 * **活在组件之外**：理由与口述（`dictation.ts`）相同 —— 回复行会随滚动 / 流式重渲，播放要横跨它们。
 * 页面上只有一只 `<audio>`：第一次点朗读键时在点击里先放一小段静音把它「解锁」（Safari 只放行用户手势里 play 过的元素），
 * 之后换段、续播都在这一只上做。
 *
 * 一条回复 = 服务端切好的若干段 MP3（`X-Speech-Parts` 告诉总段数）。取第 0 段、到了就播；
 * 播第 n 段时预取第 n+1 段（同一时刻最多一发在路上）；第 n 段播完立刻接第 n+1 段，还没到就停在末尾等它。
 * 时间轴与 ±10 s 的落点在 `speech-timeline.ts`（纯函数，冒烟直接断言）。
 *
 * 缓存：取到的段按（正文键, 段号）放进本页的内存缓存（约 40 MB，丢最久没用的），重播同一条回复不再请求；
 * 服务端另有磁盘缓存，新开的页面也不会再合成一次。
 *
 * 出错（服务端的 `message`）⇒ toast + 关掉播放条。离开 Assistant 房 / 聊天不在屏上 ⇒ 停下关掉（`SpeechBarDock`）。
 */
import { useSyncExternalStore } from "react";
import { api, ApiError, useToastStore } from "@genkiai-studio/shared";
import { parseSpeechRate, nextSpeechRate, seekSpeech, speechTimelineAt, speechTextKey, SpeechPartCache, SPEECH_RATE_STORAGE_KEY, type SpeechRate } from "./speech-timeline.js";
import { t } from "../i18n.js";

export type SpeechStatus = "loading" | "playing" | "paused";

/** 给界面看的一帧。`status === null` = 播放条关着。 */
export interface SpeechSnapshot {
  /** 播放器里装着的那条回复（回复组尾那一行的消息 id）；朗读键据此点亮 */
  replyId: string | null;
  status: SpeechStatus | null;
  /** 整条回复里已播的秒数 */
  time: number;
  rate: SpeechRate;
}

/** 一条要朗读的回复。 */
export interface SpeechReply {
  id: string;
  /** 请求走的房间 id（`staff:<id>`） */
  roomId: string;
  /** 这一页的身份（房间 + 页签，`speechRoomKey`）：离开它就停 */
  roomKey: string;
  /** 与复制键同一份原文（`speech-source.ts`） */
  text: string;
}

/** 一段取回的结果。 */
export interface SpeechPartReply {
  audio: Blob;
  /** 这条回复的总段数（≥ 1） */
  parts: number;
}

/** 播放器用到的那点 `<audio>` 能力（冒烟里换成假的）。 */
export interface SpeechAudio {
  src: string;
  currentTime: number;
  readonly duration: number;
  readonly paused: boolean;
  readonly ended: boolean;
  playbackRate: number;
  defaultPlaybackRate: number;
  preservesPitch: boolean;
  play(): Promise<void>;
  pause(): void;
  load(): void;
  removeAttribute(name: string): void;
  addEventListener(type: string, listener: () => void): void;
}

export interface SpeechTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(id: unknown): void;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(id: unknown): void;
}

/** 外部依赖（浏览器里是真的，冒烟里注入假的）。 */
export interface SpeechDeps {
  fetchPart(roomId: string, text: string, part: number, signal: AbortSignal): Promise<SpeechPartReply>;
  createAudio(): SpeechAudio;
  /** 一段 MP3 的时长（秒）。不许抛错 */
  measure(audio: Blob): Promise<number>;
  objectUrl(blob: Blob): string;
  revokeUrl(url: string): void;
  /** 解锁用的那一小段静音的地址 */
  silentUrl(): string;
  readRate(): string | null;
  writeRate(value: string): void;
  notify(message: string): void;
  timers: SpeechTimers;
}

/** 本页内存缓存里的一段。 */
interface CachedPart {
  blob: Blob;
  duration: number;
}

interface Session {
  reply: SpeechReply;
  key: string;
  /** 总段数；第 0 段到之前不知道（缓存里有就先知道） */
  total: number | null;
  /** 从第 0 段起连续到手的段 */
  parts: CachedPart[];
  /** 当前段 */
  index: number;
  /** `<audio>` 里装着的段（null = 第 0 段还没到） */
  inElement: number | null;
  url: string | null;
  /** 装进元素后、元数据到之前要跳去的位置 */
  pendingSeek: number | null;
  /** 人想不想让它响（暂停 = false） */
  wantPlay: boolean;
  /** 停在已加载音频的末尾，等下一段 */
  waiting: boolean;
  inflight: AbortController | null;
  /** 最后一段播完，过一会儿自己关 */
  finishing: boolean;
}

/** 播完到播放条自己收起的间隔。 */
const FINISH_CLOSE_MS = 300;
/** 时间标签的刷新间隔（约 4 次 / 秒）。 */
const TICK_MS = 250;

/** 房间 + 页签 = 朗读归属的那一页。 */
export function speechRoomKey(projectId: string, room: string): string {
  return `${projectId}\u0000${room}`;
}

export class SpeechPlayer {
  private snap: SpeechSnapshot;
  private readonly listeners = new Set<() => void>();
  private audio: SpeechAudio | null = null;
  private unlocked = false;
  private session: Session | null = null;
  private ticker: unknown = null;
  private closeTimer: unknown = null;
  private rate: SpeechRate;
  readonly cache = new SpeechPartCache<CachedPart>();

  constructor(private readonly deps: SpeechDeps) {
    let stored: string | null = null;
    try {
      stored = deps.readRate();
    } catch {
      stored = null;
    }
    this.rate = parseSpeechRate(stored);
    this.snap = { replyId: null, status: null, time: 0, rate: this.rate };
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };

  snapshot = (): SpeechSnapshot => this.snap;

  /** 朗读键：换一条 ⇒ 停掉当前、从头读这条；还是这条 ⇒ 播着就暂停、停着就接着播。 */
  toggle(reply: SpeechReply): void {
    const s = this.session;
    if (s && !s.finishing && s.reply.id === reply.id && s.reply.text === reply.text) {
      this.playPause();
      return;
    }
    // 必须在点击里同步做：Safari 只放行用户手势里 play 过的元素
    this.unlock();
    this.teardown();
    const key = speechTextKey(reply.text);
    this.session = {
      reply,
      key,
      total: this.cache.total(key) ?? null,
      parts: [],
      index: 0,
      inElement: null,
      url: null,
      pendingSeek: null,
      wantPlay: true,
      waiting: false,
      inflight: null,
      finishing: false,
    };
    this.pump();
    this.emit();
  }

  /** 播放条的播放 / 暂停键。 */
  playPause(): void {
    const s = this.session;
    if (!s || s.finishing) return;
    if (s.wantPlay) {
      s.wantPlay = false;
      if (s.inElement !== null && !s.waiting) this.element().pause();
    } else {
      s.wantPlay = true;
      if (s.inElement !== null) {
        if (!s.waiting) this.startAudio(s);
        // 停在末尾：整条都在手里 = 已经读完；还有段在路上 = 等它到了接着播
        else if (this.allLoaded(s)) return this.finish(s);
      }
    }
    this.emit();
  }

  /** 后退 / 前进 `delta` 秒；只在已加载的段里落点（`seekSpeech`）。 */
  skip(delta: number): void {
    const s = this.session;
    if (!s || s.finishing || s.inElement === null) return;
    const to = seekSpeech(this.durations(s), s.index, this.position(s), delta);
    if (!to) return;
    const el = this.element();
    if (to.atEnd) {
      // 停在已加载音频的末尾：元素停住、标成在等下一段
      if (s.inElement !== to.index) this.loadPart(s, to.index, to.position);
      else el.currentTime = to.position;
      s.index = to.index;
      s.waiting = true;
      el.pause();
      if (s.wantPlay && this.allLoaded(s)) return this.finish(s);
    } else if (s.inElement !== to.index) {
      this.loadPart(s, to.index, to.position);
      if (s.wantPlay) this.startAudio(s);
    } else {
      s.pendingSeek = null;
      el.currentTime = to.position;
      if (s.waiting) {
        s.waiting = false;
        if (s.wantPlay) this.startAudio(s);
      }
    }
    this.pump();
    this.emit();
  }

  /** 倍速 1 → 1.25 → 2 → 1，记在本机，下一条回复照用。 */
  cycleRate(): void {
    this.rate = nextSpeechRate(this.rate);
    try {
      this.deps.writeRate(String(this.rate));
    } catch {
      // 存不了（隐私模式）也照常在这一页生效
    }
    if (this.audio) this.applyRate(this.audio);
    this.emit();
  }

  /** 关掉：停、扔掉播放器、播放条收起。 */
  close(): void {
    if (!this.session) return;
    this.teardown();
    this.emit();
  }

  /** 这一页（`roomKey`，不在 Assistant 房 = null）不是朗读开始的那一页 ⇒ 停下关掉。 */
  leave(roomKey: string | null): void {
    if (this.session && this.session.reply.roomKey !== roomKey) this.close();
  }

  // ── 内部 ──────────────────────────────────────────────────────────

  private element(): SpeechAudio {
    if (this.audio) return this.audio;
    const el = this.deps.createAudio();
    el.preservesPitch = true;
    el.addEventListener("ended", () => this.onEnded());
    el.addEventListener("pause", () => this.onPause());
    el.addEventListener("play", () => this.onPlay());
    el.addEventListener("loadedmetadata", () => this.onMetadata());
    el.addEventListener("timeupdate", () => this.emit());
    el.addEventListener("error", () => this.onMediaError());
    this.audio = el;
    return el;
  }

  /** 事件只认装着本场当前段的元素（解锁用的静音、关掉之后的余波都不算）。 */
  private live(): Session | null {
    const s = this.session;
    if (!s || s.url === null || !this.audio || this.audio.src !== s.url) return null;
    return s;
  }

  private unlock(): void {
    if (this.unlocked) return;
    this.unlocked = true;
    const el = this.element();
    try {
      el.src = this.deps.silentUrl();
      el.play().catch(() => undefined);
    } catch {
      // 解锁失败不拦朗读：Chrome 等有过用户手势的页面本来就放行
    }
  }

  private applyRate(el: SpeechAudio): void {
    el.defaultPlaybackRate = this.rate;
    el.playbackRate = this.rate;
    // 变速不变调；老 Safari 只认带前缀的那一格
    el.preservesPitch = true;
    if ("webkitPreservesPitch" in el) Reflect.set(el, "webkitPreservesPitch", true);
  }

  private durations(s: Session): number[] {
    return s.parts.map((p) => p.duration);
  }

  private allLoaded(s: Session): boolean {
    return s.total !== null && s.parts.length >= s.total;
  }

  /** 当前段里的位置（秒）。 */
  private position(s: Session): number {
    if (s.inElement === null) return 0;
    if (s.waiting) return s.parts[s.index]?.duration ?? 0;
    if (s.pendingSeek !== null) return s.pendingSeek;
    const at = this.audio?.currentTime ?? 0;
    return Number.isFinite(at) ? at : 0;
  }

  /** 补段：缓存里有的直接接上；不够「当前段 + 下一段」就取下一段（同一时刻最多一发）。 */
  private pump(): void {
    const s = this.session;
    if (!s || s.inflight) return;
    for (;;) {
      if (this.session !== s) return;
      const n = s.parts.length;
      if (s.total !== null && n >= s.total) return;
      if (n > s.index + 1) return;
      const hit = this.cache.get(s.key, n);
      if (!hit) break;
      s.parts.push(hit);
      this.arrived(s, n);
    }
    const n = s.parts.length;
    const ctrl = new AbortController();
    s.inflight = ctrl;
    this.deps
      .fetchPart(s.reply.roomId, s.reply.text, n, ctrl.signal)
      .then(async (reply) => {
        if (this.session !== s) return;
        const duration = await this.deps.measure(reply.audio);
        if (this.session !== s) return;
        s.inflight = null;
        s.total = reply.parts;
        this.cache.setTotal(s.key, reply.parts);
        const part: CachedPart = { blob: reply.audio, duration };
        this.cache.set(s.key, n, part, reply.audio.size);
        s.parts.push(part);
        this.arrived(s, n);
        this.pump();
        this.emit();
      })
      .catch((err: unknown) => {
        // 换了一条 / 关掉之后被掐断的那一发不报
        if (this.session !== s || ctrl.signal.aborted) return;
        s.inflight = null;
        this.fail(speechErrorText(err));
      });
  }

  /** 第 n 段到手。 */
  private arrived(s: Session, n: number): void {
    if (n === 0 && s.inElement === null) {
      this.loadPart(s, 0, 0);
      if (s.wantPlay) this.startAudio(s);
    } else if (s.waiting && n === s.index + 1) {
      // 停在上一段末尾等它：接上（人暂停着就只装上、不出声）
      this.loadPart(s, n, 0);
      if (s.wantPlay) this.startAudio(s);
    }
  }

  private loadPart(s: Session, index: number, position: number): void {
    const el = this.element();
    if (s.url) this.deps.revokeUrl(s.url);
    s.url = this.deps.objectUrl(s.parts[index]!.blob);
    s.index = index;
    s.inElement = index;
    s.waiting = false;
    s.pendingSeek = position > 0 ? position : null;
    el.src = s.url;
    this.applyRate(el);
  }

  private startAudio(s: Session): void {
    this.element()
      .play()
      .catch((err: unknown) => {
        if (this.session !== s) return;
        // 浏览器不让出声（没有用户手势）⇒ 停在暂停，人点一下播放键就响；换段打断的 AbortError 不算
        if (err instanceof Error && err.name === "NotAllowedError") {
          s.wantPlay = false;
          this.emit();
        }
      });
  }

  private onMetadata(): void {
    const s = this.live();
    if (!s || s.inElement === null) return;
    const el = this.audio!;
    // 以元素自己的时长为准（解码量的和它可能差几十毫秒），时间轴与元素的位置同一把尺
    if (Number.isFinite(el.duration) && el.duration > 0) s.parts[s.inElement]!.duration = el.duration;
    if (s.pendingSeek !== null) {
      el.currentTime = Math.min(s.pendingSeek, s.parts[s.inElement]!.duration);
      s.pendingSeek = null;
    }
    this.emit();
  }

  private onEnded(): void {
    const s = this.live();
    if (!s || s.waiting || s.finishing) return;
    const next = s.index + 1;
    if (next < s.parts.length) {
      this.loadPart(s, next, 0);
      if (s.wantPlay) this.startAudio(s);
      this.pump();
    } else if (this.allLoaded(s)) {
      return this.finish(s);
    } else {
      s.waiting = true;
      this.pump();
    }
    this.emit();
  }

  /** 不是我们自己停的（耳机拔出、系统媒体键）⇒ 记成人暂停了。播到末尾的那一下 pause 不算。 */
  private onPause(): void {
    const s = this.live();
    const el = this.audio;
    if (!s || !el || !s.wantPlay || s.waiting || s.finishing || !el.paused || el.ended) return;
    s.wantPlay = false;
    this.emit();
  }

  private onPlay(): void {
    const s = this.live();
    if (!s || s.wantPlay || s.finishing) return;
    s.wantPlay = true;
    this.emit();
  }

  private onMediaError(): void {
    const s = this.live();
    if (!s) return;
    this.fail(t("speech.playFailed"));
  }

  private finish(s: Session): void {
    s.finishing = true;
    s.waiting = true;
    s.index = Math.max(0, s.parts.length - 1);
    this.emit();
    this.closeTimer = this.deps.timers.setTimeout(() => {
      if (this.session === s) this.close();
    }, FINISH_CLOSE_MS);
  }

  private fail(message: string): void {
    this.deps.notify(message);
    this.close();
  }

  /** 停下并扔掉当前这一场（不广播）。 */
  private teardown(): void {
    const s = this.session;
    if (this.closeTimer !== null) {
      this.deps.timers.clearTimeout(this.closeTimer);
      this.closeTimer = null;
    }
    if (!s) return;
    this.session = null;
    s.inflight?.abort();
    const el = this.audio;
    if (el && s.url !== null) {
      el.pause();
      el.removeAttribute("src");
      el.load();
    }
    if (s.url) this.deps.revokeUrl(s.url);
    s.url = null;
  }

  private emit(): void {
    const s = this.session;
    const next: SpeechSnapshot = s
      ? {
          replyId: s.reply.id,
          status: s.inElement === null ? "loading" : s.wantPlay ? "playing" : "paused",
          time: s.inElement === null ? 0 : speechTimelineAt(this.durations(s), s.index, this.position(s)),
          rate: this.rate,
        }
      : { replyId: null, status: null, time: 0, rate: this.rate };
    this.syncTicker(next.status === "playing" && !!s && !s.waiting && !s.finishing);
    const prev = this.snap;
    if (prev.replyId === next.replyId && prev.status === next.status && prev.time === next.time && prev.rate === next.rate) return;
    this.snap = next;
    for (const fn of [...this.listeners]) fn();
  }

  private syncTicker(on: boolean): void {
    if (on && this.ticker === null) this.ticker = this.deps.timers.setInterval(() => this.emit(), TICK_MS);
    else if (!on && this.ticker !== null) {
      this.deps.timers.clearInterval(this.ticker);
      this.ticker = null;
    }
  }
}

/** 出错时给人看的话：服务端的 `message`（缺了用 `error`），其余按状态码说。 */
export function speechErrorText(err: unknown): string {
  if (err instanceof ApiError) {
    // 网络断了：浏览器的原话（Failed to fetch / Load failed）对人没用，换成一句能照做的
    if (err.code === "network") return t("speech.network");
    if (err.message.trim()) return err.message;
    return err.status === 0 ? t("speech.network") : t("speech.failed", { status: err.status });
  }
  return t("speech.network");
}

/** 一段的取回走 shared `api.speech`（`POST /api/projects/staff%3A<id>/voice/speech`，正文 = MP3，`X-Speech-Parts` = 总段数）。 */
async function fetchSpeechPart(roomId: string, text: string, part: number, signal: AbortSignal): Promise<SpeechPartReply> {
  const reply = await api.speech(roomId, text, part, signal);
  if (reply.audio.size === 0) throw new ApiError(502, "speech_failed", t("speech.noAudio"));
  return { audio: reply.audio, parts: reply.parts };
}

/** 解码量时长：不靠 `<audio>` 的元数据（iOS Safari 不在手势外预载），离线上下文解一遍，拿采样数算。 */
async function measureSpeechDuration(audio: Blob): Promise<number> {
  // 解不了时的粗估：按 32 kbps 算
  const rough = audio.size / 4000;
  try {
    const Ctx = globalThis.OfflineAudioContext ?? (Reflect.get(globalThis, "webkitOfflineAudioContext") as typeof OfflineAudioContext | undefined);
    if (!Ctx) return rough;
    const ctx = new Ctx(1, 1, 22050);
    const decoded = await ctx.decodeAudioData(await audio.arrayBuffer());
    return Number.isFinite(decoded.duration) && decoded.duration > 0 ? decoded.duration : rough;
  } catch {
    return rough;
  }
}

/** 解锁用的静音：8 kHz 8 位单声道 0.05 s 的 WAV，造一次。 */
let silentWavUrl: string | null = null;
function silentUrl(): string {
  if (silentWavUrl) return silentWavUrl;
  const samples = 400;
  const buf = new ArrayBuffer(44 + samples);
  const v = new DataView(buf);
  const tag = (at: number, s: string) => [...s].forEach((ch, i) => v.setUint8(at + i, ch.charCodeAt(0)));
  tag(0, "RIFF");
  v.setUint32(4, 36 + samples, true);
  tag(8, "WAVE");
  tag(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, 8000, true);
  v.setUint32(28, 8000, true);
  v.setUint16(32, 1, true);
  v.setUint16(34, 8, true);
  tag(36, "data");
  v.setUint32(40, samples, true);
  for (let i = 0; i < samples; i++) v.setUint8(44 + i, 128);
  silentWavUrl = URL.createObjectURL(new Blob([buf], { type: "audio/wav" }));
  return silentWavUrl;
}

function browserDeps(): SpeechDeps {
  return {
    fetchPart: fetchSpeechPart,
    createAudio: () => {
      const el = new Audio();
      el.preload = "auto";
      return el as unknown as SpeechAudio;
    },
    measure: measureSpeechDuration,
    objectUrl: (blob) => URL.createObjectURL(blob),
    revokeUrl: (url) => URL.revokeObjectURL(url),
    silentUrl,
    readRate: () => (typeof localStorage === "undefined" ? null : localStorage.getItem(SPEECH_RATE_STORAGE_KEY)),
    writeRate: (value) => localStorage.setItem(SPEECH_RATE_STORAGE_KEY, value),
    notify: (message) => useToastStore.getState().push({ tone: "error", text: message }),
    timers: {
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
      setInterval: (fn, ms) => setInterval(fn, ms),
      clearInterval: (id) => clearInterval(id as ReturnType<typeof setInterval>),
    },
  };
}

/** 页面上唯一的播放器。 */
export const speechPlayer = new SpeechPlayer(browserDeps());

const CLOSED: SpeechSnapshot = { replyId: null, status: null, time: 0, rate: 1 };

/** 订阅整帧（播放条用；播放时每秒约 4 帧）。 */
export function useSpeechSnapshot(): SpeechSnapshot {
  return useSyncExternalStore(speechPlayer.subscribe, speechPlayer.snapshot, () => CLOSED);
}

/** 这条回复是不是播放器里装着的那条（朗读键用；只在它变的时候重渲）。 */
export function useSpeechLoaded(replyId: string): boolean {
  return useSyncExternalStore(
    speechPlayer.subscribe,
    () => speechPlayer.snapshot().replyId === replyId,
    () => false,
  );
}
