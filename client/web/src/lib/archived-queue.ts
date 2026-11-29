/**
 * 已归档的队列条目，按页从服务端取。
 *
 * 服务端的瘦形状（WS 地址带 `queue=slim`）不把已归档的条目放进快照和 `queue` 帧，只给各类型的条数
 * （store 的 `queueArchived`）。归档区打开时，这里取当前页。
 *
 * 重取的时机：项目、类型或页码变了；条数变了（刚归档了一条）；用户点了重试。
 * 同一页重取时屏上的卡先留着。换了项目、类型或页码就先清掉，不把别处的卡画在这一页上。
 */
import { useCallback, useEffect, useState } from "react";
import { api } from "@genkiai-studio/shared";
import type { QueueItem, QueueItemType } from "@genkiai-studio/shared";

export interface ArchivedQueuePageView {
  items: QueueItem[];
  /** `idle` = 没在取（归档区没开，或旧服务端已把条目放在 `queue` 里） */
  status: "idle" | "loading" | "ready" | "failed";
  retry: () => void;
}

export function useArchivedQueuePage(opts: {
  enabled: boolean;
  projectId: string | null;
  type: QueueItemType;
  page: number;
  pageSize: number;
  /** 这个类型已归档的条数：变了就重取 */
  count: number;
}): ArchivedQueuePageView {
  const { enabled, projectId, type, page, pageSize, count } = opts;
  const scope = `${projectId ?? ""}\n${type}\n${page}`;
  const [state, setState] = useState<{ scope: string; items: QueueItem[]; status: "loading" | "ready" | "failed" }>({ scope: "", items: [], status: "loading" });
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    if (!enabled || !projectId) return;
    let cancelled = false;
    setState((s) => (s.scope === scope ? { ...s, status: "loading" } : { scope, items: [], status: "loading" }));
    api.queueArchivedPage(projectId, type, page * pageSize, pageSize).then(
      (res) => {
        if (!cancelled) setState({ scope, items: res.items, status: "ready" });
      },
      () => {
        if (!cancelled) setState((s) => ({ scope, items: s.scope === scope ? s.items : [], status: "failed" }));
      },
    );
    // 换了范围或卸载：在途的那一发作废，它的结果不落到别的页上
    return () => {
      cancelled = true;
    };
  }, [enabled, projectId, type, page, pageSize, count, nonce, scope]);
  const retry = useCallback(() => setNonce((n) => n + 1), []);
  if (!enabled || !projectId) return { items: [], status: "idle", retry };
  // effect 还没跑到这个范围的那一帧：按正在取算
  if (state.scope !== scope) return { items: [], status: "loading", retry };
  return { items: state.items, status: state.status, retry };
}
