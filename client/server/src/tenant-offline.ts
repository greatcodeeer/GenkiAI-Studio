/**
 * 2026-09-10 · 租户机**掉线**的主动告警 —— 与 `RelayDriftWatcher` / `BackupOverdueWatcher` 同一套边沿纪律。
 *
 * 病灶（olaf369 那天的实账）：那台机器内存到顶后活锁 —— SSM agent 与 Studio 一起被饿死，
 * 隧道断了 **40 分钟**，而系统里没有任何一处开口说话：relay 只是默默地少了一条隧道，
 * 母舰的面板要人主动去看才看得见，最后是 Ethan 用眼睛发现「olaf369 offline 了」。
 *
 * 这条出口补的就是那一格：母舰周期性看 relay 的租户表，**某台连续掉线过阈值就跨边沿推一次**
 *（持续掉线不重复刷、恢复即重置）。它与面板是同一份数据（relay `/admin/tenants` 的 `online`），
 * 只是一个要人去看、一个主动找人。
 *
 * T263 · 一段掉线**每个出口都有一行**（从前只有「开始」：09-25 noah / pioneer 两条 notified 之后日志再无下文）：
 * - 推过的回线 ⇒ INFO `tenant back online {sub, offlineMs, wasAllOffline}` + 推一条恢复（没送达 ⇒ 边沿保留、下一眼重推）；
 * - 没推过就回线（阈值内自愈）⇒ debug `tenant offline blip cleared {sub, offlineMs}`，零推送；
 * - 从租户表里消失 / 不再 ready ⇒ INFO `tenant offline episode closed {sub, reason, offlineMs}`，不推。
 * 推过的段（sub → since / wasAllOffline）经 `deps.store` 落盘：重启后仍掉线不重推、沿用 since，回线照样补推恢复。
 */
import type { TenantHostRow } from "@genkiai-studio/shared/types";
import { createLogger } from "./log.js";

const log = createLogger("tenant-offline");

/** 5 分钟看一次：隧道断了是分钟级的事，不必秒级。 */
export const TENANT_OFFLINE_PROBE_MS = 5 * 60_000;
/**
 * 连续掉线多久才算「出事了」。10 分钟是**刻意**留出的：relay 自己重启时三台会一起短暂掉线，
 * 而实测它们 30–55 秒内就全部自愈（2026-09-09）—— 阈值必须显著高于那个自愈窗口，
 * 否则每次部署 relay 都会推三条假警报，几次之后这条告警就没人看了。
 */
export const TENANT_OFFLINE_ALERT_MS = 10 * 60_000;

export interface TenantOfflineDeps {
  /** 拿当前租户表（母舰的 `RelayAdmin.tenants()`）；relay 连不上时抛。 */
  read: () => Promise<TenantHostRow[]>;
  notify: (body: string) => { ok: boolean; recipients: number };
  now?: () => number;
  intervalMs?: number;
  alertAfterMs?: number;
  /** T263 · 推过的段落盘（母舰接 db kv）；缺省只在内存。 */
  store?: { get: () => string | null; set: (value: string) => void };
}

/** T263 · 推过、还没收口的掉线段的 kv 键。 */
export const TENANT_OFFLINE_EPISODES_KV_KEY = "tenant-offline:notified-episodes";

/** 一段推过的掉线：since = 本机首见掉线的时刻（不是推送时刻——offlineMs 要把阈值那 10 分钟算进去）；
 *  wasAllOffline = 推的那一刻是「全部一起掉」（`everyHostDownAtOnce`，与掉线正文同一判据；恢复时据此说「八成是 relay / 上游」）。 */
export interface TenantOfflineEpisode {
  since: number;
  wasAllOffline: boolean;
}

/** 坏值 / 缺 since 的条目一律丢：宁可漏一条恢复，也不拿猜的 since 报时长。 */
export function parseTenantOfflineEpisodes(raw: string | null): Map<string, TenantOfflineEpisode> {
  const out = new Map<string, TenantOfflineEpisode>();
  if (!raw) return out;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return out;
    for (const [sub, v] of Object.entries(parsed as Record<string, unknown>)) {
      const e = v as { since?: unknown; wasAllOffline?: unknown } | null;
      if (e && typeof e.since === "number" && Number.isFinite(e.since)) out.set(sub, { since: e.since, wasAllOffline: e.wasAllOffline === true });
    }
  } catch {
    return out;
  }
  return out;
}

/**
 * 推送正文。**「全部掉线」与「某一台掉线」是两件事**，措辞必须分开：
 * 前者八成是 relay / 上游，去查那台机器纯属白跑一趟。
 */
/** AUDIT cc50d21f#11 · 只有**这一批到期的就是全部机器**时才敢说 "every host"。
 *  从前 allOffline 只看"此刻没有一台在线"，于是「一台掉了十分钟 + 另一台刚掉」也会被说成
 *  全部掉线，正文却只列出一台 —— 一句自相矛盾的话，还会把人指错方向。
 *  T263 review #1 · 掉线正文与段落账上的 wasAllOffline 共用这一个判据（恢复正文不许比掉线正文说得更满）。 */
export function everyHostDownAtOnce(dueCount: number, onlineCount: number, readyCount: number): boolean {
  return onlineCount === 0 && dueCount === readyCount;
}

export function tenantOfflineBody(subs: string[], onlineCount: number, readyCount: number, minutes: number): string {
  if (everyHostDownAtOnce(subs.length, onlineCount, readyCount)) {
    return `Every Space host is offline (${subs.join(", ")}) for ${minutes}+ min. All of them at once usually means the entry relay or the upstream, not the hosts — check the ops page (https://ops.rsi.am) first.`;
  }
  if (onlineCount === 0) {
    return `Space host offline: ${subs.join(", ")} — no tunnel for ${minutes}+ min. The remaining hosts just went offline too, so this may be the relay or the upstream rather than these machines.`;
  }
  return `Space host offline: ${subs.join(", ")} — no tunnel for ${minutes}+ min while ${onlineCount} other Space(s) are fine. Check the instance (memory pressure has wedged a host before) before assuming the relay.`;
}

/** T263 · 恢复正文：推过的掉线回线了。那一段若是全部一起掉的，把「八成是 relay / 上游」说出来（人不必再去挨台查）。 */
export function tenantBackOnlineBody(back: Array<{ sub: string; offlineMs: number; wasAllOffline: boolean }>): string {
  const list = back.map((b) => `${b.sub} (offline ~${Math.max(1, Math.round(b.offlineMs / 60_000))} min)`).join(", ");
  const tail = back.every((b) => b.wasAllOffline) ? " They went down together with every other host, so the entry relay or the upstream was the likely cause." : "";
  return `Space host back online: ${list} — tunnel restored.${tail}`;
}

export class TenantOfflineWatcher {
  /** sub → 第一次看见它掉线的时刻（回到 online 即抹掉）。 */
  private offlineSince = new Map<string, number>();
  /** 已经为这一段掉线推过的 sub（恢复推送送达即移除，所以同一台再掉线会重新推）；经 `deps.store` 跨重启。 */
  private episodes: Map<string, TenantOfflineEpisode>;
  private timer: NodeJS.Timeout | null = null;

  constructor(private deps: TenantOfflineDeps) {
    this.episodes = parseTenantOfflineEpisodes(deps.store?.get() ?? null);
    // 重启前推过、此刻还开着的段：计时接着它的首见时刻算
    for (const [sub, ep] of this.episodes) this.offlineSince.set(sub, ep.since);
  }

  private persist(): void {
    if (!this.deps.store) return;
    try {
      this.deps.store.set(JSON.stringify(Object.fromEntries(this.episodes)));
    } catch (err) {
      log.warn("tenant offline episodes not persisted; a restart will forget them", { err: err instanceof Error ? err.message : String(err) });
    }
  }

  start(): void {
    // AUDIT cc50d21f#10 · 起来就先看一次：没推过的 `offlineSince` 只在进程内存里，Studio 一重启计时就归零，
    // 若还要白等一个轮询周期，告警会被再推迟 10–15 分钟（重启期间掉的线最该被看见）。
    // 这一发只是**提早起表**：真正推送仍要连续掉线过阈值，所以不会因为重启就误报。
    void this.check();
    this.timer = setInterval(() => void this.check(), this.deps.intervalMs ?? TENANT_OFFLINE_PROBE_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** 一次评估。返回这一次有没有真的推出去（掉线或恢复；冒烟按它计数）。 */
  async check(): Promise<boolean> {
    const now = (this.deps.now ?? Date.now)();
    const alertAfter = this.deps.alertAfterMs ?? TENANT_OFFLINE_ALERT_MS;
    let rows: TenantHostRow[];
    try {
      rows = await this.deps.read();
    } catch (err) {
      // relay 连不上 ⇒ 什么都不知道，**不推也不重置**：一次抖动不该把已推过的边沿抹掉，
      // 更不该把「我看不见」误报成「它们掉线了」。
      log.warn("tenant offline check failed", { err: (err instanceof Error ? err.message : String(err)).slice(0, 200) });
      return false;
    }
    // 只看已经开通好的：provisioning / failed 的机器"没有隧道"是它自己的状态，不是故障。
    const ready = rows.filter((r) => r.status === "ready");
    const back: Array<{ sub: string; offlineMs: number; wasAllOffline: boolean }> = [];
    for (const r of ready) {
      if (r.online) {
        const ep = this.episodes.get(r.sub);
        const since = this.offlineSince.get(r.sub);
        if (ep) back.push({ sub: r.sub, offlineMs: Math.max(0, now - ep.since), wasAllOffline: ep.wasAllOffline });
        else if (since !== undefined) log.debug("tenant offline blip cleared", { sub: r.sub, offlineMs: Math.max(0, now - since) });
        this.offlineSince.delete(r.sub);
      } else if (!this.offlineSince.has(r.sub)) {
        this.offlineSince.set(r.sub, this.episodes.get(r.sub)?.since ?? now);
      }
    }
    let pushed = false;
    // 推过的段回线 ⇒ 推恢复。**送达了才收口**（同掉线推送的纪律）：没送达就留着，下一眼仍在线会重推；
    // 期间又掉线则仍是那一段（owner 手里那条「掉线」此刻恰好还是真的），不重推掉线。
    if (back.length > 0) {
      back.sort((a, b) => a.sub.localeCompare(b.sub));
      const r = this.deps.notify(tenantBackOnlineBody(back));
      if (r.ok && r.recipients > 0) {
        for (const b of back) {
          this.episodes.delete(b.sub);
          log.info("tenant back online", { ...b, recipients: r.recipients });
        }
        this.persist();
        pushed = true;
      } else {
        log.warn("tenant recovery alert not delivered; edge kept for the next check", { subs: back.map((b) => b.sub), ok: r.ok, recipients: r.recipients });
      }
    }
    // 表里已经没有 / 不再 ready 的租户（删了 Space、被停机）不该继续占着状态 —— 但这一段要有个交代
    const live = new Set(ready.map((r) => r.sub));
    const statusOf = new Map(rows.map((r) => [r.sub, r.status]));
    let closed = false;
    for (const sub of new Set([...this.offlineSince.keys(), ...this.episodes.keys()])) {
      if (live.has(sub)) continue;
      const ep = this.episodes.get(sub);
      const status = statusOf.get(sub);
      log.info("tenant offline episode closed", {
        sub,
        reason: status === undefined ? "removed" : "not_ready",
        ...(status !== undefined ? { status } : {}),
        offlineMs: Math.max(0, now - (ep?.since ?? this.offlineSince.get(sub) ?? now)),
        notified: !!ep,
      });
      this.offlineSince.delete(sub);
      if (ep) {
        this.episodes.delete(sub);
        closed = true;
      }
    }
    if (closed) this.persist();

    const due = ready
      .filter((r) => !r.online && !this.episodes.has(r.sub))
      .filter((r) => now - (this.offlineSince.get(r.sub) ?? now) >= alertAfter)
      .map((r) => r.sub)
      .sort();
    if (due.length === 0) return pushed;

    const onlineCount = ready.filter((r) => r.online).length;
    const body = tenantOfflineBody(due, onlineCount, ready.length, Math.floor(alertAfter / 60_000));
    const r = this.deps.notify(body);
    // 与备份告警 / relay 落后同一条教训：**推出去了才吃掉边沿**（先记 notified 再推 =
    // 第一次没人收就把整段掉线期永久消音）。
    // AUDIT cc50d21f#7 · 但要说实话：`ownerNotify` 的 `recipients` 是**解析出的 owner 账号数**，
    // 投递本身是 fire-and-forget，不等回执。所以这一位只保证「有人可推」，**不等于"投递成功"** ——
    // 端点全坏时它照样会吃掉边沿。让投递真的可确认要动 owner-notify 的契约（三个 watcher 共用），
    // 那是另一件事；这里先把话说准，不在注释里许一个代码没兑现的诺。
    if (!r.ok || r.recipients === 0) {
      log.warn("tenant offline alert not delivered; edge kept for the next check", { subs: due, ok: r.ok, recipients: r.recipients });
      return pushed;
    }
    const wasAllOffline = everyHostDownAtOnce(due.length, onlineCount, ready.length);
    for (const sub of due) this.episodes.set(sub, { since: this.offlineSince.get(sub) ?? now, wasAllOffline });
    this.persist();
    log.warn("tenant offline notified", { subs: due, online: onlineCount, ready: ready.length, recipients: r.recipients });
    return true;
  }
}
