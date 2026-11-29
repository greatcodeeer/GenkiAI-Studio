/**
 * 2026-09-08 Ethan · bug/feature 编辑面的 Save / Delete / Archive：点下去按钮换成转圈，**服务端确认了**（权威 queue 广播把结果送回来）才关；
 * 服务端拒了（`err` 帧）或 12s 没回音 ⇒ 收转圈、面留在原地（toast 已由 store / 这里给出）。这里只管「在等哪一种」与两条收场路。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useServerErrorStore, useToastStore } from "@genkiai-studio/shared";
import { t } from "../i18n.js";

export type QueueOpKind = "save" | "delete" | "archive";
export const QUEUE_OP_TIMEOUT_MS = 12_000;

export function useQueueOp(): { busy: QueueOpKind | null; start: (kind: QueueOpKind) => void; done: () => void } {
  const [busy, setBusy] = useState<QueueOpKind | null>(null);
  const errSeqAtStart = useRef(0);
  const errSeq = useServerErrorStore((s) => s.seq);
  const done = useCallback(() => setBusy(null), []);
  const start = useCallback((kind: QueueOpKind) => {
    errSeqAtStart.current = useServerErrorStore.getState().seq;
    setBusy(kind);
  }, []);
  // 服务端拒绝：err 帧（toast 已由 store 弹）⇒ 收转圈
  useEffect(() => {
    if (busy && errSeq !== errSeqAtStart.current) setBusy(null);
  }, [busy, errSeq]);
  // 没回音：超时收转圈 + 提示
  useEffect(() => {
    if (!busy) return;
    const timer = setTimeout(() => {
      setBusy(null);
      useToastStore.getState().push({ tone: "error", text: t("queue.noResponse") });
    }, QUEUE_OP_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [busy]);
  return { busy, start, done };
}
