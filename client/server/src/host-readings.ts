/**
 * T285 · 这个 Studio 手上的主机读数（ops.rsi.am 的主机卡片）。每台主机每 60 秒采一次、采完就上传；页面只读最近一份，不向主机下发命令：
 *  · 本机 —— 采样器（`host-stats.ts`）。母舰进 `/api/ops/status.host`；槽位 / 经典租户机每采到一份就发一帧 status（`host`）给 relay。
 *  · 拆分形态的工作机 —— 接入端每 60 秒推一帧 `machine.stats`（PROTOCOL §4.8），这里记下、马上发一帧 status（`worker`）给 relay。
 * 收到的读数都过 `hostStatsOf`（坏形状整份丢：接入端那份在 `parseFrame` 就丢了、记坏帧）；链路断了 ⇒ 保留上一份，页面按 `at` 写「n 分钟前」。
 */
import { hostStatsOf, type HostStats } from "@genkiai-studio/shared/host-stats";
import type { AgentLinkHost } from "./agent-client/link-host.js";
import { HostSampler } from "./host-stats.js";

/** 工作机读数：每条（重）连上的接入端链路订一次 `machine.stats`；每收到一份调 `onStats`（槽位据此发 status 帧）。 */
export class WorkerStats {
  private last: HostStats | null = null;

  constructor(private readonly onStats: () => void = () => {}) {}

  /** studio.ts 挂在 `onWorkAgentUp` 上，并对启动时已在的链路调一次；链路关了，订阅随它的 AgentLinkHost 一起走。 */
  attach(link: Pick<AgentLinkHost, "onNotify">): void {
    link.onNotify("machine", (t, frame) => {
      if (t !== "machine.stats") return;
      const stats = hostStatsOf(frame["stats"]);
      if (!stats) return; // parseFrame 已按同一个校验丢过坏形状；这里拿归一后的读数
      this.last = stats;
      this.onStats();
    });
  }

  latest(): HostStats | null {
    return this.last;
  }
}

/** ops 面的读数入口（`/api/ops/status`）：本机。 */
export interface HostReadings {
  self(): HostStats | null;
}

/** 本机采样器的路径：根盘在前，再是数据目录 / 租户根（同一设备只报一次；拆分形态的租户根在本机不存在 ⇒ 跳过）。每采到一份调 `onSample`（上传）。 */
export function startSelfSampler(paths: readonly string[], onSample: () => void = () => {}): HostSampler {
  return new HostSampler(["/", ...paths], () => onSample()).start();
}
