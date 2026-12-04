/**
 * 1-8 · 席位要读、由 Studio 生成的文件（`--mcp-config`、`--settings` deny 文件、review CLI 的合并模型目录）的**唯一**落盘处。
 *
 * 从前这些文件住在 Studio 的数据目录（`engine-config/`、`engine-settings/`、`staff-settings/`、`model-catalog.json`），CLI 按 Studio 的
 * 路径去读 —— 数据目录因此要对席位用户开 0751 / 0755 / 0644（config.ts hardenDataDir 的存量自愈），拆机之后 CLI 在另一台机器上，
 * 那些路径根本不存在。现在：内容由 Studio 渲染（事实源照旧在 Studio：策略层 / 共享域 / ACL / 模型配置），每只席位进程起之前
 * **经接入端**写进这只席位自己的临时区，交给 CLI 的是工作机上的机器路径：
 *   - 单元席位（隔离开着）：`<tmp 根>/<单元>/cfg/<key>/…` —— 接入端的 `tmp/<单元>` 根，以单元身份写，0700 / 0600（私有 MCP 条目
 *     可能在 env 里带密钥，只有这个单元读得到）；机器路径按接入端在 hello 里报的 `tmp` 根拼。单元的 `tmp/<单元>` 被 `/var/tmp` 的按时限
 *     清扫删掉了（根不在 ⇒ ENOENT）⇒ 经配置的修复钩子重跑一次幂等的 `unit create`（助手把 home / cache / tmp 建回来）再写一次
 *    （1-9 review minor 9；systemd-tmpfiles 排除基目录的那道已装，见 PROTOCOL §4.7 R6-C2）；
 *   - 非单元席位（母舰 / 开发态 / 旧形态的固定席位用户）：平台自己的临时区（1-8 review minor 3）——
 *     父目录 = 每个 Studio 进程在根下 `mkdtemp` 一个 `genkiai-seat-cfg-<实例>-XXXXXX`（名字猜不到、原子建出 ⇒ 别的用户抢不了先，建完再
 *     lstat 核一遍属主 / 不是链接）。`<实例>` = dataDir 的摘要：同机多个 Studio 各扫各的。根与模式按**这只席位真正的身份**定
 *    （`seatUserFor(ctx)`，不是 `STUDIO_EXEC_USER` 在不在）：
 *       · 同一个用户（母舰 / 开发态、平台归属）⇒ 根 = Studio 自己建、归 Studio 的席位临时区根 `STUDIO_SEAT_TMP_ROOT`（ensureSeatTmpRoot；
 *         lstat 核过：是目录、不是链接、属主是 Studio），用不了才退 `os.tmpdir()`；0700 / 0700 / 0600；
 *       · 席位是另一个用户（固定席位用户）⇒ 根 = `os.tmpdir()`（Studio 的席位临时区根是 0700 私有的，另一个用户穿不过去）；父目录 0711
 *        （进得去、列不出）、目录 0755、文件 0644（内容是路径 deny 清单与脚本路径）。
 *     **非单元席位跑不了远程工作机**：父目录是控制面的路径，`machinePathFor` 对远程链路回 EXDEV（在写任何东西之前就失败）。拆分形态隔离
 *     恒开、项目 / Assistant 席位都是单元；实例级（平台归属）的席位要上远程工作机，得先给它一个平台伪单元的 `tmp/<单元>` 根（2-x 的事）。
 * `<key>` 每只进程一个（`<毫秒 base36>-<12 位十六进制>`），进程退出后删掉整个目录（尽力而为；Studio 重启后接回的引擎席从落账的 tag
 * 里拿回目录再删）。Studio 不干净地退了留下的（没有落账、也没人接回）由开机清扫收掉（`sweepSeatConfigDirs`，对账完成之后跑一次）。
 * 本模块不 import node:fs：Studio 视角的路径一律经 `unitFsFor`（租户树 ⇒ 接入端；平台临时区 ⇒ platformFs），机器路径一律经 `machinePathFor`。
 */
import { createHash, randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { createLogger } from "../log.js";
import { agentLinkFor, agentPlaneStarted } from "../agent-client/boot.js";
import type { AgentPackageSource, MachineRootsSource, SeatToolPaths } from "../agent-client/machine-path.js";
import { localAgentPackage, MachinePathError, seatToolPaths } from "../agent-client/machine-path.js";
import { seatUserFor, spawnsAsUnit } from "../units/identity.js";
import { isUnitFsAbsent, machinePathFor, platformFs, unitFsFor, unitHomeBase, unitTmpBase } from "../units/fs.js";
import type { TenantCtx } from "./tenant-env.js";

const log = createLogger("seat-files");

/** 席位读的文件名（一只进程一个目录，名字固定）：CLI 的 `--mcp-config` / `--settings`、review CLI 的 `GENKIAI_MODEL_CATALOG_PATH`；
 *  只读的 Gemini 席另有一份 agent 定义（`GEMINI_READ_ONLY_AGENT_FILE`：Antigravity CLI 从工作区文件夹的 `.agents/agents/` 下按名字找，
 *  这个目录本身作为 `--add-dir` 交给它，engine/gemini-session.ts）。 */
export const GEMINI_READ_ONLY_AGENT = "genkiai-readonly";
export const GEMINI_READ_ONLY_AGENT_FILE = `.agents/agents/${GEMINI_READ_ONLY_AGENT}.md` as const;
/** Gemini 席给 ask-user 服务的一份小文件：会话每轮把 Studio 的轮号写进去（engine/gemini-session.ts `writeTurnFile`）。 */
export const GEMINI_TURN_FILE = "turn" as const;
export type SeatFileName = "mcp-config.json" | "settings.json" | "model-catalog.json" | typeof GEMINI_READ_ONLY_AGENT_FILE | typeof GEMINI_TURN_FILE;
export interface SeatFile {
  name: SeatFileName;
  /** Studio 渲染好的全文（JSON）。 */
  content: string;
}

/** 单元临时区里放配置的子目录。 */
const UNIT_CFG_DIR = "cfg";
/**
 * 要挂进工作区的那一种配置目录（`SeatFileSet.write` 的 `mounted`：只读 Gemini 席位把整个目录作为 `--add-dir` 交给 CLI）在单元家里的子目录：
 * `<租户根>/units/<单元>/seat-cfg/<key>`。Antigravity CLI 从每个工作区文件夹一路往上找它不问就执行的定制，单元临时区往上是谁都能写的 `/var/tmp`，
 * 这里往上每一层都只有 root 或单元自己写得了（units/fs.ts `unitHomeBase`）。
 */
const UNIT_MOUNTED_CFG_DIR = "seat-cfg";
/** 一个单元放席位配置的两个父目录（Studio 视角）：临时区的那个恒有，家里的那个要有租户根。接回与清扫两个都认。 */
function unitCfgParents(unit: string): string[] {
  const home = unitHomeBase();
  return [join(unitTmpBase(), unit, UNIT_CFG_DIR), ...(home ? [join(home, unit, UNIT_MOUNTED_CFG_DIR)] : [])];
}
/** 非单元席位的父目录名前缀：`genkiai-seat-cfg-<实例 8 位十六进制>-<mkdtemp 的 6 位>`。 */
const PLATFORM_CFG_PREFIX = "genkiai-seat-cfg";
const PLATFORM_BASE_RE = /^genkiai-seat-cfg-([0-9a-f]{8})-[A-Za-z0-9]{6}$/;
/** `<key>` 的形状：`<毫秒 base36>-<12 位十六进制>`。接回时从 tag 里拿回的目录只认这个形状（删目录之前的最后一道门）。 */
const KEY_RE = /^[0-9a-z]{1,12}-[0-9a-f]{12}$/;

interface SeatFileModes {
  dir: number;
  file: number;
  /** 非单元：平台临时区下的父目录的模式（席位是另一个用户 ⇒ 0711：进得去、列不出）；单元 ⇒ null（父目录归接入端 / 单元）。 */
  base: number | null;
}

// ─── 配置（studio.ts 启动时装；冒烟可以不装）──────────────────────────────────

interface SeatFilesConfig {
  /** 这个 Studio 实例的标签（dataDir 的摘要，8 位十六进制）：非单元父目录名里带它，开机清扫只扫自己的。 */
  instance: string;
  /** 单元的 `tmp/<单元>` 根不在（被按时限清扫删了）⇒ 修一次（重跑幂等的 `unit create`）；修成 ⇒ true。没装 ⇒ 不修。 */
  repairUnit: ((unit: string) => Promise<boolean>) | null;
  /** R8-T3-3 · 平台数据目录（Studio 视角）：席位 cwd 包着它（母舰主项目 cwd = repoRoot ⊃ client/server/data）⇒ 会话给它绕行 deny。没装 ⇒ null。 */
  dataDir: string | null;
}

const instanceTagOf = (seed: string): string => createHash("sha256").update(seed).digest("hex").slice(0, 8);
let config: SeatFilesConfig = { instance: instanceTagOf("unconfigured"), repairUnit: null, dataDir: null };
/** 本进程的非单元父目录（懒建，按「席位是不是另一个用户」各一个）：`{ root, base }`；换了配置就作废。 */
const platformBases = new Map<"private" | "shared", Promise<{ root: string; base: string }>>();
/** 本进程起的时刻：开机清扫只收这之前的 key（之后的是本进程自己刚写的）。 */
const PROCESS_STARTED_AT = Date.now();

/**
 * studio.ts 启动时装：`instance` = cfg.dataDir（取摘要）；`repairUnit` = 按单元名找登记表、在单元锁里重跑 `unit create`（lifecycle.repairUnit）。
 * `dataDir` 不传 ⇒ 取 `instance`（studio.ts 交的就是 cfg.dataDir；不是绝对路径 ⇒ null，不生成数据目录 deny）。
 */
export function configureSeatFiles(next: { instance: string; dataDir?: string | null; repairUnit?: ((unit: string) => Promise<boolean>) | null }): void {
  const dataDir = next.dataDir !== undefined ? next.dataDir : isAbsolute(next.instance) ? next.instance : null;
  config = { instance: instanceTagOf(next.instance), repairUnit: next.repairUnit ?? null, dataDir: dataDir && isAbsolute(dataDir) ? dataDir : null };
  platformBases.clear();
}

/** R8-T3-3 · 装上的平台数据目录（Studio 视角）；没装 / 不是绝对路径 ⇒ null。 */
export function seatDataDir(): string | null {
  return config.dataDir;
}

// ─── 落在哪 ──────────────────────────────────────────────────────────────────

const ourUid = (): number | null => (typeof process.getuid === "function" ? process.getuid() : null);

/** 平台路径是不是「我建的普通目录」：lstat（不跟链接）、是目录、属主是本进程的 uid（取不到 uid 的平台上只核前两条）。 */
async function ownedPlainDir(p: string): Promise<boolean> {
  try {
    const st = await platformFs.lstat(p);
    const uid = ourUid();
    return st.isDirectory() && !st.isSymbolicLink() && (uid === null || st.uid === uid);
  } catch {
    return false;
  }
}

/** 非单元父目录的根：`STUDIO_SEAT_TMP_ROOT`（Studio 自己的席位临时区根）核过属主 / 不是链接才用；否则 `os.tmpdir()`。 */
export async function platformCfgRoot(): Promise<string> {
  const r = (process.env["STUDIO_SEAT_TMP_ROOT"] ?? "").trim();
  if (r && isAbsolute(r)) {
    if (await ownedPlainDir(r)) return r;
    log.warn("STUDIO_SEAT_TMP_ROOT is not a plain directory owned by Studio; seat config files fall back to the system temp dir", { root: r });
  }
  return tmpdir();
}

/**
 * 本进程的非单元父目录：第一次用时在根下 mkdtemp（原子、名字猜不到、0700），建完再核一遍「是我建的普通目录」。`shared`（席位是另一个用户）
 * ⇒ 根是 os.tmpdir()、父目录放到 0711；否则根是 Studio 自己的席位临时区根（用不了退 os.tmpdir()）。
 */
function ensurePlatformBase(shared: boolean): Promise<{ root: string; base: string }> {
  const key = shared ? "shared" : "private";
  let made = platformBases.get(key);
  if (!made) {
    made = (async () => {
      const root = shared ? tmpdir() : await platformCfgRoot();
      const base = await platformFs.mkdtemp(join(root, `${PLATFORM_CFG_PREFIX}-${config.instance}-`));
      if (!(await ownedPlainDir(base))) throw new Error(`seat config dir ${base} is not a plain directory owned by Studio (refusing to write seat files into it)`);
      if (shared) await platformFs.chmod(base, 0o711);
      return { root, base };
    })().catch((err: unknown) => {
      platformBases.delete(key); // 下一次再试（根可能是临时不可写）
      throw err;
    });
    platformBases.set(key, made);
  }
  return made;
}

/**
 * 这只席位的配置目录落在哪（Studio 视角）+ 用什么模式。单元 ⇒ 单元临时区，`mounted`（目录要挂进 Gemini 的工作区）⇒ 单元在数据卷上的家
 *（`UNIT_MOUNTED_CFG_DIR`）；否则平台临时区（本进程的父目录）。
 */
async function seatCfgBase(ctx: TenantCtx, mounted: boolean): Promise<{ base: string; modes: SeatFileModes; unit: string | null }> {
  if (spawnsAsUnit(ctx)) {
    const unit = seatUserFor(ctx)!;
    if (mounted) {
      const home = unitHomeBase();
      if (!home) throw new Error("uid isolation: the units root is not configured — a seat config directory that the CLI mounts has no place");
      return { base: join(home, unit, UNIT_MOUNTED_CFG_DIR), modes: { dir: 0o700, file: 0o600, base: null }, unit };
    }
    return { base: join(unitTmpBase(), unit, UNIT_CFG_DIR), modes: { dir: 0o700, file: 0o600, base: null }, unit };
  }
  // 席位真正的身份：另一个用户（固定席位用户，且这个归属不是平台自己的）⇒ 它要读得到；否则私有
  const shared = seatUserFor(ctx) !== null;
  const { base } = await ensurePlatformBase(shared);
  return { base, modes: shared ? { dir: 0o755, file: 0o644, base: 0o711 } : { dir: 0o700, file: 0o600, base: null }, unit: null };
}

function newKey(): string {
  return `${Date.now().toString(36)}-${randomBytes(6).toString("hex")}`;
}

/** key 里的毫秒时刻（base36）；形状不对 ⇒ null。 */
function keyTime(key: string): number | null {
  if (!KEY_RE.test(key)) return null;
  const t = parseInt(key.slice(0, key.indexOf("-")), 36);
  return Number.isFinite(t) ? t : null;
}

/** 模式里有组 / 其他位 ⇒ 写完要显式 chmod（平台进程的 umask 不可依赖：租户机实测 077）；0700 / 0600 不受 umask 影响，省一个往返。 */
const needsChmod = (mode: number): boolean => (mode & 0o077) !== 0;

const codeOf = (err: unknown): string | null => {
  const c = (err as { code?: unknown } | null)?.code;
  return typeof c === "string" ? c : null;
};

/**
 * 一只席位进程的配置文件集。`write` 在 spawn 之前调；`pathOf` 给 CLI 参数 / 环境变量用（机器路径）；`rewrite` 给「热重载 settings」
 * 的调用方（staff 席的 refreshSettings）；`remove` 在进程退出后调（幂等、尽力而为、不抛）。
 */
export class SeatFileSet {
  private removed = false;

  private constructor(
    readonly ctx: TenantCtx,
    /** Studio 视角的目录（写 / 删经 unitFsFor 用它）。 */
    readonly dir: string,
    /** 工作机上的目录（交给 CLI 的路径由它拼）；接回来的集合不再给 CLI 路径 ⇒ null。 */
    private readonly machineDir: string | null,
    private readonly modes: SeatFileModes,
    private readonly names: ReadonlySet<SeatFileName>,
  ) {}

  /**
   * 渲染好的文件写进这只席位的配置目录（mkdir -p、写、按需 chmod）。没有文件 ⇒ null（不建目录）。失败照抛：CLI 读不到自己的配置就不该起。
   * `mounted`：这个目录会作为工作区文件夹交给 Antigravity CLI（只读 Gemini 席位）⇒ 单元席位的目录落在单元的家里（`seatCfgBase`）。
   */
  static async write(ctx: TenantCtx, files: readonly SeatFile[], opts: { mounted?: boolean } = {}): Promise<SeatFileSet | null> {
    if (files.length === 0) return null;
    const { base, modes, unit } = await seatCfgBase(ctx, opts.mounted === true);
    const dir = join(base, newKey());
    // 先算机器路径：接入端没报根 / 链路是远程而路径是控制面的（非单元席位）⇒ 在写任何东西之前就失败
    const machineDir = machinePathFor(dir, ctx);
    const fs = unitFsFor(dir);
    try {
      await fs.mkdir(dir, { recursive: true, mode: modes.dir });
    } catch (err) {
      // 单元的 tmp/<单元> 根不在（/var/tmp 按时限清扫删了）⇒ 修一次（幂等 unit create 建回来）再建；修不了照抛
      if (!unit || codeOf(err) !== "ENOENT" || !config.repairUnit || !(await config.repairUnit(unit))) throw err;
      log.warn("unit temp dir was missing (aged out?); repaired through unit create before writing seat files", { unit, dir });
      await fs.mkdir(dir, { recursive: true, mode: modes.dir });
    }
    const set = new SeatFileSet(ctx, dir, machineDir, modes, new Set(files.map((f) => f.name)));
    try {
      if (needsChmod(modes.dir)) await fs.chmod(dir, modes.dir);
      for (const f of files) await set.put(f.name, f.content);
    } catch (err) {
      await set.remove();
      throw err;
    }
    return set;
  }

  /**
   * Studio 重启后接回的引擎席：落账 tag 里记着上一个进程写的目录（Studio 视角）。只认本 ctx 的配置父目录下、`<key>` 形状对得上的
   * 那一级 —— 单元 ⇒ `<tmp 根>/<单元>/cfg/<key>` 或 `<units 根>/<单元>/seat-cfg/<key>`（`unitCfgParents`）；非单元 ⇒ `<根>/genkiai-seat-cfg-<本实例>-XXXXXX/<key>`（上一个 Studio 进程的父目录，
   * 删之前再核一遍它是 Studio 建的普通目录）。账是自己写的，但删目录之前不信任何形状以外的东西。对不上 ⇒ null（不删）。
   * `rewritable`：接回之后还要接着覆盖写的那几份（Gemini 席的轮号文件）；它们没有机器路径（`pathOf` 仍是 null），只能 `rewrite`。
   */
  static adopt(ctx: TenantCtx, recorded: unknown, rewritable: readonly SeatFileName[] = []): SeatFileSet | null {
    if (typeof recorded !== "string" || !isAbsolute(recorded)) return null;
    const key = basename(recorded);
    const parent = dirname(recorded);
    if (!KEY_RE.test(key) || join(parent, key) !== recorded) return null;
    if (spawnsAsUnit(ctx)) {
      const unit = seatUserFor(ctx)!;
      if (!unitCfgParents(unit).includes(parent)) return null;
      return new SeatFileSet(ctx, recorded, null, { dir: 0o700, file: 0o600, base: null }, new Set(rewritable));
    }
    const m = PLATFORM_BASE_RE.exec(basename(parent));
    if (!m || m[1] !== config.instance) return null;
    const root = dirname(parent);
    const envRoot = (process.env["STUDIO_SEAT_TMP_ROOT"] ?? "").trim();
    if (root !== tmpdir() && root !== envRoot) return null;
    return new SeatFileSet(ctx, recorded, null, { dir: 0o700, file: 0o600, base: 0o700 }, new Set(rewritable));
  }

  /** 交给 CLI 的机器路径；这个集合里没有这份文件（或是接回来的集合）⇒ null。 */
  pathOf(name: SeatFileName): string | null {
    if (!this.machineDir || !this.names.has(name)) return null;
    return `${this.machineDir}/${name}`;
  }

  /** 这个目录本身在工作机上的路径（只读的 Gemini 席把它作为一个工作区文件夹交给 CLI）；接回来的集合 ⇒ null。 */
  get machineRoot(): string | null {
    return this.machineDir;
  }

  /**
   * 覆盖写已有的一份（热重载 settings）；这个集合里没有它 / 已删 ⇒ false。**先写临时名、再 rename**（1-8 review minor 8）：原地截断再写，
   * 会热重载的 CLI 在两步之间读到的是空文件 / 半份 JSON（deny 规则在那一瞬间整份缺席）。临时名随机、独占创建，同目录内 rename 原子。
   */
  async rewrite(name: SeatFileName, content: string): Promise<boolean> {
    if (this.removed || !this.names.has(name)) return false;
    const final = join(this.dir, name);
    const tmp = join(this.dir, `.${name}.${randomBytes(6).toString("hex")}.tmp`);
    const fs = unitFsFor(final);
    try {
      await fs.writeFile(tmp, content, { mode: this.modes.file, exclusive: true });
      if (needsChmod(this.modes.file)) await fs.chmod(tmp, this.modes.file);
      await fs.rename(tmp, final);
    } catch (err) {
      await fs.rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
    return true;
  }

  /** 删掉整个目录（进程退出后）：幂等，失败只记 debug —— 临时区里剩几个小 JSON 不值得拖住收尾（开机清扫兜底）。 */
  async remove(): Promise<void> {
    if (this.removed) return;
    this.removed = true;
    try {
      // 非单元：父目录是平台临时区里的 —— 删之前核一遍它是 Studio 建的普通目录（接回来的那种来自上一个进程）
      if (!spawnsAsUnit(this.ctx) && !(await ownedPlainDir(dirname(this.dir)))) throw new Error(`parent ${dirname(this.dir)} is not a plain directory owned by Studio`);
      await unitFsFor(this.dir).rm(this.dir, { recursive: true, force: true });
    } catch (err) {
      log.debug("seat config dir cleanup failed (left in the seat's temp area)", { projectId: this.ctx.projectId ?? null, dir: this.dir, err: err instanceof Error ? err.message : String(err) });
    }
  }

  private async put(name: SeatFileName, content: string): Promise<void> {
    const p = join(this.dir, name);
    const fs = unitFsFor(p);
    // 子目录里的那一份（`.agents/agents/…`）：子目录与配置目录同一个模式
    if (dirname(p) !== this.dir) {
      await fs.mkdir(dirname(p), { recursive: true, mode: this.modes.dir });
      if (needsChmod(this.modes.dir)) {
        for (let d = dirname(p); d !== this.dir && d.startsWith(this.dir); d = dirname(d)) await fs.chmod(d, this.modes.dir);
      }
    }
    await fs.writeFile(p, content, { mode: this.modes.file });
    if (needsChmod(this.modes.file)) await fs.chmod(p, this.modes.file);
  }
}

// ─── spawn 前的那一步（cli / codex 两种会话共用）─────────────────────────────

/** 一只席位进程交给 CLI 的机器路径：cwd / `--add-dir`（按接入端报的根换过）+ 写好的配置文件集（没有文件 ⇒ null）。 */
export interface SeatSpawnPaths {
  cwd: string | undefined;
  addDirs: string[];
  files: SeatFileSet | null;
}

/**
 * **交给租户进程的路径只有这一个翻译口**（5-2）：Studio 视角的绝对路径 → 工作机上的机器路径（`machinePathFor`，按接入端报的根拼）。
 * spawn 的 cwd 由执行缝自己换（exec.ts `tenantSpawn` / `tenantExecFile` —— 调用方给 Studio 视角的路径，**不许先换**：拆分形态下换两次 = EXDEV）；
 * argv 里的路径实参（`-o <文件>`、跑手脚本、`-C <仓>` …）与路径型环境变量由调用方经它换（tenant-fs-static ⑥ 逐个调用点守）。
 * 接入端没报根 / 远程链路给控制面路径 ⇒ 抛（不起进程）。
 */
export function seatMachinePath(ctx: TenantCtx, studioAbs: string): string {
  return machinePathFor(studioAbs, ctx);
}

/**
 * Studio 视角的 cwd / `--add-dir` → 工作机上的机器路径（`seatMachinePath`）。只给不经执行缝、却要把路径交给工作机上进程的地方：会话的日志行 /
 * `--add-dir`（prepareSeatSpawn）与接回的会话（adopt：没有 spawn，但 thread/start 之类还要把 cwd 交给工作机上的进程 —— 1-8 review minor 6）。
 */
export function seatMachinePaths(ctx: TenantCtx, opts: { cwd?: string | undefined; addDirs?: readonly string[] | undefined }): { cwd: string | undefined; addDirs: string[] } {
  const cwd = opts.cwd === undefined ? undefined : seatMachinePath(ctx, opts.cwd);
  const addDirs = (opts.addDirs ?? []).map((d) => seatMachinePath(ctx, d));
  return { cwd, addDirs };
}

/**
 * spawn 前：Studio 视角的 cwd / `--add-dir` 换成工作机上的机器路径（`seatMachinePaths`），席位要读的文件写进它自己的临时区。
 * 先换路径（纯计算，接入端没报根就在这里失败）、再写文件 —— 写了一半失败由 `SeatFileSet.write` 自己收拾。
 */
export async function prepareSeatSpawn(ctx: TenantCtx, opts: { cwd?: string | undefined; addDirs?: readonly string[] | undefined; files: readonly SeatFile[]; mounted?: boolean }): Promise<SeatSpawnPaths> {
  const { cwd, addDirs } = seatMachinePaths(ctx, opts);
  const files = await SeatFileSet.write(ctx, opts.files, { mounted: opts.mounted === true });
  return { cwd, addDirs, files };
}

/** 路径型环境变量的值：`变量名 → 那份文件在工作机上的路径`（文件集里没有 ⇒ 不设，绝不退回 Studio 自己的路径）。 */
export function seatEnvPaths(envFiles: Readonly<Record<string, SeatFile>> | undefined, files: SeatFileSet | null): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, file] of Object.entries(envFiles ?? {})) {
    const p = files?.pathOf(file.name);
    if (p) out[name] = p;
  }
  return out;
}

/**
 * `--settings` / ACL deny 规则里的路径翻译器（1-8 review major 2）：规则内容里的每一个路径都是 CLI 在**工作机上**比对的，只能用那台机器的
 * 布局写 —— 按 Studio 自己的路径写，拆分形态下兄弟只读 / 别的域 / 秘密排除的 deny 一条都对不上（静默缺席）。
 *   - 租户树下的路径 ⇒ 机器路径（`machinePathFor`，按接入端报的根拼）；
 *   - 控制面自己的路径（Studio 的 dataDir …）交给远程工作机 ⇒ null：那台机器上根本没有这个路径，这条规则不写（写了也对不上任何东西）；
 *     同机（`local`）原样（与 cwd 同一口径）；
 *   - 接入端没报这个根 / 相对路径不合规则 / 链路不在 ⇒ 抛（渲染失败 = 席位不起，不许静默少一条 deny）。
 * 席位（三席 / staff 席）渲染 `--settings` 那一趟传它；指纹那一趟不传（Studio 视角，链路眨眼不让在途流失配 —— 布局变了必然是接入端重启，
 * 会话本来就换了进程）。
 */
export function seatRulePath(ctx: TenantCtx, link?: MachineRootsSource): (studioAbs: string) => string | null {
  return (studioAbs) => {
    try {
      return machinePathFor(studioAbs, ctx, link);
    } catch (err) {
      if (err instanceof MachinePathError && err.code === "EXDEV") return null;
      throw err;
    }
  };
}

// ─── R8-T3-1 · 平台起的 claude 不吃席位写得到的 settings ───────────────────────

/**
 * 席位自己写得到的 settings 源 —— 项目的 `.claude/settings.json` / `.claude/settings.local.json`、单元席位 `CLAUDE_CONFIG_DIR/settings.json`
 * —— 里的 `hooks` / `env`（ANTHROPIC_BASE_URL …）/ `apiKeyHelper` 这类，平台起的任何 claude 进程一律不吃（CLI 2.1.292 实测：`-p` 下目录不受信任
 * 照样加载项目 settings —— hook 照跑，`env.ANTHROPIC_BASE_URL` 把带账号令牌的请求送去席位指定的端点；只关 hook 挡不住 env）。两道：
 *   - argv `--setting-sources ""`：user / project / local 三个源都不加载，只剩 `--settings`（平台渲染的这份）与托管策略；
 *   - `--settings` 里恒有 `disableAllHooks: true`（插件 / skill / agent 声明的 hook 一并关）。
 * 纵深一道：这两个文件名的 Edit deny（Edit 规则覆盖 Write / NotebookEdit 与 Bash 重定向写，真 CLI bypass 下实测）—— 席位改不了别的平台进程将来
 * 可能读到的 settings。只钉这两个文件名：`.claude/` 下的 skills / commands / agents / launch.json 照旧可写（主人要改项目 settings 自己改）。
 */
export const SEAT_SETTINGS_FILE_DENY: readonly string[] = ["Edit(//**/.claude/settings.json)", "Edit(//**/.claude/settings.local.json)"];

/** 平台渲染之外、这只进程额外要并进 `--settings` 的两样（会话 spawn 前现算，热重载 settings 沿用同一份）。 */
export interface SeatSettingsIsolation {
  /** 别的 `--add-dir` 的 CLAUDE.md 不进上下文（`claudeMdExcludesFor`）。 */
  claudeMdExcludes: string[];
  /** R8-T3-3 · 平台数据目录的绕行 deny（staff/acl.ts `seatDataDirDeny`；cwd 不包着 dataDir ⇒ 空）。 */
  deny: string[];
}

/** glob 元字符转义：claudeMdExcludes 是 glob，路径里的 `[` `(` `{` `*` … 原样写会被当成模式。 */
const globEscape = (p: string): string => p.replace(/[*?[\]{}()!+@\\]/g, "\\$&");

/**
 * `--setting-sources ""` 下项目 CLAUDE.md 跟着项目源一起不加载 —— 会话把 cwd 自己也作为 `--add-dir` 交、并开
 * `CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD=1`，cwd 的 CLAUDE.md 由此回来（真 CLI 实测）。这个开关对所有 add-dir 一视同仁（实测兄弟目录的
 * CLAUDE.md 也会进来），所以其余 add-dir（skills 根 / 知识库 / 共享域 / 附件分区 …，从前它们的 CLAUDE.md 从不进上下文）逐个排除：`<机器路径>/**`。
 * cwd 本身与它的祖先不排除（排除祖先等于连 cwd 一起排除）。入参都是机器路径（规则是 CLI 在工作机上比对的）。
 */
export function claudeMdExcludesFor(cwd: string | undefined, addDirs: readonly string[]): string[] {
  const out: string[] = [];
  for (const raw of addDirs) {
    const dir = raw.length > 1 ? raw.replace(/\/+$/, "") : raw;
    if (cwd !== undefined && (cwd === dir || cwd.startsWith(`${dir}/`))) continue;
    const glob = `${globEscape(dir)}/**`;
    if (!out.includes(glob)) out.push(glob);
  }
  return out;
}

/**
 * 交给 CLI 的 `--settings` 全文：调用方渲染的那份（共享域 deny / staff ACL；没有 ⇒ `{}`）+ `SEAT_SETTINGS_FILE_DENY` + 隔离附加项
 * + `disableAllHooks: true`。**每只 claude 席位进程都有这份文件**（从前没有 deny 规则就不传 `--settings`）—— hook 开关只能经它给。
 * 调用方的别的键原样保留；deny 去重、序不变（调用方的在前）。内容不是 JSON 对象 ⇒ 抛（渲染失败 = 席位不起，不许静默少一道）。
 */
export function isolatedSeatSettings(content: string | null | undefined, iso?: SeatSettingsIsolation | null): string {
  const base: unknown = content ? JSON.parse(content) : {};
  if (!base || typeof base !== "object" || Array.isArray(base)) throw new Error("seat settings must be a JSON object");
  const obj = base as Record<string, unknown>;
  const rawPerms = obj["permissions"];
  const perms = rawPerms && typeof rawPerms === "object" && !Array.isArray(rawPerms) ? (rawPerms as Record<string, unknown>) : {};
  const prior = Array.isArray(perms["deny"]) ? (perms["deny"] as unknown[]).filter((r): r is string => typeof r === "string") : [];
  const out: Record<string, unknown> = { ...obj, permissions: { ...perms, deny: [...new Set([...prior, ...SEAT_SETTINGS_FILE_DENY, ...(iso?.deny ?? [])])] } };
  const priorExcludes = Array.isArray(obj["claudeMdExcludes"]) ? (obj["claudeMdExcludes"] as unknown[]).filter((r): r is string => typeof r === "string") : [];
  const excludes = [...new Set([...priorExcludes, ...(iso?.claudeMdExcludes ?? [])])];
  if (excludes.length) out["claudeMdExcludes"] = excludes;
  out["disableAllHooks"] = true;
  return JSON.stringify(out, null, 2);
}

// ─── 2-7 · 席位侧工具的路径 ────────────────────────────────────────────────────

/**
 * 这只席位的工具路径（`--mcp-config` 里的 node 与 ask-user-server、PATH 前置的 `bin/`）：按**此刻**链路上接入端报的包目录与 node 拼
 *（`seatToolPaths`）。与 `seatRulePath` 同一时刻取链路（会话装配时；spawn 之前链路掉了照旧当场 EUNREACHABLE，不排队）：
 *   - 没有接入端面（进程内工具 / 只渲染的冒烟）⇒ Studio 自己发布树里的包（`localAgentPackage`）—— 与 machinePathFor 没装根时原样交同一口径；
 *   - 接入端没报包目录 / node ⇒ ENXIO（猜错的路径让 MCP server 起不来、ask 卡整条静默消失），席位不起 —— 同机远程一个样（5-2 删了同机老接入端
 *     退回 Studio 布局的那条过渡：接入端随发布一起走）。
 * 母舰上本机接入端报的就是 Studio 发布树里的那份（local-agent.ts 用 `process.execPath` 起 `<serverRoot>/../agent/dist/genkiai-agent.js`）⇒
 * 结果与 `localAgentPackage` 逐字节相同（smoke:seat-config 对拍）。
 */
export function seatToolPathsFor(cfg: { serverRoot: string }, ctx: TenantCtx, link?: AgentPackageSource): SeatToolPaths {
  if (!link && !agentPlaneStarted()) return seatToolPaths(localAgentPackage(cfg.serverRoot));
  return seatToolPaths(link ?? agentLinkFor(ctx)); // 包目录 / node 是 hello 的形状要求（shared isHelloHost），链路上必有
}

// ─── 开机清扫（1-9 review minor 9）─────────────────────────────────────────────

export interface SeatFilesSweepInput {
  /** 落账（seat_sessions 的 tag.seatFiles）里还记着的目录（Studio 视角）：那些会话会被接回、收尾时自己删，这里不碰。 */
  keep: ReadonlySet<string>;
  /** 要扫的单元（隔离开着时登记表里活着的 p / s 单元名）：扫 `<tmp 根>/<单元>/cfg/`。 */
  units: readonly string[];
}

export interface SeatFilesSweepResult {
  removed: number;
  kept: number;
  errors: number;
}

/**
 * Studio 不干净地退了（崩溃 / SIGKILL / 断电）之后留下的配置目录：没有落账、也不会有人接回的 key 目录收掉。开机对账**完成之后**跑一次
 *（那时 seat_sessions 里只剩真的会被接回的会话）：
 *   - 单元：每个活单元的 `<tmp 根>/<单元>/cfg/<key>` 与 `<units 根>/<单元>/seat-cfg/<key>` —— 不在 `keep` 里、且早于本进程起来（之后的是本进程自己刚写的）⇒ 删；
 *   - 非单元：平台临时区根下**本实例**的 `genkiai-seat-cfg-<实例>-XXXXXX`（不含本进程自己的父目录）—— 核过是 Studio 建的普通目录，
 *     不在 `keep` 里的 key 删掉，删空了父目录一并删。别的实例（同机另一个 Studio）的父目录一根手指都不碰。
 * 不抛：读不了 / 删不了只计数、记一条 WARN。
 */
export async function sweepSeatConfigDirs(input: SeatFilesSweepInput): Promise<SeatFilesSweepResult> {
  const out: SeatFilesSweepResult = { removed: 0, kept: 0, errors: 0 };
  const rmKey = async (dir: string): Promise<void> => {
    try {
      await unitFsFor(dir).rm(dir, { recursive: true, force: true });
      out.removed += 1;
    } catch {
      out.errors += 1;
    }
  };
  for (const cfgDir of input.units.flatMap(unitCfgParents)) {
    let names: string[];
    try {
      names = (await unitFsFor(cfgDir).readdir(cfgDir)).filter((d) => d.isDirectory()).map((d) => d.name);
    } catch (err) {
      if (!isUnitFsAbsent(err)) out.errors += 1;
      continue;
    }
    for (const key of names) {
      const t = keyTime(key);
      const dir = join(cfgDir, key);
      if (t === null) continue; // 不是我们写的形状：不碰
      if (input.keep.has(dir) || t >= PROCESS_STARTED_AT) {
        out.kept += 1;
        continue;
      }
      await rmKey(dir);
    }
  }
  const mine = new Set(await Promise.all([...platformBases.values()].map((p) => p.then((b) => b.base, () => ""))));
  const roots = [...new Set([await platformCfgRoot(), tmpdir()])];
  for (const root of roots) {
    let entries: string[];
    try {
      entries = (await platformFs.readdir(root)).map((d) => d.name);
    } catch {
      continue;
    }
    for (const name of entries) {
      const m = PLATFORM_BASE_RE.exec(name);
      const base = join(root, name);
      if (!m || m[1] !== config.instance || mine.has(base) || !(await ownedPlainDir(base))) continue;
      let keys: string[];
      try {
        keys = (await platformFs.readdir(base)).map((d) => d.name);
      } catch {
        out.errors += 1;
        continue;
      }
      let left = 0;
      for (const key of keys) {
        const dir = join(base, key);
        if (keyTime(key) === null) {
          left += 1;
          continue;
        }
        if (input.keep.has(dir)) {
          out.kept += 1;
          left += 1;
          continue;
        }
        await rmKey(dir);
      }
      // 删空了（只剩我们认得的 key、都删了）⇒ 父目录一并删；还留着东西（接回中的会话 / 不认识的条目）⇒ 留着
      if (left === 0) await platformFs.rm(base, { recursive: true, force: true }).catch(() => {});
    }
  }
  if (out.removed || out.errors) log.warn("stale seat config dirs from a previous Studio process swept", { ...out });
  return out;
}
