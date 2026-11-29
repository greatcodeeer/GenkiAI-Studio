/**
 * 单元登记表（2026-09-24 租户 uid 隔离 · 计划 §9.6 决议 20 / 24 / 28）。
 *
 * 一个「单元」= 一个拥有自己 OS 身份的隔离边界：项目（`gk-p-<n>`）、Assistant（`gk-s-<n>`）、共享域（`gk-d-<n>`：
 * 一个组 + 一个同名 nologin 用户，决议 31 ③ —— 域内容的读写由平台以域用户经常驻助手去碰，成员单元经组进）。
 * 三种共用**同一个**递增序号 n，永不复用（删了只记 deleted_at，行永远留着；
 * 同 id 删后再建拿新号）。uid = gid = 30000 + n，段上限 39999。
 *
 * 真身在 studio.db 的 `unit_ids`；每次变更同步镜像到平台保险库 `uids.json`（root 侧
 * genkiai-restore 只读镜像，不开数据库）。**没有保险库的机器**（母舰 / 开发态）不写镜像、也不会有人来读。
 *
 * 开关 `STUDIO_UID_ISOLATION=on`：关着时（含母舰、开发态、切换前的租户机）登记表照常分号，但 `seatUserOf()`
 * 一律返回 null ⇒ exec.ts 退回固定的 `STUDIO_EXEC_USER`（ubuntu）—— 行为与今天逐字节相同；开着时按登记表返回
 * `gk-*`，**查不到就抛**，绝不退回 ubuntu / genkiai-svc（原则 8：切身份失败就直接失败）。
 *
 * 这一层只管「号」和「名」；建 OS 用户 / 组、改属主都在 root 助手 genkiai-unit-admin（units/admin.ts 调它）。
 */
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { parseUnitName, UNIT_NUM_MAX, UNIT_UID_BASE, workloadUnitOf } from "@genkiai-studio/shared/agent-protocol";
import { dirname, resolve } from "node:path";
import type { StudioDb, UnitKind, UnitRow } from "../db.js";
import { createLogger } from "../log.js";

export type { UnitKind, UnitRow };

const log = createLogger("units");

/** 决议 48 · 兄弟项目只读的读者组 `gk-r-<n>`：`gid = UNIT_READER_GID_BASE + num`（与单元号段错开）。与 root 助手的 READER_GID_BASE 逐字相等（守卫对账）。 */
export const UNIT_READER_GID_BASE = 40000;
/** 一个项目最多参与的共享域数：NFS AUTH_SYS 每次请求最多 16 个附加组，项目固定占 gk-seats / gk-libw / 私有组三个（决议 48：gk-cred 退场）；12 留一槽余量，暂不随之上调（避免重做 NFS 组预算）。 */
export const MAX_DOMAINS_PER_PROJECT = 12;
/** 保险库里镜像文件的名字（root 脚本按这个名字找）。 */
export const UNIT_MIRROR_FILE = "uids.json";

/** OS 名字：`gk-p-<n>` / `gk-s-<n>` / `gk-d-<n>`。 */
export function unitName(kind: UnitKind, num: number): string {
  return `gk-${kind}-${num}`;
}
export function unitUid(num: number): number {
  return UNIT_UID_BASE + num;
}
/** 项目 `gk-p-<n>` 的读者组名（决议 48）；不是单元，`parseUnitName` 不认它。 */
export function readerGroupName(num: number): string {
  return `gk-r-${num}`;
}

export function isolationOn(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env["STUDIO_UID_ISOLATION"] ?? "").trim() === "on";
}

/** 镜像文件的形状（版本号钉死：root 脚本按 version 拒绝它不认识的形状）。 */
export interface UnitMirror {
  version: 1;
  base: number;
  writtenAt: string;
  units: Array<{ kind: UnitKind; id: string; num: number; uid: number; name: string; deletedAt: number | null }>;
}

export interface UnitRecord {
  kind: UnitKind;
  id: string;
  num: number;
  uid: number;
  name: string;
  createdAt: number;
  deletedAt: number | null;
}

function toRecord(r: UnitRow): UnitRecord {
  return { kind: r.kind, id: r.id, num: r.num, uid: r.uid, name: unitName(r.kind, r.num), createdAt: r.created_at, deletedAt: r.deleted_at };
}

export class UnitRegistry {
  /**
   * @param mirrorDir 保险库根（`platformVaultRoot()`）；null = 不写镜像（母舰 / 开发态 / 保险库还没挂）。
   */
  constructor(
    private readonly db: StudioDb,
    private readonly mirrorDir: string | null,
  ) {}

  /** 活着的那一行；没有 ⇒ null。 */
  get(kind: UnitKind, id: string): UnitRecord | null {
    const r = this.db.unitLive(kind, id);
    return r ? toRecord(r) : null;
  }

  /**
   * 分号（幂等：已有活行原样返回）。事务内取 max(num)+1 —— 含已退役的行，号永不回头。
   * 超段抛错，调用方（建项目 / 建 Assistant / 建域）把它当建失败处理。
   */
  allocate(kind: UnitKind, id: string): UnitRecord {
    if (!id || id.includes("/") || id.includes("\0")) throw new Error(`unit id is not usable: ${JSON.stringify(id)}`);
    const { row, created } = this.db.raw.transaction((): { row: UnitRow; created: boolean } => {
      const live = this.db.unitLive(kind, id);
      if (live) return { row: live, created: false };
      const num = this.db.unitMaxNum() + 1;
      // 序号上限（shared UNIT_NUM_MAX）：超了拒绝分号 —— 不是"再往上找一段"，段是与主机对齐的契约
      if (num > UNIT_NUM_MAX) throw new Error(`unit number space exhausted (max ${UNIT_NUM_MAX})`);
      const fresh: Omit<UnitRow, "deleted_at"> = { num, kind, id, uid: unitUid(num), created_at: Date.now() };
      this.db.unitInsert(fresh);
      // 镜像与插行同一事务（review #2 [major]）：镜像写不出去 ⇒ 抛 ⇒ 插行回滚、分号失败 —— 切换 / 还原读的是镜像，
      // 不许它悄悄落后于登记表（原则 8）。幂等命中不到这里：登记表没变，镜像不重写。
      this.writeMirror({ strict: true });
      return { row: { ...fresh, deleted_at: null }, created: true };
    })();
    const rec = toRecord(row);
    if (created) log.info("unit allocated", { kind, id, num: rec.num, name: rec.name });
    return rec;
  }

  /** 退役：只记 deleted_at，号不回收。没有活行 ⇒ 无事发生（幂等）。`quiet`（T270）：号已并进调用方的收尾行 ⇒ 这行降 debug。 */
  retire(kind: UnitKind, id: string, opts: { quiet?: boolean } = {}): UnitRecord | null {
    const live = this.db.unitLive(kind, id);
    if (!live) return null;
    this.db.unitRetire(live.num, Date.now());
    log[opts.quiet ? "debug" : "info"]("unit retired", { kind, id, num: live.num });
    // 退役不因镜像失败而抛（删除路径不能卡在收尾）：镜像最多多列一个已退役的单元（多包含、不遗漏），下一次任何写 / 启动 resync 补上
    this.writeMirror({ strict: false });
    return toRecord({ ...live, deleted_at: Date.now() });
  }

  /** W1（决议 36）：按单元名找活行 —— CDP 网关把 token 里的 ns 解析回 kind / id。名字形状不对 / 号上没有活行 / kind 不符 ⇒ null。 */
  byName(name: string): UnitRecord | null {
    const parsed = parseUnitName(name);
    if (!parsed) return null;
    const row = this.db.unitRows().find((r) => r.num === parsed.num && r.deleted_at === null);
    return row && row.kind === parsed.kind ? toRecord(row) : null;
  }

  /** 全部行（缺省只活着的；`includeRetired` 连退役的一起，按 num 升序）。 */
  list(includeRetired = false): UnitRecord[] {
    return this.db
      .unitRows()
      .filter((r) => includeRetired || r.deleted_at === null)
      .map(toRecord);
  }

  mirror(): UnitMirror {
    return {
      version: 1,
      base: UNIT_UID_BASE,
      writtenAt: new Date().toISOString(),
      units: this.db.unitRows().map((r) => ({ kind: r.kind, id: r.id, num: r.num, uid: r.uid, name: unitName(r.kind, r.num), deletedAt: r.deleted_at })),
    };
  }

  /** 镜像落盘：临时文件 + rename（root 脚本不会读到半截）；genkiai-svc 0600。没有镜像目录 ⇒ 静默跳过。
   *  `strict`：写不出去就抛（分号路径，与插行同一事务）；否则记 error 并返回 false（退役 / 启动 resync）。 */
  writeMirror(opts: { strict: boolean } = { strict: false }): boolean {
    if (!this.mirrorDir) return true;
    const file = resolve(this.mirrorDir, UNIT_MIRROR_FILE);
    const tmp = `${file}.tmp`;
    try {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(tmp, `${JSON.stringify(this.mirror(), null, 2)}\n`, { mode: 0o600 });
      renameSync(tmp, file);
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (opts.strict) throw new Error(`unit mirror write failed (${file}): ${msg}`);
      log.error("unit mirror write failed; registry is ahead of the mirror until the next write", { file, err: msg });
      return false;
    }
  }
}

/**
 * exec.ts 的身份解析钩子（`installUnitResolver` 在 studio.ts 启动时装）。exec.ts 是底层模块、不能 import db，
 * 所以由这里反向注入；没装（冒烟 / 母舰早期启动）且开关开着 ⇒ 抛，与"查不到"同罪。
 */
export type UnitResolver = (kind: UnitKind, id: string) => UnitRecord | null;
let resolver: UnitResolver | null = null;
export function installUnitResolver(fn: UnitResolver | null): void {
  resolver = fn;
}

/**
 * **exec.ts 唯一该调的入口**：某个席位负载该以哪个 OS 用户跑。
 * - 开关关着 ⇒ null（exec.ts 退回 `STUDIO_EXEC_USER`）；
 * - `staff:<id>` ⇒ `gk-s-<n>`；其它非空 projectId ⇒ `gk-p-<n>`；
 * - `instance:*` / `cli-login:*`（实例级负载，决议 21）⇒ `"platform"`：以平台身份直跑、不 sudo；
 * - projectId 为 null（今天只有母舰的宿主闸审计 commit）⇒ 抛（决议 28：租户机上不允许出现）；
 * - 登记表没有 ⇒ 抛。
 */
export function seatUserOf(projectId: string | null | undefined): string | "platform" | null {
  if (!isolationOn()) return null;
  const w = workloadUnitOf(projectId);
  if (w === null) throw new Error("uid isolation: a seat workload without a project/staff identity is not allowed on a tenant host");
  if (w === "platform") return "platform";
  if (!resolver) throw new Error(`uid isolation: unit resolver not installed (workload ${projectId})`);
  const rec = resolver(w.kind, w.id);
  if (!rec) throw new Error(`uid isolation: no unit registered for ${w.kind === "s" ? "staff" : "project"} ${JSON.stringify(w.id)}`);
  return rec.name;
}

/**
 * W1（决议 36）：负载的单元名 —— CDP 网关的命名空间，**不看开关**（登记表每次启动都分号，切换前后 ns 不变、Chrome 不变孤儿）。
 * 没有单元（主项目 / `instance:*` / `cli-login:*` / 没装 resolver / 登记表没有）⇒ null：不注 token、席位 env 不动。
 */
export function unitNameForWorkload(projectId: string | null | undefined): string | null {
  const w = workloadUnitOf(projectId);
  if (!w || w === "platform" || !resolver) return null;
  return resolver(w.kind, w.id)?.name ?? null;
}

/**
 * W7（决议 41 ②）：某个房间（projectId / `staff:<id>`）的 library **私有域** —— 开关开着且房间有单元 ⇒ 单元名
 * （私有 skills / MCP 根 `library-custom/{skills,mcp}/units/<单元>`、按单元的 --mcp-config）；关着 / 主项目（没有单元）/
 * `instance:*` / 没登记 ⇒ null：只看公共根，与今天逐字节相同。与 `unitNameForWorkload` 同一份解析，只是多看开关。
 */
export function unitScopeOf(roomKey: string | null | undefined): string | null {
  if (!isolationOn()) return null;
  return unitNameForWorkload(roomKey);
}
