import type { AskQuestion, QueueItem } from "@genkiai-studio/shared/types";
import { newId } from "../ids.js";

export type DestructiveQueueAction = "archive" | "delete";

export const QUEUE_APPROVE_LABEL: Record<DestructiveQueueAction, string> = {
  archive: "确认归档",
  delete: "确认删除",
};
export const QUEUE_REJECT_LABEL = "拒绝";

interface ConfirmationReceipt {
  projectId: string;
  turnKey: string;
  action: DestructiveQueueAction;
  itemIds: string[];
  expiresAt: number;
}

export type ConfirmationConsumeResult =
  | { ok: true }
  | { ok: false; code: "confirmation_missing" | "confirmation_mismatch" | "confirmation_expired"; message: string };

/**
 * 宿主内存里的一次性确认凭据：模型只能拿到卡片作答后签发的随机 id，不能用 prompt 文本、
 * `confirmed:true` 或另一条 item/action 的答案代替。凭据还绑定活 turn nonce，旧进程无法复用。
 */
export class QueueConfirmationStore {
  private receipts = new Map<string, ConfirmationReceipt>();

  issue(input: Omit<ConfirmationReceipt, "expiresAt">, ttlMs = 5 * 60_000): string {
    this.pruneExpired();
    const id = newId("qconfirm");
    this.receipts.set(id, { ...input, itemIds: normalizedIds(input.itemIds), expiresAt: Date.now() + ttlMs });
    return id;
  }

  consume(input: { id: unknown; projectId: string; turnKey: string; action: DestructiveQueueAction; itemIds: string[] }): ConfirmationConsumeResult {
    if (typeof input.id !== "string" || !input.id) {
      return { ok: false, code: "confirmation_missing", message: "Archive/delete requires a host-issued confirmation receipt." };
    }
    const receipt = this.receipts.get(input.id);
    if (!receipt) return { ok: false, code: "confirmation_missing", message: "That confirmation receipt does not exist or was already used." };
    this.receipts.delete(input.id);
    if (receipt.expiresAt <= Date.now()) return { ok: false, code: "confirmation_expired", message: "That confirmation receipt expired before it was used." };
    const requested = normalizedIds(input.itemIds);
    if (
      receipt.projectId !== input.projectId ||
      receipt.turnKey !== input.turnKey ||
      receipt.action !== input.action ||
      receipt.itemIds.length !== requested.length ||
      receipt.itemIds.some((id, index) => id !== requested[index])
    ) {
      return {
        ok: false,
        code: "confirmation_mismatch",
        message: "The answered confirmation card does not match this project, turn, action and exact item set.",
      };
    }
    return { ok: true };
  }

  private pruneExpired(): void {
    const now = Date.now();
    for (const [id, receipt] of this.receipts) if (receipt.expiresAt <= now) this.receipts.delete(id);
  }
}

export function queueConfirmationQuestions(action: DestructiveQueueAction, items: readonly QueueItem[]): AskQuestion[] {
  const actionText = action === "archive" ? "归档" : "删除";
  return items.map((item, index) => ({
    header: `条目 ${index + 1}`,
    question: `是否${actionText}「${item.title}」？\n动作：${actionText}\nitemId：${item.id}`,
    options: [
      { label: QUEUE_APPROVE_LABEL[action], description: `${actionText}这一个条目。` },
      { label: QUEUE_REJECT_LABEL, description: "保留这一个条目，不做任何变更。" },
    ],
    multiSelect: false,
  }));
}

/** 只认卡片按钮的精确标签；自由文本或缺行一律按拒绝，不把含糊回答升级成破坏性授权。 */
export function approvedQueueItemIds(action: DestructiveQueueAction, items: readonly QueueItem[], answer: string): string[] {
  const answers = new Map<string, string>();
  for (const line of answer.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    answers.set(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
  }
  return items.filter((_item, index) => answers.get(`条目 ${index + 1}`) === QUEUE_APPROVE_LABEL[action]).map((item) => item.id);
}

function normalizedIds(ids: readonly string[]): string[] {
  return [...new Set(ids)].sort();
}
