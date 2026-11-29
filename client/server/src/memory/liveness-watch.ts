/**
 * 2026-09-11（直改⑱）· 记忆服务的**主动告警** —— 与 `TenantOfflineWatcher` / `RelayDriftWatcher` / `BackupOverdueWatcher` 同一套边沿纪律。
 *
 * 病灶：09-09 起三个租户的图库进程成了 pm2 孤儿并在 09-11 02:17 前后挂死；记忆服务手里的缓存栈照旧、带租户凭据的 `/health`
 * 照旧回 ready:true —— 三天里没有一处开口，直到 Space 升级重启、记忆服务重建栈才撞出来，三个 Space 的记忆一起掉线。
 *
 * 现在记忆服务自己每分钟活探每个栈并把存活位放进 `/health.stacks`（服务端 `TenantStores.startWatch`）；**只有母舰**能把它变成推送：
 * 记忆服务在云上专用机，回环 `/internal/owner-notify` 到不了 Studio，所以告警出口在这里 —— 母舰周期读 `/health`，
 *   · 某个栈 down 连续 `MEMORY_STACK_DOWN_AFTER` 个周期 ⇒ 跨边沿推一次（T260(4)：一次 60s 抖动不推）；持续 down 不刷；回到 ok ⇒ 推一条恢复（带 down 了多久，从首见算）；
 *   · 记忆服务整个连不上（传输失败）连续 `unreachableAfter` 次 ⇒ 推一次；回来 ⇒ 推恢复。服务端明确答了 503（主站栈 down）走上面那条。
 * 推出去了才吃边沿（没解析出 owner ⇒ 边沿留到下一轮），与另三个 watcher 同一条教训。
 *
 * T259 · **一段 down 有始必有终**。09-21 00:35 genkiaigod 推了 down 之后再无下文：四个出口里只有「恢复且送达」写行，
 * 另外三个（租户从 stacks 消失 / 恢复推送没送达 / 重启清账）全是静默的，日志答不出它到底恢复没有。现在每个出口都落一行，
 * 且 down 段的账（tenant → 本机首见时刻）经 `store` 落盘：重启后仍 down ⇒ 不重推、沿用 since；已 ok ⇒ 补推恢复并带真实 downMs；
 * 已不在 stacks ⇒ `episode closed`。关停时对仍开着的段各落一行 `episode open at shutdown`。
 *
 * T262 · **关段不等于结束**。09-25 noah 的栈永远建不起来（当时每个租户要手工配一台图库，noah 没配），记忆服务每轮巡检清掉它的存活位、只在 noah 自己的
 * Studio 打 /health 时加回 —— 对这种租户「不在 stacks 里」只说明它的 Studio 安静了。从前 `stack_removed` 关段即整段遗忘，
 * 6 小时 5 次 `firstSeen:true` 推 owner。现在关段进 `closed` 账（跨重启）：再次到阈值时，段里见过的同一 detail（数字归一；A→B→关段→A 也算）
 * `MEMORY_STACK_RESUME_WINDOW_MS` 内只落一行 `resumed` 不推，超窗 / detail 变了才重推（带 `previousEpisodeClosedAgoMs`）；
 * 再现即 ok ⇒ 按恢复推。配置缺失类 detail（`isConfigMissingDetail`）单独一类 `memory_config_missing`：每租户只推一次（关段账不过期），
 * 其后每周期一行 debug，配置补上（ok）推一次恢复。
 */
import { createLogger } from "../log.js";
import type { MemoryHealth } from "./client.js";

const log = createLogger("memory-liveness");

/** 60s 看一次：记忆服务自己的巡检也是 60s，再密只是重复读同一份位。 */
export const MEMORY_LIVENESS_WATCH_MS = 60_000;
/** 连续几次传输失败才算「记忆服务不可达」：一次 Cloudflare 抖动不该推人。3 × 60s = 3 分钟。 */
export const MEMORY_UNREACHABLE_AFTER = 3;
/** T260(4) · 栈级 down 的迟滞：连续 N 个探针周期都 down 才推（本窗两段 60s 抖动各推了一对 down/恢复 —— 一次 60s 抖动不该推人）。
 *  取 3 与 `MEMORY_UNREACHABLE_AFTER` 同宽（3 × 60s = 3 分钟）但分家：那一位只管**传输失败**（整个服务看不见），这一位管服务答了、某一格说 down。
 *  恢复不设迟滞：只对**已推过**的段、第一眼 ok 就推（owner 手里捏着一条 down，越早收口越好）；没推过的抖动回 ok ⇒ 零推送、一行 debug。 */
export const MEMORY_STACK_DOWN_AFTER = 3;
/** 同一栈在这个窗口内再次推 down ⇒ 行里带 `flapsIn10m`（窗口内已推过几次恢复）而不是 `firstSeen`。 */
export const MEMORY_STACK_FLAP_WINDOW_MS = 10 * 60_000;
/** T262 · 关段（租户从 stacks 消失）后，同 tenant 同 detail 在这个窗口内再次到阈值 ⇒ 续接原段、不推。
 *  取 24h 而不是报告建议的 6h：判据要「24h 内同一 (tenant, detail) 至多 1 推」，窗口短于 24h 就可能一天推几次。 */
export const MEMORY_STACK_RESUME_WINDOW_MS = 24 * 60 * 60_000;
/** 活性类关段账留多久（超出续接窗口后仍留着，重推时才说得出 `previousEpisodeClosedAgoMs`）；配置缺失类不过期。 */
export const MEMORY_STACK_CLOSED_RETAIN_MS = 7 * 24 * 60 * 60_000;

/** 推给 owner-notify 的 kind：活性告警与配置缺口分开（后者不自愈，不该按活性反复推）。 */
export type MemoryAlertKind = "memory_alert" | "memory_config_missing";
type AlertClass = "liveness" | "config";

/** 记忆服务说「这个租户没配置」的 detail 形状 —— 静态配置缺口，不是活性故障。
 *  图落盘成每租户一个文件之后栈是首次使用时自建的，服务端已不再发这类 detail；这一类留着读旧账、也留给以后真有要手工配的东西。 */
export function isConfigMissingDetail(detail: string | undefined): boolean {
  return !!detail && /has no isolated \w+ database|not configured/i.test(detail);
}

/** detail 比较口径：类别前缀 + 数字归一（超时毫秒数、端口这类变化不算「detail 变了」；类别在归一前判，数字归一不影响类别）。 */
const detailKey = (detail: string | undefined): string =>
  `${isConfigMissingDetail(detail) ? "config" : "liveness"}:${(detail ?? "").slice(0, 200).replace(/\d+/g, "#")}`;
const isConfigKey = (key: string): boolean => key.startsWith("config:");
/** 一段里记得住的 detail 口径条数上限（账要有界；超出丢最旧的）。 */
const SEEN_KEYS_MAX = 16;

export interface MemoryLivenessDeps {
  read: () => Promise<MemoryHealth>;
  notify: (body: string, kind: MemoryAlertKind) => { ok: boolean; recipients: number };
  now?: () => number;
  intervalMs?: number;
  unreachableAfter?: number;
  /** T260(4) · 栈级 down 连续几个周期才推；缺省 `MEMORY_STACK_DOWN_AFTER`。冒烟里只有 T259「段的四个出口」那族把它压到 1（那族考的是出口，不是迟滞）。 */
  stackDownAfter?: number;
  /** down 段与关段的账跨重启落盘（studio.ts 接 kv）；缺省 = 只在内存。值是 `serializeLivenessLedger` 的 JSON（旧形状照读）。 */
  store?: { get: () => string | null; set: (value: string) => void };
  /** AI 上游故障的观察器（`MemoryAiUpstreamWatcher`）：每个周期拿同一份 `/health` 评估一次，不另读一发。缺省 = 不看。 */
  ai?: { observe: (h: MemoryHealth, now: number) => number; shutdown: (now: number) => void };
}

export const MEMORY_DOWN_EPISODES_KV_KEY = "memory-liveness:down-episodes";

/** T259 形状（tenant → 本机首见时刻）的解析。坏值 / 非数字条目一律丢（宁可重推一条 down，也不拿猜的 since 报时长）。
 *  T262 的新形状顶层没有数字值 ⇒ 这里（= 回滚后的旧代码）读它得空账，不会把字段名当租户。 */
export function parseDownEpisodes(raw: string | null): Map<string, number> {
  const out = new Map<string, number>();
  if (!raw) return out;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return out;
    for (const [tenant, since] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof since === "number" && Number.isFinite(since)) out.set(tenant, since);
    }
  } catch {
    /* 坏值 ⇒ 空账 */
  }
  return out;
}

/** 一段已推过的 down（开着的在 `down`，关段后在 `closed` 并带 `closedAt`）。 */
export interface DownEpisode {
  /** 本机首见 down 的时刻（downMs 从这里算） */
  since: number;
  /** 第一次推出去的时刻（续接行的 sinceFirstNotifiedMs） */
  notifiedAt: number;
  /** 最近一眼的 detail；旧形状读回来的段没有 */
  detail?: string;
  cls: AlertClass;
  closedAt?: number;
  /** review #1 · 这一段（含续接 / 关段后重推继承的）见过的每个 detail 口径 → 最后一次在已推段里看见它的时刻（推送、detail 切换、关段时刷）。
   *  续接按它判：只比「最后一眼的 detail」的话，A 推过 → 仍 down 变 B → 关段 → A 再现会被当成 detail 变了、24h 内第二推。 */
  seen: Record<string, number>;
}

export interface LivenessLedger {
  down: Map<string, DownEpisode>;
  closed: Map<string, DownEpisode>;
}

const LEDGER_SCHEMA = "memory-liveness/2";
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

function parseEpisode(v: unknown, closed: boolean): DownEpisode | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const since = num(o["since"]);
  const notifiedAt = num(o["notifiedAt"]);
  const closedAt = num(o["closedAt"]);
  if (since === null || notifiedAt === null || (closed && closedAt === null)) return null;
  const detail = typeof o["detail"] === "string" ? o["detail"] : undefined;
  const seen: Record<string, number> = {};
  const rawSeen = o["seen"];
  if (rawSeen && typeof rawSeen === "object" && !Array.isArray(rawSeen)) {
    for (const [k, at] of Object.entries(rawSeen as Record<string, unknown>)) if (num(at) !== null) seen[k] = at as number;
  } else if (detail !== undefined) {
    seen[detailKey(detail)] = closedAt ?? notifiedAt;
  }
  return {
    since,
    notifiedAt,
    ...(detail !== undefined ? { detail } : {}),
    cls: o["cls"] === "config" ? "config" : "liveness",
    ...(closed && closedAt !== null ? { closedAt } : {}),
    seen,
  };
}

const hasConfigKey = (seen: Record<string, number>): boolean => Object.keys(seen).some(isConfigKey);

/** 刷 `seen`：给定口径记到 `at`；活性口径离 `at` 已超出续接窗口的不可能再续接 ⇒ 丢；配置口径不过期；超上限丢最旧。 */
function touchSeen(seen: Record<string, number>, keys: string[], at: number): Record<string, number> {
  const next: Record<string, number> = {};
  for (const [k, t] of Object.entries(seen)) if (isConfigKey(k) || at - t <= MEMORY_STACK_RESUME_WINDOW_MS) next[k] = t;
  for (const k of keys) next[k] = at;
  const entries = Object.entries(next).sort((a, b) => b[1] - a[1]).slice(0, SEEN_KEYS_MAX);
  return Object.fromEntries(entries);
}

/**
 * T265 · 段开合行（closed / resumed / open at shutdown）的级别按段的类别走：配置缺口段是**静态事实**
 * （租户没配 memory，自己不会好），服务端每次重部署都会把它的 stack 行摘掉又加回 ⇒ 一天 17 行开合账，
 * 却没有一行是新消息 —— owner 该知道的那两条（`memory config missing notified` / `… resolved notified`）照旧在默认级别。
 * 活性段的开合是真实的宕机 / 恢复，保持 info。
 */
export function segmentLogLevel(cls: AlertClass): "debug" | "info" {
  return cls === "config" ? "debug" : "info";
}

/** 落盘值 → 账。新形状 `{schema, down, closed}`；旧形状（T259）读成只有开着的活性段；坏值 ⇒ 空账，绝不抛。 */
export function parseLivenessLedger(raw: string | null): LivenessLedger {
  const ledger: LivenessLedger = { down: new Map(), closed: new Map() };
  let parsed: unknown = null;
  try {
    parsed = raw ? (JSON.parse(raw) as unknown) : null;
  } catch {
    return ledger;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return ledger;
  const o = parsed as Record<string, unknown>;
  if (o["schema"] !== LEDGER_SCHEMA) {
    for (const [tenant, since] of parseDownEpisodes(raw)) ledger.down.set(tenant, { since, notifiedAt: since, cls: "liveness", seen: {} });
    return ledger;
  }
  for (const [key, closed] of [["down", false], ["closed", true]] as const) {
    const section = o[key];
    if (!section || typeof section !== "object" || Array.isArray(section)) continue;
    for (const [tenant, v] of Object.entries(section as Record<string, unknown>)) {
      const ep = parseEpisode(v, closed);
      if (ep) ledger[key].set(tenant, ep);
    }
  }
  return ledger;
}

export function serializeLivenessLedger(ledger: LivenessLedger): string {
  return JSON.stringify({ schema: LEDGER_SCHEMA, down: Object.fromEntries(ledger.down), closed: Object.fromEntries(ledger.closed) });
}

const minutes = (ms: number): string => (ms < 60_000 ? `${Math.max(1, Math.round(ms / 1000))}s` : `${Math.round(ms / 60_000)} min`);

export function memoryStackDownBody(tenant: string, detail: string | undefined): string {
  const who = tenant === "main" ? "the main site" : `Space ${tenant}`;
  const tail = detail ? ` (${detail.slice(0, 200)})` : "";
  const file = tenant === "main" ? "data/graph.db" : `data/tenants/${tenant}/graph.db`;
  return `Memory graph store down for ${who}${tail}. Assistants there cannot read or write long-term memory until it reads again — on the genkiai-memory host check the disk and ${file} (sudo journalctl -u genkiai-memory).`;
}

export function memoryStackRecoveredBody(tenant: string, downMs: number): string {
  const who = tenant === "main" ? "the main site" : `Space ${tenant}`;
  return `Memory graph store for ${who} is readable again (was down ${minutes(downMs)}). The memory stack rebuilt itself; nothing to do.`;
}

export function memoryConfigMissingBody(tenant: string, detail: string | undefined): string {
  const who = tenant === "main" ? "the main site" : `Space ${tenant}`;
  const tail = detail ? ` (${detail.slice(0, 200)})` : "";
  return `Memory is not set up for ${who}${tail}. Its assistants run without long-term memory until it is configured on the genkiai-memory host. This is a configuration gap, not an outage — it is reported once; you will get one more note when it is set up.`;
}

export function memoryConfigResolvedBody(tenant: string, missingMs: number): string {
  const who = tenant === "main" ? "the main site" : `Space ${tenant}`;
  return `Memory for ${who} is set up now and answering (was missing ${minutes(missingMs)}).`;
}

/** AUDIT fc8e2da8 #4：时长按真实经过时间（第一次没看见 → 现在）说，不按「次数 × 间隔」——三次连续失败只隔两个间隔。 */
export function memoryServiceUnreachableBody(detail: string, misses: number, elapsedMs: number): string {
  return `Memory service unreachable for ${minutes(elapsedMs)} (${misses} consecutive checks; ${detail.slice(0, 200)}). Every Space and the main site are without long-term memory — check the genkiai-memory host (sudo systemctl status genkiai-memory cloudflared).`;
}

export function memoryServiceBackBody(downMs: number): string {
  return `Memory service reachable again (was unreachable ${minutes(downMs)}).`;
}

export class MemoryLivenessWatcher {
  /** `down`：已推过、还开着的段（回 ok 推恢复后移除，所以真恢复后再 down 会重新推）；`closed`：从 stacks 消失而收口的段（T262：
   *  再现时据此续接 / 带上次收口多久重推）。since = 本机首见 down 的时刻；经 `deps.store` 跨重启。 */
  private ledger: LivenessLedger;
  /** T260(4) · 各栈连续 down 的周期数与本机首见 down 的时刻（进程内；一次传输失败不动它们——看不见 ≠ 它们变了）。
   *  推出去时账里记的是 `downSince`（首见），不是推送时刻：downMs 要把迟滞吃掉的那几个周期算进去。 */
  private downStreak = new Map<string, number>();
  private downSince = new Map<string, number>();
  /** 各栈最近几次恢复推送的时刻（算 flapsIn10m 用；有界）。 */
  private recoveredAt = new Map<string, number[]>();
  private misses = 0;
  private unreachableSince: number | null = null;
  private serviceNotified = false;
  private timer: NodeJS.Timeout | null = null;

  constructor(private deps: MemoryLivenessDeps) {
    this.ledger = parseLivenessLedger(deps.store?.get() ?? null);
  }

  private persist(): void {
    if (!this.deps.store) return;
    try {
      this.deps.store.set(serializeLivenessLedger(this.ledger));
    } catch (err) {
      log.warn("memory stack down episodes not persisted; a restart will forget them", { err: err instanceof Error ? err.message : String(err) });
    }
  }

  start(): void {
    // 与 TenantOfflineWatcher 同款：起来先看一次（重启期间发生的 down 最该被看见），真正推送仍要过边沿 / 阈值。
    void this.check();
    this.timer = setInterval(() => void this.check(), this.deps.intervalMs ?? MEMORY_LIVENESS_WATCH_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** 关停：停表，并对仍开着的 down 段各落一行（与 hub 连接摘要的 `partial:true` 关停冲刷同一个道理——账已落盘，下一个进程接着算）。 */
  shutdown(): void {
    this.stop();
    const now = (this.deps.now ?? Date.now)();
    for (const [tenant, ep] of this.ledger.down) {
      log[segmentLogLevel(ep.cls)]("memory stack down episode open at shutdown", { tenant, downMs: Math.max(0, now - ep.since), ...(ep.cls === "config" ? { configMissing: true } : {}) });
    }
    this.deps.ai?.shutdown(now);
  }

  /** 一次评估。返回这一次推出去的条数（冒烟按它计数）。 */
  async check(): Promise<number> {
    const now = (this.deps.now ?? Date.now)();
    const after = this.deps.unreachableAfter ?? MEMORY_UNREACHABLE_AFTER;
    let h: MemoryHealth;
    try {
      h = await this.deps.read();
    } catch (err) {
      h = { ok: false, detail: err instanceof Error ? err.message : String(err) };
    }
    // ── AI 上游故障（供应商账户没钱这一类）：与服务 / 栈的存活无关，观察器自己判「看不见 ⇒ 不动」──
    //    它抛了也不能带倒下面的服务 / 栈告警。
    let sent = 0;
    try {
      sent = this.deps.ai?.observe(h, now) ?? 0;
    } catch (err) {
      log.warn("memory ai upstream check failed; service and stack checks continue", { err: err instanceof Error ? err.message : String(err) });
    }
    // ── 服务整体：只有**传输失败**（status 缺席）计 miss；服务端明确答了（200 / 503）说明它活着 ──
    if (h.status === undefined) {
      this.misses++;
      if (this.unreachableSince === null) this.unreachableSince = now;
      if (this.misses >= after && !this.serviceNotified) {
        const r = this.deps.notify(memoryServiceUnreachableBody(h.detail, this.misses, now - (this.unreachableSince ?? now)), "memory_alert");
        if (r.ok && r.recipients > 0) {
          this.serviceNotified = true;
          sent++;
          log.warn("memory service unreachable notified", { misses: this.misses, detail: h.detail.slice(0, 200), recipients: r.recipients });
        } else {
          log.warn("memory service unreachable alert not delivered; edge kept for the next check", { ok: r.ok, recipients: r.recipients });
        }
      }
      return sent; // 看不见 ⇒ 各栈状态不动（一次抖动不该把已推过的边沿抹掉，更不该把「看不见」报成「它们 down 了」）
    }
    if (this.serviceNotified) {
      const r = this.deps.notify(memoryServiceBackBody(now - (this.unreachableSince ?? now)), "memory_alert");
      if (r.ok && r.recipients > 0) {
        this.serviceNotified = false;
        sent++;
        log.info("memory service back notified", { downMs: now - (this.unreachableSince ?? now), recipients: r.recipients });
      }
    }
    if (h.status !== undefined) {
      this.misses = 0;
      if (!this.serviceNotified) this.unreachableSince = null;
    }
    // ── 各栈：down 连续 stackDownAfter 个周期才推一次（首见时刻记账）；已推过的段第一眼 ok 就推恢复；没推过的抖动回 ok ⇒ 零推送 ──
    const downAfter = this.deps.stackDownAfter ?? MEMORY_STACK_DOWN_AFTER;
    const stacks = h.stacks ?? {};
    const { down, closed } = this.ledger;
    for (const [tenant, l] of Object.entries(stacks)) {
      if (l.state === "down") {
        const streak = (this.downStreak.get(tenant) ?? 0) + 1;
        this.downStreak.set(tenant, streak);
        if (!this.downSince.has(tenant)) this.downSince.set(tenant, now);
        const detail = (l.detail ?? "").slice(0, 200);
        const cls: AlertClass = isConfigMissingDetail(l.detail) ? "config" : "liveness";
        const key = detailKey(detail);
        const open = down.get(tenant);
        if (open) {
          const openKey = open.detail === undefined ? undefined : detailKey(open.detail);
          // 同一类仍 down：不刷推送；detail 实质变了（数字归一后）才改账，免得每分钟写一次 kv。旧形状读回的段没有 detail ⇒ 就地认类。
          // 类别变了（配置缺口 ⇄ 活性故障）：两件事的处置不同，这一段里没告知过这一类才按新类推一条（来回翻不会每翻一次推一次），段不重开
          const covered = open.detail === undefined || open.cls === cls || this.classCovered(open.seen, cls, now);
          if (covered) {
            if (openKey !== key) {
              down.set(tenant, { ...open, detail, cls, seen: touchSeen(open.seen, openKey === undefined ? [key] : [openKey, key], now) });
              this.persist();
            }
            if (cls === "config") log.debug("memory config missing still unresolved", { tenant, periods: streak });
            continue;
          }
          const r = this.deps.notify(this.downBody(tenant, cls, l.detail), this.alertKind(cls));
          if (r.ok && r.recipients > 0) {
            down.set(tenant, { ...open, detail, cls, seen: touchSeen(open.seen, openKey === undefined ? [key] : [openKey, key], now) });
            this.persist();
            sent++;
            log.warn(cls === "config" ? "memory config missing notified" : "memory stack down notified", { tenant, periods: streak, reclassifiedFrom: open.cls, detail, recipients: r.recipients });
          } else {
            log.warn("memory stack down alert not delivered; edge kept for the next check", { tenant, ok: r.ok, recipients: r.recipients });
          }
          continue;
        }
        if (streak < downAfter) {
          // T260(4) · 头 N-1 眼 down 不推：60s 抖动在这里被吃掉；仍 down 的话下一周期再看
          log.debug("memory stack down seen; waiting for the next period", { tenant, periods: streak, of: downAfter, detail });
          continue;
        }
        const prev = closed.get(tenant);
        if (prev && this.resumes(prev, cls, key, now)) {
          // T262 · 关段后再现、同一件事：续接原段，不推（owner 手里那条 down / 配置缺口还没被任何恢复推送回收）
          closed.delete(tenant);
          down.set(tenant, { since: prev.since, notifiedAt: prev.notifiedAt, detail, cls, seen: touchSeen(prev.seen, [key], now) });
          this.persist();
          log[segmentLogLevel(cls)]("memory stack down resumed", {
            tenant,
            gapMs: Math.max(0, now - (prev.closedAt ?? now)),
            sinceFirstNotifiedMs: Math.max(0, now - prev.notifiedAt),
            periods: streak,
            ...(cls === "config" ? { configMissing: true } : {}),
          });
          continue;
        }
        const r = this.deps.notify(this.downBody(tenant, cls, l.detail), this.alertKind(cls));
        if (r.ok && r.recipients > 0) {
          // 用**本机**首见它 down 的时刻计时，不拿服务端 since 与本机时钟相减（两台机器的钟不该混算）
          const since = this.downSince.get(tenant) ?? now;
          closed.delete(tenant);
          // 关段后重推：上一段见过、仍在窗口内的口径一并继承（它们推过 / 被已推段覆盖过，再现照样只续接）
          down.set(tenant, { since, notifiedAt: now, detail, cls, seen: touchSeen(prev?.seen ?? {}, [key], now) });
          this.persist();
          sent++;
          if (cls === "config") {
            log.warn("memory config missing notified", { tenant, periods: streak, detail, recipients: r.recipients });
          } else {
            const flaps = this.flapsWithin(tenant, now);
            log.warn("memory stack down notified", {
              tenant,
              periods: streak,
              ...(prev?.closedAt !== undefined
                ? { previousEpisodeClosedAgoMs: Math.max(0, now - prev.closedAt) }
                : flaps > 0
                  ? { flapsIn10m: flaps }
                  : { firstSeen: true }),
              detail,
              recipients: r.recipients,
            });
          }
        } else {
          log.warn("memory stack down alert not delivered; edge kept for the next check", { tenant, ok: r.ok, recipients: r.recipients });
        }
        continue;
      }
      const periods = this.downStreak.get(tenant) ?? 0;
      const seenAt = this.downSince.get(tenant);
      this.downStreak.delete(tenant);
      this.downSince.delete(tenant);
      // 已推过的段（开着的，或 T262 关段后在 closed 里的）回 ok ⇒ 推恢复：owner 手里那条还没被回收
      const fromClosed = !down.has(tenant);
      const ep = down.get(tenant) ?? closed.get(tenant);
      if (!ep) {
        // T260(4) · 没到阈值就回 ok 的抖动：零推送，一行 debug 交代它来过（本窗两段 60s 抖动的归宿）
        if (periods > 0) log.debug("memory stack down blip cleared without a push", { tenant, periods, downMs: Math.max(0, now - (seenAt ?? now)) });
        continue;
      }
      const downMs = Math.max(0, now - ep.since);
      const config = ep.cls === "config";
      const r = this.deps.notify(config ? memoryConfigResolvedBody(tenant, downMs) : memoryStackRecoveredBody(tenant, downMs), this.alertKind(ep.cls));
      if (r.ok && r.recipients > 0) {
        down.delete(tenant);
        closed.delete(tenant);
        this.persist();
        sent++;
        const extra = fromClosed ? { afterEpisodeClosedMs: Math.max(0, now - (ep.closedAt ?? now)) } : {};
        if (config) {
          log.info("memory config missing resolved notified", { tenant, missingMs: downMs, ...extra, recipients: r.recipients });
        } else {
          this.noteRecovered(tenant, now);
          log.info("memory stack recovered notified", { tenant, downMs, ...extra, recipients: r.recipients });
        }
      } else {
        log.warn("memory stack recovered alert not delivered; edge kept for the next check", { tenant, ok: r.ok, recipients: r.recipients });
      }
    }
    // 服务端已经不报的栈：推过 down 的那一段要有个交代（owner 手里还捏着一条 down）。reason 如实分两种：服务端报了 stacks 而这一格不在了 /
    // 这一发根本没带 stacks（非 JSON 的 5xx 页之类）。T262 · 收口 ≠ 忘掉：段转进 closed（带 closedAt），再现时续接或带上次收口多久重推。
    let changed = false;
    for (const [tenant, ep] of [...down]) {
      if (tenant in stacks) continue;
      down.delete(tenant);
      closed.set(tenant, { ...ep, closedAt: now, seen: touchSeen(ep.seen, ep.detail === undefined ? [] : [detailKey(ep.detail)], now) });
      changed = true;
      log[segmentLogLevel(ep.cls)]("memory stack down episode closed", {
        tenant,
        reason: h.stacks ? "stack_removed" : "stacks_not_reported",
        downMs: Math.max(0, now - ep.since),
        ...(ep.cls === "config" ? { configMissing: true } : {}),
      });
    }
    // 活性类关段账过了保留期就放下（配置缺口不过期：它不自愈，放下就会再推一次）
    for (const [tenant, ep] of [...closed]) {
      if (ep.cls === "config" || hasConfigKey(ep.seen) || now - (ep.closedAt ?? now) <= MEMORY_STACK_CLOSED_RETAIN_MS) continue;
      closed.delete(tenant);
      changed = true;
      log.debug("memory stack closed episode forgotten", { tenant, closedAgoMs: now - (ep.closedAt ?? now) });
    }
    if (changed) this.persist();
    for (const tenant of [...this.downStreak.keys()]) if (!(tenant in stacks)) { this.downStreak.delete(tenant); this.downSince.delete(tenant); }
    return sent;
  }

  /** 关段的那一段与这次再现是不是同一件事：配置缺口 ⇒ 这一段告知过配置缺口就是（每租户只推一次，不过期）；
   *  活性 ⇒ 这个 detail 口径（数字归一）在段里见过、且最后一次见到离现在不超过续接窗口。 */
  private resumes(prev: DownEpisode, cls: AlertClass, key: string, now: number): boolean {
    if (cls === "config") return hasConfigKey(prev.seen);
    const at = prev.seen[key];
    return at !== undefined && now - at <= MEMORY_STACK_RESUME_WINDOW_MS;
  }

  /** 开着的段里这一类是否已告知过（类别切换时判要不要推）：配置 ⇒ 见过配置口径；活性 ⇒ 窗口内见过任一活性口径。 */
  private classCovered(seen: Record<string, number>, cls: AlertClass, now: number): boolean {
    if (cls === "config") return hasConfigKey(seen);
    return Object.entries(seen).some(([k, at]) => !isConfigKey(k) && now - at <= MEMORY_STACK_RESUME_WINDOW_MS);
  }

  private downBody(tenant: string, cls: AlertClass, detail: string | undefined): string {
    return cls === "config" ? memoryConfigMissingBody(tenant, detail) : memoryStackDownBody(tenant, detail);
  }

  private alertKind(cls: AlertClass): MemoryAlertKind {
    return cls === "config" ? "memory_config_missing" : "memory_alert";
  }

  /** 这个栈在窗口内已推过几次恢复（= 之前的 down 段数）。 */
  private flapsWithin(tenant: string, now: number): number {
    return (this.recoveredAt.get(tenant) ?? []).filter((t) => now - t <= MEMORY_STACK_FLAP_WINDOW_MS).length;
  }

  private noteRecovered(tenant: string, now: number): void {
    const list = (this.recoveredAt.get(tenant) ?? []).filter((t) => now - t <= MEMORY_STACK_FLAP_WINDOW_MS);
    list.push(now);
    this.recoveredAt.set(tenant, list.slice(-20));
  }
}
