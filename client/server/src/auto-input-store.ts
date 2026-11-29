/**
 * 2026-09-17 · **Auto-Input 预设列表的存储面**（Ethan：「@ 的文本要跟着登录人从而在不同设备之间同步，而不是跟着 space 走」）。
 *
 * 首版把列表存在设备本地、按 Studio 的 userId 分键 —— 于是 iPhone 上换一个 Space 就换一份、web 与 iPhone 各存各的。
 * 现在：
 *   · **有平台通道**（主站回环 / 租户经 relay）⇒ 列表存在平台 `/user/autoinput`，分桶键 = 语音委托凭据的用户键（邮箱优先）
 *     ⇒ 同一个人在主站与任意 Space、任意设备看到的是同一份；
 *   · 老平台 / 老 relay 没这条路（404 `autoinput_unsupported`）或这台 Studio 根本没有平台通道 ⇒ 回落本机 kv（`autoInput.<userId>`），
 *     至少同一 Studio 的各设备同步；
 *   · 平台**不可达**（503）不回落：读失败由客户端拿本机缓存只读显示，写失败明说 —— 别把「读不到」当成「空列表」写回去覆盖存过的。
 * 校验与平台同一份口径：去首尾空白、去重、去空串，单条 ≤ 2000 字、≤ 200 条。
 */
import { VoicePlatformError, type VoicePlatformClient, type VoicePlatformUser } from "./voice/platform.js";

export const AUTO_INPUT_MAX_ITEMS = 200;
export const AUTO_INPUT_MAX_LEN = 2000;

export interface AutoInputDoc {
  items: string[];
  version: number;
  /** 这份列表存在哪：平台（跨 Space）/ 本机 kv（只在这台 Studio 内同步） */
  scope: "platform" | "studio";
}

export type AutoInputSetResult = { ok: true; doc: AutoInputDoc } | { ok: false; conflict: true; doc: AutoInputDoc };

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

export interface AutoInputStoreDeps {
  platform: VoicePlatformClient | null;
  kvGet: (key: string) => string | null | undefined;
  kvSet: (key: string, value: string) => void;
}

export const AUTO_INPUT_KV_PREFIX = "autoInput.";

export class AutoInputStore {
  /** 平台这条路在这台 Studio 上探出过 404 ⇒ 之后直接走本机（探针周期不重试：平台 / relay 升级后 Studio 也会跟着重启）。 */
  private platformUnsupported = false;

  constructor(private readonly deps: AutoInputStoreDeps) {}

  private localGet(userId: string): { items: string[]; version: number } {
    const raw = this.deps.kvGet(`${AUTO_INPUT_KV_PREFIX}${userId}`);
    if (!raw) return { items: [], version: 0 };
    try {
      const parsed = JSON.parse(raw) as { items?: unknown; version?: unknown };
      return { items: normalizeAutoInputItems(parsed.items) ?? [], version: typeof parsed.version === "number" && Number.isInteger(parsed.version) ? parsed.version : 0 };
    } catch {
      return { items: [], version: 0 };
    }
  }

  private localSet(userId: string, items: string[], baseVersion?: number): AutoInputSetResult {
    const current = this.localGet(userId);
    if (baseVersion !== undefined && baseVersion !== current.version) return { ok: false, conflict: true, doc: { ...current, scope: "studio" } };
    const doc = { items, version: current.version + 1 };
    this.deps.kvSet(`${AUTO_INPUT_KV_PREFIX}${userId}`, JSON.stringify(doc));
    return { ok: true, doc: { ...doc, scope: "studio" } };
  }

  private usePlatform(): VoicePlatformClient | null {
    return this.deps.platform && !this.platformUnsupported ? this.deps.platform : null;
  }

  private unsupported(err: unknown): boolean {
    if (err instanceof VoicePlatformError && err.status === 404) {
      this.platformUnsupported = true;
      return true;
    }
    return false;
  }

  async get(user: VoicePlatformUser): Promise<AutoInputDoc> {
    const platform = this.usePlatform();
    if (platform) {
      try {
        const doc = await platform.getAutoInput(user);
        return { items: normalizeAutoInputItems(doc.items) ?? [], version: doc.version, scope: "platform" };
      } catch (err) {
        if (!this.unsupported(err)) throw err;
      }
    }
    return { ...this.localGet(user.id), scope: "studio" };
  }

  async set(user: VoicePlatformUser, items: string[], baseVersion?: number): Promise<AutoInputSetResult> {
    const platform = this.usePlatform();
    if (platform) {
      try {
        const out = await platform.setAutoInput(user, items, baseVersion);
        const doc: AutoInputDoc = { items: normalizeAutoInputItems(out.items) ?? [], version: out.version, scope: "platform" };
        return out.ok ? { ok: true, doc } : { ok: false, conflict: true, doc };
      } catch (err) {
        if (!this.unsupported(err)) throw err;
      }
    }
    return this.localSet(user.id, items, baseVersion);
  }
}
