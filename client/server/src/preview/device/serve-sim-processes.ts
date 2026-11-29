/**
 * serve-sim helper 进程治理 — --kill 依赖它自己的状态文件，状态丢失时孤儿会带着
 * 旧流和端口活下来（orca 同款教训），因此按 udid ps 扫描兜底击杀：TERM → 3s → KILL。
 * ps / kill 一律在 Xcode 主机上执行（本机或远端 walle，经 xcode-host 层收敛）。
 */
import { execServeSim } from "./serve-sim-runner.js";
import { hostExecFile, xcodeRemote } from "./xcode-host.js";

const KILL_ESCALATION_MS = 3000;

/** 扫描命令行同时含 serve-sim 与该 udid 的进程（helper 及其捕获子进程）。 */
export async function listHelperPids(udid: string): Promise<number[]> {
  try {
    const { stdout } = await hostExecFile("ps", ["-axo", "pid=,command="], { maxBuffer: 16 * 1024 * 1024 });
    // 自保护只对本机 ps 有意义；远端 pid 与本进程 pid 数字碰撞不该被跳过
    const excludeSelf = xcodeRemote() === null;
    const pids: number[] = [];
    for (const line of stdout.split("\n")) {
      if (!line.includes(udid)) continue;
      if (!/serve-sim|simcam/i.test(line)) continue;
      const pid = Number(line.trim().split(/\s+/)[0]);
      if (Number.isFinite(pid) && !(excludeSelf && pid === process.pid)) pids.push(pid);
    }
    return pids;
  } catch {
    return [];
  }
}

async function signalAll(pids: number[], signal: "TERM" | "KILL"): Promise<void> {
  if (pids.length === 0) return;
  // kill 对已消失的 pid 报错 → 整批容忍（catch 兜掉「部分 pid 已退出」的非零退出码）
  await hostExecFile("kill", [`-${signal}`, ...pids.map(String)], { timeoutMs: 10_000 }).catch(() => {});
}

/** 停掉该设备的 helper：先礼（--kill 走状态文件）后兵（ps 扫描 TERM→KILL）。 */
export async function killHelpersForDevice(serverRoot: string, udid: string): Promise<void> {
  await execServeSim(serverRoot, ["--kill", "-q", udid], { timeoutMs: 10_000 }).catch(() => {});
  const pids = await listHelperPids(udid);
  if (pids.length === 0) return;
  await signalAll(pids, "TERM");
  setTimeout(() => {
    void listHelperPids(udid).then((left) => signalAll(left, "KILL"));
  }, KILL_ESCALATION_MS).unref();
}
