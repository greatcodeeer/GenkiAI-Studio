/**
 * T224 · pm2 入口的**薄 bootstrap**（`dist/main.js`，pm2 配置不动）。
 *
 * 病灶：从前 main.js 自己静态 import 整棵图，`dist/db.js` 找不到 `better-sqlite3` 时异常在 ESM 加载器里、在入口
 * **任何一条语句执行之前**就抛 —— `createLogger` 没机会跑，pm2-err 只有 Node 原生栈（2026-09-03 13:14:51，2h10m 盲区）。
 * 所以入口只能带得起"写一行 boot failed"所需的依赖（log / 关停冲刷 / 构建信息 / 存活标记 / node 内建），真应用
 * （`./studio.js`，原 main.ts 主体）经**动态** import()：它的整棵图加载失败会落到这里的 catch。
 *
 * 纪律（rubric R4）：这里**不**静态 import 任何会拉进 `better-sqlite3` 的模块；失败只写一行 + 重新抛出（原生栈随后照打、
 * 退出码非零），**不**重试、**不**自重启 —— 拉起是 pm2 的事。
 */
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createLogger } from "./log.js";
import { flushProcessLogs } from "./shutdown.js";
import { readBuildVersion } from "./build-version.js";
import { noteBootFailure } from "./alive-marker.js";
import { installLogFile } from "./log-file.js";

const log = createLogger("main");
// 与 config.ts 同口径：serverRoot = dist 的上一级；repoRoot = 再上两级；dataDir = env 或 <serverRoot>/data
const serverRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(serverRoot, "../..");
const dataDir = process.env["STUDIO_DATA_DIR"] ?? resolve(serverRoot, "data");
// 3-7 · 这个槽位自己的日志目录（STUDIO_LOG_DIR，缺省 <dataDir>/logs，0700）与轮转：先于加载应用装上，boot failed 那一行也进文件
installLogFile(process.env, dataDir);

try {
  await import("./studio.js");
} catch (err) {
  const e = err as Error & { code?: string };
  const message = e instanceof Error ? e.message : String(err);
  // Node 的模块缺失文案：Cannot find package 'x' imported from /abs/dist/db.js（module 也可能是相对路径）
  const m = /Cannot find (?:package|module) '([^']+)' imported from (\S+)/.exec(message);
  const attempt = noteBootFailure(dataDir);
  let sha: string | null = null;
  try {
    sha = readBuildVersion(repoRoot).sha || null;
  } catch {
    /* 连版本都读不出：sha 留 null，行照写 */
  }
  log.error("boot failed", {
    sha,
    code: e.code ?? (e instanceof Error ? e.name : "unknown"),
    ...(m ? { module: m[1], from: relative(repoRoot, m[2]!) } : {}),
    attempt,
    message: message.slice(0, 300),
  });
  await flushProcessLogs();
  throw err;
}
