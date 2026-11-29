/**
 * 席位 root 通道的**状态机**（2026-09-25 W2，决议 38）：放行表 / 审计表 / 挂起中的审批卡。
 *
 * 判定顺序（`decide`）：本项目有效时间窗 → 命中命令键、未用过的一次性放行（原子消费）→ 同命令键已有挂着的卡（挂上去，
 * 不重复弹）→ 弹新卡（`AskRegistry.registerLocal`，adminOnly、**不绑轮活性**、推送只给 owner）。等待 ≤ `waitMs`
 * （helper 报的，服务端封顶 85 s）：到点没答 ⇒ 202 `pending`，卡留着；作答 ⇒ 建放行行（哪怕此刻已没人在等 ——
 * `once` 留 30 分钟给重跑那一条），等着的请求各自拿结果（`once` 只有第一个消费成功的放行）。
 *
 * 纯判据（命令键、包层、卡面、作答解析）在 `seat-root.ts`；HTTP 形状在 http.ts `/internal/seat/root` 与 `/api/seat-root*`。
 * 挂起的卡只在内存里（AskRegistry 同样）：Studio 重启后卡消失，helper 下一次请求会重新弹一张 —— 放行表在 db 里不丢。
 */
import type { AskAttribution } from "@genkiai-studio/shared/ask-origin";
import type { MachineId } from "@genkiai-studio/shared/agent-protocol";
import type { SeatRootAuditRow, SeatRootGrantRow, StudioDb } from "./db.js";
import { newId } from "./ids.js";
import type { AskRegistry } from "./internal-ask.js";
import { createLogger } from "./log.js";
import {
  SEAT_ROOT_MAX_PENDING,
  SEAT_ROOT_ONCE_TTL_MS,
  SEAT_ROOT_RETENTION_MS,
  SEAT_ROOT_WAIT_MAX_MS,
  SEAT_ROOT_WINDOW_MS,
  buildSeatRootCard,
  commandKey,
  commandPreview,
  describeSeatRootActor,
  parseSeatRootAnswer,
  wrapperOf,
  type SeatRootActor,
  type SeatRootCommand,
  type SeatRootGrantKind,
} from "./seat-root.js";

const log = createLogger("seat-root");

type GateDb = Pick<
  StudioDb,
  | "seatRootGrantInsert"
  | "seatRootGrant"
  | "seatRootActiveWindow"
  | "seatRootMatchOnce"
  | "seatRootConsume"
  | "seatRootRevoke"
  | "seatRootActiveGrants"
  | "seatRootAuditInsert"
  | "seatRootAuditRecent"
  | "seatRootPurge"
  | "getUserById"
>;

export interface SeatRootGateDeps {
  db: GateDb;
  asks: Pick<AskRegistry, "registerLocal">;
  /** 全部 owner 的 userId（`resolveOwnerUserIds`）—— 卡的推送受众。 */
  owners: () => readonly string[];
  now?: () => number;
}

export interface SeatRootRequest {
  projectId: string;
  projectName: string;
  seat: "engine" | "chat";
  attribution: AskAttribution;
  /** 这一轮替谁跑（服务端解析）；没有"人"= null。 */
  actor: SeatRootActor | null;
  cmd: SeatRootCommand;
  /** helper 愿意等多久（ms）；0 = 不等（老 helper）。服务端封顶 SEAT_ROOT_WAIT_MAX_MS。 */
  waitMs: number;
  /** 聊天里最近一句人话（卡上「这一轮在做什么」）。 */
  latestHuman: string | null;
  /** 3-2 · 发起这一轮的席位所在的机器（准入验过的会话 token 里的）：卡记它，那台机器失去控制面时按同一句撤回。 */
  machine: MachineId;
}

type ActorOut = { id: string; name: string } | null;
/** 每种结果都带 actor（有的话）：机器上 /var/log/genkiai-seat-sudo.log 那一行要记得住是谁的轮。 */
export type SeatRootOutcome =
  | { status: 200; body: { granted: true; actor: ActorOut; grant: { id: string; kind: SeatRootGrantKind; approvedBy: string } } }
  | { status: 202; body: { granted: false; code: "pending"; askId: string; message: string; actor: ActorOut } }
  | { status: 403; body: { granted: false; code: "denied" | "withdrawn" | "once_consumed"; message: string; decidedBy?: string; actor: ActorOut } }
  | { status: 429; body: { granted: false; code: "too_many_pending"; message: string; actor: ActorOut } };

/** 一张挂着的审批卡：同命令键的后续请求挂到同一张上。 */
interface PendingCard {
  askId: string;
  projectId: string;
  key: string;
  /** 卡作答后的结果（放行行 / 拒绝 / 撤回），所有等着的请求共享。 */
  settled: Promise<CardResult>;
}

type CardResult = { kind: "grant"; grant: SeatRootGrantRow } | { kind: "deny"; reason: string; by: { id: string; name: string } } | { kind: "withdrawn"; reason: string };

export interface SeatRootGrantView {
  id: string;
  projectId: string;
  kind: SeatRootGrantKind;
  command: string | null;
  cwd: string | null;
  approvedBy: string;
  approvedAt: number;
  expiresAt: number;
}

export interface SeatRootAuditView {
  id: string;
  ts: number;
  seat: string;
  origin: string;
  actor: string | null;
  command: string;
  cwd: string | null;
  wrapper: string | null;
  result: string;
  grantId: string | null;
  decidedBy: string | null;
  reason: string | null;
}

export class SeatRootGate {
  private readonly pending = new Map<string, PendingCard>();
  private readonly now: () => number;

  constructor(private readonly deps: SeatRootGateDeps) {
    this.now = deps.now ?? (() => Date.now());
  }

  /** `admitSeatRoot` / 子树时刻把请求拒在门外时也留一行审计（报告 §7.1 ⑤「每次请求和判定」）。 */
  recordRefusal(input: { projectId: string; seat: string; cmd: SeatRootCommand; code: string }): void {
    this.audit({ projectId: input.projectId, seat: input.seat, origin: "-", actor: null, cmd: input.cmd, result: `refused:${input.code}`, grantId: null, decidedBy: null, askId: null });
  }

  async decide(req: SeatRootRequest): Promise<SeatRootOutcome> {
    const now = this.now();
    const key = commandKey(req.projectId, req.cmd);
    const origin = req.attribution.origin;
    const actorOut = req.actor ? { id: req.actor.id, name: req.actor.name } : null;
    const base = { projectId: req.projectId, seat: req.seat, origin, actor: req.actor, cmd: req.cmd };

    // ① 时间窗
    const window = this.deps.db.seatRootActiveWindow(req.projectId, now);
    if (window) {
      this.audit({ ...base, result: "granted:window", grantId: window.id, decidedBy: window.approved_by, askId: null });
      log.info("seat root granted by window", { projectId: req.projectId, grant: window.id, kind: window.kind, actor: req.actor?.name ?? null, argv: commandPreview(req.cmd) });
      return { status: 200, body: { granted: true, actor: actorOut, grant: { id: window.id, kind: window.kind, approvedBy: window.approved_by_name } } };
    }
    // ② 一次性放行（原子消费）
    const once = this.deps.db.seatRootMatchOnce(req.projectId, key, now);
    if (once && this.deps.db.seatRootConsume(once.id, now)) {
      this.audit({ ...base, result: "granted:once", grantId: once.id, decidedBy: once.approved_by, askId: null });
      log.info("seat root granted by one-time approval", { projectId: req.projectId, grant: once.id, actor: req.actor?.name ?? null, argv: commandPreview(req.cmd) });
      return { status: 200, body: { granted: true, actor: actorOut, grant: { id: once.id, kind: "once", approvedBy: once.approved_by_name } } };
    }
    // ③ 同命令的卡已挂着 ⇒ 挂上去；④ 否则弹新卡
    let card = this.pending.get(key);
    if (!card) {
      const open = [...this.pending.values()].filter((c) => c.projectId === req.projectId).length;
      if (open >= SEAT_ROOT_MAX_PENDING) {
        this.audit({ ...base, result: "refused:too_many_pending", grantId: null, decidedBy: null, askId: null });
        return {
          status: 429,
          body: { granted: false, code: "too_many_pending", actor: actorOut, message: `${open} root requests from this project are already waiting for the Space owner — do not keep retrying; wait for them to be answered.` },
        };
      }
      card = this.openCard(req, key);
    }
    const waitMs = Math.max(0, Math.min(req.waitMs, SEAT_ROOT_WAIT_MAX_MS));
    const result = await raceTimeout(card.settled, waitMs);
    if (result === null) {
      this.audit({ ...base, result: "pending", grantId: null, decidedBy: null, askId: card.askId });
      return {
        status: 202,
        body: {
          granted: false,
          code: "pending",
          askId: card.askId,
          actor: actorOut,
          message:
            "the Space owner has been sent an approval card but has not answered yet. Rerun this exact command from the same directory after they approve (an \"Allow once\" approval stays valid for 30 minutes, single use).",
        },
      };
    }
    if (result.kind === "deny") {
      this.audit({ ...base, result: "denied", grantId: null, decidedBy: result.by.id, askId: card.askId, reason: result.reason || null });
      return { status: 403, body: { granted: false, code: "denied", actor: actorOut, message: `the Space owner declined this root request${result.reason ? ` (${result.reason})` : ""}.`, decidedBy: result.by.name } };
    }
    if (result.kind === "withdrawn") {
      this.audit({ ...base, result: "withdrawn", grantId: null, decidedBy: null, askId: card.askId, reason: result.reason.slice(0, 200) });
      return { status: 403, body: { granted: false, code: "withdrawn", actor: actorOut, message: result.reason } };
    }
    // 放行了：时间窗直接放；once 只有第一个消费成功的请求放（并发两条同命令只跑一条）
    const grant = result.grant;
    if (grant.kind === "once" && !this.deps.db.seatRootConsume(grant.id, this.now())) {
      this.audit({ ...base, result: "refused:once_consumed", grantId: grant.id, decidedBy: grant.approved_by, askId: card.askId });
      return { status: 403, body: { granted: false, code: "once_consumed", actor: actorOut, message: "the owner allowed this command once and a parallel request already used that approval — ask again." } };
    }
    // 等着的请求拿到的结果与「稍后再来命中放行」同一口径（granted:once / granted:window）；卡本身的决定另有 card:* 一行（settle）
    this.audit({ ...base, result: grant.kind === "once" ? "granted:once" : "granted:window", grantId: grant.id, decidedBy: grant.approved_by, askId: card.askId });
    return { status: 200, body: { granted: true, actor: actorOut, grant: { id: grant.id, kind: grant.kind, approvedBy: grant.approved_by_name } } };
  }

  private openCard(req: SeatRootRequest, key: string): PendingCard {
    const face = buildSeatRootCard({
      projectName: req.projectName,
      requestedBy: describeSeatRootActor(req.actor, req.attribution),
      origin: req.attribution.origin,
      latestHuman: req.latestHuman,
      cmd: req.cmd,
    });
    let by: { id: string; name: string } | null = null;
    const { ask, answer } = this.deps.asks.registerLocal({
      projectId: req.projectId,
      header: face.header,
      question: face.question,
      options: face.options,
      multiSelect: false,
      adminOnly: true,
      // 决议 B-F1（第5轮）：提权卡的作答收窄到本 Space 指定创作者（与下方 `owners()` 推送受众同一集合）。
      spaceAdminOnly: true,
      seat: null,
      audience: this.deps.owners(),
      machine: req.machine,
      // 谁点的：registry 在 resolve 之前先喊一声（撤回 / 过期不喊 ⇒ 留 null）
      onAnswered: (who) => {
        by = { id: who.id ?? "-", name: who.name };
      },
    });
    log.info("seat root approval card opened", { projectId: req.projectId, askId: ask.id, actor: req.actor?.name ?? null, origin: req.attribution.origin, argv: commandPreview(req.cmd), cwd: req.cmd.cwd });
    const settled = answer.then((raw) => this.settle(req, key, ask.id, raw, by));
    const card: PendingCard = { askId: ask.id, projectId: req.projectId, key, settled };
    this.pending.set(key, card);
    return card;
  }

  /** 卡作答 ⇒ 建放行行 / 记拒绝；不管此刻还有没有 helper 在等（`once` 留给 30 分钟内的重跑）。 */
  private settle(req: SeatRootRequest, key: string, askId: string, raw: string, answeredBy: { id: string; name: string } | null): CardResult {
    this.pending.delete(key);
    const parsed = parseSeatRootAnswer(raw);
    const by = answeredBy ?? { id: "-", name: "owner" };
    // 卡的决定本身一行（不管此刻有没有人等）：card:approved:<kind> / card:denied / card:withdrawn
    const cardBase = { projectId: req.projectId, seat: req.seat, origin: req.attribution.origin, actor: req.actor, cmd: req.cmd, askId };
    if (parsed.kind === "withdrawn") {
      log.info("seat root approval card withdrawn", { projectId: req.projectId, askId });
      this.audit({ ...cardBase, result: "card:withdrawn", grantId: null, decidedBy: null, reason: parsed.reason.slice(0, 200) });
      return { kind: "withdrawn", reason: parsed.reason };
    }
    if (parsed.kind === "deny") {
      log.info("seat root denied by owner", { projectId: req.projectId, askId, by: by.name, reason: parsed.reason.slice(0, 200) });
      // 自由文本 = 拒 + 原话（audit @ 65863bd6 #2：原话进审计行，不只进日志 / 回包）；按钮 Deny 没有原话
      const reason = parsed.reason === "Deny" ? "" : parsed.reason.slice(0, 200);
      this.audit({ ...cardBase, result: "card:denied", grantId: null, decidedBy: by.id, reason: reason || null });
      return { kind: "deny", reason, by };
    }
    const now = this.now();
    const grant: SeatRootGrantRow = {
      id: newId("rg"),
      project_id: req.projectId,
      kind: parsed.kind,
      command_key: parsed.kind === "once" ? key : null,
      argv_preview: commandPreview(req.cmd),
      cwd: req.cmd.cwd,
      approved_by: by.id,
      approved_by_name: by.name,
      approved_at: now,
      expires_at: now + (parsed.kind === "once" ? SEAT_ROOT_ONCE_TTL_MS : SEAT_ROOT_WINDOW_MS[parsed.kind]),
      used_at: null,
      revoked_at: null,
      revoked_by: null,
    };
    this.deps.db.seatRootGrantInsert(grant);
    this.audit({ ...cardBase, result: `card:approved:${grant.kind}`, grantId: grant.id, decidedBy: by.id });
    log.info("seat root approved", { projectId: req.projectId, askId, grant: grant.id, kind: grant.kind, by: by.name, expiresAt: grant.expires_at });
    return { kind: "grant", grant };
  }

  /** Status 页：生效中的放行（时间窗 + 未用的 once）；`projectId` 空 = 全部项目。 */
  activeGrants(projectId: string | null): SeatRootGrantView[] {
    return this.deps.db.seatRootActiveGrants(projectId, this.now()).map((g) => ({
      id: g.id,
      projectId: g.project_id,
      kind: g.kind,
      command: g.kind === "once" ? g.argv_preview : null,
      cwd: g.kind === "once" ? g.cwd : null,
      approvedBy: g.approved_by_name,
      approvedAt: g.approved_at,
      expiresAt: g.expires_at,
    }));
  }

  recentAudit(projectId: string, limit = 50): SeatRootAuditView[] {
    return this.deps.db.seatRootAuditRecent(projectId, Math.max(1, Math.min(limit, 200))).map((r) => ({
      id: r.id,
      ts: r.ts,
      seat: r.seat,
      origin: r.origin,
      actor: r.actor_name,
      command: r.argv_preview,
      cwd: r.cwd,
      wrapper: r.wrapper,
      result: r.result,
      grantId: r.grant_id,
      decidedBy: r.decided_by ? (this.deps.db.getUserById(r.decided_by)?.name ?? r.decided_by) : null,
      reason: r.reason ?? null,
    }));
  }

  /** 撤销（本 Space 指定创作者 · `isSpaceAdmin`，与作答 / 读取 root 卡同一集合）：只对还生效的放行有效；撤了之后下一次请求立刻重新弹卡。 */
  revoke(id: string, by: { id: string; name: string }): { ok: true; grant: SeatRootGrantRow } | { ok: false; code: "no_grant" | "not_active" } {
    const grant = this.deps.db.seatRootGrant(id);
    if (!grant) return { ok: false, code: "no_grant" };
    if (!this.deps.db.seatRootRevoke(id, this.now(), by.id)) return { ok: false, code: "not_active" };
    this.audit({ projectId: grant.project_id, seat: "-", origin: "-", actor: null, cmd: { argv: [], cwd: grant.cwd, targetUser: null, legacyPreview: grant.argv_preview }, result: `revoked:${grant.kind}`, grantId: grant.id, decidedBy: by.id, askId: null });
    log.info("seat root grant revoked", { projectId: grant.project_id, grant: grant.id, kind: grant.kind, by: by.name });
    return { ok: true, grant: { ...grant, revoked_at: this.now(), revoked_by: by.id } };
  }

  /** 保留期（180 天）外的审计与放行清掉；启动一次 + 每 24 h。 */
  purge(): number {
    const n = this.deps.db.seatRootPurge(this.now() - SEAT_ROOT_RETENTION_MS);
    if (n) log.info("seat root records purged", { rows: n });
    return n;
  }

  pendingCount(projectId?: string): number {
    return [...this.pending.values()].filter((c) => !projectId || c.projectId === projectId).length;
  }

  private audit(input: { projectId: string; seat: string; origin: string; actor: SeatRootActor | null; cmd: SeatRootCommand; result: string; grantId: string | null; decidedBy: string | null; askId: string | null; reason?: string | null }): void {
    const wrap = wrapperOf(input.cmd.argv);
    const row: SeatRootAuditRow = {
      id: newId("ra"),
      project_id: input.projectId,
      ts: this.now(),
      seat: input.seat,
      origin: input.origin,
      actor_id: input.actor?.id ?? null,
      actor_name: input.actor?.name ?? null,
      argv_preview: commandPreview(input.cmd),
      cwd: input.cmd.cwd,
      target_user: input.cmd.targetUser,
      wrapper: wrap.kind === "none" ? null : `${wrap.kind}:${wrap.via}`,
      result: input.result,
      grant_id: input.grantId,
      decided_by: input.decidedBy,
      ask_id: input.askId,
      reason: input.reason ?? null,
    };
    try {
      this.deps.db.seatRootAuditInsert(row);
    } catch (err) {
      log.warn("seat root audit insert failed", { err: String(err) });
    }
  }
}

/** `settled` 先到 ⇒ 结果；`ms` 先到 ⇒ null。`ms` = 0 直接 null（不等）。 */
function raceTimeout<T>(p: Promise<T>, ms: number): Promise<T | null> {
  if (ms <= 0) return Promise.resolve(null);
  return new Promise<T | null>((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      () => {
        clearTimeout(timer);
        resolve(null);
      },
    );
  });
}
