/**
 * elevenlabs-key — Space 级 ElevenLabs API key 的**运行时配置**（Ethan 2026-10-21：ElevenLabs 官方 MCP 做成内置，
 * 每个 Space 都在 Library → MCP 目录里，各自填自己的 key；使用时由席位问人拿 key）。
 *
 * 形态与 matlab-remote.ts 同源：席位 AI 按 `skills/elevenlabs` 的操作程序问到 key，经 `genkiai-elevenlabs set` →
 * `/internal/elevenlabs/*` 写进本文件管理的一份 JSON；下一次 spawn 的 mcp-config 就带 `elevenlabs` 那条 server
 * （engine/mcp-config.ts，command = 接入端包里的启动器 `bin/genkiai-elevenlabs-mcp.mjs`，env 只带 key）。
 *
 * **一个 Space 一份**（不按单元）：key 是这个 Space 的账号凭据，Space 里的每个项目都用同一把 —— 与自定义 MCP 条目的 env
 * 同一边界（Library 是全 Space 的）。落点 `<dataDir>/elevenlabs-key.json`，文件 0600：dataDir 归平台进程，席位本来就进不来；
 * key 进席位只经 mcp-config（seat-files.ts：单元 0600 / 固定席位用户时与自定义 MCP 的 env 同一份可读面）。
 *
 * 校验只看字符系：上游 key 形如 `sk_` + 48 位十六进制，但形状不是契约，只拒空白、控制字符与超长（它进的是子进程 env，
 * 不进任何 shell）。真伪由席位侧 CLI 在 set 之前经 ElevenLabs 的订阅接口核一次（控制面自己不出网：C8 / C11）。
 * 日志、status 回包里永远只给掩码尾号，不给 key 本体；读文件失败只记错误类别（JSON 解析错误的 message 会带输入片段）。
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createLogger } from "./log.js";
import type { SeatToolPaths } from "./agent-client/machine-path.js";

const log = createLogger("elevenlabs-key");

/** Library / mcp-config 里这条内置 server 的 slug。 */
export const ELEVENLABS_MCP_SLUG = "elevenlabs";
/** 接入端包 `bin/` 里的启动器文件名（它钉 elevenlabs-mcp 的版本与 Python，见 agent/bin/genkiai-elevenlabs-mcp.mjs）。 */
export const ELEVENLABS_MCP_LAUNCHER = "genkiai-elevenlabs-mcp.mjs";

/** Space 级 key 的唯一落点。 */
export function elevenLabsKeyPath(dataDir: string): string {
  return resolve(dataDir, "elevenlabs-key.json");
}

const KEY_RE = /^[A-Za-z0-9_-]{16,256}$/;

type Normalized = { ok: true; key: string } | { ok: false; error: string };

function normalizeKey(raw: unknown): Normalized {
  const key = typeof raw === "string" ? raw.trim() : "";
  if (!key) return { ok: false, error: "api_key is required" };
  if (!KEY_RE.test(key)) {
    return { ok: false, error: "api_key must be 16–256 characters of letters, digits, '_' or '-' (no spaces) — copy it from elevenlabs.io → Developers → API Keys" };
  }
  return { ok: true, key };
}

/** 读 Space 的 key；不存在 / 损坏 / 不合形 → null（损坏留一行 warn，不拖垮 spawn）。 */
export function loadElevenLabsKey(dataDir: string): string | null {
  const p = elevenLabsKeyPath(dataDir);
  if (!existsSync(p)) return null;
  try {
    const raw = JSON.parse(readFileSync(p, "utf-8")) as Record<string, unknown>;
    const r = normalizeKey(raw["api_key"]);
    if (!r.ok) {
      log.warn("elevenlabs-key.json invalid; elevenlabs server not injected", { path: p, error: r.error });
      return null;
    }
    return r.key;
  } catch (err) {
    // 只记错误类别，不记 message：JSON 的 SyntaxError 会把输入片段抄进 message，文件里的 key 字节就进了日志（review @ 98da75e9 #2）
    const code = typeof (err as { code?: unknown })?.code === "string" ? (err as { code: string }).code : err instanceof Error ? err.name : "unknown";
    log.warn("elevenlabs-key.json unreadable; elevenlabs server not injected", { path: p, reason: code });
    return null;
  }
}

/** 校验 + 原子写入（tmp + rename，0600 从 tmp 起就生效，防半截 JSON 与宽权限窗口）。 */
export function saveElevenLabsKey(dataDir: string, raw: unknown): { ok: true } | { ok: false; error: string } {
  const r = normalizeKey(raw);
  if (!r.ok) return r;
  const p = elevenLabsKeyPath(dataDir);
  mkdirSync(dirname(p), { recursive: true });
  const tmp = `${p}.tmp`;
  writeFileSync(tmp, JSON.stringify({ api_key: r.key }, null, 2), { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, p);
  return { ok: true };
}

/** 移除 Space 的 key；返回是否原本存在。 */
export function clearElevenLabsKey(dataDir: string): boolean {
  const p = elevenLabsKeyPath(dataDir);
  if (!existsSync(p)) return false;
  rmSync(p);
  return true;
}

/** Library 目录的生效判据与 mcp-config 的注入判据（同一口径：读得出合形的 key）。 */
export function elevenLabsConfigured(dataDir: string): boolean {
  return loadElevenLabsKey(dataDir) !== null;
}

/** status 端点 / 日志用的可读摘要：只有掩码尾号。 */
export function elevenLabsKeyStatus(dataDir: string): { configured: boolean; hint: string | null } {
  const key = loadElevenLabsKey(dataDir);
  return key ? { configured: true, hint: `••••${key.slice(-4)}` } : { configured: false, hint: null };
}

/**
 * mcp-config 里这条 server 的**唯一构造处**：`<node> --disable-sigusr1 <包>/bin/genkiai-elevenlabs-mcp.mjs`，env 只带 key。
 * node 与 bin/ 都是席位所在机器上接入端包的路径（seatToolPaths），与 genkiai-ask-user 那条同一来源。
 * `--disable-sigusr1` 与 askUserEntry 同理：这只进程的 env 里有 key，不给同 uid 的辅助进程留 inspector 入口。
 */
export function buildElevenLabsMcpEntry(key: string, tools: Pick<SeatToolPaths, "node" | "binDir">): { command: string; args: string[]; env: Record<string, string> } {
  const launcher = tools.binDir === "/" ? `/${ELEVENLABS_MCP_LAUNCHER}` : `${tools.binDir}/${ELEVENLABS_MCP_LAUNCHER}`;
  return { command: tools.node, args: ["--disable-sigusr1", launcher], env: { ELEVENLABS_API_KEY: key } };
}
