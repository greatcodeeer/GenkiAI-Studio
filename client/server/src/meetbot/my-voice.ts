/**
 * Teams 参会 ·「我的声音」：每个人一个自己的音色（火山声音复刻），谁用哪个槽位、训练、试听、删除。
 *
 * **只在本机有火山 key 的 Studio 上有这一项**（现在只有母舰）：训练要在会议之外调火山，租户机器在会议之外没有 key。
 * **只有 `mayUse` 说能用的人能录、能听、能选**（现在只有 Studio 的 owner，Ethan 2026-11-20）。别的人看到的是灰掉的一项（`access` 回 `locked`）。
 * 槽位（`S_…`）是在火山控制台买的，代号配在 `config.volcVoiceSlots`。一个槽位放一个人的音色。
 *
 * 事实源是 `<dataDir>/meetbot-voices.json`（0600）：谁占着哪个槽位、朗读的语种、训练的时刻、槽位还能训练几次，
 * 另有每个人上一次用过的槽位（`last`）和火山说不存在的槽位（`missing`）。
 * 试听音频（火山用新音色合成的一段）在 `<dataDir>/meetbot-voices/<人的 id 的摘要>.wav`（0600）。
 * **录音本身不留，也不进数据目录**：上传的样本和转码后的那一份放在 `stagingDir`（Studio 的临时区，备份镜像扫不到），
 * 训练结束时删掉，成功和失败都删。
 *
 * 一次训练分两步：`begin`（准入：先定下这个人能不能录、用哪个槽位，再开始收上传的字节）和 `train`（转码、训练、落表）。
 * 准入在收字节之前：不够格的请求一个字节都不落盘，同时在收的上传不超过 `MY_VOICE_MAX_TRAININGS` 个。
 *
 * 几条边界：
 *   - 一个人只能录、听、删、用自己的。客户端从不给槽位代号：发起帧里是 `mine`，由 `speakerOf(发起人)` 换成槽位。
 *   - **正在一场会议里用着的槽位不动**：会议进行中不能删这个音色，不能重录它，这个槽位也不分给别人。不然往它上面一训练，这场会议接着说话用的就是另一版声音。
 *   - **训练的那一段时间里这个人是「没录过」**：调火山之前先把他现在的记录从表里拿下来（`hold`），结果作数了才写回去。
 *     所以火山一盖掉槽位，表里就没有一条说着上一版声音的记录：之后哪一步没做成（落表、作废、删试听），留下的都是「没录过」。
 *   - **火山没有明确答复的训练**（超时、断线、5xx）：不知道槽位被盖了没有。记录不放回去，槽位等 `MY_VOICE_SETTLE_MS` 才收下一次训练。
 *   - 朗读的那一段交给火山核对（`text`）：读的不是它 ⇒ 训练失败。它证明的是「有人读过这段话」，证明不了读的人就是账号的主人（见 ARCHITECTURE「我的声音」的已知限制）。
 *   - 删掉之后槽位放回去，但记着它是这个人上一次用的（`last`）：他回来重录时拿回同一个，次数用完了也不换别的。
 *     不然一个人反复「录、删、再录」能把所有空槽位的训练次数用光。新的人优先拿没有人用过的槽位。
 *   - 删掉 = 这个人的记录和试听没了。火山那边的音色要等下一次有人往这个槽位训练时才被盖掉（这里没有调删除的接口）。
 *
 * 单进程：`begin` 里「读记录 → 定槽位 → 记占用」之间没有 await，所以两个人同时来不会拿到同一个槽位。
 */
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { MEETBOT_VOICE_MAX_MS, MEETBOT_VOICE_MIN_MS, MEETBOT_VOICE_SCRIPTS, type MeetBotMyVoice, type MeetBotMyVoiceAccess, type MeetBotMyVoiceView, type MeetBotVoiceLang, meetBotVoiceLang } from "@genkiai-studio/shared/meetbot";
import { createLogger } from "../log.js";
import { fetchCloneDemo, trainVoice, VolcCloneError } from "./volc-clone.js";

const log = createLogger("meetbot-voice");

export const MY_VOICE_FILE = "meetbot-voices.json";
export const MY_VOICE_DIR = "meetbot-voices";
/** 整台 Studio 同时在收、在训练的上限（每一个占一份最多 10 MB 的上传、一次转码和一条到火山的长请求）。 */
export const MY_VOICE_MAX_TRAININGS = 2;
/** 一个人 24 小时里最多训练几次（成功和失败都算，只要到了火山那一步）。 */
export const MY_VOICE_DAILY_TRAININGS = 8;
/**
 * 收一段样本的时限。到点 HTTP 那一层把请求掐掉（http.ts `handleMyVoice`），写文件的那一头关掉之后才放名额。
 * 一段 25 秒的录音不到 1 MB，60 秒是给很慢的网的。
 */
export const MY_VOICE_UPLOAD_MS = 60_000;
/**
 * 准入的寿命：过了它还没开始训练，就不能再拿它来训练。它比收样本的时限长，所以正常情况下轮不到它：
 * 它只兜「调用方没有按时限掐掉请求」的那种情况。
 * **过了寿命不等于放名额**：名额只在调用方交还（`abandon`）或 `train` 走完时放。调用方是等写文件的那一头关掉之后才交还的，
 * 这里要是到点自己放，同时开着的上传就会超过上限（review#103）。
 */
export const MY_VOICE_TICKET_MS = 120_000;
/**
 * 一次训练发出去之后，这个槽位在这么久之内不再收下一次训练、也不分给别人，除非火山给了明确的答复（成功，或者明确拒了）。
 * 火山没有答复时（超时、5xx、断线）那一发请求可能还在它那边跑，过一会儿才把槽位盖掉：这段时间里再往同一个槽位训练，
 * 后到的结果会被先发的那一次盖掉，表里记的就不是槽位里的声音。训练实测 11 到 18 秒，请求自己 45 秒超时，这里从发出算起等 5 分钟。
 */
export const MY_VOICE_SETTLE_MS = 5 * 60_000;
/** 一个人一小时里最多准入几次（准入不等于训练：上传到一半断掉的也算）。没有它，两个人反复开上传又不交完，能一直占着全部名额。 */
export const MY_VOICE_HOURLY_ADMISSIONS = 20;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
/** 槽位代号的形状。配置里不是这个形状的一律不用。 */
const SLOT_RE = /^S_[A-Za-z0-9]{4,40}$/;

type MyVoiceHttpStatus = 400 | 401 | 403 | 404 | 408 | 409 | 422 | 424 | 429;

/** 保留依赖的错误状态用于诊断。对外的依赖失败使用 424，以便代理保留 JSON 错误正文。 */
export class MyVoiceError extends Error {
  constructor(
    readonly code: string,
    readonly status: MyVoiceHttpStatus | 500 | 502 | 503,
    message: string,
  ) {
    super(message);
    this.name = "MyVoiceError";
  }
  get responseStatus(): MyVoiceHttpStatus {
    return this.status === 500 || this.status === 502 || this.status === 503 ? 424 : this.status;
  }
}

interface VoiceRecord {
  slot: string;
  lang: MeetBotVoiceLang;
  trainedAt: number;
  /** 火山说这个槽位还能训练几次。没给 ⇒ null。 */
  trainingsLeft: number | null;
  /** 盘上有没有这个人的试听。 */
  sample: boolean;
}

interface VoiceTable {
  v: 1;
  voices: Record<string, VoiceRecord>;
  /** 槽位还能训练几次（最近一次训练时火山给的数）。0 ⇒ 这个槽位不能再训练。没训练过的槽位不在这里。 */
  slotsLeft: Record<string, number>;
  /** 删掉了音色的人上一次用的槽位。他回来时拿回同一个。 */
  last: Record<string, string>;
  /** 火山说不存在的槽位（配置里写错了，或者被退订了）。分槽位时跳过。它不在配置里了就从这里去掉。 */
  missing: string[];
  /** 槽位 → 一个时刻：在它之前这个槽位不收训练、不分给别人（见 `MY_VOICE_SETTLE_MS`）。过了的条目不作数，写表时顺手丢掉。 */
  settling: Record<string, number>;
}

/** 训练之前从表里拿下来的东西：这个人原来的记录，和他原来记着的「上一次用的槽位」。 */
interface Held {
  rec: VoiceRecord | null;
  last: string | null;
}

/** 一次准入：这个人现在可以交样本了，槽位已经定下。 */
export interface MyVoiceTicket {
  readonly userId: string;
  /** 上传的字节写到这里（在 `stagingDir` 里）。 */
  readonly rawPath: string;
}

interface Ticket extends MyVoiceTicket {
  slot: string;
  at: number;
  /** 已经进了 `train`：不再按超时作废。 */
  training: boolean;
  closed: boolean;
}

export interface MyVoicesDeps {
  dataDir: string;
  /** 收样本、转码用的临时目录。**不在数据目录里**：备份镜像会扫数据目录，录音不能被它带走。 */
  stagingDir: string;
  /** 本机的火山 key。没有 ⇒ null。 */
  localKey(): string | null;
  /** 配好的槽位代号。 */
  slots(): readonly string[];
  /**
   * 这个人能不能用「我的声音」（录、听、选）。现在只有 Studio 的 owner（studio.ts 装配）。
   * 不能的人：状态、训练、试听回 403，发起帧的 `mine` 查不到槽位。删除不挡（只删他自己的记录）。
   */
  mayUse(userId: string): boolean;
  /**
   * 把上传的样本转成单声道 m4a（裁到 `maxMs`），回实测的时长。转不了就抛（message 给人看）。
   * 生产是 ffmpeg（studio.ts 装配）。冒烟里换成假的。
   */
  normalize(srcPath: string, outPath: string, maxMs: number): Promise<{ durationMs: number }>;
  /** 这个槽位此刻有没有被一场还没结束的会议用着（`MeetBotManager.voiceInUse`）。不给 ⇒ 都当没在用。 */
  slotInUse?(slot: string): boolean;
  /** 这个人的账号还在不在。不给 ⇒ 只认 `forget` 记下的。 */
  userExists?(userId: string): boolean;
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** 火山训练接口的地址（冒烟里指到假的）。 */
  cloneUrl?: string;
}

const NONE: MeetBotMyVoice = { state: "none" };
const TABLE_ERROR = "The voice records on this Studio could not be read.";
const BUSY = "Your voice is being created. Wait for it to finish.";
const IN_USE_RECORD = "Your voice is in use in a meeting. Record it again after the meeting.";
const OWNER_ONLY = "Only the Studio owner can use their own voice for now.";

function sampleName(userId: string): string {
  return `${createHash("sha256").update(userId).digest("hex").slice(0, 32)}.wav`;
}

/** 日志里的槽位：只留末 4 位。槽位代号配上任何一把这个火山账号的 key 就能用这个音色合成，所以不把整串写进日志。 */
function slotTag(slot: string): string {
  return `…${slot.slice(-4)}`;
}

export class MyVoices {
  /** 准入了、还没走完的那几次（在收上传，或在训练）。一个人同时只有一次。 */
  private readonly tickets = new Map<string, Ticket>();
  /** 每个人最近 24 小时里到了火山那一步的训练的时刻（只在内存里：重启清零，上限只是防滥用，不是计费）。 */
  private readonly recent = new Map<string, number[]>();
  /** 每个人最近一小时里准入的时刻（只在内存里）。 */
  private readonly admitted = new Map<string, number[]>();
  /** 训练还没走完时账号被删的人：这一次训练的结果不落表。 */
  private readonly gone = new Set<string>();

  constructor(private readonly deps: MyVoicesDeps) {}

  private get file(): string {
    return resolve(this.deps.dataDir, MY_VOICE_FILE);
  }
  private get dir(): string {
    return resolve(this.deps.dataDir, MY_VOICE_DIR);
  }
  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** 配置里形状正确的槽位，去重，保持顺序。 */
  private pool(): string[] {
    const out: string[] = [];
    for (const raw of this.deps.slots()) {
      const s = typeof raw === "string" ? raw.trim() : "";
      if (SLOT_RE.test(s) && !out.includes(s)) out.push(s);
    }
    return out;
  }

  /** 这台 Studio 提供不提供这一项。 */
  available(): boolean {
    return !!this.deps.localKey() && this.pool().length > 0;
  }

  /** 项目列表里给这个人的 `meetbotMyVoice`：这台 Studio 不提供 ⇒ null。提供 ⇒ 他能用是 `allowed`，不能用是 `locked`。 */
  access(userId: string): MeetBotMyVoiceAccess | null {
    if (!this.available()) return null;
    return this.deps.mayUse(userId) ? "allowed" : "locked";
  }

  /** 不能用的人 ⇒ 抛 403。 */
  private requireUse(userId: string): void {
    if (!this.deps.mayUse(userId)) throw new MyVoiceError("meetbot_voice_owner_only", 403, OWNER_ONLY);
  }

  private userThere(userId: string): boolean {
    if (this.gone.has(userId)) return false;
    return this.deps.userExists ? this.deps.userExists(userId) : true;
  }

  /**
   * 读表。文件不在 ⇒ 空表。文件坏了 ⇒ 抛：不能当成空表接着分槽位，那样会把已经有主的槽位分给别人、盖掉他的声音。
   */
  private load(): VoiceTable {
    if (!existsSync(this.file)) return { v: 1, voices: {}, slotsLeft: {}, last: {}, missing: [], settling: {} };
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.file, "utf8"));
    } catch (err) {
      log.error("voice table could not be read", { file: this.file, err: err instanceof Error ? err.message.slice(0, 200) : String(err) });
      throw new MyVoiceError("meetbot_voice_table", 500, TABLE_ERROR);
    }
    const dict = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
    const o = dict(parsed);
    const voicesRaw = o ? dict(o["voices"]) : null;
    if (!o || o["v"] !== 1 || !voicesRaw) {
      log.error("voice table has an unknown shape", { file: this.file });
      throw new MyVoiceError("meetbot_voice_table", 500, TABLE_ERROR);
    }
    const voices: Record<string, VoiceRecord> = {};
    for (const [userId, raw] of Object.entries(voicesRaw)) {
      const r = dict(raw);
      const slot = r && typeof r["slot"] === "string" ? r["slot"] : "";
      const lang = r ? meetBotVoiceLang(r["lang"]) : null;
      // 一条读不懂的记录同样不能丢：它的槽位可能有主
      if (!r || !SLOT_RE.test(slot) || !lang) {
        log.error("voice table has a record that cannot be read", { file: this.file });
        throw new MyVoiceError("meetbot_voice_table", 500, TABLE_ERROR);
      }
      voices[userId] = {
        slot,
        lang,
        trainedAt: typeof r["trainedAt"] === "number" ? r["trainedAt"] : 0,
        trainingsLeft: typeof r["trainingsLeft"] === "number" ? r["trainingsLeft"] : null,
        sample: r["sample"] === true,
      };
    }
    const slotsLeft: Record<string, number> = {};
    for (const [slot, n] of Object.entries(dict(o["slotsLeft"]) ?? {})) if (SLOT_RE.test(slot) && typeof n === "number" && Number.isFinite(n)) slotsLeft[slot] = Math.max(0, Math.floor(n));
    const last: Record<string, string> = {};
    for (const [userId, slot] of Object.entries(dict(o["last"]) ?? {})) if (typeof slot === "string" && SLOT_RE.test(slot)) last[userId] = slot;
    const missing = Array.isArray(o["missing"]) ? (o["missing"] as unknown[]).filter((s): s is string => typeof s === "string" && SLOT_RE.test(s)) : [];
    const settling: Record<string, number> = {};
    for (const [slot, until] of Object.entries(dict(o["settling"]) ?? {})) if (SLOT_RE.test(slot) && typeof until === "number" && Number.isFinite(until)) settling[slot] = until;
    return { v: 1, voices, slotsLeft, last, missing, settling };
  }

  /** 这个槽位还要等多久才能再收训练（毫秒）。不用等 ⇒ 0。 */
  private settlingFor(table: Pick<VoiceTable, "settling">, slot: string): number {
    return Math.max(0, (table.settling[slot] ?? 0) - this.now());
  }

  private save(t: VoiceTable): void {
    const now = this.now();
    for (const [slot, until] of Object.entries(t.settling)) if (until <= now) delete t.settling[slot];
    const tmp = `${this.file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(t) + "\n", { mode: 0o600, flag: "wx" });
      renameSync(tmp, this.file);
    } catch (err) {
      rmSync(tmp, { force: true });
      throw err;
    }
  }

  /**
   * 这条记录现在作不作数：槽位还在配置里、火山也还认得它才作数。不作数 ⇒ 当没录过（重录会拿到一个新的槽位）。
   * 状态、试听、发起、分槽位四处用的是这同一个判据。
   */
  private usable(rec: VoiceRecord | undefined, table: Pick<VoiceTable, "missing">): rec is VoiceRecord {
    return !!rec && this.pool().includes(rec.slot) && !table.missing.includes(rec.slot);
  }

  private viewOf(rec: VoiceRecord | undefined, table: Pick<VoiceTable, "missing">): MeetBotMyVoiceView {
    if (!this.usable(rec, table)) return { available: this.available(), voice: NONE };
    return {
      available: this.available(),
      voice: { state: "ready", lang: rec.lang, trainedAt: rec.trainedAt, ...(rec.trainingsLeft !== null ? { trainingsLeft: rec.trainingsLeft } : {}), hasSample: rec.sample },
    };
  }

  view(userId: string): MeetBotMyVoiceView {
    if (!this.available()) return { available: false, voice: NONE };
    this.requireUse(userId);
    const table = this.load();
    return this.viewOf(table.voices[userId], table);
  }

  /**
   * 这个人的槽位代号（发起一场时用）。没录过、这台 Studio 不提供、他不能用（`mayUse`）、或者他的槽位已经不在配置里 ⇒ null。
   * 表读不出来 ⇒ null（发起被拒，不替人换成别的音色）。
   * 只在发起时查一次。会议进行中这个人不再能用（owner 换了人），这一场照样用这个音色到结束：一场会议的声音不中途换。
   */
  speakerOf(userId: string): string | null {
    if (!this.available() || !this.deps.mayUse(userId)) return null;
    let table: VoiceTable;
    try {
      table = this.load();
    } catch {
      return null;
    }
    const rec = table.voices[userId];
    return this.usable(rec, table) ? rec.slot : null;
  }

  /** 这个人的试听文件。没有 ⇒ null。他不能用 ⇒ 抛 403。 */
  samplePath(userId: string): string | null {
    if (!this.available()) return null;
    this.requireUse(userId);
    const table = this.load();
    const rec = table.voices[userId];
    if (!this.usable(rec, table) || !rec.sample) return null;
    const file = resolve(this.dir, sampleName(userId));
    return existsSync(file) ? file : null;
  }

  /** 这个人最近 24 小时的训练次数（顺手把过期的丢掉）。 */
  private recentCount(userId: string): number {
    const cutoff = this.now() - DAY_MS;
    const kept = (this.recent.get(userId) ?? []).filter((at) => at > cutoff);
    if (kept.length > 0) this.recent.set(userId, kept);
    else this.recent.delete(userId);
    return kept.length;
  }

  /** 这个人最近一小时的准入次数（顺手把过期的丢掉）。 */
  private admittedCount(userId: string): number {
    const cutoff = this.now() - HOUR_MS;
    const kept = (this.admitted.get(userId) ?? []).filter((at) => at > cutoff);
    if (kept.length > 0) this.admitted.set(userId, kept);
    else this.admitted.delete(userId);
    return kept.length;
  }

  /**
   * 临时目录要是 Studio 自己的：一个真的目录（不是链接）、属主是这个进程、别人进不去。
   * 它在系统的临时区里，名字猜得到：别的本机用户可以抢先建一个同名的目录或链接，把收到的录音换掉或拿走。认不过 ⇒ 这一项不提供（不退回别的地方）。
   */
  private securedStaging(): string {
    const dir = this.deps.stagingDir;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const st = lstatSync(dir);
    const uid = typeof process.getuid === "function" ? process.getuid() : null;
    const reason = st.isSymbolicLink() ? "it is a symbolic link" : !st.isDirectory() ? "it is not a folder" : uid !== null && st.uid !== uid ? `its owner is uid ${st.uid}, this Studio runs as uid ${uid}` : null;
    if (reason) {
      log.error("the staging folder for voice samples cannot be trusted; voice recording is refused", { dir, reason });
      throw new MyVoiceError("meetbot_voice_unavailable", 503, "Voice cloning is not available on this Studio.");
    }
    if (st.mode & 0o077) chmodSync(dir, 0o700);
    return dir;
  }

  /** 这一次准入走完了（训练完、失败、放弃、作废）：名额和槽位放回去，临时文件删掉。重复调没有副作用。 */
  private close(t: Ticket): void {
    if (t.closed) return;
    t.closed = true;
    if (this.tickets.get(t.userId) === t) this.tickets.delete(t.userId);
    rmSync(t.rawPath, { force: true });
    rmSync(`${t.rawPath}.m4a`, { force: true });
  }

  /**
   * 准入：这个人现在能不能交一段样本。能 ⇒ 定下槽位、占一个名额，回上传该写到哪。之后必须调 `train` 或 `abandon`。
   * 不能 ⇒ 抛 `MyVoiceError`（什么都没占，一个字节都不用收）。**这一段没有 await。**
   */
  begin(userId: string): MyVoiceTicket {
    const pool = this.pool();
    if (!this.deps.localKey() || pool.length === 0) throw new MyVoiceError("meetbot_voice_unavailable", 404, "Voice cloning is not available on this Studio.");
    this.requireUse(userId);
    if (!this.userThere(userId)) throw new MyVoiceError("meetbot_voice_gone", 401, "This account no longer exists.");
    if (this.tickets.has(userId)) throw new MyVoiceError("meetbot_voice_busy", 409, BUSY);
    if (this.tickets.size >= MY_VOICE_MAX_TRAININGS) throw new MyVoiceError("meetbot_voice_busy", 429, "Other voices are being created right now. Try again in a minute.");
    if (this.recentCount(userId) >= MY_VOICE_DAILY_TRAININGS) throw new MyVoiceError("meetbot_voice_rate", 429, "You recorded your voice many times today. Try again tomorrow.");
    if (this.admittedCount(userId) >= MY_VOICE_HOURLY_ADMISSIONS) throw new MyVoiceError("meetbot_voice_rate", 429, "Too many recordings were started. Try again in an hour.");
    const staging = this.securedStaging();
    const table = this.load();
    const taken = new Set([...Object.values(table.voices).map((r) => r.slot), ...[...this.tickets.values()].map((t) => t.slot)]);
    // 能分给一个新的人的槽位：没人占、次数没用完、火山认得、没有会议正用着
    const free = (s: string): boolean => !taken.has(s) && table.slotsLeft[s] !== 0 && !table.missing.includes(s) && this.settlingFor(table, s) === 0 && !this.deps.slotInUse?.(s);
    // 上一次往这个槽位的训练火山还没有给明确的答复：等它过去
    const settling = (s: string): MyVoiceError | null => {
      const ms = this.settlingFor(table, s);
      const minutes = Math.ceil(ms / 60_000);
      return ms > 0 ? new MyVoiceError("meetbot_voice_settling", 409, `The speech service has not confirmed your last recording. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`) : null;
    };
    const spent = (): MyVoiceError => new MyVoiceError("meetbot_voice_spent", 409, "This voice cannot be recorded again: all its recordings are used.");
    const mine = table.voices[userId];
    const before = table.last[userId];
    let slot: string;
    if (this.usable(mine, table)) {
      if (mine.trainingsLeft === 0 || table.slotsLeft[mine.slot] === 0) throw spent();
      // 他自己的一场会议正用着这个音色：不重录。重录会当场换掉那场会议接下来说话的声音
      if (this.deps.slotInUse?.(mine.slot)) throw new MyVoiceError("meetbot_voice_in_use", 409, IN_USE_RECORD);
      const wait = settling(mine.slot);
      if (wait) throw wait;
      slot = mine.slot;
    } else if (before && pool.includes(before) && !taken.has(before) && !table.missing.includes(before)) {
      // 回来的人拿回自己上一次的槽位。次数用完了也不换别的：不然反复「录、删、再录」能把所有空槽位用光
      if (table.slotsLeft[before] === 0) throw spent();
      if (this.deps.slotInUse?.(before)) throw new MyVoiceError("meetbot_voice_in_use", 409, IN_USE_RECORD);
      const wait = settling(before);
      if (wait) throw wait;
      slot = before;
    } else {
      // 新的人：先拿没有人用过的，实在没有才拿别人删掉后空出来的
      const reserved = new Set(Object.values(table.last));
      const pick = pool.find((s) => free(s) && !reserved.has(s)) ?? pool.find(free);
      if (!pick) throw new MyVoiceError("meetbot_voice_full", 409, "All voice slots on this Studio are in use. Ask the Studio owner to add one.");
      slot = pick;
    }
    const ticket: Ticket = { userId, slot, rawPath: resolve(staging, `upload-${randomBytes(8).toString("hex")}.raw`), at: this.now(), training: false, closed: false };
    this.tickets.set(userId, ticket);
    this.admitted.set(userId, [...(this.admitted.get(userId) ?? []), ticket.at]);
    return ticket;
  }

  /** 这一次不训练了（上传断了、是空的、超限、到点了）：名额和槽位放回去，收到的字节删掉。**写文件的那一头关掉之后才调。** */
  abandon(ticket: MyVoiceTicket): void {
    this.close(ticket as Ticket);
  }

  /**
   * 用 `ticket.rawPath` 的样本给这个人训练音色。成功 ⇒ 他的记录是 `ready`。再来一次 = 重录（同一个槽位，新的盖掉旧的）。
   * 样本和转码后的那一份在这里删掉（成功和失败都删）。失败抛 `MyVoiceError`。
   * 失败之后旧的音色还在不在：调火山之前失败、或火山明确拒了 ⇒ 还在，原样。火山盖掉了槽位而结果不作数（登录没了、落不了表）⇒ 不在了，他是「没录过」。
   */
  async train(given: MyVoiceTicket, lang: MeetBotVoiceLang, stillSignedIn?: () => boolean): Promise<MeetBotMyVoiceView> {
    const ticket = given as Ticket;
    const { userId, slot, rawPath } = ticket;
    const normalized = `${rawPath}.m4a`;
    // 准入作废了（被清掉，或者过了寿命还没被清）：不训练
    if (ticket.closed || this.tickets.get(userId) !== ticket || this.now() - ticket.at > MY_VOICE_TICKET_MS) {
      this.close(ticket);
      rmSync(rawPath, { force: true });
      throw new MyVoiceError("meetbot_voice_expired", 408, "The upload took too long. Record again.");
    }
    ticket.training = true;
    // 这个人此刻还算不算数：账号还在，而且（调用方给了的话）登录还有效。上传、转码、训练各要几秒到十几秒，中间票可能被收
    const signedIn = (): boolean => (stillSignedIn ? stillSignedIn() : true);
    const signedOut = (): MyVoiceError => new MyVoiceError("meetbot_voice_gone", 401, "Your session has ended. Sign in again.");
    try {
      const apiKey = this.deps.localKey();
      if (!apiKey) throw new MyVoiceError("meetbot_voice_unavailable", 404, "Voice cloning is not available on this Studio.");
      // ── 转码、量时长 ──
      let durationMs: number;
      try {
        ({ durationMs } = await this.deps.normalize(rawPath, normalized, MEETBOT_VOICE_MAX_MS));
      } catch (err) {
        throw new MyVoiceError("meetbot_voice_audio", 400, err instanceof Error && err.message ? err.message.slice(0, 200) : "The recording could not be read.");
      }
      if (durationMs < MEETBOT_VOICE_MIN_MS) {
        throw new MyVoiceError("meetbot_voice_short", 400, `The recording is only ${(durationMs / 1000).toFixed(0)} seconds long. Read the whole text: it takes about 20 seconds.`);
      }
      // 上传和转码的这段时间里账号被删了、或者登录被收了：这段声音不送出去
      if (!this.userThere(userId) || !signedIn()) throw signedOut();
      // 这段时间里他不再能用「我的声音」（owner 换了人）：同样不送出去，不用掉一次训练。他原来的记录不动
      this.requireUse(userId);
      // 这段时间里一场会议用上了这个槽位（同一个人在别处发起的）：不训练，那场会议的声音不能中途换掉
      if (this.deps.slotInUse?.(slot)) throw new MyVoiceError("meetbot_voice_in_use", 409, IN_USE_RECORD);
      // 转码后的那一份先读进来：读不出来 ⇒ 什么都还没动
      let audio: Buffer;
      try {
        audio = readFileSync(normalized);
      } catch {
        throw new MyVoiceError("meetbot_voice_audio", 400, "The recording could not be read.");
      }
      // ── 先把他现在的记录从表里拿下来（从上面的两次确认到这里存完没有 await）。从这里起到结果落表，他是「没录过」 ──
      const held = this.hold(userId, slot);
      // ── 训练 ──（到了这一步就记一次，成功失败都算）
      const t0 = this.now();
      this.recent.set(userId, [...(this.recent.get(userId) ?? []), t0]);
      let trainingsLeft: number | null;
      let demoUrl: string | null;
      try {
        ({ trainingsLeft, demoUrl } = await trainVoice({
          apiKey,
          speaker: slot,
          audio,
          format: "m4a",
          lang,
          text: MEETBOT_VOICE_SCRIPTS[lang],
          ...(this.deps.fetchImpl ? { fetchImpl: this.deps.fetchImpl } : {}),
          ...(this.deps.cloneUrl ? { url: this.deps.cloneUrl } : {}),
        }));
      } catch (err) {
        const e = err instanceof VolcCloneError ? err : new VolcCloneError("upstream", "The speech service could not create the voice. Try again in a moment.");
        log.warn("voice training failed", { by: userId, slot: slotTag(slot), lang, durationMs, failure: e.failure, upstreamCode: e.upstreamCode, ms: this.now() - t0 });
        // 火山明确拒了 ⇒ 槽位里还是原来的声音：拿下来的记录放回去，槽位不用再等。
        // 火山没有明确的答复（超时、断线、5xx）⇒ 不知道槽位被盖了没有，那一发请求也可能过一会儿才把它盖掉：
        // 记录不放回去（放回去就是一条不知道指着哪一版声音的记录），槽位留在「等」的状态里（`hold` 写下的那个时刻）。这一条路不写表
        const here = this.userThere(userId);
        if (e.rejected && here) this.restore(userId, held, slot);
        else this.dropPreview(userId);
        if (e.rejected && !here) this.settled(slot, null);
        if (e.failure === "no_trainings") this.noteSlot(slot, "spent");
        if (e.failure === "no_slot") this.noteSlot(slot, "missing");
        if (!e.rejected) {
          log.warn("voice training got no clear answer; the earlier voice is void and the slot waits", {
            by: userId, slot: slotTag(slot), failure: e.failure, upstreamCode: e.upstreamCode, ms: this.now() - t0, account: here ? "present" : "removed", session: here && signedIn() ? "valid" : "ended", waitMs: MY_VOICE_SETTLE_MS,
          });
          throw new MyVoiceError("meetbot_voice_upstream", 502, "The speech service did not answer. Your voice has to be recorded again. Try again in a few minutes.");
        }
        const status = e.failure === "upstream" ? 502 : e.failure === "unavailable" || e.failure === "no_slot" ? 503 : e.failure === "no_trainings" ? 409 : 422;
        throw new MyVoiceError(`meetbot_voice_${e.failure}`, status, e.message);
      }
      // ── 槽位里现在是这一次的声音。旧的试听说的是上一版：不管下面走哪一条都不留 ──
      this.dropPreview(userId);
      // ── 试听：取不到不算失败，音色已经训练好了。先拿在手里，记录落表之后才写到盘上 ──
      let preview: Buffer | null = null;
      if (demoUrl) {
        try {
          preview = await fetchCloneDemo(demoUrl, this.deps.fetchImpl ? { fetchImpl: this.deps.fetchImpl } : {});
        } catch (err) {
          log.warn("voice preview could not be fetched", { by: userId, slot: slotTag(slot), err: err instanceof Error ? err.message.slice(0, 200) : String(err) });
        }
      }
      // ── 结果作不作数。从这里到存完没有 await ──
      // 训练的这段时间里账号被删了：槽位里已经是他的声音（收不回来），但不给他留记录和试听，槽位照常空着等下一个人盖掉
      if (!this.userThere(userId)) {
        this.settled(slot, trainingsLeft);
        log.warn("voice trained for an account that was removed meanwhile; nothing was recorded", { by: userId, slot: slotTag(slot), trainMs: this.now() - t0, trainingsLeft });
        throw signedOut();
      }
      // 只是登录被收了（账号还在）：**这一次训练出来的音色不作数**。发起这一发请求的票已经不可信（可能是被偷的票，所以才被收），
      // 不能让它在收票之后还给这个账号留下一个能用的音色。拿下来的记录不放回去（它说的是上一版，槽位里已经不是了）：
      // 这个人就停在「没录过」，重新登录后再录一次，拿回的是同一个槽位（`last`）。这里不用再写表：作废就是什么都不写回去
      if (!signedIn()) {
        this.settled(slot, trainingsLeft);
        log.warn("voice trained after the session ended; the result is not used and the earlier voice is void", { by: userId, slot: slotTag(slot), trainMs: this.now() - t0, trainingsLeft });
        throw signedOut();
      }
      // 训练的这段时间里他不再能用（owner 换了人）：结果照常落表。它和他失去资格之前录好的记录一样留着，`mayUse` 说不能用时状态、试听、发起都用不上
      const rec: VoiceRecord = { slot, lang, trainedAt: this.now(), trainingsLeft, sample: false };
      try {
        const fresh = this.load();
        fresh.voices[userId] = rec;
        delete fresh.last[userId];
        delete fresh.settling[slot];
        if (trainingsLeft !== null) fresh.slotsLeft[slot] = trainingsLeft;
        this.save(fresh);
      } catch (err) {
        // 火山那边已经是新的音色，这里却没记上：他停在「没录过」。下一次重录拿回同一个槽位，把记录补齐
        this.settled(slot, trainingsLeft); // 答复是明确的，槽位不用再等（这一次写也可能不成：那就多等几分钟）
        log.error("voice was trained but the record could not be saved", { by: userId, slot: slotTag(slot), err: err instanceof Error ? err.message.slice(0, 200) : String(err) });
        throw new MyVoiceError("meetbot_voice_save", 500, "Your voice was created but could not be saved. Record it again.");
      }
      // ── 记录落了表，才把试听写到盘上 ──
      if (preview) {
        const sampleFile = resolve(this.dir, sampleName(userId));
        try {
          mkdirSync(this.dir, { recursive: true, mode: 0o700 });
          const tmp = `${sampleFile}.${randomBytes(4).toString("hex")}.tmp`;
          writeFileSync(tmp, preview, { mode: 0o600 });
          renameSync(tmp, sampleFile);
          const again = this.load();
          if (again.voices[userId]?.slot !== slot) throw new Error("the record changed while the preview was written");
          again.voices[userId] = { ...rec, sample: true };
          this.save(again);
          rec.sample = true;
        } catch (err) {
          // 表里记的还是「没有试听」：盘上的这一份不留
          this.dropPreview(userId);
          log.warn("voice preview could not be saved", { by: userId, slot: slotTag(slot), err: err instanceof Error ? err.message.slice(0, 200) : String(err) });
        }
      }
      log.info("voice trained", { by: userId, slot: slotTag(slot), lang, durationMs, trainMs: this.now() - t0, trainingsLeft, sample: rec.sample });
      return this.viewOf(rec, { missing: [] });
    } finally {
      this.close(ticket);
      this.gone.delete(userId);
    }
  }

  /**
   * 调火山之前：把这个人现在的记录从表里拿下来，记着这个槽位是他的（`last`），并且写下这个槽位要等到什么时刻（`settling`）。
   * 回拿下来的东西（放回去时用）。火山给了明确的答复之后「等」才被清掉。没有答复 ⇒ 什么都不用写，它已经在等。
   * 存不下来 ⇒ 抛，不训练：火山还没动，原来的音色照旧。
   */
  private hold(userId: string, slot: string): Held {
    try {
      const t = this.load();
      const held: Held = { rec: t.voices[userId] ?? null, last: t.last[userId] ?? null };
      delete t.voices[userId];
      t.last[userId] = slot;
      t.settling[slot] = this.now() + MY_VOICE_SETTLE_MS;
      this.save(t);
      return held;
    } catch (err) {
      if (err instanceof MyVoiceError) throw err;
      log.error("the voice record could not be set aside before training; nothing was sent", { by: userId, slot: slotTag(slot), err: err instanceof Error ? err.message.slice(0, 200) : String(err) });
      throw new MyVoiceError("meetbot_voice_save", 500, "The voice records on this Studio could not be written. Try again in a moment.");
    }
  }

  /** 火山明确拒了，槽位没有被动：把拿下来的记录原样放回去，槽位不用再等。放不回去 ⇒ 他停在「没录过」（过几分钟重录拿回同一个槽位），不抛。 */
  private restore(userId: string, held: Held, slot: string): void {
    try {
      const t = this.load();
      if (held.rec) t.voices[userId] = held.rec;
      if (held.last) t.last[userId] = held.last;
      else delete t.last[userId];
      delete t.settling[slot];
      this.save(t);
    } catch (err) {
      log.error("the earlier voice record could not be put back after a failed training", { by: userId, err: err instanceof Error ? err.message.slice(0, 200) : String(err) });
    }
  }

  /**
   * 火山给了明确的答复，而这一次的结果不落记录（作废、账号没了）：槽位不用再等，顺手记下它还能训练几次。
   * 记不下来不抛：槽位多等几分钟，次数下一次训练火山照样给。
   */
  private settled(slot: string, left: number | null): void {
    try {
      const t = this.load();
      delete t.settling[slot];
      if (left !== null) t.slotsLeft[slot] = left;
      this.save(t);
    } catch (err) {
      log.warn("the state of a voice slot could not be recorded after training", { slot: slotTag(slot), err: err instanceof Error ? err.message.slice(0, 200) : String(err) });
    }
  }

  /** 删掉这个人的试听。删不掉不抛：表里没有记录（或记着「没有试听」）时它本来就不会被放出来，启动时 `harden` 再清一次。 */
  private dropPreview(userId: string): void {
    try {
      rmSync(resolve(this.dir, sampleName(userId)), { force: true });
    } catch (err) {
      log.warn("voice preview could not be deleted", { userId, err: err instanceof Error ? err.message.slice(0, 200) : String(err) });
    }
  }

  /** 火山说这个槽位的次数用完了，或者没有这个槽位：记下来，不再把它分给人。 */
  private noteSlot(slot: string, what: "spent" | "missing"): void {
    try {
      const t = this.load();
      if (what === "spent") {
        t.slotsLeft[slot] = 0;
        for (const rec of Object.values(t.voices)) if (rec.slot === slot) rec.trainingsLeft = 0;
      } else if (!t.missing.includes(slot)) {
        t.missing.push(slot);
      }
      // 不在配置里的槽位不用再记着
      const pool = this.pool();
      t.missing = t.missing.filter((s) => pool.includes(s));
      this.save(t);
      if (what === "missing") log.error("the speech service does not know this voice slot; it is skipped until it leaves the configuration", { slot: slotTag(slot) });
    } catch {
      /* 记不下来：下一次训练火山照样拒 */
    }
  }

  /**
   * 删掉这个人的音色记录和试听，槽位放回去（记着它是他上一次用的）。没有记录 ⇒ 什么都不做。
   * 正在训练时不删（等它完）。**他的槽位正被一场会议用着时不删**：删了槽位就可能分给别人，那场会议接着用的就是别人的声音。
   */
  remove(userId: string): MeetBotMyVoiceView {
    if (this.tickets.has(userId)) throw new MyVoiceError("meetbot_voice_busy", 409, BUSY);
    const t = this.load();
    const rec = t.voices[userId];
    if (rec) {
      if (this.deps.slotInUse?.(rec.slot)) throw new MyVoiceError("meetbot_voice_in_use", 409, "Your voice is in use in a meeting. Remove it after the meeting.");
      delete t.voices[userId];
      t.last[userId] = rec.slot;
      this.save(t);
      log.info("voice removed", { by: userId, slot: slotTag(rec.slot) });
    }
    this.dropPreview(userId);
    return { available: this.available(), voice: NONE };
  }

  /**
   * 账号被删：把他的音色记录、试听、「上一次用的槽位」一起收掉。不抛（删账号不能卡在这里）。
   * 他正在上传或训练 ⇒ 那一次的结果不落表（`train` 落表之前再认一遍账号）。
   * 他的槽位正被一场会议用着 ⇒ 记录照删，槽位在那场会议结束之前不分给别人（`begin` 里的 `slotInUse`）。
   */
  forget(userId: string): void {
    if (this.tickets.has(userId)) this.gone.add(userId);
    try {
      if (existsSync(this.file)) {
        const t = this.load();
        if (t.voices[userId] || t.last[userId]) {
          const slot = t.voices[userId]?.slot ?? t.last[userId] ?? "";
          delete t.voices[userId];
          delete t.last[userId];
          this.save(t);
          log.info("voice of a removed account was dropped", { by: userId, slot: slotTag(slot) });
        }
      }
    } catch (err) {
      log.warn("voice of a removed account was not dropped", { userId, err: err instanceof Error ? err.message.slice(0, 200) : String(err) });
    }
    this.dropPreview(userId);
  }

  /** 启动时收紧权限，清掉上一个进程留下的样本（它在收或在训练时停了）和写了一半的临时文件。 */
  harden(): void {
    try {
      // 临时目录只在它确实是自己的时候才碰（见 `securedStaging`）
      const staging = this.deps.stagingDir;
      const st = existsSync(staging) ? lstatSync(staging) : null;
      if (st && st.isDirectory() && !st.isSymbolicLink() && (typeof process.getuid !== "function" || st.uid === process.getuid())) {
        chmodSync(staging, 0o700);
        for (const name of readdirSync(staging)) if (name.startsWith("upload-")) rmSync(resolve(staging, name), { force: true });
      }
      if (existsSync(this.file)) chmodSync(this.file, 0o600);
      if (existsSync(this.dir)) {
        chmodSync(this.dir, 0o700);
        for (const name of readdirSync(this.dir)) if (name.endsWith(".tmp") || name.startsWith("upload-")) rmSync(resolve(this.dir, name), { force: true });
        // 没有记录指着的试听（上一个进程在训练途中停了、或者当时删不掉）：清掉。表读不出来 ⇒ 这一步不做
        const kept = new Set(Object.entries(this.load().voices).filter(([, rec]) => rec.sample).map(([userId]) => sampleName(userId)));
        for (const name of readdirSync(this.dir)) if (name.endsWith(".wav") && !kept.has(name)) rmSync(resolve(this.dir, name), { force: true });
      }
    } catch (err) {
      log.warn("voice files could not be hardened", { err: err instanceof Error ? err.message.slice(0, 200) : String(err) });
    }
  }
}
