/**
 * Ask 卡的**弹出位置与排队**（2026-09-16 Ethan 直改，两端共用的唯一判据）。
 *
 * ## 规则
 * 一个聊天窗口一次只弹**一张**卡；同一个聊天窗口的卡排成一条队，**先到先弹**，答完一张再弹下一张。
 * 卡归哪个聊天窗口只看它属于哪个房间（store 的 `projectId`）：
 *  - 项目房 —— Auto-Run 的阶段卡与门禁卡、定时任务（cron 席）的卡、聊天起的引擎轮 / 对话席的卡、
 *    浏览器接管卡，**全部弹在这个项目的聊天窗口**里。Issue 页签（从前的门禁卡）与任务面（从前的
 *    task 房卡）不再各放一份；服务端钉在卡上的 `room` 只剩 ask / answer 消息行的归房台账，客户端不再据它决定弹在哪。
 *  - 席位房（Assistant）—— store 本来就按房间分片（`staff:<id>` 是独立的 projectId），它的卡自然只在
 *    Assistant 自己的聊天窗口里排队，与任何项目房互不干扰。
 *
 * ## 次序
 * `createdAt` 升序、同刻按 id 稳定。唯一的例外：**本人答不了的浏览器接管卡**（别人的浏览器交还给他本人，
 * 见 `canAnswerBrowserAsk`）沉到本人能答的卡后面 —— 否则同事的接管卡会把你自己该答的门禁 / 提问堵在后面，
 * 而你对它什么都做不了。两端各自渲染 `current` 这一张，`waiting` 给「还有 N 张排队」的提示。
 */
import { canAnswerBrowserAsk } from "./ask-origin.js";
import type { AskRequest } from "./types.js";

export interface AskQueue {
  /** 此刻该弹的那一张；没有卡 = null。 */
  current: AskRequest | null;
  /** 排在它后面的张数。 */
  waiting: number;
  /** 这个聊天窗口挂着的总张数。 */
  total: number;
}

const EMPTY_QUEUE: AskQueue = { current: null, waiting: 0, total: 0 };

/** 一个聊天窗口里的卡按弹出次序排好（纯函数，不过滤房间）。 */
export function orderAskQueue(asks: readonly AskRequest[], userId?: string | null): AskRequest[] {
  const blocked = (a: AskRequest): number => (canAnswerBrowserAsk(a, userId) ? 0 : 1);
  return [...asks].sort((a, b) => blocked(a) - blocked(b) || a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** 活跃房间（`projectId`）此刻该弹的那一张 + 排队张数。别的房间的卡不算（快照 / 帧本就按活跃房过滤，这里再兜一层）。 */
export function askQueueOf(asks: readonly AskRequest[], projectId: string | null | undefined, userId?: string | null): AskQueue {
  if (!projectId) return EMPTY_QUEUE;
  const list = orderAskQueue(asks.filter((a) => a.projectId === projectId), userId);
  if (list.length === 0) return EMPTY_QUEUE;
  return { current: list[0]!, waiting: list.length - 1, total: list.length };
}
