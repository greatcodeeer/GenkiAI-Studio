/**
 * `machine.*` 通道：机器信息（4.8）。更新与诊断在 4-4 / 3-7 加进来。
 * T285 · `machine.stats`：这台工作机的 CPU / 内存 / 硬盘读数。`host-stats.ts` 的采样器每 60 秒采一次，采完调 `push` 推给 Studio；
 * 链路（重）连上时先推最近一份。Studio 的 welcome.accepts 没列 `machine.stats`（老 Studio）⇒ 不推。Studio 不问，这里也不回。
 * T347 · `machine.bye`：接入端收摊前自报原因（信号名，或 `stdin_eof` = 起它的 Studio 没了）。只在 welcome.accepts 列了时发；是请求，
 * 等到 Studio 的回执（或 AGENT_BYE_ACK_MS）才关链路（main.ts `stop`）。unix 线路断开不带原因，没有这一帧 Studio 只看得到 `socket closed` 与退出码 0。
 */
import { release, type as osType } from "node:os";
import type { FrameLink } from "@genkiai-studio/shared/agent-link";
import { AGENT_BYE_ACK_MS, AGENT_BYE_WHY_MAX, studioAccepts, type HostInfo } from "@genkiai-studio/shared/agent-protocol";
import type { Channel } from "./agent.js";
import type { HostSample } from "./host-stats.js";

export class MachineChannel implements Channel {
  readonly prefix = "machine";
  readonly capabilities = ["machine.info", "machine.stats"] as const;
  /** 收 `machine.stats` 的链路；没连上 / 老 Studio ⇒ null */
  private link: FrameLink | null = null;
  /** 收 `machine.bye` 的链路；没连上 / 老 Studio ⇒ null */
  private byeLink: FrameLink | null = null;
  private last: HostSample | null = null;

  constructor(private readonly version: string, private readonly host: () => Promise<HostInfo>) {}

  async request(t: string, id: string, _frame: Record<string, unknown>, link: FrameLink): Promise<void> {
    if (t !== "machine.info") {
      link.fail(id, "EBADFRAME", `unknown ${t}`);
      return;
    }
    link.reply(id, { agent: { version: this.version }, node: process.version, os: `${osType()} ${release()}`, host: await this.host() });
  }

  linkUp(link: FrameLink, welcome: Record<string, unknown>): void {
    this.link = studioAccepts(welcome, "machine.stats") ? link : null;
    this.byeLink = studioAccepts(welcome, "machine.bye") ? link : null;
    this.send();
  }

  linkDown(): void {
    this.link = null;
    this.byeLink = null;
  }

  /**
   * T347 · 收摊前调一次（main.ts `stop`，在关链路之前）：链路在、Studio 收 ⇒ 发 `machine.bye` 并等回执。从不抛。
   * true = Studio 回执了（它记下了）；没连上 / 老 Studio / 链路已断 / 等过了 AGENT_BYE_ACK_MS ⇒ false（Studio 那头 `why` 为 null）。
   */
  async bye(why: string): Promise<boolean> {
    const link = this.byeLink;
    if (!link) return false;
    try {
      await link.request("machine.bye", { why: why.slice(0, AGENT_BYE_WHY_MAX), pid: process.pid }, AGENT_BYE_ACK_MS);
      return true;
    } catch {
      return false;
    }
  }

  /** 采样器每采到一份调这里（main.ts）：记下，链路在 ⇒ 推一帧。 */
  push(stats: HostSample): void {
    this.last = stats;
    this.send();
  }

  private send(): void {
    if (this.link && this.last) this.link.notify("machine.stats", { stats: this.last });
  }
}
