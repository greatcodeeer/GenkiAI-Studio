/**
 * `unit.*` 通道（PROTOCOL §4.7，1-9）：root 助手 genkiai-unit-admin 在这台机器上的**唯一**调用处。
 *
 * 为什么在接入端：助手建 / 删的是这台机器的 OS 用户与组、改的是这台机器上的目录属主 —— 拆机后 Studio 所在的控制机上根本没有这些东西。
 * Studio 从此不拼 sudo、不知道助手的路径，只发 `unit.admin { op, args }`；这里按共享判据（`unitAdminCall`，Studio 发之前也过同一份）
 * 把 op / 参数验成助手 argv，再 `sudo -n -- <助手> <argv…>`。op 表之外（含助手有、Studio 不该用的 `layout *`）⇒ `EACCES`，参数不是
 * 「种类 / 号 / id」⇒ `EINVAL` —— 两种都到不了助手（威胁模型 §4 末段：Studio 送来的东西只认名字表，不认自由字符串）。
 *
 * 这台机器「不管单元」时一律 `ENOTSUP`（Studio 据此按开关关着的老路走，不当故障）：**只有**隔离开关关着（母舰 / 开发态）才算。
 * 隔离开着、助手却没装 ⇒ `EIO`（1-9 review minor 4）：那是坏了的机器（host-migrate 没跑完 / 助手被删），答 ENOTSUP 会让 Studio 记成
 * unmanaged、项目从此建得没有 OS 用户；答 EIO 让 Studio 标「单元不可用」，助手装回来、链路再起来时重跑。
 * `list` 不经助手：接入端自己读本机 /etc/passwd、/etc/group，只回 `gk-<p|s|d|r>-<n>` 这几种账号 —— 从前 Studio 自己读那两个文件，
 * 拆机后它们在工作机上（MODULES §4 (C)）。
 */
import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import type { FrameLink } from "@genkiai-studio/shared/agent-link";
import {
  UNIT_ACCOUNT_MEMBER_RE,
  UNIT_ACCOUNT_RE,
  UNIT_ACCOUNTS_MAX,
  UNIT_ADMIN_NUM_MAX,
  unitAdminCall,
  unitAdminClip,
  unitAdminExitMessage,
  unitAdminTimeoutMs,
  type UnitAccountGroup,
  type UnitAccounts,
  type UnitAccountUser,
} from "@genkiai-studio/shared/agent-protocol";
import type { Channel } from "./agent.js";
import type { Logger } from "./log.js";

/** 助手 stdout / stderr 的收集上限：它只打一两行，超过就是出了别的事（按失败处理，不无限攒）。 */
const HELPER_MAX_BUFFER = 1024 * 1024;

/** 一次助手调用的结果（与 execFile 无关的形状，冒烟可以换掉真执行）。 */
export interface HelperResult {
  /** 退出码；被信号杀 / 没起来 ⇒ null。 */
  status: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  /** 超过时限被杀。 */
  timedOut: boolean;
  /** 起不来（sudo 不在 …）或输出超上限：node 的错误码；正常退出 ⇒ null。 */
  spawnError: string | null;
}
export type HelperRun = (argv: string[], timeoutMs: number) => Promise<HelperResult>;

export interface UnitChannelOptions {
  /** 租户 uid 隔离（config.isolation）：关着 ⇒ 这台机器不管单元，一律 ENOTSUP。 */
  isolation: boolean;
  /** 助手的绝对路径（`GENKIAI_AGENT_UNIT_ADMIN`，缺省 config.ts 的 UNIT_ADMIN_DEFAULTS：sudoers 只放行 /usr/local/sbin/genkiai-unit-admin 这一条）；不在 ⇒ ENOTSUP。 */
  helper: string;
  /** 账号表（`GENKIAI_AGENT_PASSWD_FILE` / `_GROUP_FILE`，冒烟指到夹具；生产是 /etc 下那两个）。 */
  passwdFile: string;
  groupFile: string;
  log: Logger;
  /** 换掉真执行（冒烟）；缺省 `sudo -n -- <助手> <argv…>`。 */
  run?: HelperRun;
}

/** 助手子进程的环境：只给 sudo 找得到自己的 PATH 与语言 —— 接入端环境里的 `GENKIAI_AGENT_*`（含引导密钥）一个都不带过去。 */
function helperEnv(): NodeJS.ProcessEnv {
  return { PATH: process.env["PATH"] ?? "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", LANG: "C.UTF-8" };
}

/** 缺省执行：`sudo -n -- <助手> <argv…>`（`-n`：sudoers 没放行就当场失败，不卡在要密码上；`--`：argv 不会被 sudo 当选项）。 */
export function sudoHelperRun(helper: string): HelperRun {
  return (argv, timeoutMs) =>
    new Promise((resolve) => {
      const opts = { encoding: "utf8" as const, timeout: timeoutMs, maxBuffer: HELPER_MAX_BUFFER, env: helperEnv(), killSignal: "SIGTERM" as const };
      execFile("sudo", ["-n", "--", helper, ...argv], opts, (err, stdout, stderr) => {
        if (!err) return resolve({ status: 0, signal: null, stdout, stderr, timedOut: false, spawnError: null });
        const e = err as NodeJS.ErrnoException & { code?: string | number | null; killed?: boolean; signal?: NodeJS.Signals | null };
        if (typeof e.code === "string") return resolve({ status: null, signal: e.signal ?? null, stdout, stderr, timedOut: false, spawnError: e.code });
        resolve({ status: typeof e.code === "number" ? e.code : null, signal: e.signal ?? null, stdout, stderr, timedOut: e.killed === true && e.code == null, spawnError: null });
      });
    });
}

/**
 * 助手的退出码（sysexits，见 genkiai-unit-admin 的 die(…, n)）→ errno 名（1-9 review minor 7 重排；表在 PROTOCOL §4.7「失败码」）。
 * Studio 只拿它分「连不上 / 不管单元 / 助手拒了」，人读的原因在 message：
 * - 64 用法 / 65 参数（id 形状、号越界、路径形状）⇒ EINVAL；
 * - 66 助手读不了自己的配置（studio.env）⇒ EIO —— 坏了的机器；不记 ENOENT（那是「sudo 不在」，两个原因不该撞在同一个码上）；
 * - 70 外部命令（useradd / groupadd / gpasswd / usermod …）失败 ⇒ EAGAIN —— 典型是 /etc/passwd 的锁被别人攥着，稍后再试多半就过；
 * - 73 落点已有东西且不是契约里的样子（不是目录 / 是链接 / 属主不对）⇒ EEXIST；
 * - 74 系统调用失败（OSError）⇒ EIO；
 * - 75 主机现状与契约冲突（同名不同 uid、组撞号、附加组超 16、成员用户不在）⇒ ENOTRECOVERABLE —— 永久性的，再试也一样，要人去修主机；
 *   这个助手没有 genkiai-seat-sudo 那种「审批待定」，不许记 EAGAIN（会让调用方以为等一等就好）；
 * - 77 不是 root（sudoers 放行了、却没以 root 跑）⇒ EACCES；
 * - 78 平台用户不在（host-migrate 没跑）⇒ EIO —— 故意不记 ENOTSUP：那是坏了的机器，记成 ENOTSUP 会让 Studio 静默退回无隔离的老路；
 * - 其余非零 ⇒ EIO；退 1 且 stderr 是 sudo 自己的话（sudoers 没放行）⇒ EACCES。sudo 本身不在 ⇒ ENOENT（helperOutcome）。
 */
export const UNIT_ADMIN_EXIT_ERRNO: Readonly<Record<number, string>> = { 64: "EINVAL", 65: "EINVAL", 66: "EIO", 70: "EAGAIN", 73: "EEXIST", 74: "EIO", 75: "ENOTRECOVERABLE", 77: "EACCES", 78: "EIO" };

export type HelperOutcome = { ok: true; out: string } | { ok: false; code: string; message: string };

/** 结果 → 回执。纯函数：超时 ⇒ ETIMEDOUT；sudo 不在 ⇒ ENOENT（坏机器，不是「不管单元」）；sudo 拒（退 1、stderr 是 sudo 自己的话）⇒ EACCES。 */
export function helperOutcome(r: HelperResult): HelperOutcome {
  if (r.timedOut) return { ok: false, code: "ETIMEDOUT", message: "genkiai-unit-admin did not finish in time and was killed" };
  if (r.spawnError === "ENOENT") return { ok: false, code: "ENOENT", message: "sudo is not available on this machine" };
  if (r.spawnError) return { ok: false, code: "EIO", message: `genkiai-unit-admin could not run: ${r.spawnError}` };
  if (r.status === 0) return { ok: true, out: unitAdminClip(r.stdout.trim()) };
  if (r.status === null) return { ok: false, code: "EIO", message: `genkiai-unit-admin was killed by ${r.signal ?? "a signal"}` };
  const byExit = UNIT_ADMIN_EXIT_ERRNO[r.status];
  const code = byExit ?? (r.status === 1 && /^sudo: /m.test(r.stderr) ? "EACCES" : "EIO");
  return { ok: false, code, message: unitAdminExitMessage(r.status, r.stderr) };
}

// ─── 账号表（list）────────────────────────────────────────────────────────

/** 账号表里的数字字段：只认十进制数字串（`Number("")` 是 0 —— 空 uid 的坏行不许被读成 root，1-9 review nit）。 */
function idField(raw: string | undefined): number | null {
  if (raw === undefined || !/^\d{1,10}$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : null;
}

/** /etc/passwd → 单元账号（同名多行取第一行，与从前 Studio 的 osUserUid 同义）。uid 不是数字串的行跳过。 */
export function parsePasswd(text: string): UnitAccountUser[] {
  const out = new Map<string, UnitAccountUser>();
  for (const line of text.split("\n")) {
    const f = line.split(":");
    const name = f[0] ?? "";
    const uid = idField(f[2]);
    if (!UNIT_ACCOUNT_RE.test(name) || out.has(name) || uid === null) continue;
    out.set(name, { name, uid });
    if (out.size >= UNIT_ACCOUNTS_MAX) break;
  }
  return [...out.values()];
}

/** /etc/group → 单元组与它们的附加成员（成员只留合账号名形状的；与从前 Studio 的 osGroupMembers 同义）。 */
export function parseGroup(text: string): UnitAccountGroup[] {
  const out = new Map<string, UnitAccountGroup>();
  for (const line of text.split("\n")) {
    const f = line.split(":");
    const name = f[0] ?? "";
    const gid = idField(f[2]);
    if (!UNIT_ACCOUNT_RE.test(name) || out.has(name) || gid === null) continue;
    const members = (f[3] ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter((s) => UNIT_ACCOUNT_MEMBER_RE.test(s))
      .slice(0, UNIT_ADMIN_NUM_MAX);
    out.set(name, { name, gid, members });
    if (out.size >= UNIT_ACCOUNTS_MAX) break;
  }
  return [...out.values()];
}

export class UnitChannel implements Channel {
  readonly prefix = "unit";
  readonly capabilities = ["unit.admin"] as const;
  private readonly run: HelperRun;

  constructor(private readonly opts: UnitChannelOptions) {
    this.run = opts.run ?? sudoHelperRun(opts.helper);
  }

  async request(t: string, id: string, frame: Record<string, unknown>, link: FrameLink): Promise<void> {
    if (t !== "unit.admin") {
      link.fail(id, "EBADFRAME", `unknown ${t}`);
      return;
    }
    // 判据先于一切（含「管不管单元」）：坏帧无论机器什么状态都拒，冒烟与审计看到的是同一个答复
    const checked = unitAdminCall(frame["op"], frame["args"]);
    if ("code" in checked) {
      this.opts.log.warn("unit.admin refused", { op: String(frame["op"]).slice(0, 64), code: checked.code });
      link.fail(id, checked.code, checked.message);
      return;
    }
    const unmanaged = await this.unmanagedReason();
    if (unmanaged) {
      link.fail(id, unmanaged.code, unmanaged.message);
      return;
    }
    const { op, argv } = checked.call;
    if (argv === null) {
      await this.replyAccounts(id, link);
      return;
    }
    const started = Date.now();
    const outcome = helperOutcome(await this.run(argv, unitAdminTimeoutMs(op)));
    const ms = Date.now() - started;
    if (outcome.ok) {
      this.opts.log.info("unit.admin done", { op, argv, ms });
      link.reply(id, { out: outcome.out });
    } else {
      this.opts.log.warn("unit.admin failed", { op, argv, ms, code: outcome.code, message: outcome.message });
      link.fail(id, outcome.code, outcome.message);
    }
  }

  /**
   * 这台机器此刻办不了单元的原因（null = 办得了）。隔离关着 ⇒ ENOTSUP（不管单元：Studio 按开关关着的老路走）；隔离开着而助手没装 ⇒
   * EIO（坏了的机器：Studio 标不可用，不是退回无隔离 —— review minor 4）。每次现判：助手可能在接入端起来之后才由 host-migrate 装上。
   * 判的是助手在不在，与 op 无关（`list` 不经助手，但助手不在时整个单元面都办不了，一样 EIO —— 开机对账第一问就标不可用）。
   */
  private async unmanagedReason(): Promise<{ code: "ENOTSUP" | "EIO"; message: string } | null> {
    if (!this.opts.isolation) return { code: "ENOTSUP", message: "uid isolation is off on this machine: units are not OS-managed here" };
    try {
      if ((await stat(this.opts.helper)).isFile()) return null;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") return null; // 读不到属性不等于不在：交给 sudo 去判
    }
    // 助手路径是本机事实、不上线（PROTOCOL §4.7「执行」）：消息里只说没装
    return { code: "EIO", message: "uid isolation is on but genkiai-unit-admin is not installed on this machine: units cannot be managed until the helper is installed (host-migrate)" };
  }

  /** `list`：读本机账号表。读不了 ⇒ EIO（不当「一个账号都没有」—— 那会让 Studio 以为用户全缺）。 */
  private async replyAccounts(id: string, link: FrameLink): Promise<void> {
    let accounts: UnitAccounts;
    try {
      const [passwd, group] = await Promise.all([readFile(this.opts.passwdFile, "utf8"), readFile(this.opts.groupFile, "utf8")]);
      accounts = { users: parsePasswd(passwd), groups: parseGroup(group) };
    } catch (err) {
      link.fail(id, "EIO", `cannot read the account files: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    link.reply(id, { ...accounts });
  }
}
