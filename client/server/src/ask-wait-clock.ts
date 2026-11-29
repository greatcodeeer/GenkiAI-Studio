/**
 * T279 · 「等人答卡」的计时口径（唯一一处）。
 *
 * 一段时间里只要**至少一张卡开着**，就算在等人；累计的是这些区间的**并集**。卡 = 席位租约 ask 钩子报上来的、轮在等人答的卡
 *（对话席的看门狗到点卡不算：卡开着时 CLI 照常在跑，见 `chat/assistant.ts` 的 `askWait`）：
 *  - 顺序问卡时等于各卡 `waitMs` 之和（`ask answered.waitMs` 与这里同一段，起止各差注册 / 收口的几毫秒）；
 *  - 两张卡同时开着不重复计 —— 相加会让 `activeMs = ms − askWaitMs` 变负；
 *  - 收尾时还开着的那一段（取消 / 失败时卡没收口）截到收尾时刻。
 *
 * cron 轮（`cron/cron-seat.ts` 的 turn end）、对话轮（T289，`chat/assistant.ts` 的 closeContext ⇒ `CLI closed` / `Codex app-server closed`）
 * 和 Assistant 席的轮（T318，`staff/seat.ts` 的 closeContext）的 `askWaitMs` / `activeMs` 都用它；引擎席 `runExclusive` 的每一轮也用它
 *（T328，经 `onTurnAsks` 交给 Auto-Run：闸的放行行与 done 的 item end 的 `askWaitMs`），不另起口径。
 */
export class AskWaitClock {
  private openCount = 0;
  private openedAt = 0;
  private closedMs = 0;

  constructor(private readonly now: () => number = Date.now) {}

  /** 此刻开着几张卡（静默看门狗的人等豁免按它翻）。 */
  get open(): number {
    return this.openCount;
  }

  opened(): void {
    if (this.openCount++ === 0) this.openedAt = this.now();
  }

  /** 多收一次 / 没开过就收口都是 no-op：不计负、不重复计。 */
  closed(): void {
    if (this.openCount === 0) return;
    if (--this.openCount === 0) this.closedMs += this.now() - this.openedAt;
  }

  /** 截至 `at` 的等卡总长（还开着的那段截到 `at`）。 */
  waitMs(at: number = this.now()): number {
    return this.closedMs + (this.openCount > 0 ? Math.max(0, at - this.openedAt) : 0);
  }
}

/**
 * T289 · 收尾行的回合耗时三格：`turnMs` 墙钟（T197，原样）、`askWaitMs` 等人答卡、`activeMs = turnMs − askWaitMs`。
 * 只有墙钟时，chat-muvmnatr 的 4.03 h 里 2.11 h 是等卡也读不出来。等卡截到 turnMs。对话席与 Assistant 席（T318）的 closeContext 共用这一份。
 */
export function turnTimeFields(turnMs: number, askWaitMs: number): { turnMs: number; askWaitMs: number; activeMs: number } {
  const wait = Math.min(turnMs, askWaitMs);
  return { turnMs, askWaitMs: wait, activeMs: turnMs - wait };
}

/**
 * T318 B4 · 一只席位进程（一条流，可能跨好几轮）或一轮 cron 上答过的卡：每张一份 `ask answered` 那一行的全部字段，随那只进程 / 那一轮的收尾行出（`asks.items`）。
 * 有它接账，等得短（< ASK_ANSWERED_QUIET_MS）的 `ask answered` 才折掉（internal-ask.ts `deliverClaimed`：卡 span 的 end 带 fold）—— 折下去的那一行
 * 每一格都在这里：卡是哪一轮问的（turnId / jobId）、从哪来（origin）、哪个房间（projectId）都按卡记，不靠收尾行的身份格（跨轮复用的进程收尾时报的是最后一轮）。
 * 至多 ASK_TALLY_MAX 张：记不下的那张 `note` 回 false，它的 `ask answered` 照旧 info。
 */
export const ASK_TALLY_MAX = 20;
/** T318 · 等得这么短的普通 ask 作答由席位收尾行承载（`AskTally` 记下了它）⇒ 它的 `ask answered` 折掉；≥ 它的照旧 info（人隔了一阵才点卡，值得在默认通道看见）。 */
export const ASK_ANSWERED_QUIET_MS = 60_000;
/** `ask answered` 那一行的字段（internal-ask.ts `deliverClaimed` 原样交来，记账与打行用同一个对象）。 */
export interface AskAnswerFacts {
  askId: string;
  by: string;
  chars: number;
  waitMs: number;
  origin: string;
  projectId: string;
  turnId?: string;
  jobId?: string;
}
export class AskTally {
  private readonly items: AskAnswerFacts[] = [];
  private waitMs = 0;
  private sealed = false;

  /** 记下一张卡；已满或收尾行已经打出去了（`closeFields` 之后）⇒ false（不记，调用方据此不降级）。 */
  note(f: AskAnswerFacts): boolean {
    if (this.sealed || this.items.length >= ASK_TALLY_MAX) return false;
    this.items.push({ ...f, waitMs: Math.max(0, f.waitMs) });
    this.waitMs += Math.max(0, f.waitMs);
    return true;
  }

  get answered(): number {
    return this.items.length;
  }

  /** 收尾行的那一格：一张都没答 ⇒ 空（行形与 T318 之前一样）。 */
  fields(): { asks?: { answered: number; waitMs: number; items: AskAnswerFacts[] } } {
    return this.items.length ? { asks: { answered: this.items.length, waitMs: this.waitMs, items: this.items.map((f) => ({ ...f })) } } : {};
  }

  /** 收尾行取格并封账：这一行打出去之后才到的作答记不进来（`note` 回 false），它的 `ask answered` 照旧 info。 */
  closeFields(): ReturnType<AskTally["fields"]> {
    this.sealed = true;
    return this.fields();
  }
}
