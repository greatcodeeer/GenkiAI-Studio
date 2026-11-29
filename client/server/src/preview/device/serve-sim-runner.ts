/**
 * serve-sim 执行层 — 定位钉版包入口并以 node 执行（无 shell 拼接用户输入）。
 * serve-sim 无 "." export（只有 ./middleware、./state），require.resolve 会失败，
 * 因此按磁盘路径定位 node_modules/serve-sim/dist/serve-sim.js（pnpm 下逐级上溯）。
 *
 * 远程 Xcode 主机模式（STUDIO_XCODE_HOST）：serve-sim 在远端仓库镜像里执行
 * （zsh -lc 走登录 shell 找到 brew node），open shim 亦写到远端 /tmp。
 * 1-1 起本机模式也经接入端起（`node <serve-sim.js>`，实例级负载）；远端模式本来就经 xcode-host 的 ssh（同样经接入端）。
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { instanceWorkloadCtx, tenantExecFile } from "../../engine/exec.js";
import { seatMachinePath } from "../../engine/seat-files.js";
import { DeviceError } from "./device-errors.js";
import { ensureRemoteOpenShim, hostExecRaw, remoteServeSimEntry, shellQuote, xcodeRemote } from "./xcode-host.js";

const EXEC_TIMEOUT_MS = 90_000;

/** serve-sim 会 `open Simulator` 把原生窗口带出来；shim 拦截并强制 -gj（后台、不激活）。
 *  放 PATH 首位，--detach 的守护进程继承 env，后续所有 open 调用都过这里。 */
const OPEN_SHIM_DIR = join(tmpdir(), "genkiai-sim-open-shim");
const OPEN_SHIM = `#!/bin/sh
has_simulator_target=0
for arg in "$@"; do
  case "$arg" in
    Simulator|Simulator.app|com.apple.iphonesimulator|*Simulator.app*)
      has_simulator_target=1
      ;;
  esac
done
if [ "$has_simulator_target" = "1" ]; then
  /usr/bin/open -gj -a Simulator 2>/dev/null || /usr/bin/open "$@"
  exit 0
fi
exec /usr/bin/open "$@"
`;

function ensureOpenShim(): string | null {
  try {
    mkdirSync(OPEN_SHIM_DIR, { recursive: true });
    const shimPath = join(OPEN_SHIM_DIR, "open");
    const current = existsSync(shimPath) ? readFileSync(shimPath, "utf-8") : "";
    if (current !== OPEN_SHIM) writeFileSync(shimPath, OPEN_SHIM, { mode: 0o755 });
    chmodSync(shimPath, 0o755);
    return OPEN_SHIM_DIR;
  } catch {
    return null;
  }
}

let cachedEntry: string | null = null;

export function resolveServeSimEntry(serverRoot: string): string {
  if (cachedEntry) return cachedEntry;
  let dir = serverRoot;
  for (let i = 0; i < 6; i++) {
    const candidate = resolve(dir, "node_modules", "serve-sim", "dist", "serve-sim.js");
    if (existsSync(candidate)) {
      cachedEntry = candidate;
      return candidate;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new DeviceError("device_unsupported", "serve-sim package not installed — run pnpm install in client/");
}

export interface ExecServeSimOptions {
  timeoutMs?: number;
  /** 期望 stdout 为 JSON（-q 模式）；解析失败抛 device_helper_failed */
  json?: boolean;
}

export async function execServeSim(serverRoot: string, args: string[], options: ExecServeSimOptions = {}): Promise<unknown> {
  const stdout = xcodeRemote() ? await execRemote(args, options) : await execLocal(serverRoot, args, options);
  if (!options.json) return stdout;
  // -q 模式 stdout 应为纯 JSON；容忍偶发前置日志行，取首个 { 起始行
  const line = stdout.split("\n").find((l) => l.trim().startsWith("{") || l.trim().startsWith("["));
  if (!line) throw new DeviceError("device_helper_failed", `serve-sim did not return JSON: ${stdout.slice(0, 400)}`);
  try {
    return JSON.parse(line.trim());
  } catch {
    throw new DeviceError("device_helper_failed", `serve-sim returned malformed JSON: ${line.slice(0, 400)}`);
  }
}

async function execLocal(serverRoot: string, args: string[], options: ExecServeSimOptions): Promise<string> {
  const entry = resolveServeSimEntry(serverRoot);
  const shimDir = ensureOpenShim();
  const path = shimDir ? `${shimDir}:${process.env.PATH ?? ""}` : process.env.PATH;
  try {
    // 5-2 · 裸 `node`（接入端用它自己的 node）+ 入口按翻译口换成机器路径：本机模式只在同机形态成立（发布树里的包），拆分形态这里就 EXDEV、不起进程
    const ctx = instanceWorkloadCtx("xcode-host");
    const { stdout } = await tenantExecFile(ctx, "node", [seatMachinePath(ctx, entry), ...args], {
      timeout: options.timeoutMs ?? EXEC_TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, PATH: path, FORCE_COLOR: "0" },
    });
    return stdout;
  } catch (err) {
    const e = err as Error & { stdout?: string; stderr?: string; code?: unknown };
    const detail = [e.message, e.stderr?.trim(), e.stdout?.trim()].filter(Boolean).join("\n");
    // T103：结构化归因随错误对象走（detail/message 原样，不变瘦）
    throw new DeviceError("device_helper_failed", detail, { exitCode: typeof e.code === "number" ? e.code : null, stderr: e.stderr?.trim() ? e.stderr : null });
  }
}

async function execRemote(args: string[], options: ExecServeSimOptions): Promise<string> {
  const entry = await remoteServeSimEntry();
  const shimDir = await ensureRemoteOpenShim(OPEN_SHIM);
  const envPrefix = (shimDir ? `PATH=${shellQuote(shimDir)}:"$PATH" ` : "") + "FORCE_COLOR=0";
  const script = `${envPrefix} node ${[entry, ...args].map(shellQuote).join(" ")}`;
  try {
    const { stdout } = await hostExecRaw(script, { timeoutMs: options.timeoutMs ?? EXEC_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 });
    return stdout;
  } catch (err) {
    // 与本地路径同款：stderr/stdout 都进 detail（wedged-boot 等诊断签名可能打在任一侧）
    const e = err as Error & { stdout?: string; stderr?: string; code?: unknown };
    const detail = [e.message, e.stderr?.trim(), e.stdout?.trim()].filter(Boolean).join("\n");
    throw new DeviceError("device_helper_failed", detail || String(err), { exitCode: typeof e.code === "number" ? e.code : null, stderr: e.stderr?.trim() ? e.stderr : null });
  }
}
