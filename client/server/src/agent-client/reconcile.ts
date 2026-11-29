/**
 * 1-3 · 接入端会话对账（E3、威胁模型 S16）—— 取代从前的「启动时 `ps` 扫孤儿引擎 + kv `cli-pid:*` 账 + 按 pid 逐个杀」。
 *
 * 会话归接入端：Studio 重启 / 链路重连之后，接入端报上来的清单（`proc.list`）就是工作机上还活着什么的唯一事实。逐条对：
 * - 落账表（`seat_sessions`）里有、tag 对得上（kind **且** projectId，S16）⇒ 交给持有方接回（引擎席：`ProjectSessionManager.adoptEngine`）；
 *   清单里已经没了的同样交过去（`listed:false`）—— attach 被拒会让那一轮按「工作机连不上 / 接入端已收掉」收尾，走的是同一条路；
 * - Studio 认得的预览（web 预览 pidfile 里记着这个 ch，且记的项目与会话 tag 的 projectId 相同，S16）⇒ 留给预览管理器接；
 * - 这个 Studio 进程自己还攥着句柄的（`hasLiveHandle`：断线后在等接回的）⇒ 不动；
 * - **这条链路起来之后才起的**（不在 hello 报的清单里）⇒ 不动：只有这个 Studio 能在这条链路上起进程，它们必然是自己的 —— 退出了、句柄刚放下、
 *   release 还在路上的那一拍 `hasLiveHandle` 已是 false，从前会被当孤儿收（pluto01 9/29：开机额度探测起的 claude 刚退就被扫、多三条 WARN）；
 * - 其余一律**无主收掉**：整棵树 TERM（接入端 5 s 后补 KILL），Studio 账本先记一行 `orphan_sweep`（T191）。领头已退的（启动器型命令）一样收树：
 *   组里可能还有成员在跑。
 * 收掉之后等组里没人了才 release（release 一个领头已退的会话 = 接入端当场从清单删掉，删早了就看不见还活着的成员），再等它从清单里消失（有上限）：
 * `complete` 为真才说明「僵尸已死」，调用方据此放行队列对账（与从前 reapOrphanEngines 同义）；没收干净的不 release，留在清单里等下一次对账。
 */
import { CHANNEL_ID_RE, channelMachine, PROC_REAP_ORPHAN_OUTCOMES, PROC_REAP_ORPHANS, PROC_REAP_ORPHANS_MAX, procReapOrphansCall, procStatsOf, type ProcSession } from "@genkiai-studio/shared/agent-protocol";
import type { SeatSessionRow } from "../db.js";
import { confirmKillIntent, noteKillIntent } from "../kill-intent.js";
import { createLogger } from "../log.js";
import { tenantAttachOn, type TenantPipedChild } from "../engine/exec.js";
import { seatTokens } from "../seat-token.js";
import { hasLiveHandle } from "./child.js";
import type { AgentLinkHost } from "./link-host.js";

const log = createLogger("agent-reconcile");

/** 收掉之后等它们从清单里消失的上限：接入端 TERM → 5 s → KILL，再留一点余量。 */
const SWEEP_SETTLE_MS = 8_000;
const SWEEP_POLL_MS = 250;

export interface ReconcileDeps {
  /** 落账表（只读这台机器的行；接不回的行由这里删）。 */
  db: { seatSessions(): SeatSessionRow[]; seatSessionDelete(ch: string): void };
  /**
   * 接回一个引擎会话：`true` = 接下了（之后账归它管）。接下才调 `attach`（从落账偏移起 attach 的句柄）。`listed` = 接入端清单里
   * 此刻有它（false ⇒ 会话已经没了，attach 必然被拒，那一轮按接不回收尾 —— 它服务的队列项照常由启动对账重排）。
   */
  adoptEngine(row: SeatSessionRow, attach: () => TenantPipedChild, listed: boolean): boolean;
  /** Studio 认得的预览会话：pidfile 里记着这个 ch ⇒ 那个 pidfile 的项目 id；不认得 ⇒ null。项目对得上会话 tag 才留给预览管理器（S16）。 */
  knownPreview(ch: string): string | null;
  /** 覆盖等待上限（冒烟压短）。 */
  settleMs?: number;
}

export interface ReconcileResult {
  /** 清单拿到了、无主的都确认没了。false ⇒ 调用方按「无法证明僵尸已死」处理。 */
  complete: boolean;
  adopted: number;
  swept: number;
  /** 落账里有、交给持有方时接入端清单里已经没有的（那一轮按接不回收尾）。 */
  lost: number;
}

/** `proc.list` 回执 → 会话表；接入端送来的结构逐字段验过才用（威胁模型 §4 第 4 步），不是本机器前缀的丢掉（S4）。 */
export function procSessionsOf(reply: Record<string, unknown>, machineId: string): ProcSession[] {
  const raw = Array.isArray(reply["sessions"]) ? (reply["sessions"] as unknown[]) : [];
  const out: ProcSession[] = [];
  for (const v of raw) {
    if (!v || typeof v !== "object") continue;
    const s = v as Record<string, unknown>;
    if (typeof s["ch"] !== "string" || !CHANNEL_ID_RE.test(s["ch"]) || channelMachine(s["ch"]) !== machineId) continue;
    if (s["status"] !== "running" && s["status"] !== "exited") continue;
    const out1 = s["out"] as Record<string, unknown> | undefined;
    out.push({
      ch: s["ch"],
      pid: typeof s["pid"] === "number" ? s["pid"] : 0,
      unit: typeof s["unit"] === "string" ? s["unit"] : null,
      cmd: typeof s["cmd"] === "string" ? s["cmd"] : "",
      startedAt: typeof s["startedAt"] === "number" ? s["startedAt"] : 0,
      status: s["status"],
      exit: (s["exit"] as ProcSession["exit"]) ?? null,
      tag: s["tag"] && typeof s["tag"] === "object" ? (s["tag"] as Record<string, unknown>) : {},
      out: { "1": Number(out1?.["1"]) || 0, "2": Number(out1?.["2"]) || 0 },
    });
  }
  return out;
}

/** 落账行与清单里那一条对得上吗（S16：重附只认 tag 对得上的会话）。清单里没有 ⇒ 由 attach 的结局说话。 */
function tagMatches(row: SeatSessionRow, listed: ProcSession | undefined): boolean {
  if (!listed) return true;
  return listed.tag["kind"] === row.kind && listed.tag["projectId"] === row.project_id;
}

/**
 * 无主收掉：Studio 账本先记（死者回查认得出），再经接入端对整棵树发 TERM —— 领头已退的也发（树信号够得着组里剩下的成员）。release 留给 `settled`。
 * 2-1 · 这里就是「Studio 认为这个会话已经没了」的决定点：它手里的会话 token（上一个 Studio 铸的、hello 报着在跑而 carry 进来的）
 * 当场作废 —— 不等下一次 hello 整份换掉；收尾之前它的后台进程拿那枚 token 回调一律 401 `seat_token_revoked`。
 */
function sweep(link: AgentLinkHost, s: ProcSession, why: string): void {
  seatTokens()?.retire(s.ch);
  const handle = noteKillIntent({ source: "orphan_sweep", reason: why, pids: s.pid > 0 ? [s.pid] : [] }, "SIGTERM");
  confirmKillIntent(handle, link.notify("proc.signal", { ch: s.ch, signal: "SIGTERM", intent: "orphan_sweep", scope: "tree" }));
  log.warn("orphan agent session swept", { ch: s.ch, pid: s.pid, cmd: s.cmd, status: s.status, tag: s.tag, why });
}

/** 组里还有没有成员：只有接入端的读数说「一个都没了」才算空；问不到 / 回错 ⇒ 不空（接着等）。 */
async function groupEmpty(link: AgentLinkHost, ch: string): Promise<boolean> {
  try {
    return procStatsOf(await link.request("proc.stats", { ch }))?.children.length === 0;
  } catch {
    return false;
  }
}

/** 等被收掉的会话从清单里消失：领头已退、组里没人了才 release（接入端当场删）；链路断了 / 超时 ⇒ false（没收干净的不 release）。 */
async function settled(link: AgentLinkHost, chs: ReadonlySet<string>, settleMs: number): Promise<boolean> {
  if (!chs.size) return true;
  const deadline = Date.now() + settleMs;
  for (;;) {
    let left: ProcSession[];
    try {
      left = procSessionsOf(await link.request("proc.list"), link.machineId).filter((s) => chs.has(s.ch));
    } catch {
      return false;
    }
    if (!left.length) return true;
    for (const s of left) if (s.status === "exited" && (await groupEmpty(link, s.ch))) link.notify("proc.release", { ch: s.ch });
    if (Date.now() > deadline) {
      log.error("swept agent sessions still listed after the settle window", { left: left.map((s) => ({ ch: s.ch, pid: s.pid, status: s.status })) });
      return false;
    }
    await new Promise((r) => setTimeout(r, SWEEP_POLL_MS));
  }
}

export async function reconcileAgentSessions(link: AgentLinkHost, deps: ReconcileDeps): Promise<ReconcileResult> {
  const result: ReconcileResult = { complete: false, adopted: 0, swept: 0, lost: 0 };
  let listed: ProcSession[];
  try {
    listed = procSessionsOf(await link.request("proc.list"), link.machineId);
  } catch (err) {
    log.error("agent session reconcile could not list sessions", { machineId: link.machineId, err: err instanceof Error ? err.message : String(err) });
    return result;
  }
  const byCh = new Map(listed.map((s) => [s.ch, s]));
  const claimed = new Set<string>();
  for (const row of deps.db.seatSessions()) {
    if (row.machine_id !== link.machineId || hasLiveHandle(row.ch)) continue;
    const s = byCh.get(row.ch);
    // 与 tenantAttach 同一个口子（exec.ts tenantAttachOn）：句柄 close 时会话 token 作废（跨链路等接回由持有方的 adopt 自己挂）
    const attach = () => tenantAttachOn(link, row.ch, { "1": row.seen_out, "2": row.seen_err }, { kind: row.kind, projectId: row.project_id });
    if (row.kind === "engine" && tagMatches(row, s) && deps.adoptEngine(row, attach, !!s)) {
      claimed.add(row.ch);
      result.adopted++;
      if (!s) result.lost++;
      continue;
    }
    // tag 对不上 / 持有方不接（项目没了、此刻有别的流）：账销掉，清单里有的话下面按无主收掉
    deps.db.seatSessionDelete(row.ch);
  }
  const swept = new Set<string>();
  // 「链路起来之前就在」的唯一事实 = hello 报的清单（proc.list 此刻的清单里多出来的是这条链路上起的，见文件头）
  const predates = new Set(link.info.sessions.map((s) => s.ch));
  for (const s of listed) {
    if (!predates.has(s.ch) || claimed.has(s.ch) || hasLiveHandle(s.ch)) continue;
    // S16：kind 与项目都对得上才算认得（pidfile 记着这个 ch、且记的是同一个项目）；只看 kind 会把别的项目的会话当自己的留着
    if (s.tag["kind"] === "preview" && typeof s.tag["projectId"] === "string" && deps.knownPreview(s.ch) === s.tag["projectId"]) continue;
    sweep(link, s, "not a session this Studio knows (no seat_sessions row, not a known preview)");
    swept.add(s.ch);
    result.swept++;
  }
  result.complete = await settled(link, swept, deps.settleMs ?? SWEEP_SETTLE_MS);
  // T290 · 一次性的行，按结果求值（局部判据）：收干净了（complete）且没接回、没收掉、没丢（三个计数全零）⇒ debug —— 每次开机、
  // 每次链路回来都有一条，24h 11/11 全零；任一计数非零或没收干净 ⇒ info。列不出清单 / 收不干净另有 ERROR，不经这里。
  const noop = result.complete && result.adopted + result.swept + result.lost === 0;
  log[noop ? "debug" : "info"]("agent sessions reconciled", { machineId: link.machineId, listed: listed.length, ...result });
  return result;
}

// ─── 1-3 之前的 pid 账（kv `cli-pid:<项目>` = `<pid>:<spawn 时刻>`）─────────────────────────────

const LEGACY_REAP_TIMEOUT_MS = 30_000;
const LEGACY_LEDGER_PREFIX = "cli-pid:";

export interface LegacyLedgerDeps {
  db: { kvByPrefix(prefix: string): Array<{ key: string; value: string }>; kvDel(key: string): void };
  /** 项目 id → 它的根名（`projects/<id>`；主项目 / 不在租户树 ⇒ null：接入端只按命令与启动时刻认）。 */
  rootOf(projectId: string): string | null;
}

/**
 * 5-2（review minor 12）· 升级之后第一次开机：上一个版本的 Studio 直接起的引擎 CLI（1-3 之前，不经接入端）若是被 SIGKILL 的，就成了孤儿 ——
 * 接入端的会话清单里没有它们（`reconcileAgentSessions` 收不到），从前的 `reapOrphanEngines`（ps 扫 + 按 pid 杀）又随 1-3 删了。
 * 这里把那本账读一次交给接入端（`proc.reap-orphans`：接入端按 pid 找进程，命令是引擎 CLI、启动时刻与账上 ±120 s 相符、cwd 在给的根下才收整棵树，
 * 其余一律不碰 —— pid 早被复用给别人就是 `mismatch`），按回执销账：`reaped` / `gone` / `mismatch` 销，`alive`（收不掉）留着下次再试。
 * 回执逐字段验过才用（C12）。
 * 请求按 shared `procReapOrphansCall` 拼（接入端收到后判的同一份）：一次至多 `PROC_REAP_ORPHANS_MAX` 条，多出的留账（计入 kept）。
 * `kept > 0` = 此刻证明不了那些引擎已死 —— 调用方（studio.ts 开机对账）按「清扫没做完」锁引擎轮。
 */
export async function reapLegacyPidLedger(link: AgentLinkHost, deps: LegacyLedgerDeps): Promise<{ reaped: number; kept: number }> {
  const rows = deps.db.kvByPrefix(LEGACY_LEDGER_PREFIX);
  if (!rows.length) return { reaped: 0, kept: 0 };
  const targets: Array<{ key: string; pid: number; startedAt: number; root: string | null }> = [];
  for (const { key, value } of rows) {
    const [pidStr, atStr] = value.split(":");
    const pid = Number.parseInt(pidStr ?? "", 10);
    const startedAt = Number.parseInt(atStr ?? "", 10);
    if (!Number.isFinite(pid) || pid <= 1 || !Number.isFinite(startedAt)) {
      deps.db.kvDel(key); // 账坏了（或 T 之前的裸 pid 老格式：没有启动时刻就验不了身份，宁可不杀）
      continue;
    }
    targets.push({ key, pid, startedAt, root: deps.rootOf(key.slice(LEGACY_LEDGER_PREFIX.length)) });
  }
  if (!targets.length) return { reaped: 0, kept: 0 };
  const batch = targets.slice(0, PROC_REAP_ORPHANS_MAX);
  const built = procReapOrphansCall(batch.map(({ pid, startedAt, root }) => ({ pid, startedAt, root })));
  if ("code" in built) {
    log.warn("legacy engine pid ledger kept: the request does not fit the proc.reap-orphans shape", { machineId: link.machineId, err: built.message });
    return { reaped: 0, kept: targets.length };
  }
  let results: unknown[] = [];
  try {
    const reply = await link.request(PROC_REAP_ORPHANS, built.call, LEGACY_REAP_TIMEOUT_MS);
    results = Array.isArray(reply["results"]) ? (reply["results"] as unknown[]).slice(0, batch.length) : [];
  } catch (err) {
    log.warn("legacy engine pid ledger kept: reap request failed", { machineId: link.machineId, err: err instanceof Error ? err.message : String(err) });
    return { reaped: 0, kept: targets.length };
  }
  const OUTCOMES: ReadonlySet<string> = new Set(PROC_REAP_ORPHAN_OUTCOMES);
  let reaped = 0;
  let kept = targets.length - batch.length;
  for (const t of batch) {
    const r = results.find((x): x is { pid: number; outcome: string } => !!x && typeof x === "object" && (x as { pid?: unknown }).pid === t.pid && OUTCOMES.has(String((x as { outcome?: unknown }).outcome)));
    if (!r || r.outcome === "alive") {
      kept++;
      continue;
    }
    if (r.outcome === "reaped") reaped++;
    deps.db.kvDel(t.key);
  }
  if (reaped || kept) log.warn("legacy engine pid ledger reconciled", { machineId: link.machineId, reaped, kept });
  return { reaped, kept };
}
