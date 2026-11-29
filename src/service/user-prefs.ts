/**
 * 2026-09-17 · 平台级**每用户偏好**（首用：输入框 `@` 的 Auto-Input 预设列表）。
 *
 * Ethan：「@ 的文本要跟着登录人从而在不同设备之间同步，而不是跟着 space 走」——首版存在设备本地、按 Studio 的 userId 分键，
 * 于是同一个人在 iPhone 上换一个 Space 就换一份、web 与 iPhone 各存各的。**跟人走**的落点只能是平台：分桶键 = `voiceUserKey()`
 * 给的用户键（平台核过的邮箱优先；与语音台账同一把键），同一个人在主站与任意 Space、任意设备看到的是同一份。
 * 租户自报、平台没核过的邮箱只在本租户内一份（A5b-1：否则报 owner 的邮箱就能读写 owner 的预设）。
 *
 * 口径：
 *  - 一份文档 = `{ items, version, updatedAt }`；每次写 `version + 1`。Studio 交 `baseVersion` 做乐观并发：与当前不一致 ⇒ **conflict**
 *    （带当前值回去，由客户端把自己的那一步重新套在最新列表上再交一次），不做「后写的覆盖」；
 *  - 校验在这里一处：条目去首尾空白、去重、去空串，单条 ≤ 2000 字、≤ 200 条（与 shared `auto-input.ts` 同值）；形状不对 ⇒ 400；
 *  - 落盘 `data/user-prefs.json`（临时文件 + rename），重启不丢。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { createLayerLogger } from "../shared/logger.js";

const log = createLayerLogger("user-prefs");

export const AUTO_INPUT_MAX_ITEMS = 200;
export const AUTO_INPUT_MAX_LEN = 2000;

export interface AutoInputDoc {
  items: string[];
  version: number;
  updatedAt: string;
}

interface PrefsFile {
  version: 1;
  users: Record<string, { autoInput?: AutoInputDoc }>;
}

/** 请求体里的列表 → 规整后的列表；不是「字符串数组」这个形状 ⇒ null（调用方回 400）。 */
export function normalizeAutoInputItems(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null;
  const out: string[] = [];
  for (const v of raw) {
    if (typeof v !== "string") return null;
    const t = v.trim();
    if (!t || t.length > AUTO_INPUT_MAX_LEN || out.includes(t)) continue;
    out.push(t);
    if (out.length >= AUTO_INPUT_MAX_ITEMS) break;
  }
  return out;
}

export type AutoInputSetResult = { ok: true; doc: AutoInputDoc } | { ok: false; conflict: true; doc: AutoInputDoc };

export class UserPrefsStore {
  private data: PrefsFile = { version: 1, users: {} };

  constructor(
    private readonly filePath: string,
    private readonly now: () => number = () => Date.now(),
  ) {}

  load(): void {
    try {
      if (!existsSync(this.filePath)) return;
      const raw = JSON.parse(readFileSync(this.filePath, "utf-8")) as Partial<PrefsFile>;
      if (raw && raw.version === 1 && raw.users && typeof raw.users === "object") {
        this.data = { version: 1, users: {} };
        for (const [key, entry] of Object.entries(raw.users)) {
          const ai = entry?.autoInput;
          if (!ai || typeof ai !== "object") continue;
          const items = normalizeAutoInputItems(ai.items) ?? [];
          const version = Number.isInteger(ai.version) && ai.version >= 0 ? ai.version : 0;
          this.data.users[key] = { autoInput: { items, version, updatedAt: typeof ai.updatedAt === "string" ? ai.updatedAt : new Date(this.now()).toISOString() } };
        }
      }
    } catch (err) {
      log.warn({ file: this.filePath, err: err instanceof Error ? err.message : String(err) }, "user prefs file unreadable — starting empty");
    }
  }

  private persist(): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data), "utf-8");
    renameSync(tmp, this.filePath);
  }

  /** 没存过 ⇒ 空列表、version 0（客户端第一次写交 baseVersion 0）。 */
  getAutoInput(userKey: string): AutoInputDoc {
    const doc = this.data.users[userKey]?.autoInput;
    return doc ? { items: [...doc.items], version: doc.version, updatedAt: doc.updatedAt } : { items: [], version: 0, updatedAt: "" };
  }

  /**
   * 整份替换。`baseVersion` 给了就核对：不等于当前 ⇒ conflict（不写、把当前值带回去）；不给 ⇒ 无条件覆盖（老客户端 / 运维）。
   * 内容与当前逐条相同 ⇒ 不推 version（幂等重试不会把别人的 baseVersion 顶飞）。
   */
  setAutoInput(userKey: string, items: string[], baseVersion?: number): AutoInputSetResult {
    const current = this.getAutoInput(userKey);
    if (baseVersion !== undefined && baseVersion !== current.version) return { ok: false, conflict: true, doc: current };
    const same = current.items.length === items.length && current.items.every((v, i) => v === items[i]);
    if (same && current.version > 0) return { ok: true, doc: current };
    const doc: AutoInputDoc = { items: [...items], version: current.version + 1, updatedAt: new Date(this.now()).toISOString() };
    this.data.users[userKey] = { ...(this.data.users[userKey] ?? {}), autoInput: doc };
    this.persist();
    return { ok: true, doc: { ...doc, items: [...doc.items] } };
  }

  size(): number {
    return Object.keys(this.data.users).length;
  }
}
