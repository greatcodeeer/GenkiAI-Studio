/**
 * **担保凭据**（vouch credential）：只有席位里那个 ask-user MCP 服务进程手里有的一枚 per-进程秘密。
 *
 * 病灶：对话席、Assistant 席是常驻进程，`GENKIAI_TURN_KEY`（对话轮 nonce / 引擎 nonce / Assistant seatKey）跟着进程走、不跟着轮走。
 * 上一轮留下的后台进程（模型起的 detached 脚本）在下一轮里打 `/internal/cron/add`、`/internal/queue/manage` 或 Assistant 的
 * `staff_add_cron` / `staff_update_cron`，出示的 nonce 照样对得上，宿主就按**下一轮**的发起人记 `authoredBy` —— 到点那一轮开的是
 * 那个人的云浏览器，而他根本没让谁建这个任务。
 *
 * 现在：ask-user MCP 服务进程起来时（还没有任何模型轮）向 `/internal/vouch/claim` 领一枚秘密，只放在内存里；它代写的
 * 队列项 / 定时任务随请求带上（正文 `vouch`）。宿主只在「秘密对得上 **且** 这一轮的发起人就是归属到的那个人」时记 `authoredBy`。
 * 没带、带错、被争抢过的 ⇒ 写入照常，只是不记担保（那个任务 / 条目到点不开任何人的云浏览器）。
 *
 * - 键 = 准入已经在用的进程凭据（对话轮 nonce —— 对话席与 cron 席；Assistant seatKey —— 聊天席与语音查询席各一把），一键一枚。
 *   引擎 nonce 领不到（http.ts `handleInternalVouchClaim`）：引擎席没有带担保的写工具，它的 MCP 服务从不来领。
 * - 同一把键被领第二次 ⇒ **争抢**（contested）：两个进程都在要同一只席位的凭据，其中一个不是 MCP 服务。分不清谁是谁 ⇒ 这把键
 *   余生都验不过（两边都用不了，fail closed），http.ts 记一行 WARN 作为探测信号。
 * - 键退役（对话租约释放、seatKey 轮换 / 席位摘下）⇒ `forget`，接线见各退役点（chat/chat-turns.ts、staff/manager.ts）。
 * - 只在内存里：Studio 重启后全部作废（对话席与 Assistant 席不跨重启接回，重启后起的新进程领新的）。
 */
import { randomBytes, timingSafeEqual } from "node:crypto";

interface VouchEntry {
  secret: Buffer;
  contested: boolean;
}

export type VouchClaim = { ok: true; secret: string } | { ok: false; code: "contested" };

export class VouchRegistry {
  private entries = new Map<string, VouchEntry>();

  /** 第一次领 ⇒ 发一枚 32 字节随机数（hex）；同一把键再领 ⇒ 标记争抢，这把键之后 `verify` 一律 false。键须非空（准入已保证）。 */
  claim(key: string): VouchClaim {
    const current = this.entries.get(key);
    if (current) {
      current.contested = true;
      return { ok: false, code: "contested" };
    }
    const secret = randomBytes(32).toString("hex");
    this.entries.set(key, { secret: Buffer.from(secret, "utf8"), contested: false });
    return { ok: true, secret };
  }

  /** 出示的秘密是不是这把键领到的那一枚（定长比较）。键不认识 / 被争抢过 / 没带 / 不是字符串 / 对不上 ⇒ false。 */
  verify(key: string | null | undefined, secret: unknown): boolean {
    if (!key || typeof secret !== "string" || !secret) return false;
    const entry = this.entries.get(key);
    if (!entry || entry.contested) return false;
    const given = Buffer.from(secret, "utf8");
    return given.length === entry.secret.length && timingSafeEqual(given, entry.secret);
  }

  /** 键退役：连同争抢标记一起删（同一把键不会再发出去 —— 对话轮 nonce 与 seatKey 都是新铸的随机串）。 */
  forget(key: string | null | undefined): void {
    if (key) this.entries.delete(key);
  }

  /** 诊断 / 冒烟用：此刻登记着几把键。 */
  size(): number {
    return this.entries.size;
  }
}

/**
 * 写入回应里的 `vouched`（`/internal/cron` add / update、`/internal/queue/manage` create / edit、Assistant 的 `staff_add_cron` /
 * `staff_update_cron` 同一把尺）：这次写入带着担保（`writer.authoredBy`），且写完之后记在那一条上的担保人就是它（纯开关、去重命中的旧条目
 * 由 hub 决定留不留）。没带担保 ⇒ 不调 `stored`（不读库）。
 */
export function vouchRecorded(writer: { authoredBy?: string }, stored: () => string | null): boolean {
  return !!writer.authoredBy && stored() === writer.authoredBy;
}
