/**
 * 5-2 · 工作区信任播种 —— 在**起 CLI 的机器上**、每次起 claude / codex / gemini 的那一刻（proc.ts spawnSession，一处 —— 引擎席与会议总结 / 异常分诊这类一次性轮次都经它）。
 *
 * headless 的 claude / codex 永远不会弹「信任这个目录吗」：没播种过的 (配置目录, git 根) 在 codex 下是 `sandbox: read-only`（引擎轮写不了文件、
 * `approval: never` 下没人升得上去），在 claude 下是仓内 `.claude/settings.local.json` 的 allow 清单被静默丢掉（真 CLI 实测：server scripts/workspace-trust-probe.mjs）。
 * gemini（0.72.0 的 bundle）文件夹信任缺省开着：没受信任的目录里 `--approval-mode yolo` 被压回 default、MCP 服务器不连、项目设置不读 —— 席位的宿主工具整个没了。
 * 播种只此一处，Studio 一律不写（它手里的账号目录未必是 CLI 读的那份；拆分形态下更不在同一块盘上）：
 *  · **播哪份文件** = 这一次 spawn 的 CLI 真会读的那份（`trustTargetOf`，按起法里的 env 算，不按 Studio 的视角）：claude = `$CLAUDE_CONFIG_DIR/.claude.json`，
 *    没设 ⇒ `$HOME/.claude.json`；codex = `$CODEX_HOME/config.toml`，没设 ⇒ `$HOME/.codex/config.toml`；gemini = `$GEMINI_CLI_TRUSTED_FOLDERS_PATH`，
 *    没设 ⇒ `$GEMINI_CLI_HOME/.gemini/trustedFolders.json`，再没设 ⇒ 不播（缺省域 `~/.gemini` 刻意留空、不是席位身份，不往里写；席位总带 `GEMINI_CLI_HOME`）。
 *    起法里带 `GEMINI_CLI_TRUST_WORKSPACE=true` 的 gemini（Studio 的 Gemini 席位，跑在自己的席位家里）不播：CLI 先看这个开关、整个工作区当受信任，
 *    信任表根本不读（bundle `chunk-CP2ZRJOD.js:380285-380290` `checkPathTrust`）—— 不往席位家、更不往账号家目录写任何东西。
 *    账号钩子给的目录（`tag.account`）就在这份 env 里。
 *  · **不播的**：单元席位（家目录归单元 0700、接入端写不进；信任由根助手 unit create 预铺）；以别的用户起、又没显式给配置目录的（sudo -H 之后的家目录
 *    接入端不知道，不猜）；不是引擎二进制的。
 *  · **根** = CLI 自己的口径：从 cwd 的真实路径（getcwd 给子进程的就是它）往上第一个 `.git`，找不到就是 cwd 本身。gemini 不看 git 根：它拿 cwd 去比
 *    信任表、取**最长**的那条规则 —— 所以播 cwd 本身（播在 git 根上，会被 cwd 与根之间一条更长的 DO_NOT_TRUST 压过）。
 *  · 改法只有本文件的 `claudeTrustEdit` / `codexTrustEdit` / `geminiTrustEdit` 一份：只动信任那一个键；文件坏了放弃、绝不重建；已受信任一个字节都不写。
 *    落盘经 `writeFileAtomic`（独占临时名 + rename），沿用原文件的权限位、新建一律 0600。**永不抛**：播种失败最坏是这一轮退回「未受信任」，不许让席位起不来。
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { writeFileAtomic } from "./config.js";
import type { Logger } from "./log.js";
import type { SpawnPlan } from "./seat.js";

/** 这一次 spawn 的 CLI 会读哪份配置（纯函数，proc-smoke 直验）；不播 ⇒ null（见文件头）。`cmd` = Studio 请求的命令（裸名或绝对路径）。 */
export function trustTargetOf(cmd: string, plan: Pick<SpawnPlan, "env" | "user" | "unit">): { cli: "claude" | "codex" | "gemini"; file: string } | null {
  const name = basename(cmd);
  if ((name !== "claude" && name !== "codex" && name !== "gemini") || plan.unit) return null;
  const home = plan.user === null ? (plan.env["HOME"] ?? "").trim() : "";
  if (name === "gemini") {
    if (plan.env["GEMINI_CLI_TRUST_WORKSPACE"] === "true") return null;
    const explicit = (plan.env["GEMINI_CLI_TRUSTED_FOLDERS_PATH"] ?? "").trim();
    const geminiHome = (plan.env["GEMINI_CLI_HOME"] ?? "").trim();
    const file = explicit || (geminiHome ? join(geminiHome, ".gemini", "trustedFolders.json") : "");
    return file ? { cli: "gemini", file } : null;
  }
  if (name === "claude") {
    const dir = (plan.env["CLAUDE_CONFIG_DIR"] ?? "").trim();
    const file = dir ? join(dir, ".claude.json") : home ? join(home, ".claude.json") : null;
    return file ? { cli: "claude", file } : null;
  }
  const codexHome = (plan.env["CODEX_HOME"] ?? "").trim() || (home ? join(home, ".codex") : "");
  return codexHome ? { cli: "codex", file: join(codexHome, "config.toml") } : null;
}

/** CLI 口径的项目根：cwd 的真实路径往上第一个 `.git` 所在目录；一路找不到就是 cwd 本身。 */
export function trustRootOf(cwd: string): string {
  const start = realpathSync(cwd);
  for (let dir = start; ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return dir;
    if (dirname(dir) === dir) return start;
  }
}

/** 起引擎席之前播一次（幂等）。回播到了哪（不播 / 失败 ⇒ null；失败记一行 WARN）。 */
export function seedWorkspaceTrust(cmd: string, plan: Pick<SpawnPlan, "env" | "user" | "unit" | "cwd">, log: Logger): { root: string; file: string; changed: boolean } | null {
  const target = trustTargetOf(cmd, plan);
  if (!target || !plan.cwd) return null;
  try {
    const root = target.cli === "gemini" ? realpathSync(plan.cwd) : trustRootOf(plan.cwd);
    const exists = existsSync(target.file);
    const raw = exists ? readFileSync(target.file, "utf8") : null;
    const edit = target.cli === "claude" ? claudeTrustEdit(raw, root) : target.cli === "codex" ? codexTrustEdit(raw, root) : geminiTrustEdit(raw, root);
    if (edit === null) return { root, file: target.file, changed: false };
    if ("error" in edit) throw new Error(edit.error);
    if (!exists) mkdirSync(dirname(target.file), { recursive: true, mode: 0o700 });
    writeFileAtomic(target.file, edit.body, exists ? statSync(target.file).mode & 0o777 : 0o600);
    log.info("workspace trust seeded", { cli: target.cli, root, file: target.file });
    return { root, file: target.file, changed: true };
  } catch (err) {
    log.warn("workspace trust could not be seeded — the CLI may run untrusted in this directory", { cli: target.cli, file: target.file, err: err instanceof Error ? err.message : String(err) });
    return null;
  }
}

/**
 * headless 的 claude / codex 永远不会弹「信任这个目录吗」—— 没播种过的 (配置目录, git 根) 在 codex 下是 `sandbox: read-only`（引擎轮写不了文件），
 * 在 claude 下是仓内 `.claude/settings.local.json` 的 allow 清单被静默丢掉（真 CLI 实测：server scripts/workspace-trust-probe.mjs）。播种只在起 CLI 的机器上、
 * 接入端 spawn 那一刻（本文件 `seedWorkspaceTrust`），只经这两个纯函数改文本 —— 只动信任那一个键，其余逐字保留。
 * 返回 null = 已受信任（一个字节都不写）；`{ error }` = 文件坏了，放弃（绝不重建：`.claude.json` 里还装着凭据域）；`{ body }` = 要原子落盘的新全文。
 */
export function claudeTrustEdit(raw: string | null, root: string): { body: string } | { error: string } | null {
  let json: Record<string, unknown> = {};
  if (raw !== null) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { error: "credentials file is not parseable JSON — refusing to write" };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { error: "credentials file is not a JSON object — refusing to write" };
    json = parsed as Record<string, unknown>;
  }
  const rec = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
  const projects = rec(json["projects"]) ? json["projects"] : ((json["projects"] = {}) as Record<string, unknown>);
  const entry = rec(projects[root]) ? projects[root] : ((projects[root] = {}) as Record<string, unknown>);
  if (entry["hasTrustDialogAccepted"] === true) return null;
  entry["hasTrustDialogAccepted"] = true;
  // 缩进沿用原文件的形态（CLI 写的是缩进过的 JSON；别把人家的文件压成一行）
  const indent = raw === null || raw === "" || /^\{\s*\n/.test(raw) ? 2 : 0;
  return { body: `${JSON.stringify(json, null, indent)}\n` };
}

/** TOML 一行的**字符串值**（basic 或 literal）；取不到 ⇒ null。只按值判：行尾注释里的 "trusted" 不算数（grade #1 R4）。 */
function tomlStringValue(line: string, key: string): string | null {
  const m = new RegExp(`^\\s*${key}\\s*=\\s*(?:"((?:[^"\\\\]|\\\\.)*)"|'([^']*)')`).exec(line);
  if (!m) return null;
  return m[1] !== undefined ? m[1].replace(/\\(.)/g, "$1") : (m[2] ?? null);
}

/**
 * 这一行是不是 `[projects."<root>"]` 的表头（按解析出来的键判）：认不出来就会在末尾再追加一个同名表头 —— TOML 里重复表头是语法错，codex 直接起不来。
 * 认全等价写法：尾注释、单引号键、括号内与点号两侧的空白。
 */
function isTomlProjectHeader(line: string, root: string): boolean {
  const m = /^\s*\[\s*projects\s*\.\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')\s*\]\s*(?:#.*)?$/.exec(line);
  if (!m) return false;
  return (m[1] !== undefined ? m[1].replace(/\\(.)/g, "$1") : (m[2] ?? "")) === root;
}

/** codex：`[projects."<根>"] trust_level = "trusted"`，最小编辑（段在就只改 / 插那一行，不在才在末尾追加一段）。已受信任 ⇒ null。 */
export function codexTrustEdit(raw: string | null, root: string): { body: string } | null {
  const text = raw ?? "";
  const header = `[projects."${root.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"]`;
  const lines = text === "" ? [] : text.split("\n");
  const at = lines.findIndex((l) => isTomlProjectHeader(l, root));
  if (at < 0) return { body: `${text.replace(/\n*$/, "")}${text.trim() === "" ? "" : "\n"}\n${header}\ntrust_level = "trusted"\n` };
  let end = lines.length;
  for (let i = at + 1; i < lines.length; i += 1) {
    if (/^\s*\[/.test(lines[i]!)) {
      end = i;
      break;
    }
  }
  const tl = lines.slice(at + 1, end).findIndex((l) => /^\s*trust_level\s*=/.test(l));
  if (tl >= 0) {
    if (tomlStringValue(lines[at + 1 + tl]!, "trust_level") === "trusted") return null;
    lines[at + 1 + tl] = 'trust_level = "trusted"';
  } else {
    lines.splice(at + 1, 0, 'trust_level = "trusted"');
  }
  return { body: lines.join("\n") };
}

/**
 * gemini：`trustedFolders.json` 是一张 `{ "<目录>": "TRUST_FOLDER" | "TRUST_PARENT" | "DO_NOT_TRUST" }` 的平表（chunk-CP2ZRJOD.js `loadTrustedFolders`）。
 * 只动 `dir` 这一个键、定成 `TRUST_FOLDER`，其余逐字保留。已受信任（这个键是 `TRUST_FOLDER`，或 `TRUST_PARENT` —— 连父目录一起信任，比要写的更宽，不收窄）⇒ null；
 * 不是 JSON 对象（含带注释的写法）⇒ 放弃、绝不重建。
 */
export function geminiTrustEdit(raw: string | null, dir: string): { body: string } | { error: string } | null {
  let json: Record<string, unknown> = {};
  if (raw !== null && raw.trim() !== "") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { error: "trusted folders file is not parseable JSON — refusing to write" };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { error: "trusted folders file is not a JSON object — refusing to write" };
    json = parsed as Record<string, unknown>;
  }
  if (json[dir] === "TRUST_FOLDER" || json[dir] === "TRUST_PARENT") return null;
  json[dir] = "TRUST_FOLDER";
  return { body: `${JSON.stringify(json, null, 2)}\n` };
}
