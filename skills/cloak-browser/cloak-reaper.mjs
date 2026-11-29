#!/usr/bin/env node
// CloakBrowser reaper — a long-lived pm2 process that frees orphaned backend Chromes.
//
// Why this exists (see AUDIT.md bugfind #1): every --id = one backend Chrome, the backend
// keeps it alive after ws disconnect, and there is NO backend idle-TTL. So any leak path
// (an interactive `open` whose /tmp lease was lost, a fetch/flow killed before teardown, or
// a pre-fix orphan) accumulates connections=0 processes until the pool fills and new
// sessions 502. The skill-side fixes (idempotent close, cleanup-aware watchdog) stop NEW
// leaks at the source; this reaper is the catch-all GC for whatever still slips through —
// including leaks from OTHER callers/hosts the skill can't control. It runs entirely over
// HTTP (port 9222), so it needs no SSH onto the CloakBrowser host.
//
// Safety (don't kill work in progress): a fingerprint is reaped only after it has stayed
// connections=0 across polls for GRACE_MS (so an interactive step-gap isn't killed
// mid-debug), never while it has a connection, and never __default__ (the backend's own base
// instance). A lease or an `open --ttl` protects a browser without a connection only while its
// last activity is less than IDLE_RELEASE_MS (2 h) old — the latest of: the first poll that saw it
// (so a browser that appears between two polls gets its full 2 h; after a reaper restart every
// browser counts from the restart), the last poll that saw it in use (a connection, or with
// isolation on the gateway's online table) and the lease file's modified time (every open / step
// touches it). Past that it is released at once ("idle"),
// its lease file and local TTL entry removed. Exception: an id that is not `lv-*` keeps a TTL in
// full — only `lv-*` browsers have saved state, so only they lose nothing by a release (the next
// open restores cookies + localStorage). The "in use" signal depends on the mode:
//   · uid isolation OFF (mothership / dev): a live /tmp/cloak-sessions/<id>.json lease on
//     THIS host, as before (byte-invariant).
//   · uid isolation ON (tenant, W9 决议 43 ④): the CDP gateway's authoritative online table
//     (GET 127.0.0.1:<gateway>/genkiai/online) instead — the /tmp lease is now cross-unit
//     forgeable (any unit could touch another unit's lease file to pin its orphan). The
//     reaper runs as genkiai-svc; if the gateway is unreachable it skips reaping this tick
//     (conservative — never reap when the authoritative signal is missing). The same
//     response carries `keeps` (open --ttl declarations the units registered through the
//     gateway, review #1 [2]) — a genkiai-svc reaper cannot read the units' own
//     ~/.cloak/keep.json (0700 homes + hidepid), so the local keep file is only consulted
//     when isolation is OFF.
//
// Run:  pm2 start ./cloak-reaper.mjs --name cloak-reaper --interpreter node
// Tune: CLOAK_REAP_INTERVAL_MS (poll period), CLOAK_REAP_GRACE_MS (idle-before-reap),
//       plus the usual CLOAK_HOST / CLOAK_PORT from cdp.mjs.
import { statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { HOST, clearState, leaseMtimeMs, listBackend, reapFingerprint, readState } from "./cdp.mjs";
import { persistsState } from "./browser-state.mjs";
import { clearKeep, isKept, pruneKeepMap } from "./keep-store.mjs";

// Exported: the control-plane reaper (client/server/src/cloak-reaper.ts — split form, no reaper unit on the work machine)
// reads the same knobs and the same seedDecision from this file, so the two never drift.
export const INTERVAL_MS = Number(process.env.CLOAK_REAP_INTERVAL_MS || 300_000); // poll every 5m
export const GRACE_MS = Number(process.env.CLOAK_REAP_GRACE_MS || 900_000); // reap after 15m idle
// A lease / TTL stops protecting a browser without a connection after this long without activity (see the header). One constant
// for both reapers and for Studio's Live View, which closes a viewer after the same time without human or agent activity.
export const IDLE_RELEASE_MS = 2 * 60 * 60_000;
// A state save that keeps failing (Studio down for long, the platform caller key unreadable by this unit's user) must not pin an orphan
// forever — the pool fills and cloak answers 502. After SAVE_ATTEMPTS failed reaps of the same seed the browser is closed WITHOUT saving
// (its state since the last save is lost; logged). One number for both reapers (the control-plane one reads it from here).
export const SAVE_ATTEMPTS = 3;
/** One rule for both reapers: does this reap save the browser state first, and does it skip a save it would otherwise make (the only case
 *  logged as "WITHOUT saving")? Only an `lv-*` browser has state; after SAVE_ATTEMPTS failed reaps with a save, the next closes without one. */
export function reapSavePlan({ seed, failed }) {
  const hasState = persistsState(seed);
  return { saveState: hasState && failed < SAVE_ATTEMPTS, skipsSave: hasState && failed >= SAVE_ATTEMPTS };
}
// T97 · 隔离观察专用（冒烟）：设了就**只考虑**这一个 seed，其余 seed 连时钟都不记——
// 起第二只 reaper 做验证时绝不误杀别人的 idle 会话。生产 pm2 不设，行为不变。
const ONLY_SEED = process.env.CLOAK_REAP_ONLY_SEED?.trim() || null;
// W9（决议 43 ④）：开关开着 ⇒ 孤儿判定问网关权威在线表，不读可伪造的 /tmp 租约。网关在本机 9222（回环，peer-uid 认平台）。
const ISOLATION_ON = (process.env.STUDIO_UID_ISOLATION || "").trim() === "on";
const GATEWAY_PORT = Number(process.env.STUDIO_CLOAK_GATEWAY_PORT || 9222);
const CLOAK_ONLINE_PATH = "/genkiai/online"; // 镜像 client/server/src/cloak-gateway.ts CLOAK_ONLINE_PATH（跨包不能 import）

/** 网关的权威表：在线 seed 集合（有活连接的上游 seed）+ 保留声明（seed → keepUntil ms）。失败抛给调用方（tick 据此保守跳过本拍）。 */
export async function fetchOnlineTable(fetchFn = fetch) {
  const resp = await fetchFn(`http://127.0.0.1:${GATEWAY_PORT}${CLOAK_ONLINE_PATH}`, { signal: AbortSignal.timeout(8000) });
  if (!resp.ok) throw new Error(`online table HTTP ${resp.status}`);
  const body = await resp.json();
  const keeps = body?.keeps && typeof body.keeps === "object" && !Array.isArray(body.keeps) ? body.keeps : {};
  return { seeds: new Set(Array.isArray(body?.seeds) ? body.seeds : []), keeps };
}

// seed -> epoch ms when first observed connections=0 AND unprotected. Cleared the moment it
// goes active / gains a local lease / disappears, so the grace clock only advances on a
// continuously-idle orphan. In-memory: a reaper restart restarts every clock (conservative).
const idleSince = new Map();
// seed -> reap attempts whose state save failed (reset when the seed is reaped, comes back to life or leaves the backend).
const saveFailures = new Map();
// Per-seed activity facts for the 2-hour rule (createActivityTracker; the control-plane reaper uses the same helper).
const activity = createActivityTracker();

/** T97 · 每 seed 的孤儿判定核 —— tick 的**唯一**判定来源，冒烟直接驱动本导出（grade#1 R3：
 *  只测 keep-store 助手比"reaper 的孤儿判定"浅一层——绕开这里的 kept 分支会让冒烟当场红）。
 *  返回："base"（__default__，永不收）｜"active"（有连接）｜"kept"（TTL 内显式保留，lease 丢失也保护）｜"leased"（本机活
 *  租约）｜"idle"（有租约或 TTL，但最后活动已过 idleReleaseMs：立刻收，lv-* 的 TTL 也不例外）｜"start-clock"（首次见 idle，起表）｜
 *  "waiting"（宽限内）｜"reap"（判收）。`lastActivityMs` 缺省 ⇒ 不按 2 小时规则判（只有宽限）。 */
export function seedDecision({ seed = "", connections, kept, hasLease, idleSinceMs, now, graceMs, lastActivityMs = null, idleReleaseMs = IDLE_RELEASE_MS }) {
  if (seed === "__default__") return "base";
  if (connections > 0) return "active";
  const stale = lastActivityMs != null && now - lastActivityMs >= idleReleaseMs;
  if (kept && (!stale || !persistsState(seed))) return "kept";
  if (hasLease && !stale) return "leased";
  if (kept || hasLease) return "idle";
  if (idleSinceMs == null) return "start-clock";
  return now - idleSinceMs >= graceMs ? "reap" : "waiting";
}

/** 2 小时规则的「最后活动」（两个回收器同一份）：本回收器第一次见到它的那一拍、最后一次见它在用（有连接 / 在网关在线表里）的那一拍、
 *  租约文件修改时间、Studio 记的 agent 活动 —— 有的取最晚的；一样都没有 ⇒ null（seedDecision 不按 2 小时判）。
 *  「第一次见到」保守：一只新出现的浏览器（哪怕它的 open 连接正好落在两拍之间）从被看见那一刻起算 2 小时；回收器重启后每只都重新「第一次见到」。 */
export function lastActivityOf({ firstSeenMs = null, lastConnectedMs = null, leaseMtimeMs = null, agentActivityMs = null }) {
  const facts = [firstSeenMs, lastConnectedMs, leaseMtimeMs, agentActivityMs].filter((v) => typeof v === "number" && Number.isFinite(v));
  return facts.length > 0 ? Math.max(...facts) : null;
}

/** 每 seed 的活动事实（两个回收器同一份）。只装后端状态页上此刻在的 seed（`retain` 每拍按状态页清），所以条数不超过后端池。 */
export function createActivityTracker() {
  const bySeed = new Map(); // seed -> { firstSeenMs, lastConnectedMs }
  return {
    /** 这一拍看到了它；`inUse` = 有连接或在网关在线表里。 */
    observe(seed, { inUse, now }) {
      let e = bySeed.get(seed);
      if (!e) bySeed.set(seed, (e = { firstSeenMs: now, lastConnectedMs: null }));
      if (inUse) e.lastConnectedMs = now;
    },
    lastActivity(seed, facts = {}) {
      const e = bySeed.get(seed);
      return lastActivityOf({ firstSeenMs: e?.firstSeenMs ?? null, lastConnectedMs: e?.lastConnectedMs ?? null, ...facts });
    },
    forget(seed) {
      bySeed.delete(seed);
    },
    /** 只留这一拍状态页上还在的。 */
    retain(present) {
      for (const seed of [...bySeed.keys()]) if (!present.has(seed)) bySeed.delete(seed);
    },
    get size() {
      return bySeed.size;
    },
  };
}

/** 2 小时规则那条日志的字段（两个回收器同一份）：id 是哪一类、空闲了多久、收之前存没存档。 */
export function idleReleaseFields({ seed, lastActivityMs, now, saveState }) {
  return { kind: persistsState(seed) ? "lv" : "other", idleMs: Math.max(0, now - lastActivityMs), saved: saveState };
}

function log(msg) {
  console.log(`[cloak-reaper] ${new Date().toISOString()} ${msg}`);
}

async function tick() {
  let status;
  try {
    status = await listBackend();
  } catch (e) {
    log(`poll failed (backend unreachable?): ${e?.message ?? e}`);
    return;
  }
  const procs = status.processes || {};
  const now = Date.now();
  const seen = new Set();
  // W9（决议 43 ④）：开关开着 ⇒ 拿网关权威在线表当「在用」信号。取不到（网关没起 / 短暂不可达）⇒ 保守跳过本拍，
  // 绝不在权威信号缺失时收割（否则可能误杀活会话）。关着（母舰）⇒ 不问网关，仍走 /tmp 租约，逐字节不变。
  let onlineSet = null;
  let gatewayKeeps = null;
  if (ISOLATION_ON) {
    try {
      ({ seeds: onlineSet, keeps: gatewayKeeps } = await fetchOnlineTable());
    } catch (e) {
      log(`online table unreachable — skipping reap this tick (conservative): ${e?.message ?? e}`);
      return;
    }
  }
  // T97 · open --ttl 的持久保留表：每 tick 读一次（顺手清过期条目）。TTL 要防的正是
  // "/tmp lease 丢了之后被收走"，所以这张表活在 ~/.cloak/，不在 /tmp。
  // W9 ④（review #1 [2]）：开关开着 ⇒ 用网关那张（席位经 /genkiai/keep 登记的；本进程是 genkiai-svc，席位的 ~/.cloak 读不到）。
  const keepMap = ISOLATION_ON ? gatewayKeeps : await pruneKeepMap(now).catch(() => ({}));

  for (const [seed, p] of Object.entries(procs)) {
    if (seed === "__default__") continue;
    if (ONLY_SEED && seed !== ONLY_SEED) continue; // 隔离观察模式：别人的会话碰都不碰
    seen.add(seed);

    const connections = p.connections || 0;
    // 开关开着：网关在线表 = 此刻或刚才（网关的余留窗口）有连接 —— 也算在用
    activity.observe(seed, { inUse: connections > 0 || (ISOLATION_ON && onlineSet.has(seed)), now });
    // 开关关着才有本机租约文件：它的修改时间（open / step）也算活动
    const leaseAt = ISOLATION_ON ? null : await leaseMtimeMs(seed);
    const lastActivityMs = activity.lastActivity(seed, { leaseMtimeMs: leaseAt });
    const verdict = seedDecision({
      seed,
      connections,
      kept: isKept(keepMap, seed, now),
      // 开关开着：网关在线表（权威、不可伪造）；关着：/tmp 租约（母舰，逐字节不变）
      hasLease: ISOLATION_ON ? onlineSet.has(seed) : !!(await readState(seed)),
      idleSinceMs: idleSince.get(seed) ?? null,
      now,
      graceMs: GRACE_MS,
      lastActivityMs,
    });
    if (verdict === "idle") {
      const failed = saveFailures.get(seed) ?? 0;
      const { saveState, skipsSave } = reapSavePlan({ seed, failed });
      try {
        await reapFingerprint(seed, { saveState });
        if (!ISOLATION_ON) {
          // 收掉的是被租约 / TTL 撑着的那只：撑着它的两样一并清掉（隔离开着时两样都在网关那头，这里够不着；lv-* 的 TTL 反正不再保护它）
          await clearState(seed).catch(() => {});
          await clearKeep(seed).catch(() => {});
        }
        const f = idleReleaseFields({ seed, lastActivityMs, now, saveState });
        log(`released ${seed} after 2 h without activity (kind ${f.kind}, idle ~${Math.round(f.idleMs / 1000)}s, state ${f.saved ? "saved" : skipsSave ? `NOT saved (${failed} attempts with a save failed)` : "none"})`);
        idleSince.delete(seed);
        saveFailures.delete(seed);
        activity.forget(seed);
      } catch (e) {
        saveFailures.set(seed, failed + 1);
        log(`reap FAIL ${seed} (attempt ${failed + 1}${saveState ? `/${SAVE_ATTEMPTS} with a state save` : " without a save"}): ${e?.message ?? e}`);
      }
      continue;
    }
    if (verdict === "active" || verdict === "kept" || verdict === "leased") {
      idleSince.delete(seed); // 受保护：时钟清零（kept = T97 TTL 内显式保留，lease 丢了也算）
      saveFailures.delete(seed);
      continue;
    }
    if (verdict === "start-clock") {
      idleSince.set(seed, now); // first time seen idle — start the grace clock
      continue;
    }
    if (verdict === "reap") {
      const since = idleSince.get(seed);
      const failed = saveFailures.get(seed) ?? 0;
      const { saveState, skipsSave } = reapSavePlan({ seed, failed });
      try {
        await reapFingerprint(seed, { saveState });
        log(`reaped ${seed} (idle ~${Math.round((now - since) / 1000)}s, port ${p.port})${skipsSave ? ` WITHOUT saving its state (${failed} attempts with a save failed)` : ""}`);
        idleSince.delete(seed);
        saveFailures.delete(seed);
      } catch (e) {
        saveFailures.set(seed, failed + 1);
        log(`reap FAIL ${seed} (attempt ${failed + 1}${saveState ? `/${SAVE_ATTEMPTS} with a state save` : " without a save"}): ${e?.message ?? e}`);
      }
    }
    // verdict === "waiting"：宽限窗内继续等
  }

  // forget clocks for fingerprints that have left the backend
  for (const seed of [...idleSince.keys()]) if (!seen.has(seed)) idleSince.delete(seed);
  for (const seed of [...saveFailures.keys()]) if (!seen.has(seed)) saveFailures.delete(seed);
  activity.retain(seen);
}

// Serialize ticks: each tick now bounds its backend calls (cdp.mjs handshake/fetch
// timeouts), but if one still runs longer than INTERVAL_MS, skip the overlapping fire rather
// than stack concurrent ticks against the backend.
let ticking = false;
async function runTick() {
  if (ticking) {
    log("skip: previous tick still running");
    return;
  }
  ticking = true;
  try {
    await tick();
  } catch (e) {
    log(`tick error: ${e?.message ?? e}`);
  } finally {
    ticking = false;
  }
}

// 源码换代自退（review#1 @ c983ce67 F2）：租户机 systemd 单元 / 母舰 pm2 都是 Restart=always 的常驻进程，
// Studio 自更新只重播种数据卷上的 skills 根、不重启 reaper ⇒ 跑着的仍是旧代码。这里每拍对比自身文件 mtime，
// 变了就 exit(0)，让 supervisor 拉起新代码。文件暂时不在（重播种中途）不算变化，等下一拍。
const SELF_PATH = fileURLToPath(import.meta.url);
let selfMtimeMs = null;
export function selfSourceChanged(statFn = () => statSync(SELF_PATH).mtimeMs) {
  let now;
  try {
    now = statFn();
  } catch {
    return false;
  }
  if (selfMtimeMs === null) {
    selfMtimeMs = now;
    return false;
  }
  return now !== selfMtimeMs;
}

// Import safety（冒烟 import seedDecision 时不许把 reaper 跑起来）：仅直接执行时启动。
// 直接执行有两种样子：systemd / 命令行是 `node cloak-reaper.mjs`，`process.argv[1]` 就是本文件；pm2 的 fork 模式经它自己的容器脚本
// 加载本文件，`process.argv[1]` 是那只容器，本文件的路径在环境变量 `pm_exec_path` 里。只认 argv 的话 pm2 下的回收器一拍都不跑。
// 别的进程 import 本文件时（Studio 自己也在 pm2 下，席位继承它的环境）`pm_exec_path` 指的是那个进程的脚本，对不上，不启动。
import { pathToFileURL } from "node:url";
export function isDirectRun({ argv1 = process.argv[1], pmExecPath = process.env.pm_exec_path, selfUrl = import.meta.url } = {}) {
  return [argv1, pmExecPath].some((p) => typeof p === "string" && p !== "" && pathToFileURL(p).href === selfUrl);
}
if (isDirectRun()) {
  log(`starting: interval=${INTERVAL_MS}ms grace=${GRACE_MS}ms host=${HOST}`); // HOST = the address cdp.mjs resolved (environment, else the checkout config.json, else this machine)
  selfSourceChanged(); // 记下开机时的 mtime
  await runTick(); // run once at startup
  setInterval(() => {
    if (selfSourceChanged()) {
      log("source updated on disk; exiting so the supervisor relaunches the new code");
      process.exit(0);
    }
    void runTick();
  }, INTERVAL_MS);
}
