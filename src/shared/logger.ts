import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import pino from "pino";

/**
 * **日志目录锚在仓库根，不跟 `process.cwd()` 漂**（B13/B15 grade #5 / R8）。
 *
 * 原本是 `resolve(process.cwd(), "logs")`。生产上 `genkiai-memory` 的 cwd 就是仓库根，
 * 所以**路径与改前完全一致**；但 cwd 一旦不是根（例如从 studio 的服务端目录跑一个
 * import 到这里的脚本 —— 它的 pm2 cwd 正是那里），模块**一加载**
 * 下面那句 `mkdirSync` 就会在那个目录下凭空造出一个日志目录与两个日志文件。
 * studio 服务端目录下那两个 0 字节孤儿就是这么来的：没有人"写"它们，
 * 是这个 logger 被以错误的 cwd 加载了一次。
 *
 * 锚在模块自身位置之后，无论谁在哪里 import，它写的都是同一处仓库根的 `logs/`。
 */
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
// T237 · `GENKIAI_LOG_DIR`：隔离实例（smoke:aide-memory 起的真记忆服务）把日志写到自己的临时目录，不碰仓库 logs/。
const logDir = process.env["GENKIAI_LOG_DIR"]?.trim() ? resolve(process.env["GENKIAI_LOG_DIR"]!.trim()) : resolve(REPO_ROOT, "logs");

// 主线程同步创建目录
mkdirSync(logDir, { recursive: true });

const appLogPath = resolve(logDir, "app.log");
const errorLogPath = resolve(logDir, "error.log");

// stdout / app.log / error.log 都是 pino 原生 JSON 行（T236 起去掉 pino-pretty：记忆服务只在 pm2 下跑，
// Studio 的日志面板本就按 JSON 行解析；文件里同样一行一个 JSON 对象，grep/jq 都直接可用）。
const stdoutStream = pino.destination({ dest: 1, sync: false });
const appLogStream = pino.destination({ dest: appLogPath, sync: false, mkdir: true });
const errorLogStream = pino.destination({ dest: errorLogPath, sync: false, mkdir: true });

/**
 * 日志系统:
 *   stdout     — JSON 行（pm2 收集）
 *   app.log    — JSON 行全量日志 (info+)
 *   error.log  — JSON 行降级和错误 (warn+)
 */
const multiStream = pino.multistream([
  { stream: stdoutStream, level: "info" as const },
  { stream: appLogStream, level: "info" as const },
  { stream: errorLogStream, level: "warn" as const },
]);

export const logger = pino(
  {
    level: process.env["LOG_LEVEL"] ?? "info",
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: {
      level(label: string) {
        return { level: label };
      },
    },
  },
  multiStream,
);

/** Create a child logger scoped to a specific layer */
export function createLayerLogger(layer: string) {
  return logger.child({ layer });
}
