/**
 * root 助手 `genkiai-unit-admin` 的平台侧客户端（2026-09-24 租户 uid 隔离 · 计划 §9.6 决议 24 / 29；1-9 起经接入端）。
 *
 * 1-9 之前 Studio 自己同步跑 `sudo -n genkiai-unit-admin …`。拆机后 OS 用户 / 组 / 目录属主都在工作机上，控制机上既没有助手也没有那条
 * sudoers —— 这里改成接入端 `unit.admin { op, args }` 帧的**异步**客户端（PROTOCOL §4.7）：参数只有种类 / 号 / id，助手 argv 由共享判据
 * （`unitAdminCall`）拼，接入端收到再判一遍、在工作机上 `sudo -n -- <助手>`。方法名与参数与从前相同，返回值变成 Promise。
 *
 * 失败分三种（调用方据此分流，见 lifecycle.ts）：
 * - 链路层（EUNREACHABLE / ETIMEDOUT / ECTRLGONE，`unitPlaneDown`）：工作机此刻不可用 —— 建单元失败、删单元报错、对账记账；
 *   启动那一轮据此把「单元可用」标成 unavailable、Studio 照常启动，接入端再连上来时重跑（UnitProvisioner）。
 * - ENOTSUP（`unitsUnmanaged`）：这台机器不管单元（隔离关着 / 助手没装）⇒ 状态记 unmanaged，lifecycle 按开关关着的老路走（= 1-9 之前
 *   admin 为 null）。
 * - 助手拒了（非零退出；消息里带退出码与 stderr）：UnitAdminError，与从前同步调用的失败语义相同。
 */
import { LinkError } from "@genkiai-studio/shared/agent-link";
import {
  unitAccountsOf,
  unitAdminCall,
  unitAdminExitOf,
  unitAdminOutOf,
  unitAdminTimeoutMs,
  type UnitAccounts,
  type UnitAdminArgs,
  type UnitAdminOp,
} from "@genkiai-studio/shared/agent-protocol";
import { agentLinkFor } from "../agent-client/boot.js";
import { linkOutcomeOf } from "../agent-client/child.js";
import type { AgentLinkHost } from "../agent-client/link-host.js";
import type { UnitKind } from "../db.js";

/** 有 OS 用户的两种单元（域只有组）。 */
export type UnitUserKind = Exclude<UnitKind, "d">;

/** Studio 的请求时限 = 接入端给助手的时限 + 这点余量：让接入端的 ETIMEDOUT（带原因）先到，而不是 Studio 自己先放弃。 */
const REPLY_GRACE_MS = 5_000;
/** 除链路类别（`linkOutcomeOf`，一份判据）之外也算「工作机此刻不可用」的码：接入端不回（ETIMEDOUT）。 */
const PLANE_DOWN_CODES: ReadonlySet<string> = new Set(["ETIMEDOUT"]);

export class UnitAdminError extends Error {
  constructor(
    /** 协议 op（`unit.create` …）。 */
    public readonly op: UnitAdminOp,
    /** 助手 argv（诊断用；`list` 不经助手 ⇒ 空）。 */
    public readonly argv: readonly string[],
    /** errno 名 / 协议码（接入端给的，或 Studio 本地合成的 EUNREACHABLE）。 */
    public readonly code: string,
    /** 助手的退出码；不是助手退出（链路、接入端自己的拒绝）⇒ null。 */
    public readonly status: number | null,
    /** 助手的 stderr（接入端原样转来、已截断），或接入端 / 链路的一句话原因。 */
    public readonly stderr: string,
  ) {
    // `list` 不经助手（接入端自己读账号表）：标签写 unit.admin list，免得读日志的人去找一条并不存在的助手调用
    super(`${argv.length ? `genkiai-unit-admin ${argv.join(" ")}` : `unit.admin ${op}`} failed (${status ?? code}): ${stderr || "(no stderr)"}`);
    this.name = "UnitAdminError";
  }
}

function codeOf(err: unknown): string | null {
  return err instanceof UnitAdminError || err instanceof LinkError ? err.code : null;
}
/** 工作机此刻不可用（链路层）：调用方按失败处理，启动那一轮据此标 unavailable。 */
export function unitPlaneDown(err: unknown): boolean {
  const code = codeOf(err);
  return code !== null && (linkOutcomeOf(err) !== null || PLANE_DOWN_CODES.has(code));
}
/** 工作机答「不管单元」：按开关关着的老路走，不当故障。 */
export function unitsUnmanaged(err: unknown): boolean {
  return codeOf(err) === "ENOTSUP";
}

/**
 * 工作机「单元可用」的状态（1-9）：
 * - `unknown`：还没问过；
 * - `ready`：最近一轮开机对账（UnitProvisioner）干干净净跑完；
 * - `unmanaged`：工作机答过 ENOTSUP —— lifecycle 按开关关着走；
 * - `unavailable`：最近一轮开机对账没跑成（连不上 / 超时 / 助手拒了 / 账号与登记表不符）—— 接入端下次连上来时重跑。
 * 单次调用的链路失败不改它（照样抛给调用方）：重跑一轮要逐个单元过整树修属主，链路眨一下眼不值得。
 */
export type UnitPlaneState = "unknown" | "ready" | "unmanaged" | "unavailable";
export interface UnitPlaneStatus {
  state: UnitPlaneState;
  /** 进入这个状态的原因（ready / unknown ⇒ null）。 */
  reason: string | null;
  since: number;
}

/** lifecycle / 开机对账依赖的那一面（冒烟可以给假的）。 */
export type UnitAdminApi = Pick<
  UnitAdmin,
  "status" | "markReady" | "markUnavailable" | "list" | "unitCreate" | "unitDelete" | "domainCreate" | "domainDelete" | "member" | "readerSync" | "trashPurge"
>;

export class UnitAdmin {
  private plane: UnitPlaneStatus = { state: "unknown", reason: null, since: Date.now() };

  /** `linkOf`：此刻该经哪条链路问（缺省执行缝同一个口子 `agentLinkFor`，没连着当场 EUNREACHABLE、不排队）。 */
  constructor(private readonly linkOf: () => AgentLinkHost = () => agentLinkFor({ projectId: null })) {}

  get status(): UnitPlaneStatus {
    return { ...this.plane };
  }
  markReady(): void {
    this.set("ready", null);
  }
  markUnavailable(reason: string): void {
    this.set("unavailable", reason);
  }

  /** 工作机上的单元账号（接入端读它本机的 /etc/passwd、/etc/group，只回 gk-* 这几种）。 */
  async list(): Promise<UnitAccounts> {
    const reply = await this.call("list", {});
    const accounts = unitAccountsOf(reply);
    if (!accounts) throw new UnitAdminError("list", [], "EBADFRAME", null, "the agent's account list did not match the expected shape");
    return accounts;
  }

  unitCreate(kind: UnitUserKind, num: number, id: string): Promise<string> {
    return this.out("unit.create", { kind, num, id });
  }
  /** 带 `id` ⇒ root 助手先把 `<根>/<id>` 停进 `.trash` 再删用户（决议 31 ④：平台进不去单元 0700 目录、停不了）。 */
  unitDelete(kind: UnitUserKind, num: number, id?: string): Promise<string> {
    return this.out("unit.delete", { kind, num, id: id ?? null });
  }
  domainCreate(num: number, id: string): Promise<string> {
    return this.out("domain.create", { num, id });
  }
  domainDelete(num: number): Promise<string> {
    return this.out("domain.delete", { num });
  }
  member(op: "add" | "remove", domainNum: number, projectNum: number): Promise<string> {
    return this.out(op === "add" ? "member.add" : "member.remove", { domain: domainNum, project: projectNum });
  }
  /** 决议 48 · 兄弟项目只读：`projects/<id>` 的读者组 gk-r-<n> 成员 = readerNums 的项目单元、顶层 0750；空 ⇒ 删组、回 0700。幂等。 */
  readerSync(targetNum: number, targetId: string, readerNums: readonly number[]): Promise<string> {
    return this.out("reader.sync", { num: targetNum, id: targetId, readers: [...readerNums] });
  }
  /** `trash purge` 递归删整棵停走的树，可能几十秒：接入端给它 10 分钟（UNIT_ADMIN_PURGE_TIMEOUT_MS）。 */
  trashPurge(kind: UnitUserKind): Promise<string> {
    return this.out("trash.purge", { kind });
  }

  // ─── 内部 ─────────────────────────────────────────────────────────────

  /** 助手子命令：回执里的 `out` 是助手 stdout（一行人读的句子，只记日志）；形状不对不算失败（助手已经做成了）。 */
  private async out<O extends Exclude<UnitAdminOp, "list">>(op: O, args: UnitAdminArgs[O]): Promise<string> {
    return unitAdminOutOf(await this.call(op, args)) ?? "";
  }

  private async call<O extends UnitAdminOp>(op: O, args: UnitAdminArgs[O]): Promise<Record<string, unknown>> {
    // 发之前按同一份判据自查：调用方给错了参数当场 EINVAL，不上线
    const checked = unitAdminCall(op, args);
    if ("code" in checked) throw new UnitAdminError(op, [], checked.code, null, checked.message);
    const argv = checked.call.argv ?? [];
    try {
      const host = this.linkOf();
      const reply = await host.request("unit.admin", { op, args }, unitAdminTimeoutMs(op) + REPLY_GRACE_MS);
      // 答「不管单元」之后又正常回话了（接入端换了配置重起）：退回 unknown，让下一轮开机对账重新定性
      if (this.plane.state === "unmanaged") this.set("unknown", null);
      return reply;
    } catch (err) {
      const e = toUnitAdminError(op, argv, err);
      if (e.code === "ENOTSUP") this.set("unmanaged", e.stderr);
      throw e;
    }
  }

  private set(state: UnitPlaneState, reason: string | null): void {
    if (this.plane.state === state && this.plane.reason === reason) return;
    this.plane = { state, reason, since: Date.now() };
  }
}

/** 链路 / 接入端的失败 → UnitAdminError：助手非零退出时消息是 `exit <n>: <stderr>`（共享格式），读回退出码。 */
function toUnitAdminError(op: UnitAdminOp, argv: readonly string[], err: unknown): UnitAdminError {
  if (err instanceof UnitAdminError) return err;
  const code = err instanceof LinkError ? String(err.code) : "EIO";
  const message = err instanceof Error ? err.message : String(err);
  const exit = unitAdminExitOf(message);
  return new UnitAdminError(op, argv, code, exit?.status ?? null, exit?.stderr ?? message);
}
