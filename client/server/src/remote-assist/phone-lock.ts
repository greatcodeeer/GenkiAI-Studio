/**
 * 主人 iPhone 插件的手机操作锁（Ethan 2026-11-24）：同一部手机同时只给一个席位操作，别的排队。
 *
 * 一间插件房间（`iphone:<userId>`，一台主机）一把锁。持锁方是一只 Assistant 的席位（`staff:<id>`）。
 * - **拿锁**：席位的 `run` 先过 `enter`。没人持锁、队里也没人排在它前面 ⇒ 当场给它；否则它进队（先来先得），一次 HTTP 至多等 `pollMaxMs`，
 *   没轮到就回 `phone_wait`（CLI 接着再问，位置不丢）。排队从第一次进队算起至多 `queueMaxMs`（1 h），过了回 `phone_busy`、出队。
 * - **持锁**：持锁席位此刻有轮在跑（`busy`）、或它的作业还没结束 ⇒ 一直持有，不设时限。席位不忙了 ⇒ 从那一刻起至多再留 `idleReleaseMs`（5 min），
 *   期间它又起轮就接着持有；到点放锁，交给队首。席位也可以自己放（`genkiai-remote phone release`）。
 * - **轮到但没来取**：队首在锁空出来时自动成为持锁方；它 `claimMs`（2 min）内没有来跑作业 ⇒ 让给下一个（它的轮可能早就不等了）。
 *   排队的席位不忙了（轮结束）⇒ 出队：它的轮已经不会来取。
 * - **人优先**：主人在 Plugins › iPhone 的实时画面里点按（`noteHuman`）之后 `humanQuietMs`（30 s）内，席位的作业一律等着（持锁方也等）。
 * - **推送记录插空**（`borrow` / `giveBack`，phone-notes.ts）：读通知中心要占屏幕几秒。它排在所有席位前面，而且不等持锁方放锁：
 *   持锁方两条作业之间（它没有作业在跑、也不在刚拿到许可还没派活的那几秒里）借用，读完立刻还；借用期间持锁方的下一条作业等着。
 *   读完 iphone.py 会把手机还原（原来解锁的再解锁，iOS 回到原来的 App），持锁方的流程接着走。
 *   放锁时还没结束的作业（`run --no-wait` 之后放锁）记在房间上（`draining`）：它们结束之前不借、`hostFree` 也不算空。
 * - **急停**（`emergencyStop`，manager.emergencyStop）：这台主机上排着的席位一律出队；急停那一刻在等的每一条请求（按 requestId 认：排队的、持锁方在等的、
 *   同一个席位并发的几条）之后再来也拒（`emergency_stop`），
 *   CLI 不再重试。急停之后新发的命令照常排。持锁方不变（急停只停作业，AI 这一轮照跑）。
 * 锁只在 Studio 内存里：Studio 重启 ⇒ 全部清空，席位下一条 `run` 重新拿。
 */
import { createLogger } from "../log.js";

const log = createLogger("phone-lock");

export const PHONE_LOCK = Object.freeze({
  /** 持锁席位不忙之后最多再留这么久。 */
  idleReleaseMs: 5 * 60_000,
  /** 一个席位排队最多等这么久（从第一次进队算），过了回 `phone_busy`。 */
  queueMaxMs: 60 * 60_000,
  /** 轮到了、却没有来跑作业：这么久之后让给下一个。 */
  claimMs: 2 * 60_000,
  /** 主人最后一次实时画面输入之后，席位的作业等这么久。 */
  humanQuietMs: 30_000,
  /** 一次 HTTP 请求至多等这么久（CLI 再问）。 */
  pollMaxMs: 25_000,
  /** 许可发出去到作业登记（`noteJob`）之间，推送记录不插空的窗口。 */
  startingMs: 5_000,
  /** 急停拒掉的请求记多久（CLI 一条命令至多排 9 分钟）。 */
  stoppedKeepMs: 15 * 60_000,
  /** 一个席位在一间房里同时至多这么多条请求在等（并发的 run）。 */
  waitsPerParty: 4,
  sweepMs: 5_000,
});

/** 持锁 / 排队的一方：`staff:<id>` 与给人看的名字。 */
export interface PhoneParty {
  id: string;
  label: string;
}

export interface PhoneLockView {
  holder: { id: string; label: string; since: number; busy: boolean; idleSince: number | null; you: boolean } | null;
  queue: Array<{ id: string; label: string; since: number; you: boolean }>;
  /** 推送记录正在借用（读通知中心）。 */
  lent: boolean;
  /** 人的输入让席位等到这一刻（没有 ⇒ null）。 */
  humanUntil: number | null;
}

export type PhoneGate =
  | { ok: true; waitedMs: number }
  | {
      ok: false;
      /** `phone_wait` = 还在排，CLI 接着问；`phone_busy` = 排满 `queueMaxMs`，出队了。 */
      code: "phone_wait" | "phone_busy" | "emergency_stop" | "phone_released" | "phone_waits_limit";
      retry: boolean;
      message: string;
      position: number;
      lock: PhoneLockView;
      waitedMs: number;
    };

export interface PhoneLockDeps {
  /** 这一方的席位此刻有没有轮在跑 / 在排。 */
  busy: (partyId: string) => boolean;
  /** 这条作业还没到终态。 */
  jobLive: (jobId: string) => boolean;
  /** 这一方此刻还用得了这部手机（Assistant 轮中途被共享 ⇒ 用不了了）。不能用的持锁方当场放、排队的出队。缺席 ⇒ 一律能用。 */
  eligible?: (partyId: string) => boolean;
  now?: () => number;
  /** 0 ⇒ 不起定时器（冒烟直接调 `sweep`）。 */
  sweepMs?: number;
}

interface Holder {
  party: PhoneParty;
  since: number;
  claimed: boolean;
  idleSince: number | null;
  startingUntil: number;
  jobs: Set<string>;
}
interface Waiter {
  party: PhoneParty;
  since: number;
  /** 最近一次来问的那条请求（急停按它认）。 */
  requestId?: string | null;
}
interface Room {
  holder: Holder | null;
  lent: number | null;
  queue: Waiter[];
  humanAt: number;
  wake: Set<() => void>;
  /** 放锁时还没结束的作业：结束之前不借、主机不算空。 */
  draining: Set<string>;
  /** 此刻在 `enter` 里等着的请求（requestId → 席位与几条调用在等）：持锁方在等人停手 / 借用结束的、同一个席位并发的几条都在这里（急停 / 出队按它全拒）。 */
  inflight: Map<string, { party: string; n: number }>;
  /** 回过 `phone_wait`、还没放行的请求（requestId → 最近一次回的时刻与席位）：CLI 两次重问之间它不在 inflight 里，急停 / 出队也按它拒。`stoppedKeepMs` 后忘掉。 */
  waiting: Map<string, { at: number; party: string }>;
  /** 拒掉的请求（requestId → 拒的码与时刻）：急停（`emergency_stop`）、席位自己出队（`phone_released`）、排满 1 小时（`phone_busy`）。再来同一条一律照此拒。 */
  refused: Map<string, { code: "emergency_stop" | "phone_released" | "phone_busy"; at: number }>;
  /** 急停一次加一：没带 requestId 的请求按它认（等的途中变了 ⇒ 拒）。 */
  generation: number;
  /** 此刻在 `enter` 里等着的调用数（按席位）：超过 `waitsPerParty` 的新调用当场拒。 */
  waitsOf: Map<string, number>;
}

export class PhoneLocks {
  private readonly rooms = new Map<string, Room>();
  private readonly now: () => number;
  private readonly timer: ReturnType<typeof setInterval> | null;
  private closed = false;

  constructor(private readonly deps: PhoneLockDeps) {
    this.now = deps.now ?? Date.now;
    const every = deps.sweepMs ?? PHONE_LOCK.sweepMs;
    this.timer = every > 0 ? setInterval(() => this.sweep(), every) : null;
    this.timer?.unref?.();
  }

  private room(id: string): Room {
    let r = this.rooms.get(id);
    if (!r) {
      r = { holder: null, lent: null, queue: [], humanAt: 0, wake: new Set(), draining: new Set(), inflight: new Map(), waiting: new Map(), refused: new Map(), generation: 0, waitsOf: new Map() };
      this.rooms.set(id, r);
    }
    return r;
  }

  private humanUntil(r: Room): number | null {
    const until = r.humanAt + PHONE_LOCK.humanQuietMs;
    return r.humanAt && until > this.now() ? until : null;
  }

  private holderWorking(h: Holder): boolean {
    for (const id of [...h.jobs]) {
      if (this.deps.jobLive(id)) return true;
      h.jobs.delete(id);
    }
    return this.now() < h.startingUntil;
  }

  /** 放锁时留下的作业还有没结束的。 */
  private draining(r: Room): boolean {
    for (const id of [...r.draining]) {
      if (this.deps.jobLive(id)) return true;
      r.draining.delete(id);
    }
    return false;
  }

  private notify(r: Room): void {
    for (const w of [...r.wake]) w();
  }

  /** 等一次唤醒或 `ms`。 */
  private nap(r: Room, ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(t);
        r.wake.delete(done);
        resolve();
      };
      const t = setTimeout(done, Math.max(1, ms));
      r.wake.add(done);
    });
  }

  /** 锁空着、队首（或没人排）⇒ 交给队首。排满 1 小时的跳过（它再来回 `phone_busy`）。 */
  private grantNext(roomId: string, r: Room): void {
    if (r.holder) return;
    const at = this.now();
    while (r.queue.length && at - r.queue[0]!.since >= PHONE_LOCK.queueMaxMs) {
      const old = r.queue.shift()!;
      if (old.requestId) r.refused.set(old.requestId, { code: "phone_busy", at });
      log.warn("phone lock wait gave up", { room: roomId, party: old.party.id, queuedMs: at - old.since, holder: null });
    }
    if (!r.queue.length) return;
    const next = r.queue.shift()!;
    r.holder = { party: next.party, since: at, claimed: false, idleSince: null, startingUntil: 0, jobs: new Set() };
    log.info("phone lock granted", { room: roomId, party: next.party.id, queuedMs: at - next.since, waiting: r.queue.length });
    this.notify(r);
  }

  private drop(roomId: string, r: Room, why: string): void {
    const h = r.holder;
    if (!h) return;
    r.holder = null;
    for (const id of h.jobs) if (this.deps.jobLive(id)) r.draining.add(id);
    log.info("phone lock released", { room: roomId, party: h.party.id, why, heldMs: this.now() - h.since });
    this.grantNext(roomId, r);
    this.notify(r);
  }

  view(roomId: string, you: string | null = null): PhoneLockView {
    const r = this.rooms.get(roomId);
    const h = r?.holder ?? null;
    return {
      holder: h ? { id: h.party.id, label: h.party.label, since: h.since, busy: this.deps.busy(h.party.id) || this.holderWorking(h), idleSince: h.idleSince, you: h.party.id === you } : null,
      queue: (r?.queue ?? []).map((w) => ({ id: w.party.id, label: w.party.label, since: w.since, you: w.party.id === you })),
      lent: !!r?.lent,
      humanUntil: r ? this.humanUntil(r) : null,
    };
  }

  /**
   * 席位要跑一条作业：等到它持锁、没被借用、人也停手了 ⇒ ok（之后 `startingMs` 内要 `noteJob`）。至多等 `min(waitMs, pollMaxMs)`；
   * 没轮到 ⇒ `phone_wait`（位置保留）；从第一次进队起超过 `queueMaxMs` ⇒ `phone_busy`、出队。
   */
  async enter(roomId: string, party: PhoneParty, waitMs: number, requestId: string | null = null): Promise<PhoneGate> {
    const r0 = this.room(roomId);
    const mine = r0.waitsOf.get(party.id) ?? 0;
    if (mine >= PHONE_LOCK.waitsPerParty) return this.refusal(roomId, party, "phone_waits_limit", this.now(), -1);
    r0.waitsOf.set(party.id, mine + 1);
    if (requestId) {
      const cur = r0.inflight.get(requestId);
      r0.inflight.set(requestId, { party: party.id, n: (cur?.n ?? 0) + 1 });
    }
    try {
      return await this.enterOnce(roomId, party, waitMs, requestId, r0.generation);
    } finally {
      const r1 = this.rooms.get(roomId);
      if (r1) {
        const left = (r1.waitsOf.get(party.id) ?? 1) - 1;
        if (left > 0) r1.waitsOf.set(party.id, left);
        else r1.waitsOf.delete(party.id);
        if (requestId) {
          const cur = r1.inflight.get(requestId);
          if (cur && cur.n > 1) r1.inflight.set(requestId, { party: cur.party, n: cur.n - 1 });
          else r1.inflight.delete(requestId);
        }
      }
    }
  }

  private async enterOnce(roomId: string, party: PhoneParty, waitMs: number, requestId: string | null, generation: number): Promise<PhoneGate> {
    const started = this.now();
    const deadline = started + Math.max(0, Math.min(waitMs, PHONE_LOCK.pollMaxMs));
    for (;;) {
      const r = this.room(roomId);
      const at = this.now();
      const gone = requestId ? r.refused.get(requestId) : undefined;
      if (gone || r.generation !== generation) {
        r.queue = r.queue.filter((w) => w.party.id !== party.id || (w.requestId ?? null) !== requestId);
        return this.refusal(roomId, party, gone?.code ?? "emergency_stop", started, -1);
      }
      if (!r.holder && (!r.queue.length || r.queue[0]!.party.id === party.id)) {
        r.queue = r.queue.filter((w) => w.party.id !== party.id);
        r.holder = { party, since: at, claimed: false, idleSince: null, startingUntil: 0, jobs: new Set() };
        log.info("phone lock taken", { room: roomId, party: party.id });
      }
      const h = r.holder;
      if (h && h.party.id === party.id) {
        h.party = party; // 名字可能改过
        if (!r.lent && !this.humanUntil(r)) {
          h.claimed = true;
          h.idleSince = null;
          h.startingUntil = at + PHONE_LOCK.startingMs;
          if (requestId) r.waiting.delete(requestId);
          return { ok: true, waitedMs: at - started };
        }
      } else {
        let w = r.queue.find((x) => x.party.id === party.id);
        if (!w) {
          w = { party, since: at };
          r.queue.push(w);
          log.info("phone lock queued", { room: roomId, party: party.id, position: r.queue.length, holder: h?.party.id ?? null });
        }
        w.party = party;
        w.requestId = requestId;
        if (at - w.since >= PHONE_LOCK.queueMaxMs) {
          r.queue = r.queue.filter((x) => x !== w);
          if (requestId) r.refused.set(requestId, { code: "phone_busy", at });
          log.warn("phone lock wait gave up", { room: roomId, party: party.id, queuedMs: at - w.since, holder: h?.party.id ?? null });
          this.grantNext(roomId, r);
          return this.refusal(roomId, party, "phone_busy", started, -1);
        }
      }
      if (at >= deadline || this.closed) {
        const position = r.holder?.party.id === party.id ? 0 : r.queue.findIndex((x) => x.party.id === party.id) + 1;
        if (requestId) r.waiting.set(requestId, { at, party: party.id });
        return this.refusal(roomId, party, "phone_wait", started, position);
      }
      await this.nap(r, Math.min(1_000, deadline - at));
    }
  }

  private refusal(roomId: string, party: PhoneParty, code: "phone_wait" | "phone_busy" | "emergency_stop" | "phone_released" | "phone_waits_limit", started: number, position: number): PhoneGate {
    const lock = this.view(roomId, party.id);
    const who = lock.holder && !lock.holder.you ? `${lock.holder.label} holds the iPhone${lock.holder.busy ? " (its turn is running)" : " (its turn ended; it is released at the latest 5 minutes after that)"}` : null;
    const why = [who, lock.lent ? "the notification reader is reading Notification Center" : null, lock.humanUntil ? "your owner is using the phone in Plugins › iPhone" : null].filter(Boolean).join("; ");
    const message =
      code === "emergency_stop"
        ? "Emergency stop was pressed for this host while this command waited for the iPhone, so it was not run. Do not send it again unless your owner asks."
        : code === "phone_released"
          ? "You left the iPhone queue (phone release), so this waiting command was not run."
          : code === "phone_waits_limit"
            ? `You already have ${PHONE_LOCK.waitsPerParty} commands waiting for the iPhone. Wait for them, or stop them, before you send another.`
            : code === "phone_busy"
          ? `The iPhone stayed busy for an hour — you left the queue${why ? ` (${why})` : ""}. Try again later.`
          : `Waiting for the iPhone${position > 0 ? ` — you are number ${position} in the queue` : ""}${why ? ` (${why})` : ""}.`;
    return { ok: false, code, retry: code === "phone_wait", message, position, lock, waitedMs: this.now() - started };
  }

  /** 这一方此刻在等、或回过 `phone_wait` 还没放行的全部请求：记成拒（`code`），再来同一条一律照此拒。 */
  private refuseWaits(r: Room, partyId: string | null, code: "emergency_stop" | "phone_released", at: number): void {
    for (const w of r.queue) if (w.requestId && (partyId === null || w.party.id === partyId)) r.refused.set(w.requestId, { code, at });
    for (const [id, x] of r.inflight) if (partyId === null || x.party === partyId) r.refused.set(id, { code, at });
    for (const [id, x] of r.waiting) if (partyId === null || x.party === partyId) {
      r.refused.set(id, { code, at });
      r.waiting.delete(id);
    }
  }

  /** 持锁方的作业已派出：作业没结束之前锁不放，也不借给推送记录。 */
  noteJob(roomId: string, partyId: string, jobId: string): void {
    const h = this.rooms.get(roomId)?.holder;
    if (!h || h.party.id !== partyId) return;
    h.jobs.add(jobId);
    h.startingUntil = 0;
    h.idleSince = null;
  }

  /** 持锁方自己放锁。不是它持锁 ⇒ 若在排队就出队。回它原来的位置（0 = 持锁，n = 队里第 n，-1 = 都不是）。 */
  release(roomId: string, partyId: string, why = "released"): number {
    const r = this.rooms.get(roomId);
    if (!r) return -1;
    if (r.holder?.party.id === partyId) {
      this.drop(roomId, r, why);
      return 0;
    }
    const i = r.queue.findIndex((w) => w.party.id === partyId);
    if (i < 0) return -1;
    // 出队：它还在等 / 在重问之间的命令一并作废（再来回 phone_released），不然 CLI 下一次重问又排回去拿到锁
    this.refuseWaits(r, partyId, "phone_released", this.now());
    r.queue.splice(i, 1);
    this.notify(r);
    return i + 1;
  }

  /** 急停：排着的席位一律出队；此刻在等的请求之后再来也拒（`emergency_stop`）。持锁方不变。 */
  emergencyStop(roomId: string): number {
    const r = this.rooms.get(roomId);
    if (!r) return 0;
    const at = this.now();
    // 排队的、持锁方在等人停手 / 借用结束的、并发的（inflight）、CLI 两次重问之间的（waiting）：都记成拒；没带 requestId 的按代数（generation）认
    this.refuseWaits(r, null, "emergency_stop", at);
    r.generation += 1;
    const n = r.queue.length;
    r.queue = [];
    if (n) log.warn("phone lock queue cleared by emergency stop", { room: roomId, waiters: n });
    this.notify(r);
    return n;
  }

  /** 主人在实时画面里点按了：席位的作业等 `humanQuietMs`。 */
  noteHuman(roomId: string): void {
    this.room(roomId).humanAt = this.now();
  }

  /**
   * 推送记录要读通知中心：等到没被借、人停手了、持锁方（有的话）没有作业在跑 ⇒ 借到（回 true），读完必须 `giveBack`。
   * 至多等 `waitMs`（回 false：这次不读，下次再来）。
   */
  async borrow(roomId: string, waitMs: number): Promise<boolean> {
    const deadline = this.now() + waitMs;
    for (;;) {
      const r = this.room(roomId);
      if (this.closed) return false;
      if (!r.lent && !this.humanUntil(r) && !this.draining(r) && (!r.holder || !this.holderWorking(r.holder))) {
        r.lent = this.now();
        return true;
      }
      const left = deadline - this.now();
      if (left <= 0) return false;
      await this.nap(r, Math.min(1_000, left));
    }
  }

  /** 主机此刻没有席位的作业要跑（没被借、持锁方没有作业在跑或刚放行）：推送记录的等待作业这时才起（genkiai-assist 一次只跑一个作业）。 */
  hostFree(roomId: string): boolean {
    const r = this.rooms.get(roomId);
    return !r || (!r.lent && !this.draining(r) && (!r.holder || !this.holderWorking(r.holder)));
  }

  /** 没有席位持锁、也没有在排的：推送记录只在这时划掉通知（划掉要多操作十几秒，不插进席位的两条作业之间）。 */
  unclaimed(roomId: string): boolean {
    const r = this.rooms.get(roomId);
    return !r || (!r.holder && !r.queue.length);
  }

  giveBack(roomId: string): void {
    const r = this.rooms.get(roomId);
    if (!r?.lent) return;
    r.lent = null;
    this.notify(r);
  }

  /** 房间没了（主人被删 / 连接删了）：清掉它的锁与队，等着的请求醒来自己判。 */
  forget(roomId: string): void {
    const r = this.rooms.get(roomId);
    if (!r) return;
    this.rooms.delete(roomId);
    this.notify(r);
  }

  /** 定时：持锁方不忙满 `idleReleaseMs` / 轮到了没来取满 `claimMs` ⇒ 放；排队的席位不忙了 ⇒ 出队；锁空着 ⇒ 交给队首。 */
  sweep(): void {
    const at = this.now();
    for (const [roomId, r] of this.rooms) {
      const before = r.queue.length;
      const usable = (id: string): boolean => this.deps.eligible?.(id) ?? true;
      r.queue = r.queue.filter((w) => this.deps.busy(w.party.id) && usable(w.party.id));
      if (r.queue.length !== before) log.info("phone lock queue: waiters left (turn ended or no longer allowed)", { room: roomId, left: before - r.queue.length });
      const h = r.holder;
      if (h) {
        if (!usable(h.party.id)) this.drop(roomId, r, "not_allowed");
        else if (!h.claimed && at - h.since >= PHONE_LOCK.claimMs && !this.holderWorking(h)) this.drop(roomId, r, "not_claimed");
        else if (this.deps.busy(h.party.id) || this.holderWorking(h)) h.idleSince = null;
        else {
          h.idleSince ??= at;
          if (at - h.idleSince >= PHONE_LOCK.idleReleaseMs) this.drop(roomId, r, "idle");
        }
      }
      this.grantNext(roomId, r);
      for (const [id, x] of r.refused) if (at - x.at >= PHONE_LOCK.stoppedKeepMs) r.refused.delete(id);
      for (const [id, x] of r.waiting) if (at - x.at >= PHONE_LOCK.stoppedKeepMs) r.waiting.delete(id);
      if (!r.holder && !r.queue.length && !r.lent && !this.humanUntil(r) && !r.wake.size && !this.draining(r) && !r.refused.size && !r.inflight.size && !r.waiting.size && !r.generation) this.rooms.delete(roomId);
      else this.notify(r);
    }
  }

  close(): void {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    for (const r of this.rooms.values()) this.notify(r);
  }
}
