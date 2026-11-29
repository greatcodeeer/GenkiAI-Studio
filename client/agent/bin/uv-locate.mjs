/**
 * uv-locate — 找 / 补装 uvx（内置 ElevenLabs MCP 的启动器 genkiai-elevenlabs-mcp 与席位 CLI genkiai-elevenlabs 共用；只 import node 内建）。
 *
 * 查找顺序：PATH → Homebrew → /usr/local/bin → 本用户 ~/.local/bin。找不到 ⇒ 把**钉死版本**的 uv 装进本用户的 ~/.local/bin
 * （官方安装脚本，UV_INSTALL_DIR + UV_NO_MODIFY_PATH；不要 root）。为什么装在用户家：存量拆分工作机 root 侧没有安装路径、SSM / ssh
 * 也进不去，而 uid 隔离下每个项目 / Assistant 是各自的用户 —— 谁起 server 谁给自己装一次（review @ 98da75e9 #1：只在 set 时给当前用户装，
 * 别的用户起 server 仍 127）。新机器的 cloud-init 与 classic 的 genkiai-apply-release ⑤ 装的是 /usr/local/bin 那份，走到这里直接命中。
 * 冒烟钩子：GENKIAI_ELEVENLABS_UVX=<path> 跳过查找、也不补装（给的就是要用的那一个）；GENKIAI_UV_NO_FALLBACK_DIRS=1 只搜 PATH 与本用户
 * ~/.local/bin（母舰上 /opt/homebrew/bin 的真 uvx 会让「没有 uvx」的用例失真）；GENKIAI_UV_INSTALLER_URL 换安装脚本来源（curl 认 file://）。
 */
import { spawnSync } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

/** 钉死的 uv 版本（与 relay tenant-host-userdata.ts TENANT_UV_VERSION、genkiai-apply-release UV_VERSION 同一个数）。 */
export const UV_VERSION = "0.11.17";
export const UV_INSTALLER_URL = process.env.GENKIAI_UV_INSTALLER_URL || `https://astral.sh/uv/${UV_VERSION}/install.sh`;
/** 安装 + 首次下载 CPython / 依赖的上限（与 CLI_STEP_TIMEOUT 同量级）。 */
export const UV_INSTALL_TIMEOUT_MS = 240_000;

function executable(p) {
  try {
    accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function userBinDir() {
  return join(homedir(), ".local", "bin");
}

/** 已装的 uvx 路径；没有 ⇒ null。 */
export function findUvx() {
  const override = process.env.GENKIAI_ELEVENLABS_UVX;
  if (override) return executable(override) ? override : null;
  const name = process.platform === "win32" ? "uvx.exe" : "uvx";
  const fallback = process.env.GENKIAI_UV_NO_FALLBACK_DIRS === "1" ? [] : ["/opt/homebrew/bin", "/usr/local/bin"];
  const dirs = [...(process.env.PATH ?? "").split(delimiter).filter(Boolean), ...fallback, userBinDir()];
  for (const d of dirs) {
    const p = join(d, name);
    if (executable(p)) return p;
  }
  return null;
}

/** 给本用户装钉死版本的 uv（~/.local/bin）。返回 { uvx } 或 { error }。安装脚本的输出只走 stderr（调用方可能把 stdout 让给 JSON-RPC）。 */
export function installUvForUser() {
  const binDir = userBinDir();
  const r = spawnSync("bash", ["-o", "pipefail", "-c", 'curl -LsSf "$0" | sh', UV_INSTALLER_URL], {
    env: { ...process.env, UV_INSTALL_DIR: binDir, UV_NO_MODIFY_PATH: "1" },
    stdio: ["ignore", "ignore", "pipe"],
    encoding: "utf8",
    timeout: UV_INSTALL_TIMEOUT_MS,
  });
  if (r.status !== 0) return { error: `uv install failed (exit ${r.status ?? "signal"}): ${(r.stderr ?? "").trim().split("\n").slice(-2).join(" | ")}` };
  const p = join(binDir, process.platform === "win32" ? "uvx.exe" : "uvx");
  return executable(p) ? { uvx: p } : { error: `uv installer finished but ${p} is missing or not executable` };
}

/** 找到就用；没有就装一次再找。`note(msg)` 收人类可读的进度行（调用方决定写到 stdout 还是 stderr）。 */
export function ensureUvx(note = () => {}) {
  const found = findUvx();
  if (found) return { uvx: found };
  const override = process.env.GENKIAI_ELEVENLABS_UVX;
  if (override) return { error: `GENKIAI_ELEVENLABS_UVX=${override} is not an executable file` };
  note(`uv is not installed for this user — installing uv ${UV_VERSION} into ${userBinDir()}`);
  return installUvForUser();
}
