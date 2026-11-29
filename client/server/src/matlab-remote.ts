/**
 * matlab-remote — 租户侧 MATLAB 主机连接的**运行时配置**（Meng 2026-08-28 拍板）。
 *
 * 为什么不在开通时预配：MATLAB 没有 Linux/arm64 版本，而租户机标准机型是 t4g（Graviton），
 * 本机永远装不了；cloak 那套「开通即起容器 + env 指回环」对 MATLAB 不成立。所以改成
 * **使用时配置**：席位 AI 在用户要用 MATLAB 时问到 x86 主机的 ssh 连法（matlab-connect skill
 * 定操作程序），经 `genkiai-matlab` CLI → `/internal/matlab/*` 写进本文件管理的租户文件；
 * 下一次 spawn 的 mcp-config 就带上 matlab 那条 server。
 *
 * **按单元存**（第二轮安全检测 A7-1）：uid 隔离开着时每个单元（项目 `gk-p-<n>`）一份
 * `<dataDir>/matlab-remote/units/<单元>.json`，只有该单元的席位读得到 —— 一个项目的席位写的连接
 * 不会进别的项目的 mcp-config。ssh 免密钥本来就生成在单元自己的家目录里（matlab-connect 第 2 步），
 * 别的单元拿着这份配置也连不上。没有单元（隔离关着的母舰 / 开发态：席位同一个 uid，项目之间本来没有边界；
 * 或主项目）⇒ `<dataDir>/matlab-remote.json` 一份；有单元的席位不读它。
 *
 * 优先级：母舰的 `matlabRemote`（主仓 config.json / STUDIO_MATLAB_* env，进程启动时装配）
 * **压过**租户文件 —— 两条来源并存时以宿主配置为准，母舰行为零变化（它从不写租户文件）。
 *
 * 校验口径与 config.ts 相同：target/root 缺一 → 整条不算配置（没配好不该让 CLI 会话
 * 起不来）；bin 缺省 `matlab-mcp-server`（交远端 PATH 解析，skill 会尽量探出绝对路径写入）。
 * target 只放行 ssh 目标字符系（且不得以 `-` 开头）—— 它进的是本机 ssh 的 argv，
 * 放开任意串等于让配置写入方注入 ssh 选项。本机执行的命令固定是 `ssh`：租户文件不收 `ssh_cmd`
 *（那一格只给宿主配置与冒烟换伪 ssh），否则写入方等于在之后每一次 spawn 里执行任意命令。
 * bin / root / 两个 mode 进的是远端 shell（逐个 shellQuote），这里再按字符系 / 枚举收紧。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { UNIT_NAME_RE } from "@genkiai-studio/shared/agent-protocol";
import { createLogger } from "./log.js";
import type { MatlabRemoteConfig, StudioConfig } from "./config.js";

const log = createLogger("matlab-remote");

/** 按单元存的那一层目录（`<单元>.json`）。 */
function unitsDir(dataDir: string): string {
  return resolve(dataDir, "matlab-remote", "units");
}

/** 租户 MATLAB 连接配置的唯一落点：单元 ⇒ 该单元一份；null（没有单元）⇒ 全实例一份。单元名不合形 ⇒ 抛（不拼进路径）。 */
export function tenantMatlabRemotePath(dataDir: string, unit: string | null): string {
  if (unit === null) return resolve(dataDir, "matlab-remote.json");
  if (!UNIT_NAME_RE.test(unit)) throw new Error(`bad unit name ${JSON.stringify(unit)}`);
  return resolve(unitsDir(dataDir), `${unit}.json`);
}

/** ssh 目标（`user@host` / `host` / ssh alias）：拒空白、拒 shell 语法、拒选项注入（`-` 开头）。 */
const TARGET_RE = /^[A-Za-z0-9][A-Za-z0-9._@:%-]*$/;
/** 远端 matlab-mcp-server：命令名或绝对路径，拒空白与 shell 语法、拒 `-` 开头。 */
const BIN_RE = /^[A-Za-z0-9_./+][A-Za-z0-9_./+-]*$/;
/** MATLAB 根：绝对路径，允许空格（`/Applications/MATLAB R2026a.app`），拒控制字符。 */
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const SESSION_MODES = new Set(["auto", "existing", "new"]);
const DISPLAY_MODES = new Set(["nodesktop", "desktop"]);

type SaveResult = { ok: true; remote: MatlabRemoteConfig } | { ok: false; error: string };

function normalize(raw: Record<string, unknown>): SaveResult {
  const s = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const target = s(raw["target"]);
  const root = s(raw["matlab_root"]);
  if (!target) return { ok: false, error: "target is required (e.g. genkiai@203.0.113.7)" };
  if (!TARGET_RE.test(target)) return { ok: false, error: `bad target "${target}" — must be an ssh destination like user@host (no spaces/options)` };
  if (!root) return { ok: false, error: "matlab_root is required (e.g. /Applications/MATLAB_R2026a.app or /usr/local/MATLAB/R2026a)" };
  if (!root.startsWith("/") || CONTROL_RE.test(root)) return { ok: false, error: `matlab_root must be an absolute path on the MATLAB host, got ${JSON.stringify(root)}` };
  // 旧文件写过 `"ssh_cmd": "ssh"`，这一个值照收；别的值一律拒（见文件头）
  const sshCmd = s(raw["ssh_cmd"]);
  if (sshCmd && sshCmd !== "ssh") return { ok: false, error: "ssh_cmd is not accepted; the local command is always ssh" };
  const bin = s(raw["bin"]) || "matlab-mcp-server";
  if (!BIN_RE.test(bin)) return { ok: false, error: `bad bin ${JSON.stringify(bin)} — must be a command name or absolute path (no spaces or shell syntax)` };
  const sessionMode = s(raw["session_mode"]) || "auto";
  if (!SESSION_MODES.has(sessionMode)) return { ok: false, error: `bad session_mode ${JSON.stringify(sessionMode)} — one of auto / existing / new` };
  const displayMode = s(raw["display_mode"]) || "nodesktop";
  if (!DISPLAY_MODES.has(displayMode)) return { ok: false, error: `bad display_mode ${JSON.stringify(displayMode)} — one of nodesktop / desktop` };
  return { ok: true, remote: { target, sshCmd: "ssh", bin, root, sessionMode, displayMode } };
}

/** 读租户文件；不存在/损坏/缺必填 → null（且损坏会留一行 warn，不拖垮 spawn）。 */
export function loadTenantMatlabRemote(dataDir: string, unit: string | null): MatlabRemoteConfig | null {
  const p = tenantMatlabRemotePath(dataDir, unit);
  if (!existsSync(p)) return null;
  try {
    const raw = JSON.parse(readFileSync(p, "utf-8")) as Record<string, unknown>;
    const r = normalize(raw);
    if (!r.ok) {
      log.warn("tenant matlab-remote.json invalid; matlab server not injected", { path: p, error: r.error });
      return null;
    }
    return r.remote;
  } catch (err) {
    log.warn("tenant matlab-remote.json unreadable; matlab server not injected", { path: p, err: String(err) });
    return null;
  }
}

/** 校验 + 原子写入（tmp + rename，防半截 JSON）。 */
export function saveTenantMatlabRemote(dataDir: string, unit: string | null, raw: Record<string, unknown>): SaveResult {
  const r = normalize(raw);
  if (!r.ok) return r;
  const p = tenantMatlabRemotePath(dataDir, unit);
  mkdirSync(dirname(p), { recursive: true });
  const tmp = `${p}.tmp`;
  const m = r.remote;
  writeFileSync(tmp, JSON.stringify({ target: m.target, bin: m.bin, matlab_root: m.root, session_mode: m.sessionMode, display_mode: m.displayMode }, null, 2));
  renameSync(tmp, p);
  return r;
}

/** 移除租户配置；返回是否原本存在。 */
export function clearTenantMatlabRemote(dataDir: string, unit: string | null): boolean {
  const p = tenantMatlabRemotePath(dataDir, unit);
  if (!existsSync(p)) return false;
  rmSync(p);
  return true;
}

/**
 * **matlab 配置的唯一读取口**（mcp-config / status 端点共用）：宿主配置（env / 主仓 config.json）优先，
 * 其次这个单元的租户文件（`unit` 与 mcp-config 的同一个：`unitScopeOf(房间)`）。
 */
export function resolveMatlabRemote(cfg: Pick<StudioConfig, "dataDir" | "matlabRemote">, unit: string | null): MatlabRemoteConfig | null {
  return cfg.matlabRemote ?? loadTenantMatlabRemote(cfg.dataDir, unit);
}

/**
 * Library 面板的在场判据（面板是全实例一份）：宿主配置在，或任一单元 / 全实例文件配好了。
 * 只决定 matlab 条目进不进目录；每只席位真拿到的连接仍按自己的单元解析（`resolveMatlabRemote`）。
 */
export function anyMatlabRemoteConfigured(cfg: Pick<StudioConfig, "dataDir" | "matlabRemote">): boolean {
  if (cfg.matlabRemote || loadTenantMatlabRemote(cfg.dataDir, null)) return true;
  let names: string[] = [];
  try {
    names = readdirSync(unitsDir(cfg.dataDir));
  } catch {
    return false;
  }
  return names.some((n) => n.endsWith(".json") && UNIT_NAME_RE.test(n.slice(0, -5)) && loadTenantMatlabRemote(cfg.dataDir, n.slice(0, -5)) !== null);
}

/** status 端点的可读摘要（target 是连接地址不是秘密，如实展示便于排错）。 */
export function matlabRemoteStatus(cfg: Pick<StudioConfig, "dataDir" | "matlabRemote">, unit: string | null): Record<string, unknown> {
  const resolved = resolveMatlabRemote(cfg, unit);
  const source = cfg.matlabRemote ? "host-config" : resolved ? "tenant-file" : null;
  return resolved
    ? { configured: true, source, target: resolved.target, bin: resolved.bin, matlab_root: resolved.root }
    : { configured: false, source: null };
}
