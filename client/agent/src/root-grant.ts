/**
 * `root.grant`（PROTOCOL §4.8，大纲 2-2）：席位 root 审批卡放行之后，Studio 告诉会话所在的接入端「会话 `ch` 的这一次 root 请求放行，
 * 凭 `nonce`，`ttlMs` 内有效、只用一次」。
 *
 * 为什么是一个文件、不是 HTTP 回包：本机的 genkiai-seat-sudo（以 root 跑）经接入端的回调端点（unix socket）问 Studio，回包走的是
 * 席位也摸得到的本地一跳 —— 席位能起一个假端点回「granted」。它认的是 `<GENKIAI_AGENT_DIR>/root-grants/<nonce>`：属主必须是接入端的
 * 用户（= 它连的那个 socket 的对端 uid），目录与文件都不许组 / 他人写，内容里的 `ch` 必须是这次请求所在的会话、没过期，读完就删
 * （删成功的那一个才执行）。席位的 uid 写不出一个属主是平台用户的文件 —— 这就是「只有 Studio 批了才跑」在本机上的凭据。
 *
 * - 目标会话必须此刻在本机跑着（proc 通道的会话表），否则 ENOENT：Studio 送来的 `ch` 同样不被信任（威胁模型 §4 反方向）。
 * - 目录 0700、文件 0600（独占创建：同一个 nonce 不会被写两次）；到点删；接入端启动时把上一个进程留下的全部清掉（它们的会话已经没了）。
 *   换本体（同一个进程，4-4）不是重启：会话还在，上一个本体刚落的放行文件还要被助手读 —— 没过期的留着、按文件里的 `expiresAt` 重布到期删（`keepUnexpired`）。
 */
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LinkError, type FrameLink } from "@genkiai-studio/shared/agent-link";
import type { Channel } from "./agent.js";
import type { Logger } from "./log.js";

/** 放行文件所在的子目录（与 genkiai-seat-sudo 的 GRANTS_DIR 逐字相同；helper 按 `<回调 socket 所在目录>/root-grants` 找）。 */
export const ROOT_GRANTS_DIR = "root-grants";

export interface RootGrantOptions {
  /** 接入端状态目录（回调 socket 所在的那一个）。 */
  dir: string;
  /** 本机在跑的会话（proc 通道）。 */
  isLiveSession: (ch: string) => boolean;
  log: Logger;
  now?: () => number;
  /** 换本体收下的（同一个进程）：没过期的放行文件留着、重布到期删；缺省（进程新起）一律清掉。 */
  keepUnexpired?: boolean;
}

export class RootGrantChannel implements Channel {
  readonly prefix = "root";
  readonly capabilities = ["root.grant"] as const;
  readonly grantsDir: string;
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly now: () => number;

  constructor(private readonly opts: RootGrantOptions) {
    this.grantsDir = join(opts.dir, ROOT_GRANTS_DIR);
    this.now = opts.now ?? Date.now;
    this.prepare();
  }

  request(t: string, id: string, frame: Record<string, unknown>, link: FrameLink): void {
    if (t !== "root.grant") throw new LinkError("EBADFRAME", `no handler for ${t}`);
    // 形状（ch / nonce / ttlMs 的范围）parseFrame 已经验过
    const ch = frame["ch"] as string;
    const nonce = frame["nonce"] as string;
    const ttlMs = frame["ttlMs"] as number;
    if (!this.opts.isLiveSession(ch)) {
      link.fail(id, "ENOENT", "no running session with this channel on this machine");
      return;
    }
    this.write(nonce, ch, ttlMs);
    this.opts.log.info("root grant staged", { ch, ttlMs });
    link.reply(id, {});
  }

  /** 收摊：到点删的计时器都停掉（文件留着也无妨 —— 下一个接入端启动时清）。 */
  close(): void {
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
  }

  /**
   * 目录 0700（已有的也改回 0700）；上一个接入端留下的放行文件全清 —— 它们的会话已不在这个进程的表里。换本体收下的（`keepUnexpired`）：
   * 没过期的留着、按 `expiresAt` 重布到期删，过期 / 读不懂的照清。
   */
  private prepare(): void {
    mkdirSync(this.grantsDir, { recursive: true, mode: 0o700 });
    chmodSync(this.grantsDir, 0o700);
    for (const name of readdirSync(this.grantsDir)) {
      const p = join(this.grantsDir, name);
      try {
        if (!lstatSync(p).isFile()) continue;
        const left = this.opts.keepUnexpired ? Number((JSON.parse(readFileSync(p, "utf8")) as { expiresAt?: unknown }).expiresAt) - this.now() : 0;
        if (left > 0) this.expireAt(name, p, left);
        else unlinkSync(p);
      } catch {
        try {
          unlinkSync(p);
        } catch {
          /* 并发删了：不管 */
        }
      }
    }
  }

  private write(nonce: string, ch: string, ttlMs: number): void {
    const path = join(this.grantsDir, nonce);
    writeFileSync(path, JSON.stringify({ ch, expiresAt: this.now() + ttlMs }), { mode: 0o600, flag: "wx" });
    this.expireAt(nonce, path, ttlMs);
  }

  private expireAt(nonce: string, path: string, ttlMs: number): void {
    const timer = setTimeout(() => {
      this.timers.delete(nonce);
      try {
        unlinkSync(path);
      } catch {
        /* helper 已经用掉（删了） */
      }
    }, ttlMs);
    timer.unref();
    this.timers.set(nonce, timer);
  }
}
