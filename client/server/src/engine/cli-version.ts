/**
 * Claude CLI 版本体检 —— T53。
 *
 * 起因（Ethan）：CC **2.1.221**（2026-08-04）修了 `-p` print 模式下 `--mcp-config` 的
 * **MCP server 首轮未连接竞态**，症状是**工具调用被当字面文本吐出**。Studio 的两处 spawn
 * （`cli-session.ts` 的引擎轮、`chat/assistant.ts` 的助手轮）正是这个形态，而 **ask 卡整个押在
 * 这条 MCP 通道上** —— 低于这个版本时，ask 卡有可能变成一段谁也点不了的文字。
 *
 * 已 ship 的 `mcp-health` 盖不住这个：它诊断的是"声明了但没起来 / 被跳过"，
 * 而这里是**连接时序**竞态 —— server 最终连上了，但首轮已经把工具调用当文本吐了。
 *
 * **体检只报告、绝不阻断**：写这行字的时候本机 claude 就是 2.1.220（低于地板），
 * 任何"低版本就拒绝 spawn"的实现会当场把生产打死。
 */

import { createLogger } from "../log.js";
import { instanceWorkloadCtx, tenantExecFile } from "./exec.js";

const log = createLogger("cli-version");

/**
 * 引擎要 spawn 的那个二进制 —— **体检与 spawn 必须是同一个**，所以解析只此一处，
 * `cli-session.ts` 从这里 import（从前它自己在模块顶部 `which claude` 一次）。
 * 两边各写一遍的话，"体检报的版本"与"实际跑的二进制"迟早会漂开。
 * 1-1 起它就是裸名：解析到绝对路径是**接入端**的事（proc.ts 对裸名 `claude` 做 `which`），体检（`claude --version`，经接入端）与
 * 引擎 spawn 仍是同一处解 —— 控制面上 `which` 出来的路径在工作机上不一定存在。
 */
export let CLAUDE_BIN = "claude";

/** 地板缺省值：修掉 MCP 首轮竞态的那一版。 */
export const DEFAULT_CLI_MIN_VERSION = "2.1.221";

/** 低于地板时日志与 Status 都要说清楚的**风险本身**（不是只报个版本号大小）。 */
export const CLI_VERSION_RISK =
  "MCP server first-turn connection race in -p mode: tool calls can be emitted as literal text, which can break ask cards";

export interface CliVersionHealth {
  /** 解析出来的版本号（`2.1.220`）；解析不出来 = null（按**未知**处理） */
  version: string | null;
  /** `claude --version` 的原样输出，供排查 */
  raw: string;
  /** 本次体检生效的地板 */
  floor: string;
  /** 低于地板 —— **只有解析成功且真的更低**才为真；未知不算"低于" */
  belowFloor: boolean;
  checkedAt: number;
}

/** kv 键：版本落这里供排查（Status 也读它 —— **同一份数据**，不另存一份）。 */
export const CLI_VERSION_KV_KEY = "cli-version";

/** 从 kv 读回体检结果。没跑过（mock / 还没跑完）→ undefined，调用方按"没有"处理。 */
export function readCliVersionHealth(db: { kvGet(key: string): string | null }): CliVersionHealth | undefined {
  const raw = db.kvGet(CLI_VERSION_KV_KEY);
  if (!raw) return undefined;
  try {
    const v = JSON.parse(raw) as CliVersionHealth;
    return typeof v?.floor === "string" && typeof v?.belowFloor === "boolean" ? v : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 从 `claude --version` 的输出里取版本号。实测输出形如 `2.1.220 (Claude Code)`。
 * 取不到返回 null —— 调用方按**未知**处理（告警，但不当成合格、也不当成过期）。
 */
export function parseClaudeVersion(raw: string): string | null {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(raw);
  return m ? `${m[1]}.${m[2]}.${m[3]}` : null;
}

/**
 * 版本比较：**按数字段比，不是字符串比**。
 * 打得到这个区别的是**同前缀、末段位数不同**的版本：`2.1.99` 对地板 `2.1.221`，
 * 字典序 `"2.1.99" > "2.1.221"`（第四位 `9` > `2`）⇒ 判成达标、**不警告**；
 * 按数字段则 `99 < 221` ⇒ 低于地板、该警告。即字符串比法会**漏报**一个过期版本。
 * （`2.2.0` 打不到：两种比法都说它高于地板，结论相同。）段数不同时缺的位按 0 补。
 */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map((s) => Number.parseInt(s, 10) || 0);
  const pb = b.split(".").map((s) => Number.parseInt(s, 10) || 0);
  const n = Math.max(pa.length, pb.length);
  for (let i = 0; i < n; i++) {
    const x = pa[i] ?? 0;
    const y = pb[i] ?? 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/**
 * 真的执行一次 `<bin> --version` 并把 stdout 原样带回来（超时/非零退出 → 空串）。
 * 走 exec 缝（T134：体检与 spawn 必须同解 —— 身份用实例级 ctx）；失败一律按**未知**走，不抛。
 */
function runVersion(bin: string, timeoutMs = 8000): Promise<string> {
  return tenantExecFile(instanceWorkloadCtx("cli-version"), bin, ["--version"], { timeout: timeoutMs, encoding: "utf-8" })
    .then(({ stdout, stderr }) => `${stdout ?? ""}${stderr ?? ""}`.trim())
    .catch((err: unknown) => {
      // `claude` 不存在 / 退出非零 / 超时 —— 一律按**未知**走，不抛（见文件头："只报告不阻断"）
      log.warn("claude --version failed; treating CLI version as unknown", { bin, err: String(err) });
      return "";
    });
}

/**
 * 跑一次体检。**真的执行那个二进制**——版本不是常量、不是包元数据，垫片吐什么这里就报什么。
 * `bin` 缺省用 `CLAUDE_BIN`（与引擎 spawn 的是同一个值）。
 */
export async function checkCliVersion(
  floor: string = DEFAULT_CLI_MIN_VERSION,
  bin: string = CLAUDE_BIN,
  successLog: "checked" | "recovered" | false = "checked",
): Promise<CliVersionHealth> {
  const raw = await runVersion(bin);
  const version = parseClaudeVersion(raw);
  const belowFloor = version !== null && compareVersions(version, floor) < 0;
  const health: CliVersionHealth = { version, raw, floor, belowFloor, checkedAt: Date.now() };
  if (version === null) {
    log.warn("claude CLI version unknown — could not parse `claude --version`", { bin, raw, floor, risk: CLI_VERSION_RISK });
  } else if (belowFloor) {
    log.warn(`claude CLI ${version} is below the ${floor} floor — ${CLI_VERSION_RISK}`, { bin, version, floor, risk: CLI_VERSION_RISK });
  } else if (successLog === "recovered") {
    log.info("claude CLI version recovered after startup degradation", { bin, version, floor });
  } else if (successLog === "checked") {
    log.info("claude CLI version checked", { bin, version, floor });
  }
  return health;
}

/**
 * 体检 + 落 kv，**unknown 时限次重试**。
 *
 * 起因（2026-08-06 实况）：账号切换那次协调重启里，bootstrap 的 `claude --version` 非零退出了
 * 一次（几分钟前后两次重启都是 2.1.223，同一台机器手跑同一命令也正常 —— 瞬时竞态，怀疑是新
 * configDir 首次初始化与引擎同时起步互相踩），而体检只跑一次 ⇒ Status 从此停在
 * unchecked/unknown，直到下一次重启。所以 unknown 不能是终态：版本解析成功即停；
 * 每次结果都落 kv（Status 永远显示最新一次），一直失败也只重试有限轮，绝不阻断启动。
 * 计时器 `unref`：别让一个纯报告用途的重试把进程的退出拖住。
 */
export interface CliVersionCheckHandle {
  /** 第一次真实体检的结果；gateway started 只等这一发，不等后续 30s 重试。 */
  first: Promise<CliVersionHealth>;
  /** 全部限次重试的后台生命周期。 */
  done: Promise<void>;
}

/**
 * T72：首发结果与后续重试拆开。健康首发的成功载荷并入 gateway started；unknown/below-floor
 * 仍由 checkCliVersion 独立告警，unknown 后续恢复另写 recovery 行。版本体检继续不阻断监听或起轮。
 */
export function startCliVersionCheckPersisted(
  db: { kvSet(key: string, value: string): void },
  floor: string = DEFAULT_CLI_MIN_VERSION,
  attempts = 4,
  retryDelayMs = 30_000,
): CliVersionCheckHandle {
  let resolveFirst!: (health: CliVersionHealth) => void;
  let rejectFirst!: (err: unknown) => void;
  let firstSettled = false;
  const first = new Promise<CliVersionHealth>((resolve, reject) => {
    resolveFirst = resolve;
    rejectFirst = reject;
  });
  const done = (async () => {
    try {
      for (let i = 0; i < attempts; i++) {
        // 首发健康成功不再单独打模板；重试后成功是一次真实恢复，必须独立可见。
        const health = await checkCliVersion(floor, CLAUDE_BIN, i === 0 ? false : "recovered");
        db.kvSet(CLI_VERSION_KV_KEY, JSON.stringify(health));
        if (!firstSettled) {
          firstSettled = true;
          resolveFirst(health);
        }
        if (health.version !== null) return;
        if (i < attempts - 1) await new Promise<void>((r) => void setTimeout(r, retryDelayMs).unref());
      }
    } catch (err) {
      if (!firstSettled) {
        firstSettled = true;
        rejectFirst(err);
      }
      throw err;
    }
  })();
  return { first, done };
}

/** 兼容需要等待完整重试生命周期的调用；Studio main 使用上面的 split handle。 */
export async function checkCliVersionPersisted(
  db: { kvSet(key: string, value: string): void },
  floor: string = DEFAULT_CLI_MIN_VERSION,
  attempts = 4,
  retryDelayMs = 30_000,
): Promise<void> {
  const handle = startCliVersionCheckPersisted(db, floor, attempts, retryDelayMs);
  // wrapper 的调用方只等完整生命周期；首发错误由 done 同步承载，避免另一个未观察 Promise。
  void handle.first.catch(() => {});
  await handle.done;
}
