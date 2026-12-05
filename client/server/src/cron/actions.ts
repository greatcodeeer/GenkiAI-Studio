/**
 * cron 的**内建动作**通道（T48）—— 到点执行一个写死的命令，而不是发提示词进 Chat。
 *
 * 为什么需要它：`CronScheduler` 到点做的事一直是「像人一样给 AI 提一次需求」
 * （`scheduler.ts:7-9`）。备份要从 launchd 挪进 cron，就必须多一条**真的会执行进程**的路，
 * 光把脚本路径写进任务行是不会有任何事发生的。
 *
 * **刻意不做成"任务行里存一条自由 shell 命令"**：任务行是任何项目成员都能写的，
 * 而服务端以守护进程身份执行它 —— 那等于把 shell 交出去。所以库里只存一个**动作名**，
 * 名字 → 命令的映射写死在下面这张表里。
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants as fsConstants, copyFileSync, existsSync, fstatSync, openSync, readFileSync, readSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { CronAction, CronJob } from "@genkiai-studio/shared/types";
import { nextCronRun } from "@genkiai-studio/shared/cron";
import { cutTail, redactSecrets } from "@genkiai-studio/shared/redact";
import { hostBootAt } from "../alive-marker.js";
import { installRepoRoot, studioDataDir } from "../config.js";
import type { StudioDb } from "../db.js";
import { createLogger } from "../log.js";
import type { CronFireOutcome } from "./cron-seat.js";
import type { CronRunLedger, CronRunRecord } from "./run-ledger.js";

const log = createLogger("cron");

/** 从脚本自己的日志里读出来的一次运行的终局。 */
export interface ActionOutcome {
  ok: boolean;
  exitCode: number | null;
  /** 脚本自己报的耗时（有就带）。 */
  ms?: number;
  /** T311 ③ · 脚本自报的分段（备份：`Backup stages:` 行），并进 `cron action finished` 的 `summary`。 */
  summary?: Record<string, number>;
  /** T312 ① · 失败的原因与数据是否已安全（备份：`Backup failure:` 行 / 这一次运行最后一条 `FATAL:`），并进 `cron action failed`。 */
  failure?: ActionFailure;
}

export interface ActionFailure {
  /** 失败那一步自己的话（已抹凭据，≤ 200 字）；脚本说不出 ⇒ 不带 */
  reason?: string;
  /** 归档在失败之前已通过校验（坏的只是之后的步骤，例如 evict 这一 best-effort 的本地空间回收） */
  archiveVerified?: boolean;
  /** 空间闸拒绝时这一次运行的 `Preflight:` 判定（判定是 OK 的运行不带）：FATAL 只写退出码，差多少空间只在这一行里 */
  preflight?: BackupPreflight;
}

/** `Preflight: <verdict> avail=… (statvfs=… container=…) expected=… margin=… required=… samples=…`（scripts/backup-projects.sh）读回的数，字节原样。 */
export interface BackupPreflight {
  verdict: string;
  avail?: number;
  expected?: number;
  margin?: number;
  required?: number;
  samples?: number;
  /** `required - avail`（两数都在、且 required 更大才带） */
  shortBy?: number;
}

const PREFLIGHT_KEYS = ["avail", "expected", "margin", "required", "samples"] as const;

/** 运行块里最后一条 `Preflight:` 判定；判定是 OK、或没有这一行 ⇒ null。`(statvfs=… container=…)` 是 avail 的来源，不读。 */
function preflightFromBlock(block: string): BackupPreflight | null {
  const m = [...block.matchAll(/\] Preflight: ([A-Z]+)\b([^\n]*)/g)].at(-1);
  if (!m || m[1] === "OK") return null;
  const fields = m[2]!.replace(/\([^)]*\)/g, " ");
  const out: BackupPreflight = { verdict: m[1]! };
  for (const key of PREFLIGHT_KEYS) {
    const kv = fields.match(new RegExp(`(?:^|\\s)${key}=(\\d+)(?=\\s|$)`));
    if (kv) out[key] = Number(kv[1]);
  }
  if (out.required !== undefined && out.avail !== undefined && out.required > out.avail) out.shortBy = out.required - out.avail;
  return out;
}

export interface ActionSpec {
  /** 日志里的可读名 */
  label: string;
  /** 可执行文件（**绝对路径**，不经 shell）—— 不走 shell 是为了让子进程的父进程就是 node 本身，
   *  脚本那边靠"父进程是谁"判启动来源；插一层 `sh -c` 会把它变成 `sh`，字段就说不清了。 */
  file: string;
  args: string[];
  cwd: string;
  /** 脚本自己写的日志文件（有的话）：失败行点名它 —— 脚本内部各步的 stderr 都进了这份日志，Studio 这边接到的 stderr 往往是空的。 */
  logPath?: () => string;
  /**
   * 从那份日志的尾部认出**某一个子进程那一次运行**的终局（没有终局行 ⇒ null）。
   * 只有它能回答「不是本进程起的那个子进程最后怎么样了」：子进程活过 Studio 重启之后，退出码已经没有进程能收到了。
   */
  outcomeOf?: (logTail: string, childPid: number, startedAt: number) => ActionOutcome | null;
  /**
   * T315 · 起跑前把 `args[0]` 那份脚本快照到临时路径、以副本运行（`snapshotActionScript`）：bash 按字节偏移边读边跑，一次备份 20+ 分钟，
   * AI 席位随时在改这棵树 —— 10-15 00:22 T312 改了 backup-projects.sh，旧偏移落进注释行中间，`line 830: DA-granted: command not found`
   * exit 127：归档早已校验 OK，run 却记 failed、推了 owner 告警。只给 bash 脚本；node 入口（code-stats）靠相对 import，不能搬。
   */
  snapshotScript?: true;
}

/** 脚本的运行标识里的起跑秒数与 Studio 记的起跑时刻之间允许的偏差（同一个 pid 号的陈年运行靠它排除）。 */
const RUN_ID_CLOCK_SLACK_MS = 60_000;

/** 备份脚本每一次运行恰写一条终局行：`Backup finished: run=<起跑秒>-<脚本 pid> result=ok|failed exit=<退出码> … elapsed=<秒>s`。 */
function backupOutcomeFromLog(logTail: string, childPid: number, startedAt: number): ActionOutcome | null {
  let found: ActionOutcome | null = null;
  for (const m of logTail.matchAll(/Backup finished: run=(\d+)-(\d+) result=(ok|failed) exit=(\d+)(?:[^\n]*? elapsed=(\d+)s)?/g)) {
    if (Number(m[2]) !== childPid) continue;
    if (Number(m[1]) * 1000 < startedAt - RUN_ID_CLOCK_SLACK_MS) continue;
    found = { ok: m[3] === "ok", exitCode: Number(m[4]), ...(m[5] ? { ms: Number(m[5]) * 1000 } : {}) };
  }
  if (!found) return null;
  const summary = backupStagesFromLog(logTail, childPid, startedAt);
  const failure = found.ok ? null : backupFailureFromLog(logTail, childPid, startedAt);
  return { ...found, ...(summary ? { summary } : {}), ...(failure ? { failure } : {}) };
}

/** 失败原因的上限（与 stderr 尾巴同一口径）。 */
const FAILURE_REASON_CHARS = 200;

/**
 * T312 ① · 备份脚本这一次运行（run id = 起跑秒 + 脚本 pid）为什么失败：
 * - `on_error` 写的机读行 `Backup failure: run=<id> line=… exit=… archive_verified=yes|no reason=<失败那一步 stderr 的最后一行>`；
 * - 没有它（preflight 拒绝 / 校验失败这类显式 `exit` 的路径不经 `on_error`）⇒ 这一次运行里最后一条 `FATAL: …`。
 * `archiveVerified` 另看这一次运行里有没有 `Verified: archive OK`。空间闸拒绝 ⇒ 另带 `preflight`（`preflightFromBlock`）。
 * 没有终局行 ⇒ null（不是这一次 / 还没结束）。
 * 从前 `cron action failed` 只有 stderr 尾巴可带，可脚本把 python 段的 stderr 全写进了自己的日志 ⇒ 原因一格都没有。
 */
export function backupFailureFromLog(logTail: string, childPid: number, startedAt: number): ActionFailure | null {
  const sameRun = (sec: string, pid: string) => Number(pid) === childPid && Number(sec) * 1000 >= startedAt - RUN_ID_CLOCK_SLACK_MS;
  let end = -1;
  for (const m of logTail.matchAll(/Backup finished: run=(\d+)-(\d+) /g)) if (sameRun(m[1]!, m[2]!)) end = m.index!;
  if (end < 0) return null;
  let begin = 0;
  for (const m of logTail.slice(0, end).matchAll(/Backup started \(run=(\d+)-(\d+) /g)) if (sameRun(m[1]!, m[2]!)) begin = m.index!;
  const block = logTail.slice(begin, end);
  let reason: string | undefined;
  let verifiedMark: boolean | null = null;
  for (const m of block.matchAll(/Backup failure: run=(\d+)-(\d+) [^\n]*?archive_verified=(yes|no) reason=([^\n]*)/g)) {
    if (!sameRun(m[1]!, m[2]!)) continue;
    verifiedMark = m[3] === "yes";
    reason = m[4]!.trim() === "none" ? undefined : m[4]!.trim();
  }
  if (reason === undefined && verifiedMark === null) {
    const fatal = [...block.matchAll(/\] FATAL: ([^\n]*)/g)].at(-1);
    if (fatal) reason = fatal[1]!.trim();
  }
  const archiveVerified = verifiedMark ?? /\] Verified: archive OK/.test(block);
  const clean = reason ? [...redactSecrets(reason)].slice(0, FAILURE_REASON_CHARS).join("") : "";
  const preflight = preflightFromBlock(block);
  return { ...(clean ? { reason: clean } : {}), archiveVerified, ...(preflight ? { preflight } : {}) };
}

/** `Backup stages:` 的键（秒的那几格读回成毫秒）→ `summary` 的键。 */
const BACKUP_STAGE_KEYS: Readonly<Record<string, string>> = {
  zip_s: "zipMs", verify_s: "verifyMs", cleanup_s: "cleanupMs", evict_s: "evictMs",
  evict_attempts: "evictAttempts", evict_pending: "evictPending", sweep_s: "sweepMs", sweep_evicted: "sweepEvicted", sweep_pending: "sweepPending",
  entries: "entries", archive_bytes: "archiveBytes", peak_local_use: "peakLocalUse",
};

/**
 * T311 ③ · 备份脚本成功路径的机读分段：`Backup stages: run=<起跑秒>-<脚本 pid> zip_s=… verify_s=… cleanup_s=… evict_s=… evict_attempts=…
 * evict_pending=… sweep_s=… sweep_evicted=… sweep_pending=… entries=… archive_bytes=… peak_local_use=…`（scripts/backup-projects.sh）。
 * 按 run id 认这一次运行（与终局行同一套 pid + 起跑秒判据）。T317：evict 到点未完成不算失败，`evictPending:1` + `sweep*` 说的是今天那一份
 * 没收掉、补收了几份旧的、还剩几份。
 */
export function backupStagesFromLog(logTail: string, childPid: number, startedAt: number): Record<string, number> | null {
  let found: Record<string, number> | null = null;
  for (const m of logTail.matchAll(/Backup stages: run=(\d+)-(\d+) ([^\n]*)/g)) {
    if (Number(m[2]) !== childPid) continue;
    if (Number(m[1]) * 1000 < startedAt - RUN_ID_CLOCK_SLACK_MS) continue;
    const summary: Record<string, number> = {};
    for (const kv of m[3]!.matchAll(/(\w+)=(\d+)/g)) {
      const key = BACKUP_STAGE_KEYS[kv[1]!];
      if (key) summary[key] = kv[1]!.endsWith("_s") ? Number(kv[2]) * 1000 : Number(kv[2]);
    }
    found = summary;
  }
  return found;
}

// 池化注入缝（archive/UPGRADE-POOL.md W1）：备份动作属平台侧运维，脚本根随宿主而定 ——
// env 可覆盖，未设时取**装机根**（`installRepoRoot()`，与 cfg.repoRoot 同一条推导）。
// T256：这里原先写死母舰那条 macOS 绝对路径。母舰上它碰巧等于装机根，所以没人看见；
// 租户 Space 上 `STUDIO_CRON_ACTIONS_ROOT` 并没有被开通脚本写进 env（实测 pioneer 就没有），
// 于是这张表指向一条 Linux 上根本不存在的 macOS 路径 —— 一旦有人在 UI 上启用那条「每日备份」，
// 子进程连 cwd 都进不去。缺省值随装机位置走之后，母舰行为逐字节不变，租户至少报的是自己的真路径。
const ROOT = process.env["STUDIO_CRON_ACTIONS_ROOT"]?.trim() || installRepoRoot();
// 冒烟注入缝：**只有 mock 引擎的隔离实例**（`STUDIO_ENGINE=mock`）才认 `STUDIO_CRON_BACKUP_SCRIPT_FOR_SMOKE` —— 「动作在飞时被重启打断」
// 那条链路要起一个真子进程、再起第二个进程接管它，不许为此跑一次真备份。生产引擎下这个变量不读：把动作指到任意脚本的权力不出夹具。
const BACKUP_SCRIPT = (process.env["STUDIO_ENGINE"] === "mock" && process.env["STUDIO_CRON_BACKUP_SCRIPT_FOR_SMOKE"]?.trim()) || `${ROOT}/scripts/backup-projects.sh`;

/** 采集脚本每一次运行恰写一条终局行：`Code stats finished: run=<起跑秒>-<脚本 pid> result=ok|failed exit=<退出码> elapsed=<秒>s`（与备份同形）。 */
function codeStatsOutcomeFromLog(logTail: string, childPid: number, startedAt: number): ActionOutcome | null {
  let found: ActionOutcome | null = null;
  for (const m of logTail.matchAll(/Code stats finished: run=(\d+)-(\d+) result=(ok|failed) exit=(\d+) elapsed=(\d+)s/g)) {
    if (Number(m[2]) !== childPid) continue;
    if (Number(m[1]) * 1000 < startedAt - RUN_ID_CLOCK_SLACK_MS) continue;
    found = { ok: m[3] === "ok", exitCode: Number(m[4]), ms: Number(m[5]) * 1000 };
  }
  return found;
}

/** 2026-10-12 · 主页「代码 · Tokens」数据（scripts/code-stats/collect.mjs）的输出目录：Studio 数据目录下，`CodeStatsPublisher` 从这里读。 */
export const CODE_STATS_DIR = join(studioDataDir(), "code-stats");
export const CODE_STATS_FILE = join(CODE_STATS_DIR, "code-stats.json");

/** 动作名 → 真正要跑的东西。**新增动作必须在这里显式登记**，库里写别的名字一律无效。 */
export const ACTIONS: Record<CronAction, ActionSpec> = {
  backup: {
    label: "backup-projects",
    file: "/bin/bash",
    args: [BACKUP_SCRIPT],
    cwd: ROOT,
    // 用的时候才算：脚本认 `BACKUP_LOG_FILE`，缺省落在脚本旁边
    logPath: () => process.env["BACKUP_LOG_FILE"]?.trim() || `${ROOT}/scripts/backup-projects.log`,
    outcomeOf: backupOutcomeFromLog,
    snapshotScript: true,
  },
  // 2026-10-12 · 只读采集（主仓库 git 历史 + 本机 Claude / Codex 会话记录，约 1 分钟、峰值约 0.5 GB）→ CODE_STATS_FILE；推送是 CodeStatsPublisher 的事。
  // 直接起 node（不经 shell），子进程的 pid 就是脚本自己的 pid，终局行里的 pid 对得上。
  "code-stats": {
    label: "code-stats",
    file: process.execPath,
    args: [`${ROOT}/scripts/code-stats/collect.mjs`, "--repo", ROOT, "--out", CODE_STATS_FILE, "--ledger", join(CODE_STATS_DIR, "token-ledger.json"), "--log", join(CODE_STATS_DIR, "collect.log")],
    cwd: ROOT,
    logPath: () => join(CODE_STATS_DIR, "collect.log"),
    outcomeOf: codeStatsOutcomeFromLog,
  },
};

/** 动作名是不是我们认识的（库里可能有脏值 / 老版本写入的名字）。 */
export function isKnownAction(name: string | null | undefined): name is CronAction {
  return name === "backup" || name === "code-stats";
}

/** `cron action failed` 行里 stderr 尾巴的长度。 */
export const ACTION_STDERR_TAIL_CHARS = 200;
/** 读 stderr 临时文件的尾部窗口：比要留的 200 字符宽得多，抹凭据的规则才看得到整行。 */
const STDERR_READ_BYTES = 4096;
/** 读脚本日志找终局行的尾部窗口。 */
const SCRIPT_LOG_READ_BYTES = 64 * 1024;
/** 接管的子进程最多看管多久：到点还没等到它退出，就按「结果不明」收口（pid 号被别的长寿进程占了的那种情形不许把这条任务永久占住）。 */
const ADOPT_WATCH_MAX_MS = 6 * 60 * 60_000;
/** 开机时刻是拿 uptime 倒推的，两次读数之间有抖动。 */
const HOST_BOOT_SLACK_MS = 60_000;

/** 文件末尾最多 `maxBytes` 字节。`cut` = 文件比窗口长，窗口开头可能落在一行的中间。 */
function readFileTail(path: string, maxBytes: number): { text: string; cut: boolean } {
  let fd: number | null = null;
  try {
    fd = openSync(path, "r");
    const size = fstatSync(fd).size;
    const length = Math.min(size, maxBytes);
    if (length <= 0) return { text: "", cut: false };
    const buf = Buffer.alloc(length);
    readSync(fd, buf, 0, length, size - length);
    return { text: buf.toString("utf8"), cut: size > length };
  } catch {
    return { text: "", cut: false };
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        /* 关不掉也不影响结论 */
      }
    }
  }
}

/** Only the collector's final records describe its outcome. Older Git step records provide a reason only. */
function collectorEvidence(text: string): { ok?: boolean; reason?: string } | undefined {
  for (const line of text.split("\n").reverse()) {
    if (!line.startsWith("{")) continue;
    try {
      const row = JSON.parse(line);
      if (row.message === "Code stats written" && row.level === "info" && row.context?.outcome === "success") return { ok: true };
      let detail: unknown;
      if (row.message === "Collector failed" || row.message === "Git process failed to start") detail = row.context?.error;
      else if (row.message === "Git command failed") {
        const { stderr, target, exitCode, signal } = row.context ?? {};
        detail = stderr;
        if (typeof stderr !== "string" || !stderr.trim()) {
          const facts: string[] = [];
          if (typeof target === "string" && target.trim()) facts.push(target.trim());
          if (typeof signal === "string" && signal.trim()) facts.push(`signal ${signal.trim()}`);
          else if (Number.isSafeInteger(exitCode)) facts.push(`exit ${exitCode}`);
          detail = facts.join(": ");
        }
      }
      if (typeof detail !== "string" || !detail.trim()) continue;
      const firstLine = detail.trim().split(/[\r\n]/, 1)[0] ?? "";
      return {
        reason: [...redactSecrets(firstLine)].slice(0, FAILURE_REASON_CHARS).join(""),
        ...(row.message === "Collector failed" && row.level === "error" && row.context?.outcome === "failure" ? { ok: false } : {}),
      };
    } catch { /* Ignore incomplete records. */ }
  }
  return undefined;
}

/** Read each run's stderr once. Classify the evidence before deleting the temporary file. */
function readActionStderr(path: string | null | undefined, action: unknown) {
  const { text, cut } = path ? readFileTail(path, action === "code-stats" ? SCRIPT_LOG_READ_BYTES : STDERR_READ_BYTES) : { text: "", cut: false };
  const collector = action === "code-stats" ? collectorEvidence(text) : undefined;
  const flat = redactSecrets(cutTail(text, ACTION_STDERR_TAIL_CHARS * 4, cut)).replace(/\s+/g, " ").trim();
  return { collector, tail: [...flat].slice(-ACTION_STDERR_TAIL_CHARS).join("") };
}

function specLogPath(spec: ActionSpec | null): string | null {
  try {
    const p = spec?.logPath?.();
    return p && existsSync(p) ? p : null;
  } catch {
    return null;
  }
}

/** 失败行的证据位：stderr 尾巴（非空才带）+ 脚本自己的日志路径（文件在才带）+ T312 ① 脚本日志里认出的原因与「归档已校验」+ 空间闸的判定。 */
function failureEvidence(
  action: string | null | undefined,
  stderrTail: string | undefined,
  failure?: ActionFailure | null,
): { stderrTail?: string; logPath?: string; reason?: string; archiveVerified?: boolean; preflight?: BackupPreflight } {
  const logPath = specLogPath(isKnownAction(action) ? ACTIONS[action] : null);
  return {
    ...(stderrTail ? { stderrTail } : {}),
    ...(logPath ? { logPath } : {}),
    ...(failure?.reason ? { reason: failure.reason } : {}),
    ...(failure?.archiveVerified !== undefined ? { archiveVerified: failure.archiveVerified } : {}),
    ...(failure?.preflight ? { preflight: failure.preflight } : {}),
  };
}

function outcomeFromScriptLog(spec: ActionSpec, childPid: number, startedAt: number): ActionOutcome | null {
  const logPath = specLogPath(spec);
  if (!logPath || !spec.outcomeOf) return null;
  try {
    return spec.outcomeOf(readFileTail(logPath, SCRIPT_LOG_READ_BYTES).text, childPid, startedAt);
  } catch {
    return null;
  }
}

/**
 * 一个不是本进程起的子进程此刻还在不在跑。三条判据：
 *  - 它起跑之后机器没重启过（重启过 ⇒ 那个 pid 号不可能还是它）；
 *  - 信号 0 送得到（同一个 uid 下的活进程）；
 *  - Linux 上再对一下 `/proc/<pid>/cmdline` 里有没有这条动作的脚本路径 —— pid 号被别的进程复用时在这里分开。
 *    macOS 没有 /proc，只能信前两条（看管另有 `ADOPT_WATCH_MAX_MS` 上限兜底）。
 */
function childStillRunning(childPid: number, startedAt: number, spec: ActionSpec): boolean {
  if (startedAt < hostBootAt() - HOST_BOOT_SLACK_MS) return false;
  try {
    process.kill(childPid, 0);
  } catch {
    return false;
  }
  let cmdline: string;
  try {
    cmdline = readFileSync(`/proc/${childPid}/cmdline`, "utf8");
  } catch {
    return true;
  }
  // T315 · 脚本动作跑的是临时快照（`genkiai-cron-snapshot-…-<脚本名>`）：按脚本文件名对，原路径与快照都认
  const needle = spec.args[0]?.startsWith("/") ? basename(spec.args[0]) : spec.file;
  return cmdline.includes(needle);
}

/**
 * T315 · 脚本动作起跑前的快照：把 `args[0]`（绝对路径的脚本）复制到临时目录（0700、独占创建），返回改指向副本的 spec。
 * 拷不动（没空间 / 没权限）⇒ 照跑原件、`err` 带原因（fired 行写明），不让一次备份因为快照失败而不跑。
 * 副本名带原脚本文件名：接管判定（`childStillRunning`）按文件名对 cmdline。
 */
export function snapshotActionScript(spec: ActionSpec, now: number = Date.now()): { spec: ActionSpec; snapshot: string | null; err?: string } {
  const script = spec.snapshotScript && spec.args[0]?.startsWith("/") ? spec.args[0] : null;
  if (!script) return { spec, snapshot: null };
  const copy = join(tmpdir(), `genkiai-cron-snapshot-${now.toString(36)}-${randomBytes(4).toString("hex")}-${basename(script)}`);
  try {
    copyFileSync(script, copy, fsConstants.COPYFILE_EXCL);
    chmodSync(copy, 0o700);
  } catch (e) {
    removeTempFile(copy);
    return { spec, snapshot: null, err: String(e) };
  }
  return { spec: { ...spec, args: [copy, ...spec.args.slice(1)] }, snapshot: copy };
}

/** T315 · 快照用完即删（收口 / 接管的子进程收口 / 记录作废）；删不掉不算事。 */
function removeTempFile(path: string | null | undefined): void {
  if (!path) return;
  try {
    rmSync(path, { force: true });
  } catch {
    /* 临时文件删不掉不算事 */
  }
}

/**
 * 子进程是不是被信号打死的：node 报了 signal，或退出码 > 128（脚本自己接住信号后按 128+n 退出，备份脚本就是这样）。
 * 被重启的那一波信号一起打死的子进程算「被重启打断」，自己失败的不算。
 */
export function killedBySignal(exitCode: number | null, signal: string | null): boolean {
  return signal !== null || (exitCode !== null && exitCode > 128);
}

/** 一发在途的动作：本进程起的子进程，或重启后接管的、上一个进程起的子进程。 */
interface ActionFlight {
  jobId: string;
  projectId: string;
  title: string;
  action: CronAction;
  startedAt: number;
  childPid: number | null;
  stderrPath: string | null;
  /** T315 · 脚本的临时快照（没快照 / 不是脚本动作 ⇒ null）：收口时删。 */
  scriptSnapshot: string | null;
  /** 接管来的（不是本进程的子进程，收不到它的退出事件）：从哪一刻开始看管。 */
  adoptedAt: number | null;
  /** 关停已经把这一发记成被打断。 */
  interrupted: boolean;
}

/** jobId → 在途的那一发。同一条任务至多一发：上一发没收口，新到点的那一发不起第二个子进程。 */
const inFlight = new Map<string, ActionFlight>();
let runLedger: CronRunLedger | null = null;

/** 把在途账本接进来（studio.ts 装配时调一次）；不接 = 动作照跑，只是被重启打断时不留痕。 */
export function bindCronRunLedger(ledger: CronRunLedger | null): void {
  runLedger = ledger;
}

/** 这条任务的动作此刻在不在跑（含接管来的子进程）。 */
export function cronActionInFlight(jobId: string): boolean {
  return inFlight.has(jobId);
}

function trackFlight(job: CronJob, action: CronAction, scriptSnapshot: string | null = null): RunSpecHooks {
  const flight: ActionFlight = {
    jobId: job.id,
    projectId: job.projectId,
    title: job.title,
    action,
    startedAt: Date.now(),
    childPid: null,
    stderrPath: null,
    scriptSnapshot,
    adoptedAt: null,
    interrupted: false,
  };
  inFlight.set(job.id, flight);
  runLedger?.begin(
    { jobId: job.id, projectId: job.projectId, title: job.title, createdBy: job.createdBy, kind: "action", startedAt: flight.startedAt, action, ...(scriptSnapshot ? { scriptSnapshot } : {}) },
    job.lastRunAt ?? flight.startedAt,
  );
  return {
    onSpawn: (childPid, stderrPath) => {
      flight.childPid = childPid;
      flight.stderrPath = stderrPath;
      runLedger?.patch(job.id, { ...(childPid !== null ? { childPid } : {}), ...(stderrPath ? { stderrPath } : {}) });
    },
    onSettle: (result) => {
      if (inFlight.get(job.id) === flight) inFlight.delete(job.id);
      // T315 · 子进程已收口 ⇒ 快照用完即删（被重启打断而子进程还活着的那一支不走这里：由接管的进程在它收口时删）
      removeTempFile(flight.scriptSnapshot);
      // 关停已经把它记成被打断、而子进程随后被信号打死（跟着同一波重启信号）⇒ 记录留给下一个进程处置，并记下它已经收口
      // （下一个进程不必再去找这个子进程）。别的收口 —— 跑成了，或它自己失败了 —— 一律摘掉：那不是被重启打断的。
      const cut = flight.interrupted && !result.ok && killedBySignal(result.code, result.signal) ? runLedger?.get(job.id)?.interrupted : undefined;
      if (cut) runLedger?.patch(job.id, { interrupted: { ...cut, childExit: { exitCode: result.code, signal: result.signal } } });
      else runLedger?.end(job.id);
    },
  };
}

/**
 * 关停时还在跑的**一个内建动作**。它不是一轮（没有席位、没有 turnId），所以不混进 `unfinishedTurns`，
 * 在 `shutdown complete` 上单独一张清单 `unfinishedActions`。
 */
export interface UnfinishedAction {
  jobId: string;
  projectId: string;
  action: string;
  /** 子进程 pid；还没起来（或起失败）时为 null。 */
  childPid: number | null;
}

/**
 * 关停受理时调一次（在任何 shutdown task 之前，与四席的 `shutdownWorkload()` 同一时刻）：每一发在途的动作写一行
 * `cron action interrupted`、在账本上标记，返回的清单进 `shutdown complete` 的 `unfinishedActions`。
 *
 * **不杀子进程**（`childKilled:false`）：Studio 自己重启时只给自己发信号，子进程不在被杀之列、会接着跑完 ——
 * 一次备份二十多分钟，杀了重来是白扔。新进程启动时按 pid 找到它就接管（`recoverCronAction`），找不到才谈重跑。
 */
export function interruptCronActions(): UnfinishedAction[] {
  const now = Date.now();
  const unfinishedActions: UnfinishedAction[] = [];
  for (const flight of inFlight.values()) {
    if (flight.interrupted) continue;
    flight.interrupted = true;
    const ms = now - flight.startedAt;
    runLedger?.patch(flight.jobId, { interrupted: { at: now, ms, childKilled: false } });
    log.info("cron action interrupted", {
      jobId: flight.jobId,
      title: flight.title,
      action: flight.action,
      ms,
      childPid: flight.childPid,
      childKilled: false,
      ...(flight.adoptedAt !== null ? { adopted: true } : {}),
    });
    unfinishedActions.push({ jobId: flight.jobId, projectId: flight.projectId, action: flight.action, childPid: flight.childPid });
  }
  return unfinishedActions;
}

/** 一个没有父进程可以替它收口的子进程（上一个 Studio 进程起的）的收口行：与正常收口同名的两行，多一位 `orphan` 说明来历。 */
function settleOrphan(
  run: { jobId: string; title: string; action: string; startedAt: number; stderrPath?: string | null; scriptSnapshot?: string | null },
  outcome: ActionOutcome | null,
  orphan: "adopted" | "finished_while_down",
  observedAt = Date.now(),
): LeftoverActionState {
  const { collector, tail } = readActionStderr(run.stderrPath, run.action);
  const ok = outcome?.ok ?? collector?.ok;
  const exitCode = outcome?.exitCode ?? null;
  if (ok === undefined) {
    if (orphan === "adopted" || collector?.reason) {
      const evidence = run.action === "backup" ? failureEvidence(run.action, tail) : { reason: collector?.reason };
      log.warn("interrupted action has no terminal evidence", {
        jobId: run.jobId, action: run.action, orphan, outcome: "unknown", exitCode, ...evidence,
        ...(orphan === "adopted" ? { observedElapsedMs: Math.max(0, observedAt - run.startedAt) } : {}),
      });
    }
  } else {
    const ms = outcome?.ms ?? (orphan === "adopted" ? Date.now() - run.startedAt : null);
    const failure = outcome?.failure ?? (run.action === "code-stats" ? { reason: collector?.reason ?? `collector exit ${exitCode ?? "unknown"}` } : undefined);
    const logPath = specLogPath(isKnownAction(run.action) ? ACTIONS[run.action] : null);
    log.info("cron action finished", { jobId: run.jobId, action: run.action, ok, exitCode, signal: null, ms, orphan, ...(logPath ? { logPath } : {}), ...(outcome?.summary ? { summary: outcome.summary } : {}) });
    if (!ok) log.warn("cron action failed", { jobId: run.jobId, title: run.title, action: run.action, exitCode, signal: null, ms, orphan, ...failureEvidence(run.action, tail, failure) });
  }
  removeTempFile(run.stderrPath);
  removeTempFile(run.scriptSnapshot);
  return ok === undefined ? { state: "gone" } : { state: "completed", ok, exitCode, killed: !ok && killedBySignal(exitCode, null) };
}

/** 上一个进程留下的一条动作记录现在是什么状况。 */
export type LeftoverActionState =
  /** 子进程还在跑：已接管（占着这条任务的在途位，不会被起第二个），退出时由 `pollAdoptedCronActions` 收口。 */
  | { state: "adopted"; childPid: number }
  /** 子进程在 Studio 不在的那段时间里收口了（有匹配的终局行，或进程已退出且有本次采集器的终局记录）：收口行已补写。`killed` = 它是被信号打死的（算被重启打断）。 */
  | { state: "completed"; ok: boolean; exitCode: number | null; killed: boolean }
  /** 子进程不在了，也没有留下终局：这一发丢了。 */
  | { state: "gone" };

/**
 * 启动时对上一个进程留下的每条动作记录调一次。先问脚本自己的日志（终局行在 ⇒ 这一发已经跑完，哪怕那个 pid 号此刻
 * 又被别的进程占着），再问进程还在不在；子进程已退出时也核对采集器的终局记录，仍无终局才由调度器决定重跑或跳过。
 */
export function recoverCronAction(record: CronRunRecord): LeftoverActionState {
  const spec = isKnownAction(record.action) ? ACTIONS[record.action] : null;
  const childPid = record.childPid ?? null;
  // 上一个进程在关停窗口里亲眼看到它被信号打死、收口行也写过了 ⇒ 不必再找
  if (!spec || childPid === null || !isKnownAction(record.action) || record.interrupted?.childExit) {
    removeTempFile(record.stderrPath);
    removeTempFile(record.scriptSnapshot);
    return { state: "gone" };
  }
  const outcome = outcomeFromScriptLog(spec, childPid, record.startedAt);
  if (outcome || !childStillRunning(childPid, record.startedAt, spec)) {
    return settleOrphan({ ...record, action: record.action }, outcome, "finished_while_down");
  }
  inFlight.set(record.jobId, {
    jobId: record.jobId,
    projectId: record.projectId,
    title: record.title,
    action: record.action,
    startedAt: record.startedAt,
    childPid,
    stderrPath: record.stderrPath ?? null,
    scriptSnapshot: record.scriptSnapshot ?? null,
    adoptedAt: Date.now(),
    interrupted: false,
  });
  runLedger?.adopt(record);
  return { state: "adopted", childPid };
}

/**
 * 调度器每一轮扫描调一次：接管来的子进程退出了没有。退出了 ⇒ 补写收口行、摘掉在途位与账本记录。
 * 结果取自匹配的脚本终局行，或本次采集器的终局记录。未观察到退出码时记 `exitCode:null`。没有终局记录时保留诊断，结果记为未知，
 * 不重跑 —— 它是自己死的，不是被这次重启打断的。
 */
export function pollAdoptedCronActions(now = Date.now()): void {
  for (const flight of [...inFlight.values()]) {
    if (flight.adoptedAt === null || flight.childPid === null) continue;
    const spec = ACTIONS[flight.action];
    const outcome = outcomeFromScriptLog(spec, flight.childPid, flight.startedAt);
    if (!outcome && childStillRunning(flight.childPid, flight.startedAt, spec)) {
      if (now - flight.adoptedAt < ADOPT_WATCH_MAX_MS) continue;
      // The watch is bounded because the PID may have been reused. Its expiration proves no business outcome.
      log.warn("cron action adoption watch expired", { jobId: flight.jobId, action: flight.action, childPid: flight.childPid,
        outcome: "unknown", exitCode: null, watchMs: now - flight.adoptedAt });
      removeTempFile(flight.stderrPath);
      removeTempFile(flight.scriptSnapshot);
    } else {
      settleOrphan(flight, outcome, "adopted", now);
    }
    inFlight.delete(flight.jobId);
    runLedger?.end(flight.jobId);
  }
}

/**
 * 跑一个内建动作。
 *
 * **两条日志缺一不可**：`fired` 在起进程之前写，`finished` 在它收口时写、带真实退出码。
 * 只写一条的话，「跑了但失败」与「根本没触发」在日志里不可分 —— 那正是队列里
 * 「cron 执行零日志」和「备份静默失败无告警」共同的那个病族。
 *
 * 返回一个 Promise 只为**可测**（探针要等它收口再断言）；调度器那边是即发即忘的，
 * 拿不到也不影响 —— 结论都在日志里。
 */
export function runCronAction(job: CronJob): Promise<ActionResult> {
  // **闸要装在最内层**（grade pass #3 / R2）：只装在 `dispatchCronJob` 上的话，
  // 一个直接 `runCronAction(db.getCronJob(id)!)` 的「立即运行」入口就绕过去了。
  // 判据说的是"任何触发路径"—— 那就得是这条路的尽头也拦。
  if (!job.enabled) {
    log.warn("cron job is disabled — refusing to run its action", { jobId: job.id, action: String(job.action) });
    return Promise.resolve({ ok: false, code: null, signal: null, ms: 0 });
  }
  const action = job.action;
  if (!isKnownAction(action)) {
    log.warn("cron job has an unknown action — skipping", { jobId: job.id, action: String(action) });
    return Promise.resolve({ ok: false, code: null, signal: null, ms: 0 });
  }
  // 同一条任务的上一发还没收口（含重启后接管的那个子进程）⇒ 这一发不起第二个：两份同一个脚本并排跑只会互相踩。
  const running = inFlight.get(job.id);
  if (running) {
    log.warn("cron action dropped — the previous run of this job is still running", {
      jobId: job.id,
      action,
      childPid: running.childPid,
      runningForMs: Date.now() - running.startedAt,
      ...(running.adoptedAt !== null ? { adopted: true } : {}),
    });
    return Promise.resolve({ ok: false, code: null, signal: null, ms: 0, dropped: true });
  }
  const spec = ACTIONS[action];
  // T315 · 脚本动作先快照再起（副本路径进 fired 行；拷不动就照跑原件并写明原因）
  const snap = snapshotActionScript(spec);
  log.info("cron action fired", { jobId: job.id, title: job.title, projectId: job.projectId, action, target: spec.label, ...(spec.snapshotScript ? { scriptSnapshot: snap.snapshot } : {}), ...(snap.err ? { snapshotErr: snap.err } : {}) });
  // **只有这里才注入来源标记**（grade pass #3 / R5）：放在 `runSpec` 里的话，
  // 任何 node 诊断脚本 `runSpec(ACTIONS.backup, …)` 都会让脚本写下 started-by=cron ——
  // 那个字段就又变回"谁调都算调度器"。**返回它的 Promise**（不是 void 掉再造一个）：
  // 调用方必须拿得到真实退出码（R1）。
  // 标记里带上**分派器自己的 pid**（grade pass #7 / R5）：只比"父进程 comm 是 node"的话，
  // Studio 一旦设了 `process.title`（pm2 场景常见）comm 就不再是 node，生产会退回写 interactive，
  // 而冒烟自己的父进程是裸 node、照样绿。pid 对账与名字无关，别人也伪造不了（他不是那个父进程）。
  return runSpec(snap.spec, { jobId: job.id, action }, {
    GENKIAI_CRON_ACTION: action,
    GENKIAI_CRON_PPID: String(process.pid),
    // T315 · 以快照运行时脚本的 `$0` 在临时目录：仓库里的位置另行交给它（backup-projects.sh 的 SCRIPT_HOME）
    ...(snap.snapshot ? { GENKIAI_CRON_SCRIPT_DIR: dirname(spec.args[0]!) } : {}),
  }, trackFlight(job, action, snap.snapshot));
}

export interface ActionResult {
  ok: boolean;
  code: number | null;
  signal: string | null;
  ms: number;
  /** 子进程 stderr 的最后 200 字符（已抹凭据；空的不带）。 */
  stderrTail?: string;
  /** 这一发根本没起：同一条任务的上一发还在跑。不是一次失败，调用方不记 `cron action failed`。 */
  dropped?: true;
  /** T312 ① · 脚本日志里认出的失败原因（只有失败、且脚本按 run id 写了的才有） */
  failure?: ActionFailure;
}

/** `runSpec` 的两个观察点（只有 `runCronAction` 传：在途位与账本靠它们跟着子进程走）。 */
export interface RunSpecHooks {
  /** 子进程起来了：它的 pid 与 stderr 落的临时文件。 */
  onSpawn?: (childPid: number | null, stderrPath: string | null) => void;
  /** 收口（`cron action finished` 落行之后、Promise 兑现之前）。 */
  onSettle?: (result: ActionResult) => void;
}

/**
 * 真正起进程的那一段，**与"哪个动作"解耦**：冒烟测试拿自己的 spec 调它，
 * 就能验"退出码真的被拿到了"而不必去跑一次 20GB 的真备份。
 */
export function runSpec(
  spec: ActionSpec,
  tag: Record<string, unknown>,
  /** 额外注入子进程的环境变量。**来源标记只能由 `runCronAction` 传**（见那里的注释）。 */
  extraEnv?: Record<string, string>,
  hooks?: RunSpecHooks,
): Promise<ActionResult> {
  const startedAt = Date.now();
  return new Promise((resolve) => {
    let settled = false;
    let stderrPath: string | null = null;
    let childPid: number | null = null;
    const done = (ok: boolean, code: number | null, signal: string | null, err?: string): void => {
      if (settled) return;
      settled = true;
      const ms = Date.now() - startedAt;
      const { collector, tail: stderrTail } = readActionStderr(stderrPath, tag.action);
      const result: ActionResult = { ok, code, signal, ms, ...(stderrTail ? { stderrTail } : {}) };
      // T311 ③ · 成功行同样点名脚本日志；脚本按 run id 写了分段的（备份）读回成 summary —— 子进程 stdout 是 ignore，分段只在脚本日志里
      const logPath = specLogPath(spec);
      const fromLog = childPid !== null ? outcomeFromScriptLog(spec, childPid, startedAt) : null;
      const summary = fromLog?.summary;
      const failure = fromLog?.failure ?? (tag.action === "code-stats"
        ? { reason: collector?.reason ?? [...redactSecrets(err ?? `collector exit ${signal ?? code ?? "unknown"}`)].slice(0, FAILURE_REASON_CHARS).join("") }
        : undefined);
      if (!ok && failure) result.failure = failure;
      log.info("cron action finished", { ...tag, ok, exitCode: code, signal, ms, ...(logPath ? { logPath } : {}), ...(summary ? { summary } : {}), ...(err ? { err } : {}) });
      hooks?.onSettle?.(result);
      removeTempFile(stderrPath);
      resolve(result);
    };
    // 要跑的东西不在就当场收口 —— 否则 spawn 的 ENOENT 只会变成一个没人看的 error 事件，
    // 而日志上是一次"触发了"。
    // **只有首参看起来是绝对路径时才把它当脚本查**：`bash -c '…'` 的首参是 `-c`，
    // 拿它去 existsSync 会把每一次这种调用都判成"文件不存在"（冒烟当场抓到）。
    const script = spec.args[0]?.startsWith("/") ? spec.args[0] : null;
    for (const target of [spec.file, script]) {
      if (target && !existsSync(target)) {
        done(false, null, null, `not found: ${target}`);
        return;
      }
    }
    // stderr 落**文件**而不是管道：子进程可能比 Studio 活得久（Studio 重启只杀自己），管道的读端一没，
    // 它下一次往 stderr 写就会被 SIGPIPE 打死。文件开不出来就退回从前的 ignore —— 少一条证据，不少一次运行。
    let stderrFd: number | null = null;
    try {
      stderrPath = join(tmpdir(), `genkiai-cron-stderr-${process.pid}-${startedAt.toString(36)}-${randomBytes(4).toString("hex")}.log`);
      stderrFd = openSync(stderrPath, "wx", 0o600);
    } catch {
      stderrPath = null;
      stderrFd = null;
    }
    let child;
    try {
      child = spawn(spec.file, spec.args, {
        cwd: spec.cwd,
        stdio: ["ignore", "ignore", stderrFd ?? "ignore"],
        detached: false,
        env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
      });
    } catch (e) {
      done(false, null, null, String(e));
      return;
    } finally {
      // 子进程手里有它自己的那份描述符了；Studio 这份不留
      if (stderrFd !== null) {
        try {
          closeSync(stderrFd);
        } catch {
          /* 关不掉不影响子进程 */
        }
      }
    }
    childPid = child.pid ?? null;
    hooks?.onSpawn?.(child.pid ?? null, stderrPath);
    child.on("error", (e) => done(false, null, null, String(e)));
    child.on("close", (code, signal) => done(code === 0, code, signal));
  });
}

/**
 * 调度器到点时的**分叉**（grade pass #1 / R1）。
 *
 * 原来这段 if 写在 `main.ts` 的 `fire` 闭包里 —— 冒烟只能拿自己手写的一份**复制品**去测，
 * 于是「把 main.ts 里的分支删掉」这个改动**不会让任何测试变红**：测的是复制品，不是接线。
 * 抽成函数之后冒烟调的就是生产那一份。
 */
export function dispatchCronJob(
  job: CronJob,
  firePrompt: (job: CronJob) => CronFireOutcome | void,
  /** 只为可测：冒烟传自己的 runner，否则测一次分叉就会真的起一次 20GB 备份（实测踩过）。 */
  run: (job: CronJob) => unknown = runCronAction,
): unknown {
  // **停用是触发链路上的性质，不是 due 查询的专利**（grade pass #2 / R2）。
  // 判据说的是"任何触发路径"—— 将来加一个「立即运行」的入口、或者谁直接调这个分叉，
  // 都不该能把一条停用的任务跑起来。SQL 那道过滤只管定时那条路。
  if (!job.enabled) {
    log.warn("cron job is disabled — refusing to run it", { jobId: job.id, action: String(job.action ?? "prompt") });
    return;
  }
  if (isKnownAction(job.action)) {
    // **把 Promise 交回去，不要 void 掉**（grade pass #4 / R1）：调用方（生产是即发即忘，
    // 测试是 await）必须**能**拿到真实退出码。丢掉它之后"跑了没跑成"就只剩日志一条路，
    // 而默认 runner 本身也就没人能测 —— 它可以悄悄漂成不注入来源标记、或不回传退出码。
    return run(job);
  }
  return firePrompt(job); // AUDIT 3de86202 #3 · prompt 型任务把席位的 CronFireOutcome 交回去（调度器按它记 outcome）
}

/**
 * 调度器到点时真正调的那一个（grade pass #5 / R1）。
 *
 * `dispatchCronJob` 把 Promise 交回来了，但 `main.ts` 之前是 `void` 掉它 ——
 * **调用方仍然没有拿到退出码**，判据要的正是这一步。这里把它接住：
 * 非零退出时在**调度器这一层**留一条失败日志（点名 jobId 与真实退出码），
 * 而不是只靠 runner 内部那条 `cron action finished`。
 */
export function fireCronJob(job: CronJob, firePrompt: (job: CronJob) => CronFireOutcome | void): CronFireOutcome | undefined {
  const r = dispatchCronJob(job, firePrompt);
  if (r instanceof Promise) {
    void r.then((res: ActionResult) => {
      // `dropped` = 上一发还在跑、这一发没起（那一行 WARN 已经说了）—— 不是一次失败
      if (!res.ok && !res.dropped) {
        // 只有退出码的失败行答不出「为什么」：带上 stderr 尾巴，以及脚本自己的日志在哪（各步的报错都在那份日志里）
        log.warn("cron action failed", {
          jobId: job.id,
          title: job.title,
          action: String(job.action),
          exitCode: res.code,
          signal: res.signal,
          ms: res.ms,
          ...failureEvidence(job.action, res.stderrTail, res.failure),
        });
      }
    });
    return undefined;
  }
  return typeof r === "string" ? (r as CronFireOutcome) : undefined;
}

/** 备份任务的固定 id —— 固定值让"确保它存在"这件事天然幂等。 */
export const BACKUP_CRON_JOB_ID = "cron-backup-genkiai-main";
const BACKUP_PROJECT_ID = "genkiai-main";

/**
 * 确保「每日备份」这条 cron 任务存在，且**建出来就是停用的**。
 *
 * 停用是 Ethan 2026-08-04 的拍板：磁盘空间问题没解决之前不许真跑。
 * **它不会自己启用**——启用是人在 UI 上点一下的事。
 *
 * 幂等：已经有这条 id 就什么都不做（**不覆盖 enabled**，否则人手动启用之后
 * 一次重启就被打回停用，那是最难查的一类"我明明开过"）。
 */
export function ensureBackupCronJob(db: StudioDb): void {
  if (db.getCronJob(BACKUP_CRON_JOB_ID)) return;
  const now = Date.now();
  const schedule = { kind: "daily", hour: 0, minute: 0 } as const;
  const job: CronJob = {
    id: BACKUP_CRON_JOB_ID,
    projectId: BACKUP_PROJECT_ID,
    title: "每日备份 00:00（停用中：磁盘空间未解决）",
    prompt: "内建动作 backup —— 执行 scripts/backup-projects.sh。此条不发 Chat 提示词。",
    action: "backup",
    schedule,
    enabled: false,
    createdBy: "system",
    createdByName: "system",
    createdAt: now,
    updatedAt: now,
    nextRunAt: nextCronRun(schedule, now),
  };
  db.insertCronJob(job);
  log.info("seeded the daily backup cron job (disabled)", { jobId: job.id, projectId: job.projectId });
}

/** 主页数据采集任务的固定 id（与备份同理：固定值让"确保它存在"天然幂等）。 */
export const CODE_STATS_CRON_JOB_ID = "cron-code-stats-genkiai-main";

/**
 * 2026-10-12 · 确保「主页数据采集」这条 cron 任务存在（每天 06:20 Asia/Tokyo），**建出来就是启用的**：它只读、约 1 分钟，
 * 而主页上的数据靠它每天更新（genkiai-lineflow 并入主仓库，替掉那个项目的 pm2 定时任务）。
 * 只在母舰调（studio.ts：有 relayAdmin、数据目录是生产那个）。幂等，**不覆盖 enabled**：人在 UI 上停掉之后重启不会被打回启用。
 */
export function ensureCodeStatsCronJob(db: StudioDb): void {
  if (db.getCronJob(CODE_STATS_CRON_JOB_ID)) return;
  const now = Date.now();
  const schedule = { kind: "daily", hour: 6, minute: 20 } as const;
  const job: CronJob = {
    id: CODE_STATS_CRON_JOB_ID,
    projectId: BACKUP_PROJECT_ID,
    title: "主页数据采集 06:20（提交 / 改动行数 / tokens）",
    prompt: "内建动作 code-stats —— 执行 scripts/code-stats/collect.mjs，写 client/server/data/code-stats/code-stats.json，Studio 再推给 rsi.am 主页。此条不发 Chat 提示词。",
    action: "code-stats",
    schedule,
    enabled: true,
    createdBy: "system",
    createdByName: "system",
    createdAt: now,
    updatedAt: now,
    nextRunAt: nextCronRun(schedule, now),
  };
  db.insertCronJob(job);
  log.info("seeded the daily code-stats cron job", { jobId: job.id, projectId: job.projectId });
}
