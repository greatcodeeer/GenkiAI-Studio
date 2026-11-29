/**
 * Xcode 主机执行层 — 模拟器 / serve-sim / xcodebuild 的统一执行咽喉。
 *
 * STUDIO_XCODE_HOST 未配置：本机 execFile 直通（与历史行为完全一致）。
 * 已配置（如 walle）：所有命令经 ssh 在远端执行 —— ControlMaster 复用连接
 * （首连后每次调用近零开销），命令经 `zsh -lc` 走登录 shell（brew PATH 可见），
 * 参数逐个 POSIX 单引号转义穿过「本地 argv → ssh 拼接 → 远端登录 shell → zsh -lc」
 * 双层解析。文件回传用 ssh cat（二进制安全），目录推送用 rsync（复用同一 ssh 通道）。
 *
 * genkiai-sim.mjs（零依赖 CLI）内嵌同款 ssh 选项/quoting 的镜像实现——改这里的
 * SSH_BASE_OPTS / shellQuote 语义时必须同步它。
 *
 * 1-1 起**一切命令经接入端起**（C11 / 威胁模型 S20：Studio 不自己起 ssh，ssh 钥匙在跑接入端的那台机器上）：本机模式的
 * xcrun / ps / kill / osascript、远端模式的 ssh / rsync 都是 `tenantExecFile(instance:xcode-host, …)`，接入端的名字表里有它们
 * （seat.ts HOST_TOOLS）。设备预览的基础设施不属任何单元 —— 实例级负载，隔离开着时接入端以平台身份直起。
 * 3-4 把设备预览整体搬进接入端后，这一层随之退役。
 */
import { chmodSync, copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { instanceWorkloadCtx, tenantExecFile } from "../../engine/exec.js";
import { shellQuote } from "../../shell-quote.js";
import type { XcodeRemoteConfig } from "../../config.js";

let remote: XcodeRemoteConfig | null = null;
let remoteHomeCache: Promise<string> | null = null;
let serveSimEntryCache: Promise<string> | null = null;
let openShimCache: Promise<string | null> | null = null;

export function initXcodeHost(cfg: XcodeRemoteConfig | null): void {
  remote = cfg;
  remoteHomeCache = null;
  serveSimEntryCache = null;
  openShimCache = null;
}

export function xcodeRemote(): XcodeRemoteConfig | null {
  return remote;
}

/** ControlMaster 复用：首连建立 master（10 分钟保活），后续调用毫秒级。 */
export const SSH_BASE_OPTS = [
  "-o", "BatchMode=yes",
  "-o", "ConnectTimeout=8",
  "-o", "ServerAliveInterval=15",
  "-o", "ControlMaster=auto",
  "-o", "ControlPath=/tmp/genkiai-xcode-ssh-%C",
  "-o", "ControlPersist=600",
  "-q",
];

/** POSIX 单引号转义（' → '\''）——对 ssh 拼接层与远端 zsh -c 层都安全。
 *  实现已抽到顶层 `shell-quote.ts`（MATLAB MCP 的命令拼装是第三个消费者）。这里 import 进来
 *  再 re-export：本文件内 8 处调用要靠 import 拿到名字（`export … from` 只转发不入作用域），
 *  re-export 则让 `serve-sim-runner.ts` 既有的 import 路径继续可用。 */
export { shellQuote };

/** ssh argv：`ssh <opts> -- <target> zsh -lc '<script>'`。script 是远端 shell 脚本原文。 */
function sshArgs(script: string): string[] {
  if (!remote) throw new Error("xcode-host: remote not configured");
  return [...SSH_BASE_OPTS, "--", remote.target, "zsh", "-lc", shellQuote(script)];
}

export interface HostExecOptions {
  timeoutMs?: number;
  maxBuffer?: number;
  /** 远端命令前缀，原样拼接不转义（用于 `PATH=…:"$PATH"` 这类需要远端展开的 env） */
  remoteEnvRaw?: string;
  /** 本地执行时的 env 覆盖（远端模式忽略；远端 env 走 remoteEnvRaw） */
  localEnv?: NodeJS.ProcessEnv;
}

/** 经接入端执行（错误对象与 promisify(execFile) 同形，也携带 stdout/stderr —— 上游要在完整输出里匹配诊断签名）。 */
const execP = (cmd: string, args: string[], opts: { timeout: number; maxBuffer: number; env?: NodeJS.ProcessEnv; encoding?: BufferEncoding }): Promise<{ stdout: string; stderr: string }> =>
  tenantExecFile(instanceWorkloadCtx("xcode-host"), cmd, args, opts);

/** 命令执行：本机直通或远端 ssh。错误 message 保留 stderr（callers 依赖正则匹配）。 */
export async function hostExecFile(cmd: string, args: string[], opts: HostExecOptions = {}): Promise<{ stdout: string; stderr: string }> {
  const timeout = opts.timeoutMs ?? 90_000;
  const maxBuffer = opts.maxBuffer ?? 16 * 1024 * 1024;
  if (!remote) {
    return execP(cmd, args, { timeout, maxBuffer, env: opts.localEnv ?? process.env });
  }
  const inner = (opts.remoteEnvRaw ? opts.remoteEnvRaw + " " : "") + [cmd, ...args].map(shellQuote).join(" ");
  return execP(remote.sshCmd, sshArgs(inner), { timeout, maxBuffer });
}

/** 原样 shell 脚本执行（需要条件/管道/展开时用；调用方自己负责引号安全）。只在远端模式可用：本机模式的调用方一个都没有，
 *  而经接入端跑任意 `zsh -c` 等于给名字表开一个任意命令的口子 —— 不做。 */
export async function hostExecRaw(script: string, opts: { timeoutMs?: number; maxBuffer?: number } = {}): Promise<{ stdout: string; stderr: string }> {
  const timeout = opts.timeoutMs ?? 90_000;
  const maxBuffer = opts.maxBuffer ?? 16 * 1024 * 1024;
  if (!remote) throw new Error("xcode-host: hostExecRaw requires remote mode");
  return execP(remote.sshCmd, sshArgs(script), { timeout, maxBuffer });
}

/** 远端 $HOME（相对 root 的锚点）；本地模式不可调用。 */
export function remoteHome(): Promise<string> {
  if (!remote) return Promise.reject(new Error("xcode-host: remote not configured"));
  remoteHomeCache ??= hostExecRaw('printf %s "$HOME"', { timeoutMs: 15_000 }).then(({ stdout }) => {
    const home = stdout.trim();
    if (!home.startsWith("/")) throw new Error(`xcode-host: cannot resolve remote $HOME (got "${home}")`);
    return home;
  });
  return remoteHomeCache;
}

/** 远端仓库根的绝对路径（root 为相对路径时锚定远端 $HOME）。 */
export async function remoteAbsRoot(): Promise<string> {
  if (!remote) throw new Error("xcode-host: remote not configured");
  if (remote.root.startsWith("/")) return remote.root.replace(/\/+$/, "");
  return `${await remoteHome()}/${remote.root.replace(/\/+$/, "")}`;
}

/** 文件写入（远端：mkdir -p + base64 解码落盘 + chmod；内容小才用——走 argv）。 */
export async function hostWriteFile(path: string, content: string, mode: string): Promise<void> {
  if (!remote) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
    chmodSync(path, parseInt(mode, 8));
    return;
  }
  const b64 = Buffer.from(content, "utf-8").toString("base64");
  const script = `mkdir -p ${shellQuote(dirname(path))} && printf %s ${shellQuote(b64)} | base64 -d > ${shellQuote(path)} && chmod ${mode} ${shellQuote(path)}`;
  await hostExecRaw(script, { timeoutMs: 20_000 });
}

/** 单文件回传（远端 → 本地；二进制安全，经 ssh cat 缓冲）。本地模式退化为 copy。 */
export async function hostPullFile(remotePath: string, localPath: string, opts: { timeoutMs?: number; maxBuffer?: number } = {}): Promise<void> {
  if (!remote) {
    if (remotePath !== localPath) copyFileSync(remotePath, localPath);
    return;
  }
  // 二进制安全：latin1 把每个字节 1:1 映射成一个码点，再按 latin1 编回来就是原字节（经接入端的 execFile 只回字符串）
  const { stdout } = await execP(remote.sshCmd, sshArgs(`cat ${shellQuote(remotePath)}`), {
    timeout: opts.timeoutMs ?? 60_000,
    maxBuffer: opts.maxBuffer ?? 256 * 1024 * 1024,
    encoding: "latin1",
  });
  const buf = Buffer.from(stdout, "latin1");
  mkdirSync(dirname(localPath), { recursive: true });
  writeFileSync(localPath, buf);
}

/** rsync 的 -e 传输参数（与 hostExecFile 共用 ControlMaster 通道；无空格值，免引号）。 */
export function sshTransport(): string {
  if (!remote) throw new Error("xcode-host: remote not configured");
  return [remote.sshCmd, ...SSH_BASE_OPTS].join(" ");
}

/** 目录推送（本地 → 远端staging；delta 同步，重复推送近零成本）。仅远端模式可用。 */
export async function hostPushDir(localDir: string, remoteDir: string, opts: { delete?: boolean; excludes?: string[]; timeoutMs?: number } = {}): Promise<void> {
  if (!remote) throw new Error("xcode-host: hostPushDir requires remote mode");
  await hostExecRaw(`mkdir -p ${shellQuote(remoteDir)}`, { timeoutMs: 20_000 });
  const args = [
    "-a",
    ...(opts.delete !== false ? ["--delete"] : []),
    ...(opts.excludes ?? []).flatMap((e) => ["--exclude", e]),
    "-e", sshTransport(),
    localDir.replace(/\/+$/, "") + "/",
    `${remote.target}:${remoteDir.replace(/\/+$/, "")}/`,
  ];
  await execP("rsync", args, { timeout: opts.timeoutMs ?? 600_000, maxBuffer: 32 * 1024 * 1024 });
}

/** serve-sim 入口在远端仓库镜像里的绝对路径（pnpm 符号链接布局的两个候选；缓存）。 */
export function remoteServeSimEntry(): Promise<string> {
  serveSimEntryCache ??= (async () => {
    const root = await remoteAbsRoot();
    const candidates = [
      `${root}/client/server/node_modules/serve-sim/dist/serve-sim.js`,
      `${root}/client/node_modules/serve-sim/dist/serve-sim.js`,
    ];
    const script = candidates.map((c) => `if [ -f ${shellQuote(c)} ]; then printf %s ${shellQuote(c)}; exit 0; fi`).join("; ") + "; exit 3";
    try {
      const { stdout } = await hostExecRaw(script, { timeoutMs: 20_000 });
      return stdout.trim();
    } catch {
      throw new Error(`serve-sim not installed on ${remote?.target} under ${root}/client — run client/scripts/setup-xcode-host.sh`);
    }
  })();
  return serveSimEntryCache;
}

/** 远端 open shim 目录（拦截 serve-sim 的 `open Simulator`，强制后台）；失败返回 null 无害降级。 */
export function ensureRemoteOpenShim(shimContent: string): Promise<string | null> {
  openShimCache ??= (async () => {
    const dir = "/tmp/genkiai-sim-open-shim";
    try {
      await hostWriteFile(`${dir}/open`, shimContent, "755");
      return dir;
    } catch {
      return null;
    }
  })();
  return openShimCache;
}
