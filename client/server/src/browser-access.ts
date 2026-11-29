/**
 * 按人云浏览器（`lv-*`，存着那个人的第三方登录态）的准入：一轮只开**这一轮替谁跑的那个人**的浏览器。
 *
 * 病灶：从前判据是「这个单元看得见哪些人」—— 项目所属队的全部成员加全体 Admin（owner 恒在内）。任何成员在项目聊天里驱动席位、
 * 或席位被提示注入，就能经 CDP 接上别人（含 owner）已登录的浏览器；浏览器没开也行，`/internal/browser-state` 的 restore 用同一张名单，
 * 能以别人的指纹重开并把 cookie 灌回去。「按请求人使用」只写在提示词里，指纹还是由 userId 确定性推出来的。
 *
 * 现在：
 *   - **发起人**（`principal`）是起轮方报给注册表的服务端记录 —— 发消息的那个人 / 定时任务的创建者 / 队列项的提交人 / Assistant 房间里
 *     起轮的那个人。不取自席位能改的任何输入；席位署名的消息（Assistant 交接 brief）、对账轮、多人提交拼成的一组队列项没有发起人
 *     ⇒ 这一轮一只 `lv-*` 都没有。编排续航轮沿用带起它的那条 @ 的发起人（同一件事的后续）。
 *   - 一轮要答的是**一组**未读消息时（忙时攒下的几个人的话一次读进来），发起人按整组判（`principalOfMessages`）：全组出自同一位真人才有；
 *     几个人拼成的一组没有 —— 「最后说话的那个人」不够，前面那位的指示会跟着进他的浏览器。
 *   - 轮内并入的发言人**不算**发起人（否则挂着一轮等主人开口就够了）；并入的若**不是**发起人本人，发起人当场撤掉、这一轮余下的时间
 *     不再有（`cloudBrowserWithdrawnLine` 写进并入帧）—— 别人的指示不能借着已经开着的那只浏览器跑。还要用就走下面的同意卡。
 *     已经听过的旧消息仍在模型的上下文里，这一条管不到：它约束的是「谁能带着某人的浏览器起一轮 / 留在一轮里」。
 *   - **别人的浏览器**要那个人本人在卡上点同意：席位照常发 `ask_user { browserTakeover, browserUserId }`，目标不是发起人且还没同意过 ⇒
 *     宿主把它换成一张自己拟文案的同意卡（只有那个人答得了，http.ts `askBrowserFlags`），点了 `BROWSER_CONSENT_ALLOW` 才记一笔，按轮有效。
 *   - 轮一结束，发起人与同意一起失效：下面每个判定都从「此刻活着的轮」现查，不存「曾经放行过」。
 *
 * 三个判定点同吃这一份，都**按轮**判：CDP 网关的 `/json/version`、upgrade、状态页过滤（接入端每个请求经 `cloak.admit` 回问，studio.ts 的 policy）
 * 与 `/internal/browser-state` 的 restore（http.ts）。网关的 token 只认得出**单元**，而同一个单元可以同时有几个人的轮在跑（对话席 / 定时席 /
 * 引擎席）—— 所以席位随每个网关请求出示轮 nonce（`GENKIAI_TURN_KEY`，skills/cloak-browser/cdp.mjs 的 `turn` 参数），网关只拿到**那一轮**开着的
 * 那几只。不出示 nonce 的请求一只 `lv-*` 都拿不到。
 *
 * 写明的剩余：轮 nonce 在席位进程的环境里，同一单元的进程同一个 uid —— 成员甲的席位去读成员乙席位进程的环境（`/proc/<pid>/environ`）就拿得到
 * 乙那一轮的 nonce。这是单元内的偷凭据（ask 卡归属、浏览器态 restore 同受它限），按轮判挡的是「报一个 `--id` 就接得上」。
 */
import { staffRoomKey } from "@genkiai-studio/shared/protocol";
import { liveViewFingerprint } from "./live-view.js";
import { createLogger } from "./log.js";

const log = createLogger("browser-access");

/** 起轮方报给注册表的那一位：这一轮替谁跑（userId）。只进服务端的轮归属，不上卡、不进线协议。 */
export interface BrowserBound {
  browserFor?: string;
}

/**
 * 一轮在云浏览器准入里的身份。`turnId` 空串 = 起轮方没给（旧调用方 / 冒烟桩）：发起人照认，同意记不上。
 * `room` 由 `BrowserAccess` 在查出这一轮时填上（各注册表不填）：同意按「房间 + 轮」记，两个房间撞了同一个 turnId 也串不了。
 */
export interface BrowserTurn {
  turnId: string;
  principal: string | null;
  room?: string;
}

/**
 * 一条消息的作者 / 一个任务的创建者能不能当发起人：真人账号，且账号还在。席位署名（`staff:<id>`）、系统署名（assistant / system …）
 * 在 users 表里都查不到 ⇒ undefined。**不**走 `meta.onBehalfOf`：那是「卡该给谁答」的归属，不是「这一轮是谁亲手发起的」。
 */
export function humanPrincipal(db: BrowserAccessDeps["db"], userId: string | null | undefined): string | undefined {
  return userId && db.getUserById(userId) ? userId : undefined;
}

/**
 * 一轮要答的那一组消息（未读水位之上的发言）的发起人：**全组出自同一位真人**、且没有一条是定时带起的 ⇒ 那个人；
 * 空组、几个人拼成的一组、掺了席位署名的 ⇒ undefined。调用方先把系统 / AI 自己的话滤掉再传进来。
 */
export function principalOfMessages(
  db: BrowserAccessDeps["db"],
  messages: ReadonlyArray<{ authorId: string; meta?: Record<string, unknown> | null }>,
): string | undefined {
  const first = messages[0]?.authorId;
  if (!first || messages.some((m) => m.authorId !== first || !!m.meta?.["cron"])) return undefined;
  return humanPrincipal(db, first);
}

/**
 * A4-1 · 一张**面向模型**的卡所属那一轮的云浏览器发起人把手：读此刻的发起人 + 当场撤回。
 * 起轮方在注册这张卡时按**自己那条注册表**绑定（引擎席 = ProjectSessionManager、项目对话席 = ChatTurnRegistry、
 * Assistant 席 = StaffManager 各一份，键也各不同 —— projectId / 轮 nonce / staffId），ws-hub 的作答路径只认这个接口、
 * 不必知道卡出自哪条席。只有 `modelFacing` 的卡绑；`registerLocal` 程序卡不绑（撤了会误伤在场的无关浏览器轮）。
 * 两个闭包都在**作答那一刻**现查注册表（轮已结束 ⇒ 都回 null），与本文件各判定「从此刻活着的轮现查」同口径。
 */
export interface BrowserPrincipalHandle {
  /** 此刻这一轮替谁开着云浏览器（没有活轮 / 本来就没有发起人 ⇒ null）。 */
  principal(): string | null;
  /** 当场撤掉这一轮的发起人；撤掉了返回原发起人，没有活轮 / 没有 ⇒ null。 */
  drop(): string | null;
}

/**
 * 2026-10-10 · 成员邮箱（research/asst-mailbox-plan-2026-10-10.md §7.2）在**项目席**的一轮里绑定的那只邮箱：本轮第一次 `genkiai-mail`
 * 由发起人在选择卡上选定（http.ts `handleInternalMail`），之后同一轮复用、不再弹卡；新的一轮重选。存在轮记录上（对话席 = ChatTurnRegistry 的
 * entry、引擎席 = ProjectSessionManager 的 state），带 `turnId` —— 只有 turnId 对得上此刻那一轮才算数（轮一换自然失效，与发起人同口径）。
 * `withdrawn` = 选择卡被别人答 / 撤回 / 发起人没选任何一项 ⇒ 这一轮余下的时间邮箱不可用（403 `not_principal_turn`）。
 */
export type TurnMailBinding = { userId: string } | { withdrawn: true };

/** 别人的话并进了这一轮、发起人的浏览器就地收回：并入帧用这一行告诉模型，免得它拿着旧名单去撞 403。 */
export function cloudBrowserWithdrawnLine(principal: { id: string; name: string }): string {
  return `[Cloud browser: ${principal.name}'s browser (\`--id ${liveViewFingerprint(principal.id)}\`) was open to this turn and is now CLOSED to it — a message from someone else joined the turn. If the task still needs it, call \`ask_user\` with \`browserTakeover: true\` and \`browserUserId: ${principal.id}\`; ${principal.name} approves on their own card.]\n`;
}

export const BROWSER_CONSENT_ALLOW = "Allow for this task";
export const BROWSER_CONSENT_DENY = "Don't allow";
export const BROWSER_CONSENT_HEADER = "Browser access";

/** 同意只在那一轮活着时有用，轮末不主动清 —— 这张表封顶，老的先出。 */
const GRANT_CAP = 512;
/** 审计签名表（房间 + 轮 nonce → 上一次的放行集合；restore 的是房间 + 轮 nonce + 指纹 → 上一次放行的那一轮）：轮结束后没有请求再来问就清不掉，同样封顶。 */
const SEEN_CAP = 512;

/** restore 被拒的原因：会话键认不出房间 / 出示的 nonce 不是这个房间此刻活着的轮 / 这一轮没开这只。 */
export type RestoreDenial = "no_room" | "no_turn" | "not_participant";

export interface BrowserAccessDeps {
  chatTurns: { browserTurnOf(projectId: string, key: string): BrowserTurn | null };
  sessions: { engineBrowserTurn(projectId: string, key?: string): BrowserTurn | null };
  staff: { browserTurnOf(staffId: string, key?: string): BrowserTurn | null };
  db: { getUserById(id: string): { id: string; name: string } | null | undefined };
}

const STAFF_ROOM_PREFIX = staffRoomKey("");

export class BrowserAccess {
  /** 房间 + turnId → 这一轮里点过同意的人。 */
  private readonly grants = new Map<string, Set<string>>();
  /** 房间 + 轮 nonce → 上一次算出的放行集合的签名（只在变化时记一行审计）。 */
  private readonly lastSeen = new Map<string, string>();
  /** 房间 + 轮 nonce + 指纹 → 上一次放行时那一轮的签名（turnId + 发起人）：同一轮再放行审计降 debug。 */
  private readonly restoreSeen = new Map<string, string>();

  constructor(private readonly deps: BrowserAccessDeps) {}

  /** 出示的轮 nonce 指的那一轮（对话席 / 定时席 / 引擎席 / Assistant 对话席）；不是这个房间此刻活着的轮 ⇒ null。 */
  turnOf(room: string, turnKey: string): BrowserTurn | null {
    if (!turnKey) return null;
    const turn = room.startsWith(STAFF_ROOM_PREFIX)
      ? this.deps.staff.browserTurnOf(room.slice(STAFF_ROOM_PREFIX.length), turnKey)
      : (this.deps.chatTurns.browserTurnOf(room, turnKey) ?? this.deps.sessions.engineBrowserTurn(room, turnKey));
    return turn ? { ...turn, room } : null;
  }

  /** 同意表的键：房间 + 轮。没有 turnId（记不上）⇒ null。 */
  private grantKey(turn: BrowserTurn): string | null {
    return turn.turnId ? `${turn.room ?? ""}\u0000${turn.turnId}` : null;
  }

  /** 这一轮开着谁的浏览器：发起人 + 本轮点过同意的人（账号已不在的不算）。 */
  usersOf(turn: BrowserTurn): string[] {
    const out = new Set<string>();
    if (turn.principal && this.deps.db.getUserById(turn.principal)) out.add(turn.principal);
    const key = this.grantKey(turn);
    for (const id of (key ? this.grants.get(key) : undefined) ?? []) if (this.deps.db.getUserById(id)) out.add(id);
    return [...out];
  }

  allows(turn: BrowserTurn, userId: string): boolean {
    return this.usersOf(turn).includes(userId);
  }

  /**
   * 网关那条路：出示的轮 nonce 指的**那一轮**此刻开着的指纹。nonce 没出示 / 不是这个房间此刻活着的轮 ⇒ 空 —— 一个单元里同时活着几个人的轮时，
   * 各轮只拿得到自己的那几只（给房间各活轮的并集，成员甲的轮就接得上成员乙的浏览器）。集合变了记一行（谁的轮、开了哪几只）；
   * 接入端每个请求都回问，所以这一行的时间就是「这一轮第一次带着这份放行集合碰网关」的时间。
   */
  fingerprintsForTurn(room: string, unit: string, turnKey: string | null): string[] {
    if (!turnKey) return [];
    const turn = this.turnOf(room, turnKey);
    const fingerprints = turn ? this.usersOf(turn).map((id) => liveViewFingerprint(id)).sort() : [];
    const seenKey = `${room}\u0000${turnKey}`;
    const before = this.lastSeen.get(seenKey);
    const signature = `${turn?.turnId ?? ""}:${turn?.principal ?? ""}|${fingerprints.join(",")}`;
    // 从没开过、现在也没有 ⇒ 不记也不留状态（没有 lv 的轮每个 CDP 请求都会走到这里）
    if (before !== signature && (fingerprints.length > 0 || before !== undefined)) {
      log.info("cloud browser access", { unit, room, turn: turn ? { turnId: turn.turnId || null, principal: turn.principal } : null, fingerprints });
    }
    if (fingerprints.length === 0) this.lastSeen.delete(seenKey);
    else {
      if (before === undefined && this.lastSeen.size >= SEEN_CAP) {
        const oldest = this.lastSeen.keys().next().value;
        if (oldest !== undefined) this.lastSeen.delete(oldest);
      }
      this.lastSeen.set(seenKey, signature);
    }
    return fingerprints;
  }

  /**
   * `/internal/browser-state` 的 restore 那条路：出示的 nonce 指的那一轮此刻开着这只指纹才放行（与网关同一套 `turnOf` / `usersOf`）。
   * 审计一行 `cloud browser restore`：拒绝每次都记、带 reason；放行只有（房间, 轮, 指纹）的第一次 INFO —— 席位每个 cloak-browser 进程
   * 连浏览器都先发一次 restore，同一轮里判定不变，同键再放行降 debug（写点上的局部判据 `repeat`）。nonce 跨轮复用（同一个 lease 的下一轮）⇒
   * turnId 变了 ⇒ 又 INFO 一次。`target` 只进审计行（这只浏览器属于哪种角色的成员，http.ts 反查）。
   */
  admitRestore(room: string, turnKey: string, fingerprint: string, target: string): { allowed: boolean; reason?: RestoreDenial } {
    const turn = room ? this.turnOf(room, turnKey) : null;
    const reason: RestoreDenial | undefined = !room
      ? "no_room"
      : !turn
        ? "no_turn"
        : this.usersOf(turn).some((id) => liveViewFingerprint(id) === fingerprint)
          ? undefined
          : "not_participant";
    let first = true;
    if (!reason && turn) {
      const seenKey = `${room}\u0000${turnKey}\u0000${fingerprint}`;
      const signature = `${turn.turnId}:${turn.principal ?? ""}`;
      first = this.restoreSeen.get(seenKey) !== signature;
      if (first) {
        if (!this.restoreSeen.has(seenKey) && this.restoreSeen.size >= SEEN_CAP) {
          const oldest = this.restoreSeen.keys().next().value;
          if (oldest !== undefined) this.restoreSeen.delete(oldest);
        }
        this.restoreSeen.set(seenKey, signature);
      }
    }
    // T291 · 一次性的审计行：同一轮同一只的再次放行 ⇒ debug；第一次放行、每一次拒绝（带 reason）⇒ info
    const repeat = !reason && !first;
    log[repeat ? "debug" : "info"]("cloud browser restore", {
      room: room || null,
      turnId: turn?.turnId || null,
      principal: turn?.principal ?? null,
      fingerprint,
      target,
      allowed: !reason,
      ...(reason ? { reason } : {}),
    });
    return reason ? { allowed: false, reason } : { allowed: true };
  }

  /** 本人在同意卡上点了允许：记到这一轮上。轮没有 id（记不上）⇒ false。 */
  grant(turn: BrowserTurn, userId: string): boolean {
    const key = this.grantKey(turn);
    if (!key) return false;
    let set = this.grants.get(key);
    if (!set) {
      if (this.grants.size >= GRANT_CAP) {
        const oldest = this.grants.keys().next().value;
        if (oldest !== undefined) this.grants.delete(oldest);
      }
      this.grants.set(key, (set = new Set()));
    }
    set.add(userId);
    return true;
  }
}
