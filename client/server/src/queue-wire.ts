/**
 * 队列的**线上形状**：`snapshot.queue` 与 `queue` 帧带什么。纯函数，供 Hub 调用，供冒烟直跑。
 *
 * 两种形状：
 *   - 瘦形状（连接的 URL 带 `queue=slim`）：只带未归档的条目，每条运行日志只带界面显示的部分，
 *     另带各类型已归档的条数。已归档的条目由 `GET /api/projects/:id/queue/archived` 按页取。
 *   - 旧形状（连接没有声明）：整份队列，含已归档的条目与完整运行日志。发给还不认识瘦形状的客户端。
 *
 * 为什么要瘦形状：归档的条目永不离表，日志的 summary 是整段回复。主项目房的队列是 6.4 MB
 * （535 条，461 条已归档），每次重连都整份重发一遍。
 *
 * 落库的内容不变：完整日志在 `queue_items.run_log`，席位经 `queue_items` 工具（`queue-list.ts`）读。
 */
import type { QueueArchivedCounts, QueueItem, QueueItemType, RunLogEntry } from "@genkiai-studio/shared/types";

/** WS 握手 URL 上声明「我认识瘦形状」的那一格。 */
export const QUEUE_SLIM_QUERY = "queue";
export const QUEUE_SLIM_VALUE = "slim";

/** 日志 summary 的上限（UTF-16 单元）。两端的卡片都只画前 200 个：web `l.summary.slice(0, 200)`，iOS `jsSlice(summary, 200)`。 */
export const QUEUE_WIRE_SUMMARY_UNITS = 200;

export const QUEUE_ARCHIVED_PAGE_DEFAULT = 20;
export const QUEUE_ARCHIVED_PAGE_MAX = 50;

/** 这条连接要不要瘦形状。URL 取不到或解析失败 ⇒ 旧形状。 */
export function parseQueueSlim(rawUrl: string | undefined): boolean {
  try {
    return new URL(rawUrl ?? "/", "http://x").searchParams.get(QUEUE_SLIM_QUERY) === QUEUE_SLIM_VALUE;
  } catch {
    return false;
  }
}

/**
 * 截到前 `max` 个 UTF-16 单元，与客户端的 `slice(0, max)` 同一个结果。
 * 不切在代理对中间：落单的高代理进了 JSON，iOS 的解码器会整帧拒收。
 */
export function cutSummary(text: string, max: number = QUEUE_WIRE_SUMMARY_UNITS): string {
  if (text.length <= max) return text;
  const last = text.charCodeAt(max - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

/** 一条日志的线上形状：时刻、相位、截短的 summary、用量。`gateCheckpoint` 是宿主自己的检查点，客户端不读。 */
export function wireRunLogEntry(entry: RunLogEntry): RunLogEntry {
  return {
    at: entry.at,
    phase: entry.phase,
    summary: cutSummary(String(entry.summary ?? "")),
    ...(entry.durationMs !== undefined ? { durationMs: entry.durationMs } : {}),
    ...(entry.usage !== undefined ? { usage: entry.usage } : {}),
  };
}

export function wireQueueItem(item: QueueItem): QueueItem {
  return { ...item, runLog: item.runLog.map(wireRunLogEntry) };
}

export function archivedCounts(all: readonly QueueItem[]): QueueArchivedCounts {
  const counts: QueueArchivedCounts = { bug: 0, feature: 0 };
  for (const item of all) if (item.status === "archived") counts[item.type] += 1;
  return counts;
}

/** 瘦形状：`all` 是整份队列（db 按 orderIdx 升序），次序保持。 */
export function slimQueue(all: readonly QueueItem[]): { items: QueueItem[]; archived: QueueArchivedCounts } {
  return { items: all.filter((item) => item.status !== "archived").map(wireQueueItem), archived: archivedCounts(all) };
}

export interface ArchivedQueuePage {
  items: QueueItem[];
  /** 这个类型已归档的总条数 */
  total: number;
  offset: number;
}

/** 已归档的一页：按归档时刻（`updatedAt`）从新到旧，同刻按队列次序。条目与帧里的同一个线上形状。 */
export function archivedQueuePage(all: readonly QueueItem[], type: QueueItemType, offset: number, limit: number): ArchivedQueuePage {
  const archived = all
    .map((item, idx) => ({ item, idx }))
    .filter((e) => e.item.status === "archived" && e.item.type === type)
    .sort((a, b) => b.item.updatedAt - a.item.updatedAt || a.idx - b.idx);
  return { items: archived.slice(offset, offset + limit).map((e) => wireQueueItem(e.item)), total: archived.length, offset };
}

/** 解析 `?type=&offset=&limit=`。类型不对 ⇒ null（调用方回 400）；offset / limit 不合法按缺省，limit 封顶。 */
export function parseArchivedPageQuery(q: URLSearchParams): { type: QueueItemType; offset: number; limit: number } | null {
  const type = q.get("type");
  if (type !== "bug" && type !== "feature") return null;
  const rawOffset = Number(q.get("offset") ?? 0);
  const rawLimit = Number(q.get("limit") ?? QUEUE_ARCHIVED_PAGE_DEFAULT);
  const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.floor(rawOffset) : 0;
  const limit = Number.isFinite(rawLimit) ? Math.min(QUEUE_ARCHIVED_PAGE_MAX, Math.max(1, Math.floor(rawLimit))) : QUEUE_ARCHIVED_PAGE_DEFAULT;
  return { type, offset, limit };
}
