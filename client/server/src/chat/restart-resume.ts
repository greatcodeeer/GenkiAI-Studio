/**
 * 重启续轮（2026-10-10 Ethan：Push updates 之后，主机上正在跑的席位被打断就停了 —— 要按用户语言替他发「继续」）。
 *
 * 引擎席在拆分形态下有落账，Studio 重启后原样接回（`engine/seat-journal.ts`）。对话席与 Assistant 席没有这一套：
 * 优雅关停时轮被取消、一个字都不写（`ChatAssistant.respond` catch 的 shutdown 分支、`StaffSeat.chatTurn` 的 disposed 分支），
 * 新进程起来也没有人接着答。这里补上这一截：
 *  - 关停的同步段（任何 shutdown task 之前，studio.ts）记下被打断的轮：哪个房、替谁跑的（kv `restart-resume`，一次性）；
 *  - 新进程第一次完整对账之后（与各路持有的续投同一处），以那个人的名义发一条「继续」。正文是英文罐头
 *    `RESTART_RESUME_TEXT`，经 Translator 按他此刻的 Output Lang 出（随通告一起启动预热），`meta.restartResume` 标明是宿主代发。
 *    之后走与人手发消息同一条路由（持有 / 并入 / 起轮语义一字不差）。
 * 边界：
 *  - 只认优雅关停（SIGTERM / SIGINT）。崩溃 / SIGKILL 不续：若是这一轮自己把进程弄崩，续它就是崩溃循环；
 *  - 记录超过 `RESTART_RESUME_MAX_AGE_MS` 不续：停机很久之后再起来，凭空接着干活比停着更让人意外；
 *  - 关停时房里还有持有的话 ⇒ 跳过普通续轮。只有其他会话的消息或宿主指令排队时仍保存等待作答的卡。通常新进程 `rehydrateHeld` 放出那一条、起的轮读得到全部转写（持有的消息带着原时间戳）；
 *  - 打断之后房里已经有真人说过话（新进程起来到续投之间人自己先发了）⇒ 不代发，那一轮会读到全部转写；
 *  - 用户已按 STOP 的轮、cron 起的轮、同域建议起的轮不续（没有可代发的真人，或本来就不该接着跑）；
 *  - debounce 里还没起跑的对话席轮（`pending`）不代发消息，只把那一轮重新排上：消息本身就是请求，没有可「继续」的东西。
 * 停在卡上的轮（2026-11-25 Ethan：重启前最后是一张卡，重启后不该代发「继续」，要重弹那张卡）：
 *  - 关停时那一轮自己的卡还挂着（`attachOpenCard`：面向模型的普通询问卡，不含 gate / 宿主程序卡 / 云浏览器同意卡）⇒ 卡的内容随记录记下（`card`）；
 *  - 新进程不代发「继续」，以同样的问题、选项重弹这张卡（宿主卡 `AskRegistry.registerLocal`）。有人作答 ⇒ 以作答人的名义发一条
 *    `RESTART_CARD_ANSWER_TEXT`（译文模板，填进原问题和答案：转写只收文本行，卡与答案行模型读不到），之后照常路由起轮；
 *  - 重弹之后房里有真人先说了话 ⇒ 卡撤掉、什么也不发（那条话自己起轮）。卡还没答又遇上一次优雅关停 ⇒ 照样记下、再弹一次（`reshownCardTargets`）；
 *    已经答了、那条消息还没发出去（等译文、排投递链或消息存储失败）就遇上关停 ⇒ 连答案一起记下（`answered`），新进程不再弹卡、直接发那条消息。
 */
import { newId } from "../ids.js";
import type { HeldQueue } from "./held-queue.js";
import { isChatSeatResume, visibleToChatSeat } from "./transcript.js";
import { cronMetaOf, logReplyOf } from "@genkiai-studio/shared/cron";
import { DEFAULT_CHAT_ROOM, TASK_ROOM } from "@genkiai-studio/shared/types";
import type { AskOption, AskQuestion, AskRequest, ChatMessage, User, UserLang } from "@genkiai-studio/shared/types";
import type { StudioDb } from "../db.js";
import { createLogger } from "../log.js";
import type { AskRegistry } from "../internal-ask.js";
import type { ProjectRecord } from "../projects.js";

const log = createLogger("restart-resume");

export const RESTART_RESUME_KEY = "restart-resume";
/** 关停到新进程对账完成之间最多隔这么久，才代发「继续」。 */
export const RESTART_RESUME_MAX_AGE_MS = 30 * 60_000;
/** 代发的那条消息（英文罐头，出口按提问人的 Output Lang 翻译；`warmNoticeTranslations` 一并预热）。 */
export const RESTART_RESUME_TEXT = "Continue. (Sent automatically: a Studio restart cut off the previous reply.)";

/**
 * 重弹卡片之后、有人作答时以作答人名义发的那条（英文模板，按作答人的 Output Lang 译；`warmNoticeTranslations` 一并预热）。
 * `{answer}` / `{question}` 在译完之后才填（`fillCardAnswer`），作答人写的字不进翻译。
 */
export const RESTART_CARD_ANSWER_TEXT =
  "My answer to the card from the previous reply: {answer}\nThe card asked: {question}\n(Sent automatically: a Studio restart cut off the previous reply while it waited for this card, so the card was shown again.)";

/** 被打断那一轮挂着的卡：重画一张同样的卡要的字段（`AskRequest` 的子集；云浏览器 / iPhone 接管卡照原样带上接管标记）。 */
export interface RestartResumeCard {
  /** Original card identity, retained across re-shows. Older snapshots omit it. */
  sourceAskId?: string;
  question: string;
  header?: string;
  options: AskOption[];
  multiSelect: boolean;
  questions?: AskQuestion[];
  /** 卡所在的页（默认页不写）。 */
  room?: string;
  originLabel?: string;
  askerId?: string;
  browserTakeover?: boolean;
  browserUserId?: string;
  browserUserName?: string;
  phoneTakeover?: boolean;
}

/** 一条被关停打断的轮。`roomId`：对话席 = projectId，Assistant 席 = staffId。`cut` = 在跑的轮，`pending` = debounce 里还没起跑。
 *  `card` = 那一轮停在这张卡上（只有 `cut` 会有）：新进程重弹它，不代发「继续」。 */
export interface RestartResumeTarget {
  seat: "chat" | "staff";
  roomId: string;
  userId: string;
  mode: "cut" | "pending";
  at: number;
  /** 被打断的那一轮（`cut` 才有）：关停时按它认那一轮自己挂着的卡（`attachOpenCard`）。 */
  turnId?: string;
  card?: RestartResumeCard;
  /** 卡所在对话的截点。旧记录只有关停时刻。 */
  chatCut?: number;
  /** 重弹的卡已经有人答了、那条消息还没发出去就关停了（review #1 major #2）：新进程不弹卡，直接以作答人名义发那条消息。只和 `card` 一起出现。 */
  answered?: RestartResumeAnswer;
}

/** 重弹的卡上的一次作答（谁答的 + 原样答案）。 */
export interface RestartResumeAnswer {
  byId: string | null;
  answer: string;
}

/** 房间键：对话席 = projectId，Assistant 席 = `staff:<staffId>`（聊天落库与卡片的 projectId 同一个键）。 */
function roomKeyOf(t: Pick<RestartResumeTarget, "seat" | "roomId">): string {
  return t.seat === "staff" ? `staff:${t.roomId}` : t.roomId;
}

/** `AskRequest` → 记录里的卡（只留重画要的字段）。 */
export function cardOf(ask: AskRequest): RestartResumeCard {
  return {
    sourceAskId: ask.id,
    question: ask.question,
    ...(ask.header ? { header: ask.header } : {}),
    options: ask.options.map((o) => ({ label: o.label, ...(o.description ? { description: o.description } : {}) })),
    multiSelect: ask.multiSelect,
    ...(ask.questions?.length ? { questions: ask.questions } : {}),
    ...(ask.room ? { room: ask.room } : {}),
    ...(ask.originLabel ? { originLabel: ask.originLabel } : {}),
    ...(ask.askerId ? { askerId: ask.askerId } : {}),
    ...(ask.browserTakeover ? { browserTakeover: true, browserUserId: ask.browserUserId, browserUserName: ask.browserUserName } : {}),
    ...(ask.phoneTakeover ? { phoneTakeover: true } : {}),
  };
}

/** 关停同步段调用（studio.ts，`noteRestartResume` 之前）：在跑的轮（`cut`）若还挂着自己那一席的卡，把卡记进去。
 *  `openCard(房间键, 来源)` = `AskRegistry.openSeatCard`（对话席的卡来源 `chat`，Assistant 席 `staff`）。
 *  永不抛（与 `noteRestartResume` 同理：关停照常）：取卡失败的那一条不带卡，照旧代发「继续」。 */
export function attachOpenCard(t: RestartResumeTarget, openCard: AskRegistry["openSeatCard"]): RestartResumeTarget {
  // 认不出是哪一轮 ⇒ 不认卡（证不了那张卡是它的），照旧代发「继续」
  if (t.mode !== "cut" || !t.turnId) return t;
  try {
    const ask = openCard(roomKeyOf(t), t.seat === "staff" ? "staff" : "chat", t.turnId);
    return ask ? { ...t, card: cardOf(ask) } : t;
  } catch (err) {
    log.warn("could not read the open card of an interrupted seat turn — continue will be sent instead", { seat: t.seat, roomId: t.roomId, err: err instanceof Error ? err.message : String(err) });
    return t;
  }
}

/** A queued turn replaces an ordinary continuation. An open card is superseded only by input for its conversation. */
export function captureRestartTarget(
  target: RestartResumeTarget,
  openCard: AskRegistry["openSeatCard"] | undefined,
  queue: Pick<HeldQueue, "admittedMessages">,
  db: Pick<StudioDb, "getUserById">,
): RestartResumeTarget | null {
  const saved = openCard ? attachOpenCard(target, openCard) : target;
  const held = queue.admittedMessages(roomKeyOf(target));
  if (!held.length) return saved;
  if (!saved.card) return null;
  const room = saved.card.room ?? DEFAULT_CHAT_ROOM;
  return held.some((m) => replacesInterruptedTurn(m, db, room)) ? null : saved;
}

/** 宿主代发、不是人亲手发的消息（定时任务到点 `meta.cron`、重启续轮 `meta.restartResume`）。Assistant 房的定时指令以建任务的人的名义落库，
 *  只看作者是不是真人会把它当成「有人说话了」（review #2 major #2）。`staff/seat.ts` 的 `machineStartedMessage` 是同一枚判据。 */
export function hostSentMessage(m: { meta?: ChatMessage["meta"] | null }): boolean {
  return !!cronMetaOf(m.meta ?? null) || isChatSeatResume(m);
}

/** 本进程重弹的一张卡（作答 / 撤回 / 发出去即删）。关停时它们背后没有在跑的轮，`restartResumeTargets` 看不见，由 `reshownCardTargets` 补记。
 *  `handedOff` = 这一次关停已经把它记进记录（新进程接手：再弹，或直接发答案），本进程不再发那条消息 —— 两边都发就重复（review #2 major #1）；
 *  `posted` = 那条消息已经交出去了（项目房已路由，Assistant 房已落库或进了持有队列），关停不再记。 */
interface ReshownCard {
  target: RestartResumeTarget & { card: RestartResumeCard };
  live: () => boolean;
  answered?: RestartResumeAnswer;
  handedOff: boolean;
  posted: boolean;
}
const reshown = new Map<string, ReshownCard>();

/** 关停同步段调用：重弹之后还挂着、仍然有效的卡，按这一次关停的时刻再记一遍（新进程再弹一次）。快照保留同项目的独立任务轮与有效卡。
 *  已经答了、消息还没发出去的 ⇒ 连答案一起记（不看活性、不去重：那是人已经给出的答案，丢了就没了）。
 *  永不抛：判不了的那一张不记（关停照常）。 */
export function reshownCardTargets(at = Date.now()): RestartResumeTarget[] {
  return [...pendingReshownCards(at).values()];
}

function pendingReshownCards(at: number): Map<ReshownCard, RestartResumeTarget> {
  const out = new Map<ReshownCard, RestartResumeTarget>();
  for (const entry of reshown.values()) {
    const { target, live, answered } = entry;
    if (entry.handedOff) continue;
    if (answered) {
      if (entry.posted) continue;
      out.set(entry, { ...target, at, answered });
      continue;
    }
    try {
      if (!live()) continue;
    } catch (err) {
      log.warn("could not check a card shown again after restart — not noted", { seat: target.seat, roomId: target.roomId, err: err instanceof Error ? err.message : String(err) });
      continue;
    }
    out.set(entry, { ...target, at });
  }
  return out;
}

/** 译好的模板填进原问题和答案。译文把任一占位弄丢了 ⇒ 用英文模板填（宁可英文，不可少了问题或答案）。
 *  两个占位一遍填完（review #1 minor #4）：分两次替换时，答案里写着字面 `{question}` 会被第二次替换吃掉、真的问题位留空。 */
export function fillCardAnswer(localized: string, card: Pick<RestartResumeCard, "question" | "questions">, answer: string): string {
  const question = [card.question, ...(card.questions ?? []).map((q, i) => `${q.header ?? `Q${i + 1}`}: ${q.question}`)].filter((s) => s.trim()).join("\n");
  const template = localized.includes("{answer}") && localized.includes("{question}") ? localized : RESTART_CARD_ANSWER_TEXT;
  return template.replace(/\{(answer|question)\}/g, (_m, slot: string) => (slot === "answer" ? answer.trim() : question));
}

/** 记录里读回的卡：结构不完整 ⇒ 给出是哪一项不对（那一条照旧代发「继续」；日志只记原因代号，不记问题与答案）。 */
function parseCard(raw: unknown): { card: RestartResumeCard } | { reason: string } {
  const c = raw as Partial<RestartResumeCard> | null | undefined;
  if (!c || typeof c !== "object") return { reason: "not_object" };
  if (typeof c.question !== "string") return { reason: "question" };
  if (typeof c.multiSelect !== "boolean") return { reason: "multi_select" };
  if (!Array.isArray(c.options) || !c.options.every((o) => !!o && typeof o.label === "string")) return { reason: "options" };
  if (c.questions !== undefined && (!Array.isArray(c.questions) || !c.questions.every((q) => !!q && typeof q.question === "string" && Array.isArray(q.options)))) return { reason: "questions" };
  if (!c.question.trim() && !c.questions?.length) return { reason: "empty" };
  return { card: c as RestartResumeCard };
}

/** 关停时合并尚未消费的卡、答案和待启动轮。保留旧记录的时间，只在完整的新快照就绪后写一次。 */
export function noteRestartResume(db: Pick<StudioDb, "kvGet" | "kvSet" | "kvDel" | "chatCutOf">, targets: RestartResumeTarget[], options: { includeReshown?: boolean } = {}): void {
  try {
    const pending = options.includeReshown ? pendingReshownCards(Date.now()) : new Map<ReshownCard, RestartResumeTarget>();
    const unconsumed = parseRestartResume(db.kvGet(RESTART_RESUME_KEY), Date.now()).filter((t) => t.card || t.mode === "pending");
    const current = targets.map((t) => t.card && t.chatCut === undefined ? { ...t, chatCut: db.chatCutOf(roomKeyOf(t)) } : t);
    // The assistant schedules one pending wake per room. A card in that room has its own identity.
    const entries = new Map<string | RestartResumeTarget, RestartResumeTarget>();
    for (const t of [...unconsumed, ...current, ...pending.values()]) {
      let key: string | RestartResumeTarget = t;
      if (t.mode === "pending") key = JSON.stringify(["pending", t.seat, t.roomId]);
      else if (t.card?.sourceAskId) key = JSON.stringify(["card", t.seat, t.roomId, t.card.sourceAskId]);
      if (!entries.get(key)?.answered || t.answered) entries.set(key, t);
    }
    const snapshot = [...entries.values()];
    if (snapshot.length === 0) db.kvDel(RESTART_RESUME_KEY);
    else db.kvSet(RESTART_RESUME_KEY, JSON.stringify(snapshot));
    for (const entry of pending.keys()) entry.handedOff = true;
    if (snapshot.length > 0) log.info("interrupted seat turns noted for resume after restart", { targets: snapshot.map((t) => ({ seat: t.seat, roomId: t.roomId, mode: t.mode, ...(t.card ? { card: true } : {}), ...(t.answered ? { answered: true } : {}) })) });
  } catch (err) {
    log.warn("could not note interrupted seat turns for resume", { err: err instanceof Error ? err.message : String(err) });
  }
}

/** 首次对账消费快照。提前关停只读取快照，不消费。 */
export function takeRestartResume(db: Pick<StudioDb, "kvGet" | "kvDel">, now = Date.now()): RestartResumeTarget[] {
  const raw = db.kvGet(RESTART_RESUME_KEY);
  if (raw !== null) db.kvDel(RESTART_RESUME_KEY);
  return parseRestartResume(raw, now);
}

function parseRestartResume(raw: string | null, now: number): RestartResumeTarget[] {
  if (raw === null) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    log.warn("restart resume record unreadable — skipped");
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const targets: RestartResumeTarget[] = [];
  for (const t of parsed as Array<Partial<RestartResumeTarget>>) {
    if ((t?.seat !== "chat" && t?.seat !== "staff") || typeof t.roomId !== "string" || typeof t.userId !== "string" || (t.mode !== "cut" && t.mode !== "pending") || typeof t.at !== "number") continue;
    if (now - t.at > RESTART_RESUME_MAX_AGE_MS) {
      log.info("interrupted seat turn not resumed: the restart took too long", { seat: t.seat, roomId: t.roomId, ageMs: now - t.at });
      continue;
    }
    const { card: rawCard, answered: rawAnswered, ...rest } = t as RestartResumeTarget;
    const parsed = rawCard === undefined ? undefined : parseCard(rawCard);
    const card = parsed && "card" in parsed ? parsed.card : undefined;
    if (parsed && "reason" in parsed) log.warn("restart resume record has an unreadable card — sending continue instead", { seat: t.seat, roomId: t.roomId, reason: parsed.reason });
    const a = rawAnswered as Partial<RestartResumeAnswer> | undefined;
    const answered = a && typeof a.answer === "string" && (a.byId === null || typeof a.byId === "string") ? { byId: a.byId, answer: a.answer } : undefined;
    targets.push(card && rest.mode === "cut" ? { ...rest, card, ...(answered ? { answered } : {}) } : rest);
  }
  return targets;
}

export interface RestartResumeDeps {
  db: Pick<StudioDb, "getUserById" | "getStaff" | "chatMessagesSince" | "chatCutOf">;
  admittedHeldMessages: (roomKey: string) => ChatMessage[];
  notifyRouteChange: (projectId: string, lang: UserLang | null | undefined) => void;
  localize: (text: string, lang: UserLang | null | undefined) => Promise<string>;
  /** 此刻仍归对话席路由的项目（不归 / 不在 ⇒ null，不续：引擎路由自有 `engineChat.rehydrate`）。 */
  chatProject: (projectId: string) => ProjectRecord | null;
  /** 项目房代发（hub.deliverRestartResume）。 */
  postChat: (record: ProjectRecord, author: Pick<User, "id" | "name">, text: string, onStored?: () => void) => void;
  /** debounce 里还没起跑的轮：重新排上（assistant.onChatMessage）。 */
  rerunChat: (projectId: string) => void;
  /** Assistant 房代发（hub.deliverStaffRoomText，带 `meta.restartResume`）。`admit` 在投递链里落库之前再判一次（排队 / 刷快照期间有人说了话 ⇒ false，不投）。 */
  postStaff: (staffId: string, author: Pick<User, "id" | "name">, text: string, admit: () => boolean, onStored?: () => void) => Promise<void>;
  /** 重弹被打断那一轮的卡（studio.ts：`AskRegistry.registerLocal`，房间键 = projectId / `staff:<id>`）。`live` = 卡还该不该挂着
   *  （回收器约 30 s 判一次、作答前再判一次）。resolve 真人作答的人和答案；卡被撤回 / 清扫 ⇒ null。 */
  reaskCard: (roomKey: string, card: RestartResumeCard, origin: "chat" | "staff", asker: Pick<User, "id" | "name">, live: () => boolean) => Promise<{ by: { id: string | null; name: string }; answer: string } | null>;
  /** 这个人此刻还在这间房里吗（账号在、进得了房：Assistant 房按 `isStaffVisibleTo`，项目房按项目成员 —— 与 http.ts 接管卡的 `browserUserLive` 同口径）。
   *  接管卡只有接管人答得了：他不在了，卡就永远答不上（review #2 major #3）。 */
  roomMember: (roomKey: string, userId: string) => boolean;
}

/** 接管卡的接管人还在这间房里（不是接管卡 ⇒ 恒真）。 */
function takeoverAnswerable(deps: RestartResumeDeps, roomKey: string, card: RestartResumeCard): boolean {
  return !card.browserTakeover || !card.browserUserId || deps.roomMember(roomKey, card.browserUserId);
}

/** `reaskCard` 的实现（studio.ts 与冒烟共用）：同样的问题、选项重弹成一张宿主卡（`registerLocal`，保留原页，不属于当前运行的轮）。
 *  有人作答才 resolve 作答人和答案；撤回 / 清扫（`onAnswered` 没来）⇒ null。 */
export function registryReasker(asks: Pick<AskRegistry, "registerLocal">): RestartResumeDeps["reaskCard"] {
  return (roomKey, card, origin, asker, live) => {
    let by: { id: string | null; name: string } | null = null;
    const { answer } = asks.registerLocal({
      projectId: roomKey,
      question: card.question,
      ...(card.header ? { header: card.header } : {}),
      options: card.options,
      multiSelect: card.multiSelect,
      ...(card.questions ? { questions: card.questions } : {}),
      room: card.room ?? DEFAULT_CHAT_ROOM,
      seat: null,
      liveConsumer: live,
      attribution: { origin, ...(card.originLabel ? { label: card.originLabel } : {}), askerId: card.askerId ?? asker.id },
      ...(origin === "chat" && !card.browserTakeover ? { audience: [card.askerId ?? asker.id] } : {}),
      takeover: card,
      onAnswered: (who) => {
        by = who;
      },
    });
    return answer.then((text) => (by ? { by, answer: text } : null));
  };
}

let reshownSeq = 0;

/** 重弹卡片、等人作答（不挡续投循环：卡可以挂很久）。作答 ⇒ `deliverCardAnswer`。 */
function reshowCard(deps: RestartResumeDeps, t: RestartResumeTarget, card: RestartResumeCard, asker: User, humanSpokeSince: (since: number) => boolean): void {
  const shownAt = Date.now();
  const roomKey = roomKeyOf(t);
  // 重弹之后房里有真人先说了话 ⇒ 那条话自己起轮，这张卡作废；接管卡的接管人不在这间房了 ⇒ 没人答得了，也作废（回收器撤掉它，作答前的复查也拒）
  const sameChat = (): boolean => deps.db.chatCutOf(roomKey) === t.chatCut;
  const seatAvailable = (): boolean => t.seat === "staff" ? !!deps.db.getStaff(t.roomId)?.enabled : !!deps.chatProject(t.roomId);
  const live = (): boolean => !entry.handedOff && seatAvailable() && sameChat() && !humanSpokeSince(shownAt) && takeoverAnswerable(deps, roomKey, card);
  const key = `r${++reshownSeq}`;
  const entry: ReshownCard = { target: { ...t, card }, live, handedOff: false, posted: false };
  reshown.set(key, entry);
  void deps
    .reaskCard(roomKey, card, t.seat === "staff" ? "staff" : "chat", asker, live)
    .then((got) => {
      if (got) {
        entry.answered = { byId: got.by.id, answer: got.answer };
        return deliverCardAnswer(deps, entry, key);
      }
      reshown.delete(key);
      // 撤卡的原因（review #3 minor #4）：接管人离开 / 有人说了话 / 宿主撤回（项目删除、席位收掉等）
      const reason = entry.handedOff ? "handed_off" : !seatAvailable() ? "seat_unavailable" : !sameChat() ? "chat_cleared" : !takeoverAnswerable(deps, roomKey, card) ? "takeover_owner_left" : humanSpokeSince(shownAt) ? "someone_spoke" : "withdrawn";
      log.info("card shown again after restart was withdrawn before anyone answered it — nothing sent", { seat: t.seat, roomId: t.roomId, reason, waitMs: Date.now() - shownAt });
      return undefined;
    })
    .catch((err: unknown) => {
      if (!entry.answered) reshown.delete(key);
      log.warn("card shown again after restart could not be delivered", { seat: t.seat, roomId: t.roomId, err: err instanceof Error ? err.message : String(err) });
    });
}

/** 以作答人名义发 `RESTART_CARD_ANSWER_TEXT`，之后照常路由起轮。发出去之前答案一直挂在 `reshown` 里：
 *  等译文 / 排投递链期间遇上关停，`reshownCardTargets` 连答案一起记下、把它标成 `handedOff`，新进程直接发（review #1 major #2）；
 *  标了 `handedOff` 之后本进程不再发（项目房在路由之前判，Assistant 房在投递链落库之前的 `admit` 里判），只发一条（review #2 major #1）。 */
async function deliverCardAnswer(deps: RestartResumeDeps, entry: ReshownCard, key: string): Promise<void> {
  const t = entry.target;
  const answered = entry.answered;
  if (!answered) return;
  const fields = { seat: t.seat, roomId: t.roomId };
  const roomKey = roomKeyOf(t);
  let keepForRestart = false;
  try {
    const author = deps.db.getUserById(answered.byId ?? t.userId);
    const canPost = (): boolean => {
      if (entry.handedOff) return false;
      if (deps.db.chatCutOf(roomKey) !== t.chatCut) {
        log.info("card answer not sent: the chat was cleared", fields);
        return false;
      }
      if (!author || !deps.roomMember(roomKey, author.id)) {
        log.info("card answer not sent: the person who answered is no longer in the room", fields);
        return false;
      }
      return true;
    };
    if (!canPost() || !author) return;
    const onStored = (): void => { entry.posted = true; };
    const text = fillCardAnswer(await deps.localize(RESTART_CARD_ANSWER_TEXT, author.lang), t.card, answered.answer);
    if (t.seat === "staff") {
      if (!deps.db.getStaff(t.roomId)?.enabled) return;
      // 投递链可能在入队或写库前失败。保留答案，直到收到存储回执，或最终准入检查拒发。
      keepForRestart = true;
      await deps.postStaff(t.roomId, author, text, () => {
        if (canPost()) return true;
        keepForRestart = false;
        return false;
      }, onStored);
    } else {
      if (!canPost()) return;
      const record = deps.chatProject(t.roomId);
      if (!record) {
        deps.notifyRouteChange(t.roomId, author.lang);
        return;
      }
      keepForRestart = true;
      try {
        deps.postChat(record, author, text, onStored);
      } catch (err) {
        if (!entry.posted) throw err;
        log.warn("project card answer stored but follow-up processing failed", { ...fields, err: err instanceof Error ? err.message : String(err) });
      }
    }
    if (entry.posted) log.info("restart card answer stored", { ...fields, mode: "card", lang: author.lang ?? "en" });
    else if (entry.handedOff) log.info("card answer handed to the next process before it was sent — not sent here", fields);
  } finally {
    if (keepForRestart && !entry.posted && !entry.handedOff) {
      log.warn("card answer not stored; retained for the next restart", fields);
    } else {
      reshown.delete(key);
    }
  }
}

function replacesInterruptedTurn(m: ChatMessage, db: Pick<StudioDb, "getUserById">, cardRoom?: string): boolean {
  return m.kind === "text" && visibleToChatSeat(m, "assistant") && m.meta?.["voice"] !== true &&
    (cardRoom === undefined || (logReplyOf(m.meta) ? TASK_ROOM : m.room ?? DEFAULT_CHAT_ROOM) === cardRoom) &&
    !hostSentMessage(m) && db.getUserById(m.authorId) !== null;
}

function humanSpokeSince(deps: RestartResumeDeps, roomKey: string, since: number, cardRoom?: string): boolean {
  const humanMessage = (m: ChatMessage): boolean => replacesInterruptedTurn(m, deps.db, cardRoom);
  return deps.admittedHeldMessages(roomKey).some(humanMessage) || deps.db.chatMessagesSince(roomKey, since).some(humanMessage);
}

function requesterForResume(deps: RestartResumeDeps, t: RestartResumeTarget): User | null {
  const user = deps.db.getUserById(t.userId);
  if (!user) log.info("interrupted seat turn not resumed: the requester no longer exists", { seat: t.seat, roomId: t.roomId });
  return user;
}

/** Register each card synchronously. Return a continuation only if the takeover owner has left. */
function restoreCard(deps: RestartResumeDeps, target: RestartResumeTarget, card: RestartResumeCard): RestartResumeTarget | null {
  const roomKey = roomKeyOf(target);
  const cut = deps.db.chatCutOf(roomKey);
  if (target.chatCut === undefined ? cut > target.at : cut !== target.chatCut) return null;
  if (!card.sourceAskId) card = { ...card, sourceAskId: newId("ask") };
  const t = { ...target, card, chatCut: cut };

  if (t.answered) {
    if (t.seat === "staff" && !deps.db.getStaff(t.roomId)?.enabled) return null;
    const key = `r${++reshownSeq}`;
    const entry: ReshownCard = { target: t, live: () => true, answered: t.answered, handedOff: false, posted: false };
    reshown.set(key, entry);
    void deliverCardAnswer(deps, entry, key).catch((err: unknown) =>
      log.warn("card answer from before the restart could not be delivered", { seat: t.seat, roomId: t.roomId, err: err instanceof Error ? err.message : String(err) }),
    );
    return null;
  }
  if (!takeoverAnswerable(deps, roomKey, card)) {
    log.info("interrupted seat turn queued for continuation because the takeover owner left the room", { seat: t.seat, roomId: t.roomId });
    return t;
  }
  const user = requesterForResume(deps, t);
  if (!user || (t.seat === "staff" ? !deps.db.getStaff(t.roomId)?.enabled : !deps.chatProject(t.roomId))) return null;
  const spoke = (since: number) => humanSpokeSince(deps, roomKey, since, card.room ?? DEFAULT_CHAT_ROOM);
  if (spoke(t.at + 1)) {
    log.info("interrupted seat turn not resumed: someone wrote in the room after the interruption", { seat: t.seat, roomId: t.roomId });
    return null;
  }
  reshowCard(deps, t, card, user, spoke);
  log.info("interrupted seat turn stopped on a card — the card was shown again after restart", { seat: t.seat, roomId: t.roomId, options: card.options.length, questions: card.questions?.length ?? 0 });
  return null;
}

async function resumeContinuation(deps: RestartResumeDeps, t: RestartResumeTarget): Promise<void> {
  const user = requesterForResume(deps, t);
  if (!user) return;
  const roomKey = roomKeyOf(t);
  const admit = (): boolean => {
    if (!deps.roomMember(roomKey, user.id)) {
      log.info("interrupted seat turn not resumed: requester no longer has room access", { seat: t.seat, roomId: t.roomId });
      return false;
    }
    if (t.card && deps.db.chatCutOf(roomKey) !== t.chatCut) return false;
    if (!humanSpokeSince(deps, roomKey, t.at + 1, t.card && (t.card.room ?? DEFAULT_CHAT_ROOM))) return true;
    log.info("interrupted seat turn not resumed: someone wrote in the room after the interruption", { seat: t.seat, roomId: t.roomId });
    return false;
  };
  if (!admit()) return;
  if (t.seat === "staff") {
    if (!deps.db.getStaff(t.roomId)?.enabled) return;
    const text = await deps.localize(RESTART_RESUME_TEXT, user.lang);
    let admitted = false;
    await deps.postStaff(t.roomId, user, text, () => (admitted = admit()));
    if (!admitted) return;
  } else {
    const initial = deps.chatProject(t.roomId);
    if (!initial) return;
    if (t.mode === "pending") deps.rerunChat(initial.id);
    else {
      const text = await deps.localize(RESTART_RESUME_TEXT, user.lang);
      if (!admit()) return;
      const record = deps.chatProject(t.roomId);
      if (!record) return;
      deps.postChat(record, user, text);
    }
  }
  log.info("interrupted seat turn resumed after restart", { seat: t.seat, roomId: t.roomId, mode: t.mode, lang: user.lang ?? "en" });
}

/** Register cards and saved answers before any continuation waits for translation. Isolate failures per room. */
export async function resumeInterruptedTurns(deps: RestartResumeDeps, targets: RestartResumeTarget[]): Promise<void> {
  const continuations: RestartResumeTarget[] = [];
  const failed = (t: RestartResumeTarget, err: unknown) =>
    log.warn("interrupted seat turn resume failed", { seat: t.seat, roomId: t.roomId, err: err instanceof Error ? err.message : String(err) });
  for (const t of targets) {
    try {
      const continuation = t.card ? restoreCard(deps, t, t.card) : t;
      if (continuation) continuations.push(continuation);
    } catch (err) {
      failed(t, err);
    }
  }
  for (const t of continuations) {
    try {
      await resumeContinuation(deps, t);
    } catch (err) {
      failed(t, err);
    }
  }
}
