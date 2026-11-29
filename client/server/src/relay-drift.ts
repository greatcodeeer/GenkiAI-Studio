/**
 * 2026-09-09 · relay 落后的**主动告警** —— 与 `BackupOverdueWatcher` 同一套边沿纪律。
 *
 * 病灶：那天 Space 的「按住说话」哑了一整天。系统其实一直知道答案 ——
 * 租户机日志里每分钟一条 `dictation route unreachable … (deploy the relay, then push tenant updates)`，
 * 措辞完全正确。可那是**租户机**的日志，母舰走 loopback、自己的探针永远绿，一个字都看不到；
 * 最后是用户按住说话按出来的。
 *
 * 所以这里换一条出口：母舰周期性比对 relay 的三位指纹，**跨过边沿推一次** owner-notify
 *（持续落后不重复刷、恢复后重置）。它与面板那一行是同一个判定（shared `relayBuildState`），
 * 只是一个要人去看、一个主动找人。
 *
 * T277 · 「推过的那一段」= 状态 + relay 侧两位指纹（见 `RelayDriftEdge`），经 `deps.store`（母舰接 studio.db kv）跨重启。
 * 只放内存时，main 每重启一次，重启后的第一个探针就把同一段落后当新边沿再推一遍（10-01 同一组指纹推了 3 次）。
 *
 * T323 · 一段有始有终：开段 WARN `relay drift notified`，回到 `current` 时收口 INFO `relay drift cleared`
 *（带 downMs / via / 推送时与此刻的指纹）。没有收口行时，10-21 17:58:40 那一段何时、为什么、落后多久都答不出。
 */
import type { RelayBuildRow, RelayBuildState } from "@genkiai-studio/shared/types";
import { createLogger } from "./log.js";

const log = createLogger("relay-drift");

/** 10 分钟一次：relay 的部署是人按出来的，不是每秒都在变。 */
export const RELAY_DRIFT_PROBE_MS = 10 * 60_000;

export interface RelayDriftDeps {
  /** 拿 relay 那一行（母舰的 `RelayAdmin.relayBuildRow`）；relay 连不上时抛或回 null 都行。 */
  read: () => Promise<RelayBuildRow | null>;
  notify: (body: string) => { ok: boolean; recipients: number };
  intervalMs?: number;
  /** T277 · 推过的那一段落盘（母舰接 db kv）；缺省只在内存。 */
  store?: { get: () => string | null; set: (value: string) => void; clear: () => void };
}

/** T277 · 推过的那一段的 kv 键。 */
export const RELAY_DRIFT_NOTIFIED_KV_KEY = "relay-drift:notified";

/**
 * 一段**已经推出去**的落后：状态 + relay 侧两位指纹（在跑 / 磁盘）。三项全同才算同一段。
 *
 * T287 · 本仓那一位（repo）**不进**这一段：它现算自工作树里 gitignore 的 `client/relay/dist`，在 relay 源码上迭代时
 * 每 build 一次就换一个值，而 owner 要按的钮不随它变 —— Deploy relay 在按下那一刻 build 并推当时的工作树。
 * owner 的动作只改 relay 侧两位，所以只有它们（或状态）变了才是新的一段。10-04 12:00 → 10-05 12:00 relay 侧 3 个值、
 * repo 26 个值，把 repo 算进这一段时推了 26 次。repo 照旧写进日志行和推送正文。
 */
export interface RelayDriftEdge {
  state: Exclude<RelayBuildState, "current" | "unknown">;
  running: string;
  onDisk: string | null;
}

/**
 * T323 · 落盘的那一段 = 去重键 + 收口行要用的记录。记录的三项**不进** `sameEdge`（T287 的纪律不变），
 * 不知道就是 null：T277 / T287 落的旧记录没有 `at`（T287 之前的带 `repo`），坏值同样当不知道。
 */
export interface RelayDriftSegment extends RelayDriftEdge {
  /** 推送成功那一刻（epoch ms）：收口行的 downMs 从它算，跨重启。 */
  at: number | null;
  /** 推送时本仓那一位。 */
  repo: string | null;
  /** 推送时 relay 进程的启动时刻（ISO）：收口时比一下，同产物的重部署也看得见。 */
  startedAt: string | null;
}

const isFingerprint = (v: unknown): v is string | null => v === null || typeof v === "string";

/** 坏值一律当没推过：宁可多推一次，也不能把整段落后消音。记录的三项坏了只当不知道，不影响读回这一段。 */
export function parseRelayDriftEdge(raw: string | null): RelayDriftSegment | null {
  if (!raw) return null;
  try {
    const e = JSON.parse(raw) as Partial<Record<keyof RelayDriftSegment, unknown>> | null;
    if (!e || (e.state !== "needs_deploy" && e.state !== "needs_restart") || typeof e.running !== "string") return null;
    if (!isFingerprint(e.onDisk)) return null;
    return {
      state: e.state,
      running: e.running,
      onDisk: e.onDisk,
      at: Number.isSafeInteger(e.at) && (e.at as number) > 0 ? (e.at as number) : null,
      repo: typeof e.repo === "string" ? e.repo : null,
      startedAt: typeof e.startedAt === "string" ? e.startedAt : null,
    };
  } catch {
    return null;
  }
}

function sameEdge(a: RelayDriftEdge, b: RelayDriftEdge): boolean {
  return a.state === b.state && a.running === b.running && a.onDisk === b.onDisk;
}

/** 推送正文：说清**是哪一种落后**，以及去哪儿按哪个钮。 */
export function relayDriftBody(row: RelayBuildRow): string {
  return row.state === "needs_restart"
    ? `Relay is running stale code: the new build is on disk (${row.onDisk ?? "?"}) but the process still runs ${row.artifact}. Open the ops page (https://ops.rsi.am) and hit Restart relay.`
    : `Relay is behind: this repo builds ${row.repo ?? "?"} but the relay host has ${row.onDisk ?? "?"}. Open the ops page (https://ops.rsi.am) and hit Deploy relay.`;
}

/**
 * T323 · 收口行的字段。`via` 只按 relay 侧在跑那一位判：变成推送时磁盘上那份 ⇒ `restart`，变成别的 ⇒ `deploy`，
 * 没变 ⇒ `repo_back`（本仓那一位自己回到了在跑的那份，推过的那一位从没上线）。同产物的重部署指纹不变，
 * 由 `relayRestarted` 说出来。推送时刻不知道（旧记录 / 坏值 / 在此刻之后）⇒ `downMsFrom:"unknown"`，不编一个时长。
 */
function clearedFields(n: RelayDriftSegment, row: RelayBuildRow, now: number): Record<string, unknown> {
  const via = row.artifact === n.running ? "repo_back" : n.state === "needs_restart" && row.artifact === n.onDisk ? "restart" : "deploy";
  return {
    state: n.state,
    notifiedRunning: n.running,
    notifiedRepo: n.repo,
    running: row.artifact,
    onDisk: row.onDisk,
    repo: row.repo,
    ...(n.at !== null && n.at <= now ? { downMs: now - n.at } : { downMsFrom: "unknown" }),
    via,
    ...(n.startedAt && row.startedAt ? { relayRestarted: n.startedAt !== row.startedAt } : {}),
  };
}

export class RelayDriftWatcher {
  /** 上一次**已经推过**的那一段；`current` 时写收口行再清空。经 `deps.store` 跨重启。 */
  private notified: RelayDriftSegment | null;
  private timer: NodeJS.Timeout | null = null;

  constructor(private deps: RelayDriftDeps) {
    this.notified = parseRelayDriftEdge(deps.store?.get() ?? null);
  }

  /** 写不进去只 WARN：退回纯内存，这一进程里照样去重，只是下次重启可能再推一次。 */
  private persist(edge: RelayDriftSegment | null): void {
    if (!this.deps.store) return;
    try {
      if (edge) this.deps.store.set(JSON.stringify(edge));
      else this.deps.store.clear();
    } catch (err) {
      log.warn("relay drift edge not persisted; a restart may notify it again", { err: err instanceof Error ? err.message : String(err) });
    }
  }

  start(): void {
    this.timer = setInterval(() => void this.check(), this.deps.intervalMs ?? RELAY_DRIFT_PROBE_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** 一次评估。返回这一次有没有真的推出去（冒烟按它计数）。 */
  async check(): Promise<boolean> {
    let row: RelayBuildRow | null;
    try {
      row = await this.deps.read();
    } catch (err) {
      log.warn("relay drift check failed", { err: (err instanceof Error ? err.message : String(err)).slice(0, 200) });
      return false;
    }
    if (!row) return false; // 这台不是母舰，或 relay 还没报（老一代 relay）
    if (row.state === "current") {
      // 恢复 ⇒ 写收口行、重置，下次再落后会重新推。已知局限：本机 repo 指纹现算自 gitignore 的 `client/relay/dist`，
      // 它短暂等于已部署那份时，一次探针会抖成 current，抖回来同一组指纹会再推一次（09-24 00:56 / 01:16 那一对）——
      // 这种抖动在默认通道上是一行 cleared（via repo_back、downMs 很短）紧跟一行 notified。
      if (this.notified) {
        log.info("relay drift cleared", clearedFields(this.notified, row, Date.now()));
        this.notified = null;
        this.persist(null);
      }
      return false;
    }
    // `unknown`（relay 连不上 / 指纹算不出来）**不重置**：否则一次抖动就把已推过的边沿抹掉，
    // 落后期间会被反复通知。不知道就什么都不做。
    if (row.state === "unknown") return false;
    const edge: RelayDriftEdge = { state: row.state, running: row.artifact, onDisk: row.onDisk };
    if (this.notified && sameEdge(this.notified, edge)) {
      log.debug("relay drift unchanged; already notified", { ...edge, repo: row.repo }); // 持续落后（含跨重启、repo 前进）不重复刷
      return false;
    }
    // 状态或 relay 侧任一位指纹变了（relay 换了产物 / 部署了没重启）⇒ 新的一段，推一次
    const r = this.deps.notify(relayDriftBody(row));
    // 与备份告警同一条教训（review#1 F4）：**投出去了才吃掉这条边沿** ——
    // 先置 notified 再推，等于第一次没人收就把整段落后期永久消音。落盘同理：没送达不写。
    if (!r.ok || r.recipients === 0) {
      log.warn("relay drift alert not delivered; edge kept for the next check", { state: row.state, ok: r.ok, recipients: r.recipients });
      return false;
    }
    this.notified = { ...edge, at: Date.now(), repo: row.repo, startedAt: row.startedAt };
    this.persist(this.notified);
    // T287 · 这是这次推送在默认级别下**唯一**的一行：owner-notify 把 relay_drift 的 `owner note pushed` 放在 debug（有配对行）。
    // 推送正文（`relayDriftBody`）只由状态和指纹决定，所以这一行不带 bodyHead。
    log.warn("relay drift notified", { state: row.state, running: row.artifact, onDisk: row.onDisk, repo: row.repo, recipients: r.recipients });
    return true;
  }
}
