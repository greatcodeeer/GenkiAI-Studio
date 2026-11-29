/**
 * 项目清单 — 控制面自己存（studio.db 的 `projects` 表）+ GenkiAI 根仓固定入口。
 * id 即目录名（含中文），路径由 projectsRoot + id 推。
 *
 * studio split 1-4（2026-09-29）：从前「项目存在」==「projects/<id> 目录存在」，`list()` / `get()` 每次同步探目录树。拆机后目录在
 * 工作机上，请求路径不许同步摸它 —— 于是清单改由控制面保存：`list()` / `get()` 仍是同步的（约 81 处调用方一行不改），读的是构造时
 * 从表里装好、每次写表都同步更新的内存镜像；目录树交给 projects-reconcile.ts 定时对账（多出来的目录补行、不见了的标 missing、
 * 连不上的标 unreachable）。碰目录一律经文件缝（异步）：projects 根下的目录项本身（建 / 删 / 停进 `.trash` / 列根）经 `platformTopFs`
 *（`top/projects`，只许直属条目与 `.trash/<条目>`），项目**里面**经 `unitFsFor`；不再直碰 node:fs、不再自己起 `rm -rf` 子进程。
 */
import { basename, join, resolve } from "node:path";
import type { StudioConfig } from "./config.js";
import type { ProjectRow, ProjectState, StudioDb } from "./db.js";
import { gitExec } from "./git-exec.js";
import { createLogger } from "./log.js";
import { isUnitFsAbsent, platformTopFs, unitFsFor, type UnitFs } from "./units/fs.js";
import type { UnitLifecycle, UnitRemoval } from "./units/lifecycle.js";
import { isReservedProjectId } from "./remote-assist/host-table.js";

export type { ProjectState } from "./db.js";

const log = createLogger("projects");

export const MAIN_PROJECT_ID = "genkiai-main";

/**
 * 租户实例信号（只有 pool-provision 铸的 studio.env 会带，与 claude-account.ts /
 * codex-account.ts / engine/exec.ts 同一判据）。租户实例**不端出主项目**：
 * 「GenkiAI Main Project」是本机开发席位概念（重启契约、anomaly 上报、owner 通知都挂
 * 在它上面），而它的 path 解析成的是池机上共享的部署代码树 —— 租户点进这个"空项目"
 * 发起对话，AI 席位就工作在那棵共享代码树上，可读可写（越权面，2026-08-21 Ethan 裁定）。
 * 每次调用现读 env（不做模块级常量）：冒烟脚本会在进程内切换 STUDIO_TENANT_ID。
 * 自节点形态（`cfg.node`，Ethan 2026-11-04）同口径：容器里的 repoRoot 是瘦身后的发布树，主项目在那里是一棵没有源码的空树，
 * 节点的 owner 也不该拿到母舰的开发席位；判定在 `ProjectRegistry.hasMainProject()`，list / get / 主项目 birthtime 三处都问它。
 */
function isTenantInstance(): boolean {
  return (process.env["STUDIO_TENANT_ID"] ?? "").trim().length > 0;
}

export interface ProjectRecord {
  id: string;
  name: string;
  path: string;
  createdAt: number;
  isMain: boolean;
  /** 1-4：控制面清单里的对账状态（主项目恒为 present）。missing / unreachable 的项目照样在 list() / get() 里，由调用方决定怎么提示。 */
  state: ProjectState;
}

/** 清单的持久层：studio.db 的四个 DAO（`StudioDb` 结构上就满足它）。 */
export type ProjectStore = Pick<StudioDb, "projectRows" | "projectInsert" | "projectDelete" | "projectSetState">;

const HIDDEN = new Set([".DS_Store", "node_modules"]);

/**
 * 删除中转站，`projectsRoot/.trash/<id>-<stamp>`。
 *
 * **点号开头是承重的**，不是随手起的名：对账第一道就是 `isProjectDirName` 拒掉点号开头的条目，
 * `get()` 的 `isSafeId` 也拒绝点号开头的 id —— 于是这个目录天然不会被当成项目扫出来、
 * 也不可能被 API 定位到；文件缝把根下点号开头的条目路由成 `top/projects`（根的目录项，接入端以自己的身份碰；`.trash/<条目>` 是那道缝
 * 唯一允许的一层深路径）。放在 `projectsRoot` **之下**同样是承重的：
 * `rename` 只有在同一文件系统内才是 O(1) 的元数据操作，跨设备会 `EXDEV`。
 */
const TRASH_DIR = ".trash";

/** 没给持久层时的替身：清单只活在本进程里。**只为保住 `new ProjectRegistry(cfg, units)` 这个老签名**；生产必须传 studio.db。 */
function memoryProjectStore(): ProjectStore {
  const rows = new Map<string, ProjectRow>();
  return {
    projectRows: () => [...rows.values()].sort((a, b) => createdThenId(a.created_at, a.id, b.created_at, b.id)),
    projectInsert: (row) => {
      if (rows.has(row.id)) throw new Error("UNIQUE constraint failed: projects.id");
      rows.set(row.id, { ...row });
    },
    projectDelete: (id) => rows.delete(id),
    projectSetState: (ids, state, seenAt) => {
      for (const id of ids) {
        const row = rows.get(id);
        if (row) rows.set(id, { ...row, state, last_seen_at: seenAt ?? row.last_seen_at });
      }
    },
  };
}

/** 与表的 `ORDER BY created_at, id` 同一口径（id 按码位比，不按 locale）。 */
function createdThenId(aAt: number, aId: string, bAt: number, bId: string): number {
  return aAt - bAt || (aId < bId ? -1 : aId > bId ? 1 : 0);
}

/** 一轮成功对账落账后的结果（projects-reconcile.ts 据此记日志）。 */
export interface ReconcileOutcome {
  imported: string[];
  newlyMissing: string[];
  restored: string[];
  /** 上一轮还连不上、这一轮连上了。 */
  reachableAgain: boolean;
}

/**
 * `.trash` 里清不掉的条目的失败账：`{ <条目名>: { attempts, firstFailedAt } }`，跨重启记着 —— 失败 WARN 才分得出
 * 「同一棵树第 N 次启动还删不掉」和「新出的问题」。只在有条目失败时存在；条目没了就销账，账空了文件也删，
 * `.trash` 清干净时什么都不剩。条目名是 `<id>-<stamp>`（`isSafeId` 拒点号开头），点号开头的账名撞不上。
 */
const TRASH_FAILURES = ".purge-failures.json";

interface TrashFailure {
  /** 这个条目连续清失败了几次（删除当场那次 + 之后每次启动清扫各算一次）。 */
  attempts: number;
  /** 第一次失败的时刻（ms）；日志里出 ISO。 */
  firstFailedAt: number;
}

/**
 * T270 · 一次删除的收尾事实：并进 http 的 `project delete finished` 一行。删一个项目默认通道只出这一行（T318 起 `project delete started`
 * 也是 debug，挂住由 `project delete still running` 兜），中间各步「这一步成了」都是 debug，失败照旧各自出 WARN / ERROR。
 */
export interface ProjectRemoval {
  /** 目录离开 projects/ 的那一步：mode + 主线程上的耗时（rename 模式下真正的递归删除在 purge 里）。 */
  dir: { mode: "rename-to-trash" | "async-rm" | "unit-delete"; ms: number };
  /** 退掉的用户单元（号 / 名 / OS 用户）；没有单元（isolation 前的老项目）或没接单元生命周期 ⇒ null。 */
  unit: UnitRemoval | null;
  /** 后台清 .trash；async-rm 退路已当场删完 ⇒ null。 */
  purge: TrashPurge | null;
}

/** 后台清理的结算口：删除链最多等 `ms`。 */
export interface TrashPurge {
  /**
   * 清完 ⇒ 从删除开始算的耗时（`project trash purged` 降 debug，数字并进调用方的收尾行）；清失败 ⇒ "failed"（WARN 已单独出行）；
   * 没等到 ⇒ "background"，清完时自己补一行 INFO `project trash purged`。
   */
  settleWithin(ms: number): Promise<number | "failed" | "background">;
}

export class ProjectRegistry {
  private readonly store: ProjectStore;
  /** 内存镜像：id → 记录，按 (createdAt, id) 排好。构造时从表里装，之后每次写表都同步改它 —— list() / get() 只读它，不碰盘。 */
  private mirror = new Map<string, ProjectRecord>();
  /**
   * 正在建 / 删 / 丢弃半成品的 id（计数：建项目失败时，丢弃半成品会接着持有）。对账跳过它们：目录此刻本就在变，
   * 那一刻的快照说「在」或「不在」都不作数。
   */
  private readonly holds = new Map<string, number>();
  /** 清单写入序号：每次增删行、每次放下持有 +1。对账开扫前记一个值，落账时跳过之后被写过的 id（扫描与建 / 删交错时不拿旧快照覆盖新写入）。 */
  private seq = 0;
  private readonly touchedAt = new Map<string, number>();
  /** 上一轮对账连不上工作机？只为「连不上 / 又连上了」各记一次日志。 */
  private unreachable = false;
  /** 主项目的创建时刻：构造时经文件缝异步取（取到之前是 0），请求路径上不再 stat。 */
  private mainCreatedAt = 0;
  /**
   * 上一轮对账看到的「目录项是符号链接」的 id（经接入端列 projects 根时按 lstat 类型认出，见 projects-reconcile.ts）：`get()` 不端出去。
   * 从前 `get()` 每次同步 lstat + realpath（fs-contain 的 projectEntryContained，直碰租户树的 node:fs）；拆机后控制面摸不到那棵树，
   * 这一道改由对账经接入端供数（窗口 = 一轮对账；窗口里被换成链接的目录项接入端那边也不服务：根名 id 拼出的目录项是链接 ⇒ ELOOP）。
   */
  private escaped = new Set<string>();
  /** `.trash` 失败账的读改写排成一队：删除的后台清理和启动清扫可能同时记账。 */
  private trashFailures: Promise<unknown> = Promise.resolve();
  /**
   * 2026-10-08 · R8-CQ-2：owner 的 DELETE 链正在走的 id（`beginDelete` → 链收尾 `endDelete`，失败也收）。链里那几步 await（停 Auto-Run /
   * 收席位 / 停预览 / 经接入端收进程，拆分形态最长 ~65 s）期间 `get()` 照常返回记录 —— 链自己的每一步还要用它；起新轮的入口
   * （ws 帧 / HTTP 项目路由 / 引擎道 / 助手席 / cron 到点）问 `isDeleting` 一律拒，不让新轮在被删的目录上开跑、往已删的 id 落孤儿行。
   */
  private readonly deleting = new Set<string>();

  constructor(
    private cfg: StudioConfig,
    /** 2026-09-24 uid 隔离：单元生命周期（分号 + root 助手建删 `gk-p-<n>` 与目录属主）；冒烟 / 母舰早期启动可不给。 */
    private readonly units: UnitLifecycle | null = null,
    /** studio split 1-4：清单持久层（studio.db）。不给 ⇒ 只在内存里（冒烟 / 老签名），重启后要靠对账重新扫出来。 */
    store: ProjectStore | null = null,
  ) {
    if (!store) log.warn("project registry has no persistent store; the project list lives in memory only until reconciled");
    this.store = store ?? memoryProjectStore();
    for (const row of this.store.projectRows()) this.mirror.set(row.id, this.toRecord(row));
    this.loadMainCreatedAt();
    // 进程单例，构造 = 接管 projects 目录：顺手把上次没清完的 `.trash` 扫掉。
    // 没有 `.trash` 时是零成本的一次 readdir 失败，不 await（启动不该等它）。
    this.sweepTrash();
  }

  list(): ProjectRecord[] {
    const records: ProjectRecord[] = this.hasMainProject() ? [this.mainRecord()] : [];
    for (const rec of this.mirror.values()) records.push({ ...rec });
    return records;
  }

  /** 此刻目录在盘上的项目（含主项目）：凡是要**碰路径**的（git 预热、阶段物化、单元分号、重投排队的轮）用它 —— missing / unreachable 的行
   *  留在 list() 里给界面看，不许替它们在空处起进程、建目录。 */
  listPresent(): ProjectRecord[] {
    return this.list().filter((r) => r.state === "present");
  }

  /** R8-CQ-2 · DELETE 链开头打上「正在删」（重复打 ⇒ false：已有一条链在删它）。 */
  beginDelete(id: string): boolean {
    if (this.deleting.has(id)) return false;
    this.deleting.add(id);
    return true;
  }

  /** R8-CQ-2 · DELETE 链收尾（成功 / 失败都收）：失败时项目回到可用。 */
  endDelete(id: string): void {
    this.deleting.delete(id);
  }

  /** R8-CQ-2 · 这个项目此刻正在被删？起新轮 / 新动作的入口据此拒（`project_deleting`）。 */
  isDeleting(id: string): boolean {
    return this.deleting.has(id);
  }

  get(id: string): ProjectRecord | null {
    if (id === MAIN_PROJECT_ID) {
      // 租户实例 / 自节点上主项目对 API 面整体不存在（list/get 同口径 —— 只藏 list 不藏 get
      // 等于留了一条"知道 id 就能进"的暗门）。
      if (!this.hasMainProject()) return null;
      return this.mainRecord();
    }
    // 遍历防护：只认目录名形状的 id（清单里也只可能有这种 id；这一道挡的是拿 `..` / 绝对路径来问的调用方）
    if (!isSafeId(id)) return null;
    const rec = this.mirror.get(id);
    if (!rec) return null;
    // 逃逸防护（1-4 之前 get() 每次都做的那一道）：目录被偷换成 symlink ⇒ 不端出去（missing 的行照样返回）。数据来自对账（经接入端）
    if (this.escaped.has(id)) return null;
    return { ...rec };
  }

  /**
   * 建项目：**先写行、再建目录**（经 `unitFsFor`，异步）；建身份 / 建目录 / git init 任一步失败 ⇒ 行撤回、单元退掉、半成品目录丢掉。
   * 从同步改成异步是躲不开的：目录在工作机上，建它就是一次往返；git init 也不再走同步执行缝（1-2 起执行缝只有异步入口）。
   */
  async create(rawName: string): Promise<ProjectRecord> {
    const name = sanitizeProjectName(rawName);
    if (!name) throw new Error("Invalid project name");
    // `iphone_` 起头的 id 在 genkiai-assist 的机器上与成员的 iPhone 插件房间 `iphone:<userId>` 同名（host-table.ts `assistSegment`）：留给插件房间
    if (isReservedProjectId(name)) throw new Error('Project ids cannot start with "iphone_".');
    const p = this.pathOf(name);
    if (!p.startsWith(this.root() + "/")) throw new Error("Invalid project name");
    if (this.mirror.has(name) || this.holds.has(name)) throw new Error(`Project "${name}" already exists`);
    const release = this.hold(name);
    try {
      // 清单外的同名目录（背后建的、还没对账进来）：不许「建」成接管它 —— 失败回滚会把别人的目录当半成品丢掉
      if (await this.entryExists(name)) throw new Error(`Project "${name}" already exists`);
      const createdAt = Date.now();
      this.insertRow({ id: name, name, created_at: createdAt, last_seen_at: createdAt, state: "present" });
      try {
        // 2026-09-24 uid 隔离：先给项目一个 OS 身份（分号 + root 助手建 `gk-p-<n>`；开着时助手顺手把目录建成 0700 归它），
        // 目录才能经它的文件缝建（开着时没分号的 id 路由会抛）、git init 才以它跑
        await this.units?.projectCreated(name);
        // 目录项本身归 projects 根（与 parkInTrash 同理）：经根的缝建 —— 按 `projects/<id>` 路由会落到那个单元的助手，而根目录还不在时
        // 接入端不起助手（ENOENT）。开着时 root 助手已经建好 0700 的目录，这里的递归 mkdir 只 stat 一下目录项
        await this.rootFs().mkdir(p, { recursive: true });
        await ensureLocalGit(name, p);
      } catch (err) {
        // 行先撤回（list() 当场不再有它），再退单元、丢半成品（丢弃期间继续持有这个 id：对账不会把半成品当新目录捡回来）
        this.deleteRow(name);
        await this.units?.projectRemoved(name);
        this.discardHalfBuilt(name, p);
        throw err;
      }
    } finally {
      release();
    }
    log.info("project created", { name });
    return this.get(name)!;
  }

  /**
   * 删除项目目录 —— **绝不在主线程上做与文件数成正比的同步工作**（B17 的根因就在这里）。
   *
   * 旧实现是 `rmSync(record.path, { recursive: true, force: true })`：同步递归删整棵工作树，
   * 实测删 ElizaOS 卡了 **79.6 秒**，期间单进程 Node 一个 I/O 都不处理 —— HTTP 不响应、
   * WS upgrade 不 accept、连 `setInterval` 都不跑（那一轮 cron lag 50.84s，是全周 92 条里
   * 唯一的离群点）。客户端于是按退避重拨、发一次超时一次；等 `rmSync` 返回、事件循环解冻，
   * 积压的 upgrade 在几十毫秒内被一次性 accept 完，每条一建立就发现对端早走了 ——
   * 日志上看就成了「同一 clientId 在 25ms 内连开 4 条又全部 network_drop」。
   * **那个「毫秒级重连风暴」从头到尾是这次停顿的影子，客户端的退避一直在正常工作。**
   *
   * 现在分两步：`rename` 进 `.trash`（同一文件系统内的元数据操作，与树多大无关），行删掉、项目当场从 `list()` 里消失；
   * 真正的递归删除交给后台。`rename` 万一失败（跨设备 / 权限 / 目录早就不在了）就退回 `await rm(...)` —— 那条路会让
   * **这个请求**变慢，但判据是「不阻塞事件循环」而不是「请求要快」。目录已经 missing 的项目照样删得掉：rm 带 force，行照删。
   * 目录停不走（root 助手失败 / 连不上工作机）⇒ 抛，行留着 —— 不假装删成。
   */
  async remove(id: string): Promise<ProjectRemoval> {
    const record = this.get(id);
    if (!record) throw new Error("Project does not exist");
    if (record.isMain) throw new Error("The main project cannot be deleted");
    if (this.holds.has(id)) throw new Error(`Project "${id}" is being created or removed; try again shortly`);
    const release = this.hold(id);
    try {
      const startedAt = Date.now();
      // T270 · 成功路径的步骤行都降 debug：mode / ms / 号 / purge 耗时由调用方并进 `project delete finished`
      log.debug("project directory delete started", { id, path: record.path });
      // 2026-09-24 uid 隔离（决议 31 ④）：目录归单元 0700，把它 rename 进 .trash 要目录自身的写权限 —— 平台干不了，只有 root。
      // 交 root 助手 `unit delete p <n> <id>`（先收助手 / pkill、停树、再删用户）；.trash 由 root 助手整清（purgeTree → purgeTrash）。
      // 停不成（root 助手非零退出）⇒ 目录还在原处：报错，不假装删成；下次启动 allocateAll 会重新给它分身份，owner 可再删。
      if (this.units?.osManaged) {
        const unit = await this.units.projectRemoved(id, { quiet: true });
        const dirPresent = await this.entryExists(id);
        if (!unit.ok || dirPresent) {
          // T270 review #1 · 号是静默退的（unit retired 在 debug），这条路没有 finished 可并 ⇒ 退掉的号在失败行里带出默认通道
          log.warn("project directory delete failed", { id, mode: "unit-delete", unit: { num: unit.num, name: unit.name, osUser: unit.osUser }, dirPresent });
          throw new Error(`Project "${id}" could not be removed: the unit helper failed to park its directory (see server log)`);
        }
        this.deleteRow(id);
        const ms = Date.now() - startedAt;
        log.debug("project deleted", { id, mode: "unit-delete", ms });
        return { dir: { mode: "unit-delete", ms }, unit, purge: this.purge(id, this.trashDir(), startedAt) };
      }
      const parked = join(this.trashDir(), `${id}-${startedAt.toString(36)}-${Math.random().toString(36).slice(2, 8)}`);
      let mode: "rename-to-trash" | "async-rm";
      try {
        await this.parkInTrash(record.path, parked);
        mode = "rename-to-trash";
      } catch (err) {
        // 退路本身也不许同步删：宁可这个请求慢，也不能再把事件循环按死一次
        log.warn("project park to trash failed, falling back to async rm", { id, err: String(err) });
        // 删的是根下的一个条目：经根的缝（单元的助手删不了自己的根，EACCES）
        await this.rootFs().rm(record.path, { recursive: true, force: true });
        mode = "async-rm";
      }
      this.deleteRow(id);
      // 这条的 `ms` 是**主线程上**这一步的耗时；rename 模式下真正的删除耗时在 purge 的结算里
      const ms = Date.now() - startedAt;
      log.debug("project deleted", { id, mode, ms });
      // 2026-09-24 uid 隔离：目录已停走 ⇒ 删 OS 用户、退号（停进 .trash 的树由 root 助手清，见 purgeTree）
      const unit = (await this.units?.projectRemoved(id, { quiet: true })) ?? null;
      return { dir: { mode, ms }, unit, purge: mode === "rename-to-trash" ? this.purge(id, parked, startedAt) : null };
    } finally {
      release();
    }
  }

  /** 对账开扫前取一个写入序号；落账时跳过之后被写过的 id（projects-reconcile.ts 用）。 */
  mutationMark(): number {
    return this.seq;
  }

  /**
   * 落一轮成功的对账。`present` = 工作机 projects 根下此刻的项目目录名；`createdAt` = 其中清单里还没有的那些目录的创建时刻。
   * 清单里没有的 ⇒ 补行（present）；有、目录在 ⇒ present + last_seen_at；有、目录不在 ⇒ missing（**行不删**）。
   * 正在建 / 删的 id、扫描开始（`mark`）之后被写过的 id 一律跳过 —— 那份快照对它们已经过时，下一轮再说。
   */
  applyReconcile(present: ReadonlySet<string>, createdAt: ReadonlyMap<string, number>, mark: number, at = Date.now(), escaped: ReadonlySet<string> = new Set()): ReconcileOutcome {
    const stale = (id: string): boolean => this.holds.has(id) || (this.touchedAt.get(id) ?? -1) > mark;
    // 链接条目整份换新（这一轮的快照就是全集）；正被建 / 删的 id 此刻的样子不作数，沿用上一轮的判断
    const nextEscaped = new Set([...escaped].filter((id) => !stale(id)));
    for (const id of this.escaped) if (stale(id)) nextEscaped.add(id);
    this.escaped = nextEscaped;
    const imported = new Set<string>();
    for (const id of present) {
      if (this.mirror.has(id) || stale(id) || !isProjectDirName(id)) continue;
      this.insertRow({ id, name: id, created_at: createdAt.get(id) ?? at, last_seen_at: at, state: "present" });
      imported.add(id);
    }
    const seen: string[] = [];
    const gone: string[] = [];
    for (const rec of this.mirror.values()) {
      if (imported.has(rec.id) || stale(rec.id)) continue;
      (present.has(rec.id) ? seen : gone).push(rec.id);
    }
    const newlyMissing = gone.filter((id) => this.mirror.get(id)?.state !== "missing");
    const restored = seen.filter((id) => this.mirror.get(id)?.state === "missing");
    this.setState(seen, "present", at);
    this.setState(gone, "missing", null);
    const reachableAgain = this.unreachable;
    this.unreachable = false;
    this.forgetTouchesUpTo(mark);
    return { imported: [...imported], newlyMissing, restored, reachableAgain };
  }

  /**
   * 这一轮连不上工作机：清单里每一行标 unreachable（同样跳过扫描开始后被写过 / 正被持有的 id），别的什么都不动 —— 不补行、不删行。
   * 返回「是不是刚刚变成连不上」：连不上的每一轮都会来，日志只在转折时记一次。
   */
  markUnreachable(mark: number): boolean {
    const ids = [...this.mirror.keys()].filter((id) => !this.holds.has(id) && (this.touchedAt.get(id) ?? -1) <= mark);
    this.setState(ids, "unreachable", null);
    const first = !this.unreachable;
    this.unreachable = true;
    return first;
  }

  /** 建项目失败的半成品：持有这个 id 直到目录真的离开 projects/（对账不会把它当新目录捡回来），失败的请求不用等它。 */
  private discardHalfBuilt(id: string, p: string): void {
    const release = this.hold(id);
    void this.discardNow(id, p).finally(release);
  }

  /** 平台自己 rm 得掉就 rm；目录已归单元 0700 / 单元已退号（路由抛）⇒ 停进 .trash 交后台清。开着时 root 助手 `unit delete` 已经停走了它。 */
  private async discardNow(id: string, p: string): Promise<void> {
    try {
      if (!(await this.entryExists(id))) return;
      await this.rootFs().rm(p, { recursive: true, force: true });
      if (!(await this.entryExists(id))) return;
    } catch {
      /* 归单元的 0700 目录 / 没有单元身份：下面停进 .trash */
    }
    try {
      const startedAt = Date.now();
      const parked = join(this.trashDir(), `${id}-${startedAt.toString(36)}-failed`);
      await this.parkInTrash(p, parked);
      this.purge(id, parked, startedAt);
    } catch (err) {
      log.warn("half-built project directory could not be discarded", { id, path: p, err: String(err) });
    }
  }

  /**
   * `projects/<id>` → `.trash/<parked>`。经 **projects 根的**文件缝：搬的是根下的一个条目（目录项本身归根、不归单元），
   * `.trash` 也是根下归平台的条目；按 `projects/<id>` 路由会落到那个单元，而单元的助手出不了自己的根。
   */
  private async parkInTrash(from: string, parked: string): Promise<void> {
    const fs = this.rootFs();
    await fs.mkdir(this.trashDir(), { recursive: true });
    await fs.rename(from, parked);
  }

  /**
   * 扫一遍 `.trash`：进程在后台清理跑完之前被杀掉，垃圾会一直留着。
   * 由构造函数调用（每进程一次），故意不 await —— 启动不该等这个。
   * 清不掉的条目每次启动还会各 WARN 一行，带失败账里的 `attempts` / `firstFailedAt`；扫完把已经不在的条目销账。
   */
  sweepTrash(): void {
    const trash = this.trashDir();
    void (async () => {
      let entries: string[];
      try {
        entries = (await this.rootFs().readdir(trash)).map((d) => d.name).filter((entry) => entry !== TRASH_FAILURES);
      } catch {
        return; // 没有 .trash 目录 = 没有残留，正常路径
      }
      if (entries.length === 0) {
        await this.pruneTrashFailures();
        return;
      }
      const startedAt = Date.now();
      log.info("project trash sweep started", { pending: entries.length });
      let purged = 0;
      for (const entry of entries) {
        try {
          await this.purgeTree(join(trash, entry));
          purged += 1;
        } catch (err) {
          log.warn("project trash sweep entry failed", { entry, ...(await this.noteTrashFailure(entry)), err: String(err) });
        }
      }
      await this.pruneTrashFailures();
      log.info("project trash sweep finished", { purged, failed: entries.length - purged, ms: Date.now() - startedAt });
    })();
  }

  /**
   * 后台把 parked 那棵树真删掉。不挡调用方：HTTP DELETE 经 `settleWithin` 最多等 1.5 s（Ethan 2026-09-29 拍板「有上限地等」）。
   * 在时限内被认领 ⇒ `project trash purged` 降 debug（耗时由认领方并进收尾行）；没人等 / 等超时 ⇒ 清完时照旧一行 INFO。
   * 失败永远单独 WARN。
   */
  private purge(id: string, parked: string, startedAt: number): TrashPurge {
    let claimed = false;
    const settled: Promise<number | "failed"> = this.purgeTree(parked).then(
      () => Date.now() - startedAt,
      async (err: unknown) => {
        log.warn("project trash purge failed", { id, parked, ...(await this.noteTrashFailure(basename(parked))), err: String(err) });
        return "failed" as const;
      },
    );
    // 落定后隔一拍再决定级别：同一拍里在等它的 settleWithin 先认领（then 回调按注册序跑完才轮到 setImmediate）
    void settled.then((r) =>
      setImmediate(() => {
        if (typeof r === "number") log[claimed ? "debug" : "info"]("project trash purged", { id, ms: r });
      }),
    );
    return {
      settleWithin: (ms) =>
        new Promise((done) => {
          let late = false;
          const timer = setTimeout(() => {
            late = true;
            done("background");
          }, ms);
          void settled.then((r) => {
            if (late) return;
            clearTimeout(timer);
            claimed = true;
            done(r);
          });
        }),
    };
  }

  /**
   * 递归删掉一棵停进 `.trash` 的树，**经 projects 根的缝（`top/projects`，`.trash/<条目>` 是它允许的唯一一层深路径）的 rm**。studio split 1-4：
   * 不再自己起 `rm -rf` 子进程 —— 拆机后树在工作机上，能删它的只有那边（MODULES.md §3 (c)）。
   *
   * 当年改用子进程 `rm -rf` 是因为 `fs/promises` 的递归 `rm` 慢一个量级（16.5 万文件 60 秒没删完）。那是老 Node 的实现：
   * 2026-09-29 在 Node 24.16 上复测 4 万个文件，`fs/promises` 的 `rm` 1.1 s、子进程 `rm -rf` 3.0 s、`rmSync` 2.3 s —— 慢的前提不在了，
   * 它照样走 libuv 线程池、不占事件循环。
   *
   * 只读树（T276）：项目里常有整棵去掉写位的目录（uv / venv、Go module cache、部分 npm 包）。删一个条目要的是**它所在目录**的
   * 写权限，`force` 不补这个 ⇒ 递归强删第一轮以 EACCES / EPERM 失败时，**删的那一侧**（接入端的 unit-helper `rm`；没装根时
   * 平台直碰的 DirectFs 调同一份 `removeTree`）先把树里属主是自己的目录补回 `u+rwx` 再删一次；还删不掉才抛回来由调用方 WARN。
   * 这道缝只许 `.trash/<条目>` 一层深，补权限的遍历在控制面做不了，也不该在控制面做。
   */
  private async purgeTree(path: string): Promise<void> {
    // 2026-09-24 uid 隔离：停进 .trash 的树归（已退役的）单元 0700，平台的 rm 进不去 ⇒ 交 root 助手整清 `.trash`
    //（开关关着 ⇒ purgeTrash 返回 false，走下面的平台 rm）
    if (await this.units?.purgeTrash("p")) return;
    await this.rootFs().rm(path, { recursive: true, force: true });
  }

  /**
   * `projects/<id>` 这个条目在不在（任何类型都算：同名文件也挡建项目）。**列 projects 根**而不是去 stat 那个目录：
   * 根本身归平台，而 `projects/<id>` 在隔离开着时按单元身份路由 —— 还没分号 / 已退号的 id 路由会抛。
   * 根不在 = 条目不在；其它错误（连不上工作机 …）原样抛：不知道就不许当「不在」。
   */
  private async entryExists(id: string): Promise<boolean> {
    try {
      return (await this.rootFs().readdir(this.root())).some((d) => d.name === id);
    } catch (err) {
      if (isUnitFsAbsent(err)) return false;
      throw err;
    }
  }

  /** 写表在前：写失败（约束冲突 / 盘满）就不进镜像，镜像永远不比表多。 */
  private insertRow(row: ProjectRow): void {
    this.store.projectInsert(row);
    const sorted = [...this.mirror.values(), this.toRecord(row)].sort((a, b) => createdThenId(a.createdAt, a.id, b.createdAt, b.id));
    this.mirror = new Map(sorted.map((r) => [r.id, r]));
    this.touch(row.id);
  }

  private deleteRow(id: string): void {
    this.store.projectDelete(id);
    this.mirror.delete(id);
    this.touch(id);
  }

  private setState(ids: readonly string[], state: ProjectState, seenAt: number | null): void {
    if (ids.length === 0) return;
    this.store.projectSetState(ids, state, seenAt);
    for (const id of ids) {
      const rec = this.mirror.get(id);
      if (rec) rec.state = state;
    }
  }

  /** 持有一个 id（计数）；放下时记一次写入，扫描期间被持有过的 id 这一轮一律不落账。 */
  private hold(id: string): () => void {
    this.holds.set(id, (this.holds.get(id) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (this.holds.get(id) ?? 1) - 1;
      if (left > 0) this.holds.set(id, left);
      else this.holds.delete(id);
      this.touch(id);
    };
  }

  private touch(id: string): void {
    this.seq += 1;
    this.touchedAt.set(id, this.seq);
  }

  /** 对账串行跑：落账之后，序号不超过这一轮起点的写入记录再也用不上了。 */
  private forgetTouchesUpTo(mark: number): void {
    for (const [id, at] of this.touchedAt) if (at <= mark) this.touchedAt.delete(id);
  }

  private toRecord(row: ProjectRow): ProjectRecord {
    return { id: row.id, name: row.name, path: this.pathOf(row.id), createdAt: row.created_at, isMain: false, state: row.state };
  }

  /** 主项目只在母舰 / 开发态端出：租户实例（`STUDIO_TENANT_ID`）与自节点形态（`cfg.node`）都没有它（文件头 isTenantInstance 的注释说明为什么）。 */
  private hasMainProject(): boolean {
    return !isTenantInstance() && !this.cfg.node;
  }

  private mainRecord(): ProjectRecord {
    return { id: MAIN_PROJECT_ID, name: "GenkiAI Main Project", path: this.cfg.repoRoot, createdAt: this.mainCreatedAt, isMain: true, state: "present" };
  }

  /** 主项目目录的创建时刻：经文件缝取一次（取不到就留 0，与从前 stat 失败同口径）。租户实例 / 自节点上没有主项目（list / get 同口径）⇒ 不问：
   *  仓根是控制面的路径，拆分形态下缝对它回 EXDEV（3-6：从前在这里同步抛、整个 Studio 起不来）。 */
  private loadMainCreatedAt(): void {
    if (!this.hasMainProject()) return;
    const repoRoot = this.cfg.repoRoot;
    void unitFsFor(repoRoot)
      .stat(repoRoot)
      .then((st) => (this.mainCreatedAt = Number.isFinite(st.birthtimeMs) && st.birthtimeMs > 0 ? st.birthtimeMs : st.ctimeMs))
      .catch(() => undefined);
  }

  private root(): string {
    return resolve(this.cfg.projectsRoot);
  }

  /** projects 根本身的缝（`top/projects`）：目录项的建 / 删 / 改名 / 列根、`.trash/<条目>`。项目里面走 `unitFsFor(<项目>)`。 */
  private rootFs(): UnitFs {
    return platformTopFs(this.root());
  }

  private pathOf(id: string): string {
    return join(this.root(), id);
  }

  private trashDir(): string {
    return join(this.root(), TRASH_DIR);
  }

  /** 记一笔清失败：返回累计后的 `attempts` 和第一次失败的时刻，给 WARN 并进字段。 */
  private noteTrashFailure(entry: string): Promise<{ attempts: number; firstFailedAt: string }> {
    return this.updateTrashFailures((book) => {
      const prev = book[entry];
      const next: TrashFailure = {
        attempts: (typeof prev?.attempts === "number" ? prev.attempts : 0) + 1,
        firstFailedAt: typeof prev?.firstFailedAt === "number" ? prev.firstFailedAt : Date.now(),
      };
      book[entry] = next;
      return { attempts: next.attempts, firstFailedAt: new Date(next.firstFailedAt).toISOString() };
    });
  }

  /**
   * 已经不在 `.trash` 里的条目销账（清掉了，或被人手动删了）。在不在看的是经缝列出来的 `.trash`：列不出来（连不上工作机 …）
   * ⇒ 这一次不销（不知道 ≠ 不在）；`.trash` 本身不在 ⇒ 账也不可能在，什么都不做。
   */
  private async pruneTrashFailures(): Promise<void> {
    let present: Set<string>;
    try {
      present = new Set((await this.rootFs().readdir(this.trashDir())).map((d) => d.name));
    } catch {
      return;
    }
    await this.updateTrashFailures((book) => {
      for (const entry of Object.keys(book)) if (!present.has(entry)) delete book[entry];
    });
  }

  /**
   * 失败账的一次读改写，排在上一笔后面，经 projects 根的缝（`.trash/<账名>` 是它许的那一层）。没有账 / 账坏了 ⇒ 从空账起；账空了 ⇒ 删文件。
   * 读不到（不是「不在」：连不上工作机 …）⇒ 这一笔照空账算给调用方、**不落盘** —— 不拿一份读不到的账当空账写回去把计数清零。
   * 写不进去只是丢了计数（debug 一行），不挡清理本身。
   */
  private updateTrashFailures<T>(edit: (book: Record<string, TrashFailure>) => T): Promise<T> {
    const path = join(this.trashDir(), TRASH_FAILURES);
    const run = this.trashFailures.then(async () => {
      const fs = this.rootFs();
      let book: Record<string, TrashFailure> = {};
      let onDisk = false;
      let unknown = false;
      let raw: string | null = null;
      try {
        raw = await fs.readFile(path, "utf8");
        onDisk = true;
      } catch (err) {
        unknown = !isUnitFsAbsent(err); // 没有账是常态
      }
      if (raw !== null) {
        try {
          const parsed: unknown = JSON.parse(raw);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) book = parsed as Record<string, TrashFailure>;
        } catch {
          /* 账坏了（写到一半被杀）：从空账起 */
        }
      }
      const before = JSON.stringify(book);
      const result = edit(book);
      const after = JSON.stringify(book);
      if (unknown) return result;
      try {
        // 账空了就删，不看内容变没变：`{}`、写到一半的 JSON 读出来都是空账，只在「变了才写」时删就会永远留着
        if (Object.keys(book).length === 0) {
          if (onDisk) await fs.rm(path, { force: true });
        } else if (after !== before) {
          await fs.writeFile(path, after);
        }
      } catch (err) {
        log.debug("project trash failure book not written", { path, err: String(err) });
      }
      return result;
    });
    this.trashFailures = run.catch(() => undefined);
    return run;
  }
}

async function ensureLocalGit(projectId: string, projectPath: string): Promise<void> {
  if (await unitFsFor(projectPath).exists(join(projectPath, ".git"))) return;
  try {
    // W2：走执行缝（初始化的是租户工作树）；W7：带上刚建项目的身份。3-6：只经唯一的 git 执行口（`-C` 在那里换成工作机上的路径）
    await gitExec({ projectId }, projectPath, ["init"]);
  } catch (err) {
    log.error("new project git initialization failed", { projectPath, err: String(err) });
    throw new Error("The project directory was created, but git initialization failed");
  }
}

function isSafeId(id: string): boolean {
  return id.length > 0 && id.length <= 80 && !id.includes("/") && !id.includes("\\") && !id.includes("..") && !id.startsWith(".");
}

/**
 * projects 根下的一个目录名能不能当项目：点号开头（`.trash` 等平台记号）、`node_modules` / `.DS_Store`、主项目保留名、
 * `get()` 定位不到的形状（超长 / 含分隔符）都不算。对账补行只认这种名字 —— 清单里的每一行都必须 `get()` 得到。
 */
export function isProjectDirName(name: string): boolean {
  return isSafeId(name) && !HIDDEN.has(name) && name !== MAIN_PROJECT_ID;
}

/** 允许中文/字母/数字/-_，空格折叠成 -；其余字符剔除。 */
export function sanitizeProjectName(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/\s+/g, "-")
    .replace(/[^\p{Script=Han}\p{L}\p{N}\-_]/gu, "")
    .slice(0, 60);
  return isSafeId(cleaned) ? cleaned : "";
}
