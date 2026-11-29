#!/usr/bin/env node
// T97 · open --ttl 判定核冒烟（rubric R3 的四格，压缩时钟、隔离 keep 文件，零后端接触）。
// rubric: rubrics/qmssekq6jD3Jm2RLZW5S31rIq-cloak-cookie-roundtrip-ttl.md
// 真 backend 的专用 seed 观察另做（CLOAK_REAP_ONLY_SEED 隔离 reaper），不在本文件。
import { fileURLToPath } from "node:url";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "cloak-keep-"));
process.env.CLOAK_KEEP_FILE = join(dir, "keep.json");
const { readKeepMap, writeKeepUntil, clearKeep, isKept, pruneKeepMap } = await import("./keep-store.mjs");
// grade#1 R3：判定核必须是 **reaper 自己的导出**（tick 的唯一判定来源）——只测 keep-store
// 助手浅一层，绕开 reaper 里的 kept 分支不会红。import 有 main-guard，不会把 reaper 跑起来。
const { seedDecision } = await import("./cloak-reaper.mjs");

const results = [];
const check = (name, ok, detail = "") => {
  results.push([name, ok]);
  console.log(`${ok ? "✅" : "❌"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const t0 = Date.now();
// 格 1 · TTL 内保护
const until = await writeKeepUntil("seed-a", t0 + 120_000);
let map = await readKeepMap();
check("R3-1 · TTL 内（now < keepUntil）判保护", isKept(map, "seed-a", t0 + 60_000) === true, "");
// 格 2 · TTL 过后不再保护（回到既有 grace 语义）
check("R3-2 · TTL 过后（now ≥ keepUntil）不保护", isKept(map, "seed-a", t0 + 120_001) === false, "");
// 格 3 · 无 TTL 者与现状逐字一致：无条目 ⇒ 不保护
check("R3-3 · 无 keep 条目的 seed 不受影响（现状语义）", isKept(map, "seed-b", t0) === false, "");
// 格 4 · 过期点一次算定：反复读/晚点再读，存储值不顺延
map = await readKeepMap();
const again = await readKeepMap();
check("R3-4 · 过期点 = open+N 固定（读取不顺延）", map["seed-a"] === until && again["seed-a"] === until, `stored=${map["seed-a"]}`);
// 附 · prune 清过期不清未过期；close 撤销意愿
await writeKeepUntil("seed-c", t0 - 1);
const pruned = await pruneKeepMap(t0);
check("R3-附 · prune 清过期条目、保未过期条目", !("seed-c" in pruned) && pruned["seed-a"] === until, JSON.stringify(pruned));
await clearKeep("seed-a");
check("R3-附 · close 撤销：clearKeep 后条目消失", !("seed-a" in (await readKeepMap())), "");

// ── reaper 判定核（孤儿形态：connections=0 且 lease 丢失）───────────────────
const G = 3000;
check("R3-核 · 孤儿+TTL 内 ⇒ kept（保护，即使无 lease）", seedDecision({ connections: 0, kept: true, hasLease: false, idleSinceMs: t0 - 999_999, now: t0, graceMs: G }) === "kept", "");
check("R3-核 · 孤儿+TTL 过后 ⇒ 回到宽限语义（首次起表）", seedDecision({ connections: 0, kept: false, hasLease: false, idleSinceMs: null, now: t0, graceMs: G }) === "start-clock", "");
check("R3-核 · 孤儿+TTL 过后+宽限满 ⇒ reap（回收器没被修死）", seedDecision({ connections: 0, kept: false, hasLease: false, idleSinceMs: t0 - G, now: t0, graceMs: G }) === "reap", "");
check("R3-核 · 无 TTL 者与现状逐字一致：active/leased/waiting 三态", 
  seedDecision({ connections: 2, kept: false, hasLease: false, idleSinceMs: null, now: t0, graceMs: G }) === "active" &&
  seedDecision({ connections: 0, kept: false, hasLease: true, idleSinceMs: null, now: t0, graceMs: G }) === "leased" &&
  seedDecision({ connections: 0, kept: false, hasLease: false, idleSinceMs: t0 - G + 1000, now: t0, graceMs: G }) === "waiting", "");
check("R3-核 · kept 优先于宽限判死（时钟早已超限也保护）", seedDecision({ connections: 0, kept: true, hasLease: false, idleSinceMs: t0 - 10 * G, now: t0, graceMs: G }) === "kept", "");

// ── 2 小时规则（IDLE_RELEASE_MS）：有连接 / __default__ 不收；租约或 TTL 只在最后活动不满 2 小时时保护；非 lv-* 的 TTL 照旧整段有效 ──
const { IDLE_RELEASE_MS: H, lastActivityOf, createActivityTracker, idleReleaseFields, reapSavePlan } = await import("./cloak-reaper.mjs");
check("I-0 · 常量 = 2 小时", H === 2 * 60 * 60_000, String(H));
const fresh = t0 - H + 60_000; // 最后活动 1 分钟前就满 2 小时 —— 还差一点
const stale = t0 - H; // 刚好满 2 小时
const row = (seed, o) => seedDecision({ seed, connections: 0, kept: false, hasLease: false, idleSinceMs: null, now: t0, graceMs: G, ...o });
const table = [
  // [name, seed, input, expected]
  ["有连接（再久没活动也算在用）", "lv-u1", { connections: 1, hasLease: true, lastActivityMs: t0 - 10 * H }, "active"],
  ["__default__ 永不收", "__default__", { lastActivityMs: t0 - 10 * H }, "base"],
  ["租约 + 最后活动不满 2 小时 ⇒ leased", "probe-x", { hasLease: true, lastActivityMs: fresh }, "leased"],
  ["租约 + 满 2 小时 ⇒ idle（立刻收）", "probe-x", { hasLease: true, lastActivityMs: stale }, "idle"],
  ["lv-* 租约 + 满 2 小时 ⇒ idle", "lv-u1", { hasLease: true, lastActivityMs: stale }, "idle"],
  ["lv-* TTL 内 + 不满 2 小时 ⇒ kept", "lv-u1", { kept: true, lastActivityMs: fresh }, "kept"],
  ["lv-* TTL 内 + 满 2 小时 ⇒ idle（2 小时规则胜过 TTL）", "lv-u1", { kept: true, lastActivityMs: stale }, "idle"],
  ["非 lv-* TTL 内 + 满 2 小时 ⇒ kept（TTL 整段有效）", "probe-x", { kept: true, lastActivityMs: t0 - 10 * H }, "kept"],
  ["非 lv-* TTL + 租约 + 满 2 小时 ⇒ kept", "probe-x", { kept: true, hasLease: true, lastActivityMs: stale }, "kept"],
  ["无租约无 TTL + 满 2 小时 ⇒ 仍走 15 分钟宽限（首次起表）", "probe-x", { lastActivityMs: t0 - 10 * H }, "start-clock"],
  ["无租约无 TTL + 宽限满 ⇒ reap（宽限不变）", "lv-u1", { idleSinceMs: t0 - G, lastActivityMs: t0 - 10 * H }, "reap"],
  ["没给 lastActivityMs ⇒ 不按 2 小时判（旧调用方）", "lv-u1", { hasLease: true }, "leased"],
];
for (const [name, seed, input, want] of table) {
  const got = row(seed, input);
  check(`I · ${name}`, got === want, `got ${got}`);
}
// 最后活动的来源：第一次见到 / 最后一次见它在用 / 租约修改时间 / agent 活动，取晚的；一样都没有 ⇒ null（不按 2 小时判）
check("I-act · 租约文件比连接新 ⇒ 用租约修改时间（step 算活动）", lastActivityOf({ firstSeenMs: t0 - 4 * H, lastConnectedMs: t0 - 3 * H, leaseMtimeMs: t0 - 60_000 }) === t0 - 60_000, "");
check("I-act · 连接比租约新 ⇒ 用最后见到连接的时刻", lastActivityOf({ firstSeenMs: t0 - 4 * H, lastConnectedMs: t0 - 60_000, leaseMtimeMs: t0 - 3 * H }) === t0 - 60_000, "");
check("I-act · agent 活动（Studio 记的成功存取）也算", lastActivityOf({ firstSeenMs: t0 - 4 * H, agentActivityMs: t0 - 5_000 }) === t0 - 5_000, "");
check("I-act · 一样都没有 ⇒ null（seedDecision 不按 2 小时判 ⇒ 不收）", lastActivityOf({}) === null && row("lv-u1", { kept: true, lastActivityMs: null }) === "kept", "");
// 共用的活动表（两个回收器同一份 createActivityTracker）：回收器已经跑了 3 小时，一只新的、带 TTL 的 lv-* 浏览器出现（它的 open 连接落在两拍之间）
{
  const tr = createActivityTracker();
  tr.observe("old-seed", { inUse: false, now: t0 - 3 * H }); // 回收器 3 小时前起来，那时只有 old-seed
  const at = (n, seed) => {
    tr.observe(seed, { inUse: false, now: n });
    return row(seed, { kept: true, now: n, lastActivityMs: tr.lastActivity(seed) });
  };
  const firstLook = at(t0, "lv-new");
  const before = at(t0 + H - 60_000, "lv-new");
  const after = at(t0 + H, "lv-new");
  check("I-tr · 回收器跑了 3 小时、新出现的带 TTL lv-*（没连接）⇒ 第一次见到不收、不满 2 小时不收、从第一次见到满 2 小时才收",
    firstLook === "kept" && before === "kept" && after === "idle", JSON.stringify({ firstLook, before, after }));
  tr.observe("lv-busy", { inUse: false, now: t0 });
  tr.observe("lv-busy", { inUse: true, now: t0 + H }); // 有连接 / 在网关在线表里 ⇒ 在用
  check("I-tr · 在用那一拍把 2 小时往后推", tr.lastActivity("lv-busy") === t0 + H, "");
  tr.retain(new Set(["lv-busy"]));
  const forgot = tr.size === 1 && tr.lastActivity("lv-new") === null;
  tr.observe("lv-new", { inUse: false, now: t0 + 5 * H });
  check("I-tr · 离开后端的 seed 当拍忘掉（表只装状态页上在的）；再出现 ⇒ 重新从第一次见到算", forgot && tr.lastActivity("lv-new") === t0 + 5 * H, "");
  const restarted = createActivityTracker(); // 回收器重启：每只都「第一次见到」于重启后的第一拍
  restarted.observe("lv-old", { inUse: false, now: t0 });
  check("I-tr · 重启后从重启算：一只早就闲着的租约浏览器在重启那一拍 ⇒ leased", row("lv-old", { hasLease: true, lastActivityMs: restarted.lastActivity("lv-old", { leaseMtimeMs: t0 - 5 * H }) }) === "leased", "");
}
// 日志字段与存档规矩：lv-* 先存档（3 次失败规矩不变），别的 id 没有态可存
const lvPlan = reapSavePlan({ seed: "lv-u1", failed: 0 });
const lvF = idleReleaseFields({ seed: "lv-u1", lastActivityMs: stale, now: t0, saveState: lvPlan.saveState });
const otherF = idleReleaseFields({ seed: "probe-x", lastActivityMs: stale, now: t0, saveState: reapSavePlan({ seed: "probe-x", failed: 0 }).saveState });
check("I-log · lv-*：kind lv、idleMs、saved true", lvF.kind === "lv" && lvF.idleMs === H && lvF.saved === true, JSON.stringify(lvF));
check("I-log · 其它 id：kind other、saved false", otherF.kind === "other" && otherF.saved === false, JSON.stringify(otherF));
check("I-save · 3 次存档失败后不存档直接关（规矩不变）", reapSavePlan({ seed: "lv-u1", failed: 3 }).saveState === false && reapSavePlan({ seed: "lv-u1", failed: 2 }).saveState === true, "");

rmSync(dir, { recursive: true, force: true });
// ── 入口判断：systemd / 命令行与 pm2 两种直接执行都要启动，别的进程 import 时不启动 ──
{
  const { isDirectRun } = await import("./cloak-reaper.mjs");
  const self = new URL("./cloak-reaper.mjs", import.meta.url);
  const selfPath = fileURLToPath(self);
  const selfUrl = self.href;
  check("E1 · `node cloak-reaper.mjs`（argv[1] 是本文件）⇒ 启动", isDirectRun({ argv1: selfPath, pmExecPath: undefined, selfUrl }) === true);
  check("E2 · pm2 fork（argv[1] 是 pm2 的容器，pm_exec_path 是本文件）⇒ 启动", isDirectRun({ argv1: "/opt/pm2/lib/ProcessContainerFork.js", pmExecPath: selfPath, selfUrl }) === true);
  check("E3 · 被 pm2 下的别的进程 import（pm_exec_path 是那个进程的脚本）⇒ 不启动", isDirectRun({ argv1: "/opt/pm2/lib/ProcessContainerFork.js", pmExecPath: "/srv/studio/dist/main.js", selfUrl }) === false);
  check("E4 · 冒烟 import（argv[1] 是冒烟脚本，没有 pm_exec_path）⇒ 不启动", isDirectRun({ argv1: fileURLToPath(import.meta.url), pmExecPath: undefined, selfUrl }) === false);
  check("E5 · 两样都没有 ⇒ 不启动", isDirectRun({ argv1: undefined, pmExecPath: "", selfUrl }) === false);
}

const failed = results.filter(([, ok]) => !ok);
console.log(`\n${failed.length === 0 ? "✅" : "❌"} ttl-keep-smoke: ${results.length - failed.length}/${results.length} PASS`);
process.exit(failed.length === 0 ? 0 : 1);
