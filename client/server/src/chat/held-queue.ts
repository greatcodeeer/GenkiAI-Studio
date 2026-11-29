/**
 * **静默持有队列**（kv `chat-held:<projectId>`）—— 三条聊天路由（项目引擎、对话助手、席位房）**共用的唯一实现**。
 *
 * 语义（2026-07-18 用户拍板，B8 2026-08-01 扩到助手路径）：GenkiAI 腾不出手时提交的 @
 * **不落时间线**——进这个 FIFO，队列角标/弹层是唯一回执；等它真正收尾，**一批一轮**
 * 地物化进对话（`materializeBatch`），回完再放下一批。
 *
 * **合并投递**（2026-11-15 Ethan 拍板）：队列里压着的几条人话
 * 一起物化、合成一轮、一答覆盖，不再各起一轮。一批的边界见 `heldBatchLength`：
 * 定时指令与同域建议不并（各自一轮：过期作废、归因与静默规则都按单条成立），换页（`room`）也断开（回复只落一页），
 * 换人也断开（一轮只替一个人跑：云浏览器 / 邮箱的发起人、回复推送、记忆里的署名都按这一个人算），
 * 条数与字数有上限（三条路由的转写各有容量，装不下的留在队列里等下一轮）。
 *
 * 为什么是一个共用类而不是两处各写一份：B8 的根因就是「静默持有只实现给了引擎路由」——
 * 主项目恒 MAINTAIN 走对话助手，结构上接不住那套队列。修法若是在助手侧再抄一份 kv 读写，
 * 就等于把同一条语义摊成两份实现，本仓刚连着栽过三次「只修了两个实现里的一个」
 * （T42 cron 闸 / T43 MCP 诊断 / T44 run 判据）。所以**存储与 FIFO 纪律收在这里**，
 * 两条路由各自只保留自己的"什么时候算腾不出手 / 什么时候该放下一条"策略。
 *
 * 键名 `chat-held:` **刻意避开 `chatq%` 命名空间**：db.ts 的单房间迁移每次启动都会幂等
 * 清理旧投递队列的 kv 遗产（chatq:/chatq-mode:/chatq-tail:），复用旧名会让持有的消息
 * 一重启就蒸发。
 */
import { cronMetaOf, isExpiredCronMessage, logReplyOf } from "@genkiai-studio/shared/cron";
import { DEFAULT_CHAT_ROOM, isNonHumanChatAuthor, peerSuggestionOf } from "@genkiai-studio/shared/types";
import type { ChatMessage } from "@genkiai-studio/shared/types";
import type { StudioDb } from "../db.js";
import { createLogger } from "../log.js";

const log = createLogger("held-queue");

/** 这一**批**持有归谁：入队时记下，重启对账靠它分辨"引擎跨相留下的" vs "助手自己攒的"。
 *  批次路由标记记录来源。阶段变化可移交普通消息。出队准入逐条检查消息是否仍能交给当前消费者。
 *  2026-08-26 · `staff`：席位房间（roomId = `staff:<id>`）也走同一个队列 —— 从前 staff 房
 *  **根本没有队列**（消息落库即起轮、忙时第二条像被吞掉），现在与项目聊天同一套持有语义，
 *  状态按房间 key 天然隔离。 */
export type HeldRoute = "engine" | "assistant" | "staff";

export interface HeldQueueDeps {
  db: StudioDb;
  /** Store inside the transaction. Broadcast the stored rows only after commit. */
  persistMessage: (message: ChatMessage) => void;
  publishMessage?: (message: ChatMessage) => void;
  /** 物化后的副作用补跑（hub.replayMentionSideEffects）：直发路径在 persistMessage 之后
   *  跑的人类 @ 推送与 @staff 路由，物化点必须同样跑一次 —— 全员直达后 tryHold 是**常态**
   *  路径，不补跑等于忙时提交的提及永久静默（review#1 major）。放 deps 而不是各调用方：
   *  materializeBatch / materializeAll 两个出口共用同一份，不留"一条补、一条漏"的分叉。
   *  唯一豁免是 materializeAll 的 `suppressSideEffects`（New Chat 归档 flush —— 宣告
   *  「未执行」的消息不许发推送/起 staff 轮），见该方法头注。 */
  onMaterialized?: (message: ChatMessage) => void;
  /** 清单变化 → 重播 chatPending 帧（队列角标/弹层的唯一事实源）。 */
  onChanged?: (projectId: string) => void;
  /** 2026-10-28 · 出队口的准入：不过的那条丢掉，不物化、不起轮。返回 true = 放；返回原因时丢弃并记日志；带 notice 的拒绝与提示在同一事务写入
   *  （review#56 [0]：从前只有演示预算一种拒法，日志里把原因写死了；T350 加了「作者已经进不了这间房」之后要分得清）。
   *  入口（chat.send / task.reply）只在收消息时查一次；压了很久才放出来的消息要在真正起轮前再查。 */
  admit?: (message: ChatMessage) => true | string | { reason: string; notice: ChatMessage };
}

/**
 * 出队口的作者复核（review#55 [1]，studio.ts 接进 `HeldQueueDeps.admit`）：持有的消息在入口查过一次可见性，
 * 但它可能压到很久以后才放出来。这期间作者被移出团队、Assistant 被取消共享、账号被删 ⇒ 这条不再起轮
 * （起了的话，轮按席位此刻的范围跑，推送身份还发给已经看不见这间房的那个人）。
 * 人写的消息才查：作者是 GenkiAI / 席位 / 系统的（同域建议、席位发言）没有「作者还进不进得来」这回事。纯函数，导出供冒烟直驱。
 */
export function heldAuthorAllowed<U>(m: Pick<ChatMessage, "authorId" | "projectId">, deps: { userOf: (id: string) => U | null | undefined; canAccess: (user: U, roomKey: string) => boolean }): boolean {
  if (isNonHumanChatAuthor(m.authorId)) return true;
  const user = deps.userOf(m.authorId);
  return !!user && deps.canAccess(user, m.projectId);
}

/** 出队口拒掉一条持有消息的两种原因（`HeldQueueDeps.admit` 的返回值，原样进 `held messages refused at admission` 那一行）。 */
export const HELD_REFUSED_DEMO_BUDGET = "demo daily AI budget used up";
export const HELD_REFUSED_NO_ACCESS = "the author can no longer open this room";

/** 这条持有的消息自己占一轮：定时指令（判据与 `tryHold` 同一个 `meta.cron`）、同域建议、
 *  任务 Logs 的行内回复（T350：它的回答挂在那一行下面，不能与别的话并成一轮）。 */
function standsAlone(m: ChatMessage): boolean {
  return !!m.meta?.["cron"] || peerSuggestionOf(m) !== null || logReplyOf(m.meta) !== null;
}

/**
 * 一批最多几条。三条路由的转写都有条数上限：引擎席 `MAX_BUNDLE` = 30（engine-chat.ts），席位房 `buildStaffTranscript` 的 `limit` = 30
 * （staff/seat.ts，这 30 条里还有历史），对话席的全新会话带读水位之上的未读、最多 `FRESH_UNREAD_MAX` = 30 条（assistant.ts `freshLiveTail`；
 * 续轮是未读全带）。一批超过转写的容量时，前面几条已经出队、却进不了提示词，谁都不会再答它
 * （review#48 @ b8b2d690：31 条排队的话放出 31 条、提示词里只有 30 条；第 2 轮：对话席的全新会话从前只取最近 6 条）。
 * 上限留足余量，改那几处的容量时这里一起看（`staff-smoke` ③d 对着源码里的数判）。
 */
export const HELD_BATCH_MAX = 10;

/**
 * 多于一条的一批，字数加起来最多多少（正文字符数 + 每个附件一行的估值，见 `heldWeight`）。
 * 取引擎席旁听行与对话席新消息的单条上限（`AMBIENT_TEXT_CAP` / `LIVE_MESSAGE_CAP` = 12 000）：一批的总量不超过它，
 * 批里就没有一条会被中间截断，整批也远在引擎席的 `BUNDLE_CHAR_BUDGET`（60 000）之内。
 * 队首那一条不受这个上限管：它单独成一批，与合并投递之前一条一轮时相同（引擎席给触发行 24 000）。
 */
export const HELD_BATCH_CHARS = 12_000;

/** 转写里每个附件占一行（`formatChatTranscriptLine`：名字 + 席位上的路径），这里按一行的宽裕估值算。 */
const HELD_ATTACHMENT_LINE = 400;

/** 这条消息在转写里大约占多少字符。 */
function heldWeight(m: ChatMessage): number {
  const attachments = m.meta?.["attachments"];
  return m.text.length + (Array.isArray(attachments) ? attachments.length * HELD_ATTACHMENT_LINE : 0);
}

/**
 * 队首这一批有几条（合并投递的边界，纯函数）：
 *  - 队首自己占一轮（定时指令 / 同域建议）⇒ 1；
 *  - 否则从队首起数连续的人话，到下面任何一条为止：自己占一轮的；不在同一页（`room`）的；不是同一个人写的；
 *    已经有 `HELD_BATCH_MAX` 条；加上它总量超过 `HELD_BATCH_CHARS`。
 * FIFO 不变：只并队首起的连续一段，不越过中间的定时指令或别人的话去捞后面的。没并进来的留在队列里，下一轮再放。
 *
 * 为什么换人就断开：一轮只有一个发起人。几个人的话并成一轮的话，引擎席与对话席整轮没有发起人（`principalOfMessages`），
 * 要用云浏览器的那位就用不了；席位房按最后一位算，前面那位的指示会跟着进最后一位的云浏览器与邮箱，
 * 回复只推给最后一位，记忆里前面那位的话记在最后一位名下（review#48 @ b8b2d690 的 3 条）。
 */
export function heldBatchLength(held: readonly ChatMessage[]): number {
  const head = held[0];
  if (!head) return 0;
  if (standsAlone(head)) return 1;
  const room = head.room ?? DEFAULT_CHAT_ROOM;
  let n = 1;
  let used = heldWeight(head);
  while (n < held.length && n < HELD_BATCH_MAX) {
    const next = held[n]!;
    if (standsAlone(next) || (next.room ?? DEFAULT_CHAT_ROOM) !== room || next.authorId !== head.authorId) break;
    used += heldWeight(next);
    if (used > HELD_BATCH_CHARS) break;
    n++;
  }
  return n;
}

export class HeldQueue {
  constructor(private deps: HeldQueueDeps) {}

  private key(projectId: string): string {
    return `chat-held:${projectId}`;
  }

  private routeKey(projectId: string): string {
    return `chat-held-route:${projectId}`;
  }

  /** 这批持有归哪条路由（空队列返回 null）。 */
  routeOf(projectId: string): HeldRoute | null {
    if (this.count(projectId) === 0) return null;
    const raw = this.deps.db.kvGet(this.routeKey(projectId));
    return raw === "assistant" ? "assistant" : raw === "staff" ? "staff" : "engine";
  }

  /** 持有中的消息（chatPending 帧下发；队列弹层的清单数据源）。 */
  list(projectId: string): ChatMessage[] {
    const raw = this.deps.db.kvGet(this.key(projectId));
    if (!raw) return [];
    try {
      const arr: unknown = JSON.parse(raw);
      return Array.isArray(arr) ? (arr as ChatMessage[]) : [];
    } catch {
      return [];
    }
  }

  /** Snapshot the messages that could be released now. Leave the queue and its notices untouched. */
  admittedMessages(projectId: string): ChatMessage[] {
    const held = this.list(projectId);
    const admit = this.deps.admit;
    return admit ? held.filter((m) => admit(m) === true) : held;
  }

  count(projectId: string): number {
    return this.list(projectId).length;
  }

  /** 写回（空清单删键——`list` 与 `count` 都按"没有键=空"读，不留空数组垃圾）。 */
  private write(projectId: string, items: ChatMessage[]): void {
    if (items.length === 0) {
      this.deps.db.kvDel(this.key(projectId));
      this.deps.db.kvDel(this.routeKey(projectId)); // 队列空了，归属标记跟着走，别留给下一批
    } else this.deps.db.kvSet(this.key(projectId), JSON.stringify(items));
  }

  /** 入队（调用方已判定"此刻起不了轮"）。`route` 记的是**这一批**归谁 —— 重启对账要靠它
   *  分辨"引擎跨相留下的（该解散移交）"与"助手自己攒的（该接着一批一轮地放）"，
   *  review #1(B8) major 就是漏了这一层：重启后助手持有的消息被当成引擎遗留整队倒进聊天。 */
  push(projectId: string, message: ChatMessage, route: HeldRoute, onStored?: () => void): void {
    const held = this.list(projectId);
    if (held.length === 0) this.deps.db.kvSet(this.routeKey(projectId), route);
    held.push(message);
    this.write(projectId, held);
    onStored?.();
    this.deps.onChanged?.(projectId);
  }

  /** 撤掉一条仍被持有的消息（它从没进过时间线，直接出清单、无痕）。 */
  remove(projectId: string, itemId: string): boolean {
    const held = this.list(projectId);
    const next = held.filter((m) => m.id !== itemId);
    if (next.length === held.length) return false;
    this.write(projectId, next);
    this.deps.onChanged?.(projectId);
    return true;
  }

  /**
   * 定时任务的**防堆积**（T35）：丢掉已过期、或属于指定 job 的条目。
   *
   * 两个用途，缺一不可：① 同一个 job 到点前先清掉上一发（它的过期时刻正是"现在"），
   * 队列跑得慢时不会攒出一串同样的指令；② 出队时按 `expiresAt` 兜底 —— job 被删掉/改期
   * 之后，队列里那条残留不该诈尸执行。返回丢了几条。
   *
   * 非 cron 消息（无 `meta.cron`）**永不受影响**：人手打的指令没有过期一说。
   */
  dropStaleCron(projectId: string, opts: { jobId?: string; nowMs: number }): number {
    const held = this.list(projectId);
    if (held.length === 0) return 0;
    const keep = held.filter((m) => {
      const cron = cronMetaOf(m.meta);
      if (!cron) return true;
      if (opts.jobId && cron.jobId === opts.jobId) return false;
      // 过期判据走 shared 唯一事实源 —— 助手路径（discussionText/hasNewDiscussion）读的是同一条
      return !isExpiredCronMessage(m.meta, opts.nowMs);
    });
    const dropped = held.length - keep.length;
    if (dropped === 0) return 0;
    this.write(projectId, keep);
    this.deps.onChanged?.(projectId);
    return dropped;
  }

  private commitRelease(projectId: string, remaining: ChatMessage[], rows: ChatMessage[]): void {
    this.deps.db.tx(() => {
      this.write(projectId, remaining);
      for (const m of rows) this.deps.persistMessage(m);
    });
    for (const m of rows) this.deps.publishMessage?.(m);
  }

  /** 准入不过的持有消息当场丢掉（写回剩下的、广播清单）；没配准入 ⇒ 原样返回。 */
  private dropUnadmitted(projectId: string, held: ChatMessage[]): ChatMessage[] {
    const admit = this.deps.admit;
    if (!admit || held.length === 0) return held;
    const reasons = new Map<string, number>();
    const notices: ChatMessage[] = [];
    const keep = held.filter((m) => {
      const verdict = admit(m);
      if (verdict === true) return true;
      const reason = typeof verdict === "string" ? verdict : verdict.reason;
      if (typeof verdict !== "string") notices.push(verdict.notice);
      reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
      return false;
    });
    if (keep.length === held.length) return held;
    this.commitRelease(projectId, keep, notices);
    // 原因按实际的拒法写（一批里可以有不止一种），不再写死成演示预算
    log.info("held messages refused at admission", { projectId, refused: held.length - keep.length, left: keep.length, reason: [...reasons.keys()].join("; "), reasons: Object.fromEntries(reasons) });
    this.deps.onChanged?.(projectId);
    return keep;
  }

  /**
   * 投递点（常规路径）：FIFO 出队**一批**物化进时间线——这一批合成一轮，回完再放下一批
   * （一批几条见 `heldBatchLength`；调用方拿到锁 / 轮收尾的那一刻调，随后起**一**轮）。
   * 出队与落库放**同一 DB 事务**：先删后写的裸序在两步之间崩溃/写库异常会永久丢消息；
   * 一批要么整批落时间线、要么整批留在队列里。
   * 返回被物化的那一批（FIFO 次序；无可放返回空数组）。
   */
  materializeBatch(projectId: string): ChatMessage[] {
    // 过期的定时指令在出队口就丢掉：它的意义是"在那个时刻做这件事"，晚一整个周期
    // 才轮到它时执行反而是错的（用户要的正是"别堆积"）。
    this.dropStaleCron(projectId, { nowMs: Date.now() });
    const held = this.dropUnadmitted(projectId, this.list(projectId));
    const count = heldBatchLength(held);
    if (count === 0) return [];
    const batch = held.slice(0, count);
    const rest = held.slice(count);
    this.commitRelease(projectId, rest, batch);
    for (const m of batch) this.deps.onMaterialized?.(m); // 事务之外：推送/staff 起轮不该有回滚出队的能力
    this.deps.onChanged?.(projectId);
    return batch;
  }

  /** 整队 flush（解散移交 / New Chat 清算）：全部物化——消费者换人或随截点归档。
   *  与常规投递同理走事务原子，且**同样先丢过期的定时指令**（review #2 major：
   *  过期指令在任何出口都不该复活，判据只有一处才不会再漂）。返回物化了几条。
   *
   *  `suppressSideEffects`（review#1 major @ 9ae7f1fd）：New Chat 归档 flush 专用 ——
   *  那条出口对用户宣告的语义是「随旧对话归档、**未执行**」，物化只为落史；补跑
   *  onMaterialized（人类 @ 推送 + @staff 起轮）会推送一条已藏进截点之后的消息、并让
   *  staff 回帖落在全新对话里。解散移交（dissolveToAssistant）与常规 FIFO 投递照常回放：
   *  那两条出口的消息是**要被执行**的，副作用正是它们「落时间线时刻」的一部分。 */
  materializeAll(projectId: string, opts?: { suppressSideEffects?: boolean }): number {
    this.dropStaleCron(projectId, { nowMs: Date.now() });
    // 只归档不执行的出口（New Chat）不过准入：那几条随旧对话落史，不起轮
    const held = opts?.suppressSideEffects ? this.list(projectId) : this.dropUnadmitted(projectId, this.list(projectId));
    if (held.length === 0) return 0;
    this.commitRelease(projectId, [], held);
    if (!opts?.suppressSideEffects) for (const m of held) this.deps.onMaterialized?.(m);
    this.deps.onChanged?.(projectId);
    return held.length;
  }
}
