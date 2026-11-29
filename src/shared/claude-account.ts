import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";

/**
 * T54 · Claude 双账号 —— 主 daemon 侧的**唯一** configDir 决定点。
 *
 * 权威是**文件**（`data/claude-account.json`），不是这段代码：Studio server 与本进程
 * 各自在 bootstrap 读同一份文件、各设一次 env（Ethan 拍板的形态）。所以两个 runtime
 * 里各有一处注入是**设计**，不是重复；被禁止的是"第二处**自己决定** configDir"——
 * 比如某个 spawn 点自己拼 `~/.claude`、`delete` 掉这个 env、或改 `HOME` 把 claude 引到别处。
 *
 * 两侧解析必须逐格一致，这一点由 `client/server/scripts/claude-account-smoke.mjs`
 * 拿同一批夹具喂给两个已构建模块、逐格对比来钉死（漂了当场红）。
 *
 * 路径口径与本进程既有约定一致：`src/index.ts` 里 `data/` 一律锚 `process.cwd()`
 * （pm2 的 cwd 就是仓库根），见 `data/inbox-queue.db`。
 */

export const CLAUDE_ACCOUNT_IDS = ["primary", "secondary"] as const;
export type ClaudeAccountId = (typeof CLAUDE_ACCOUNT_IDS)[number];

const DEFAULTS: Record<ClaudeAccountId, string> = {
  primary: "~/.claude",
  secondary: "~/.claude-genki-2",
};

function expandHome(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return resolve(homedir(), p.slice(2));
  return isAbsolute(p) ? p : resolve(p);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function accountFile(repoRoot: string): string {
  const override = process.env["STUDIO_CLAUDE_ACCOUNT_FILE"]?.trim();
  return override || resolve(repoRoot, "data", "claude-account.json");
}

/** 活跃账号的 configDir。回落**分两档**：`active` 用不了（文件缺失 / JSON 损坏 / 取值不在
 *  两个 id 之内）⇒ 回落账号一（现役账号）；`active` 合法而只是 `accounts` 缺项 ⇒ 照 `active` 走、
 *  该账号用缺省目录（那是合法的最小文件，不是损坏）。两侧口径由冒烟 A 段逐格对齐。 */
export function activeClaudeConfigDir(repoRoot: string = process.cwd()): string {
  let raw: Record<string, unknown> | null = null;
  const path = accountFile(repoRoot);
  if (existsSync(path)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(path, "utf-8"));
      raw = isRecord(parsed) ? parsed : null;
    } catch {
      raw = null;
    }
  }
  const activeRaw = raw?.["active"];
  const active: ClaudeAccountId =
    typeof activeRaw === "string" && (CLAUDE_ACCOUNT_IDS as readonly string[]).includes(activeRaw) ? (activeRaw as ClaudeAccountId) : "primary";
  const accounts = isRecord(raw?.["accounts"]) ? (raw["accounts"] as Record<string, unknown>) : {};
  const entry = isRecord(accounts[active]) ? (accounts[active] as Record<string, unknown>) : {};
  const dirRaw = typeof entry["configDir"] === "string" && entry["configDir"].trim() ? entry["configDir"].trim() : DEFAULTS[active];
  return expandHome(dirRaw);
}

/**
 * **本进程唯一的 configDir 决定点。** 在 `main()` 最开头调用一次；此后每一个
 * `spawn`/`execFile` 出来的 `claude` 经 `process.env` 自然继承。
 *
 * **实测（2026-08-06）：显式 `CLAUDE_CONFIG_DIR=$HOME/.claude` 与「完全不设」不是一回事** ——
 * 前者当场 `Not logged in`（CLI 改去 `<dir>/.claude.json` 找凭据域，缺省态用的是
 * `~/.claude.json`），后者正常。所以账号一（缺省目录）**必须保持不设**，
 * 继承来的残留值也要主动清掉。Studio 侧同一口径，两边由冒烟逐格对齐。
 */
export function injectClaudeConfigDir(repoRoot: string = process.cwd()): { configDir: string; envSet: boolean } {
  const dir = activeClaudeConfigDir(repoRoot);
  const envSet = dir !== expandHome(DEFAULTS.primary);
  if (envSet) process.env["CLAUDE_CONFIG_DIR"] = dir;
  else delete process.env["CLAUDE_CONFIG_DIR"];
  return { configDir: dir, envSet };
}
