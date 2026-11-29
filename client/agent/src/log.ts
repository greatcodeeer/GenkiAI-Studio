/**
 * 接入端日志：一行一条 JSON，不落自己的文件（systemd / pm2 / 起它的 Studio 收）。按级别分流，与 Studio 自己的 log.ts 同一个分法：
 * debug / info → stdout（pm2-out），warn / error → stderr（pm2-err）—— err 那份里只留要人看的行。
 * stdout 被起它的人整个丢掉（fd 1 就是 /dev/null，如 `stdio: "ignore"`）时 info 以下也走 stderr：`kill intent` 那类取证行一行都不能丢。
 * 纪律：只记名字和数量，不记值 —— 环境块、令牌、回调正文永远不进日志（C10）。
 */
import { fstatSync, statSync } from "node:fs";

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface Logger {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
  child(scope: string): Logger;
}

const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

/** fd 1 是不是空设备（同一个字符设备号）：进程一生不变，问一次。问不出来 ⇒ 当作有人收。 */
let stdoutIsNull: boolean | null = null;
function stdoutDiscarded(): boolean {
  if (stdoutIsNull === null) {
    try {
      const out = fstatSync(1);
      stdoutIsNull = out.isCharacterDevice() && out.rdev === statSync("/dev/null").rdev;
    } catch {
      stdoutIsNull = false;
    }
  }
  return stdoutIsNull;
}

/** 缺省落点（见文件头）：warn 以上 → stderr；其余 → stdout，stdout 没人收时退回 stderr。 */
const toStdio = (line: string, level: LogLevel): void => {
  (ORDER[level] >= ORDER.warn || stdoutDiscarded() ? process.stderr : process.stdout).write(line + "\n");
};

export function createLogger(scope: string, minLevel: LogLevel = "info", sink: (line: string, level: LogLevel) => void = toStdio): Logger {
  const emit = (level: LogLevel, msg: string, fields?: Record<string, unknown>) => {
    if (ORDER[level] < ORDER[minLevel]) return;
    sink(JSON.stringify({ ts: new Date().toISOString(), level, scope, msg, ...(fields ?? {}) }), level);
  };
  return {
    debug: (m, f) => emit("debug", m, f),
    info: (m, f) => emit("info", m, f),
    warn: (m, f) => emit("warn", m, f),
    error: (m, f) => emit("error", m, f),
    child: (s) => createLogger(`${scope}.${s}`, minLevel, sink),
  };
}
