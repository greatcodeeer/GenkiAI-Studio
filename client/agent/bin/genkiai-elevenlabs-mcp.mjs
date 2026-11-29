#!/usr/bin/env node
/**
 * genkiai-elevenlabs-mcp — ElevenLabs 官方 MCP server（PyPI `elevenlabs-mcp`，API key 版）的席位侧启动器。
 *
 * Studio 的 mcp-config 把内置的 `elevenlabs` 这条 server 写成 `<node> --disable-sigusr1 <本脚本>`，env 里只带
 * `ELEVENLABS_API_KEY`（server/src/elevenlabs-key.ts 是唯一构造处）。这里负责三件事：
 *   ① 钉版本与 Python：`uvx --python 3.12 --from elevenlabs-mcp==0.12.2 elevenlabs-mcp`（上游托管版只认 OAuth，无头席位用不了；
 *      本地版是 PyPI 包，uv 会按需把 CPython 3.12 与依赖装进**席位用户自己的**缓存，`genkiai-elevenlabs set` 已先给当前用户暖过一次）；
 *   ② 产物根缺省 = 席位的 cwd（项目目录），不是上游缺省的 `~/Desktop`；输出模式缺省 `files`。工具的 output_directory 仍可传绝对路径；
 *   ③ uvx：PATH / Homebrew / /usr/local/bin / ~/.local/bin 都没有 ⇒ 给**本用户**装一次钉死版本的 uv（uv-locate.mjs；uid 隔离下每个
 *      项目 / Assistant 用户各装各的，不依赖谁先跑过 set）；装不上 ⇒ stderr 一行、退 127。首次在一个新用户下起 server 要下载 uv +
 *      CPython + 依赖，可能超过 CLI 的 MCP 连接超时 —— 那一轮 server 记成失败，下一轮缓存已热就正常。
 * stdio 原样透传给 Python 进程（JSON-RPC 逐行协议，不能插任何输出到 stdout；安装进度只写 stderr）。只 import node 内建与 bin 内模块。
 */
import { spawn } from "node:child_process";
import { ensureUvx } from "./uv-locate.mjs";

const ELEVENLABS_MCP_PACKAGE = "elevenlabs-mcp==0.12.2";
const ELEVENLABS_MCP_PYTHON = "3.12";
const API_KEY_VAR = "ELEVENLABS_API_KEY";

function die(msg, code) {
  process.stderr.write(`genkiai-elevenlabs-mcp: ${msg}\n`);
  process.exit(code);
}

if (!process.env[API_KEY_VAR]) die(`${API_KEY_VAR} is not set — set this Space's key with \`genkiai-elevenlabs set\` (see skills/elevenlabs/SKILL.md)`, 2);
const located = ensureUvx((line) => process.stderr.write(`genkiai-elevenlabs-mcp: ${line}\n`));
if (!located.uvx) die(`uvx (uv) is not available and could not be installed for this user — ${located.error}; see skills/elevenlabs/SKILL.md`, 127);

const env = { ...process.env };
if (!env.ELEVENLABS_MCP_BASE_PATH) env.ELEVENLABS_MCP_BASE_PATH = process.cwd();
if (!env.ELEVENLABS_MCP_OUTPUT_MODE) env.ELEVENLABS_MCP_OUTPUT_MODE = "files";

const child = spawn(located.uvx, ["--python", ELEVENLABS_MCP_PYTHON, "--from", ELEVENLABS_MCP_PACKAGE, "elevenlabs-mcp"], { stdio: "inherit", env });
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, () => child.kill(sig));
child.on("error", (e) => die(`cannot start ${located.uvx}: ${e.message}`, 126));
child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
