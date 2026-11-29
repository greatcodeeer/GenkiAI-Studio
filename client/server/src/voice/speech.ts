/**
 * Assistant 回复朗读（Read aloud）的 Studio 一侧：`POST /api/projects/staff%3A<staffId>/voice/speech`。
 *
 * 两端交来 `{ text, part }`：`text` 是那条回复的复制源（显示中的 Markdown，iOS 的几段 AI 正文用 `\u0000` 连），`part` 是第几段（从 0 起）。
 * 这里每一发都按 shared 的同一口径重新推一遍（`speechText` → `speechParts`，无状态、便宜），只合成被要的那一段：
 *   · 先查**磁盘缓存**（`<dataDir>/speech-cache/<sha256>.mp3`，键 = 音色 + 语种 + 这一段的文字）：命中 ⇒ 不打平台、不记账，顺手把文件时间改成现在；
 *   · 没命中 ⇒ 经平台合成（`VoicePlatformClient.speech`；key 只在平台），写进缓存（临时文件 + rename），超过 256 MB 按文件时间从旧删起；
 *   · 同一段同时被要两次（客户端重试 / 两个标签页）⇒ 只合成一次（在途合并）。
 * 回执是 mp3 本身，头里带总段数与是否命中缓存。正文与音频都不进日志，只记字数、字节与耗时。
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SPEECH_TEXT_MAX, SPEECH_VOICE, speechPartLang, speechParts, speechText, type SpeechErrorCode } from "@genkiai-studio/shared/speech";
import { redactSecrets } from "@genkiai-studio/shared/redact";
import { createLogger } from "../log.js";
import { VoicePlatformError, type VoicePlatformUser } from "./platform.js";

const log = createLogger("speech");

/** 磁盘缓存的上限（字节）。 */
export const SPEECH_CACHE_MAX_BYTES = 256 * 1024 * 1024;
/** 缓存目录名（在 dataDir 下）。 */
export const SPEECH_CACHE_DIR = "speech-cache";
/** 没写完就被打断的临时文件，留过这么久就当垃圾清掉。 */
const TMP_STALE_MS = 60 * 60_000;

/** 朗读接口的失败：`status` / `code` 直接成为 HTTP 回执（`{ code, message }`）。 */
export class SpeechError extends Error {
  constructor(
    readonly status: number,
    readonly code: SpeechErrorCode,
    message: string,
    /** 失败前这一请求等平台的毫秒数（打过平台才有）：`http slow` 用它分 upstreamMs / localMs */
    readonly upstreamMs?: number,
  ) {
    super(message);
    this.name = "SpeechError";
  }
}

/** 缓存键：sha256(音色 + "\n" + 这一段的文字)。日语按日语合成，同样的字念法不同，所以日语的音色位带上 `:ja`。 */
export function speechCacheKey(voice: string, lang: "ja" | null, partText: string): string {
  return createHash("sha256").update(`${voice}${lang === "ja" ? ":ja" : ""}\n${partText}`).digest("hex");
}

/**
 * 朗读的磁盘缓存：一段一个 mp3。写入是临时文件 + rename（读的人只会看到完整的文件）；
 * 命中时把文件时间改成现在，超过上限时按文件时间从旧删起（最近最少用）。
 * 目录大小只在第一次写入时扫一遍，之后在内存里累加，超过上限才再扫、再删。
 */
export class SpeechCache {
  private knownBytes: number | null = null;

  constructor(
    readonly dir: string,
    private readonly maxBytes: number = SPEECH_CACHE_MAX_BYTES,
  ) {}

  private file(key: string): string {
    return join(this.dir, `${key}.mp3`);
  }

  async get(key: string): Promise<Buffer | null> {
    const file = this.file(key);
    let buf: Buffer;
    try {
      buf = await readFile(file);
    } catch {
      return null;
    }
    if (buf.length === 0) return null;
    const now = new Date();
    await utimes(file, now, now).catch(() => undefined);
    return buf;
  }

  async put(key: string, audio: Buffer): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const file = this.file(key);
    const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
    try {
      await writeFile(tmp, audio, { mode: 0o600 });
      await rename(tmp, file);
    } catch (err) {
      await unlink(tmp).catch(() => undefined);
      throw err;
    }
    if (this.knownBytes === null) this.knownBytes = (await this.scan()).total;
    else this.knownBytes += audio.length;
    if (this.knownBytes > this.maxBytes) await this.evict();
  }

  /** 目录里的 mp3（大小 + 文件时间）；顺手清掉过期的临时文件。 */
  private async scan(): Promise<{ total: number; files: Array<{ path: string; size: number; mtimeMs: number }> }> {
    let names: string[] = [];
    try {
      names = await readdir(this.dir);
    } catch {
      return { total: 0, files: [] };
    }
    const files: Array<{ path: string; size: number; mtimeMs: number }> = [];
    let total = 0;
    const now = Date.now();
    for (const name of names) {
      const path = join(this.dir, name);
      const st = await stat(path).catch(() => null);
      if (!st?.isFile()) continue;
      if (name.includes(".tmp-")) {
        if (now - st.mtimeMs > TMP_STALE_MS) await unlink(path).catch(() => undefined);
        continue;
      }
      if (!name.endsWith(".mp3")) continue;
      files.push({ path, size: st.size, mtimeMs: st.mtimeMs });
      total += st.size;
    }
    return { total, files };
  }

  /** 超过上限 ⇒ 按文件时间从旧删到上限以内。 */
  async evict(): Promise<void> {
    const { total, files } = await this.scan();
    let left = total;
    let removed = 0;
    if (left > this.maxBytes) {
      files.sort((a, b) => a.mtimeMs - b.mtimeMs);
      for (const f of files) {
        if (left <= this.maxBytes) break;
        await unlink(f.path).catch(() => undefined);
        left -= f.size;
        removed++;
      }
    }
    this.knownBytes = left;
    if (removed > 0) log.info("speech cache trimmed", { removed, bytes: left, maxBytes: this.maxBytes });
  }
}

/** 平台那一跳（`VoicePlatformClient.speech`；冒烟换成桩）。 */
export interface SpeechPlatform {
  speech(user: VoicePlatformUser, req: { text: string; voice: string; lang?: "ja" | null }): Promise<{ audio: Buffer; chars: number }>;
}

export interface SpeechDeps {
  /** null = 这台 Studio 没有平台通道 ⇒ 没命中缓存的一律 503 `speech_unavailable`。 */
  platform: SpeechPlatform | null;
  cache: SpeechCache;
  /** 冒烟可换；缺省 shared `SPEECH_VOICE`（全平台唯一的合成音色）。 */
  voice?: string;
}

export interface SpeechPartResult {
  audio: Buffer;
  parts: number;
  cache: "hit" | "miss";
  /** 平台那一跳的毫秒数（命中缓存 = 0），给慢行日志分上游与本地。 */
  upstreamMs: number;
}

/** 平台的失败 → 朗读接口的码（CONTRACT §1）。 */
function speechErrorOf(err: unknown, upstreamMs?: number): SpeechError {
  if (err instanceof SpeechError) return upstreamMs === undefined ? err : new SpeechError(err.status, err.code, err.message, upstreamMs);
  if (err instanceof VoicePlatformError) {
    if (err.status === 402) return new SpeechError(402, "speech_budget", err.message, upstreamMs);
    // 平台没配火山 key、通道不通、老平台 / 老 relay 没这条路、relay 或平台的限流：都是「这会儿念不了」
    if (err.status === 503 || err.status === 404 || err.status === 429) {
      const message = err.code === "speech_unsupported" ? "Read aloud is unavailable: the platform voice service needs an update." : err.message;
      return new SpeechError(503, "speech_unavailable", message, upstreamMs);
    }
    return new SpeechError(502, "speech_failed", `Could not read this reply aloud: ${err.message}`.slice(0, 300), upstreamMs);
  }
  return new SpeechError(502, "speech_failed", "Could not read this reply aloud. Try again.", upstreamMs);
}

/** 请求体 → `{ text, part }`；形状不对 ⇒ 400 / 413。 */
export function parseSpeechRequest(body: unknown): { text: string; part: number } {
  const b = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
  const text = b?.["text"];
  const part = b?.["part"];
  if (typeof text !== "string" || typeof part !== "number" || !Number.isInteger(part) || part < 0) {
    throw new SpeechError(400, "speech_bad_request", "Send JSON { text, part }: text is the reply, part is a non-negative integer.");
  }
  if (text.length > SPEECH_TEXT_MAX) throw new SpeechError(413, "speech_too_long", `This reply is too long to read aloud (over ${SPEECH_TEXT_MAX.toLocaleString("en-US")} characters).`);
  return { text, part };
}

export class SpeechService {
  /**
   * 在途合并：「用户 + 缓存键」→ 正在合成的那一发。只合并同一个人的重复请求：
   * 合成按人记账、预算按人拒，别人那一发的结果（402 和它带的金额、或只记在别人账上的声音）不能给到这个人。
   */
  private readonly inflight = new Map<string, { run: Promise<{ audio: Buffer; ms: number }>; startedAt: number }>();

  constructor(private readonly deps: SpeechDeps) {}

  get voice(): string {
    return this.deps.voice ?? SPEECH_VOICE;
  }

  /** 一段的 mp3。失败抛 `SpeechError`。 */
  async part(user: VoicePlatformUser, body: unknown): Promise<SpeechPartResult> {
    const { text, part } = parseSpeechRequest(body);
    const spoken = speechText(text);
    const parts = speechParts(spoken);
    if (parts.length === 0) throw new SpeechError(422, "speech_empty", "There is nothing to read aloud in this reply.");
    if (part >= parts.length) throw new SpeechError(416, "speech_part_range", `This reply has ${parts.length} part${parts.length === 1 ? "" : "s"}; part ${part} does not exist.`);
    const partText = parts[part]!;
    // 日语回复的每一段都按日语念（只有汉字的那段也是）；别的回复里有假名的那一段也按日语发，不然火山没有声音
    const lang = speechPartLang(spoken, partText);
    const voice = this.voice;
    const key = speechCacheKey(voice, lang, partText);
    const cached = await this.deps.cache.get(key);
    if (cached) return { audio: cached, parts: parts.length, cache: "hit", upstreamMs: 0 };
    const platform = this.deps.platform;
    if (!platform) throw new SpeechError(503, "speech_unavailable", "Read aloud is unavailable: this Studio has no platform voice service configured.");
    const flightKey = `${user.id}\n${key}`;
    let flight = this.inflight.get(flightKey);
    if (!flight) {
      const startedAt = Date.now();
      const run = platform
        .speech(user, { text: partText, voice, lang })
        .then(async (out) => {
          const ms = Date.now() - startedAt;
          // 写缓存失败不拖累这一发：声音已经到手，下次再合成一遍而已
          await this.deps.cache.put(key, out.audio).catch((err: unknown) => log.warn("speech cache write failed", { err: err instanceof Error ? err.message.slice(0, 200) : String(err) }));
          log.info("speech part synthesized", { userId: user.id, part, parts: parts.length, chars: partText.length, lang, bytes: out.audio.length, ms });
          return { audio: out.audio, ms };
        })
        .finally(() => this.inflight.delete(flightKey));
      flight = { run, startedAt };
      this.inflight.set(flightKey, flight);
    }
    const waitFrom = Date.now();
    try {
      const out = await flight.run;
      // 并入的请求只算它自己等的那段（不超过平台那一发），不然 http slow 的 localMs 会成负数
      return { audio: out.audio, parts: parts.length, cache: "miss", upstreamMs: Math.min(out.ms, Date.now() - waitFrom) };
    } catch (err) {
      const now = Date.now();
      // ms = 平台那一发的耗时（在途合并时从那一发的起点算）；upstreamMs = 这一请求自己等平台的那段（并入的请求从它来的时候算）
      const ms = now - flight.startedAt;
      const mapped = speechErrorOf(err, now - waitFrom);
      // 平台原话 + 原始状态：平台回执不带 code 时 platformCode 只是兜底值，502 也可能是 Cloudflare 换掉的错误页（看 platformError）。
      // 不带朗读正文与音频：原话来自平台 / 火山的错误回执，截 200 字再过一遍脱敏
      const platformFacts = err instanceof VoicePlatformError
        ? { platformCode: err.code, ...(err.httpStatus !== undefined ? { platformStatus: err.httpStatus } : {}), platformError: redactSecrets(err.message).slice(0, 200) }
        : {};
      log[mapped.status >= 500 ? "warn" : "info"]("speech part refused", { userId: user.id, part, parts: parts.length, chars: partText.length, lang, status: mapped.status, code: mapped.code, ...platformFacts, ms });
      throw mapped;
    }
  }
}
