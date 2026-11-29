/**
 * HTML 面板的 host 一侧（T351 · research/html-render-and-teams-join-plan-2026-11-16.md §A / §C3）。
 *
 * 一张面板 = 一份记录 + 每个版本一个 HTML 文件 + 一个绘制会话：
 *   `<root>/<房间目录>/<面板 id>/panel.json`   记录
 *   `<root>/<房间目录>/<面板 id>/v<n>.html`    第 n 版（写下后不再改）
 *   `<root>/<房间目录>/<面板 id>/a<n>.bin`     第 n 份素材（图片原文）
 *
 * 规则：
 *   - `draw` 立刻返回（主对话不等画完）。不带 id = 新面板，带 id = 调整。
 *   - 同一张面板同时只画一个更新。画的时候来的新指令合并成一条等着，上一条画完再画它。
 *   - 聊天端：每个版本在聊天里是一条消息（`meta.panel`）。开画时落 `drawing`，画完原地改成 `ready`，失败改成 `failed`。
 *     调整已有的面板 ⇒ 新版本、新消息，旧消息留着旧版本。
 *   - 会议端（`chatBlock: false`）：不落消息，结果经 `onSettled` 交回调用方。
 *   - 绘制会话的连续性：记录里存 CLI 会话 id 与当时的账号。同一个账号、7 天之内 ⇒ `--resume`。换了账号、过了 7 天、续不上
 *     ⇒ 带着上一版 HTML 另起会话。所以面板 id 一直可用，主对话不用管会话过没过期。
 *   - 重启：在画的那一版丢了（绘制会话是 host 的子任务，不跨重启）。`reconcileOnBoot` 把它标成 `failed`，聊天里的块跟着改。
 *
 * 这里不认人、不认轮：谁能调、落在哪间房由入口（`panel/routes.ts`）定。
 */
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import {
  PANEL_ASSETS_MAX,
  PANEL_BRIEF_MAX_CHARS,
  PANEL_VERSION_MAX,
  isPanelId,
  isPanelVersion,
  normalizePanelTitle,
  panelMessageText,
  type PanelMeta,
  type PanelState,
} from "@genkiai-studio/shared/panel";
import { createLogger } from "../log.js";
import type { TenantCtx } from "../engine/exec.js";
import type { UnitFs } from "../units/fs.js";
import { DrawRunError, type DrawRunner } from "./draw-session.js";
import { PANEL_HTML_MAX_BYTES, PANEL_RAW_HTML_MAX_CHARS, expandedPanelBytes, extractPanelHtml, panelAssetDataUrlBytes, panelAssetsToPlaceholders, resolvePanelAssets, sanitizePanelHtml, sniffImageMime } from "./html.js";
import { PANEL_SYSTEM_PROMPT, panelDrawPrompt, previousPageForPrompt, type PanelSurface } from "./prompt.js";

const log = createLogger("panel");

/** 绘制会话最长续接多久。过了就带着上一版 HTML 另起会话。 */
export const PANEL_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** 一份素材的上限。 */
export const PANEL_ASSET_MAX_BYTES = 1_500_000;
/** 整台 Studio 同时在画的上限。多出来的排队（块一直是 drawing）。 */
export const PANEL_DRAW_CONCURRENCY = 3;
export const PANEL_RESTART_ERROR = "Studio restarted while this page was being drawn. Ask for it again.";

export interface PanelAssetRecord {
  name: string;
  mime: string;
  bytes: number;
}

export interface PanelRecord {
  v: 1;
  id: string;
  room: string;
  title: string;
  surface: PanelSurface;
  lang: string;
  /** 已分配的最新版本号（在画的也算）。 */
  version: number;
  /** 最新一份画好的版本。0 = 还没有。 */
  readyVersion: number;
  /** 最新版本的状态。 */
  state: PanelState;
  error?: string;
  /** 在画的那一版在聊天里的块（重启后据它把块改成 failed）。会议端没有。 */
  block?: { messageId: string; version: number } | null;
  session?: { id: string; account: string | null; at: number } | null;
  assets: PanelAssetRecord[];
  createdBy: string | null;
  createdAt: number;
  updatedAt: number;
}

/** 一间房怎么跑绘制会话、块消息署谁的名。 */
export interface PanelRoom {
  ctx: TenantCtx;
  cwd: string | null;
}

export interface PanelSettled {
  ok: boolean;
  id: string;
  version: number;
  error?: string;
}

export interface PanelDrawRequest {
  room: string;
  /** 调整哪一张；不给 = 新面板。 */
  id?: string | null;
  brief: string;
  title?: string | null;
  surface: PanelSurface;
  lang: string;
  by: string | null;
  /** 席位点名的图片路径（由 `deps.readAsset` 读）。 */
  assets?: readonly string[];
  /** 聊天端 true（落块消息）；会议端 false。 */
  chatBlock: boolean;
  /** 这条指令所在的那一次绘制收尾时调（合并进别的指令的也调）。 */
  onSettled?: (r: PanelSettled) => void;
}

export type PanelDrawAck =
  | { ok: true; id: string; version: number; state: "drawing"; queued: boolean }
  | { ok: false; status: number; code: string; message: string };

export interface PanelStatus {
  id: string;
  title: string;
  state: PanelState;
  version: number;
  readyVersion: number;
  queued: boolean;
  error?: string;
}

export interface PanelManagerDeps {
  /** `<dataDir>/panels` */
  root: string;
  fs: UnitFs;
  runDraw: DrawRunner;
  portTag: number;
  roomOf(room: string): PanelRoom | null;
  /** 落一条块消息，返回消息 id。 */
  postBlock(room: string, text: string, meta: PanelMeta): string;
  /** 原地更新块消息的正文与 `meta.panel`。消息不在了（房间清空）⇒ 静默。 */
  updateBlock(room: string, messageId: string, text: string, meta: PanelMeta): void;
  activeAccountId(): string | null;
  /** 把席位点名的路径读成字节。读不了 ⇒ 抛（消息给席位看）。 */
  readAsset?(room: string, path: string): Promise<{ name: string; bytes: Uint8Array }>;
  now?: () => number;
}

interface Instruction {
  brief: string;
  title: string | null;
  surface: PanelSurface;
  lang: string;
  by: string | null;
  chatBlock: boolean;
  onSettled: Array<(r: PanelSettled) => void>;
}

interface Job {
  pending: Instruction | null;
  /** 房间被删了：结果不落盘、不发消息。 */
  cancelled: boolean;
}

const refusal = (status: number, code: string, message: string): PanelDrawAck => ({ ok: false, status, code, message });
/** 画的时候来的几条指令并成一条时，中间的连接词。 */
const MERGE_JOINER = "\n\nThen also:\n";

/** 房间 ⇒ 目录名。项目 id 与 `staff:<id>` 之外的写法一律不认。 */
export function panelRoomDir(room: string): string | null {
  if (/^staff:[A-Za-z0-9_-]{1,80}$/.test(room)) return `staff__${room.slice("staff:".length)}`;
  if (/^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$/.test(room) && !room.includes("..") && !room.startsWith("staff__")) return room;
  return null;
}

function newPanelId(): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  let s = "";
  for (const b of randomBytes(12)) s += alphabet[b % alphabet.length];
  return `hp_${s}`;
}

function failureText(err: unknown): string {
  const m = err instanceof Error ? err.message : String(err);
  return m.length > 300 ? `${m.slice(0, 299)}…` : m;
}

export class PanelManager {
  private readonly jobs = new Map<string, Job>();
  private readonly chains = new Map<string, Promise<unknown>>();
  private running = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(private readonly deps: PanelManagerDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private key(room: string, id: string): string {
    return `${room}\n${id}`;
  }

  private dirOf(room: string, id: string): string | null {
    const roomDir = panelRoomDir(room);
    return roomDir && isPanelId(id) ? join(this.deps.root, roomDir, id) : null;
  }

  /** 同一张面板上的操作排成一条链（读记录、读素材都有等待，两条 draw 不能交错着改同一份记录）。 */
  private serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => undefined);
    this.chains.set(key, tail);
    void tail.then(() => {
      if (this.chains.get(key) === tail) this.chains.delete(key);
    });
    return next;
  }

  private async load(room: string, id: string): Promise<PanelRecord | null> {
    const dir = this.dirOf(room, id);
    if (!dir) return null;
    let raw: string;
    try {
      raw = await this.deps.fs.readFile(join(dir, "panel.json"), "utf-8");
    } catch {
      return null;
    }
    try {
      const r = JSON.parse(raw) as PanelRecord;
      return r && r.v === 1 && r.id === id && r.room === room && Array.isArray(r.assets) ? r : null;
    } catch {
      return null;
    }
  }

  private async save(record: PanelRecord): Promise<void> {
    const dir = this.dirOf(record.room, record.id);
    if (!dir) throw new Error("bad panel location");
    record.updatedAt = this.now();
    await this.deps.fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const tmp = join(dir, `panel.json.${process.pid}.tmp`);
    await this.deps.fs.writeFile(tmp, JSON.stringify(record), { mode: 0o600 });
    await this.deps.fs.rename(tmp, join(dir, "panel.json"));
  }

  private metaOf(record: PanelRecord, version: number, state: PanelState, error?: string): PanelMeta {
    const orientation = record.surface.kind === "chat" ? record.surface.orientation : "landscape";
    return { id: record.id, version, state, title: record.title, orientation, ...(error ? { error } : {}) };
  }

  private blockText(record: PanelRecord, version: number, state: PanelState, error?: string): string {
    const base = panelMessageText(record.id, version, record.title);
    return state === "failed" ? `${base} (drawing failed${error ? `: ${error}` : ""})` : base;
  }

  /**
   * 画一张新面板，或调整一张已有的。立刻返回：`queued: true` = 这张面板正在画，这条指令合并进等着的那一条。
   */
  async draw(req: PanelDrawRequest): Promise<PanelDrawAck> {
    const brief = typeof req.brief === "string" ? req.brief.trim() : "";
    if (!brief) return refusal(400, "panel_brief_empty", "The brief is empty. Say what the page must show.");
    if (brief.length > PANEL_BRIEF_MAX_CHARS) return refusal(400, "panel_brief_too_long", `The brief is longer than ${PANEL_BRIEF_MAX_CHARS} characters. Shorten it.`);
    if (!panelRoomDir(req.room) || !this.deps.roomOf(req.room)) return refusal(404, "no_room", "This room does not exist.");
    if (req.id != null && !isPanelId(req.id)) return refusal(400, "panel_bad_id", "The panel id is not valid. Use the id a previous draw returned, or leave it out for a new panel.");
    const id = req.id ?? newPanelId();
    return this.serial(this.key(req.room, id), () => this.drawLocked(req, id, brief));
  }

  private async drawLocked(req: PanelDrawRequest, id: string, brief: string): Promise<PanelDrawAck> {
    const now = this.now();
    let record: PanelRecord;
    if (req.id != null) {
      const found = await this.load(req.room, id);
      if (!found) return refusal(404, "panel_not_found", `Panel ${id} does not exist in this room. Leave --id out to draw a new panel.`);
      record = found;
    } else {
      record = {
        v: 1,
        id,
        room: req.room,
        title: normalizePanelTitle(req.title),
        surface: req.surface,
        lang: req.lang,
        version: 0,
        readyVersion: 0,
        state: "drawing",
        block: null,
        session: null,
        assets: [],
        createdBy: req.by,
        createdAt: now,
        updatedAt: now,
      };
    }
    if (record.version >= PANEL_VERSION_MAX) return refusal(409, "panel_version_limit", `Panel ${id} reached ${PANEL_VERSION_MAX} versions. Draw a new panel.`);
    // 这张面板正在画、已经有指令等着：新的这一条要并进去。并不下（合起来超过说明的上限）就明确拒掉，不悄悄截断（review#60）。
    // 在读素材之前判：被拒的调用什么都不留。
    const waiting = this.jobs.get(this.key(req.room, id))?.pending ?? null;
    if (waiting && waiting.brief.length + MERGE_JOINER.length + brief.length > PANEL_BRIEF_MAX_CHARS) {
      return refusal(409, "panel_queue_full", "Instructions are already waiting for this panel, and this one does not fit with them. Wait until the current drawing is done (genkiai-panel status), then send it again.");
    }

    // 素材先读进来（读不了就整条拒，什么都还没落）
    const paths = [...(req.assets ?? [])].filter((p) => typeof p === "string" && p.trim());
    if (paths.length > 0) {
      if (!this.deps.readAsset) return refusal(400, "panel_assets_unavailable", "Image assets are not available here.");
      if (record.assets.length + paths.length > PANEL_ASSETS_MAX) return refusal(400, "panel_too_many_assets", `A panel holds at most ${PANEL_ASSETS_MAX} image assets (this one has ${record.assets.length}).`);
      const dir = this.dirOf(record.room, record.id)!;
      const loaded: Array<{ rec: PanelAssetRecord; bytes: Uint8Array }> = [];
      for (const path of paths) {
        let got: { name: string; bytes: Uint8Array };
        try {
          got = await this.deps.readAsset(record.room, path.trim());
        } catch (err) {
          return refusal(400, "panel_asset_unreadable", `Asset ${path}: ${failureText(err)}`);
        }
        if (got.bytes.byteLength > PANEL_ASSET_MAX_BYTES) return refusal(400, "panel_asset_too_large", `Asset ${path} is larger than ${Math.round(PANEL_ASSET_MAX_BYTES / 1000)} KB. Give a smaller image.`);
        const mime = sniffImageMime(got.bytes);
        if (!mime) return refusal(400, "panel_asset_not_image", `Asset ${path} is not a PNG, JPEG, GIF or WebP image.`);
        loaded.push({ rec: { name: got.name.slice(0, 120), mime, bytes: got.bytes.byteLength }, bytes: got.bytes });
      }
      await this.deps.fs.mkdir(dir, { recursive: true, mode: 0o700 });
      for (const a of loaded) {
        record.assets.push(a.rec);
        await this.deps.fs.writeFile(join(dir, `a${record.assets.length}.bin`), a.bytes, { mode: 0o600 });
      }
      await this.save(record);
    }

    const instruction: Instruction = {
      brief,
      title: req.title != null && String(req.title).trim() ? normalizePanelTitle(req.title) : null,
      surface: req.surface,
      lang: req.lang,
      by: req.by,
      chatBlock: req.chatBlock,
      onSettled: req.onSettled ? [req.onSettled] : [],
    };
    const key = this.key(record.room, record.id);
    const job = this.jobs.get(key);
    if (job) {
      // 正在画：合并进等着的那一条（后来的版式 / 语言 / 标题盖前面的，说明按先后接在一起）
      const p = job.pending;
      job.pending = p
        ? {
            brief: `${p.brief}${MERGE_JOINER}${instruction.brief}`,
            title: instruction.title ?? p.title,
            surface: instruction.surface,
            lang: instruction.lang,
            by: instruction.by,
            chatBlock: p.chatBlock || instruction.chatBlock,
            onSettled: [...p.onSettled, ...instruction.onSettled],
          }
        : instruction;
      log.info("panel instruction queued behind the running draw", { room: record.room, id: record.id, chars: brief.length });
      return { ok: true, id: record.id, version: record.version + 1, state: "drawing", queued: true };
    }
    const started = await this.start(record, instruction);
    return { ok: true, id: record.id, version: started, state: "drawing", queued: false };
  }

  /** 开画：分配版本、落块、存记录，然后在后台跑。返回这一版的版本号。 */
  private async start(record: PanelRecord, ins: Instruction): Promise<number> {
    const key = this.key(record.room, record.id);
    const job: Job = { pending: null, cancelled: false };
    this.jobs.set(key, job);
    const version = record.version + 1;
    record.version = version;
    record.state = "drawing";
    delete record.error;
    if (ins.title) record.title = ins.title;
    record.surface = ins.surface;
    record.lang = ins.lang;
    record.block = null;
    try {
      if (ins.chatBlock) {
        const messageId = this.deps.postBlock(record.room, this.blockText(record, version, "drawing"), this.metaOf(record, version, "drawing"));
        record.block = { messageId, version };
      }
      await this.save(record);
    } catch (err) {
      this.jobs.delete(key);
      throw err;
    }
    log.info("panel draw started", { room: record.room, id: record.id, version, adjust: record.readyVersion > 0, surface: record.surface.kind, by: ins.by });
    void this.run(record, ins, job, version);
    return version;
  }

  private async acquire(): Promise<void> {
    if (this.running < PANEL_DRAW_CONCURRENCY) {
      this.running++;
      return;
    }
    await new Promise<void>((r) => this.waiting.push(r));
  }

  private release(): void {
    const next = this.waiting.shift();
    if (next) next();
    else this.running--;
  }

  private async assetDataUrls(record: PanelRecord): Promise<string[]> {
    const dir = this.dirOf(record.room, record.id)!;
    const out: string[] = [];
    for (let i = 0; i < record.assets.length; i++) {
      const a = record.assets[i]!;
      try {
        const bytes = await this.deps.fs.readFile(join(dir, `a${i + 1}.bin`));
        out.push(`data:${a.mime};base64,${bytes.toString("base64")}`);
      } catch {
        out.push("");
      }
    }
    return out;
  }

  /**
   * 跑一次绘制会话，写下这一版的文件。不碰记录（记录在 `run` 的收尾段里、在这张面板的串行链上改）。
   * 抛 = 这一版失败。
   */
  private async drawOnce(record: PanelRecord, ins: Instruction, job: Job, version: number): Promise<{ sessionId: string | null; account: string | null; resumed: boolean; removed: string[] }> {
    const room = this.deps.roomOf(record.room);
    if (!room) throw new Error("this room no longer exists");
    const adjust = record.readyVersion > 0;
    const account = this.deps.activeAccountId();
    const s = record.session;
    const resumeId = adjust && s && s.id && s.account === account && this.now() - s.at < PANEL_SESSION_TTL_MS ? s.id : null;
    const dir = this.dirOf(record.room, record.id)!;
    const previous = async (): Promise<string | null> => {
      if (!adjust) return null;
      try {
        return previousPageForPrompt(panelAssetsToPlaceholders(await this.deps.fs.readFile(join(dir, `v${record.readyVersion}.html`), "utf-8")));
      } catch {
        return null;
      }
    };
    const promptFor = (previousHtml: string | null): string =>
      panelDrawPrompt({ surface: ins.surface, lang: ins.lang, title: record.title, brief: ins.brief, assets: record.assets, adjust, previousHtml });
    const call = (resume: string | null, prompt: string) =>
      this.deps.runDraw({ ctx: room.ctx, cwd: room.cwd, systemPrompt: PANEL_SYSTEM_PROMPT, prompt, resumeSessionId: resume, portTag: this.deps.portTag });
    let result;
    let resumed = false;
    if (resumeId) {
      try {
        result = await call(resumeId, promptFor(null));
        resumed = true;
      } catch (err) {
        if (!(err instanceof DrawRunError) || !err.resumeFailed) throw err;
        // 续不上（会话文件不在了 / 换了机器）：带着上一版另起一个会话
        log.info("panel session could not be resumed; starting a new one", { room: record.room, id: record.id, version, reason: failureText(err) });
        result = await call(null, promptFor(await previous()));
      }
    } else {
      result = await call(null, promptFor(await previous()));
    }
    if (job.cancelled) throw new Error("this room no longer exists");
    const raw = extractPanelHtml(result.text);
    if (!raw) throw new Error("the drawing session did not return an HTML page");
    if (raw.length > PANEL_RAW_HTML_MAX_CHARS) throw new Error("the page is too large");
    const fixedSize = ins.surface.kind === "canvas" ? { width: ins.surface.width, height: ins.surface.height } : undefined;
    const doc = sanitizePanelHtml(raw, { title: record.title, lang: ins.lang, assetCount: record.assets.length, ...(fixedSize ? { fixedSize } : {}) });
    // 上限按「素材换进去之后」的大小算：存下来的页面里素材只是占位，同一份素材被引用很多次时展开后会大很多
    if (this.expandedBytes(doc.html, record) > PANEL_HTML_MAX_BYTES) throw new Error("the page is too large (it uses its image assets too many times)");
    const file = join(dir, `v${version}.html`);
    const tmp = `${file}.${process.pid}.tmp`;
    await this.deps.fs.writeFile(tmp, doc.html, { mode: 0o600 });
    await this.deps.fs.rename(tmp, file);
    return { sessionId: result.sessionId, account, resumed, removed: doc.removed };
  }

  private settle(callbacks: readonly ((r: PanelSettled) => void)[], r: PanelSettled): void {
    for (const cb of callbacks) {
      try {
        cb(r);
      } catch (err) {
        log.warn("panel settle callback threw", { id: r.id, err: failureText(err) });
      }
    }
  }

  private async run(started: PanelRecord, ins: Instruction, job: Job, version: number): Promise<void> {
    const key = this.key(started.room, started.id);
    const startedAt = this.now();
    let failure: string | null = null;
    let drawn: { sessionId: string | null; account: string | null; resumed: boolean; removed: string[] } | null = null;
    await this.acquire();
    try {
      drawn = await this.drawOnce(started, ins, job, version);
    } catch (err) {
      failure = failureText(err);
    } finally {
      this.release();
    }
    // 收尾在这张面板的串行链上做：画的这段时间里别的 draw 可能给记录加了素材、往 `job.pending` 里并了指令。
    // 所以这里重读记录再改，并且「取走等着的指令 → 摘掉这个 job → 开下一版」是一段不被打断的操作。
    await this.serial(key, async () => {
      if (job.cancelled) {
        if (this.jobs.get(key) === job) this.jobs.delete(key);
        this.settle(ins.onSettled, { ok: false, id: started.id, version, error: "this room no longer exists" });
        return;
      }
      const record = (await this.load(started.room, started.id)) ?? started;
      const block = record.block ?? null;
      record.block = null;
      if (drawn) {
        record.readyVersion = Math.max(record.readyVersion, version);
        record.state = "ready";
        delete record.error;
        record.session = drawn.sessionId ? { id: drawn.sessionId, account: drawn.account, at: this.now() } : null;
      } else {
        record.state = "failed";
        record.error = failure ?? "drawing failed";
      }
      try {
        await this.save(record);
      } catch (err) {
        log.warn("panel record could not be saved", { room: record.room, id: record.id, version, err: failureText(err) });
      }
      if (block && block.version === version) {
        const state: PanelState = drawn ? "ready" : "failed";
        try {
          this.deps.updateBlock(record.room, block.messageId, this.blockText(record, version, state, failure ?? undefined), this.metaOf(record, version, state, failure ?? undefined));
        } catch (err) {
          log.warn("panel block could not be updated", { room: record.room, id: record.id, version, err: failureText(err) });
        }
      }
      log.info(drawn ? "panel draw done" : "panel draw failed", {
        room: record.room,
        id: record.id,
        version,
        ms: this.now() - startedAt,
        ...(drawn ? { resumed: drawn.resumed } : { error: failure }),
        ...(drawn && drawn.removed.length ? { removed: drawn.removed.join(",") } : {}),
      });
      this.settle(ins.onSettled, { ok: !!drawn, id: record.id, version, ...(drawn ? {} : { error: failure ?? "drawing failed" }) });
      // 画的时候来的指令：接着画下一版
      const pending = job.pending;
      job.pending = null;
      if (this.jobs.get(key) === job) this.jobs.delete(key);
      if (!pending) return;
      try {
        if (record.version >= PANEL_VERSION_MAX) throw new Error(`panel reached ${PANEL_VERSION_MAX} versions`);
        await this.start(record, pending);
      } catch (err) {
        const error = failureText(err);
        log.warn("queued panel instruction could not start", { room: record.room, id: record.id, err: error });
        this.settle(pending.onSettled, { ok: false, id: record.id, version: record.version + 1, error });
      }
    });
  }

  /** `genkiai-panel status`。面板不在这间房 ⇒ null。 */
  async status(room: string, id: string): Promise<PanelStatus | null> {
    const record = await this.load(room, id);
    if (!record) return null;
    const job = this.jobs.get(this.key(room, id));
    return {
      id: record.id,
      title: record.title,
      state: record.state,
      version: record.version,
      readyVersion: record.readyVersion,
      queued: !!job?.pending,
      ...(record.error ? { error: record.error } : {}),
    };
  }

  /** 一个版本的页面（素材已经换成 `data:` 地址）。没有这一版 ⇒ null。 */
  async readPage(room: string, id: string, version: number): Promise<string | null> {
    const dir = this.dirOf(room, id);
    if (!dir || !isPanelVersion(version)) return null;
    const record = await this.load(room, id);
    if (!record || version > record.readyVersion) return null;
    let html: string;
    try {
      html = await this.deps.fs.readFile(join(dir, `v${version}.html`), "utf-8");
    } catch {
      return null;
    }
    if (record.assets.length === 0) return html;
    // 展开之前先算大小（不分配）：超过上限的页面不给（画的时候已经拦过一次，这里再守一道 —— 盘上的文件可能是这道闸之前写的）
    const bytes = this.expandedBytes(html, record);
    if (bytes > PANEL_HTML_MAX_BYTES) {
      log.warn("panel page refused: too large after expanding its assets", { room, id, version, bytes, limit: PANEL_HTML_MAX_BYTES });
      return null;
    }
    return resolvePanelAssets(html, await this.assetDataUrls(record));
  }

  private expandedBytes(html: string, record: PanelRecord): number {
    return expandedPanelBytes(html, record.assets.map((a) => panelAssetDataUrlBytes(a.mime, a.bytes)));
  }

  /**
   * 「按本屏重画」：同一张面板、同样的内容，换成这一端的版式，出一个新版本、一条新消息。不经过主对话。
   * 最新一版已经是这个版式 ⇒ `same: true`，什么都不做。
   */
  async redraw(room: string, id: string, surface: Extract<PanelSurface, { kind: "chat" }>, by: string | null): Promise<PanelDrawAck | { ok: true; same: true; id: string; version: number }> {
    const record = await this.load(room, id);
    if (!record || record.readyVersion === 0) return refusal(404, "panel_not_found", "This panel has no drawn page yet.");
    const busy = this.jobs.has(this.key(room, id));
    if (!busy && record.state === "ready" && record.surface.kind === "chat" && record.surface.orientation === surface.orientation) {
      return { ok: true, same: true, id, version: record.readyVersion };
    }
    const brief =
      surface.orientation === "portrait"
        ? "Draw the same page again for a phone in portrait. Keep every piece of content and the wording. Change only the layout so that it reads well on that screen."
        : "Draw the same page again for a browser in landscape. Keep every piece of content and the wording. Change only the layout so that it reads well on that screen.";
    return this.draw({ room, id, brief, surface, lang: record.lang, by, chatBlock: true });
  }

  /** 启动时：上一个进程在画的那一版丢了，标成 failed，聊天里的块跟着改。 */
  async reconcileOnBoot(): Promise<{ failed: number }> {
    let failed = 0;
    let rooms: string[];
    try {
      rooms = (await this.deps.fs.readdir(this.deps.root)).map((d) => d.name);
    } catch {
      return { failed };
    }
    for (const roomDir of rooms) {
      let ids: string[];
      try {
        ids = (await this.deps.fs.readdir(join(this.deps.root, roomDir))).map((d) => d.name).filter(isPanelId);
      } catch {
        continue;
      }
      for (const id of ids) {
        let record: PanelRecord | null = null;
        try {
          record = JSON.parse(await this.deps.fs.readFile(join(this.deps.root, roomDir, id, "panel.json"), "utf-8")) as PanelRecord;
        } catch {
          continue;
        }
        if (!record || record.v !== 1 || record.id !== id || panelRoomDir(record.room) !== roomDir || record.state !== "drawing") continue;
        const block = record.block ?? null;
        record.state = "failed";
        record.error = PANEL_RESTART_ERROR;
        record.block = null;
        try {
          await this.save(record);
          if (block) this.deps.updateBlock(record.room, block.messageId, this.blockText(record, block.version, "failed", PANEL_RESTART_ERROR), this.metaOf(record, block.version, "failed", PANEL_RESTART_ERROR));
          failed++;
        } catch (err) {
          log.warn("panel boot reconcile failed for one panel", { room: record.room, id, err: failureText(err) });
        }
      }
    }
    if (failed) log.info("panels left drawing by the previous process were marked failed", { failed });
    return { failed };
  }

  /** 房间删了：面板目录整个删掉，在画的作废。 */
  async removeRoom(room: string): Promise<void> {
    const roomDir = panelRoomDir(room);
    if (!roomDir) return;
    for (const [key, job] of this.jobs) {
      if (key.startsWith(`${room}\n`)) {
        job.cancelled = true;
        job.pending = null;
      }
    }
    await this.deps.fs.rm(join(this.deps.root, roomDir), { recursive: true, force: true }).catch((err: unknown) => {
      log.warn("panel directory could not be removed", { room, err: failureText(err) });
    });
  }
}
