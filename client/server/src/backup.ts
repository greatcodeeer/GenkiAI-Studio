/**
 * T157 · 备份层在 Studio 进程里的那一面：**清单读取 + 触发一班**。形态两种、入口一个（4-5）：
 *
 * - 租户机（同机形态，`hostLayout`）：班次是产物里的 `client/scripts/host/genkiai-backup.sh`（cron 以 genkiai-svc 跑它）；清单是脚本写的
 *   `manifest.json`（数据卷的保险库里，主机丢了清单还在），云侧层 = 该 Space 数据卷的 EBS 快照（DLM 每日、留 14 天），
 *   靠 `aws ec2 describe-snapshots --filters Name=volume-id` 查最近一份 completed 的，查不到（无权限 / 没 aws / 没卷 id）如实 null。
 * - 控制机槽位（拆分形态，`STUDIO_AGENT_MACHINE` 不是 local）：班次是 `client/scripts/host/control/slot-backup.sh <space>`
 *   （cron 以 `--all` 逐槽位跑；控制面的存储 = studio.db + 保险库清单 vault.ts + 槽位 studio.env）；清单 = 脚本 `--list` 读备份目录
 *   （只有 integrity 合格才会被登记成正式 tgz，所以目录里的每一份都是 ok 的）；云侧层不在这里查（工作机数据卷的快照仍由 relay / DLM 做）。
 *
 * 「立即备份」（`POST /api/backup/run`）与自更新切换前的回退快照（host-update-wiring 的 `snapshot` = `run("pre-update")`）都只是
 * **以同一个进程身份调同一份脚本** —— 班次、清单、入口三者同源；Studio 不自己维护第二份清单。
 * 超时判据：最近一次成功快照距今 > 12h + 容差（2h）⇒ overdue（`BackupOverdueWatcher` 推送的判据）。
 */
// 平台本机：aws CLI（MODULES §3 (b)）；备份脚本触发（两种形态各一份脚本，同一个入口）—— exec-seam 守卫白名单
import { spawn } from "node:child_process";
import { confirmKillIntent, noteKillIntent } from "./kill-intent.js";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { BackupManifest, BackupSnapshotEntry } from "@genkiai-studio/shared/types";
import { createLogger } from "./log.js";

const log = createLogger("backup");

/** 两班相隔 12h；容差 2h（班次最多可能因锁/慢 VACUUM 晚一点）。 */
export const BACKUP_INTERVAL_MS = 12 * 60 * 60_000;
export const BACKUP_TOLERANCE_MS = 2 * 60 * 60_000;
const RUN_TIMEOUT_MS = 20 * 60_000;
const AWS_CACHE_MS = 10 * 60_000;

/** 备份层的形态（哪份脚本、清单从哪来）。null = 这台机没有备份层（母舰 / 开发态）。 */
export type BackupLayer =
  | {
      kind: "tenant-host";
      /** 产物 current/client/scripts/host/genkiai-backup.sh */
      scriptPath: string;
      /** 快照目录（清单所在）与小目录镜像落点（保险库在就是保险库里的） */
      snapshotsDir: string;
      backupDir: string;
      /** studio.env（脚本据此取 dataDir 等；本机冒烟用 env 覆盖时可为 null） */
      envFile: string | null;
      /** aws CLI + 该 Space 数据卷 id（studio.env GENKIAI_VOLUME_ID）：云侧快照层。缺任一 = 该层 null */
      awsBin: string | null;
      volumeId: string | null;
    }
  | {
      kind: "slot";
      /** client/scripts/host/control/slot-backup.sh（`slotBackupLayer` 按运行代码的位置找） */
      scriptPath: string;
      /** 槽位名 = Space（`STUDIO_TENANT_ID`）；脚本按它找 `<slots>/<space>/studio.env` */
      space: string;
    };

export interface BackupDeps {
  layer: BackupLayer | null;
  /** 注入缝 */
  runScript?: (args: string[], env: NodeJS.ProcessEnv) => Promise<{ code: number; stdout: string; stderr: string }>;
  runAws?: (args: string[]) => Promise<string>;
  now?: () => number;
}

/** 控制机槽位的备份层：脚本与运行代码同一棵发布树（client/server/dist → client/scripts/host/control）。空 space = 没有槽位身份 ⇒ 无备份层。 */
export function slotBackupLayer(space: string): BackupLayer | null {
  if (!space) return null;
  return { kind: "slot", scriptPath: resolve(dirname(fileURLToPath(import.meta.url)), "../../scripts/host/control/slot-backup.sh"), space };
}

/**
 * 2026-10-30 自节点（Docker）· 没有 hostLayout 也没有槽位：同一份 genkiai-backup.sh（与运行代码同一棵树），落点由 env
 * `GENKIAI_SNAPSHOTS_DIR` / `GENKIAI_BACKUP_DIR`（config.ts `nodeBackup`，compose 里是 `/backups` 卷）给；没有 studio.env、没有 aws、没有卷 id。
 * 班次由进程内的 `BackupScheduler`（backup-scheduler.ts）每 12 h 触发（控制机 / 租户机那两处是 cron）。
 */
export function nodeBackupLayer(node: { snapshotsDir: string; backupDir: string } | null): BackupLayer | null {
  if (!node) return null;
  return {
    kind: "tenant-host",
    scriptPath: resolve(dirname(fileURLToPath(import.meta.url)), "../../scripts/host/genkiai-backup.sh"),
    snapshotsDir: node.snapshotsDir,
    backupDir: node.backupDir,
    envFile: null,
    awsBin: null,
    volumeId: null,
  };
}

/** 触发源：`cron` 只有自节点的进程内班次用（backup-scheduler.ts；其余形态的 cron 班次是主机 cron 直接起脚本，不经这里）。 */
export type BackupTrigger = "manual" | "pre-update" | "cron";

export interface BackupRunResult {
  entry: BackupSnapshotEntry | null;
  ok: boolean;
  code: number;
  detail: string;
}

export class BackupService {
  private inFlight: Promise<BackupRunResult> | null = null;
  private inFlightTrigger: BackupTrigger | null = null;
  /** 在等上一班跑完、还没起的 pre-update（Update 键或自动更新排着的那一发） */
  private pendingPreUpdate = 0;

  /** 有一班在跑，或有一发 pre-update 排着（自节点自动更新据此等下一拍，不和 Update 键或 cron 那一班挤在一起）。 */
  running(): boolean {
    return this.inFlight !== null || this.pendingPreUpdate > 0;
  }
  private awsCache: { at: number; value: BackupManifest["awsBackup"] } | null = null;

  constructor(private deps: BackupDeps) {}

  enabled(): boolean {
    return this.deps.layer !== null;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** 清单（租户机：脚本写的 manifest.json 原样 + AWS 层；槽位：脚本 --list 读备份目录）+ overdue 判据。没有备份层 ⇒ null。 */
  async manifest(): Promise<BackupManifest | null> {
    const layer = this.deps.layer;
    if (!layer) return null;
    if (layer.kind === "slot") return this.slotManifest(layer);
    const path = resolve(layer.snapshotsDir, "manifest.json");
    let raw: Partial<BackupManifest> & { snapshots?: unknown } = {};
    if (existsSync(path)) {
      try {
        raw = JSON.parse(readFileSync(path, "utf-8")) as typeof raw;
      } catch (err) {
        log.warn("manifest unreadable", { path, err: err instanceof Error ? err.message : String(err) });
      }
    }
    const snapshots = Array.isArray(raw.snapshots) ? (raw.snapshots as BackupSnapshotEntry[]).filter((e) => e && typeof e.id === "string") : [];
    const lastSuccessAt = typeof raw.lastSuccessAt === "number" ? raw.lastSuccessAt : null;
    return {
      snapshots,
      lastSuccessAt,
      location: { ap: layer.snapshotsDir, backupDir: layer.backupDir },
      rsync: raw.rsync && typeof raw.rsync === "object" ? (raw.rsync as BackupManifest["rsync"]) : null,
      awsBackup: await this.awsBackupLayer(layer),
      overdue: this.overdue(lastSuccessAt),
    };
  }

  private overdue(lastSuccessAt: number | null): boolean {
    return lastSuccessAt === null || this.now() - lastSuccessAt > BACKUP_INTERVAL_MS + BACKUP_TOLERANCE_MS;
  }

  /** 槽位清单：`slot-backup.sh <space> --list` 的最后一行 JSON（备份目录里的正式 tgz；目录就是落点，没有 rsync / 云侧层）。 */
  private async slotManifest(layer: Extract<BackupLayer, { kind: "slot" }>): Promise<BackupManifest> {
    const r = await (this.deps.runScript ?? runBash)([layer.scriptPath, layer.space, "--list"], { ...process.env });
    let parsed: { dir?: unknown; snapshots?: unknown } = {};
    if (r.code !== 0) log.warn("slot backup list failed", { space: layer.space, code: r.code, stderr: r.stderr.trim().slice(-300) });
    else {
      try {
        parsed = JSON.parse(r.stdout.trim().split("\n").pop() ?? "{}") as typeof parsed;
      } catch (err) {
        log.warn("slot backup list unparsable", { space: layer.space, err: err instanceof Error ? err.message : String(err) });
      }
    }
    const dir = typeof parsed.dir === "string" ? parsed.dir : "";
    const snapshots: BackupSnapshotEntry[] = (Array.isArray(parsed.snapshots) ? (parsed.snapshots as Array<Partial<BackupSnapshotEntry>>) : [])
      .filter((e) => e && typeof e.id === "string" && typeof e.at === "number")
      .map((e) => ({ id: e.id!, at: e.at!, file: typeof e.file === "string" ? e.file : "", bytes: typeof e.bytes === "number" ? e.bytes : 0, integrity: "ok", trigger: e.trigger === "manual" || e.trigger === "pre-update" || e.trigger === "pre-restore" ? e.trigger : "cron", durationMs: 0 }));
    const lastSuccessAt = snapshots.length ? Math.max(...snapshots.map((e) => e.at)) : null;
    return { snapshots, lastSuccessAt, location: { ap: dir, backupDir: dir }, rsync: null, awsBackup: null, overdue: this.overdue(lastSuccessAt) };
  }

  /**
   * 触发一班（trigger 记进清单）。同时只跑一班：并发调用共享同一个 promise（脚本自己也有锁，
   * 这里挡的是「立即备份」连点）。返回脚本最后一行 JSON 解析出的条目。
   * 例外：`pre-update` 不借别的班。在跑的那一班（cron / 立即备份）开始于关准入闸之前，漏掉之后写进库的东西，
   * 所以等它跑完，再出一份新的 pre-update 快照当回退点。两班紧挨着时快照名不会撞：脚本拿着锁选一个没用过的秒（genkiai-backup.sh）。
   */
  run(trigger: BackupTrigger): Promise<BackupRunResult> {
    if (this.inFlight) {
      if (trigger !== "pre-update" || this.inFlightTrigger === "pre-update") return this.inFlight;
      this.pendingPreUpdate++;
      return this.inFlight
        .catch(() => undefined)
        .finally(() => {
          this.pendingPreUpdate--;
        })
        .then(() => this.run(trigger));
    }
    const p = this.runOnce(trigger).finally(() => {
      this.inFlight = null;
      this.inFlightTrigger = null;
    });
    this.inFlight = p;
    this.inFlightTrigger = trigger;
    return p;
  }

  private async runOnce(trigger: BackupTrigger): Promise<BackupRunResult> {
    const layer = this.deps.layer;
    if (!layer) return { entry: null, ok: false, code: -1, detail: "backup layer not configured" };
    const env: NodeJS.ProcessEnv = { ...process.env };
    let args: string[];
    if (layer.kind === "slot") {
      args = [layer.scriptPath, layer.space, "--trigger", trigger];
    } else {
      env["GENKIAI_SNAPSHOTS_DIR"] = layer.snapshotsDir;
      env["GENKIAI_BACKUP_DIR"] = layer.backupDir;
      if (layer.envFile) env["GENKIAI_STUDIO_ENV"] = layer.envFile;
      args = [layer.scriptPath, "--trigger", trigger];
    }
    const runner = this.deps.runScript ?? runBash;
    const t0 = this.now();
    let r: { code: number; stdout: string; stderr: string };
    try {
      r = await runner(args, env);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      log.error("backup script failed to start", { trigger, detail });
      return { entry: null, ok: false, code: -1, detail };
    }
    const last = r.stdout.trim().split("\n").filter(Boolean).pop() ?? "";
    let entry: BackupSnapshotEntry | null = null;
    try {
      const v = JSON.parse(last) as BackupSnapshotEntry;
      if (v && typeof v.id === "string") entry = v;
    } catch {
      /* 脚本没给 JSON（起不来 / 锁）：按失败记 */
    }
    const ok = r.code === 0 && entry?.integrity === "ok";
    const detail = ok ? `snapshot ${entry!.id} ok (${entry!.bytes} B, ${entry!.durationMs} ms)` : (entry?.error ?? r.stderr.trim().slice(-400) ?? `exit ${r.code}`);
    (ok ? log.info : log.warn)("backup run", { trigger, ok, code: r.code, ms: this.now() - t0, detail: detail.slice(0, 200) });
    return { entry, ok, code: r.code, detail };
  }

  /** 云侧快照层（EBS 快照；缓存 10 分钟：清单接口会被页面轮询，别每次都打 AWS）。 */
  private async awsBackupLayer(layer: Extract<BackupLayer, { kind: "tenant-host" }>): Promise<BackupManifest["awsBackup"]> {
    if (!layer.awsBin || !layer.volumeId) return null;
    const now = this.now();
    if (this.awsCache && now - this.awsCache.at < AWS_CACHE_MS) return this.awsCache.value;
    let value: BackupManifest["awsBackup"] = null;
    try {
      const runAws = this.deps.runAws ?? ((args) => runCapture(layer.awsBin!, args));
      // DescribeSnapshots 不支持资源级限定（主机角色 SnapshotsReadOnly = * 只读）；按卷 id 过滤 + 只看本账号，pending 的不算
      const out = await runAws(["ec2", "describe-snapshots", "--owner-ids", "self", "--filters", `Name=volume-id,Values=${layer.volumeId}`, "--query", "Snapshots[].{StartTime:StartTime,State:State}", "--output", "json"]);
      const parsed = JSON.parse(out) as Array<{ StartTime?: string | number; State?: string }> | { Snapshots?: Array<{ StartTime?: string | number; State?: string }> };
      const rows = Array.isArray(parsed) ? parsed : (parsed.Snapshots ?? []);
      const points = rows.filter((p) => (p.State ?? "completed") === "completed");
      const times = points.map((p) => (typeof p.StartTime === "number" ? p.StartTime * 1000 : Date.parse(String(p.StartTime)))).filter((t) => Number.isFinite(t));
      value = { lastRecoveryPointAt: times.length ? Math.max(...times) : null, count: points.length, checkedAt: now };
    } catch (err) {
      log.debug("volume snapshot layer unavailable", { err: err instanceof Error ? err.message.slice(0, 200) : String(err) });
      value = null;
    }
    this.awsCache = { at: now, value };
    return value;
  }
}

function runBash(args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolveP, rejectP) => {
    let child;
    try {
      child = spawn("bash", args, { env, stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      return rejectP(err);
    }
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    const timer = setTimeout(() => {
      const h = noteKillIntent({ source: "backup_timeout", reason: `backup run timed out after ${RUN_TIMEOUT_MS}ms`, pids: child.pid ? [child.pid] : [] }, "SIGKILL"); // T191
      confirmKillIntent(h, child.kill("SIGKILL"));
    }, RUN_TIMEOUT_MS);
    timer.unref();
    child.on("error", (err) => {
      clearTimeout(timer);
      rejectP(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolveP({ code: code ?? -1, stdout, stderr });
    });
  });
}

function runCapture(bin: string, args: string[]): Promise<string> {
  return new Promise((resolveP, rejectP) => {
    const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    child.stderr.on("data", (d: Buffer) => (err += d.toString()));
    const timer = setTimeout(() => {
      const h = noteKillIntent({ source: "backup_timeout", reason: "backup probe timed out after 30000ms", pids: child.pid ? [child.pid] : [] }, "SIGKILL"); // T191
      confirmKillIntent(h, child.kill("SIGKILL"));
    }, 30_000);
    timer.unref();
    child.on("error", (e) => {
      clearTimeout(timer);
      rejectP(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolveP(out);
      else rejectP(new Error(`${bin} exit ${code}: ${err.trim().slice(0, 200)}`));
    });
  });
}
