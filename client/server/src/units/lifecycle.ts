/**
 * 单元生命周期（2026-09-24 租户 uid 隔离 · 计划 §9.6 决议 20 / 24 / 29 / 30）：登记表（号）与 root 助手（OS 用户 / 组 / 目录）
 * 的编排层。projects.ts / staff/manager.ts / studio.ts 只调这里，不直接碰 registry 或 admin。
 *
 * - **分号在任何形态下都做**（母舰 / 开关关着的租户机也分）。
 * - **碰 OS 只在 `admin` 非空**（= 开关开着；studio.ts 才构造 UnitAdmin），**且工作机管单元**（它答过 ENOTSUP ⇒ 按开关关着走）。
 * - 1-9：root 助手在工作机上、经接入端调（admin.ts），一切 OS 调用都是异步的；主机账号表（/etc/passwd、/etc/group）也在工作机上，
 *   经 `admin.list()` 一次取一份快照（从前 Studio 自己读那两个文件）。
 * - 域的组成员不走"事件"而走**对账**（决议 30）：每次 bumpDomainRevision 之后把库里的成员关系与账号表求差、补
 *   `member add / remove`；建域 / 改成员 / 删项目 / 退域 / Assistant 建域入域这些路径不必各接一次线，漏一条也会在
 *   下一次 bump 自愈。对账一次只跑一轮（`exclusive`），bump 连发时合成一轮（`reconcileSoon`）。
 * - 失败语义：**建**单元失败 ⇒ 抛给调用方（建项目 / 建 Assistant 按建失败处理、回滚自己那半）；**删**单元 / 对账失败 ⇒
 *   记日志不抛（删除路径不能因 OS 收尾失败而卡住；号照退）。退役的域只在组真删掉之后才退号，否则下一次对账再试。
 *   启动那一轮（UnitProvisioner）出任何错都**不再拒绝启动**：把工作机标成「单元不可用」、照常启动，接入端下次连上来时重跑（1-9）。
 * - **单元锁**（1-9 review major 1）：启动那一轮过了 15 s 预算就在后台接着跑，这时 HTTP 已经在服务、建 / 删项目随时会来。同一个单元的
 *   `unit create`（开机那一轮与 created()）/ `unit delete`（removed()）排在同一把按 (kind, id) 的锁上；开机那一轮每个单元在锁里、
 *   叫助手之前**重读登记表**：单元已退役 / 号变了（删了又用同一个 id 建回来）⇒ 跳过 —— 否则一个刚删掉的项目会在
 *   已退役的 uid 下把目录建回来，删了又建的同名项目会被整树 chown 给旧 uid。
 */
import { parseUnitName, type UnitAccounts } from "@genkiai-studio/shared/agent-protocol";
import type { StudioDb } from "../db.js";
import { createLogger } from "../log.js";
import { unitPlaneDown, unitsUnmanaged, type UnitAdminApi, type UnitPlaneState, type UnitUserKind } from "./admin.js";
import { isolationOn, MAX_DOMAINS_PER_PROJECT, readerGroupName, type UnitRecord, type UnitRegistry } from "./registry.js";

const log = createLogger("units");

/** 退一个用户单元的结果（T270：号 / 用户名并进调用方的收尾行）。没有活行 ⇒ num/name 为 null、ok:true。 */
export interface UnitRemoval {
  ok: boolean;
  num: number | null;
  name: string | null;
  /** 开关开着才有：root 助手删 OS 用户成没成；关着 ⇒ null。 */
  osUser: "deleted" | "failed" | null;
}

export interface UnitLifecycleDeps {
  registry: UnitRegistry;
  db: Pick<StudioDb, "listDomains" | "projectsOfDomain">;
  /** null = 开关关着：只分号，不碰 OS。 */
  admin: UnitAdminApi | null;
}

/** 账号快照里用户的 uid（单元用户是本地用户，只看用户表）；不在 ⇒ null。 */
export function accountUid(accounts: UnitAccounts, name: string): number | null {
  return accounts.users.find((u) => u.name === name)?.uid ?? null;
}

/** 账号快照里组的附加成员；组不在 ⇒ null。 */
export function groupMembers(accounts: UnitAccounts, name: string): string[] | null {
  const g = accounts.groups.find((x) => x.name === name);
  return g ? [...g.members] : null;
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export interface AllocateAllSummary {
  /** 本次新分的号。 */
  allocated: number;
  /** 补建的 OS 用户（活单元在登记表里、工作机账号表里却没有）。 */
  created: number;
  /** 已存在、uid 相符的 OS 用户又过了一遍 `unit create`（review #3 [major]：助手幂等 —— 上一次建到一半 / 目录属主被动过的在这里修好）。 */
  repaired: number;
  /** 这一轮跑到它时登记表已经变了（删掉了 / 删了又用同一个 id 建回来，新号由 created() 建）⇒ 没叫助手（review major 1）。 */
  skipped: number;
  /** 工作机账号表里同名用户的 uid 与登记表不符（review #2 [major]）：主机账号被人动过 / 从别处还原 —— 那个单元不叫助手；
   *  1-9 起不再拒绝启动，而是把工作机标成「单元不可用」（UnitProvisioner）。 */
  mismatched: string[];
  errors: string[];
}

export interface ReconcileSummary {
  domains: number;
  groupsCreated: number;
  /** 组已在、又过了一遍 `domain create`（review #3 [major]：助手幂等 —— 建组之后目录那半截失败的在这里修好）。 */
  groupsRepaired: number;
  groupsDeleted: number;
  membersAdded: number;
  membersRemoved: number;
  errors: string[];
}

/** 决议 48 · 读者组对账的账目。 */
export interface ReaderReconcileSummary {
  /** 过了一遍 `reader sync` 的目标项目数。 */
  synced: number;
  /** 没读者也没有残留读者组 ⇒ 没叫助手（unit create 已保证顶层 0700）。 */
  skipped: number;
  errors: string[];
}

type ReaderGrants = ReadonlyMap<string, ReadonlySet<string>>;

export class UnitLifecycle {
  /** 对账的串行链：域组 / 读者组对账一次只跑一轮（异步之后 bump 连发会让两轮交错地 add / remove 同一个成员）。 */
  private chain: Promise<void> = Promise.resolve();
  /** 排着队、还没开跑的那一轮 bump 对账：再来的 bump 合进它（它开跑时读的就是最新的库）。 */
  private queuedSoon: Promise<void> | null = null;
  /** 按单元（`<kind>:<id>`）的锁：开机那一轮的 `unit create`、created()、removed() 对同一个单元一次只跑一个（见文件头「单元锁」）。 */
  private readonly unitLocks = new Map<string, Promise<void>>();

  constructor(private readonly deps: UnitLifecycleDeps) {}

  /** 开关开着且工作机管单元？调用方据此决定「平台自己删」还是「交 root 助手」。工作机答过「不管单元」⇒ false（与开关关着同路）。 */
  get osManaged(): boolean {
    return this.deps.admin !== null && this.deps.admin.status.state !== "unmanaged";
  }

  /** 这一步该用的 root 助手：开关关着 / 工作机不管单元 ⇒ null（只分号，老路）。 */
  private osAdmin(): UnitAdminApi | null {
    return this.osManaged ? this.deps.admin : null;
  }

  /**
   * 启动：为所有现存项目 / Assistant / 域分号（决议 25 的「Studio 先分号并写镜像」就是这一步 —— 每次启动幂等地跑，
   * 不需要单独的 studio-cli 子命令）。**分号与镜像 resync 全在第一个 await 之前同步做完**：调用方不等 OS 那半也拿得到号（路由、席位身份只认号）。
   * 开关开着且工作机管单元时顺带自愈：取一份工作机账号表，每个活着的项目 / Assistant 都过一遍 `unit create`（助手幂等：用户缺就建、在就核
   * uid/gid、目录整树 chown / chmod 到位）—— 不只补「账号表里没有的」（review #3 [major]：建到一半的目录下一次启动看见用户在就再也不修）。
   * 工作机连不上 / 超时 ⇒ 记一条错、剩下的不再逐个试（每个都要等满一个时限）。
   */
  async allocateAll(input: { projects: readonly string[]; staffs: readonly string[]; domains: readonly string[] }): Promise<AllocateAllSummary> {
    const out: AllocateAllSummary = { allocated: 0, created: 0, repaired: 0, skipped: 0, mismatched: [], errors: [] };
    const users = this.allocateNumbers(input, out);
    // 每次启动 resync 一次镜像：上一次退役时写失败的镜像在这里补齐（分号路径本身是严格的，见 registry.allocate）
    if (!this.deps.registry.writeMirror({ strict: false })) out.errors.push("mirror: resync failed (see log)");
    // 开关开着就问一次账号表 —— 哪怕上次答过「不管单元」：这一问顺便探工作机如今管不管了（admin 按回话自己改状态：
    // 正常回话 ⇒ 退回 unknown，这一轮照常碰 OS；还是 ENOTSUP ⇒ 仍按老路只分号）
    const admin = this.deps.admin;
    if (!admin || !users.length) return out;
    let accounts: UnitAccounts;
    try {
      accounts = await admin.list();
    } catch (err) {
      if (!unitsUnmanaged(err)) {
        out.errors.push(`os: ${errText(err)}`);
        log.error("unit provisioning skipped: the work machine's account list is unavailable", { err: errText(err) });
      }
      return out;
    }
    if (this.osAdmin()) await this.provisionUsers(admin, accounts, users, out);
    return out;
  }

  /** 同步分号：返回有 OS 用户的那些（p / s）等着过助手。 */
  private allocateNumbers(input: { projects: readonly string[]; staffs: readonly string[]; domains: readonly string[] }, out: AllocateAllSummary): Array<{ kind: UnitUserKind; id: string; rec: UnitRecord }> {
    const before = new Set(this.deps.registry.list().map((r) => `${r.kind}:${r.id}`));
    const users: Array<{ kind: UnitUserKind; id: string; rec: UnitRecord }> = [];
    const one = (kind: "p" | "s" | "d", id: string): void => {
      try {
        const rec = this.deps.registry.allocate(kind, id);
        if (!before.has(`${kind}:${id}`)) out.allocated += 1;
        if (kind !== "d") users.push({ kind, id, rec });
      } catch (err) {
        out.errors.push(`${kind}:${id}: ${errText(err)}`);
        log.error("unit allocation at boot failed", { kind, id, err: errText(err) });
      }
    };
    for (const id of input.projects) one("p", id);
    for (const id of input.staffs) one("s", id);
    for (const id of input.domains) one("d", id);
    return users;
  }

  /**
   * 逐个单元过一遍幂等的 `unit create`；同名不同号的不叫助手（它也会拒）、记 mismatched。每个单元在它的单元锁里、叫助手之前重读登记表
   *（review major 1：这一轮可能在 HTTP 已经服务之后才跑到它）—— 不是清单里那个号了就跳过（号永不复用：同号 = 同一行）。
   */
  private async provisionUsers(admin: UnitAdminApi, accounts: UnitAccounts, users: Array<{ kind: UnitUserKind; id: string; rec: UnitRecord }>, out: AllocateAllSummary): Promise<void> {
    for (const [i, { kind, id, rec }] of users.entries()) {
      const stop = await this.withUnitLock(kind, id, async (): Promise<boolean> => {
        const now = this.deps.registry.get(kind, id);
        if (!now || now.num !== rec.num) {
          out.skipped += 1;
          log.info("boot unit provisioning skipped a unit that changed while the pass was running", { kind, id, num: rec.num, now: now ? now.num : null });
          return false;
        }
        const uid = accountUid(accounts, rec.name);
        if (uid !== null && uid !== rec.uid) {
          out.mismatched.push(`${rec.name}: /etc/passwd uid ${uid} != registry ${rec.uid}`);
          log.error("unit user uid disagrees with the registry", { kind, id, name: rec.name, passwdUid: uid, registryUid: rec.uid });
          return false;
        }
        try {
          await admin.unitCreate(kind, rec.num, id);
          if (uid === null) {
            out.created += 1;
            log.warn("unit user was missing on the host; recreated", { kind, id, name: rec.name });
          } else {
            out.repaired += 1;
          }
          return false;
        } catch (err) {
          if (unitsUnmanaged(err)) return true; // 工作机中途答「不管单元」：剩下的按老路（只分号）
          out.errors.push(`${kind}:${id}: ${errText(err)}`);
          log.error("unit allocation at boot failed", { kind, id, err: errText(err) });
          if (unitPlaneDown(err)) {
            const left = users.length - i - 1;
            if (left) out.errors.push(`os: ${left} more unit(s) not provisioned (work machine unavailable)`);
            return true;
          }
          return false;
        }
      });
      if (stop) return;
    }
  }

  /** 同一个单元的 OS 操作一次只跑一个（见文件头「单元锁」）；前一个失败不影响后一个。 */
  private withUnitLock<T>(kind: UnitUserKind, id: string, fn: () => Promise<T>): Promise<T> {
    const key = `${kind}:${id}`;
    const prev = this.unitLocks.get(key) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.unitLocks.set(key, tail);
    void tail.then(() => {
      if (this.unitLocks.get(key) === tail) this.unitLocks.delete(key);
    });
    return run;
  }

  /**
   * 链路（重）起来时的复核（1-9 review minor 5：`ready` 的工作机从前再不复查）：取一份账号表，逐个活单元核「用户在、uid 对」、活域核「组在」。
   * 全对 ⇒ null；否则一句原因（调用方据此重跑一轮开机对账 —— 缺的补建、不符的标不可用）。账号表取不到 ⇒ 也回原因。
   */
  async probeAccounts(): Promise<string | null> {
    const admin = this.osAdmin();
    if (!admin) return null;
    let accounts: UnitAccounts;
    try {
      accounts = await admin.list();
    } catch (err) {
      return `os: ${errText(err)}`;
    }
    const problems: string[] = [];
    for (const rec of this.deps.registry.list()) {
      if (rec.kind === "d") {
        if (groupMembers(accounts, rec.name) === null) problems.push(`${rec.name}: group missing`);
        continue;
      }
      const uid = accountUid(accounts, rec.name);
      if (uid === null) problems.push(`${rec.name}: user missing`);
      else if (uid !== rec.uid) problems.push(`${rec.name}: uid ${uid} != registry ${rec.uid}`);
    }
    return problems.length ? `${problems.slice(0, 20).join("; ")}${problems.length > 20 ? ` (+${problems.length - 20} more)` : ""}` : null;
  }

  /**
   * 单元的本机目录被清掉了（`/var/tmp` 按时限清扫把 `tmp/<单元>` 删了 —— 1-9 review minor 9）：在单元锁里再过一遍幂等的 `unit create`
   *（助手 `ensure_abs_dir` 把 home / cache / tmp 建回 0700 归单元）。开关关着 / 不管单元 / 单元不在登记表 ⇒ false（没修）。失败抛。
   */
  repairUnit(kind: UnitUserKind, id: string): Promise<boolean> {
    return this.withUnitLock(kind, id, async () => {
      const admin = this.osAdmin();
      const rec = this.deps.registry.get(kind, id);
      if (!admin || !rec) return false;
      try {
        await admin.unitCreate(kind, rec.num, id);
      } catch (err) {
        if (unitsUnmanaged(err)) return false;
        throw err;
      }
      log.warn("unit local directories repaired (unit create re-run)", { kind, id, name: rec.name });
      return true;
    });
  }

  /** 建项目：分号 + （开关开着）root 助手建 `gk-p-<n>`、`projects/<id>` 改 0700 归它、本地 home / cache / tmp、uploads 分区。失败抛。 */
  projectCreated(id: string): Promise<UnitRecord> {
    return this.created("p", id);
  }
  /** 删项目：（开关开着）root 助手把 `projects/<id>` 停进 `.trash`（决议 31 ④）、删用户 + 本地目录，再退号。
   *  OS 收尾失败只记日志、号照退；`ok:false` 让调用方知道树可能还在原处（projects.ts 据此报错而不是假装删成）。
   *  T270 · `quiet`：成功的「unit user deleted / unit retired」降 debug —— 删项目那条路把号并进 `project delete finished` 一行；失败照旧 ERROR。 */
  projectRemoved(id: string, opts: { quiet?: boolean } = {}): Promise<UnitRemoval> {
    return this.removed("p", id, opts.quiet === true);
  }
  staffCreated(id: string): Promise<UnitRecord> {
    return this.created("s", id);
  }
  staffRemoved(id: string): Promise<boolean> {
    return this.removed("s", id, false).then((r) => r.ok);
  }

  private created(kind: UnitUserKind, id: string): Promise<UnitRecord> {
    // 单元锁：开机那一轮正在修这个单元 / 删除还没收尾时排在它后面（review major 1）
    return this.withUnitLock(kind, id, async () => {
      const rec = this.deps.registry.allocate(kind, id);
      const admin = this.osAdmin();
      if (!admin) return rec;
      try {
        await admin.unitCreate(kind, rec.num, id);
        log.info("unit user created", { kind, id, name: rec.name });
      } catch (err) {
        if (!unitsUnmanaged(err)) throw err;
        log.warn("the work machine does not manage units; created without an OS identity", { kind, id, reason: errText(err) });
      }
      return rec;
    });
  }

  private removed(kind: UnitUserKind, id: string, quiet: boolean): Promise<UnitRemoval> {
    return this.withUnitLock(kind, id, async () => {
      const rec = this.deps.registry.get(kind, id);
      if (!rec) return { ok: true, num: null, name: null, osUser: null };
      let osUser: UnitRemoval["osUser"] = null;
      const admin = this.osAdmin();
      if (admin) {
        // 这个单元的常驻文件助手是接入端起的（1-5）：root 助手 unit delete 先 `pkill -KILL -u <单元>`，助手随之退出，
        // 接入端那边在途请求 EPIPE、watch 发 fs.watch-error，下次按需重起（单元已删 ⇒ 拒）
        try {
          await admin.unitDelete(kind, rec.num, id);
          osUser = "deleted";
          log[quiet ? "debug" : "info"]("unit user deleted", { kind, id, name: rec.name });
        } catch (err) {
          if (unitsUnmanaged(err)) {
            log.warn("the work machine does not manage units; number retired without an OS delete", { kind, id, reason: errText(err) });
          } else {
            osUser = "failed";
            log.error("unit user delete failed; number retired anyway", { kind, id, name: rec.name, err: errText(err) });
          }
        }
      }
      this.deps.registry.retire(kind, id, { quiet });
      return { ok: osUser !== "failed", num: rec.num, name: rec.name, osUser };
    });
  }

  /** 串行执行（见 `chain`）：前一轮失败不影响后一轮。 */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * 域 bump 之后的对账（决议 30：域组 + 决议 48 读者组）：排在串行链上；已经有一轮排着没开跑 ⇒ 合进那一轮（它开跑时读的就是最新的库）。
   * 不抛：对账自己记账记日志，下一次 bump 再试。
   */
  reconcileSoon(grants: () => ReaderGrants): Promise<void> {
    // 活域的号当场分（同步 —— 与 1-9 之前 bump 返回时号已在同义）；OS 那半排队。分号失败留给对账那一轮记账
    for (const d of this.deps.db.listDomains()) {
      try {
        this.deps.registry.allocate("d", d.id);
      } catch {
        /* 见上 */
      }
    }
    if (this.queuedSoon) return this.queuedSoon;
    const queued = this.exclusive(async () => {
      this.queuedSoon = null;
      await this.reconcileDomainsNow();
      await this.reconcileReadersNow(grants());
    }).catch((err: unknown) => log.error("unit reconcile after a domain change failed", { err: errText(err) }));
    this.queuedSoon = queued;
    return queued;
  }

  /**
   * 域组对账（决议 30）：库里每个活域 ⇒ 有号、有组、目录属主 / 模式到位（每次都过一遍 `domain create`，助手幂等 ——
   * review #3 [major]：只在「组不在」时才建，建组之后目录那半截失败的就永远修不到）、组成员 == 成员项目的单元集合；
   * 登记表里活着而库里没了的域 ⇒ 删组、退号。任何一步失败只记账、继续下一个域；下一次 bump 再试。工作机连不上 ⇒ 只分号、
   * 退役域的号先不退（组可能还在）。开关关着 / 工作机不管单元 ⇒ 只做分号 / 退号。
   */
  reconcileDomains(): Promise<ReconcileSummary> {
    return this.exclusive(() => this.reconcileDomainsNow());
  }

  private async reconcileDomainsNow(): Promise<ReconcileSummary> {
    const out: ReconcileSummary = { domains: 0, groupsCreated: 0, groupsRepaired: 0, groupsDeleted: 0, membersAdded: 0, membersRemoved: 0, errors: [] };
    const live = this.deps.db.listDomains();
    const liveIds = new Set(live.map((d) => d.id));
    const accounts = await this.accountsFor(out.errors);
    for (const domain of live) {
      let rec: UnitRecord;
      try {
        rec = this.deps.registry.allocate("d", domain.id);
      } catch (err) {
        out.errors.push(`${domain.id}: ${errText(err)}`);
        continue;
      }
      out.domains += 1;
      const admin = this.osAdmin();
      if (!admin || !accounts) continue;
      try {
        await this.reconcileDomainGroup(admin, accounts, domain.id, rec, out);
      } catch (err) {
        if (unitsUnmanaged(err)) continue;
        out.errors.push(`${domain.id}: ${errText(err)}`);
        log.error("domain group reconcile failed", { domainId: domain.id, group: rec.name, err: errText(err) });
      }
    }
    for (const rec of this.deps.registry.list().filter((r) => r.kind === "d" && !liveIds.has(r.id))) {
      if (!(await this.retireDomainGroup(rec, accounts, out))) continue; // 组还在 ⇒ 号先不退，下一次对账再删
      this.deps.registry.retire("d", rec.id);
    }
    if (out.groupsCreated || out.groupsDeleted || out.membersAdded || out.membersRemoved || out.errors.length) log.info("domain groups reconciled", { ...out });
    else if (out.groupsRepaired) log.debug("domain groups reconciled (no change)", { ...out });
    return out;
  }

  /** 一个活域：幂等 `domain create`（组缺就建、目录 chown / chgrp / 2770 到位），再把组成员对齐成员项目的单元。 */
  private async reconcileDomainGroup(admin: UnitAdminApi, accounts: UnitAccounts, domainId: string, rec: UnitRecord, out: ReconcileSummary): Promise<void> {
    const existing = groupMembers(accounts, rec.name);
    await admin.domainCreate(rec.num, domainId);
    if (existing === null) out.groupsCreated += 1;
    else out.groupsRepaired += 1;
    const actual = existing ?? [];
    const desired = new Map<string, number>();
    for (const projectId of this.deps.db.projectsOfDomain(domainId)) {
      const p = this.deps.registry.get("p", projectId);
      // 主项目（可入域，只在母舰）永远没有单元：母舰 STUDIO_UID_ISOLATION 关着，走不到这里。母舰若开隔离，主项目入域会在这里
      // 每轮 WARN，且主席位（宿主用户）不在域组里 ⇒ 读写不了 2770 的域目录 —— 开之前先给主项目定组成员口径。
      if (!p) {
        log.warn("domain member project has no unit; membership skipped until it is allocated", { domainId, projectId });
        continue;
      }
      desired.set(p.name, p.num);
    }
    for (const [name, num] of desired) {
      if (actual.includes(name)) continue;
      await admin.member("add", rec.num, num);
      out.membersAdded += 1;
    }
    for (const name of actual) {
      const parsed = parseUnitName(name);
      if (!parsed || parsed.kind !== "p" || desired.has(name)) continue;
      await admin.member("remove", rec.num, parsed.num);
      out.membersRemoved += 1;
    }
  }

  /** 退役域删组；可以退号 ⇒ true。开关关着 / 不管单元 ⇒ 直接 true；工作机连不上（没有账号表）或删组失败 ⇒ false。 */
  private async retireDomainGroup(rec: UnitRecord, accounts: UnitAccounts | null, out: ReconcileSummary): Promise<boolean> {
    const admin = this.osAdmin();
    if (!admin) return true;
    if (!accounts) return false;
    try {
      // 域用户的文件助手同上：domain delete 先 pkill -u，接入端的助手随之退出
      await admin.domainDelete(rec.num);
      out.groupsDeleted += 1;
      return true;
    } catch (err) {
      if (unitsUnmanaged(err)) return true;
      out.errors.push(`${rec.id}: ${errText(err)}`);
      log.error("domain group delete failed; will retry on next reconcile", { domainId: rec.id, group: rec.name, err: errText(err) });
      return false;
    }
  }

  /** 这一轮对账用的工作机账号表；开关关着 / 不管单元 ⇒ null（不记错）；连不上 ⇒ null 并记一条 `os:` 错。 */
  private async accountsFor(errors: string[]): Promise<UnitAccounts | null> {
    const admin = this.osAdmin();
    if (!admin) return null;
    try {
      return await admin.list();
    } catch (err) {
      if (!unitsUnmanaged(err)) {
        errors.push(`os: ${errText(err)}`);
        log.error("unit reconcile skipped the OS half: the work machine's account list is unavailable", { err: errText(err) });
      }
      return null;
    }
  }

  /**
   * 决议 48（2026-09-26）· 兄弟项目只读的 OS 授权对账：`grants` = 目标项目 id → 读者项目 id 集合（`crossReadGrants`：开了 crossRead
   * 的域里成员互为读者）。每个目标：读者 / 目标都要有单元号；有读者或账号表里还留着 `gk-r-<n>` ⇒ 过一遍 `reader sync`（助手幂等：
   * 组成员求差、顶层 0750 / 0700 只碰一个条目）；两者都无 ⇒ 不叫助手。失败只记账、继续（下一次 bump 再试）。开关关着 / 不管单元不做。
   */
  reconcileReaders(grants: ReaderGrants): Promise<ReaderReconcileSummary> {
    return this.exclusive(() => this.reconcileReadersNow(grants));
  }

  private async reconcileReadersNow(grants: ReaderGrants): Promise<ReaderReconcileSummary> {
    const out: ReaderReconcileSummary = { synced: 0, skipped: 0, errors: [] };
    const accounts = await this.accountsFor(out.errors);
    const admin = this.osAdmin();
    if (!admin || !accounts) return out;
    for (const [targetId, readerIds] of [...grants].sort(([a], [b]) => a.localeCompare(b))) {
      const target = this.deps.registry.get("p", targetId);
      if (!target) {
        if (readerIds.size) log.warn("reader grant target has no unit; skipped until it is allocated", { targetId });
        out.skipped += 1;
        continue;
      }
      const readerNums = this.readerNumsOf(targetId, readerIds);
      const groupLeft = groupMembers(accounts, readerGroupName(target.num)) !== null;
      if (!readerNums.length && !groupLeft) {
        out.skipped += 1;
        continue;
      }
      try {
        await admin.readerSync(target.num, targetId, readerNums);
        out.synced += 1;
      } catch (err) {
        if (unitsUnmanaged(err)) break;
        out.errors.push(`${targetId}: ${errText(err)}`);
        log.error("reader group reconcile failed", { targetId, readers: readerNums, err: errText(err) });
      }
    }
    if (out.synced || out.errors.length) log.info("sibling reader groups reconciled", { ...out });
    return out;
  }

  /** 读者项目 id → 单元号（按 id 排序；没号的读者跳过、不进 argv）。 */
  private readerNumsOf(targetId: string, readerIds: ReadonlySet<string>): number[] {
    const nums: number[] = [];
    for (const rid of [...readerIds].sort()) {
      const r = this.deps.registry.get("p", rid);
      if (!r) {
        log.warn("reader project has no unit; grant skipped until it is allocated", { targetId, readerId: rid });
        continue;
      }
      nums.push(r.num);
    }
    return nums;
  }

  /** `.trash` 整清（projects / staff）交 root 助手：停进去的树归（已退役的）单元 0700，平台 rm 进不去。开关关着 / 不管单元 ⇒ false，调用方走老路。
   *  递归删除可能几十秒（接入端给助手 10 分钟）；失败抛 UnitAdminError 给调用方记账。
   *  T270 · 成了只出 debug：调用方各自有终局行 —— 删项目并进 `project delete finished`（`dir.mode:"unit-delete"` + `purgeMs`，
   *  没认领时 `project trash purged` 自己补 INFO），启动清扫有 `project trash sweep finished`。助手原话（条目数 / 并发认领）只在 debug。 */
  async purgeTrash(kind: UnitUserKind): Promise<boolean> {
    const admin = this.osAdmin();
    if (!admin) return false;
    try {
      const out = await admin.trashPurge(kind);
      log.debug("unit trash purged by root helper", { kind, out });
      return true;
    } catch (err) {
      if (unitsUnmanaged(err)) return false;
      throw err;
    }
  }
}

// ─── 开机对账与「单元可用」（1-9）────────────────────────────────────────────

/** 启动时最多等 OS 那半多久：分号不等（同步做完），助手卡住 / 逐个单元修属主很慢时 Studio 不跟着卡（「助手超时 Studio 照样启动」）。 */
export const UNIT_BOOT_BUDGET_MS = 15_000;

export interface UnitProvisionInput {
  /** 在盘上的项目 / Assistant / 活域：每轮现取（重跑时清单可能已经变了）。 */
  projects(): string[];
  staffs(): string[];
  domains(): string[];
  readerGrants(): ReaderGrants;
}

export interface UnitProvisionResult {
  allocate: AllocateAllSummary;
  domains: ReconcileSummary;
  readers: ReaderReconcileSummary;
  /** 这一轮之后工作机的「单元可用」状态；开关关着 ⇒ "off"。 */
  state: UnitPlaneState | "off";
}

/**
 * 开机对账：分号 → 助手建 / 修单元 → 域组 → 读者组，一轮跑完定工作机「单元可用」的状态（admin.status）。
 * 1-9 之前这里任何一步出错 Studio 都拒绝启动（工作机与 Studio 同机，助手坏了就是整台坏了）；拆机后工作机连不上 / 助手超时是
 * 常态故障，Studio 必须照常启动服务界面 —— 于是出错 ⇒ 标 unavailable、记一次 ERROR（原因不变的重试不再刷屏），接入端下次连上来重跑。
 * 读者组失败照旧只 WARN、不算不可用（授权没到位 = 席位读不到兄弟目录，不是泄露）。
 */
export class UnitProvisioner {
  private running: Promise<UnitProvisionResult> | null = null;
  /** 跑着的时候链路又起来了：这一轮是在链路起来之前开的、可能注定失败 ⇒ 跑完再按 relink 的规则补一次（不是 ready 就重跑，ready 就复核）。 */
  private again = false;
  /** 复核（probeAccounts）在飞：链路连着眨眼时不叠。 */
  private probing: Promise<void> | null = null;
  private lastReason: string | null = null;

  constructor(
    private readonly units: UnitLifecycle,
    private readonly admin: UnitAdminApi | null,
    private readonly input: UnitProvisionInput,
  ) {}

  /** 跑一轮；已经在跑 ⇒ 拿同一个结果。不抛。 */
  run(): Promise<UnitProvisionResult> {
    this.running ??= this.runOnce().finally(() => {
      this.running = null;
      if (this.again) {
        this.again = false;
        this.relink();
      }
    });
    return this.running;
  }

  /** 启动那一轮：分号在 run 的第一个 await 之前就做完；OS 那半最多等 budgetMs，过了就先往下启动（结果为 null，这一轮在后台跑完）。 */
  async boot(budgetMs: number = UNIT_BOOT_BUDGET_MS): Promise<UnitProvisionResult | null> {
    const run = this.run();
    let timer: ReturnType<typeof setTimeout> | undefined;
    // 不 unref：boot 是被 await 的，预算内这个定时器就该撑着事件循环（跑完 / 到点都会清掉）
    const late = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), budgetMs);
    });
    const result = await Promise.race([run, late]);
    clearTimeout(timer);
    if (result === null) log.warn("unit provisioning is still running after the boot budget; Studio starts without waiting for it", { budgetMs });
    return result;
  }

  /**
   * 任何一台机器的接入端（重）连上来（studio.ts 挂在 onAgentUp —— 1-9 review minor 5：从前只挂本机那条，远程的永远不跑）：
   * 上一轮没成（不可用 / 不管单元 / 还没问过）⇒ 再跑一轮；`ready` ⇒ **复核**（一次账号表：活单元的用户在、uid 对，活域的组在）——
   * 工作机可能在断开期间被重建 / 还原过，全对才留在 ready，否则重跑一轮（缺的补建、不符的标不可用）。
   * 取哪条链路问由 UnitAdmin 定（一个 Space 一台工作机；多机按机器分派是 §12 的后续）。
   */
  relink(): void {
    if (!this.admin) return;
    if (this.running) {
      this.again = true;
      return;
    }
    if (this.admin.status.state !== "ready") {
      void this.run();
      return;
    }
    this.probing ??= this.reprobe().finally(() => {
      this.probing = null;
    });
  }

  /** ready 的工作机重连后的复核：不对 ⇒ 重跑一轮（run 自己定状态、记日志）。 */
  private async reprobe(): Promise<void> {
    const problem = await this.units.probeAccounts();
    if (problem === null) {
      log.debug("work machine reconnected; unit accounts still match the registry");
      return;
    }
    log.warn("work machine reconnected with unit accounts that no longer match the registry; re-running unit provisioning", { problem: problem.slice(0, 2000) });
    await this.run();
  }

  private async runOnce(): Promise<UnitProvisionResult> {
    // allocateAll 的分号在它第一个 await 之前同步做完 —— 这里在它之前不许有任何 await（boot() 靠这一点「不等 OS 也有号」）
    const empty = { allocated: 0, created: 0, repaired: 0, skipped: 0, mismatched: [], errors: [] };
    let allocate: AllocateAllSummary = empty;
    let domains: ReconcileSummary = { domains: 0, groupsCreated: 0, groupsRepaired: 0, groupsDeleted: 0, membersAdded: 0, membersRemoved: 0, errors: [] };
    let readers: ReaderReconcileSummary = { synced: 0, skipped: 0, errors: [] };
    try {
      allocate = await this.units.allocateAll({ projects: this.input.projects(), staffs: this.input.staffs(), domains: this.input.domains() });
      domains = await this.units.reconcileDomains();
      readers = await this.units.reconcileReaders(this.input.readerGrants());
    } catch (err) {
      allocate = { ...allocate, errors: [...allocate.errors, `provisioning: ${errText(err)}`] };
    }
    return { allocate, domains, readers, state: this.settle(allocate, domains, readers) };
  }

  /** 这一轮的账 → 工作机「单元可用」状态。进入不可用 / 原因变了才记 ERROR；恢复记 INFO。 */
  private settle(a: AllocateAllSummary, d: ReconcileSummary, r: ReaderReconcileSummary): UnitPlaneState | "off" {
    if (r.errors.length) log.warn("sibling reader groups: some grants failed; retried on the next domain change", { errors: r.errors });
    const admin = this.admin;
    if (!admin) return "off";
    const state = admin.status.state;
    if (state === "unmanaged") {
      const reason = admin.status.reason ?? "unmanaged";
      if (this.lastReason !== reason) log.warn("uid isolation is on but the work machine does not manage units; running as the no-isolation form", { reason });
      this.lastReason = reason;
      return "unmanaged";
    }
    const problems = [...a.mismatched, ...a.errors, ...d.errors.map((e) => `domain ${e}`)];
    if (problems.length) {
      const reason = problems.join("; ").slice(0, 2000);
      if (this.lastReason !== reason) log.error("work machine unavailable for unit operations; Studio keeps running and retries when the agent reconnects", { reason });
      else log.debug("unit provisioning still failing", { reason });
      this.lastReason = reason;
      admin.markUnavailable(reason);
      return "unavailable";
    }
    if (state !== "ready" && this.lastReason !== null) log.info("work machine ready for unit operations again");
    this.lastReason = null;
    admin.markReady();
    return "ready";
  }
}

/**
 * 域数上限（决议 20 / MAX_DOMAINS_PER_PROJECT）：NFS AUTH_SYS 每次请求最多带 16 个附加组，项目固定占四个。
 * 只在开关开着时拒 —— 关着时域目录不靠组，上限没有意义（母舰逐字节不变）。`domainId` = 正在改的那个域（PATCH 成员 /
 * 入既有域）：项目已在其中的不重复计数。返回 null = 放行。
 */
export function domainCapRefusal(
  db: Pick<StudioDb, "domainsOfProject">,
  projectIds: readonly string[],
  domainId: string | null,
): { code: "too_many_domains"; message: string } | null {
  if (!isolationOn()) return null;
  for (const projectId of projectIds) {
    const others = db.domainsOfProject(projectId).filter((d) => d.id !== domainId).length;
    if (others + 1 > MAX_DOMAINS_PER_PROJECT) {
      return {
        code: "too_many_domains",
        message: `Project "${projectId}" is already a member of ${others} shared domains; a project can join at most ${MAX_DOMAINS_PER_PROJECT}. Remove it from another domain first.`,
      };
    }
  }
  return null;
}
