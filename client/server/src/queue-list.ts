/**
 * T218 · `queue_items` list 的**查询形状**（AUDIT b462474d）。
 *
 * 病灶：工具面对 list 只认 itemType，服务端把 UI 全量快照读口 `hub.queueList → db.listQueue`（全表 +
 * 整段 run_log 解析）原样 `{items}` 回吐，archived 永不离表，再经 pretty JSON 放大 —— genkiai-main
 * 323 条 ⇒ 1.57MB / 21.9k 行，撞 CLI 工具结果上限落盘，席位得再起 python 才知道队列里有什么。
 *
 * 这里是 list 的**唯一**形状实现（http.ts 的 list 分支只做「解析 → 取全量 → 出页」三步调用）：
 *   - `status`：pending（默认，= 一切非 archived，含 running/done/failed…）| archived | all
 *   - `limit`：默认 50、上限 200（超过按 200，不报错——席位常常估不准）；pending 按 orderIdx 升序，
 *     archived/all 按 updatedAt 降序；截断时 `truncated=true`。`total` = 项目队列**全部**条数（不分
 *     status），`matched` = 过滤后条数（席位据此知道被截掉多少）。
 *   - `offset`（review#1 major）：有界翻页 —— 跳过前 offset 条，响应带 `nextOffset`（还有下一页时是
 *     下一页的 offset，翻完为 null）。没有它，>200 条的队列（genkiai-main 323 条）永远集不齐全员 id，而
 *     reorder 的 strictIds 校验要求**含 archived 在内**全员到场（ws-hub queueReorder）—— 读口封顶会让
 *     写口失能。每页仍 ≤ 200，"整库一口气"这条路照旧不存在。
 *   - 投影：默认去掉 `runLog`，给 `runLogCount` + `lastRun{at,phase,summary}`（summary 截 200 字 +…）、
 *     `detail` 截 500 字 +…、`error` 原样；`verbose:true` 只在带**单条** `itemId` 时放行（直查该条、
 *     无视 status），拿回完整 runLog/detail —— 没有「verbose 整库」这条路。
 *   - 按需紧凑投影：`view:index` 只含 id/type/title/status，适合翻页查重；`view:detail` 必须带单条
 *     itemId，只在上述四字段上加完整 detail。两者都不含日志/错误/元数据，也不与 verbose:true 混用。
 * 写路径（create/edit/reorder/archive/delete）与本模块无关，一字不动。
 */
import type { QueueItem, QueueItemType, RunLogEntry } from "@genkiai-studio/shared/types";

export const QUEUE_LIST_DEFAULT_LIMIT = 50;
export const QUEUE_LIST_MAX_LIMIT = 200;
export const QUEUE_LIST_SUMMARY_MAX = 200;
export const QUEUE_LIST_DETAIL_MAX = 500;

export type QueueListStatus = "pending" | "archived" | "all";
export type QueueListView = "index" | "detail";

export interface QueueListQuery {
  status: QueueListStatus;
  limit: number;
  /** 翻页起点（跳过前 offset 条），默认 0 */
  offset: number;
  verbose: boolean;
  itemId: string | null;
  itemType: QueueItemType | undefined;
  /** 省略时保留默认瘦身投影；紧凑视图用于先查重索引，再读单条详情。 */
  view?: QueueListView;
}

/** 慢行式投影：`runLog` 换成计数 + 末项摘要。 */
export type QueueListItemView = Omit<QueueItem, "runLog"> & {
  runLogCount: number;
  lastRun?: { at: number; phase: RunLogEntry["phase"]; summary: string };
};

export type QueueListIndexItem = Pick<QueueItem, "id" | "type" | "title" | "status">;
export type QueueListDetailItem = QueueListIndexItem & Pick<QueueItem, "detail">;

export interface QueueListPage {
  items: Array<QueueListItemView | QueueItem | QueueListIndexItem | QueueListDetailItem>;
  /** 项目队列全部条数（不分 status） */
  total: number;
  /** 按 status / itemType / itemId 过滤后的条数 */
  matched: number;
  truncated: boolean;
  status: QueueListStatus;
  limit: number;
  offset: number;
  /** 还有下一页时 = offset + 本页条数；翻完 = null。席位拿它循环即可集齐全员 id（reorder 需要） */
  nextOffset: number | null;
  verbose: boolean;
}

export type QueueListQueryResult = { ok: true; query: QueueListQuery } | { ok: false; error: { code: "bad_request"; message: string } };

/** 按码点截断（emoji/代理对不切半），超长才加 `…`。 */
export function truncateText(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length > max ? `${chars.slice(0, max).join("")}…` : text;
}

export function parseQueueListQuery(body: Record<string, unknown> | null): QueueListQueryResult {
  const bad = (message: string): QueueListQueryResult => ({ ok: false, error: { code: "bad_request", message } });
  const itemType = body?.["itemType"];
  if (itemType !== undefined && itemType !== "feature" && itemType !== "bug") return bad("itemType must be feature or bug.");
  const rawStatus = body?.["status"];
  if (rawStatus !== undefined && rawStatus !== "pending" && rawStatus !== "archived" && rawStatus !== "all") {
    return bad("status must be pending, archived or all.");
  }
  const rawLimit = body?.["limit"];
  let limit = QUEUE_LIST_DEFAULT_LIMIT;
  if (rawLimit !== undefined) {
    if (typeof rawLimit !== "number" || !Number.isFinite(rawLimit) || rawLimit < 1) return bad(`limit must be a positive number (default ${QUEUE_LIST_DEFAULT_LIMIT}, max ${QUEUE_LIST_MAX_LIMIT}).`);
    limit = Math.min(QUEUE_LIST_MAX_LIMIT, Math.floor(rawLimit));
  }
  const rawOffset = body?.["offset"];
  let offset = 0;
  if (rawOffset !== undefined) {
    if (typeof rawOffset !== "number" || !Number.isFinite(rawOffset) || rawOffset < 0) return bad("offset must be a non-negative number (paging start, default 0).");
    offset = Math.floor(rawOffset);
  }
  const rawVerbose = body?.["verbose"];
  if (rawVerbose !== undefined && typeof rawVerbose !== "boolean") return bad("verbose must be a boolean.");
  const rawItemId = body?.["itemId"];
  if (rawItemId !== undefined && (typeof rawItemId !== "string" || !rawItemId.trim())) return bad("itemId must be a non-empty string.");
  const itemId = typeof rawItemId === "string" ? rawItemId.trim() : null;
  if (rawVerbose === true && !itemId) return bad("verbose requires a single itemId (verbose never returns the whole queue).");
  const view = body?.["view"];
  if (view !== undefined && view !== "index" && view !== "detail") return bad("view must be index or detail.");
  if (view !== undefined && rawVerbose === true) return bad("view cannot be combined with verbose:true.");
  if (view === "detail" && !itemId) return bad("view:detail requires a single itemId.");
  return { ok: true, query: { status: (rawStatus as QueueListStatus | undefined) ?? "pending", limit, offset, verbose: rawVerbose === true, itemId, itemType: itemType as QueueItemType | undefined, ...(view !== undefined ? { view } : {}) } };
}

export function slimQueueItem(item: QueueItem): QueueListItemView {
  const { runLog, ...rest } = item;
  const last = runLog.length ? runLog[runLog.length - 1] : undefined;
  return {
    ...rest,
    detail: truncateText(item.detail, QUEUE_LIST_DETAIL_MAX),
    runLogCount: runLog.length,
    ...(last ? { lastRun: { at: last.at, phase: last.phase, summary: truncateText(String(last.summary ?? ""), QUEUE_LIST_SUMMARY_MAX) } } : {}),
  };
}

function indexQueueItem(item: QueueItem): QueueListIndexItem {
  return { id: item.id, type: item.type, title: item.title, status: item.status };
}

/** `all` 是 hub.queueList 给的**整队列**（db 按 orderIdx 升序）；这里只做过滤、排序、截断与投影。 */
export function buildQueueListPage(all: QueueItem[], query: QueueListQuery): QueueListPage {
  let selected = query.itemId
    ? all.filter((item) => item.id === query.itemId)
    : query.status === "all"
      ? all.slice()
      : all.filter((item) => (query.status === "archived" ? item.status === "archived" : item.status !== "archived"));
  if (query.itemType) selected = selected.filter((item) => item.type === query.itemType);
  if (!query.itemId) {
    selected = query.status === "pending"
      ? selected.sort((a, b) => a.orderIdx - b.orderIdx || a.createdAt - b.createdAt)
      : selected.sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }
  const matched = selected.length;
  const page = selected.slice(query.offset, query.offset + query.limit);
  const end = query.offset + page.length;
  return {
    items: query.view === "index"
      ? page.map(indexQueueItem)
      : query.view === "detail"
        ? page.map((item): QueueListDetailItem => ({ ...indexQueueItem(item), detail: item.detail }))
        : query.verbose ? page : page.map(slimQueueItem),
    total: all.length,
    matched,
    truncated: matched > end,
    status: query.status,
    limit: query.limit,
    offset: query.offset,
    nextOffset: matched > end ? end : null,
    verbose: query.verbose,
  };
}
