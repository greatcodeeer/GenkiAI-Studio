#!/usr/bin/env node
// Protego 的 node 跑手（T320）：Studio 的宿主闸经接入端只能起 node（python3 不在接入端的命令名字表里），
// 由它以同一身份起 python3 跑同目录的只读扫描器，stdout / stderr / 退出码原样转交。
// 用法：node run.mjs <projectPath>
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = process.argv[2];
if (!root) {
  console.error("usage: node run.mjs <projectPath>");
  process.exit(2);
}
const scanner = join(dirname(fileURLToPath(import.meta.url)), "protego.py");
const python = existsSync("/opt/homebrew/bin/python3") ? "/opt/homebrew/bin/python3" : "python3";
// T320 · 扫描器里的 git 只认被扫仓库自己的配置（protego.py 每次调用都关掉其中会起命令的几项：textconv / 外部 diff / fsmonitor / 签名校验）：
// 起跑账号的全局 / 系统配置不进来（那里的 diff 驱动、safe.directory 放行都不该作用到一次只读扫描上 —— 没有放行时 git 对别人名下的仓库
// 按它自己的 dubious-ownership 规则拒绝，扫描器把 git 那几项当「不是 git 仓」跳过）；git 绝不停下来等终端输入、也不顺手写 index；
// 部分克隆缺的对象不去远端补（补对象会起仓库配置点名的远端助手 / core.sshCommand；protego.py 另有 protocol.allow=never 兜底）。
const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1" };
const child = spawn(python, ["-I", scanner, root], { stdio: ["ignore", "inherit", "inherit"], env });
child.on("error", (err) => {
  console.error(`[protego-run] ${String(err)}`);
  process.exit(127);
});
child.on("close", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
