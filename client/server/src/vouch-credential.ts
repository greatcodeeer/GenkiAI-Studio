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
 * - **扣住**（hold）：Gemini CLI 0.72.0 一个进程把 settings 里定义的 MCP 服务起**两次** —— ACP `initialize` 里为进程配置起一次
 *   （bundle `gemini-WZWZZYPL.js:18743` `config.initialize()`，ACP 模式下等 MCP 起完：`chunk-CP2ZRJOD.js:401115-401127`），
 *   `session/new` / `session/load` 里为会话配置再起一次（`gemini-WZWZZYPL.js:18448` / `18536`）。两只 ask-user 服务领同一把键就是争抢。
 *   两只的 env 一模一样，分辨谁是谁靠 ask-user 服务自己（agent bin/ask-user-server.mjs `claimsInThisPhase`）：settings 给它一个席位家里的
 *   标记路径，先起的那只建出 `<路径>.<CLI pid>`、不领；后起的那只见它已在、照常来领。这里不按到达顺序猜。
 *   闸只兜一种情况：一只起错了段的服务（标记不知怎么已经在了，先起的那只也来领）。Gemini 对话席 / cron 席在每次起进程前 `hold(key)`：
 *   扣住期间来领 ⇒ `{ ok:false, code:"held" }`，什么都不记（不建条目、不标争抢）；`initialize` 答完、发 `session/new` / `session/load`
 *   之前 `open(key)`，当场全开：之后第一次领 ⇒ 秘密，再领 ⇒ 争抢（与从未扣过一样）。从不两次发秘密，领取一律当场回答、从不挂起。
 *   握手在 `open` 之前失败 ⇒ 一直扣着（fail closed），租约释放时 `forget` 一并解除。Claude / Codex 席只起一次服务，从不扣。
 * - **封口**（seal）：领取只在第一轮之前开放。Gemini 席在 `session/new` / `session/load` 落定（成功或失败）之后、发任何 `session/prompt`
 *   之前 `seal(key)`。会话段那只服务在这个请求里起来、先领再接上（最多等 5 秒答复），正常的领取此时已经落定。封口之后，这把键
 *   **还没有条目** ⇒ 任何领取都答 `held`，什么都不改（两只服务都没领 —— 比如标记建不出来 —— 之后模型起的进程拿着同一把键来领，
 *   也拿不到秘密；还在路上的那次领取同样 `held`，fail closed）。**已有条目**的键不受影响（已发的秘密照样验得过，再领 ⇒ 争抢）。
 *   封口是粘的：之后的 `hold` / `open` 不再放开领取（同一租约上新起的进程领不到秘密，fail closed），只有 `forget` 清掉它。
 */
import { randomBytes, timingSafeEqual } from "node:crypto";

interface VouchEntry {
  secret: Buffer;
  contested: boolean;
}

export type VouchClaim = { ok: true; secret: string } | { ok: false; code: "contested" } | { ok: false; code: "held"; sealed?: true };

export class VouchRegistry {
  private entries = new Map<string, VouchEntry>();
  /** 正被扣住的键（见文件头「扣住」）。 */
  private held = new Set<string>();
  /** 已封口的键（见文件头「封口」）：没有条目时领取一律 `held`。 */
  private sealed = new Set<string>();

  /** 第一次领 ⇒ 发一枚 32 字节随机数（hex）；同一把键再领 ⇒ 标记争抢，这把键之后 `verify` 一律 false。键须非空（准入已保证）。
   *  键正被扣住、或已封口且还没有条目 ⇒ `held`，什么都不改（不建条目、不标争抢）；键已封口时 `held` 带 `sealed: true`（这次租约不会再发）。 */
  claim(key: string): VouchClaim {
    if (this.held.has(key)) return this.sealed.has(key) ? { ok: false, code: "held", sealed: true } : { ok: false, code: "held" };
    const current = this.entries.get(key);
    if (current) {
      current.contested = true;
      return { ok: false, code: "contested" };
    }
    if (this.sealed.has(key)) return { ok: false, code: "held", sealed: true };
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

  /** 扣住这把键：之后的 `claim` 一律答 `held`，直到 `open` / `forget`（Gemini 席起进程前调，见文件头）。 */
  hold(key: string): void {
    if (key) this.held.add(key);
  }

  /** 解除扣住，当场生效：之后的 `claim` 与从未扣过一样（第一次 ⇒ 秘密，第二次 ⇒ 争抢）。没扣住的键 ⇒ 空操作。 */
  open(key: string): void {
    this.held.delete(key);
  }

  /** 封口：之后这把键没有条目就领不到（`held`），`hold` / `open` 不再放开，直到 `forget`。已有条目的键照旧（见文件头「封口」）。 */
  seal(key: string): void {
    if (key) this.sealed.add(key);
  }

  /** 键退役：连同争抢标记、扣住、封口一起删（同一把键不会再发出去 —— 对话轮 nonce 与 seatKey 都是新铸的随机串）。 */
  forget(key: string | null | undefined): void {
    if (!key) return;
    this.entries.delete(key);
    this.held.delete(key);
    this.sealed.delete(key);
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
