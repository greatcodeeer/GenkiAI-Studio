/**
 * CoreSimulator 设备层 — xcrun simctl 薄封装（无 shell、白名单参数）。
 * 策略：每项目专属克隆 `genkiai-<projectId>`（默认基底 iPhone 17 Pro × 最新 iOS runtime），
 * 全程无头 boot，绝不触碰 Simulator.app 或用户手建的模拟器。
 */
import { DeviceError } from "./device-errors.js";
import { hostExecFile } from "./xcode-host.js";

/** boot 已在目标态时 simctl 的报错片段（幂等容忍） */
const ALREADY_BOOTED_RE = /current state:?\s*Booted|Unable to boot device in current state: Booted/i;
const ALREADY_SHUTDOWN_RE = /current state:?\s*Shutdown|Unable to shutdown device in current state: Shutdown/i;

export const DEFAULT_BASE_DEVICE = "iPhone 17 Pro";

export interface SimDevice {
  udid: string;
  name: string;
  state: "Booted" | "Shutdown" | string;
  /** 展示名（"iOS 26.5"），由 runtime identifier 映射 */
  runtime: string;
  isAvailable: boolean;
}

async function simctl(args: string[], timeoutMs = 30_000): Promise<string> {
  const { stdout } = await hostExecFile("xcrun", ["simctl", ...args], { timeoutMs, maxBuffer: 16 * 1024 * 1024 });
  return stdout;
}

/** runtime identifier → 展示名（"com.apple.CoreSimulator.SimRuntime.iOS-26-5" → "iOS 26.5" 兜底解析） */
function runtimeDisplayName(identifier: string, names: Map<string, string>): string {
  const known = names.get(identifier);
  if (known) return known;
  const m = identifier.match(/SimRuntime\.([A-Za-z]+)-(\d+)-(\d+)$/);
  return m ? `${m[1]} ${m[2]}.${m[3]}` : identifier;
}

async function runtimeNames(): Promise<Map<string, string>> {
  const out = JSON.parse(await simctl(["list", "runtimes", "--json"])) as {
    runtimes?: Array<{ identifier?: string; name?: string; isAvailable?: boolean }>;
  };
  const map = new Map<string, string>();
  for (const r of out.runtimes ?? []) {
    if (r.identifier && r.name) map.set(r.identifier, r.name);
  }
  return map;
}

export async function listDevices(): Promise<SimDevice[]> {
  const names = await runtimeNames();
  const out = JSON.parse(await simctl(["list", "devices", "--json"])) as {
    devices?: Record<string, Array<{ udid?: string; name?: string; state?: string; isAvailable?: boolean }>>;
  };
  const devices: SimDevice[] = [];
  for (const [runtimeId, list] of Object.entries(out.devices ?? {})) {
    for (const d of list) {
      if (!d.udid || !d.name) continue;
      devices.push({
        udid: d.udid,
        name: d.name,
        state: d.state ?? "Shutdown",
        runtime: runtimeDisplayName(runtimeId, names),
        isAvailable: d.isAvailable !== false,
      });
    }
  }
  return devices;
}

/** 项目专属设备名（同时是查找键——名字含 projectId 即可精确定位克隆） */
export function projectDeviceName(projectId: string): string {
  return `genkiai-${projectId}`;
}

/** 找到或创建项目专属克隆。创建 = 最新可用 iOS runtime × 基底机型。`created`：这一次新建的（ready 行的 `warm.clone` 取它）。 */
export async function ensureProjectDevice(projectId: string, baseDevice = DEFAULT_BASE_DEVICE): Promise<SimDevice & { created: boolean }> {
  const wanted = projectDeviceName(projectId);
  const existing = (await listDevices()).find((d) => d.name === wanted && d.isAvailable);
  if (existing) return { ...existing, created: false };

  const types = JSON.parse(await simctl(["list", "devicetypes", "--json"])) as {
    devicetypes?: Array<{ name?: string; identifier?: string }>;
  };
  const deviceType = (types.devicetypes ?? []).find((t) => t.name === baseDevice)?.identifier;
  if (!deviceType) {
    throw new DeviceError("device_unsupported", `Simulator device type "${baseDevice}" not found — add it in Xcode Settings > Platforms`);
  }

  const runtimes = JSON.parse(await simctl(["list", "runtimes", "--json"])) as {
    runtimes?: Array<{ identifier?: string; name?: string; isAvailable?: boolean; version?: string }>;
  };
  const ios = (runtimes.runtimes ?? [])
    .filter((r) => r.isAvailable !== false && r.identifier?.includes(".iOS-"))
    .sort((a, b) => compareVersion(a.version ?? "0", b.version ?? "0"));
  const runtime = ios.at(-1);
  if (!runtime?.identifier) {
    throw new DeviceError("device_unsupported", "No available iOS simulator runtime — install one in Xcode Settings > Platforms");
  }

  const udid = (await simctl(["create", wanted, deviceType, runtime.identifier], 60_000)).trim();
  return { udid, name: wanted, state: "Shutdown", runtime: runtime.name ?? "iOS", isAvailable: true, created: true };
}

function compareVersion(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** 无头 boot（不 open Simulator.app）+ bootstatus 阻塞等就绪。幂等：已 Booted 视为成功。 */
export async function bootDevice(udid: string): Promise<void> {
  try {
    await simctl(["boot", udid], 60_000);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!ALREADY_BOOTED_RE.test(msg)) throw new DeviceError("device_boot_failed", msg);
  }
  try {
    // bootstatus 会阻塞到 boot 完成；给冷启动留足窗口
    await simctl(["bootstatus", udid], 180_000);
  } catch (err) {
    throw new DeviceError("device_boot_failed", `Simulator ${udid} did not finish booting: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** 幂等 shutdown：已关机视为成功。 */
export async function shutdownDevice(udid: string): Promise<void> {
  try {
    await simctl(["shutdown", udid], 60_000);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!ALREADY_SHUTDOWN_RE.test(msg)) throw new DeviceError("device_boot_failed", msg);
  }
}

/** 删除克隆设备（项目删除时；先尽力 shutdown）。 */
export async function deleteDevice(udid: string): Promise<void> {
  await shutdownDevice(udid).catch(() => {});
  await simctl(["delete", udid], 60_000).catch(() => {});
}

/** 抹掉设备内容与设置（出厂态；克隆保留）。需先 shutdown。 */
export async function eraseDevice(udid: string): Promise<void> {
  await shutdownDevice(udid).catch(() => {});
  await simctl(["erase", udid], 120_000);
}
