/**
 * Simulator.app 兜底隐藏 — 我们全程无头 boot，但 CoreSimulator/serve-sim 偶发
 * 会把原生窗口带出来；System Events 把进程 visible 置 false（无直接 hide 命令）。
 * 在 Xcode 主机上执行；远端 ssh 会话无 Automation 授权时静默失败（无害，
 * 远端机器上冒出的窗口本就不遮挡任何人）。
 */
import { platform } from "node:os";
import { hostExecFile, xcodeRemote } from "./xcode-host.js";

export async function hideSimulatorApp(): Promise<void> {
  if (!xcodeRemote() && platform() !== "darwin") return;
  await hostExecFile(
    "osascript",
    [
      "-e", 'tell application "System Events"',
      "-e", 'if exists application process "Simulator" then set visible of application process "Simulator" to false',
      "-e", "end tell",
    ],
    { timeoutMs: 4000 },
  ).catch(() => {});
}
