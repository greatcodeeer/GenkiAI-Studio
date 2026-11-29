/**
 * App Review 演示用户（2026-10-28 Ethan）。
 *
 * relay 给一个固定账号开了账号密码登录（relay `demo-account.ts`），密码只写进 App Store Connect 的审核信息，
 * 所以只有苹果审核员会用它。它的身份断言带 `demo: true`，`auth.ts` 的 relaySignIn 把这个用户记成演示用户（`users.demo`）。
 * 演示用户是普通成员（只看得到自己 team 的项目），AI 回合照常用完整权限（Ethan 拍板），另外：
 *
 * 1. **每日 AI 花费上限** `DEMO_DAILY_BUDGET_USD`（UTC 日期）。花费 = 演示用户看得见的项目与它自己的 Assistant 房里所有 AI 回合的
 *    估算美元（token-ledger 的用量旁听，`estimateUsageUsd` 按新输入 / 缓存写 / 缓存读 / 输出分开计价）。满了以后演示用户发消息被拒，
 *    第二天自动恢复。估算按偏高的单价算：真实花费只会比上限少。
 * 2. **拒掉的 WS 帧**（`DEMO_DENIED_FRAMES`）：会在预算检查之外继续花钱或长时间占机器的（Auto-Run 启动、定时任务、
 *    会议整理、语音通话），以及新建 Assistant。自动建的 Jarvis 照常能用（Ethan 拍板）。演示用户没有插件（`plugins.ts` `pluginsFor` 回 `{}`）：
 *    邮箱能从 rsi.am 对外发信，iPhone 插件要连一台外面的机器。
 * 3. **拒掉的 HTTP 写**（`demoHttpRefusal`）：整个 Space 共用的东西（Library、共享域文件）、
 *    成员邮箱（`/api/plugins/mail`）、Assistant 房的实时语音通话、远程主机（项目的与 iPhone 插件房间的）、独立 review。改显示名在 `PATCH /api/me` 里拒（输出语言照改）。
 *    owner 专属的操作本来就按角色拒，这里不重复。
 * 4. **内部接口后备**：AI 替演示用户建定时任务同样拒 —— `hub.cronAdd/cronUpdate`（UI、`/internal/cron`、自己 Assistant 的工具都过），
 *    Assistant 工具另按这一轮的发起人再判一次（`DEMO_BLOCKED_STAFF_TOOLS`，共享 Assistant 的主人不是演示用户）；`/internal/mail` 同样拒。
 */
import type { RunUsage, User } from "@genkiai-studio/shared/types";
import { parseStaffRoom } from "@genkiai-studio/shared/protocol";
import { parseIphoneRoom } from "@genkiai-studio/shared/staff";
import { createLogger } from "./log.js";
import { onTokenUsage } from "./token-ledger.js";

const log = createLogger("demo-user");

export const DEMO_DAILY_BUDGET_USD = 3;
/** 估算单价（美元 / 百万 token）：取偏高的一档（Opus 级），宁可少给不可超支。缓存写 1.25 倍、缓存读 0.1 倍输入价。 */
export const DEMO_PRICE_INPUT_PER_M = 5;
export const DEMO_PRICE_OUTPUT_PER_M = 25;

export function isDemoUser(user: Pick<User, "demo"> | null | undefined): boolean {
  return user?.demo === true;
}

/** 一笔用量的估算美元（缓存读 / 写是 inputTokens 的子集；缺席按 0）。 */
export function estimateUsageUsd(u: RunUsage): number {
  const cacheRead = Math.max(0, u.cacheReadTokens ?? 0);
  const cacheWrite = Math.max(0, u.cacheWriteTokens ?? 0);
  const fresh = Math.max(0, (u.inputTokens || 0) - cacheRead - cacheWrite);
  const inputEq = fresh + cacheWrite * 1.25 + cacheRead * 0.1;
  return (inputEq * DEMO_PRICE_INPUT_PER_M + Math.max(0, u.outputTokens || 0) * DEMO_PRICE_OUTPUT_PER_M) / 1_000_000;
}

/** 演示用户不能发的 WS 帧（其余照常，含 chat.send / ask.answer / queue.* / note.*）。 */
export const DEMO_DENIED_FRAMES: ReadonlySet<string> = new Set([
  "run.start",
  "cron.add",
  "cron.update",
  "cron.remove",
  "staff.add",
  "meeting.submit",
  "voice.turn",
  "voice.tool",
  "voice.usage",
  // T351 · HTML 面板的「按本屏重画」：每次起一个绘制会话，花的钱不在演示预算的记账里（席位侧的 `genkiai-panel` 在 panel/routes.ts 同样拒）
  "panel.redraw",
  // T351 · Teams 参会：占一只专用浏览器、识别与合成按时长花钱，都不在演示预算里
  "meetbot.start",
]);

/** Assistant 的写工具里演示用户不能用的（这一轮的发起人或席位主人是演示用户 ⇒ 拒；http.ts `/internal/staff/tool`）：
 *  定时任务（预算外继续花钱）、建项目与共享域链接（动 Space 的结构）。review 2026-10-28 #1（第三轮）：共享 Assistant 的主人不是演示用户，
 *  只按主人判会放过演示用户发起的轮。 */
export const DEMO_BLOCKED_STAFF_TOOLS: ReadonlySet<string> = new Set(["staff_add_cron", "staff_update_cron", "staff_create_project", "staff_link_projects", "staff_unlink_project"]);

/** 预算检查管的帧：会起一轮 AI 的那几种。 */
// T350 · task.reply（任务 Logs 的行内回复）同样起一轮 AI，与 chat.send 同一份预算
const BUDGETED_FRAMES: ReadonlySet<string> = new Set(["chat.send", "task.reply", "session.compact"]);

export const DEMO_REFUSED_MESSAGE = "This isn't available in the demo account.";

/** 非 GET 的 HTTP 请求：演示用户被拒的那几类 ⇒ 原因；放行 ⇒ null。 */
export function demoHttpRefusal(method: string, path: string): string | null {
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return null;
  if (path.startsWith("/api/library/")) return "library";
  if (path === "/api/domains" || path.startsWith("/api/domains/")) return "shared-domain";
  // Teams 参会 ·「我的声音」：占一个买来的音色槽位，训练按次数算。演示账号也发起不了参会（`meetbot.start` 被拒）
  if (path === "/api/meetbot/voice") return "voice-clone";
  if (path === "/api/plugins/mail") return "mailbox";
  // 删掉整条 iPhone 连接（演示账号的插件房间本来就不活）
  if (path === "/api/plugins/iphone") return "remote-hosts";
  const m = /^\/api\/projects\/([^/]+)(\/.*)?$/.exec(path);
  if (m) {
    const pid = decodeURIComponent(m[1] ?? "");
    const sub = m[2] ?? "";
    if (parseStaffRoom(pid) !== null) {
      if (sub === "/voice/session" || sub === "/voice/turn") return "voice-call";
      return null;
    }
    // iPhone 插件房间只有远程主机这一组（含急停）
    if (parseIphoneRoom(pid) !== null || sub.startsWith("/remote-assist")) return "remote-hosts";
    if (sub === "/review") return "review";
  }
  return null;
}

export interface DemoBudgetDeps {
  /** 当前所有演示用户的 id。 */
  demoUserIds(): string[];
  visibleProjectIdsFor(userId: string): string[];
  /** 这个用户自己的 Assistant 房（`staff:<id>`，token-ledger 里 Assistant 席位的用量记在这个 id 下）。 */
  staffRoomIdsOf(userId: string): string[];
  spendAdd(day: string, usd: number, at: number): void;
  spendOf(day: string): number;
}

export function utcDay(at: number): string {
  return new Date(at).toISOString().slice(0, 10);
}

/**
 * 每日预算。演示项目集合按需算、缓存 60 s（team 关系变了最多晚一分钟生效）。
 * 计费：token-ledger 每笔用量（任何引擎、任何席位、只要带 projectId）落在演示项目里就记一笔。
 */
export class DemoBudget {
  private projects: { at: number; ids: Set<string> } | null = null;
  private detach: (() => void) | null = null;

  constructor(
    private readonly deps: DemoBudgetDeps,
    private readonly budgetUsd = DEMO_DAILY_BUDGET_USD,
  ) {}

  /** 挂上 token-ledger 的旁听（studio.ts 启动时调一次）。 */
  attach(): void {
    this.detach?.();
    this.detach = onTokenUsage((projectId, usage, at) => this.note(projectId, usage, at));
  }

  stop(): void {
    this.detach?.();
    this.detach = null;
  }

  /** 演示项目集合有变（成员 / team 关系改了）时可主动清缓存。 */
  invalidate(): void {
    this.projects = null;
  }

  private demoProjects(now: number): Set<string> {
    if (this.projects && now - this.projects.at < 60_000) return this.projects.ids;
    const ids = new Set<string>();
    for (const uid of this.deps.demoUserIds()) {
      for (const pid of this.deps.visibleProjectIdsFor(uid)) ids.add(pid);
      for (const room of this.deps.staffRoomIdsOf(uid)) ids.add(room);
    }
    this.projects = { at: now, ids };
    return ids;
  }

  note(projectId: string, usage: RunUsage, at = Date.now()): void {
    if (!this.demoProjects(at).has(projectId)) return;
    const usd = estimateUsageUsd(usage);
    if (usd <= 0) return;
    const day = utcDay(at);
    const before = this.deps.spendOf(day);
    this.deps.spendAdd(day, usd, at);
    const after = before + usd;
    if (before < this.budgetUsd && after >= this.budgetUsd) {
      log.warn("demo daily AI budget reached", { day, spentUsd: Number(after.toFixed(4)), budgetUsd: this.budgetUsd, projectId, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, cacheReadTokens: usage.cacheReadTokens ?? 0 });
    }
  }

  /** 这个项目 / Assistant 房（`staff:<id>`）对某个演示用户可见（与预算记账同一份集合）。 */
  covers(scopeId: string, at = Date.now()): boolean {
    return this.demoProjects(at).has(scopeId);
  }

  spentToday(at = Date.now()): number {
    return this.deps.spendOf(utcDay(at));
  }

  exhausted(at = Date.now()): boolean {
    return this.spentToday(at) >= this.budgetUsd;
  }

  get budget(): number {
    return this.budgetUsd;
  }
}

/** 进程里在用的那份预算（studio.ts 启动时设；冒烟可换）。没设 ⇒ 不做预算检查（其余限制照旧）。 */
let active: DemoBudget | null = null;
export function setActiveDemoBudget(b: DemoBudget | null): void {
  active = b;
}
export function activeDemoBudget(): DemoBudget | null {
  return active;
}

export const DEMO_BUDGET_MESSAGE = "The demo account has used today's AI budget. It resets at 00:00 UTC.";

/**
 * WS 帧闸（ws-hub.ts `onFrame` 在可见性闸之后调）：演示用户 ⇒ 拒掉的帧回 `{code, message}`；放行 ⇒ null。
 * `projectId` 是帧上的项目（有的话；Assistant 房也走同一套：可见性闸只放它自己的房进来）。
 */
export function demoFrameRefusal(user: Pick<User, "demo"> | null | undefined, type: string, projectId: string | null, budget: Pick<DemoBudget, "exhausted"> | null, at = Date.now()): { code: string; message: string } | null {
  if (!isDemoUser(user)) return null;
  if (DEMO_DENIED_FRAMES.has(type)) return { code: "demo_refused", message: DEMO_REFUSED_MESSAGE };
  if (BUDGETED_FRAMES.has(type) && budget?.exhausted(at)) return { code: "demo_budget", message: DEMO_BUDGET_MESSAGE };
  return null;
}
