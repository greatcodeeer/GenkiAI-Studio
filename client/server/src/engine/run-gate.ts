/**
 * Auto-Run 双闸（原池机 W8，T148 起独占小机沿用）：并发上限 + 存储配额。
 *
 * - 并发：`STUDIO_AUTORUN_MAX_ACTIVE`（0 = 不限；独占小机缺省 2 —— t4g 的 CPU 积分是天然限流，
 *   这条只是别让一台机同时起十个引擎）。
 * - 配额：每个 Space 一块独占数据卷（2026-09-26 起，STORAGE.md），卷大小就是硬上限；`STUDIO_TENANT_QUOTA_GB` 是提前拒新 run
 *   的软判据 —— 读每台机夜间 cron 落的用量日志（`STUDIO_EFS_USAGE_LOG`，名字沿用 EFS 时代；格式 = 时间戳行 + `<字节>\t<路径>`
 *   行，由 `df --output=used -B1` 产出），认「路径 = 本机租户卷根
 *   （`GENKIAI_TENANT_ROOT`）或末段 = STUDIO_TENANT_ID」的那一行；超过 `STUDIO_TENANT_QUOTA_GB` 就拒新 run。
 *   闸判据引用同一份 usage 输出，不另测一遍（判据各归各位）。
 */
import { readFileSync } from "node:fs";

import { workMachineRemote } from "../agent-client/boot.js";
import { createLogger } from "../log.js";
import { tenantId } from "../units/identity.js";

const log = createLogger("run-gate");
let splitNoted = false;

function intEnv(name: string, fallback: number): number {
  const raw = (process.env[name] ?? "").trim();
  if (raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name}="${raw}" must be a non-negative number`);
  return n;
}

export function autoRunMaxActive(): number {
  return intEnv("STUDIO_AUTORUN_MAX_ACTIVE", 0);
}

export interface TenantQuotaStatus {
  configured: boolean;
  over: boolean;
  gib: number | null;
  quotaGb: number;
  sampledAt: string | null;
}

/**
 * @param planGb 2026-09-13 · 档位的存储含量（relay hello.ok 的 plan.storageGb）。优先级：env `STUDIO_TENANT_QUOTA_GB`（运维显式覆盖）
 *   > 档位含量 > 缺省 300（池机时代的台账判据）。母舰 / 静态租户没有档位 ⇒ 后两级。
 */
export function tenantQuotaStatus(planGb: number | null = null): TenantQuotaStatus {
  const quotaGb = intEnv("STUDIO_TENANT_QUOTA_GB", planGb !== null && planGb > 0 ? planGb : 300);
  // 5-2 · 拆分形态：用量日志是工作机上夜间 cron 采的（数据卷在那台机器上），控制面读不到；卷本身就是硬上限 —— 这道软闸**不适用**，明说一次，
  // 不再靠「环境变量没设」静默关掉（从前与「母舰没配」同一条不出声的路）
  if (workMachineRemote()) {
    if (!splitNoted) {
      splitNoted = true;
      log.info("storage quota gate not applicable in split form: the usage sample lives on the work machine and its volume size is the hard cap", { quotaGb });
    }
    return { configured: false, over: false, gib: null, quotaGb, sampledAt: null };
  }
  const logPath = (process.env["STUDIO_EFS_USAGE_LOG"] ?? "").trim();
  const id = tenantId();
  const root = (process.env["GENKIAI_TENANT_ROOT"] ?? "").trim().replace(/\/+$/, "");
  if (!logPath || (!id && !root)) return { configured: false, over: false, gib: null, quotaGb, sampledAt: null };
  let text: string;
  try {
    text = readFileSync(logPath, "utf-8");
  } catch {
    return { configured: true, over: false, gib: null, quotaGb, sampledAt: null };
  }
  let gib: number | null = null;
  let sampledAt: string | null = null;
  let currentStamp: string | null = null;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line === "") continue;
    if (/^\d{4}-\d{2}-\d{2}T/.test(line)) {
      currentStamp = line;
      continue;
    }
    const m = line.match(/^(\d+)\s+(\S+)$/);
    if (!m) continue;
    const path = m[2]!.replace(/\/+$/, "");
    const base = path.split("/").pop();
    if (!((root && path === root) || (id && base === id))) continue;
    gib = Number(m[1]) / 2 ** 30;
    sampledAt = currentStamp;
  }
  return { configured: true, over: gib !== null && gib > quotaGb, gib, quotaGb, sampledAt };
}

/**
 * 哪一道闸拒的。`storage_over_quota` 同时是回给点击者那一帧 `err` 的 code（ws-hub `run.start`）：端上认它弹对话框，
 * 改名要连 shared `RUN_STORAGE_OVER_QUOTA` 一起改。
 */
export interface RunGateDenial {
  code: "max_active" | "storage_over_quota";
  message: string;
}

/** 起新 run 前的拒绝（null = 放行）。 */
export function runGateDenial(activeRuns: number, planGb: number | null = null): RunGateDenial | null {
  const max = autoRunMaxActive();
  if (max > 0 && activeRuns >= max) {
    return {
      code: "max_active",
      message: `Auto-Run not started: this workspace already has ${activeRuns} run${activeRuns === 1 ? "" : "s"} in flight (limit ${max}). Wait for one to finish, then start again.`,
    };
  }
  const quota = tenantQuotaStatus(planGb);
  if (quota.over) {
    const used = quota.gib === null ? "?" : quota.gib >= 10 ? String(Math.round(quota.gib)) : quota.gib.toFixed(1);
    const asOf = quota.sampledAt ? ` (as of ${quota.sampledAt})` : "";
    return {
      code: "storage_over_quota",
      message: `Auto-Run not started: workspace storage is over quota — ${used} GiB used of ${quota.quotaGb} GiB${asOf}. Free up storage, then start again.`,
    };
  }
  return null;
}
