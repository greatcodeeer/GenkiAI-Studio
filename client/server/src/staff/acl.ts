/**
 * staff 席位的**工具层 deny 生成器**（T109 面A，rubric R1④；2026-09-24 Ethan 拍板「白名单那套整个退役，先拉到和 project 席相同权限」）。
 *
 * 席位与项目三席（引擎 / chat / cron）同款：**bypassPermissions + 只有 deny 的 `--settings`**。CLI 2.1.274 实测 deny 在 bypass 下照样生效
 * （Read 工具与 Bash 里 cat / head / sed 这类文件命令都拦；Edit deny 拦 Write），allow 在 bypass 下没有意义 —— 所以这里**不再生成 allow**，
 * 白名单（可见项目逐项 allow / skills 读 allow / MCP 工具名 / Bash 整类 allow / WebFetch·WebSearch）与 `acceptEdits` 的 fail-closed 缺省一并退役。
 * 从前白名单只保护 Read / Glob / Grep / Write / Edit 五个工具，Bash 早已整类放行、Bash 里的文件命令只受 deny 约束（AUDIT f2e3c27a #1
 * 的「超帽静默跳过 = 兄弟对 Bash 文件命令敞开」正是这一半），所以退役白名单不是新开口子，是把两条路对齐到同一个 deny 面。
 *
 * deny 面（「世界减去我的」，每轮按主人可见集合 + 一次 readdir 现算，生成物的 sha256 进流指纹）：
 *   - 不可见 project：六个文件工具整树 deny；不可见项目路径**包着**席位必需根（母舰 / 租户机的主项目 path = repoRoot）时改走
 *     绕行 deny —— 沿祖先链逐层 deny 兄弟条目、必需根本身与祖先不 deny（2026-09-12，见 `collectAround`）；
 *   - 不可见共享域目录（含 `.retired-*` 封存目录与杂散目录，manager.domainRootsFor 经 listSharedRootDirs 取全集）：六工具 deny；
 *   - skills 根（内置 + 自定义）：写 deny（只读不变量）；本房 uploads 分区：写 deny（附件是主人给的输入，不是工作区）；
 *   - **平台私有根**（2026-09-24 拍板加的三条，一次 readdir 枚举）：`dataDir`（studio.db / secrets / account / model-config / .p8 …）、
 *     `uploadsRoot` 下别的房间的分区、`staffRoot` 下别的席位目录 —— 与绕行 deny 同一套走法：根里住着自己的东西（本房 uploads 格 /
 *     自己的席位目录 / 自定义 skills 根）就沿祖先链 deny 兄弟，否则整树 deny；枚举失败整树 deny（fail closed）。
 *   - 本机 Bash：整类可用、无沙箱、无前缀 deny（2026-09-09 Ethan「一并解除员工的沙箱限制」；2026-09-23 工具链主机也不再收窄本机 shell）。
 *   - team 层写（chat 发言 / file 工作项 / 建 cron / 建项申请 / 域链接）走 genkiai-staff MCP 工具，服务端按 sessionKey→staffId 二次校验
 *     （工具进程声称的身份不可信）—— bypass 下工具名无需放行，闸在服务端。
 *
 * 已知边界（与项目席相同，写进 ARCHITECTURE）：node / python 子进程自己 open 文件不在 CLI deny 覆盖面内；轮中新建的项目 / 分区在下一轮
 * 指纹重建前对工具敞开（白名单时代是 fail-closed，现在是 fail-open 一轮）。
 *
 * 纯 builder，不落盘 —— 写盘在 seat 侧；冒烟直接对拍生成物。
 *
 * 拆分 1-7：builder 保持**同步纯函数**（冒烟逐字节对拍、指纹同步算），但不再自己读盘 —— 目录枚举改成先 await 一次
 * `snapshotAclDirs(inputs)`（经 `unitFsFor` 读，本模块不 import node:fs），把快照当 `readDir` 喂回来。快照里没有的目录 ⇒ null ⇒
 * 回落整树 deny（fail closed，与枚举失败同一条路）。seat 侧在每次建流 / 查询流前刷新快照（staff/seat.ts `refreshDiskSnapshot`）。
 *
 * R8-T3-3：同一套绕行走法（`denyAround`）也给项目席生成平台数据目录 deny（`buildSeatDataDirDeny`；cli-session 在 spawn 前经
 * `seatDataDirDeny` 快照后调，并进每只 claude 进程的 `--settings`）。
 */
import { posix } from "node:path";
import { unitFsFor } from "../units/fs.js";

/** project 的 canonical 路径（id + 真实绝对路径）。**主项目 path = repoRoot，不在
 *  projectsRoot 下** —— 所以 ACL 必须按真实 path 走，不能 `resolve(projectsRoot, id)`
 *  硬拼（那样主项目会指向不存在的 projects/<mainId>，staff 读不到主项目）。 */
export interface StaffAclProject {
  id: string;
  path: string;
}

/** 平台私有根（2026-09-24 · A4 三条）。三者任一可缺（存量夹具 / 冒烟直构）；互相包含时只走最外层（内层由祖先链绕行覆盖）。 */
export interface StaffAclPrivateRoots {
  /** `cfg.dataDir`：studio.db / secrets / account 文件 / model-config / .p8 / voiceprints / engine-settings … 母舰上席位与 Studio 同 uid，600 位不起作用。 */
  dataDir?: string | null;
  /** `cfg.uploadsDir`：别的房间（项目 / 别的席位）的附件分区。 */
  uploadsRoot?: string | null;
  /** `cfg.staffRoot`：别的席位的目录（账本 / 笔记 / 记忆）。 */
  staffRoot?: string | null;
}

export interface StaffAclInputs {
  /** staff 自有目录（绝对路径）—— 席位必需根之一（进 carve，永不 deny）。 */
  staffDir: string;
  /** projects 根（绝对路径）。白名单时代用于「projects/ 整树写 deny」兜底，2026-09-07 起已不再生成任何规则；保留字段只为存量夹具。 */
  projectsRoot: string;
  /** 可见 project（id + 真实 path；动态跟随主人）—— 席位必需根（进 carve，永不 deny）。 */
  visibleProjects: StaffAclProject[];
  /** 全量 project（枚举不可见集合的显式 deny；含主项目） */
  allProjects: StaffAclProject[];
  /** T165 · skills 根（内置 + 自定义）：只读 —— 写 deny 钉住；根本身进 carve（2026-09-12 起主项目不可见时也读得到）。 */
  skillsRoots: string[];
  /** T166 · 公司知识库根：可写（2026-09-07 Ethan）。null = 库根不存在。进 carve。 */
  libraryRoot: string | null;
  /** audit#2 @ 55028634 F1 · 本房 uploads 分区（`<uploadsDir>/staff:<id>`）：写 deny；进 carve。项目 uploads 分区不在此列（由 privateRoots.uploadsRoot 枚举 deny）。 */
  uploadsRoomDir: string | null;
  /** 2026-09-17 · 共享域目录（`<sharedRoot>/<domainId>`，只列盘上真存在的）：`visible` = 主人可见项目所属的域 ⇒ 不 deny（进 carve）；
   *  `invisible` = 其余域 + 封存 / 杂散目录 ⇒ 六个文件工具显式 deny。两组都进 carve：sharedRoot 与 projects/ 同级、开发态住在主仓
   *  repoRoot 下 —— 主项目不可见时的绕行 deny 会把 `shared/` 整树当兄弟 deny，可见域必须被 carve 保住；不可见域也进 carve 是为了
   *  让绕行 deny 不再重复生成同一条。可选：存量冒烟直构不带它 ⇒ 两组皆空。 */
  sharedRoots?: { visible: string[]; invisible: string[] };
  /** 2026-09-24 · 平台私有根三条（见 `StaffAclPrivateRoots`）。可选：不传 ⇒ 不生成。 */
  privateRoots?: StaffAclPrivateRoots;
  /** 2026-09-12（Ethan：管家读不了附件、连自己的工作目录都读不了）· 目录枚举器；冒烟传假的，生产传 `snapshotAclDirs` 的快照。
   *  用在「不可见项目路径**包着**席位必需根」与「平台私有根里住着自己的东西」两处：deny 整树会把必需根一并压死，
   *  改为沿祖先链逐层 deny 兄弟条目。见 `collectAround`。拆分 1-7：缺省不再真读盘 —— 不传 ⇒ 一律 null（整树 deny，fail closed）。 */
  readDir?: AclDirReader;
  /** 绕行 deny 的运行时提醒（AUDIT f2e3c27a #1）：某层兄弟超过 `ACL_CARVE_WARN_ENTRIES`（settings 会膨胀，去清目录）/
   *  枚举失败回落整树 deny（席位读不了自己的根，宁可读不了也不敞开兄弟）。seat 侧接 log.warn，冒烟接数组。 */
  onNote?: (note: string) => void;
  /**
   * 1-8 review major 2 · 规则**内容**里的路径翻译器：builder 照旧按 Studio 视角的路径判 carve / 枚举（读盘经 unitFsFor），只在渲染规则串的
   * 那一刻把路径换成 CLI 在工作机上比对的机器路径（席位传 `seatRulePath(ctx)`）。回 null ⇒ 这条规则不写（控制面自己的路径交给远程工作机：
   * 那台机器上没有它）。不传 = Studio 视角（冒烟逐字节对拍、指纹那一趟）。
   */
  machinePath?: (studioAbs: string) => string | null;
}

/** `readDir` 的一条目录项：名字 + 是否目录（符号链接按文件处理，精确路径 deny）。 */
export interface AclDirEntry {
  name: string;
  isDir: boolean;
}

/** 一层目录的兄弟条目超过这个数就经 `onNote` 提醒（典型：席位根下堆了冒烟遗留目录，settings 随之膨胀）——
 *  **只提醒不裁剪**：兄弟条目一律全量显式 deny。AUDIT f2e3c27a #1：第一版超帽静默跳过 = 那一层的兄弟对 Bash 文件命令敞开（fail-open）。 */
export const ACL_CARVE_WARN_ENTRIES = 256;

/** 目录枚举器（同步形）：一层目录的条目，读不了回 **null** —— builder 按 fail-closed 处理（该根回落整树 deny），不当空目录。 */
export type AclDirReader = (dir: string) => AclDirEntry[] | null;

/** 缺省枚举器：什么都不知道 ⇒ 一律 null（整树 deny）。builder 自己不读盘（拆分 1-7）；要绕行 deny 就先 `snapshotAclDirs`。 */
const readDirNone: AclDirReader = () => null;

/**
 * 读一层目录（经 `unitFsFor(dir)`：uploads / projects / staff 顶层是 `top/<种类>`（接入端），repoRoot / dataDir 是 Studio 自己的 ⇒ 平台直碰）。
 * review 2026-09-24 #2 · 指向目录的符号链接按目录走（Dirent 对链接恒报 link）：uploads/ 或 data/ 是外接卷软链时祖先链才能继续
 * 往下枚举；否则整段只出一条链接本身的精确路径规则（无 /**），里面的兄弟全数漏网。链接坏了 / 环了按文件处理。读不了 ⇒ null。
 * 1-5 fix：链接条目按**它自己的**路径选缝（dataDir 下的 uploads 链接是租户树 `top/uploads`，拿 dataDir 的 platformFs 去 stat 会被拒）。
 */
async function readDirVia(dir: string): Promise<AclDirEntry[] | null> {
  const statDir = async (p: string): Promise<boolean> => {
    try {
      return (await unitFsFor(p).stat(p)).isDirectory();
    } catch {
      return false;
    }
  };
  try {
    // 选缝也在 try 里（5-2）：拆分形态下 dataDir / repoRoot 是控制面的路径，unitFsFor 当场抛 EXDEV —— 从前这一抛冲出快照、整个席位起不了流；
    // 现在与读不了同一个结局（null ⇒ 该根回落整树 deny，fail closed；交给进程的那份规则里控制面路径本来就不写）
    const entries = await unitFsFor(dir).readdir(dir);
    return await Promise.all(
      entries.map(async (d) => ({
        name: d.name,
        isDir: d.isDirectory() || (d.isSymbolicLink() && (await statDir(`${dir}/${d.name}`))),
      })),
    );
  } catch {
    return null;
  }
}

/** 快照最多补几轮：每轮往祖先链下走一层（母舰实测 7 层：repoRoot / client / client/server / data / projects / staff / uploads）。 */
const SNAPSHOT_MAX_ROUNDS = 16;

/**
 * 按**同一个 builder** 的走法，把它要枚举的目录先 await 读进快照（拆分 1-7）。不另写一份「哪些目录要读」的判据（那会是同一事实的
 * 第二份副本）：拿一个记账的 readDir 空跑 builder —— 快照里没有的目录记下来、回 null（该根这一轮回落整树）；读完再跑，直到不再
 * 冒出新目录（每轮往下一层）。返回的读取器只认快照：没读过的目录 ⇒ null（fail closed）。
 */
export async function snapshotAclDirs(raw: StaffAclInputs, read: (dir: string) => Promise<AclDirEntry[] | null> = readDirVia): Promise<AclDirReader> {
  return snapshotDirs(
    (readDir) =>
      buildStaffAcl({
        ...raw,
        onNote: undefined,
        machinePath: undefined, // 快照只关心要枚举哪些目录（Studio 视角），不渲染给进程
        readDir,
      }),
    read,
  );
}

/** 快照的通用走法（staff ACL 与项目席数据目录 deny 共用）：拿记账的 readDir 空跑 `build`，补读它要的目录，直到不再冒出新目录。 */
async function snapshotDirs(build: (readDir: AclDirReader) => unknown, read: (dir: string) => Promise<AclDirEntry[] | null>): Promise<AclDirReader> {
  const snap = new Map<string, AclDirEntry[] | null>();
  for (let round = 0; round < SNAPSHOT_MAX_ROUNDS; round++) {
    const wanted = new Set<string>();
    build((dir) => {
      if (snap.has(dir)) return snap.get(dir) ?? null;
      wanted.add(dir);
      return null;
    });
    if (wanted.size === 0) break;
    const dirs = [...wanted];
    const listed = await Promise.all(dirs.map((d) => read(d)));
    dirs.forEach((d, i) => snap.set(d, listed[i] ?? null));
  }
  return (dir) => snap.get(dir) ?? null;
}

const under = (path: string, base: string): boolean => path === base || path.startsWith(`${base}/`);

/**
 * review 2026-09-24 #1 · 入参一律规整（posix.normalize + 去尾斜杠）：cfg.dataDir 直接取自 STUDIO_DATA_DIR、没过 resolve（config.ts），
 * 手写 studio.env / `--dest x/` 带出尾斜杠或双斜杠时 `under` 的逐字比较会失手 —— 根看起来没住着自己的东西 ⇒ 整树 deny，
 * 而规则串带 `//` 又对不上任何路径（静默 fail-open）；项目路径带尾斜杠则会误入可见项目内部逐条 deny。只规整字符串，不 realpath。
 */
const norm = (p: string): string => {
  const n = posix.normalize(p);
  return n.length > 1 ? n.replace(/\/+$/, "") : n;
};

/**
 * 席位子进程的**完整** extraEnv（StaffSeat 的唯一来源；T221 review#1 F2）。
 *
 * 纯函数：把"席位身份 + 轮凭据 + Studio 端口 + shell 形态附加 env"收成一处，让 staff-smoke
 * 直接对拍整份对象、staff-absorb 冒烟经真 spawn（mock-cli 落盘子进程 env）验证生产接线 ——
 * 而不是各测试各自拼一份、生产侧的 spread 被删了也没人红。
 *  - ask-user MCP 把 GENKIAI_TURN_KEY 当轮凭据原样上报 —— staff 席位的"轮"就是席位本身（常驻），
 *    seatKey 即凭据；/internal/ask 的 staff 分支按它验身。
 *  - 2026-09-09 沙箱退役后不再有 shell 维度：从前沙箱态要带的 `NODE_USE_ENV_PROXY=1`（让 Node 的 fetch 走
 *    沙箱注入的代理）随沙箱一并消失 —— 无沙箱的 Bash 直连网络，不需要它。
 */
export function staffSeatExtraEnv(inp: { staffId: string; seatKey: string; port: number; binDir: string; basePath?: string; notifyUrl?: string | null }): Record<string, string> {
  return {
    // 2026-10-23 · relay Notify 通道的公开口（genkiai-notify 打它）；没接 relay ⇒ 不带
    ...(inp.notifyUrl ? { GENKIAI_NOTIFY_URL: inp.notifyUrl } : {}),
    GENKIAI_STAFF_ID: inp.staffId,
    GENKIAI_STAFF_SEAT: "1",
    GENKIAI_STAFF_KEY: inp.seatKey,
    GENKIAI_TURN_KEY: inp.seatKey,
    GENKIAI_STUDIO_PORT: String(inp.port),
    // 席位的 Bash 也要找得到回环 CLI（genkiai-notify / genkiai-mail / genkiai-cron 等，2-7 起在接入端包的 bin/；项目席 / cron 席同样这么接）。
    // basePath 只给冒烟注入，生产就是宿主 PATH。
    PATH: `${inp.binDir}:${inp.basePath ?? process.env["PATH"] ?? ""}`,
  };
}

/** claude CLI settings 的 permissions 片段（我们只生成这一段，别的键不碰）。2026-09-24 起只有 deny —— 与 domains/seat.ts
 *  的 `DomainSeatSettings` 同型（bypass 下 allow 无意义，生成了也是假的）。 */
export interface StaffPermissionSettings {
  permissions: {
    deny: string[];
  };
}

/** 路径规则统一 `//abs/path/**` 形态（CLI 的 gitignore 风格绝对路径写法）；`at` = 翻译过的路径（null ⇒ 这条不写）。 */
const pathRule = (tool: string, at: string | null): string | null => (at === null ? null : `${tool}(//${at.replace(/^\/+/, "")}/**)`);
/** 单个文件的精确路径规则（绕行 deny 里根下直接放着的文件，如 STATUS.md / studio.db）。 */
const fileRule = (tool: string, at: string | null): string | null => (at === null ? null : `${tool}(//${at.replace(/^\/+/, "")})`);

/** 六个文件工具（Read 规则按 CLI 文档也覆盖 Glob / Grep，Edit 覆盖 Write / NotebookEdit；显式六条与从前同形，冒烟逐条对拍）。 */
const FS_TOOLS = ["Read", "Glob", "Grep", "Write", "Edit", "NotebookEdit"];
const WRITE_TOOLS = ["Write", "Edit", "NotebookEdit"];

/** 绕行 deny 的走法参数（buildStaffAcl 与 buildSeatDataDirDeny 共用一套走法）。 */
interface AroundWalk {
  /** 必需根：本身与祖先都不 deny。 */
  carve: readonly string[];
  readDir: AclDirReader;
  /** 规则串里的路径翻译（1-8 review major 2；null ⇒ 这条不写）。 */
  at: (studioAbs: string) => string | null;
  note: (note: string) => void;
  /** 这个条目（文件或目录）只拦写（席位照旧读得到）；不给 ⇒ 六工具全拦。给了 ⇒ 根里没住着必需根也走绕行（要把这些条目留出来）。 */
  readableEntry?: (full: string, isDir: boolean) => boolean;
}

/** 沿祖先链把绕行 deny 收进 out；任一层枚举失败 ⇒ false（调用方整树 deny，已收集的作废）。 */
function collectAround(dir: string, out: Array<string | null>, w: AroundWalk): boolean {
  const { carve, at } = w;
  const entries = w.readDir(dir);
  if (!entries) {
    w.note(`cannot enumerate ${dir}; falling back to whole-tree deny for the root containing it`);
    return false;
  }
  if (entries.length > ACL_CARVE_WARN_ENTRIES) w.note(`${dir} has ${entries.length} entries; every sibling gets an explicit deny and the settings file grows accordingly — clean the directory up`);
  for (const e of entries) {
    const full = `${dir}/${e.name}`;
    if (carve.some((c) => c === full)) continue;
    if (e.isDir && carve.some((c) => under(c, full))) {
      if (!collectAround(full, out, w)) return false;
      continue;
    }
    const tools = w.readableEntry?.(full, e.isDir) ? WRITE_TOOLS : FS_TOOLS;
    for (const t of tools) out.push(e.isDir ? pathRule(t, at(full)) : fileRule(t, at(full)));
  }
  return true;
}

/** 一个「不是我的」根的规则：里面住着必需根（或有只拦写的文件要留）⇒ 沿祖先链 deny 兄弟（枚举失败回落整树）；否则整树六工具 deny。 */
function denyAround(root: string, w: AroundWalk): Array<string | null> {
  const { at } = w;
  const around: Array<string | null> = [];
  if ((w.carve.some((c) => c !== root && under(c, root)) || w.readableEntry) && collectAround(root, around, w)) return around;
  return FS_TOOLS.map((t) => pathRule(t, at(root)));
}

export function buildStaffAcl(raw: StaffAclInputs): StaffPermissionSettings {
  // 入参一律规整（`norm`，review 2026-09-24 #1）
  const normOpt = <T extends string | null | undefined>(p: T): T => (p ? (norm(p) as T) : p);
  const inp: StaffAclInputs = {
    ...raw,
    staffDir: norm(raw.staffDir),
    projectsRoot: norm(raw.projectsRoot),
    visibleProjects: raw.visibleProjects.map((p) => ({ ...p, path: norm(p.path) })),
    allProjects: raw.allProjects.map((p) => ({ ...p, path: norm(p.path) })),
    skillsRoots: raw.skillsRoots.map(norm),
    libraryRoot: normOpt(raw.libraryRoot),
    uploadsRoomDir: normOpt(raw.uploadsRoomDir),
    sharedRoots: raw.sharedRoots ? { visible: raw.sharedRoots.visible.map(norm), invisible: raw.sharedRoots.invisible.map(norm) } : undefined,
    privateRoots: raw.privateRoots
      ? { dataDir: normOpt(raw.privateRoots.dataDir), uploadsRoot: normOpt(raw.privateRoots.uploadsRoot), staffRoot: normOpt(raw.privateRoots.staffRoot) }
      : undefined,
  };
  const deny: string[] = [];
  const denied = new Set<string>();
  // 2026-09-12 · 绕行 deny 会与逐项目 deny 撞出重复条目（projects/ 下的不可见项目两条路都走到）——去重，序不变
  const pushDeny = (rule: string | null): void => {
    if (rule === null || denied.has(rule)) return;
    denied.add(rule);
    deny.push(rule);
  };
  // 规则串里的路径（1-8 review major 2）：判断照旧用 Studio 视角的 `inp` 路径，写进规则的那一刻才换（缺省原样）
  const at = raw.machinePath ?? ((p: string): string | null => p);

  // skills 根（内置 + 自定义）：只读 —— 「skills 只读」这条不变量靠**显式写 deny** 钉住（review#1 2026-09-07 [1]）。
  for (const root of inp.skillsRoots) for (const t of WRITE_TOOLS) pushDeny(pathRule(t, at(root)));

  // 本房 uploads 分区：显式写 deny（audit#2 @ 55028634 F1 —— 附件是主人给的输入，不是席位的工作区）
  if (inp.uploadsRoomDir) for (const t of WRITE_TOOLS) pushDeny(pathRule(t, at(inp.uploadsRoomDir)));

  // 2026-09-17 共享域：不可见域（含封存 / 杂散目录）六工具显式 deny；可见域不 deny（下面进 carve 保住）。
  const sharedRoots = inp.sharedRoots ?? { visible: [], invisible: [] };
  for (const dir of sharedRoots.invisible) for (const t of FS_TOOLS) pushDeny(pathRule(t, at(dir)));

  // 席位必需根（永不 deny、祖先也不 deny）：自有目录 / 可见项目 / skills 根 / 知识库 / 本房 uploads / 可见域；
  // 不可见域也进 carve —— 它已有自己的显式 deny，绕行时跳过即可，不再重复生成。
  const carve = [
    inp.staffDir,
    ...inp.visibleProjects.map((p) => p.path),
    ...inp.skillsRoots,
    ...(inp.libraryRoot ? [inp.libraryRoot] : []),
    ...(inp.uploadsRoomDir ? [inp.uploadsRoomDir] : []),
    ...sharedRoots.visible,
    ...sharedRoots.invisible,
  ];
  const readDir = inp.readDir ?? readDirNone;
  const note = inp.onNote ?? (() => {});
  const walk: AroundWalk = { carve, readDir, at, note };
  /** 一个「不是我的」根：里面住着必需根 ⇒ 沿祖先链 deny 兄弟（枚举失败回落整树）；否则整树六工具 deny（`denyAround`）。 */
  const denyRoot = (root: string): void => {
    for (const r of denyAround(root, walk)) pushDeny(r);
  };

  // 不可见 project：读写都显式 deny（rubric 必红反例的结构性保证；逐真实 path）。
  // 2026-09-12（Ethan：管家读不了附件、连自己的工作目录都读不了）· 不可见项目路径**包着**席位必需根时不能整树 deny：
  // 母舰 / 租户机的主项目 path = repoRoot，席位目录 `staff/<id>`、本房 uploads、skills 根、知识库、projects/ 下的可见项目
  // 全住在它里面；共享席位的可见集合按成员交集收窄成空（家庭账本的常态）⇒ 主项目不可见 ⇒ 一条 `Read(//repoRoot/**)`
  // 把席位自己的根全压死（deny 压过一切），席位连自己的账本都读不了。改为**沿祖先链逐层 deny 兄弟条目**：
  // 目录 `x/**`、文件精确路径；必需根本身与它的祖先不 deny。不可见项目的源码树照样逐目录必红（src/、client/… 各一条），
  // 兄弟**一律全量** deny（超过 ACL_CARVE_WARN_ENTRIES 只提醒）；祖先链任一层枚举失败 ⇒ 该不可见项目回落整树 deny（fail closed，
  // AUDIT f2e3c27a #1：宁可席位读不了自己的根，也不让兄弟对 Bash 文件命令敞开）。没被包着的不可见项目照旧整树一条。
  // 快照陈旧的那一半在 seat 侧：流指纹带这份生成物的 sha256（AUDIT 5e8c7ab6 #1），任一枚举层兄弟增删换名后下一轮重建流即重生成。
  const visibleIds = new Set(inp.visibleProjects.map((p) => p.id));
  for (const p of inp.allProjects) {
    if (visibleIds.has(p.id)) continue;
    denyRoot(p.path);
  }

  // 2026-09-24 · 平台私有根三条（Ethan「同款加三条」）：dataDir / uploadsRoot / staffRoot。互相包含（租户机 staffRoot = $DATA_DIR/staff、
  // uploads 在 dataDir 下）时只走最外层 —— 内层由祖先链绕行覆盖（自己的 uploads 格 / 席位目录在 carve 里，兄弟逐条 deny）；
  // 母舰上主项目不可见时它们还会被主项目那趟绕行走到一遍，pushDeny 去重。
  const priv = inp.privateRoots ?? {};
  const privateRoots = [...new Set([priv.dataDir, priv.uploadsRoot, priv.staffRoot].filter((r): r is string => !!r))];
  for (const root of privateRoots) {
    if (privateRoots.some((other) => other !== root && under(root, other))) continue;
    denyRoot(root);
  }

  return { permissions: { deny } };
}

// ─── R8-T3-3 · 项目席的平台数据目录 deny ─────────────────────────────────────

/** 项目席数据目录绕行 deny 的入参（路径都是 Studio 视角）。 */
export interface SeatDataDirDenyInputs {
  /** `cfg.dataDir`（seat-files `seatDataDir()`）；null ⇒ 不生成。 */
  dataDir: string | null;
  /** 席位 cwd：**严格包着** dataDir 才生成（母舰主项目 cwd = repoRoot ⊃ client/server/data）；dataDir 在项目树外（租户机 / 拆分形态 / 普通项目）⇒ 空。 */
  cwd: string | undefined;
  /** 这只席位要用、可能住在 dataDir 里的根（本房 uploads 分区 / 自定义 skills 根 / 显式挂的 --add-dir）：本身与祖先不 deny；dataDir 外的条目不起作用。 */
  carve: readonly string[];
  /** 目录枚举器：生产经 `seatDataDirDeny` 的快照；不传 ⇒ 一律 null（整树 deny，fail closed）。 */
  readDir?: AclDirReader;
  onNote?: (note: string) => void;
  /** 规则串里的路径翻译（席位传 `seatRulePath(ctx)`）；不传 = Studio 视角。 */
  machinePath?: (studioAbs: string) => string | null;
}

/**
 * dataDir 根下直接放着、项目席照旧读得到（只拦写）的条目 —— 开发席排障与验收读它们，里面没有凭据：pm2 日志（含 logrotate 轮转出的
 * `pm2-out__<时刻>.log`）、夜巡账本 `smoke-sweep.json`（scripts/smoke-sweep.mjs）、Studio 日志目录 `logs/`。
 */
const SEAT_READABLE_DATA_FILE_RE = /^(?:pm2-[^/]+\.log|smoke-sweep\.json)$/;
const SEAT_READABLE_DATA_DIRS: readonly string[] = ["logs"];

/**
 * R8-T3-3 · 项目席（引擎 / chat / cron / Assistant）的平台数据目录 deny：与 staff 席 `privateRoots.dataDir` 同一套绕行走法（`denyAround`）。
 * 母舰上主项目 cwd = repoRoot，`client/server/data`（studio.db / secrets / 账号文件 / 别的房间的 uploads 分区 / staff 目录 …）从前对主项目的
 * 席位整个敞开（同 uid，600 位不起作用）。carve 里的根（本房 uploads 分区、自定义 skills 根）本身与祖先不 deny；其余条目六工具 deny，根下的
 * 日志与夜巡账本只拦写（`SEAT_READABLE_DATA_*`）；枚举失败 ⇒ 整树 deny（fail closed）。cwd 不严格包着 dataDir ⇒ 空（租户机 dataDir 在发布树外，拆分形态项目路径在 dataDir 里）。
 * 同步纯函数（冒烟逐条对拍）；读盘走 `seatDataDirDeny`。
 */
export function buildSeatDataDirDeny(raw: SeatDataDirDenyInputs): string[] {
  if (!raw.dataDir || !raw.cwd) return [];
  const dataDir = norm(raw.dataDir);
  const cwd = norm(raw.cwd);
  if (dataDir === cwd || !under(dataDir, cwd)) return [];
  const carve = raw.carve.map(norm).filter((c) => under(c, dataDir));
  if (carve.includes(dataDir)) return []; // 席位显式挂了整个 dataDir：调用方的事，这里不替它收
  const at = raw.machinePath ?? ((p: string): string | null => p);
  const rules = denyAround(dataDir, {
    carve,
    readDir: raw.readDir ?? readDirNone,
    at,
    note: raw.onNote ?? (() => {}),
    readableEntry: (full, isDir) =>
      posix.dirname(full) === dataDir && (isDir ? SEAT_READABLE_DATA_DIRS.includes(posix.basename(full)) : SEAT_READABLE_DATA_FILE_RE.test(posix.basename(full))),
  });
  return [...new Set(rules.filter((r): r is string => r !== null))];
}

/** 读盘版：先按同一个 builder 的走法 await 快照（`snapshotDirs`，经 unitFsFor 读），再渲染。会话 spawn 前调。 */
export async function seatDataDirDeny(raw: SeatDataDirDenyInputs, read: (dir: string) => Promise<AclDirEntry[] | null> = readDirVia): Promise<string[]> {
  const readDir = await snapshotDirs((rd) => buildSeatDataDirDeny({ ...raw, readDir: rd, onNote: undefined, machinePath: undefined }), read);
  return buildSeatDataDirDeny({ ...raw, readDir });
}
