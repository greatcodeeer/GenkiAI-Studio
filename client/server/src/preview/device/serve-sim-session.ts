/**
 * serve-sim 会话 — --detach 启动守护 helper、解析端点、就绪探测。
 * helper 全脱管（serve-sim 自 fork，不在我们进程树里），端口由它自己从 3100 起扫，
 * 生命周期经 --kill + 状态文件 + ps 扫描兜底（见 serve-sim-processes.ts）。
 */
import http from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DeviceError } from "./device-errors.js";
import { execServeSim } from "./serve-sim-runner.js";
import { xcodeRemote } from "./xcode-host.js";

export interface HelperEndpoints {
  /** MJPEG 流（http://127.0.0.1:31xx/helper/<udid>/stream.mjpeg） */
  streamUrl: string;
  /** 手势/输入 WS 通道 */
  wsUrl: string;
  /** helper 基址（/ax 等端点挂其下） */
  baseUrl: string;
  helperPid: number | null;
}

/** --detach -q 返回 {url, streamUrl, wsUrl, port, device}；pid 在状态文件里。
 *  远程 Xcode 主机模式：stream helper 二进制本就绑 0.0.0.0（跨机可达），但 CLI
 *  返回的 URL 硬编码 127.0.0.1（--host 只作用于我们不用的 preview web UI），
 *  因此这里把端点主机段重写为远端 tailnet 地址。 */
export async function startDetachedHelper(serverRoot: string, udid: string): Promise<HelperEndpoints> {
  const remote = xcodeRemote();
  const raw = await execServeSim(serverRoot, ["--detach", "-q", udid], { json: true });
  const json = (raw ?? {}) as Record<string, unknown>;
  const rehost = (u: string): string => (remote ? u.replace("://127.0.0.1:", `://${remote.addr}:`) : u);
  const streamUrl = typeof json.streamUrl === "string" ? rehost(json.streamUrl) : null;
  const wsUrl = typeof json.wsUrl === "string" ? rehost(json.wsUrl) : null;
  if (!streamUrl || !wsUrl) {
    throw new DeviceError("device_helper_failed", "serve-sim did not return stream endpoints");
  }
  return {
    streamUrl,
    wsUrl,
    baseUrl: streamUrl.replace(/\/stream\.mjpeg$/, ""),
    // 远端模式 pid 在远端状态文件里，本机不读（仅诊断用，无消费方）
    helperPid: remote ? null : readHelperPid(udid),
  };
}

/** helper 状态文件（serve-sim 自己维护）：/tmp/serve-sim/server-<udid>.json */
export function readHelperPid(udid: string): number | null {
  try {
    const statePath = join(tmpdir(), "serve-sim", `server-${udid}.json`);
    if (!existsSync(statePath)) return null;
    const state = JSON.parse(readFileSync(statePath, "utf-8")) as { pid?: unknown };
    return typeof state.pid === "number" ? state.pid : null;
  } catch {
    return null;
  }
}

/** 流端点就绪探测：拿到 200 响应头即视为就绪（立即断开，不消费帧）。 */
export async function waitForStreamReady(streamUrl: string, timeoutMs = 15_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await probeOnce(streamUrl);
    if (ok) return true;
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

function probeOnce(url: string): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.get(url, { timeout: 3000 }, (res) => {
      const ok = res.statusCode === 200;
      res.destroy();
      resolve(ok);
    });
    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
    req.on("error", () => resolve(false));
  });
}
