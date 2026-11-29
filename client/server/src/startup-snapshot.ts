/**
 * T240 · `GenkiAI Studio gateway started` 只打与上次启动**不同**的配置字段。
 *
 * 病灶：每次重启把整段 config（~900B）原样重打，24h 8 次内容全同、只有 build.sha 变。
 * 这里是纯函数半边：把「上次启动快照」与「本次快照」按叶子路径比出 diff；快照本身由 studio.ts 存进 kv
 *（`startup.snapshot`，跨重启存活）。恒打格（local / build / internalSock / staffManager / cliVersion）不在这里管——它们是
 * log-context / log-gaps / disconnect-digest 读的格，每次都在行上；seatTmpRoot / tailnet 在快照里，只随首启与 diff 出现。
 */
export const STARTUP_SNAPSHOT_KV_KEY = "startup.snapshot";

/** 一格 diff：`from`/`to` 是两侧的值；一侧**不存在**（新增 / 删掉的叶子）时该侧给 null 并打 `added` / `removed` 标——
 *  不能用 undefined 表示缺席：JSON.stringify 会把它整个抹掉，日志里就只剩半格（review #1 minor）。null 本身是合法值（如 tailnet 探不到），
 *  所以缺席必须另有标记。 */
export interface StartupLeafDiff {
  from: unknown;
  to: unknown;
  added?: true;
  removed?: true;
}

export interface StartupSnapshotDiff {
  /** 没有上次快照（首启 / kv 被清）⇒ 全量 */
  first: boolean;
  /** 变化的叶子路径 → { from, to[, added|removed] }；首启为空对象 */
  changed: Record<string, StartupLeafDiff>;
  /** 非首启且零变化 */
  unchanged: boolean;
}

function flatten(value: unknown, prefix: string, out: Map<string, unknown>): void {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const keys = Object.keys(value as Record<string, unknown>).sort();
    if (keys.length === 0) {
      out.set(prefix || "(root)", {});
      return;
    }
    for (const k of keys) flatten((value as Record<string, unknown>)[k], prefix ? `${prefix}.${k}` : k, out);
    return;
  }
  out.set(prefix || "(root)", value);
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** 纯函数（守卫直验）：prev 为 null/坏 JSON ⇒ first；否则按叶子路径比，两边都有且相同的不进 changed。 */
export function diffStartupSnapshot(prev: unknown, next: Record<string, unknown>): StartupSnapshotDiff {
  if (prev === null || prev === undefined || typeof prev !== "object" || Array.isArray(prev)) return { first: true, changed: {}, unchanged: false };
  const a = new Map<string, unknown>();
  const b = new Map<string, unknown>();
  flatten(prev, "", a);
  flatten(next, "", b);
  const changed: Record<string, StartupLeafDiff> = {};
  for (const [k, v] of b) {
    if (!a.has(k)) changed[k] = { from: null, to: v, added: true };
    else if (!same(a.get(k), v)) changed[k] = { from: a.get(k), to: v };
  }
  for (const [k, v] of a) if (!b.has(k)) changed[k] = { from: v, to: null, removed: true };
  return { first: false, changed, unchanged: Object.keys(changed).length === 0 };
}

/** 解析 kv 里的快照（坏 JSON 当没有）。 */
export function parseStartupSnapshot(raw: string | null | undefined): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

/**
 * T265 · 两条每启必打的开机行并进 `gateway started`（`units:{n, isolation}` / `jev:{via, model}`），只在**有事**时单独出行：
 * 7 次重启 7 行一字不差的 `units allocated {allocated:0, …}` / `jev enabled` 占着默认通道，却没有一行是新消息（T240 快照 diff 没盖到它们）。
 *
 * units：本次开机真分了号 / 建了用户 / 修过镜像，或有 mismatched / errors ⇒ 单独一行（后两类同时是拒启理由，studio.ts 照旧 throw）。
 */
export function unitsBootEventful(b: { allocated: number; created: number; repaired: number; mismatched: readonly string[]; errors: readonly string[] }): boolean {
  return b.allocated > 0 || b.created > 0 || b.repaired > 0 || b.mismatched.length > 0 || b.errors.length > 0;
}

/** jev 的上次开机事实（`{via, model}` 或 null = 没接）：单独存一格，不动 T240 冻结的快照形状。 */
export const STARTUP_JEV_KV_KEY = "startup.jev";

/** jev：与上次开机不同（首启 / 接法或模型变了 / 从没接到接上）才单独出 `jev enabled` 行。坏值当没有 ⇒ 出行（宁多一行不漏）。 */
export function jevStartupChanged(prevRaw: string | null | undefined, next: { via: string; model: string } | null): boolean {
  return !prevRaw || prevRaw !== JSON.stringify(next);
}
