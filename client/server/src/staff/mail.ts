/**
 * 2026-10-10 · Assistant 邮箱（research/asst-mailbox-plan-2026-10-10.md，契约 §14.4）。
 *
 * 每位成员在自己的 Space 里至多一个地址 `<local>@<tenant>.<baseDomain>`；地址归**人**（`member_mailboxes.user_id`），
 * 席位经回环 CLI `genkiai-mail`（`/internal/mail/*`）在**有单一发起人的 chat 轮里**代收代发：Assistant 席只用主人的（发起人必须是主人）；
 * 项目席用本轮发起人在选择卡上选定的那只（非管理员只能选自己的）。准入与「用谁的」在 http.ts handleInternalMail，这里只做邮箱本身的事。
 *
 * 上层（激活 / 释放 / 入库 / 工具）不分形态，传输两种实现：
 *   - `RelayFrameTransport`：租户 Space 经 relay 隧道帧（`mail.register|release|send|ack` ↔ `mail.res|in`，relay-client.ts）；
 *   - `RelayAdminTransport`：母舰（zion）经 relay 管理口 HTTP（`/admin/mail/*`，relay-admin.ts），收件靠 15 s 轮询，**只在本地有激活邮箱时**轮询。
 * 两个都没有 ⇒ 激活 503 `mail_unavailable`、`MailboxInfo.ready=false`。
 *
 * 落盘：原文 `<dataDir>/mail/<userId>/<id>.eml`（文件 0600、目录 0700），元数据进 `mail_messages`；成员离开 / 被删 ⇒ 行与原文一起删。
 * 地址一经启用（pending / active）就定下：成员这一端换不了名字、也停不掉（`refuseRelease`）；释放只走内部路径（离开、对账、释放补做）。
 * **日志只记 id / 字节数 / 状态 / 计数** —— 不记正文、主题、发件人、收件人（安全清单 §8 #10）。
 */
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import PostalMime from "postal-mime";
import { MAILBOX_RESERVED, mailboxLocalShapeProblem, normalizeMailboxLocal } from "@genkiai-studio/shared";
import type { MailboxInfo, MailLink, MailMessageFull, MailMessageMeta } from "@genkiai-studio/shared/types";
import type { AskOption } from "@genkiai-studio/shared/types";
import { redactSecrets } from "@genkiai-studio/shared/redact";
import type { MailboxRow, MailMessageRow, StudioDb } from "../db.js";
import type { AskRegistry, AskSeat } from "../internal-ask.js";
import type { ServerAskAttribution } from "../chat/chat-turns.js";
import { withdrawalReason } from "../internal-ask.js";
import { createLogger } from "../log.js";
import { isStudioMember } from "../plugins.js";
import type { RelayAdmin } from "../relay-admin.js";
import type { RelayHostClient, RelayMailInbound } from "../relay-client.js";
import type { AssistantCardBinding } from "./manager.js";

const log = createLogger("mail");

/** 每封原文的上限（Worker 8 MiB 拒；这里留一点余量防 base64 / 头部差）。超了 ⇒ 丢弃 + ack + warn。 */
const RAW_MAX_BYTES = 9 * 1024 * 1024;
/** pending 行多久算「relay 没回帧、卡住了」（§3.2 第 6 条）。 */
const PENDING_STALE_MS = 5 * 60_000;
/** 卡住的 pending 行多久自动对一次账（`reconcilePending`）。 */
const PENDING_RECONCILE_MS = 60_000;
/** 保留：每邮箱最多这么多封 / 这么多天（§2.1；天数可经 `mailRetentionDays` 覆盖）。 */
export const MAIL_RETENTION_CAP = 500;
export const MAIL_RETENTION_DAYS_DEFAULT = 90;
/** 母舰收件轮询周期（§5.5）。 */
export const MAIL_POLL_MS = 15_000;
/** 母舰一次轮询拉几封。 */
const MAIL_INBOX_BATCH = 5;
/** 工具回执的上限（§14.4）。 */
const READ_TEXT_MAX_BYTES = 32 * 1024;
/** T312 ③ · 「这一轮已经读过这封信」的记账上限（超了丢最早的一条；丢了最多是多一行 info）。 */
const READ_SEEN_MAX = 512;
/** `read --html`（2026-10-13 Ethan：邮件要完整，只禁 JS）：去掉脚本后的 html 原文上限。 */
const READ_HTML_MAX_BYTES = 128 * 1024;
/** read 回执里补列的链接（正文里没有的那些）至多几条 / 每条 URL 至多多长。 */
const READ_LINKS_MAX = 50;
const READ_LINK_URL_MAX = 4096;
const LIST_MAX = 50;
/** 成员自己翻信（`GET /api/plugins/mail/messages`）：一页缺省几封、至多几封。 */
const OWNER_LIST_DEFAULT = 50;
const OWNER_LIST_MAX = 200;
/** 本地信 id 的形状：收件 `in-<hex>`、发件 `out-<hex>`。成员给的 id 先过它，再去库里按 (主人, id) 找；不拿它拼路径。 */
const MESSAGE_ID_RE = /^(?:in|out)-[A-Za-z0-9]{1,64}$/;
const SNIPPET_MAX = 200;
/** 发信的本端初筛（relay 再核一遍：收件人 ≤ 5、正文 ≤ 64 KB）。 */
const SEND_MAX_RECIPIENTS = 5;
const SEND_TEXT_MAX_BYTES = 64 * 1024;
const SEND_SUBJECT_MAX = 998; // relay MAIL_SEND_SUBJECT_MAX_CHARS（RFC 5322 单行上限）
/** 发信卡里正文预览的长度（§6 第 2 条）。 */
const CARD_PREVIEW_CHARS = 500;
/** relay 释放没成功的成员：kv 里记一笔，下次清扫重试（本地数据已当场删掉）。 */
const RELEASE_RETRY_PREFIX = "mail:release-retry:";
/** T309 · 上一次 relay 回显的成员显示名（`<前缀><userId>` → 名字）：重启后的补名照发（幂等），只有名字和上一次不同 / 新登记才在默认通道留一行。 */
const NAME_SYNCED_PREFIX = "mail:name-synced:";
/** T309 · 上面那一族记录已经建全过（有一趟补名走完）：没建全之前（刚升级上来的第一次开机）没有记录 ≠ 新增，回显相同的名字只进 debug。 */
const NAME_SYNCED_READY_KEY = "mail:name-synced-ready";

/**
 * T309 · 一次补名在 relay 上算不算「变了」：relay 回了 `previousName`（新 relay）⇒ 以它为准（null = 新增，与这次回显不同 = 改名，相同 = 没变）；
 * 没回（老 relay）⇒ 和本地记下的上一次回显比，`recordsReady` 之前没有记录不算新增（升级上来的第一次开机）。
 */
export function nameChangeOf(previousName: string | null | undefined, echoed: string, local: string, before: string | null, recordsReady: boolean): "added" | "renamed" | null {
  if (previousName !== undefined) return previousName === null ? "added" : previousName !== echoed ? "renamed" : null;
  // 本地记录存的是送出去的本地名字（noteNameSynced），所以老 relay 那一支拿本地名字比
  if (before !== null) return before !== local ? "renamed" : null;
  return recordsReady ? "added" : null;
}
/** T309 · 上一次打开收件轮询时的配置（`<tenant>|<间隔>`）：每次 boot 第一回打开轮询都是 off→on，配置没变就只进 debug。 */
const POLLING_CONFIG_KEY = "mail:polling-config";

/** register 成功时 `name` = relay 记下的成员显示名（audit @ 82b2d710 #3）：回显了才算「已同步」（relay 会去控制字符 / 截 80 字，
 *  所以比的是「有没有」而不是逐字相等；重发结果一样）；老 relay 不认这个字段、也不回显。 */
/** `previousName`（register 才有）：这次登记之前 relay 记着的显示名，null = 之前没有（T309）；老 relay 不带这一格。 */
export type MailResult = { ok: true; address?: string; ruleId?: string; messageId?: string; name?: string; previousName?: string | null } | { ok: false; code: string; message: string; uncertain?: boolean };
/** audit @ 82b2d710 #3 · relay 收下 register 但没回显名字（老 relay）：隔这么久再发一次（隧道翻到在线也立刻再发）。 */
const NAME_RESYNC_MS = 10 * 60 * 1000;

export interface MailInboundItem {
  id: string;
  userId: string;
  to: string;
  from: string;
  receivedAt: number;
  raw: string;
}

export interface MailSendRequest {
  userId: string;
  from: string;
  to: string[];
  subject: string;
  text: string;
  inReplyTo?: string;
}

/** 传输接口（§14.4）。`onInbound` 的处理器回 true ⇒ 传输负责 ack；false ⇒ 不 ack（暂时性失败，等 relay 重放）。 */
export interface MailTransport {
  readonly kind: "relay" | "admin";
  readonly tenant: string;
  /** 基域（`rsi.am`）；Space 在 hello.ok 之前不知道 ⇒ null。 */
  baseDomain(): string | null;
  /** 此刻能不能**登记**（Space：隧道在线且 hello.ok.mail 为真 = 本 Space 已标 mail-ready；母舰：恒真）。 */
  ready(): boolean;
  /** 此刻请求能不能**送到 relay**（Space：隧道在线且 relay 认识 `mail.*` 帧，不看 mail-ready；母舰：恒真）—— 发信看它：
   *  撤 ready 只挡新激活，已有邮箱照常收发（relay README「Assistant mailbox」；AUDIT 498e1d75 #3）。 */
  online(): boolean;
  /** `name`（2026-10-11）= 成员显示名，relay 只记进登记簿给 ops Mail 页列「谁的邮箱」，成功回执里回显它；老 relay 忽略这个字段、也不回显 */
  register(userId: string, local: string, name?: string): Promise<MailResult>;
  release(userId: string): Promise<MailResult>;
  send(req: MailSendRequest): Promise<MailResult>;
  onInbound(handler: (item: MailInboundItem) => Promise<boolean>): void;
  /** 本地有没有激活邮箱（母舰据此开 / 关轮询；帧传输忽略 —— relay 推过来的就收）。 */
  setActive(active: boolean): void;
  /** 可用性变化（hello.ok / 断连）回调 —— `plugins` 帧里的 `ready` 要重发。 */
  onStateChange(fn: () => void): void;
  stop(): void;
}

/** 租户 Space：relay 隧道帧（relay-client.ts 的 `mailRequest` / `onMailInbound` / `sendMailAck`）。 */
export class RelayFrameTransport implements MailTransport {
  readonly kind = "relay" as const;
  constructor(
    private client: Pick<RelayHostClient, "mailRequest" | "onMailInbound" | "sendMailAck" | "onMailState" | "mailAvailable" | "mailOnline" | "baseDomain">,
    readonly tenant: string,
  ) {}
  baseDomain(): string | null {
    return this.client.baseDomain;
  }
  ready(): boolean {
    return this.client.mailAvailable;
  }
  online(): boolean {
    return this.client.mailOnline;
  }
  register(userId: string, local: string, name?: string): Promise<MailResult> {
    return this.client.mailRequest({ t: "mail.register", userId, local, ...(name ? { name } : {}) });
  }
  release(userId: string): Promise<MailResult> {
    return this.client.mailRequest({ t: "mail.release", userId });
  }
  send(req: MailSendRequest): Promise<MailResult> {
    return this.client.mailRequest({ t: "mail.send", userId: req.userId, from: req.from, to: req.to, subject: req.subject, text: req.text, ...(req.inReplyTo ? { inReplyTo: req.inReplyTo } : {}) });
  }
  onInbound(handler: (item: MailInboundItem) => Promise<boolean>): void {
    this.client.onMailInbound((item: RelayMailInbound) => {
      void handler(item).then(
        (ack) => {
          if (ack) this.client.sendMailAck(item.id);
        },
        (err: unknown) => log.warn("mail inbound failed", { id: shortId(item.id), err: String(err).slice(0, 200) }),
      );
    });
  }
  setActive(): void {
    /* relay 推送，不轮询 */
  }
  onStateChange(fn: () => void): void {
    this.client.onMailState(fn);
  }
  stop(): void {
    /* 隧道归 relay-client 管 */
  }
}

/** 母舰（zion）：relay 管理口 HTTP；收件 15 s 轮询一次，只在本地有激活邮箱时轮询。 */
export class RelayAdminTransport implements MailTransport {
  readonly kind = "admin" as const;
  private handler: ((item: MailInboundItem) => Promise<boolean>) | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private polling = false;
  private stopped = false;
  /** T309 · 这个进程里第一次 `setActive` 已经来过（MailService.start 开机时先同步一次）：开机那一次打开（配置没变 ⇒ debug）与运行中的 off→on（真事件 ⇒ info）由它分开。 */
  private bootSettled = false;
  constructor(
    private admin: Pick<RelayAdmin, "mailRegister" | "mailRelease" | "mailSend" | "mailInbox" | "mailAck">,
    readonly tenant: string,
    private readonly domainBase: string,
    private readonly pollMs = MAIL_POLL_MS,
    /** T309 · 记上一次轮询配置的 kv（母舰给 Studio 的 db）；不给 ⇒ 每次打开都 info。 */
    private readonly memo?: Pick<StudioDb, "kvGet" | "kvSet">,
  ) {}
  baseDomain(): string | null {
    return this.domainBase || null;
  }
  ready(): boolean {
    return !!this.domainBase;
  }
  online(): boolean {
    return !!this.domainBase;
  }
  register(userId: string, local: string, name?: string): Promise<MailResult> {
    return this.admin.mailRegister(this.tenant, userId, local, name);
  }
  release(userId: string): Promise<MailResult> {
    return this.admin.mailRelease(this.tenant, userId);
  }
  send(req: MailSendRequest): Promise<MailResult> {
    return this.admin.mailSend(this.tenant, { userId: req.userId, from: req.from, to: req.to, subject: req.subject, text: req.text, ...(req.inReplyTo ? { inReplyTo: req.inReplyTo } : {}) });
  }
  onInbound(handler: (item: MailInboundItem) => Promise<boolean>): void {
    this.handler = handler;
  }
  setActive(active: boolean): void {
    if (this.stopped) return;
    const atBoot = !this.bootSettled;
    this.bootSettled = true;
    if (active && !this.timer) {
      this.timer = setInterval(() => void this.pollOnce(), this.pollMs);
      this.timer.unref?.();
      void this.pollOnce();
      // T309 · 开机那一次打开、配置与上一次相同（或刚升级上来还没有记录）⇒ debug；tenant / 间隔变了（带 previous）、运行中 off→on ⇒ info
      const config = `${this.tenant}|${this.pollMs}`;
      const previous = this.memo?.kvGet(POLLING_CONFIG_KEY) ?? null;
      if (previous !== config) this.memo?.kvSet(POLLING_CONFIG_KEY, config);
      const changed = previous !== null && previous !== config;
      log[atBoot && !changed && this.memo ? "debug" : "info"]("mail inbox polling on", { tenant: this.tenant, everyMs: this.pollMs, ...(changed ? { previous } : {}) });
    } else if (!active && this.timer) {
      clearInterval(this.timer);
      this.timer = null;
      log.info("mail inbox polling off", { tenant: this.tenant });
    }
  }
  onStateChange(): void {
    /* 管理口无连接态 */
  }
  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
  /** 一次拉取：处理完的（入库或判定丢弃）一并 ack；暂时性失败的留着下一轮再拉。在途时不叠第二个。 */
  async pollOnce(): Promise<number> {
    if (this.polling || !this.handler || this.stopped) return 0;
    this.polling = true;
    try {
      // 一次只拉几封：原文 base64 内嵌、单封可到 ~11 MB，管理口 15 s 超时 —— 小批量才不至于整批超时、反复重拉
      const items = await this.admin.mailInbox(this.tenant, MAIL_INBOX_BATCH);
      if (!items || items.length === 0) return 0;
      const done: string[] = [];
      for (const item of items) {
        try {
          if (await this.handler(item)) done.push(item.id);
        } catch (err) {
          log.warn("mail inbound failed", { id: shortId(item.id), err: String(err).slice(0, 200) });
        }
      }
      let acked = false;
      if (done.length) {
        acked = await this.admin.mailAck(this.tenant, done);
        if (!acked) log.warn("mail ack failed — relay will offer these again", { tenant: this.tenant, count: done.length });
      }
      // 满批且全部处理完 ⇒ 积压还有：不等 15 s，接着拉下一批
      if (acked && items.length >= MAIL_INBOX_BATCH && done.length === items.length && this.timer) setTimeout(() => void this.pollOnce(), 0).unref?.();
      return done.length;
    } finally {
      this.polling = false;
    }
  }
}

/** 发信卡与「替主人答」的处理：卡由 AskRegistry 弹（程序卡，答案给这里解析）。 */
export interface MailCardDeps {
  asks: Pick<AskRegistry, "registerLocal" | "withdraw">;
}

export interface MailServiceDeps {
  db: StudioDb;
  dataDir: string;
  transport: MailTransport | null;
  /** 这位成员的邮箱变了（状态、地址、未读数）⇒ 给他重发 `plugins` 帧（ws-hub `broadcastPlugins`）；不给 userId = 人人都可能变了（传输的 ready 翻了）。 */
  mailboxChanged: (userId?: string) => void;
  asks?: MailCardDeps["asks"];
  retentionDays?: number;
  now?: () => number;
}

/** HTTP 层用的结果（状态码 + 体）。 */
export interface MailHttpResult {
  status: number;
  body: Record<string, unknown>;
  /** T311 ② · 这一次启用里等 relay 的那几发（register，以及登记在途时人离开了、撤回刚登记的那一发 release）合计耗时与发数；
   *  只给路由的慢行拆 upstreamMs / localMs，不进回执（`mailReply` 只写 body）。没等过 relay ⇒ 不带。 */
  upstream?: { ms: number; calls: number };
}

/** T311 ② · 一次 activate 调用的上游计时。 */
type UpstreamClock = { ms: number; calls: number };
const withUpstream = (out: MailHttpResult, clock: UpstreamClock): MailHttpResult =>
  clock.calls > 0 ? { ...out, upstream: { ms: clock.ms, calls: clock.calls } } : out;

/** 一封信读出来的那几格（席位的 `read` 与成员的读信同一份）；只有要 html 时才带 html 两格。 */
type MailMessageFields = Omit<MailMessageFull, "html" | "htmlTruncated"> & { html?: string; htmlTruncated?: boolean };

/** 一个人（发起人 / 邮箱主人）：只在服务端与回执里用 id + 显示名。 */
export interface MailPerson {
  id: string;
  name: string;
}

/** 项目席选择卡的一项：成员 + 他的激活地址。 */
export interface MailPickCandidate {
  id: string;
  name: string;
  address: string;
}

/** 卡挂在哪、替谁问（两张卡共用）：房间 = 项目 id / `staff:<id>`；`actorName` = 卡上「谁想用」（Assistant 名 / 项目席 GenkiAI）。 */
interface MailCardContext {
  roomId: string;
  actorName: string;
  /** 本轮发起人：卡只推给 TA、只认 TA 的回答。 */
  principal: MailPerson;
  /** 项目席：卡替哪一席问（对话席 / 引擎席，ws-hub 按它归页）；Assistant 席不给。 */
  seat?: AskSeat;
  /** 项目席：卡归到那一轮的来源身份（推送口径与 CLI 自己弹的卡一致）。 */
  attribution?: ServerAskAttribution;
  /** 日志里认这一轮用的 id（staffId / projectId + turnId）—— 只放 id。 */
  logFields: Record<string, string>;
}

/** 项目席选择卡的上下文：卡的生死跟这一轮（不是某一次请求）。 */
export interface MailPickContext extends MailCardContext {
  candidates: MailPickCandidate[];
  liveConsumer: () => boolean;
  machine: AssistantCardBinding["machine"];
  /** 卡挂起 ⇒ 让那一轮的看门狗按等人暂停；回的函数在卡结束时调一次。 */
  opened: () => () => void;
}

/** 发信的上下文：卡绑这次请求（请求被丢下就撤）；作答后再核发起人；别人代答 ⇒ 撤本轮发起人。 */
export interface MailSendContext extends MailCardContext {
  /** 用谁的邮箱发（Assistant 席 = 主人 = 发起人；项目席 = 本轮选定的那位）。 */
  owner: MailPerson;
  bind: AssistantCardBinding;
  /** 作答之后再问一次（轮内可能并入了别人的话 / 轮结束了 / 绑定变了）。 */
  principalStill: () => boolean;
  /** 别人替发起人答了卡 ⇒ 撤本轮发起人（与云浏览器同一条线）。 */
  dropPrincipal: () => void;
  roomShared: boolean;
}

/** `/api/plugins/mail` 对外的错误码全集（§14 · UI 按码出文案，不在表里的一律归 `mail_unavailable`）。
 *  `not_member`（403）：只有这个 Space 的成员能开邮箱。`mailbox_fixed`（409）：成员要停用 / 取消自己的邮箱（`DELETE`）—— 地址定下就不能改。 */
const MAILBOX_API_CODES: ReadonlySet<string> = new Set([
  "mailbox_invalid_name",
  "mailbox_reserved",
  "mailbox_taken",
  "mailbox_recently_released",
  "mailbox_limit",
  "mailbox_exists",
  "mailbox_fixed",
  "not_member",
  "space_mail_not_ready",
  "mail_unavailable",
]);
const NOT_MEMBER_MESSAGE = "Only members of this Space can have a mailbox.";
/** 邮箱地址定下（pending / active）之后，成员这一端停不掉：`DELETE` 的 409 `mailbox_fixed`。 */
export const MAILBOX_FIXED_MESSAGE = "Your mailbox address can't be changed after it is set.";
/** 已经有邮箱（pending / active）的人换名字启用：409 `mailbox_exists`。relay 判的 `mailbox_exists`（它那边登记着这个人的另一个名字）也回这一句。 */
export const MAILBOX_EXISTS_MESSAGE = "You already have a mailbox. Its address can't be changed.";

/** relay / 本地错误码 → HTTP 状态（§3.1 排法 + §14.1 码表）。 */
export function mailHttpStatus(code: string): number {
  switch (code) {
    case "mailbox_invalid_name":
      return 400;
    case "mailbox_reserved":
    case "mailbox_taken":
    case "mailbox_recently_released":
    case "mailbox_limit":
    case "mailbox_exists":
    case "mailbox_fixed":
      return 409;
    case "not_member":
      return 403;
    case "no_mailbox":
      return 404;
    case "space_mail_not_ready":
    case "mail_unavailable":
      return 503;
    default:
      return 502;
  }
}

export class MailService {
  private readonly dataDir: string;
  private readonly now: () => number;
  private readonly retentionMs: number;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private pendingTimer: ReturnType<typeof setInterval> | null = null;
  private lastReady: boolean | null = null;
  /** 主人手点的激活在途的人 / 自动对账在途的人（`reconciling`）。两者都在这个人的队列里（`serial`），彼此不会重叠；
   *  不排队的补名（`syncActiveNames`）看到它们就跳过。 */
  private readonly activating = new Set<string>();
  /** T312 ③ · 读者（含 turnId）× 信 id 已经读过 ⇒ 之后的重复读降 debug。 */
  private readonly readSeen = new Map<string, number>();
  private readonly reconciling = new Set<string>();
  /** audit @ 07ab98be #4 · 离开在途的人（`releaseDeparted` 全程占位）：补名 / 对账跳过他们 —— 否则 relay 释放帧之后
   *  再到一发 register，relay 墓碑放行同一个人、重建一只本地没有行的邮箱（占名额、照收信、界面看不见）。 */
  private readonly releasing = new Set<string>();
  /** audit @ 07ab98be #4 · 补名在途的那一发 register（userId → 结清 promise，ok / 拒绝 / 超时都算结清）：离开发 relay 释放前先等它结清，
   *  relay 侧永远先登后删（隧道帧本来按序；母舰 HTTP 两个请求可能乱序，等回执就不会）。 */
  private readonly nameRegisterInflight = new Map<string, Promise<void>>();
  /** review#2 @ 878ac0d8 #1 · `syncActiveNames` 已送到 relay 的成员显示名（userId → name）：名字没变就不再发；隧道在线态上次的值（翻到在线再补一次）。
   *  audit @ 82b2d710 #3 · 只有 relay 回显了名字才记进来；发了没回显（老 relay）⇒ 记进 `namesRetryAt`，到点 / 翻到在线再发。 */
  private readonly namesSynced = new Map<string, string>();
  private readonly namesRetryAt = new Map<string, { name: string; at: number }>();
  private namesSyncInflight = false;
  private lastOnline: boolean | null = null;

  constructor(private deps: MailServiceDeps) {
    this.dataDir = deps.dataDir;
    this.now = deps.now ?? Date.now;
    const days = deps.retentionDays && deps.retentionDays > 0 ? deps.retentionDays : MAIL_RETENTION_DAYS_DEFAULT;
    this.retentionMs = days * 24 * 60 * 60 * 1000;
    deps.transport?.onInbound((item) => this.acceptInbound(item));
    deps.transport?.onStateChange(() => this.noteReadyChange());
  }

  get transportKind(): MailTransport["kind"] | null {
    return this.deps.transport?.kind ?? null;
  }

  /** 开机：保留期扫一次、每天再扫；补做没成功的 relay 释放；卡住的 pending 行每分钟对一次账；母舰按「有没有激活邮箱」开轮询。 */
  start(): void {
    this.syncPolling();
    this.sweepRetention();
    void this.retryReleases();
    void this.reconcilePending();
    void this.syncActiveNames();
    this.sweepTimer = setInterval(() => {
      this.sweepRetention();
      void this.retryReleases();
    }, 24 * 60 * 60 * 1000);
    this.sweepTimer.unref?.();
    this.pendingTimer = setInterval(() => {
      void this.reconcilePending();
      void this.syncActiveNames();
    }, PENDING_RECONCILE_MS);
    this.pendingTimer.unref?.();
  }

  stop(): void {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = null;
    if (this.pendingTimer) clearInterval(this.pendingTimer);
    this.pendingTimer = null;
    this.deps.transport?.stop();
  }

  /** `<tenant>.<baseDomain>`；还不知道基域（Space 尚未 hello.ok）/ 没有传输 ⇒ null。 */
  domain(): string | null {
    const t = this.deps.transport;
    const base = t?.baseDomain();
    return t && base ? `${t.tenant}.${base}`.toLowerCase() : null;
  }

  ready(): boolean {
    return !!this.deps.transport?.ready() && !!this.domain();
  }

  /** `PluginsInfo.mail` / API 回执（§14.4）：没启用也给 `{ status:"none", domain, ready }`。 */
  info(userId: string): MailboxInfo {
    const row = this.deps.db.mailboxOf(userId);
    const ready = this.ready();
    if (!row) return { status: "none", domain: this.domain() ?? "", ready };
    const domain = row.address.includes("@") ? row.address.slice(row.address.indexOf("@") + 1) : (this.domain() ?? "");
    return {
      status: row.status,
      domain,
      local: row.local,
      address: row.address,
      ...(row.activated_at ? { activatedAt: row.activated_at } : {}),
      unread: row.status === "active" ? this.deps.db.mailUnreadCount(userId) : 0,
      ready,
    };
  }

  /** 主人的激活邮箱（席位提示段 / 工具准入用）；pending / 没有 ⇒ null。 */
  activeMailbox(userId: string): MailboxRow | null {
    const row = this.deps.db.mailboxOf(userId);
    return row && row.status === "active" ? row : null;
  }

  // ── 激活 / 释放（§3.2）────────────────────────────────────────────────────────

  /** 2026-10-11 · 登记时把成员显示名带给 relay（ops Mail 页列「谁的邮箱」）；查不到人 ⇒ 不带。 */
  private memberNameOf(userId: string): string | undefined {
    const name = this.deps.db.getUserById(userId)?.name?.trim();
    return name ? name.slice(0, 80) : undefined;
  }

  /** 等一发 relay（计进这一次调用的上游耗时）。 */
  private async upstream<T>(clock: UpstreamClock, call: Promise<T>): Promise<T> {
    const t = Date.now();
    try {
      return await call;
    } finally {
      clock.ms += Date.now() - t;
      clock.calls++;
    }
  }

  /**
   * 每位成员一条队。凡是改这个人邮箱行（建 / 转 active / 删）或替他打 relay 登记 / 释放的，都排进他的队，一个做完才做下一个，
   * 等 relay 的那一段也在队里：启用（`activate`）、离开（`releaseDeparted`）、卡住的 pending 自动对账（`reconcilePending`）、
   * 释放补做（`retryReleases`）。每一步进队之后按此刻的行重新判，排队期间行可能已经变了。所以离开与释放补做发出的 relay 释放
   * 撞不上插进来的启用或对账转正：relay 的释放按人不按地址，插进来的那一发登记，删掉的就会是刚开通的那一个。
   * 唯一不排队的是补名（`syncActiveNames`）：它不改本地行，只对 active 行发同名幂等登记；它跳过 `activating` / `reconciling` / `releasing` 里的人，
   * 在途的那一发记进 `nameRegisterInflight`，离开发释放前先等它结清（判断与登记之间没有 await，两边谁先谁后都看得见对方）。
   */
  private readonly userQueue = new Map<string, Promise<void>>();
  private serial<T>(userId: string, run: () => Promise<T>): Promise<T> {
    const result = (this.userQueue.get(userId) ?? Promise.resolve()).then(run);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    this.userQueue.set(userId, tail);
    void tail.then(() => {
      if (this.userQueue.get(userId) === tail) this.userQueue.delete(userId);
    });
    return result;
  }

  /** 启用（唯一的入口）：只给此刻还是这个 Space 成员的人（`isStudioMember`），否则 403 `not_member`；等 relay 回执回来再核一次。 */
  activate(userId: string, rawLocal: unknown): Promise<MailHttpResult> {
    return this.serial(userId, async () => {
      if (this.reconciling.has(userId)) return this.fail("mailbox_exists", "An activation for your mailbox is still being confirmed. Try again in a few minutes.");
      this.activating.add(userId);
      const clock: UpstreamClock = { ms: 0, calls: 0 };
      try {
        return withUpstream(await this.activateInner(userId, rawLocal, clock), clock);
      } finally {
        this.activating.delete(userId);
      }
    });
  }

  private async activateInner(userId: string, rawLocal: unknown, clock: UpstreamClock): Promise<MailHttpResult> {
    if (!isStudioMember(this.deps.db, userId)) return this.fail("not_member", NOT_MEMBER_MESSAGE);
    const local = normalizeMailboxLocal(typeof rawLocal === "string" ? rawLocal : "");
    const shape = mailboxLocalShapeProblem(local);
    if (shape) return this.fail("mailbox_invalid_name", shape);
    if (MAILBOX_RESERVED.has(local)) return this.fail("mailbox_reserved", "That name is reserved.");
    const existing = this.deps.db.mailboxOf(userId);
    // 地址一经启用（pending / active）就定下：别的名字一律拒，不打 relay；同名再提交 = 幂等（active 回 200，pending 走下面的等确认 / 重登）
    if (existing && existing.local !== local) return this.fail("mailbox_exists", MAILBOX_EXISTS_MESSAGE);
    if (existing?.status === "active") return { status: 200, body: { ...this.info(userId) } };
    const t = this.deps.transport;
    const domain = this.domain();
    if (!t || !domain) return this.fail("mail_unavailable", "Mail is not available on this Studio right now.");
    if (existing?.status === "pending") {
      if (this.now() - existing.created_at < PENDING_STALE_MS) {
        return this.fail("mailbox_exists", "An activation for your mailbox is still being confirmed. Try again in a few minutes.");
      }
      // §3.2 第 6 条：pending 卡住超过 5 分钟 ⇒ 同名直接重登（relay 对同 (tenant, local, userId) 的重复 register 回 ok ——
      // 先释放反而会给自己的名字立 30 天墓碑）。
      this.deps.db.mailboxDelete(userId);
      log.info("mail stale pending cleared", { userId });
    }
    const address = `${local}@${domain}`;
    const taken = this.deps.db.mailboxByAddress(address);
    if (taken && taken.user_id !== userId) return this.fail("mailbox_taken", "That address is already taken in this Space.");
    if (!this.deps.db.mailboxInsertPending(userId, local, address, this.now())) return this.fail("mailbox_taken", "That address is already taken in this Space.");
    this.deps.mailboxChanged(userId);
    const name = this.memberNameOf(userId);
    const r = await this.upstream(clock, t.register(userId, local, name));
    if (!r.ok) {
      if (r.uncertain) {
        // 帧 / 请求已发出、回执没等到：relay 也许已建好规则 —— 留着 pending 行（5 分钟后的下一次激活走上面那条清理）
        log.warn("mail register unconfirmed — pending row kept", { userId, code: r.code });
      } else {
        this.deps.db.mailboxDelete(userId);
        log.info("mail register refused", { userId, code: r.code });
      }
      this.deps.mailboxChanged(userId);
      // relay 的 mailbox_exists 原话叫人先释放旧的，成员这一端做不到 ⇒ 换成本端那一句
      return this.fail(r.code, r.code === "mailbox_exists" ? MAILBOX_EXISTS_MESSAGE : r.message || "The mailbox could not be activated.");
    }
    // 等回执的时候这个人离开了 Space：刚登记的那一个撤掉、本地行删掉，按不是成员拒
    if (!isStudioMember(this.deps.db, userId)) {
      const rel = await this.upstream(clock, t.release(userId).catch((err: unknown): MailResult => ({ ok: false, code: "mail_unavailable", message: String(err) })));
      if (!rel.ok) this.rememberRelease(userId);
      this.purgeLocal(userId);
      this.deps.db.mailboxDelete(userId);
      this.syncPolling();
      this.deps.mailboxChanged(userId);
      log.info("mailbox activation undone: the user left the Space while it was being registered", { userId, relay: rel.ok ? "released" : "retry_later" });
      return this.fail("not_member", NOT_MEMBER_MESSAGE);
    }
    const finalAddress = r.address && /^[^@\s]+@[^@\s]+$/.test(r.address) ? r.address.toLowerCase() : address;
    if (!this.deps.db.mailboxActivate(userId, finalAddress, r.ruleId ?? null, this.now())) {
      // 等回执的时候行没了（改邮箱行的都在这条队里，正常走不到这里）：relay 那边刚建的登记也撤掉，不留孤儿规则；在队里等它发完，
      // 排在后面的启用的登记不会被这一发晚到的释放删掉
      const rel = await this.upstream(clock, t.release(userId).catch((err: unknown): MailResult => ({ ok: false, code: "mail_unavailable", message: String(err) })));
      if (!rel.ok) this.rememberRelease(userId);
      return this.fail("mailbox_exists", "The mailbox changed while it was being activated. Try again.");
    }
    if (name) this.noteNameSynced(userId, name, r.name);
    log.info("mailbox activated", { userId, via: t.kind });
    this.syncPolling();
    this.deps.mailboxChanged(userId);
    return { status: 200, body: { ...this.info(userId) } };
  }

  /**
   * 成员这一端的停用 / 取消（`DELETE /api/plugins/mail`）：地址一经启用（pending / active）就定下，这一端什么都不删、不打 relay、不进队，
   * 不论此刻有没有邮箱一律 409 `mailbox_fixed`。释放只走内部路径：离开 / 被删（`releaseDeparted`）、卡住的 pending 对账（`reconcilePending`）、
   * 释放补做（`retryReleases`）。
   */
  refuseRelease(): MailHttpResult {
    return this.fail("mailbox_fixed", MAILBOX_FIXED_MESSAGE);
  }

  /**
   * 成员离开 Space（被移出最后一个 team / 所在 team 被删 / 账号被删，§3.2 第 5 条）：轮到这个人的队时**本地数据当场删**，relay 释放尽力而为 ——
   * 失败记 kv、每日清扫重试。只看传进来的这些人（轮到时已不属于任何 team 的才算离开）。各人的队互不相干，几个人一起做。
   */
  async releaseDeparted(userIds: readonly string[], reason: string): Promise<number> {
    const done = await Promise.all([...new Set(userIds)].map((userId) => this.serial(userId, () => this.releaseDepartedInner(userId, reason))));
    const n = done.filter(Boolean).length;
    if (n) this.syncPolling();
    return n;
  }

  /** 离开的那一步（调用方已在这个人的队里）：按此刻的行与成员身份判。删了 ⇒ true。 */
  private async releaseDepartedInner(userId: string, reason: string): Promise<boolean> {
    if (!this.deps.db.mailboxOf(userId)) return false;
    // 还在 Space 里（Space owner 不随 team 进出；还在别的 team）⇒ 不算离开
    if (isStudioMember(this.deps.db, userId)) return false;
    this.releasing.add(userId);
    try {
      this.purgeLocal(userId);
      this.deps.db.mailboxDelete(userId);
      this.deps.mailboxChanged(userId);
      const t = this.deps.transport;
      await this.awaitNameRegister(userId); // audit @ 07ab98be #4 · 补名那发 register 在途 ⇒ 等它结清再发 relay 释放
      const r = t ? await t.release(userId).catch((err: unknown): MailResult => ({ ok: false, code: "mail_unavailable", message: String(err) })) : null;
      if (!r?.ok) this.rememberRelease(userId);
      log.info("mailbox released (member left)", { userId, reason, relay: r?.ok ? "released" : "retry_later" });
      return true;
    } finally {
      this.releasing.delete(userId);
    }
  }

  /**
   * pending 行超过 5 分钟还没翻 active（register 回了 uncertain：帧发出去了、回执没等到，relay 也许已经建好规则）⇒ 不等主人
   * （两端界面在 pending 态只显示地址），每分钟自动**同名重登**一次（relay 对同 (tenant, local, userId) 的 register 幂等）：
   * ok ⇒ 翻 active；relay 明确拒绝这个名字 ⇒ 删行（主人回到 none 态可换名）；`mailbox_exists`（relay 那边登记的是别的名字）⇒ 先释放再删行；
   * 送不到 / 没标 ready / 又 uncertain ⇒ 下一轮再试。AUDIT 498e1d75 #3。
   * 每个人的这一步排进他的队（`serial`），与启用、离开、释放补做不重叠：对账在途时这个人离开了，离开那一步等对账做完、按此刻的行收尾。
   * 进队之后按此刻的行重新判一遍。
   */
  async reconcilePending(): Promise<number> {
    const t = this.deps.transport;
    if (!t || !t.online()) return 0;
    let n = 0;
    for (const row of this.deps.db.mailboxes()) {
      if (row.status !== "pending" || this.now() - row.created_at < PENDING_STALE_MS) continue;
      if (this.activating.has(row.user_id) || this.reconciling.has(row.user_id) || this.releasing.has(row.user_id)) continue;
      n += await this.serial(row.user_id, () => this.reconcileOne(row.user_id));
    }
    if (n) this.syncPolling();
    return n;
  }

  /** 一个人的对账（调用方已在他的队里）：排队期间行可能变了，条件全部按此刻重判。动了行 ⇒ 1。 */
  private async reconcileOne(userId: string): Promise<number> {
    const t = this.deps.transport;
    if (!t || !t.online()) return 0;
    const row = this.deps.db.mailboxOf(userId);
    if (!row || row.status !== "pending" || this.now() - row.created_at < PENDING_STALE_MS) return 0;
    if (this.activating.has(userId) || this.reconciling.has(userId) || this.releasing.has(userId)) return 0;
    // 行的主人已经不是成员：不替他登记，按离开收尾（relay 释放 + 本地删行）
    if (!isStudioMember(this.deps.db, userId)) return (await this.releaseDepartedInner(userId, "pending_owner_left")) ? 1 : 0;
    this.reconciling.add(userId);
    try {
      const name = this.memberNameOf(userId);
      const r = await t.register(userId, row.local, name);
      if (r.ok) {
        const finalAddress = r.address && /^[^@\s]+@[^@\s]+$/.test(r.address) ? r.address.toLowerCase() : row.address;
        if (this.deps.db.mailboxActivate(userId, finalAddress, r.ruleId ?? null, this.now())) {
          this.deps.mailboxChanged(userId);
          if (name) this.noteNameSynced(userId, name, r.name);
          log.info("mailbox activated (stale pending reconciled)", { userId, via: t.kind });
          return 1;
        }
        // 等回执的时候行没了（改邮箱行的都在这条队里，正常走不到这里）：relay 那边刚登记的也撤掉，不留孤儿规则；在队里等它发完
        const rel = await t.release(userId).catch((err: unknown): MailResult => ({ ok: false, code: "mail_unavailable", message: String(err) }));
        if (!rel.ok) this.rememberRelease(userId);
        return 0;
      }
      if (r.uncertain || r.code === "mail_unavailable" || r.code === "space_mail_not_ready") {
        log.info("stale pending still unconfirmed", { userId, code: r.code });
        return 0;
      }
      if (r.code === "mailbox_exists") {
        const rel = await t.release(userId);
        if (!rel.ok) {
          log.warn("stale pending: relay holds another name and release failed", { userId, code: rel.code });
          return 0;
        }
      }
      this.deps.db.mailboxDelete(userId);
      this.deps.mailboxChanged(userId);
      log.info("stale pending dropped (relay refused)", { userId, code: r.code });
      return 1;
    } catch (err) {
      log.warn("stale pending reconcile failed", { userId, err: String(err).slice(0, 200) });
      return 0;
    } finally {
      this.reconciling.delete(userId);
    }
  }

  /**
   * review#2 @ 878ac0d8 #1 · 已 active 的行也要把成员显示名送到 relay（ops Mail 页按成员列「谁的邮箱」）。名字字段 2026-10-11 才加：
   * 上线前登记的邮箱 relay 侧没有名字，`reconcilePending` 只看 pending、同名再激活 200 不打 relay ⇒ 不补这一手就永远列不出。
   * 开机、隧道翻到在线、每分钟（随 pending 对账钟）各跑一次：对每个 active 行发幂等 `mail.register`（relay 对同 (tenant, local, userId)
   * 只更新 name、回 ok），**回执不改本地行**（不确定 / 不在线 / 未 ready = 下次再试；明确拒绝 = 一行日志、本进程内不再重发这一行）；
   * 成功后记住送过的名字，名字没变就不再发；激活 / 对账在途的人跳过（与 reconcilePending 同一条互斥纪律）。
   * audit @ 82b2d710 #3 · 「送到」以 relay 回显 `name` 为准：老 relay（不认 name、也不回显）收下 register 只回 ok，
   * 这时不记已同步 —— 10 分钟后再发一次、隧道翻到在线立刻再发，relay 上新后自然补上；同时只跑一趟（开机 / 翻到在线 / 分钟钟会叠）。
   * audit @ 07ab98be #4 · 快照是进来时拍的，等前面几行回执期间后面的行可能已被离开删掉：离开在途的人跳过、每行发之前重读
   * 还得是同一条 active 行才登；在途的那发记进 `nameRegisterInflight`，离开先等它结清再发 relay 释放（relay 墓碑放行同一个人，
   * 释放之后再到的 register 会重建一只本地没有行的邮箱）。
   */
  async syncActiveNames(): Promise<number> {
    const t = this.deps.transport;
    if (!t || !t.online() || this.namesSyncInflight) return 0;
    this.namesSyncInflight = true;
    let n = 0;
    let unechoed = 0;
    // T309 · 名字在 relay 上变了没有（只记 userId 与哪一种，名字本身不进日志）：relay 回了 previousName ⇒ 拿它和这次回显比（准）；
    // 老 relay 不回 ⇒ 和本地记下的上一次回显比，记录还没建全（刚升级上来）时没有记录不算新增
    const changed: Array<{ userId: string; change: "added" | "renamed" }> = [];
    const recordsReady = this.deps.db.kvGet(NAME_SYNCED_READY_KEY) === "1";
    try {
      for (const row of this.deps.db.mailboxes()) {
        if (row.status !== "active") continue;
        const name = this.memberNameOf(row.user_id);
        if (!name || this.namesSynced.get(row.user_id) === name) continue;
        const retry = this.namesRetryAt.get(row.user_id);
        if (retry && retry.name === name && retry.at > this.now()) continue;
        if (this.activating.has(row.user_id) || this.reconciling.has(row.user_id) || this.releasing.has(row.user_id)) continue;
        const cur = this.deps.db.mailboxOf(row.user_id);
        if (!cur || cur.status !== "active" || cur.local !== row.local) continue;
        const p = t.register(row.user_id, row.local, name);
        this.nameRegisterInflight.set(row.user_id, p.then(() => undefined, () => undefined));
        try {
          const r = await p;
          if (r.ok) {
            const before = this.deps.db.kvGet(`${NAME_SYNCED_PREFIX}${row.user_id}`) ?? null;
            if (this.noteNameSynced(row.user_id, name, r.name)) {
              n++;
              const change = nameChangeOf(r.previousName, r.name ?? name, name, before, recordsReady);
              if (change) changed.push({ userId: row.user_id, change });
            } else unechoed++;
            continue;
          }
          if (r.uncertain || r.code === "mail_unavailable" || r.code === "space_mail_not_ready") continue;
          this.namesSynced.set(row.user_id, name);
          this.namesRetryAt.delete(row.user_id);
          log.info("mailbox member name not accepted by relay — local row left as is", { userId: row.user_id, code: r.code });
        } catch (err) {
          log.warn("mailbox member name sync failed", { userId: row.user_id, err: String(err).slice(0, 200) });
        } finally {
          this.nameRegisterInflight.delete(row.user_id);
        }
      }
      // 每个有名字的 active 邮箱都有了记录 ⇒ 记录从此算建全（有人这一趟没走到 relay ⇒ 下一趟再看，之前没有记录仍不算新增）
      if (!recordsReady && this.deps.db.mailboxes().every((row) => row.status !== "active" || !this.memberNameOf(row.user_id) || this.deps.db.kvGet(`${NAME_SYNCED_PREFIX}${row.user_id}`) != null)) {
        this.deps.db.kvSet(NAME_SYNCED_READY_KEY, "1");
      }
    } finally {
      this.namesSyncInflight = false;
    }
    // T309 · 每次 boot 都会重发一遍（已送到的名字只在进程内存）：和上一次回显一样的只进 debug；有新增 / 改名才 INFO 并带 changed
    if (changed.length) log.info("mailbox member names synced to relay", { count: n, changed, via: t.kind });
    else if (n) log.debug("mailbox member names synced to relay", { count: n, via: t.kind });
    if (unechoed) log.info("mailbox member names accepted but not echoed by relay — will resend later", { count: unechoed, via: t.kind });
    return n;
  }

  /** audit @ 82b2d710 #3 · register 回 ok 后：relay 回显了名字（它记下的形）⇒ 记已同步；没回显（老 relay）⇒ 不记，到点 / 翻到在线再发。 */
  private noteNameSynced(userId: string, name: string, echoed: string | undefined): boolean {
    if (echoed) {
      this.namesSynced.set(userId, name);
      this.namesRetryAt.delete(userId);
      this.deps.db.kvSet(`${NAME_SYNCED_PREFIX}${userId}`, name); // T309 · 跨重启比对用（syncActiveNames 的 changed）
      return true;
    }
    this.namesSynced.delete(userId);
    this.namesRetryAt.set(userId, { name, at: this.now() + NAME_RESYNC_MS });
    return false;
  }

  /** audit @ 07ab98be #4 · 这个人补名那发 register 还在途 ⇒ 等它结清（结果不论）；没有就直接回来。 */
  private async awaitNameRegister(userId: string): Promise<void> {
    const p = this.nameRegisterInflight.get(userId);
    if (p) await p;
  }

  private rememberRelease(userId: string): void {
    this.deps.db.kvSet(`${RELEASE_RETRY_PREFIX}${userId}`, String(this.now()));
  }

  /**
   * 之前没能在 relay 释放成功的（本地已删）：再试一次；成功就销账。本地又有了邮箱（重新激活过）的跳过并销账。
   * 每个人的这一发排进他的队（`serial`）：「本地没有邮箱 → relay 释放」之间插不进一次启用（否则晚到的释放删掉的是刚登记的那一个）。
   */
  async retryReleases(): Promise<void> {
    const t = this.deps.transport;
    if (!t) return;
    for (const { key } of this.deps.db.kvByPrefix(RELEASE_RETRY_PREFIX)) {
      const userId = key.slice(RELEASE_RETRY_PREFIX.length);
      await this.serial(userId, async () => {
        if (this.deps.db.kvGet(key) === null) return; // 排队期间别的一趟已经销账
        if (this.deps.db.mailboxOf(userId)) {
          this.deps.db.kvDel(key);
          return;
        }
        const r = await t.release(userId).catch((err: unknown): MailResult => ({ ok: false, code: "mail_unavailable", message: String(err) }));
        if (r.ok) {
          this.deps.db.kvDel(key);
          log.info("mail release retried", { userId });
        }
      });
    }
  }

  /** 这个人的邮件元数据与原文全删（离开 / 账号被删）；补名记的「已送到 / 待重发」一起忘掉（行没了，名字状态也不该留）。 */
  private purgeLocal(userId: string): void {
    this.namesSynced.delete(userId);
    this.namesRetryAt.delete(userId);
    this.deps.db.kvDel(`${NAME_SYNCED_PREFIX}${userId}`);
    const n = this.deps.db.mailDeleteAllOf(userId);
    const dir = this.userDir(userId);
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      log.warn("mail raw dir removal failed", { userId, err: String(err).slice(0, 200) });
    }
    if (n) log.info("mail messages purged", { userId, count: n });
  }

  private syncPolling(): void {
    this.deps.transport?.setActive(this.deps.db.mailboxActiveCount() > 0);
  }

  private noteReadyChange(): void {
    // review#2 @ 878ac0d8 #1 · 隧道翻到在线（含重连）⇒ 补一次 active 行的显示名（relay 重建 / 名字字段上线前登记的都靠这一手）
    const online = this.deps.transport?.online() ?? false;
    if (online && this.lastOnline !== online) {
      this.namesRetryAt.clear(); // audit @ 82b2d710 #3 · 翻到在线（relay 也许刚上新）：没回显过的立刻再发
      void this.syncActiveNames();
    }
    this.lastOnline = online;
    const ready = this.ready();
    if (this.lastReady === ready) return;
    this.lastReady = ready;
    if (ready) void this.retryReleases();
    // ready 进每个人的 `MailboxInfo`（没有邮箱的人靠它决定 Enable 灰不灰）：给在线的每个人重发，没变的那些由 hub 按人去重
    this.deps.mailboxChanged();
  }

  /** 回给 `/api/plugins/mail` 的错误只用 §14 那 8 个码（两端按码出文案）；relay 回了别的（如 `unknown_tenant`）⇒ 归成 `mail_unavailable`，原码留在 message 里。 */
  private fail(code: string, message: string): MailHttpResult {
    if (!MAILBOX_API_CODES.has(code)) return { status: 503, body: { code: "mail_unavailable", message: `${code}: ${message}`.slice(0, 300) } };
    return { status: mailHttpStatus(code), body: { code, message } };
  }

  // ── 收件（§5.3）─────────────────────────────────────────────────────────────

  /** 一封来信：核对 → 落原文 → 解析 → 入库。回 true = 可以 ack（入库了，或判定丢弃）；false = 暂时性失败（不 ack，等重放）。 */
  async acceptInbound(item: MailInboundItem): Promise<boolean> {
    const id = inboundIdOf(item.id);
    const row = this.deps.db.mailboxOf(item.userId);
    if (!row || row.status !== "active" || row.address.toLowerCase() !== String(item.to).trim().toLowerCase()) {
      log.warn("mail inbound discarded: no matching active mailbox", { id: shortId(item.id), userId: item.userId.slice(0, 64), reason: !row ? "no_mailbox" : row.status !== "active" ? "not_active" : "address_mismatch" });
      return true;
    }
    if (this.deps.db.mailGet(item.userId, id)) return true; // 重放（ack 丢了）：已入库
    let raw: Buffer;
    try {
      raw = Buffer.from(item.raw, "base64");
    } catch {
      log.warn("mail inbound discarded: raw is not base64", { id: shortId(item.id) });
      return true;
    }
    if (raw.length === 0 || raw.length > RAW_MAX_BYTES) {
      log.warn("mail inbound discarded: raw size out of range", { id: shortId(item.id), bytes: raw.length });
      return true;
    }
    let rel: string;
    try {
      rel = this.writeRaw(item.userId, id, raw);
    } catch (err) {
      log.warn("mail raw write failed — not acked", { id: shortId(item.id), err: String(err).slice(0, 200) });
      return false;
    }
    const parsed = await parseMail(raw);
    const now = this.now();
    try {
      this.deps.db.mailInsert({
        id,
        user_id: item.userId,
        dir: "in",
        from_addr: (parsed.from || item.from || "").slice(0, 500),
        to_addr: row.address,
        subject: parsed.subject.slice(0, 1000),
        snippet: snippetOf(parsed.snippetText),
        date: parsed.date ?? (item.receivedAt || now),
        raw_path: rel,
        raw_bytes: raw.length,
        read_at: null,
        created_at: now,
      });
    } catch (err) {
      if (this.deps.db.mailGet(item.userId, id)) return true; // 并发的同一封已入库
      log.warn("mail insert failed — not acked", { id: shortId(item.id), err: String(err).slice(0, 200) });
      return false;
    }
    log.info("mail received", { id, userId: item.userId, bytes: raw.length, attachments: parsed.attachments.length });
    this.trimUser(item.userId);
    this.deps.mailboxChanged(item.userId); // 未读数变了
    return true;
  }

  private userDir(userId: string): string {
    return join(this.dataDir, "mail", safeSegment(userId));
  }

  /** 原文落盘：`mail/` 与 `mail/<user>/` 0700，文件 0600。回相对 dataDir 的路径（入库用）。 */
  private writeRaw(userId: string, id: string, raw: Buffer): string {
    const root = join(this.dataDir, "mail");
    mkdirSync(root, { recursive: true, mode: 0o700 });
    chmodSync(root, 0o700);
    const dir = this.userDir(userId);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    const file = join(dir, `${id}.eml`);
    writeFileSync(file, raw, { mode: 0o600 });
    chmodSync(file, 0o600);
    return join("mail", safeSegment(userId), `${id}.eml`);
  }

  private readRaw(row: MailMessageRow): Buffer | null {
    if (!row.raw_path) return null;
    const abs = resolve(this.dataDir, row.raw_path);
    const root = resolve(this.dataDir, "mail");
    if (!abs.startsWith(root + "/")) return null;
    try {
      return readFileSync(abs);
    } catch {
      return null;
    }
  }

  private removeRaw(row: MailMessageRow): void {
    if (!row.raw_path) return;
    const abs = resolve(this.dataDir, row.raw_path);
    if (!abs.startsWith(resolve(this.dataDir, "mail") + "/")) return;
    try {
      rmSync(abs, { force: true });
    } catch {
      /* 留给下次清扫 */
    }
  }

  // ── 保留（§2.1）───────────────────────────────────────────────────────────────

  /** 90 天 / 每邮箱 500 封，按最旧删（元数据 + 原文一起）。回删了几封。 */
  sweepRetention(): number {
    const victims = this.deps.db.mailRetentionVictims(this.now() - this.retentionMs, MAIL_RETENTION_CAP);
    for (const row of victims) {
      this.removeRaw(row);
      this.deps.db.mailDeleteOne(row.id);
    }
    if (victims.length) log.info("mail retention sweep", { removed: victims.length });
    return victims.length;
  }

  private trimUser(userId: string): void {
    const victims = this.deps.db.mailRetentionVictims(0, MAIL_RETENTION_CAP).filter((r) => r.user_id === userId);
    for (const row of victims) {
      this.removeRaw(row);
      this.deps.db.mailDeleteOne(row.id);
    }
  }

  // ── 工具（§7.1 `genkiai-mail` → §14.4 `/internal/mail/*`；准入与「用谁的邮箱」已在 http.ts handleInternalMail 定完）──────────

  /**
   * 项目席选择卡的候选（§7.2 · 2026-10-10 Ethan 第三次细化）：项目可见成员（`usersForProject`）里
   * 有**激活**邮箱的人；发起人不是 Space 管理员 ⇒ 只剩发起人自己。发起人自己排第一。
   */
  pickCandidates(visible: ReadonlyArray<MailPerson>, principal: MailPerson, principalIsAdmin: boolean): MailPickCandidate[] {
    const pool = principalIsAdmin ? [principal, ...visible.filter((u) => u.id !== principal.id)] : [principal];
    const out: MailPickCandidate[] = [];
    for (const u of pool) {
      const row = this.activeMailbox(u.id);
      if (row) out.push({ id: u.id, name: u.name, address: row.address });
    }
    return out;
  }

  /**
   * 项目席选择卡（阻塞到答）：只推给发起人（audience），只认发起人的回答；**只有一个候选也弹**（Ethan：让人有意识地选、知道这一轮在动哪只邮箱）。
   * 卡的生死跟**这一轮**走，不跟某一次请求走（`ctx.liveConsumer` 由调用方按轮现查）：CLI 被 Bash 超时杀掉不撤卡，同一轮下一次 `genkiai-mail`
   * 接着等同一张（http.ts 的在途表）。回：选中的那位 / 撤回（轮结束、项目删除）/ 别人答了 / 发起人没选任何一项。
   */
  async pickMailbox(ctx: MailPickContext): Promise<{ ok: true; pick: MailPickCandidate } | { ok: false; reason: "expired" | "other_answered" | "not_picked" }> {
    const asks = this.deps.asks;
    if (!asks) return { ok: false, reason: "expired" };
    let answeredBy: { name: string; id: string | null } | null = null;
    const labelOf = (c: MailPickCandidate): string => `${c.name} · ${c.address}`;
    const { answer } = asks.registerLocal({
      projectId: ctx.roomId,
      question: mailPickCardText(ctx.actorName, ctx.principal, ctx.candidates.length),
      header: "邮箱 · Choose mailbox",
      options: ctx.candidates.map((c) => ({
        label: labelOf(c),
        description: c.id === ctx.principal.id ? "你自己的邮箱 / your own mailbox" : `成员 ${c.name} 的邮箱（你是 Space 管理员才有这一项）`,
      })),
      multiSelect: false,
      liveConsumer: ctx.liveConsumer,
      machine: ctx.machine,
      ...(ctx.seat !== undefined ? { seat: ctx.seat } : {}),
      ...(ctx.attribution ? { attribution: ctx.attribution } : {}),
      audience: [ctx.principal.id],
      onAnswered: (by) => {
        answeredBy = by;
      },
    });
    const closed = ctx.opened();
    let picked: string;
    try {
      picked = (await answer).trim();
    } finally {
      closed();
    }
    if (picked.startsWith("EXPIRED:")) return { ok: false, reason: "expired" };
    const by = answeredBy as { name: string; id: string | null } | null;
    if (!by || by.id !== ctx.principal.id) {
      log.warn("mailbox pick card answered by someone other than the turn principal — mail closed for this turn", { ...ctx.logFields, principal: ctx.principal.id, by: by?.id ?? null });
      return { ok: false, reason: "other_answered" };
    }
    const pick = ctx.candidates.find((c) => labelOf(c) === picked);
    return pick ? { ok: true, pick } : { ok: false, reason: "not_picked" };
  }

  /** `genkiai-mail status`：用的是谁的邮箱（地址 / 状态 / 未读）+ 本轮发起人。没有邮箱 ⇒ 200 `mailbox:null`（CLI 打 no_mailbox 那一句）。 */
  toolStatus(owner: MailPerson, principal: MailPerson, roomShared: boolean): MailHttpResult {
    const row = this.deps.db.mailboxOf(owner.id);
    const room = roomShared ? { room: "shared" } : {};
    if (!row) {
      const domain = this.domain() ?? "";
      return {
        status: 200,
        body: { ok: true, mailbox: null, principal, owner, domain, note: `${owner.name} has no mailbox yet (还没开：请 ${owner.name} 在 Plugins › Mail 里起一个名字${domain ? `，地址会是 <name>@${domain}` : ""}).`, ...room },
      };
    }
    const info = this.info(owner.id);
    const note =
      row.status === "active"
        ? `正在使用 ${owner.name} 的邮箱 ${row.address}（未读 ${info.unread ?? 0}）。Every send raises an approval card to ${principal.name}.`
        : `${owner.name}'s mailbox ${row.address} is still being activated; try again in a minute.`;
    return { status: 200, body: { ok: true, mailbox: info, principal, owner, domain: info.domain, note, ...room } };
  }

  toolList(owner: MailPerson, address: string, rawLimit: unknown, unreadOnly: unknown, roomShared: boolean): MailHttpResult {
    const limit = typeof rawLimit === "number" && Number.isFinite(rawLimit) ? Math.max(1, Math.min(LIST_MAX, Math.floor(rawLimit))) : 20;
    const items = this.deps.db.mailList(owner.id, limit, unreadOnly === true).map(metaOf);
    return { status: 200, body: { ok: true, owner, address, items, ...(roomShared ? { room: "shared" } : {}) } };
  }

  /** 2026-10-13 Ethan · 邮件要完整（验证链接不能丢）：`text` 的 html 兜底保留链接；有纯文本部分时，html 里有而正文里没有的链接
   *  另列在 `links`（Infura 这类信的纯文本只有按钮字）；`html:true` 再给去掉 JS 的 html 原文（`sanitizeMailHtml`）。 */
  /** T312 ③ · `reader`：读者是谁（路由准入时的 logFields：项目席 {projectId, turnId, seat}、Assistant 席 {staffId, seat, turnId}），进 `mail read by seat`。 */
  async toolRead(owner: MailPerson, address: string, rawId: unknown, roomShared: boolean, wantHtml = false, reader: Readonly<Record<string, string>> = {}): Promise<MailHttpResult> {
    const id = typeof rawId === "string" ? rawId.trim() : "";
    const row = id ? this.deps.db.mailGet(owner.id, id) : null;
    if (!row) return { status: 404, body: { code: "no_message", message: `No such message in ${owner.name}'s mailbox.` } };
    const { fields, bytes } = this.readFields(owner.id, row, await this.parseForRead(row), wantHtml);
    // T312 ③ · 行上署名读者；同一轮对同一封信只有第一次进默认通道，之后的重复读降 debug（带 repeat）。没有 turnId 的读者不去重
    const seenKey = reader["turnId"] ? `${owner.id}|${row.id}|${JSON.stringify(reader)}` : null;
    const repeat = seenKey !== null && this.readSeen.has(seenKey);
    if (seenKey !== null && !repeat) {
      this.readSeen.set(seenKey, this.now());
      if (this.readSeen.size > READ_SEEN_MAX) this.readSeen.delete(this.readSeen.keys().next().value!);
    }
    log[repeat ? "debug" : "info"]("mail read by seat", { ...reader, id: row.id, userId: owner.id, bytes, truncated: fields.truncated, ...(repeat ? { repeat: true } : {}) });
    return { status: 200, body: { ok: true, owner, address, ...fields, ...(roomShared ? { room: "shared" } : {}) } };
  }

  // ── 成员自己读信（Mail 插件页：`GET /api/plugins/mail/messages[/<id>]`；演示账号的闸在 http.ts）──────────────

  /** 成员读自己邮箱的三道闸：没有邮件服务 ⇒ 503 mail_unavailable；此刻已不是这个 Space 的成员（`isStudioMember`，与启用同一个判据：
   *  离开之后、服务端释放邮箱之前那一段也算）⇒ 403 not_member；还没开邮箱 ⇒ 404 no_mailbox。开通中（pending）放过去。 */
  private ownerGate(userId: string): MailHttpResult | null {
    if (!this.deps.transport) return this.fail("mail_unavailable", "Mail is not available on this Studio.");
    return this.ownerNow(userId);
  }

  /** 成员与邮箱还在（`ownerGate` 后两道；读信解析完正文之后再判一次）。 */
  private ownerNow(userId: string): MailHttpResult | null {
    if (!isStudioMember(this.deps.db, userId)) return this.fail("not_member", NOT_MEMBER_MESSAGE);
    if (!this.deps.db.mailboxOf(userId)) return { status: 404, body: { code: "no_mailbox", message: "You don't have a mailbox yet. Set one up under Plugins › Mail." } };
    return null;
  }

  /**
   * 成员自己的信，一页：只有他自己邮箱里的，收的发的都在，次序与席位的 list 相同（按到达时间，新的在前）。
   * `limit` 缺省 50、钳到 1..200，不是数 ⇒ 缺省；`before` = 上一页最后一封的 id（键集翻页），不是这只邮箱里的信 ⇒ 404 no_message。
   */
  ownerList(userId: string, rawLimit: string | null, rawBefore: string | null): MailHttpResult {
    const gate = this.ownerGate(userId);
    if (gate) return gate;
    const n = rawLimit === null || rawLimit.trim() === "" ? NaN : Number(rawLimit);
    const limit = Number.isFinite(n) ? Math.max(1, Math.min(OWNER_LIST_MAX, Math.floor(n))) : OWNER_LIST_DEFAULT;
    let rows: MailMessageRow[];
    if (rawBefore) {
      const cursor = MESSAGE_ID_RE.test(rawBefore) ? this.deps.db.mailGet(userId, rawBefore) : null;
      if (!cursor) return noMessage();
      rows = this.deps.db.mailListBefore(userId, cursor, limit + 1);
    } else {
      rows = this.deps.db.mailList(userId, limit + 1, false);
    }
    return { status: 200, body: { items: rows.slice(0, limit).map(metaOf), more: rows.length > limit } };
  }

  /** 成员自己的一封信（`MailMessageFull`：总带 html 两格，没有 html 部分 ⇒ ""）。不是他邮箱里的 id ⇒ 404 no_message。读收到的信标已读。
   *  解析正文要等：解析完再判一次人与邮箱（这期间他离开了 Space、邮箱被释放 ⇒ 照闸的码回，不标已读、不交正文）。 */
  async ownerRead(userId: string, rawId: string): Promise<MailHttpResult> {
    const gate = this.ownerGate(userId);
    if (gate) return gate;
    const row = MESSAGE_ID_RE.test(rawId) ? this.deps.db.mailGet(userId, rawId) : null;
    if (!row) return noMessage();
    const parsed = await this.parseForRead(row);
    const again = this.ownerNow(userId);
    if (again) {
      log.info("mail read by owner refused after parse", { id: row.id, userId, code: again.body["code"] });
      return again;
    }
    const { fields, bytes } = this.readFields(userId, row, parsed, true);
    log.info("mail read by owner", { id: row.id, userId, bytes });
    return { status: 200, body: { ...fields } };
  }

  /** 读信的解析那一段（要等）：原文在 ⇒ MIME 解析；原文没了 ⇒ 用库里的主题、发件人与摘要。 */
  private async parseForRead(row: MailMessageRow): Promise<Pick<ParsedMail, "text" | "html" | "attachments">> {
    const raw = this.readRaw(row);
    return raw ? await parseMail(raw) : { text: row.snippet, html: "", attachments: [] };
  }

  /**
   * 解析好的信变成回执里的那几格（席位的 read 与成员的读信共用）：正文按 32 KiB 截断；html 里有、正文里没写出的链接补列；
   * `wantHtml` ⇒ 再给去掉脚本的 html（128 KiB 截断，没有 html 部分 ⇒ ""）。收到的信标已读：这一次把它从未读变成已读 ⇒ 重发主人的 `plugins` 帧。
   * 不等任何东西（标已读与回执之间没有空当）。`bytes` = 正文全文的字节数，只进日志。
   */
  private readFields(ownerId: string, row: MailMessageRow, parsed: Pick<ParsedMail, "text" | "html" | "attachments">, wantHtml: boolean): { fields: MailMessageFields; bytes: number } {
    const full = Buffer.from(parsed.text, "utf8");
    const truncated = full.length > READ_TEXT_MAX_BYTES;
    const text = truncated ? cutUtf8(parsed.text, READ_TEXT_MAX_BYTES) : parsed.text;
    const links = parsed.html ? htmlLinks(parsed.html).filter((l) => !text.includes(l.url)).slice(0, READ_LINKS_MAX) : [];
    const safeHtml = wantHtml ? sanitizeMailHtml(parsed.html, READ_HTML_MAX_BYTES) : "";
    const htmlTruncated = Buffer.byteLength(safeHtml, "utf8") > READ_HTML_MAX_BYTES;
    if (row.dir === "in" && this.deps.db.mailMarkRead(ownerId, row.id, this.now())) this.deps.mailboxChanged(ownerId); // 未读数变了
    return {
      bytes: full.length,
      fields: {
        id: row.id,
        dir: row.dir,
        from: row.from_addr,
        to: row.to_addr,
        subject: row.subject,
        date: row.date,
        text,
        truncated,
        links,
        ...(wantHtml ? { html: htmlTruncated ? cutUtf8(safeHtml, READ_HTML_MAX_BYTES) : safeHtml, htmlTruncated } : {}),
        attachments: parsed.attachments,
      },
    };
  }

  /**
   * `--in-reply-to`：CLI 给的是本地 id（`genkiai-mail list` 里那一列）⇒ 换成那封信的 Message-ID；给的本来就是 Message-ID（带 `@`）⇒ 原样。
   * 只在这只邮箱里找（别人的信 id 对不上 ⇒ 拒）。
   */
  private async inReplyToOf(ownerId: string, raw: unknown): Promise<{ ok: true; value?: string } | { ok: false; message: string }> {
    const v = typeof raw === "string" ? raw.trim() : "";
    if (!v) return { ok: true };
    if (!/^(in|out)-[A-Za-z0-9]+$/.test(v)) return { ok: true, value: v };
    const row = this.deps.db.mailGet(ownerId, v);
    if (!row) return { ok: false, message: "--in-reply-to names no message in this mailbox (use an id from `genkiai-mail list`)." };
    const buf = this.readRaw(row);
    const mid = buf ? (await parseMail(buf)).messageId : "";
    if (!mid) return { ok: false, message: "That message has no Message-ID to reply to; send it without --in-reply-to." };
    return { ok: true, value: mid.startsWith("<") ? mid : `<${mid}>` };
  }

  /**
   * 发信（§6）：初筛 → 发起人卡（阻塞到答，卡跟这次请求走：请求被丢下就撤）→ relay → 落 `dir=out`。
   * 别人替发起人答了卡 ⇒ 当拒绝，并撤本轮发起人（与云浏览器同一条线）。不自动重试：失败原样回给席位（再来一次就再过一张卡）。
   */
  async toolSend(ctx: MailSendContext, args: Record<string, unknown>): Promise<MailHttpResult> {
    const row = this.activeMailbox(ctx.owner.id);
    if (!row) return { status: 404, body: { code: "no_mailbox", message: `${ctx.owner.name} has no active mailbox.` } };
    const t = this.deps.transport;
    // 看 online 不看 ready：撤 ready 只挡新激活，已有邮箱照常收发（AUDIT 498e1d75 #3）
    if (!t || !t.online()) return { status: 503, body: { code: "mail_unavailable", message: "Mail sending is not available on this Studio right now." } };
    const irt = await this.inReplyToOf(ctx.owner.id, args["inReplyTo"]);
    if (!irt.ok) return { status: 200, body: { ok: false, code: "send_rejected", message: irt.message } };
    const draft = sendDraftOf({ ...args, inReplyTo: irt.value });
    if (!draft.ok) return { status: 200, body: { ok: false, code: "send_rejected", message: draft.message } };
    const asks = this.deps.asks;
    if (!asks) return { status: 503, body: { code: "mail_unavailable", message: "Approval cards are not available." } };
    let answeredBy: { name: string; id: string | null } | null = null;
    const { ask: opened, answer } = asks.registerLocal({
      liveConsumer: ctx.bind.liveConsumer,
      machine: ctx.bind.machine,
      projectId: ctx.roomId,
      question: mailSendCardText(ctx.actorName, ctx.principal, ctx.owner, row.address, draft.value),
      header: "邮箱 · Send email",
      options: MAIL_SEND_OPTIONS,
      multiSelect: false,
      ...(ctx.seat !== undefined ? { seat: ctx.seat } : {}),
      ...(ctx.attribution ? { attribution: ctx.attribution } : {}),
      audience: [ctx.principal.id],
      onAnswered: (by) => {
        answeredBy = by;
      },
    });
    ctx.bind.onAbandoned(() => void asks.withdraw(opened.id, withdrawalReason("this card was withdrawn because the genkiai-mail call that opened it was dropped.")));
    const picked = (await answer).trim();
    if (picked.startsWith("EXPIRED:")) return { status: 200, body: { ok: false, code: "rejected", message: picked } };
    const by = answeredBy as { name: string; id: string | null } | null;
    if (!by || by.id !== ctx.principal.id) {
      // 卡只该发起人答：别人点了（不论点的是什么）= 拒绝，且本轮发起人一并撤掉（与云浏览器被代答同口径）
      ctx.dropPrincipal();
      log.warn("mail send card answered by someone other than the turn principal — treated as rejected", { ...ctx.logFields, principal: ctx.principal.id, by: by?.id ?? null });
      return { status: 200, body: { ok: false, code: "rejected", message: `Someone other than ${ctx.principal.name} answered the send card, so nothing was sent and mail is closed for this turn. Only ${ctx.principal.name} can approve email.` } };
    }
    if (picked !== MAIL_SEND_APPROVE) {
      return { status: 200, body: { ok: false, code: "rejected", message: `${ctx.principal.name} did not approve sending: ${picked || "(no reason given)"}. Nothing was sent; do not retry unless they ask.` } };
    }
    if (!ctx.principalStill()) {
      return { status: 200, body: { ok: false, code: "rejected", message: `This turn is no longer ${ctx.principal.name}'s alone (someone else's message was folded in), so nothing was sent.` } };
    }
    const live = this.activeMailbox(ctx.owner.id);
    if (!live || live.address !== row.address) return { status: 404, body: { code: "no_mailbox", message: "The mailbox changed while the card was open; nothing was sent." } };
    const r = await t.send({ userId: ctx.owner.id, from: live.address, ...draft.value });
    if (!r.ok) {
      log.warn("mail send failed", { ...ctx.logFields, userId: ctx.owner.id, code: r.code, uncertain: r.uncertain === true });
      return { status: 200, body: { ok: false, code: r.code, message: r.uncertain ? `${r.message} — the relay did not confirm; check with ${ctx.principal.name} before sending again.` : r.message } };
    }
    // 等 relay 回执的这段时间主人可能离开了 Space（邮箱随之释放、本地数据已清空）：信已经发出去了，但不再给这只邮箱留副本 ——
    // 释放就是清空，不复活（AUDIT 498e1d75 #3）。离开又回来、同名重开也算换了一只（activated_at 不同）。
    const still = this.activeMailbox(ctx.owner.id);
    if (!still || still.address !== live.address || still.activated_at !== live.activated_at) {
      log.warn("mail sent but the mailbox was released meanwhile — no local copy kept", { ...ctx.logFields, userId: ctx.owner.id });
      return { status: 200, body: { ok: true, id: null, owner: ctx.owner, address: live.address, ...(r.messageId ? { messageId: r.messageId } : {}), note: "The email was sent, but the mailbox was removed while it was being sent (its owner is no longer in this Space), so no copy was kept.", ...(ctx.roomShared ? { room: "shared" } : {}) } };
    }
    const id = `out-${randomBytes(9).toString("hex")}`;
    const now = this.now();
    const raw = composeEml(live.address, draft.value, now, r.messageId);
    let rel: string | null = null;
    try {
      rel = this.writeRaw(ctx.owner.id, id, raw);
    } catch (err) {
      log.warn("mail sent but local copy failed", { id, err: String(err).slice(0, 200) });
    }
    this.deps.db.mailInsert({
      id,
      user_id: ctx.owner.id,
      dir: "out",
      from_addr: live.address,
      to_addr: draft.value.to.join(", "),
      subject: draft.value.subject,
      snippet: snippetOf(draft.value.text),
      date: now,
      raw_path: rel,
      raw_bytes: raw.length,
      read_at: now,
      created_at: now,
    });
    log.info("mail sent", { id, ...ctx.logFields, userId: ctx.owner.id, principal: ctx.principal.id, recipients: draft.value.to.length, bytes: raw.length });
    return { status: 200, body: { ok: true, id, owner: ctx.owner, address: live.address, ...(r.messageId ? { messageId: r.messageId } : {}), ...(ctx.roomShared ? { room: "shared" } : {}) } };
  }
}

export const MAIL_SEND_APPROVE = "Send";
const MAIL_SEND_OPTIONS: AskOption[] = [
  { label: MAIL_SEND_APPROVE, description: "照上面的原文发出" },
  { label: "Don't send", description: "不发" },
];

/** 选择卡正文：谁要用 / 只有发起人能选 / 选了之后本轮都用它、发信另有确认卡。 */
export function mailPickCardText(actorName: string, principal: MailPerson, count: number): string {
  return [
    `「${actorName}」这一轮要用邮箱（genkiai-mail）—— 请选这一轮用哪一只${count > 1 ? `（${count} 个可选）` : ""}：`,
    `${actorName} wants to use a mailbox in this turn — pick which one:`,
    ``,
    `选定后本轮收信 / 读信都用它，下一轮重新选；每次发信还会另弹一张卡请你确认。`,
    `只有 ${principal.name}（本轮发起人）能选 —— 别人点了、或这张卡被撤回，本轮邮箱一律关闭。`,
  ].join("\n");
}

/** 发信卡正文（§6 第 2 条）：收件人 / 主题 / 正文前 500 字 / 发件地址；用的是谁的邮箱、只有谁能批。 */
export function mailSendCardText(actorName: string, principal: MailPerson, owner: MailPerson, from: string, d: { to: string[]; subject: string; text: string; inReplyTo?: string }): string {
  const preview = d.text.length > CARD_PREVIEW_CHARS ? `${d.text.slice(0, CARD_PREVIEW_CHARS)}…（共 ${d.text.length} 字 / ${d.text.length} chars in total）` : d.text;
  const own = owner.id === principal.id;
  return [
    `「${actorName}」想用${own ? "你的邮箱" : ` ${owner.name} 的邮箱`}发一封信：`,
    `${actorName} wants to send an email from ${own ? "your mailbox" : `${owner.name}'s mailbox`}:`,
    ``,
    `From: ${from}`,
    `To: ${d.to.join(", ")}`,
    `Subject: ${d.subject || "(no subject)"}`,
    ...(d.inReplyTo ? [`In-Reply-To: ${d.inReplyTo}`] : []),
    ``,
    preview,
    ``,
    `Send = 照上面的原文发出；Don't send = 不发。只有 ${principal.name}（本轮发起人）能批准 —— 别人点了一律当不发。`,
  ].join("\n");
}

type SendDraft = { to: string[]; subject: string; text: string; inReplyTo?: string };
const EMAIL_RE = /^[^\s@<>()",;:\\[\]]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/;

/** 发信参数初筛（relay 再核一遍）。 */
export function sendDraftOf(args: Record<string, unknown>): { ok: true; value: SendDraft } | { ok: false; message: string } {
  const rawTo = Array.isArray(args["to"]) ? args["to"] : typeof args["to"] === "string" ? [args["to"]] : [];
  const to = rawTo.filter((x): x is string => typeof x === "string").map((x) => x.trim()).filter(Boolean);
  if (to.length === 0) return { ok: false, message: "At least one recipient is required." };
  if (to.length > SEND_MAX_RECIPIENTS) return { ok: false, message: `At most ${SEND_MAX_RECIPIENTS} recipients.` };
  const bad = to.find((a) => a.length > 254 || !EMAIL_RE.test(a));
  if (bad !== undefined) return { ok: false, message: "A recipient is not a plain email address (name@example.com)." };
  const subject = (typeof args["subject"] === "string" ? args["subject"] : "").replace(/[\r\n]+/g, " ").trim();
  if (subject.length > SEND_SUBJECT_MAX) return { ok: false, message: `Subject is longer than ${SEND_SUBJECT_MAX} characters.` };
  const text = typeof args["text"] === "string" ? args["text"] : "";
  if (!text.trim()) return { ok: false, message: "The message body is empty." };
  if (Buffer.byteLength(text, "utf8") > SEND_TEXT_MAX_BYTES) return { ok: false, message: "The message body is larger than 64 KB." };
  const irt = typeof args["inReplyTo"] === "string" ? args["inReplyTo"].trim() : "";
  if (/[\r\n]/.test(irt) || irt.length > 998) return { ok: false, message: "inReplyTo must be a single Message-ID." };
  return { ok: true, value: { to: [...new Set(to.map((a) => a.toLowerCase()))], subject, text, ...(irt ? { inReplyTo: irt } : {}) } };
}

interface ParsedAttachment {
  name: string;
  type: string;
  size: number;
}
interface ParsedMail {
  subject: string;
  from: string;
  /** 纯文本部分；没有就用 html 兜底（链接写成 `[字](url)`）。 */
  text: string;
  /** 入库 snippet 用的正文：html 兜底时不带链接（200 字别被长 URL 占满）。 */
  snippetText: string;
  /** html 部分原文（没有 ⇒ ""）：补列链接与 `read --html` 用。 */
  html: string;
  date: number | null;
  attachments: ParsedAttachment[];
  /** 信头 Message-ID（`--in-reply-to <本地 id>` 换成它）；没有 ⇒ ""。 */
  messageId: string;
}

/** MIME 解析（§5.4，postal-mime）：subject / from / date / text（没有 text 用 html 去标签、留链接）+ html 原文 + 附件只记名字 / 类型 / 大小。解析失败不抛。 */
export async function parseMail(raw: Buffer): Promise<ParsedMail> {
  try {
    const email = await PostalMime.parse(raw, { attachmentEncoding: "arraybuffer" });
    const fromAddr = email.from && "address" in email.from && email.from.address ? email.from.address : "";
    const fromName = email.from?.name ?? "";
    const from = fromAddr ? (fromName ? `${fromName} <${fromAddr}>` : fromAddr) : fromName;
    const html = typeof email.html === "string" ? email.html : "";
    const hasText = !!(email.text && email.text.trim());
    const text = hasText ? email.text! : html ? htmlToText(html) : "";
    const ms = email.date ? Date.parse(email.date) : NaN;
    return {
      subject: email.subject ?? "",
      from,
      text,
      snippetText: hasText ? email.text! : html ? htmlToText(html, false) : "",
      html,
      date: Number.isFinite(ms) ? ms : null,
      attachments: (email.attachments ?? []).map((a) => ({ name: a.filename ?? "", type: a.mimeType ?? "", size: sizeOf(a.content) })),
      messageId: typeof email.messageId === "string" ? email.messageId.trim() : "",
    };
  } catch (err) {
    log.warn("mail parse failed", { err: String(err).slice(0, 200) });
    return { subject: "", from: "", text: "", snippetText: "", html: "", date: null, attachments: [], messageId: "" };
  }
}

function sizeOf(c: ArrayBuffer | Uint8Array | string): number {
  if (typeof c === "string") return Buffer.byteLength(c, "utf8");
  return c.byteLength;
}

const hrefOf = (value: string | null | undefined): string => decodeEntities(value ?? "").replace(/[\u0000- ]+/g, "");
const isWebLink = (url: string): boolean => /^https?:\/\//i.test(url);

/** 一个 html 记号：两个标签之间的一段文字（实体未解），或一个开 / 闭标签（名字与属性名小写，属性值是原文、实体未解；没有值 ⇒ null）。 */
type HtmlToken =
  | { kind: "text"; text: string }
  | { kind: "tag"; name: string; closing: boolean; attrs: { name: string; value: string | null }[] };

const isHtmlSpace = (c: number): boolean => c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0c || c === 0x0d;
const isAsciiAlpha = (c: number): boolean => (c | 0x20) >= 0x61 && (c | 0x20) <= 0x7a;

/** 线性的 html 分词，按浏览器的分词规则切标签（review #15：恶意信能让会回溯的正则跑成平方级、卡住整个 Studio）。
 *  每个字符只看一次，位置只往前走：注释 `<!-- … -->`、`<!…>` / `<?…>` 声明与 `</` 后不是字母的坏结束标签都丢掉（浏览器当注释）；
 *  `<` 后不是字母也不是 `/!?` ⇒ 这个 `<` 是文字；标签或注释没写完就到了结尾 ⇒ 余下的整段丢掉（浏览器也丢）。
 *  script / style 里的内容也按标签切，不当原文 —— 调用方只会删掉它们，切法不同只影响删多少，不影响留下的东西安全不安全。 */
function* htmlTokens(html: string): Generator<HtmlToken> {
  const n = html.length;
  let i = 0;
  while (i < n) {
    const lt = html.indexOf("<", i);
    if (lt < 0) {
      yield { kind: "text", text: html.slice(i) };
      return;
    }
    if (lt > i) yield { kind: "text", text: html.slice(i, lt) };
    const c = html.charCodeAt(lt + 1);
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      if (end < 0) return;
      i = end + 3;
      continue;
    }
    if (c === 0x21 || c === 0x3f || (c === 0x2f && !isAsciiAlpha(html.charCodeAt(lt + 2)))) {
      const end = html.indexOf(">", lt + 1);
      if (end < 0) return;
      i = end + 1;
      continue;
    }
    if (c !== 0x2f && !isAsciiAlpha(c)) {
      yield { kind: "text", text: "<" };
      i = lt + 1;
      continue;
    }
    const closing = c === 0x2f;
    let j = lt + (closing ? 2 : 1);
    const nameStart = j;
    while (j < n && !isHtmlSpace(html.charCodeAt(j)) && html[j] !== "/" && html[j] !== ">") j++;
    const name = html.slice(nameStart, j).toLowerCase();
    const attrs: { name: string; value: string | null }[] = [];
    for (;;) {
      while (j < n && (isHtmlSpace(html.charCodeAt(j)) || html[j] === "/")) j++;
      if (j >= n) return;
      if (html[j] === ">") {
        j++;
        break;
      }
      const attrStart = j++; // 属性名的第一个字符照收（`=` 也算，与浏览器一样）
      while (j < n && !isHtmlSpace(html.charCodeAt(j)) && html[j] !== "/" && html[j] !== ">" && html[j] !== "=") j++;
      const attrName = html.slice(attrStart, j).toLowerCase();
      while (j < n && isHtmlSpace(html.charCodeAt(j))) j++;
      let value: string | null = null;
      if (html[j] === "=") {
        j++;
        while (j < n && isHtmlSpace(html.charCodeAt(j))) j++;
        const quote = html[j];
        if (quote === '"' || quote === "'") {
          const end = html.indexOf(quote, j + 1);
          if (end < 0) return;
          value = html.slice(j + 1, end);
          j = end + 1;
        } else {
          const valueStart = j;
          while (j < n && !isHtmlSpace(html.charCodeAt(j)) && html[j] !== ">") j++;
          value = html.slice(valueStart, j);
        }
      }
      attrs.push({ name: attrName, value });
    }
    yield { kind: "tag", name, closing, attrs };
    i = j;
  }
}

const attrOf = (t: { attrs: { name: string; value: string | null }[] }, name: string): string | null => t.attrs.find((a) => a.name === name)?.value ?? null;

/** 转文本时连内容一起跳过的元素；`<head>` 里的内容也跳过，到 `</head>`、第一个不属于 head 的开标签（如 `<body>`）或第一段非空白文字为止，与浏览器一样。 */
const TEXT_SKIPPED = new Set(["script", "style", "title"]);
const HEAD_CONTENT = new Set(["meta", "link", "base", "noscript", "template", "title", "style", "script"]);
const BLOCK_END = new Set(["p", "div", "tr", "li", "h1", "h2", "h3", "h4", "h5", "h6", "table", "blockquote"]);
/** 补列链接时最多看多少个不同的 URL（toolRead 拿每条去比对 ≤ 32 KB 的正文）。 */
const LINKS_SCAN_MAX = 200;

/** html → 纯文本 + http(s) 链接，一遍线性扫描。块级结束标签换行、其余标签换成空格、实体解开；`keepLinks` 时链接写成 `[按钮字](url)`
 *  （按钮字为空取图片的 alt）。新的 `<a>` 先结束上一个（浏览器也这样）；`links` 按出现顺序、按 URL 去重。 */
function walkHtml(html: string, keepLinks: boolean): { text: string; links: MailLink[] } {
  const parts: string[] = [];
  const links: MailLink[] = [];
  const seen = new Set<string>();
  let skip = "";
  let inHead = false;
  let link: { url: string; at: number; alt: string } | null = null;
  const closeLink = (): void => {
    if (!link) return;
    const inner = parts.splice(link.at);
    const label = inner.join("").replace(/\s+/g, " ").trim() || link.alt;
    if (!seen.has(link.url) && seen.size < LINKS_SCAN_MAX) {
      seen.add(link.url);
      links.push({ label: label.slice(0, 200), url: link.url.slice(0, READ_LINK_URL_MAX) });
    }
    parts.push(keepLinks ? (!label || label === link.url ? ` ${link.url} ` : ` [${label}](${link.url}) `) : ` ${inner.join("")} `);
    link = null;
  };
  for (const t of htmlTokens(html)) {
    if (t.kind === "text") {
      if (skip || (inHead && !t.text.trim())) continue;
      inHead = false; // head 里出现非空白文字 ⇒ head 已经结束
      parts.push(t.text.includes("&") ? decodeEntities(t.text) : t.text);
      continue;
    }
    if (skip) {
      if (t.closing && t.name === skip) skip = "";
      continue;
    }
    if (inHead) {
      if (t.closing && t.name === "head") inHead = false;
      else if (!t.closing && TEXT_SKIPPED.has(t.name)) skip = t.name;
      if (t.closing || HEAD_CONTENT.has(t.name)) continue;
      inHead = false;
    }
    if (!t.closing && (t.name === "head" || TEXT_SKIPPED.has(t.name))) {
      if (t.name === "head") inHead = true;
      else skip = t.name;
      continue;
    }
    if (t.name === "a") {
      closeLink();
      parts.push(" ");
      const url = t.closing ? "" : hrefOf(attrOf(t, "href"));
      if (isWebLink(url)) link = { url, at: parts.length, alt: "" };
      continue;
    }
    if (link && !link.alt && t.name === "img") link.alt = decodeEntities(attrOf(t, "alt") ?? "").replace(/\s+/g, " ").trim();
    parts.push(t.name === "br" ? "\n" : t.closing && BLOCK_END.has(t.name) ? "\n" : " ");
  }
  closeLink();
  const text = parts
    .join("")
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { text, links };
}

/** html → 纯文本（只为没有 text 部分的信兜底）：去 script / style / head、块级换行、去标签、解实体、压空白。
 *  2026-10-13 Ethan · `keepLinks`（默认）把 http(s) 链接写成 `[按钮字](url)`，验证邮件常常只有一个按钮；入库 snippet 不要链接。 */
export function htmlToText(html: string, keepLinks = true): string {
  return walkHtml(html, keepLinks).text;
}

function decodeEntities(s: string): string {
  return s
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    // 浏览器也认不带分号的数字实体与 &colon; / &Tab; / &NewLine;（`javascript&colon;…` 这类写法要先解开才认得出）
    .replace(/&#(\d+);?/g, (_, d: string) => safeCodePoint(Number(d)))
    .replace(/&#x([0-9a-f]+);?/gi, (_, h: string) => safeCodePoint(parseInt(h, 16)))
    .replace(/&colon;/gi, ":")
    .replace(/&tab;/gi, "\t")
    .replace(/&newline;/gi, "\n")
    .replace(/&amp;/gi, "&");
}

/** html 里的 http(s) 链接（按出现顺序、按 URL 去重、至多 200 个）；按钮字为空时取图片的 alt。 */
export function htmlLinks(html: string): MailLink[] {
  return walkHtml(html, true).links;
}

/** 连内容一起删的元素（没有结束标签 ⇒ 删到结尾）与只删标签的元素（`<noscript>` 只拆壳：禁了 JS，正该显示它的内容；SVG 动画能把
 *  `javascript:` 写进 `href`）。 */
const ACTIVE_ELEMENTS = new Set(["script", "iframe", "object", "applet", "frameset"]);
const DROPPED_TAGS = new Set(["frame", "embed", "base", "noscript", "set", "animate", "animatemotion", "animatetransform"]);
const URL_ATTRS = new Set(["href", "src", "action", "formaction", "xlink:href", "background", "poster", "data"]);
const SAFE_TAG_NAME_RE = /^[a-z][a-z0-9-]*(?::[a-z][a-z0-9-]*)?$/;
const SAFE_ATTR_NAME_RE = /^[a-z_:][a-z0-9_:.-]*$/;
const escapeAttr = (v: string): string => v.replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** `read --html`（2026-10-13 Ethan：邮件完整，只禁 JS）：按 `htmlTokens` 切开后重新写出 —— 删 script / 嵌入元素 / meta refresh /
 *  SVG 动画，删每个 `on*` 属性，`javascript:` / `vbscript:` / `data:`（图片除外）的地址属性整个删掉；其余标签、属性、样式、文字原样。
 *  review #15：输出里每个 `<` 都是这里写出的一个检查过的标签 —— 文字里的 `<`、属性值里的 `"` `<` `>` 一律转成实体，名字不合规的
 *  标签和属性整个丢掉，所以删掉中间的东西拼不出新标签，属性值里也藏不住标签。`maxChars`：输出超过这么多字符就停（调用方再截断）。 */
export function sanitizeMailHtml(html: string, maxChars = Infinity): string {
  let out = "";
  let skip = "";
  for (const t of htmlTokens(html)) {
    if (out.length > maxChars) break;
    if (t.kind === "text") {
      if (!skip) out += t.text.replace(/</g, "&lt;");
      continue;
    }
    if (skip) {
      if (t.closing && t.name === skip) skip = "";
      continue;
    }
    if (!SAFE_TAG_NAME_RE.test(t.name)) continue;
    if (ACTIVE_ELEMENTS.has(t.name)) {
      if (!t.closing) skip = t.name;
      continue;
    }
    if (DROPPED_TAGS.has(t.name) || (t.name === "meta" && /refresh/i.test(attrOf(t, "http-equiv") ?? ""))) continue;
    if (t.closing) {
      out += `</${t.name}>`;
      continue;
    }
    let attrs = "";
    for (const a of t.attrs) {
      if (!SAFE_ATTR_NAME_RE.test(a.name) || a.name.startsWith("on")) continue;
      if (a.value !== null && URL_ATTRS.has(a.name)) {
        const v = hrefOf(a.value).toLowerCase();
        if (/^(javascript|vbscript):/.test(v) || (v.startsWith("data:") && !v.startsWith("data:image/"))) continue;
      }
      attrs += a.value === null ? ` ${a.name}` : ` ${a.name}="${escapeAttr(a.value)}"`;
    }
    out += `<${t.name}${attrs}>`;
  }
  return out;
}

function safeCodePoint(n: number): string {
  return Number.isInteger(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : " ";
}

/** 入库的 snippet：前 200 字、压空白、过 redact（§5.4）。 */
export function snippetOf(text: string): string {
  return redactSecrets(text.replace(/\s+/g, " ").trim()).slice(0, SNIPPET_MAX);
}

/** 成员读信时 id 对不上（没有这封、不是他的、形状不对）。 */
function noMessage(): MailHttpResult {
  return { status: 404, body: { code: "no_message", message: "There is no such message in your mailbox." } };
}

function metaOf(r: MailMessageRow): MailMessageMeta {
  return { id: r.id, dir: r.dir, from: r.from_addr, to: r.to_addr, subject: r.subject, snippet: r.snippet, date: r.date, read: r.read_at !== null, bytes: r.raw_bytes };
}

/** relay 的投递 id → 本地 id（确定性：同一封重放落在同一行；不把外来字符串拼进文件名）。 */
function inboundIdOf(relayId: string): string {
  return `in-${createHash("sha256").update(relayId).digest("hex").slice(0, 24)}`;
}

/** 文件名段：userId 照常是 `[A-Za-z0-9_-]`；不是就取哈希（不让外来字符串拼路径）。 */
function safeSegment(userId: string): string {
  return /^[A-Za-z0-9_-]{1,80}$/.test(userId) ? userId : `u-${createHash("sha256").update(userId).digest("hex").slice(0, 24)}`;
}

function shortId(id: unknown): string {
  return typeof id === "string" ? id.slice(0, 80) : "";
}

/** 按 UTF-8 字节截断（不劈开多字节字符）。 */
function cutUtf8(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString("utf8");
}

/** 发出那封信的本地留底（.eml）：最小 RFC 5322 + base64 正文；真正发出去的原文由 relay 组（显示名 / Message-ID 归它）。 */
function composeEml(from: string, d: SendDraft, at: number, messageId?: string): Buffer {
  const enc = (s: string): string => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, "utf8").toString("base64")}?=`);
  const body = Buffer.from(d.text, "utf8").toString("base64").replace(/.{76}/g, "$&\r\n");
  const lines = [
    `From: ${from}`,
    `To: ${d.to.join(", ")}`,
    `Subject: ${enc(d.subject)}`,
    `Date: ${new Date(at).toUTCString()}`,
    ...(messageId ? [`Message-ID: ${messageId.startsWith("<") ? messageId : `<${messageId}>`}`] : []),
    ...(d.inReplyTo ? [`In-Reply-To: ${d.inReplyTo}`] : []),
    `MIME-Version: 1.0`,
    `Content-Type: text/plain; charset=utf-8`,
    `Content-Transfer-Encoding: base64`,
    ``,
    body,
    ``,
  ];
  return Buffer.from(lines.join("\r\n"), "utf8");
}

/** 测试缝：现有原文文件是否在（冒烟用）。 */
export function mailRawExists(dataDir: string, rel: string | null): boolean {
  return !!rel && existsSync(resolve(dataDir, rel));
}
