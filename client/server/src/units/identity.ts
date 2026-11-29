/**
 * 身份判据（纯：只读 env 与单元登记表，不起任何进程）—— 1-1 从 engine/exec.ts 挪出来：执行缝只剩 env 组装 + 接入端调用，
 * 「这个负载归谁、会以谁的身份跑」是另一回事，与起进程无关。
 *
 * **只是 Studio 的预判，从不是授权判定**：真正以谁的身份起进程在接入端（client/agent/src/seat.ts，按目录属主判，还要过一次
 * sudoers 放行探测）。这里的结论只拿来**选路径 / 选做法**：临时目录与证据目录落哪一侧（gate-host、unitTmpDirFor）、要不要预铺信任
 * （cli / codex 席）、root 通道提示词要不要注入。以谁的身份发信号不在 Studio（1-3 起杀树归接入端；从前的 engine/local-signal.ts、
 * units/helper-seat.ts 已删）。
 */
import { dirname, resolve } from "node:path";
import { userInfo } from "node:os";
import { fixedSeatUser, parseUnitName } from "@genkiai-studio/shared/agent-protocol";
import type { TenantCtx } from "../engine/tenant-env.js";
import { isolationOn, seatUserOf } from "./registry.js";

/**
 * `STUDIO_EXEC_USER=<user>`（开通时写进 studio.env）：固定席位用户。未设、或等于当前进程用户（母舰 / 开发态）= null。
 * 每次调用现读 env（不缓存）。读法只有 shared `fixedSeatUser` 一份（接入端 seat.ts 同它）。
 */
export function seatUser(): string | null {
  let me = "";
  try {
    me = userInfo().username;
  } catch {
    /* 容器里可能取不到 */
  }
  return fixedSeatUser(process.env["STUDIO_EXEC_USER"], me);
}

/**
 * 某个负载**会**以哪个 OS 用户跑（开关关 ⇒ 固定席位用户，母舰 / 开发态 = null；开 ⇒ 登记表的单元，实例级 ⇒ null；查不到 ⇒ 抛）。
 * 开关是唯一的判据（3-6）：拆分形态的控制机上没有 `STUDIO_EXEC_USER`（固定席位用户是工作机的事实），从前「没设固定用户 ⇒ 一律固定值」把它当成了
 * 第二个开关 —— 开着却把每只席位预判成平台自己，配置文件落到控制面的临时区、交给远程工作机时 EXDEV。
 * **路径选择器，不是授权判定**：接入端还会按 sudoers 探测决定 node / git 换不换得成身份（这里没有那一步）。gate-host 据此选跑手的 cwd
 * 与证据目录 —— 固定席位下落状态根的 data/，单元下接入端没放行就直接拒（fail closed），不会落错侧。
 */
export function seatUserFor(ctx: TenantCtx | undefined): string | null {
  if (!isolationOn()) return seatUser();
  const resolved = seatUserOf(ctx?.projectId);
  return resolved === "platform" ? null : resolved;
}

/** 该负载会以单元身份（gk-*）起席位进程吗 —— cli-session / codex-session 用它跳过平台侧的信任预铺：单元的 CLI 家目录归
 *  单元 0700，平台写不进去，而根助手 unit create 已经把信任铺好了（决议 40 ②）。 */
export function spawnsAsUnit(ctx: TenantCtx | undefined): boolean {
  const user = seatUserFor(ctx);
  return !!user && parseUnitName(user) !== null;
}

/** 2026-09-26 · 该负载里 skill 跑手（review / bugfinder 的 cli.mjs）的状态根，会话表落 `<根>/data/`。与跑手自己的判据同一条：
 *  单元席位 = 接入端注入的 GENKIAI_ROOT（`<租户根>/units/<单元>`）；否则继承的 GENKIAI_ROOT，再否则脚本位置上推两级 = skills 根的上一级。
 *  租户根只有 `cfg.tenantRoot` 一份（3-6：拆分形态 = 名字 `<dataDir>/work-machine`，控制机上没有 GENKIAI_TENANT_ROOT —— 从前这里直读 env，
 *  拆分形态下为空 ⇒ 退到 skills 根的上一级 = 一切根的父目录，路由表叫不出名字）；回的是 Studio 视角的路径，归 `units/<单元>` 这一行。 */
export function skillStateRootFor(ctx: TenantCtx | undefined, tenantRoot: string | null, skillsRoot: string): string {
  const user = seatUserFor(ctx);
  if (user && parseUnitName(user) && tenantRoot) return `${tenantRoot}/units/${user}`;
  return (process.env["GENKIAI_ROOT"] ?? "").trim() || dirname(resolve(skillsRoot));
}

/**
 * 租户实例身份。`STUDIO_TENANT_ID=<sub>`（开通工具写进实例 env）；未设 = 单租户形态返回空串；拼错值当场抛（W2 同纪律）。
 */
export function tenantId(): string {
  const raw = (process.env["STUDIO_TENANT_ID"] ?? "").trim();
  if (raw === "") return "";
  if (!/^[a-z][a-z0-9]{0,62}$/.test(raw)) {
    throw new Error(`STUDIO_TENANT_ID="${raw}" is not a valid tenant id (expected ^[a-z][a-z0-9]{0,62}$)`);
  }
  return raw;
}
