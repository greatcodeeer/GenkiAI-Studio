import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { confirmKillIntent, noteKillIntent, type KillIntentDetailValue } from "./kill-intent.js";
import { unlinkSync, writeFileSync } from "node:fs";
import { cp, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { resolveMemoryTarget, studioDataDir } from "./config.js";
import { basename, dirname, join, resolve } from "node:path";
import type { MainServiceRestartStage } from "@genkiai-studio/shared/types";
import { ACTIVE_BUILD_FILE, distFingerprint, type ActiveBuild } from "./build-version.js";
import type { EngineCliUpdater } from "./engine-cli-update.js";
import { gitExec } from "./git-exec.js";
import { createLogger } from "./log.js";

const log = createLogger("main-restart");

const COMMAND_TIMEOUT_MS = 10 * 60_000;
const COMMAND_OUTPUT_CAP = 16 * 1024 * 1024;
const ERROR_TAIL_CAP = 2_500;

export type MainRestartStage = Exclude<MainServiceRestartStage, "idle">;

export interface MainRestartEvent {
  stage: MainRestartStage;
  detail?: string;
}

export interface RestartCommandResult {
  ok: boolean;
  tail: string;
}

export type RestartCommandRunner = (command: string, args: string[], cwd: string) => Promise<RestartCommandResult>;
/**
 * T311 ① · 预备段分段（`ops restart-services` 到 kill intent 那 12–14 s 从前一行都没有）：根 build、client build 串行各一段；
 * CLI 自更新与两次 build 并行起跑，记到它收尾为止（没有 updater ⇒ `cliUpdateMs` / `cliChanged` 为 null）；
 * `totalMs` = 进 `run` 到发出自重启意图（含两次 build、等 CLI、本机记忆时的 marker + `pm2 restart genkiai-memory`）。
 */
export interface RestartPrep {
  readonly engineBuildMs: number;
  readonly studioBuildMs: number;
  readonly cliUpdateMs: number | null;
  readonly cliChanged: boolean | null;
  /** T320 · build 快照两步（两次 build 都过之后拍 pending、发意图之前激活：换名 + 写 active.json）合计；没有快照库（冒烟 / dry-run 的假 runner）⇒ null。 */
  readonly snapshotMs: number | null;
  readonly totalMs: number;
}
/** T320 · 回滚路径的分段：恢复 prev 用了多久、prev 是哪一刻拍的（sha 是字符串，单列在 `rollbackSha`：意图 detail 的分段表只收数字 / 布尔 / null）。 */
export interface RestartRollback {
  readonly restoreMs: number;
  readonly savedAt: number;
}
/** T260(3) · 自重启意图里带的路径（进 `kill intent` 行，关停两行经 `shutdownOrigin` 读回 `restartMode`）。
 *  T311 ① · `prep`：build 模式的预备段分段；release / rollback 模式不 build ⇒ `null`。
 *  T320 · `rollback`：回滚模式（不 build、恢复 `<dataDir>/builds/prev`）的分段 + 恢复的是哪个 sha。 */
export interface RestartStudioDetail {
  readonly restartMode: "build" | "release" | "rollback";
  readonly memoryTarget?: "remote" | "local";
  readonly prep?: RestartPrep | null;
  readonly rollback?: RestartRollback;
  readonly rollbackSha?: string | null;
}

/** 自重启意图进 `kill intent` 行的字段（缺省 `restartStudio` 用它；冒烟直接断它）。 */
export function restartIntentDetail(detail: RestartStudioDetail): Record<string, KillIntentDetailValue> {
  return {
    restartMode: detail.restartMode,
    ...(detail.memoryTarget ? { memoryTarget: detail.memoryTarget } : {}),
    ...(detail.prep !== undefined ? { prep: detail.prep === null ? null : { ...detail.prep } } : {}),
    ...(detail.rollback ? { rollback: { ...detail.rollback } } : {}),
    ...(detail.rollbackSha !== undefined ? { rollbackSha: detail.rollbackSha } : {}),
  };
}

/** T320 · `run()` 的选项。`rollback`：不 build、不做 CLI 自更新，把 `<dataDir>/builds/prev` 恢复到装机根，再照 build 模式的后半段重启（ops `/api/ops/restart-services` 的 `rollback: true`）。 */
export interface MainRestartRunOptions {
  readonly rollback?: boolean;
}
export type RestartStudioFn = (detail?: RestartStudioDetail) => void;
export interface RestartMarkerOps {
  write(): void;
  clear(): void;
}

/** 超长输出首尾各留一段：tsc / pnpm 的首因在前面，尾巴可能只剩 `ELIFECYCLE`。Status 面板和 pm2 日志的 WARN 同一口径。 */
export function headAndTail(text: string, cap: number): string {
  const clean = text.trim();
  if (clean.length <= cap) return clean;
  const half = Math.floor((cap - 5) / 2);
  return `${clean.slice(0, half)}\n…\n${clean.slice(-half)}`;
}

function outputTail(text: string): string {
  return headAndTail(text, ERROR_TAIL_CAP);
}

const runCommand: RestartCommandRunner = (command, args, cwd) =>
  new Promise((resolveP) => {
    execFile(
      command,
      args,
      {
        cwd,
        encoding: "utf8",
        timeout: COMMAND_TIMEOUT_MS,
        maxBuffer: COMMAND_OUTPUT_CAP,
        // PM2 may retain a macOS session TMPDIR after that directory is collected.
        // pnpm touches os.tmpdir() during startup, so use the same stable path as
        // the original restart implementation.
        // 同类病灶第二例（2026-09-23 出过）：tsc（TS ≥ 5.7）启动即 `module.enableCompileCache()`，缺省缓存目录是
        // `$TMPDIR/node-compile-cache`；这个目录一坏（软链悬空、所在盘 I/O 挂死），tsc 就在 open() 上无限期卡住，
        // 两次 build 都要等满 10 分钟超时才报 `engine_build_failed`。构建产物与编译缓存无关（只省 tsc 自身零点几秒启动），
        // 这里直接关掉：重启的 build 不得依赖宿主机 tmp 里的任何东西。
        env: { ...process.env, TMPDIR: "/tmp", NODE_DISABLE_COMPILE_CACHE: "1" },
      },
      (error, stdout, stderr) => {
        resolveP({ ok: !error, tail: outputTail(`${stdout}\n${stderr}`) });
      },
    );
  });

/**
 * T320 · Restart services 的两次 build 产出的全部运行产物（相对装机根）：根 `pnpm run build`（tsc → `dist`）+ client `pnpm build`
 *（shared / agent / server 各自 tsc → 各自 `dist`，agent 另捆 genkiai-agent.js 进 `client/agent/dist`，web 的 vite → `client/web/dist`）。
 * agent 打包顺带改写的 `client/relay/imd/genki-imd-host.js` 是 relay 的部署件、进了 git：不在其列（回滚只换被 gitignore 的产物目录，不动被跟踪的文件）。
 */
export const RESTART_DIST_DIRS: readonly string[] = ["dist", "client/shared/dist", "client/agent/dist", "client/server/dist", "client/web/dist"];

/** T320 · 一代 build 快照的元数据（`<dataDir>/builds/<live|prev|pending>/meta.json`）：拍的时候的 HEAD（取不到 null）与时刻。 */
export interface SavedBuild {
  readonly sha: string | null;
  readonly savedAt: number;
}

export type SavedBuildCheck = { ok: true; build: SavedBuild } | { ok: false; reason: string };

/** T320 · 回滚失败的两种：prev 不在 / 不完整（`rollback_unavailable`，什么都没动）；恢复途中出错（`rollback_failed`，已换的目录换回原样）。 */
export class RollbackError extends Error {
  constructor(
    readonly code: "rollback_unavailable" | "rollback_failed",
    message: string,
  ) {
    super(message);
    this.name = "RollbackError";
  }
}

const BUILDS_DIR = "builds";
const META_FILE = "meta.json";
/** 激活挤下来的两代先挪到这两个固定名，Studio 自重启排上之后再删（排不上 ⇒ 换回原样）；没删完（进程先退了）⇒ 下一次拍 / 恢复 / 激活之前清掉。 */
const RETIRED_PREV = ".retired-prev";
const RETIRED_LIVE = ".retired-live";
/**
 * T320 · 回滚从装机根换下来的、正在跑的那一份 dist（`.retired-dist/<rel>`，与 `builds/` 同盘换名）：Studio 自重启意图发出之后才删；
 * 之前后半程任何一步失败 ⇒ 换名换回装机根。没删完（进程先退了）⇒ 下一次拍 / 恢复之前清掉；激活**不**清它（激活就在回滚的后半程里，那时它还要留着）。
 */
const RETIRED_DIST = ".retired-dist";

/** T320 · 激活的两种：build 模式 live → prev、pending → live；回滚 pending（= prev 的拷贝）→ live，prev 不动。 */
export type BuildActivationKind = ActiveBuild["source"];

/** T320 · `DistSnapshots.activate` 的回执：`finish` 删掉被挤下来的那一代；`undo` 把换过的名字换回去、active.json 写回原样、pending 删掉。 */
export interface BuildActivation {
  finish(): Promise<void>;
  undo(): Promise<void>;
}

/**
 * T320 · `DistSnapshots.restore` 的回执：恢复的是哪一代（`build`），以及装机根那一次换名的收尾 / 撤销 —— 两者都只生效一次、都不抛。
 * `finish`：Studio 自重启意图发出之后删掉 `.retired-dist`（被换下来的那一份）；
 * `undo`：意图没发出（marker / pm2 / 自重启失败）⇒ 换上去的 prev 拷贝拿掉、原目录换名回装机根，`.retired-dist` 删掉 ——
 * 装机根上的产物、正在跑的进程、live / active.json 又说同一个 build。换不回的目录留在 `.retired-dist` 里不删（那是在跑的那一份仅有的副本），warn 一行点名。
 */
export interface RestoredBuild {
  readonly build: SavedBuild;
  /** 这一次回滚拷进 pending 的那一代的代号（meta.json 的 `gen`）；拷失败 ⇒ null（激活不升任何 pending）。 */
  readonly pendingGen: string | null;
  finish(): Promise<void>;
  undo(): Promise<void>;
}

/** 回滚换名的一步：装机根上的目录（`live`）挪到 `old`（`movedOld`），prev 的拷贝换名到 `live`（`placed`）。 */
interface InstallStep {
  readonly rel: string;
  readonly live: string;
  readonly old: string;
  movedOld: boolean;
  placed: boolean;
}

async function isDir(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/** 一代快照完不完整：meta 形状对、登记的目录覆盖 `dirs` 的每一项、每一项在盘上是目录。不完整 ⇒ 一句原因（进 ops 回执与重启失败的 detail）。 */
async function checkSnapshot(dir: string, dirs: readonly string[]): Promise<SavedBuildCheck> {
  let raw: string;
  try {
    raw = await readFile(join(dir, META_FILE), "utf8");
  } catch {
    return { ok: false, reason: `${join(BUILDS_DIR, basename(dir), META_FILE)} is missing` };
  }
  let meta: unknown;
  try {
    meta = JSON.parse(raw);
  } catch {
    return { ok: false, reason: `${META_FILE} is not valid JSON` };
  }
  const m = meta as { sha?: unknown; savedAt?: unknown; dirs?: unknown };
  if (!m || typeof m !== "object" || !(typeof m.sha === "string" || m.sha === null) || typeof m.savedAt !== "number" || !Number.isFinite(m.savedAt) || !Array.isArray(m.dirs)) {
    return { ok: false, reason: `${META_FILE} has a bad shape` };
  }
  const listed = new Set(m.dirs.filter((d): d is string => typeof d === "string"));
  for (const rel of dirs) {
    if (!listed.has(rel) || !(await isDir(join(dir, rel)))) return { ok: false, reason: `${rel} is missing in the saved build` };
  }
  return { ok: true, build: { sha: m.sha as string | null, savedAt: m.savedAt } };
}

/** T320 · 一代快照的代号（meta.json 的 `gen`，`writeGeneration` 每写一代新取一个随机值）；没有 / 读不了 ⇒ null。激活据它只升「这一次尝试自己拍的」pending。 */
async function generationOf(dir: string): Promise<string | null> {
  try {
    const m = JSON.parse(await readFile(join(dir, META_FILE), "utf8")) as { gen?: unknown };
    return typeof m?.gen === "string" && m.gen ? m.gen : null;
  } catch {
    return null;
  }
}

/** T320 · ops `/api/ops/status.build.prev` 与回滚前的预检：`<dataDir>/builds/prev` 完整才算有上一个 build。 */
export function inspectPrevBuild(dataDir: string, dirs: readonly string[] = RESTART_DIST_DIRS): Promise<SavedBuildCheck> {
  return checkSnapshot(join(dataDir, BUILDS_DIR, "prev"), dirs);
}

/** 整棵目录拷过去（不跟软链；目标已在就覆盖）。 */
function copyTree(from: string, to: string): Promise<void> {
  return cp(from, to, { recursive: true, force: true, verbatimSymlinks: true });
}

/**
 * T320 · build 快照库（一代）。`<dataDir>/builds/` 下：
 *   - `live/`：正在跑的 Studio 起来时读的那一份（上一次激活时由 pending 换名而来）；
 *   - `prev/`：再上一代 —— 「回到上一个 build」恢复的就是它；
 *   - `pending/`：这一次 Restart services 两次 build 都过之后**当场**拍的 dist（回滚时 = prev 的拷贝），还没上线；
 *   - `active.json`：激活的那一代（sha / 时刻 / 来路 / 装机根上 Studio 产物的指纹）—— build-version.ts 在 Studio 启动时读它当本进程的版本。
 * 为什么不在构建前直接拷装机根上的 dist：主仓的 dist 平时就被席位改写（冒烟 `pnpm build`、宿主 Verify 的 `verify:prepare`），构建前那一刻的
 * dist 多半已是工作树的新代码、不是在线的那一份；只有 build 刚过时拍下的才确知是什么。
 * 为什么拍进 pending、不直接拍成 live：后半程（marker、`pm2 restart genkiai-memory`、Studio 自重启）任何一步失败，新 build 就没上过线；它若已在 live，
 * 下一次重启会把它升成 prev，回滚就会恢复一份从没跑过的 build。所以只在后半程每一步都过、Studio 自重启意图发出之前 `activate`
 *（build：live → prev、pending → live；回滚：pending → live），再写 active.json；之前任何一步失败 ⇒ `discard` 删 pending，live / prev / active.json 原样。
 * 每一步都是先写进 `builds/.tmp-*`、写完再换名：盘上的 `live` / `prev` / `pending` 要么完整、要么不在。
 * 回滚还要动装机根：`restore` 把正在跑的那一份 dist 挪进 `builds/.retired-dist`、prev 的拷贝换名到位，这一次换名一直可撤到 Studio 自重启意图发出
 *（回执 `RestoredBuild`）：后半程失败 ⇒ 原目录换回装机根，不会出现「装机根上是 prev、在跑的进程与 live / active.json 还是原来那一份」。
 */
export class DistSnapshots {
  readonly root: string;

  constructor(
    private readonly repoRoot: string,
    dataDir: string,
    private readonly dirs: readonly string[] = RESTART_DIST_DIRS,
  ) {
    this.root = join(dataDir, BUILDS_DIR);
  }

  private tmp(tag: string): string {
    return join(this.root, `.${tag}-${randomBytes(4).toString("hex")}`);
  }

  /** `from`（整代）换名成 `to`；`to` 原来那一代先挪开、换成了再删。 */
  private async replace(from: string, to: string): Promise<void> {
    const old = this.tmp("old");
    const hadOld = await isDir(to);
    if (hadOld) await rename(to, old);
    try {
      await rename(from, to);
    } catch (err) {
      if (hadOld) await rename(old, to).catch(() => {});
      throw err;
    }
    if (hadOld) await rm(old, { recursive: true, force: true });
  }

  /** 上一次激活被挤下来、还没删完的两代，和上一次回滚换下来、还没删完的那一份（进程在删完之前就退了）。激活只清前两个（`names`）：回滚的 `.retired-dist` 那时还要留着。 */
  private async clearRetired(names: readonly string[] = [RETIRED_PREV, RETIRED_LIVE, RETIRED_DIST]): Promise<void> {
    for (const name of names) await rm(join(this.root, name), { recursive: true, force: true });
  }

  /**
   * 两次 build 都过之后：把装机根上刚产出的 dist 拍进 pending（meta 带当时的 HEAD 与这一代的代号），返回代号 —— 激活只升代号对得上的 pending。还没上线：激活之前它不是 live。
   * T320 · 先删掉盘上已有的 pending：那是被打断的上一次尝试留下的（进程在激活 / discard 之前就退了），完整也不是这一次的 build。
   * 不先删的话，这一次拷到一半失败时 `writeGeneration` 会让它原样留着、激活再把它升成 live，下一次回滚就恢复一份从没跑过的 build。拍失败 ⇒ 再删一次，抛出时盘上没有 pending。
   */
  async capture(sha: string | null): Promise<string> {
    await this.clearRetired();
    await this.discard();
    try {
      return await this.writeGeneration((rel) => join(this.repoRoot, rel), sha, "pending");
    } catch (err) {
      await this.discard().catch(() => {});
      throw err;
    }
  }

  /** 这一次没上线（后半程某一步失败 / 回滚没排上）：pending 删掉；live / prev / active.json 不碰。 */
  async discard(): Promise<void> {
    await rm(join(this.root, "pending"), { recursive: true, force: true });
  }

  /** 从 `src(rel)` 拷出一整代到临时目录、写 meta（带新取的代号 `gen`）、再整代换名成 `name`，返回代号。拷到一半失败 ⇒ 临时目录删掉，原来那一代不动。 */
  private async writeGeneration(src: (rel: string) => string, sha: string | null, name: "pending", savedAt: number = Date.now()): Promise<string> {
    await mkdir(this.root, { recursive: true });
    const tmp = this.tmp("tmp");
    const gen = randomBytes(8).toString("hex");
    try {
      for (const rel of this.dirs) await copyTree(src(rel), join(tmp, rel));
      await writeFile(join(tmp, META_FILE), `${JSON.stringify({ sha, savedAt, dirs: this.dirs, gen })}\n`);
      await this.replace(tmp, join(this.root, name));
      return gen;
    } catch (err) {
      await rm(tmp, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
  }

  /**
   * 回滚：prev 不完整 ⇒ `rollback_unavailable`（什么都没动）。否则先把 prev 的每个目录拷进 `builds/.stage-*`（慢的那一步，失败就删掉暂存、装机根不动），
   * 再逐个「装机根上的目录挪进 `builds/.retired-dist` → 暂存的新目录换名到位」（同盘换名），中途失败 ⇒ 已换的换回原样，`rollback_failed`。
   * 换完之后把 prev 拷进 pending（激活时它成为 live：下一次 build 激活时升成 prev 的是它，不是刚被换下来的那一份）；这一步失败只 warn，回滚照样算成
   *（激活时没有 pending ⇒ live 拿掉，prev 仍是这一份）。被换下来的那一份**不在这里删**：回执的 `finish` / `undo` 由调用方在意图发出 / 发不出时调。
   */
  async restore(): Promise<RestoredBuild> {
    const prevDir = join(this.root, "prev");
    const check = await checkSnapshot(prevDir, this.dirs);
    if (!check.ok) throw new RollbackError("rollback_unavailable", `Studio has no complete previous build: ${check.reason}.`);
    await this.clearRetired().catch(() => {});
    const stage = this.tmp("stage");
    const aside = join(this.root, RETIRED_DIST);
    const steps: InstallStep[] = [];
    try {
      try {
        for (const rel of this.dirs) await copyTree(join(prevDir, rel), join(stage, rel));
      } catch (err) {
        throw new RollbackError("rollback_failed", `Studio did not copy the previous build: ${err instanceof Error ? err.message : String(err)}`);
      }
      try {
        // T320 · 已知缺口：这里的两次 rename 都要求 `builds/`（在数据目录里）与装机根同盘。数据目录在另一个文件系统上 ⇒ rename 报 EXDEV，
        // 已换的换回原样、回滚按 `rollback_failed` 关门失败（装机根不动，不是半份）。母舰的数据目录就在仓库树里（同盘）；要修得把暂存与换下来的那一份
        // 搁在各自装机目录的旁边（同盘），暂缓 —— 记在 AUDIT 的 Carry-over。
        for (const rel of this.dirs) {
          const step: InstallStep = { rel, live: join(this.repoRoot, rel), old: join(aside, rel), movedOld: false, placed: false };
          steps.push(step);
          if (await isDir(step.live)) {
            await mkdir(dirname(step.old), { recursive: true });
            await rename(step.live, step.old);
            step.movedOld = true;
          }
          await mkdir(dirname(step.live), { recursive: true });
          await rename(join(stage, rel), step.live);
          step.placed = true;
        }
      } catch (err) {
        await this.revertInstall(steps, aside);
        throw new RollbackError("rollback_failed", `Studio did not put the previous build in place: ${err instanceof Error ? err.message : String(err)}`);
      }
    } finally {
      await rm(stage, { recursive: true, force: true }).catch(() => {});
    }
    // T320 · 被打断的上一次尝试留下的 pending 先删（与 capture 同一条纪律）：下面拷失败时它不许原样留着、在激活时冒充这一次的 prev 拷贝
    let pendingGen: string | null = null;
    try {
      await this.discard();
      pendingGen = await this.writeGeneration((rel) => join(prevDir, rel), check.build.sha, "pending", check.build.savedAt);
    } catch (err) {
      await this.discard().catch(() => {});
      log.warn("build snapshot not updated after rollback (rollback continues)", { step: "pending", err: err instanceof Error ? err.message : String(err) });
    }
    let settled = false;
    return {
      build: check.build,
      pendingGen,
      finish: async () => {
        if (settled) return;
        settled = true;
        await rm(aside, { recursive: true, force: true }).catch((err: unknown) =>
          log.warn("build snapshot cleanup failed (next restart clears it)", { step: "finish", err: err instanceof Error ? err.message : String(err) }),
        );
      },
      undo: async () => {
        if (settled) return;
        settled = true;
        await this.revertInstall(steps, aside);
      },
    };
  }

  /**
   * 回滚换名撤回（`restore` 中途失败、或后半程失败时回执的 `undo`）：倒序，换上去的 prev 拷贝删掉、挪开的原目录换名回装机根。
   * 全部换回 ⇒ `.retired-dist` 删掉；有换不回的 ⇒ 它留着（里面是在跑的那一份仅有的副本，下一次拍 / 恢复之前才清），warn 一行点名。不抛。
   */
  private async revertInstall(steps: readonly InstallStep[], aside: string): Promise<void> {
    const failed: string[] = [];
    for (const step of [...steps].reverse()) {
      try {
        if (step.placed) await rm(step.live, { recursive: true, force: true });
        if (step.movedOld) await rename(step.old, step.live);
      } catch {
        failed.push(step.rel);
      }
    }
    if (failed.length) {
      log.warn("installed build not restored after a failed rollback", { step: "undo", failed, aside });
      return;
    }
    await rm(aside, { recursive: true, force: true }).catch(() => {});
  }

  /**
   * 激活（后半程每一步都过、Studio 自重启意图发出之前）：build ⇒ live（完整的）→ prev、pending → live；回滚 ⇒ pending → live（prev 不动）；
   * `stamp` 不是 null ⇒ 写 active.json（临时文件换名）。没有 pending（拍快照失败）⇒ 这一代不进 live。
   * T320 · `gen` = 这一次尝试拍的那一代的代号（capture / restore 的回执）：pending 的代号对不上（被打断的上一次留下的）或 `gen` 是 null ⇒ 不升它（`finish` / `undo` 都删 pending）。被挤下来的 prev / live 先挪到 `.retired-*`，
   * `finish` 再删 —— 意图发不出（`undo`）⇒ 名字全部换回、active.json 写回原样、pending 删掉。中途抛 ⇒ 自己先 undo 再抛。
   */
  async activate(kind: BuildActivationKind, stamp: ActiveBuild | null, gen: string | null): Promise<BuildActivation> {
    const live = join(this.root, "live");
    const prev = join(this.root, "prev");
    const pending = join(this.root, "pending");
    const retiredPrev = join(this.root, RETIRED_PREV);
    const retiredLive = join(this.root, RETIRED_LIVE);
    const stampPath = join(this.root, ACTIVE_BUILD_FILE);
    const moves: Array<{ from: string; to: string }> = [];
    const move = async (from: string, to: string): Promise<void> => {
      await rename(from, to);
      moves.push({ from, to });
    };
    /** undefined = active.json 没动过；null = 原来没有 */
    let oldStamp: string | null | undefined;
    const undo = async (): Promise<void> => {
      const failed: string[] = [];
      for (const m of moves.splice(0).reverse()) await rename(m.to, m.from).catch(() => failed.push(basename(m.to)));
      if (oldStamp !== undefined) {
        const restoreStamp = oldStamp === null ? rm(stampPath, { force: true }) : this.writeStamp(stampPath, oldStamp);
        await restoreStamp.catch(() => failed.push(ACTIVE_BUILD_FILE));
        oldStamp = undefined;
      }
      await this.discard().catch(() => failed.push("pending"));
      if (failed.length) log.warn("build snapshot not restored after a failed activation", { step: "undo", failed });
    };
    try {
      await mkdir(this.root, { recursive: true });
      // 只清激活自己的两个名字：回滚时 `.retired-dist` 装着在跑的那一份，要留到意图发出（RestoredBuild.finish / undo）
      await this.clearRetired([RETIRED_PREV, RETIRED_LIVE]);
      const hasPending = gen !== null && (await checkSnapshot(pending, this.dirs)).ok && (await generationOf(pending)) === gen;
      if (kind === "build" && (await checkSnapshot(live, this.dirs)).ok) {
        if (await isDir(prev)) await move(prev, retiredPrev);
        await move(live, prev);
      } else if (await isDir(live)) {
        // 回滚：被换下来的那一代不留；build 模式下不完整的 live 也不升成 prev
        await move(live, retiredLive);
      }
      if (hasPending) await move(pending, live);
      if (stamp) {
        oldStamp = await readFile(stampPath, "utf8").catch(() => null);
        await this.writeStamp(stampPath, `${JSON.stringify(stamp)}\n`);
      }
    } catch (err) {
      await undo();
      throw err;
    }
    return {
      finish: async () => {
        for (const dir of [retiredPrev, retiredLive]) await rm(dir, { recursive: true, force: true });
        await this.discard();
      },
      undo,
    };
  }

  private async writeStamp(path: string, text: string): Promise<void> {
    const tmp = this.tmp("active");
    try {
      await writeFile(tmp, text);
      await rename(tmp, path);
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
  }
}

/** 拍快照时的 HEAD（经唯一 git 执行口、5 s 超时）；取不到 ⇒ null，不挡重启。 */
async function headSha(repoRoot: string): Promise<string | null> {
  try {
    const out = (await gitExec({ projectId: null }, repoRoot, ["rev-parse", "--verify", "HEAD"], { timeoutMs: 5_000 })).trim();
    return /^[0-9a-f]{40,64}$/.test(out) ? out : null;
  } catch {
    return null;
  }
}


/** Owner-triggered main-project restart. Models never call this class: Hub exposes it only
 * through the main project's Status control, builds the memory service (root) and Studio, then
 * restarts the named services (pm2 genkiai-memory → Studio itself). A failed build leaves all live processes untouched.
 * On the mothership the engine CLIs (claude / codex) self-update alongside the builds — pinned exact versions past a 72h
 * release-age cooldown (R8-SC-2), non-fatal, log-only.
 * T320 · build 快照（`DistSnapshots`）：两次 build 都过之后拍进 pending；后半程（记忆服务在本机时 marker + pm2 restart）都过、Studio 自重启意图
 * 发出之前激活（live → prev、pending → live、写 active.json = 下一个进程启动时认的版本）；之前任何一步失败 ⇒ pending 删掉，live / prev 原样。
 * `run(report, { rollback: true })` 不 build、把 prev 换回装机根并拷进 pending，再走同一段后半程，激活时 pending → live（prev 不动）、active.json = prev 的 sha。
 * 回滚换下来的那一份（`builds/.retired-dist`）留到 Studio 自重启意图发出才删；后半程任何一步失败 ⇒ 它换名换回装机根（`RestoredBuild.undo`），
 * 与 pending 删掉、live / prev / active.json 原样同一条纪律：没重启成，装机根上就还是正在跑的那一份。 */
export class MainProjectRestarter {
  private active = false;
  private marker: RestartMarkerOps;
  private readonly builds: DistSnapshots | null;

  constructor(
    private repoRoot: string,
    private runner: RestartCommandRunner = runCommand,
    private restartStudio: RestartStudioFn = (detail) => {
      const timer = setTimeout(() => {
        // T191 · 协调重启：给 Studio 自己发 SIGINT。它的进度从前只走 ws `serviceRestart`
        // 广播帧（给 UI 的、不进日志）—— 事后翻日志的人连这条路都看不见。
        // T260(3) · 重启路径（build/release）与记忆目标（remote/local）随意图入账 —— 从前 `memory service is remote` 单占一行 info 说这件事。
        // T311 ① · 预备段分段（`prep`）随同一条意图入账
        const h = noteKillIntent({ source: "restart_studio", reason: "owner-triggered Restart services", pids: [process.pid], ...(detail ? { detail: restartIntentDetail(detail) } : {}) }, "SIGINT");
        try {
          process.kill(process.pid, "SIGINT");
          confirmKillIntent(h, true);
        } catch {
          confirmKillIntent(h, false);
        }
      }, 750);
      timer.unref();
    },
    marker?: RestartMarkerOps,
    /**
     * T157 · `release`：租户机自更新用 —— 新版本已由 build-release.sh 在并行目录构建好、`current`
     * 软链已切换，这里**不 build、不动 pm2 的引擎进程**，只走 `restarting_studio`（SIGINT 自身，
     * pm2 按 run-studio.sh 经软链拉起新 dist）。同一个类、同一把 busy 锁、同一串 serviceRestart 帧。
     */
    private mode: "full" | "release" = "full",
    /**
     * 2026-09-21 · 母舰的引擎 CLI 自更新（`engine-cli-update.ts`；租户机那份在 root 助手 genkiai-engine-cli-update）。
     * **缺省不跑**：只有 ws-hub 的母舰分支显式递进来 —— 冒烟 / dry-run / release 形态构造本类时绝不能真去装 CLI。
     * R8-SC-2：updater 只装冷静期（发布满 72 小时）选出的确切版本，没有 `curl | sh`、没有 `@latest`。
     */
    private cliUpdater?: EngineCliUpdater,
    /**
     * T320 · build 快照库。缺省只在**真跑两次 build**（缺省 runner）的 full 形态开在 `<studioDataDir()>/builds/`：
     * 冒烟 / dry-run 递进来的假 runner 不产 dist，拍下来的只会是盘上别人建的那一份 —— 那时缺省 null（不拍、不能回滚）；
     * 冒烟要验快照就显式递一个指向临时目录的 `DistSnapshots`。
     */
    builds?: DistSnapshots | null,
  ) {
    // T236 · 协调重启标记：记忆服务（src/service/boot-notice.ts）启动时读到它 ⇒ 推「服务重启完成」而不是「已启动」。
    // 从前叫 restart-qa-after-boot.marker、还顺带触发 genkiai-qa-* 重启；QA 子进程已随外部平台接入退役。
    const markerPath = resolve(repoRoot, "data", "restart-after-boot.marker");
    this.marker =
      marker ??
      {
        write: () => writeFileSync(markerPath, "1"),
        clear: () => unlinkSync(markerPath),
      };
    this.builds = builds !== undefined ? builds : mode === "full" && runner === runCommand ? new DistSnapshots(repoRoot, studioDataDir()) : null;
  }

  isRunning(): boolean {
    return this.active;
  }

  async run(report: (event: MainRestartEvent) => void, opts: MainRestartRunOptions = {}): Promise<boolean> {
    if (this.active) return false;
    this.active = true;
    const t0 = Date.now();
    let studioRestartScheduled = false;
    let cliUpdate: Promise<unknown> | undefined;
    /** T320 · 回滚已换上装机根的 prev（换下来的那一份在 `.retired-dist`）；finally 里按意图发没发出 finish / undo */
    let installed: RestoredBuild | null = null;
    try {
      if (this.mode === "release") {
        report({ stage: "restarting_studio" });
        try {
          this.restartStudio({ restartMode: "release", prep: null });
          studioRestartScheduled = true;
        } catch (err) {
          report({ stage: "studio_restart_failed", detail: err instanceof Error ? err.message : String(err) });
        }
        return true;
      }

      if (opts.rollback) {
        // T320 · 回滚：不 build、不做 CLI 自更新。prev 不完整 / 恢复失败 ⇒ 停在 engine_build_failed（detail 以 rollback_unavailable / rollback_failed 起头），
        // 在线进程一个都没动 —— 与 build 失败同一条纪律。stage 沿用 building_engine（「准备引擎」= 把上一代产物放回原位），Hub 按它重置 startedAt。
        // 恢复成功之后的后半程（marker / pm2 / 自重启）失败 ⇒ finally 里 `installed.undo()` 把换下来的那一份换回装机根。
        report({ stage: "building_engine" });
        const tRestore = Date.now();
        let restored: SavedBuild;
        try {
          if (!this.builds) throw new RollbackError("rollback_unavailable", "Studio keeps no build snapshots in this mode.");
          installed = await this.builds.restore();
          restored = installed.build;
        } catch (err) {
          const code = err instanceof RollbackError ? err.code : "rollback_failed";
          report({ stage: "engine_build_failed", detail: `${code}: ${err instanceof Error ? err.message : String(err)}` });
          return true;
        }
        const rollback: RestartRollback = { restoreMs: Date.now() - tRestore, savedAt: restored.savedAt };
        // 恢复之后装机根上的 Studio 产物就是下一个进程要读的那一份：指纹此刻取（active.json 带着它，启动时对得上才认）
        const dist = distFingerprint(this.repoRoot);
        studioRestartScheduled = await this.restartServices(report, async (target) => {
          await this.activateAndRestart("rollback", restored.sha, dist, installed?.pendingGen ?? null, () =>
            this.restartStudio({ restartMode: "rollback", memoryTarget: target, prep: null, rollback, rollbackSha: restored.sha }),
          );
        });
        return true;
      }

      // 引擎 CLI 自更新与两次 build **并行**起跑（一个吃网络、一个吃 CPU）⇒ 平时不给重启加时长。不致命：结果只进日志
      // （updater 自己永不抛、自己落 log），build 失败也照常让它跑完 —— CLI 升级不依赖这次 build 的成败。
      // T311 ① · 各段自己计时，发自重启意图时并进 kill intent 的 `prep`（从前只有 report 给 ops 页进度条，日志零行）
      let cliUpdateMs: number | null = null;
      let cliChanged: boolean | null = null;
      const updater = this.cliUpdater;
      if (updater) {
        const tCli = Date.now();
        cliUpdate = updater()
          .then((r) => {
            cliChanged = typeof r?.changed === "boolean" ? r.changed : null;
          })
          .catch((err: unknown) => {
            log.warn("engine CLI self-update crashed (restart continues)", { err: err instanceof Error ? err.message : String(err) });
          })
          .finally(() => {
            cliUpdateMs = Date.now() - tCli;
          });
      }

      report({ stage: "building_engine" });
      let snapshotMs: number | null = null;
      const tEngine = Date.now();
      const engineBuild = await this.runner("pnpm", ["run", "build"], this.repoRoot);
      const engineBuildMs = Date.now() - tEngine;
      if (!engineBuild.ok) {
        report({ stage: "engine_build_failed", detail: engineBuild.tail });
        return true;
      }

      report({ stage: "building_studio" });
      const tStudio = Date.now();
      const studioBuild = await this.runner("pnpm", ["build"], resolve(this.repoRoot, "client"));
      const studioBuildMs = Date.now() - tStudio;
      if (!studioBuild.ok) {
        report({ stage: "studio_build_failed", detail: studioBuild.tail });
        return true;
      }

      // T320 · 两次 build 都过：刚产出的 dist 就是新 Studio 起来要读的那一份，当场拍进 pending（与 CLI 自更新的收尾重叠）；HEAD 与装机根产物的指纹
      // 也在此刻取（激活时写进 active.json）。拍快照失败只 warn —— 版本戳照写，只是这一代之后回不来。激活等到后半程都过（activateAndRestart）
      let sha: string | null = null;
      let dist: string | null = null;
      /** 这一次拍进 pending 的那一代的代号：拍失败 ⇒ null ⇒ 激活不升任何 pending（被打断的上一次留下的那份也不升） */
      let gen: string | null = null;
      if (this.builds) {
        const tSnap = Date.now();
        sha = await headSha(this.repoRoot);
        dist = distFingerprint(this.repoRoot);
        try {
          gen = await this.builds.capture(sha);
        } catch (err) {
          log.warn("build snapshot failed (restart continues)", { step: "capture", err: err instanceof Error ? err.message : String(err) });
        }
        snapshotMs = Date.now() - tSnap;
      }

      // 动任何进程之前先等 CLI 更新收尾：Studio 自重启会把还在下载的子进程一起带走，而新进程一起来就要拿新 CLI 做版本体检。
      await cliUpdate;

      studioRestartScheduled = await this.restartServices(report, async (target) => {
        const tAct = Date.now();
        await this.activateAndRestart("build", sha, dist, gen, () => {
          if (snapshotMs !== null) snapshotMs += Date.now() - tAct;
          const prep: RestartPrep = { engineBuildMs, studioBuildMs, cliUpdateMs, cliChanged, snapshotMs, totalMs: Date.now() - t0 };
          this.restartStudio({ restartMode: "build", memoryTarget: target, prep });
        });
      });
      return true;
    } catch (err) {
      report({ stage: "studio_restart_failed", detail: err instanceof Error ? err.message : String(err) });
      return true;
    } finally {
      // T320 · 回滚换上去的 prev：意图发出了 ⇒ 删掉换下来的那一份；没发出（marker / pm2 / 自重启失败、意外抛）⇒ 它换回装机根，
      // 装机根上的产物、正在跑的进程、live / active.json 重新说同一个 build（两个方法都不抛、只生效一次）
      // 已知缺口（本机记忆服务那一形态）：`pm2 restart genkiai-memory` 已经成功、之后 Studio 自重启失败 ⇒ 这里把产物撤回原来那一份，
      // 但 genkiai-memory 已经按恢复的那一代起来了，没有再重启一次去对齐。母舰的记忆服务在远程（不走 pm2 那一步）；要修得在 undo 之后再协调重启它，暂缓 —— 记在 AUDIT 的 Carry-over。
      if (installed) await (studioRestartScheduled ? installed.finish() : installed.undo());
      // T320 · Studio 自重启没排上（build / 后半程 / 恢复失败）⇒ 这一次拍进 pending 的那一代没上过线，删掉：live / prev 原样，下一次不会把它升成 prev
      if (!studioRestartScheduled && this.builds) {
        await this.builds.discard().catch((err: unknown) => log.warn("build snapshot not discarded (retry overwrites it)", { step: "discard", err: err instanceof Error ? err.message : String(err) }));
      }
      // build 失败的早退路径：锁要等 CLI 更新也收尾才放，否则 owner 立刻重试会叠出第二份并发更新。
      await cliUpdate;
      // A successful self-restart intentionally keeps the latch closed during the short
      // acknowledgement window. All failure paths reopen it so the owner can retry.
      if (!studioRestartScheduled) this.active = false;
    }
  }

  /**
   * T320 · 激活点：后半程每一步都过、Studio 自重启意图发出之前。快照库激活（失败只 warn：快照与版本戳是附带的账，不挡重启）→ `issue`（发意图）；
   * `issue` 抛 ⇒ 激活整份撤回（live / prev / active.json 换回原样、pending 删掉）再抛给 restartServices（studio_restart_failed）；排上了 ⇒ 删掉被挤下来的那一代。
   * sha 或指纹取不到 ⇒ 不写 active.json（旧戳的指纹对不上新产物，启动时自然退回 HEAD）。
   */
  private async activateAndRestart(kind: BuildActivationKind, sha: string | null, dist: string | null, gen: string | null, issue: () => void): Promise<void> {
    let activation: BuildActivation | null = null;
    if (this.builds) {
      const stamp: ActiveBuild | null = sha && dist ? { sha, activatedAt: Date.now(), source: kind, dist } : null;
      try {
        activation = await this.builds.activate(kind, stamp, gen);
      } catch (err) {
        log.warn("build snapshot failed (restart continues)", { step: "activate", err: err instanceof Error ? err.message : String(err) });
      }
    }
    try {
      issue();
    } catch (err) {
      await activation?.undo();
      throw err;
    }
    await activation?.finish().catch((err: unknown) => log.warn("build snapshot cleanup failed (next restart clears it)", { step: "finish", err: err instanceof Error ? err.message : String(err) }));
  }

  /**
   * build / rollback 两条路的后半程：记忆服务在本机 ⇒ marker + `pm2 restart genkiai-memory`；然后 Studio 自重启（`restart` 激活快照并发意图）。
   * 返回 Studio 自重启排上了没有（false ⇒ 某一步失败，已经 report 过）。
   */
  private async restartServices(report: (event: MainRestartEvent) => void, restart: (memoryTarget: "remote" | "local") => Promise<void>): Promise<boolean> {
    // 2026-09-11 · 记忆服务搬到云上专用机：记忆地址解析到**非回环**主机 = 远程记忆 ⇒ 本机再没有要重启的记忆进程，
    // 跳过 marker 与 `pm2 restart genkiai-memory`（根 build 仍跑：dist/skills 是 Studio 席位在用的）。回落回环 ⇒ 原样：本机记忆服务与 Studio 协调重启。
    // AUDIT fc8e2da8 #2：判据与 `loadConfig` 同源（`resolveMemoryTarget`：env → 文件内容 → 回环），不再只看文件在不在——
    // env-only 远程曾会去重启已删掉的本机进程、空 / 坏 / 回环内容的文件曾会漏掉该重启的本机进程。
    const memoryTarget = resolveMemoryTarget(this.repoRoot);
    if (!memoryTarget.remote) {
      // The memory service consumes this marker after boot to word its owner receipt as a
      // coordinated restart. Write it only after every build passed so a broken build can
      // never cycle a production process.
      try {
        this.marker.write();
      } catch (err) {
        report({ stage: "marker_failed", detail: err instanceof Error ? err.message : String(err) });
        return false;
      }

      report({ stage: "restarting_engine" });
      const engineRestart = await this.runner("pm2", ["restart", "genkiai-memory", "--update-env"], this.repoRoot);
      if (!engineRestart.ok) {
        try {
          this.marker.clear();
        } catch {
          // Missing/unwritable marker is already represented by the restart failure.
        }
        report({ stage: "engine_restart_failed", detail: engineRestart.tail });
        return false;
      }
    } else {
      // T260(3) · 每次重启都一样的事实不占默认通道；`memoryTarget: remote` 随自重启意图进 kill intent 行
      log.debug("memory service is remote — skipping local engine restart", { url: memoryTarget.url, source: memoryTarget.source });
    }

    // 2026-08-21 · T60 的 usage monitor 追加重启已随 `claude-usage-monitor` 进程退役整块
    // 删除（Studio 下游全部吃 account-usage.ts 的采集缓存，状态文件零读者）。

    report({ stage: "restarting_studio" });
    try {
      await restart(memoryTarget.remote ? "remote" : "local");
      return true;
    } catch (err) {
      report({ stage: "studio_restart_failed", detail: err instanceof Error ? err.message : String(err) });
      return false;
    }
  }
}
