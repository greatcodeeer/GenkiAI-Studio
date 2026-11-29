/**
 * 单元身份（租户 uid 隔离）：接入端**只有一个**身份来源 —— 这台机器上的目录属主。
 *
 * genkiai-unit-admin 建目录时就把属主定死了：`projects/<id>` / `staff/<id>` 归单元用户 0700（看 uid），`shared/<d>` 归
 * genkiai-svc:gk-d-<n> 2770（看 gid）；`units/<单元>` / `tmp/<单元>` / `lib-skills/<单元>` / `lib-mcp/<单元>`（1-5）
 * 名字说是哪个单元、属主 uid 还得对得上它（这四种都由 genkiai-unit-admin 建成 `<单元>:<单元>` 0700）。接入端没有 studio.db，也不读 uids.json 镜像：
 * 母舰、旧形态、拆分工作机一个判法，没有要同步的文件。proc（seat.ts 选席位身份）与 fs（选助手身份）共用这一份。
 * 查不到一律 null，由调用方决定抛（隔离开着时切不成身份就失败，原则 8）。
 */
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { FS_ROOT_RE, parseUnitName, UNIT_NUM_MAX, UNIT_UID_BASE, type UnitKind } from "@genkiai-studio/shared/agent-protocol";
import type { FsRoots } from "./config.js";

/** 以单元身份服务的根的种类（名字里的 id 给出目录，属主给出单元）。其余种类（uploads / library / skills / lib-public / top）以接入端自己的身份服务。 */
export type UnitRootKind = "projects" | "staff" | "shared" | "units" | "tmp" | "lib-skills" | "lib-mcp";

/** (kind, id) → 单元名；根没配 / 目录不在 / 属主不在号段 ⇒ null。 */
export type UnitLookup = (kind: UnitKind, id: string) => string | null;

/** 根目录属主 → 单元名：projects / staff 看 uid，shared 看 gid；units / tmp / lib-* 名字 + 属主两样都要。落在号段外 ⇒ null。 */
export function unitNameFromOwner(kind: UnitRootKind, id: string, owner: { uid: number; gid: number }): string | null {
  if (kind === "units" || kind === "tmp" || kind === "lib-skills" || kind === "lib-mcp") return ownedByNamedUnit(id, owner.uid);
  const n = (kind === "shared" ? owner.gid : owner.uid) - UNIT_UID_BASE;
  if (!Number.isInteger(n) || n < 1 || n > UNIT_NUM_MAX) return null;
  return `gk-${kind === "projects" ? "p" : kind === "staff" ? "s" : "d"}-${n}`;
}

/**
 * 下一级就是单元名的根（单元 CLI 家目录、单元临时区、library 私有面，genkiai-unit-admin 建成 `<单元>:<单元>` 0700）：名字给出单元，
 * 属主 uid 必须恰是那个单元的（uid = 30000 + n）。只认名字等于把身份交给目录名 —— 谁在这些根下建得了一个 `gk-p-7` 目录，
 * 谁就能让助手以 gk-p-7 起。
 */
function ownedByNamedUnit(id: string, uid: number): string | null {
  const unit = parseUnitName(id);
  return unit && uid === UNIT_UID_BASE + unit.num ? id : null;
}

const ROOT_OF: Record<UnitKind, "projects" | "staff" | "shared"> = { p: "projects", s: "staff", d: "shared" };

export type OwnerStat = (path: string) => { uid: number; gid: number; isDirectory(): boolean };

/**
 * 按目录属主解析单元：p → lstat(`<projects>/<id>`).uid，s → lstat(`<staff>/<id>`).uid，d → lstat(`<shared>/<id>`).gid。
 * id 先过 fs 通道同一条根名判据（`FS_ROOT_RE`、不许 `.` 开头）：`..` / 斜杠会让 stat 落到别的目录、认错属主。
 * **lstat 不跟随**（1-5 review minor 11）：目录项被换成指向别的单元目录的链接时，跟随 stat 会认成那个单元 —— 链接不是目录 ⇒ null（拒）。
 * `stat` 只给冒烟换（真目录 + 假属主）。
 */
export function unitLookupByOwner(roots: FsRoots, stat: OwnerStat = lstatSync): UnitLookup {
  return (kind, id) => {
    const root = ROOT_OF[kind];
    const base = roots[root];
    if (!base || id.startsWith(".") || !FS_ROOT_RE.test(`${root}/${id}`)) return null;
    let st: ReturnType<OwnerStat>;
    try {
      st = stat(join(base, id));
    } catch {
      return null;
    }
    return st.isDirectory() ? unitNameFromOwner(root, id, st) : null;
  };
}
