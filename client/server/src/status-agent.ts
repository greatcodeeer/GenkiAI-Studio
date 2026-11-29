/**
 * 3-7 · 工作机诊断接口（web 的 Setting 页 2026-10-14 起不再画这一块，接口仍在、smoke:diag 守着）：`GET /api/status/agent`（接入端版本、链路状态与起始时刻、机器 id、根的摘要、会话清单）与
 * `POST /api/status/agent/tail`（经接入端拉工作机上的日志尾巴：某个会话的 stderr / 用量日志）。两条路由都只给 owner（http.ts 的
 * `requireOwner`，与 Restart services 同一道闸，C9）。
 *
 * 接入端送来的一切是不可信输入（C12，威胁模型 S23）：
 * - 请求只说**名字**（会话 `ch` 或日志名），判据与接入端同一份（`diagTailCall`）；路径只在工作机上解析，协议里没有。
 * - hello 已过形状校验；这里再逐字段收、截长（`clip`）、限条数（`SESSIONS_MAX`）；接入端给的错误文本同样截长。
 * - 尾巴按 base64 收、`diagTailOf` 量解码后的字节（> `DIAG_TAIL_MAX_BYTES` ⇒ 坏回执，E2BIG 那一类），解成文本原样交给 owner：交给页面的永远是
 *   JSON 里的字符串，页面按文本渲染、不当 HTML。日志内容不进 Studio 自己的日志（只记大小）。
 * - **不过 redactSecrets**：owner-only 的 API 视图本来就许带原文（redact.ts 文件头），而它对长行是平方级的（SENSITIVE_KV 的回溯：单行 32 KB
 *   ≈ 1 s，1 MiB ≈ 十几分钟）—— 把租户写的、无界的一行交给它，就是让工作机一句日志卡死整个控制面进程（S5）。
 */
import { HOST_ROOT_NAMES, PROC_CMD_MAX, DIAG_TAIL_DEFAULT_BYTES, diagTailCall, diagTailOf, type MachineId, type ProcSession } from "@genkiai-studio/shared/agent-protocol";
import type { AgentLinkInfo, AgentLogTail, AgentSessionRow, AgentStatusView } from "@genkiai-studio/shared/types";
import { currentWorkAgent, machineState, workMachine, type MachineState } from "./agent-client/boot.js";
import type { AgentLinkHost } from "./agent-client/link-host.js";
import { procSessionsOf } from "./agent-client/reconcile.js";
import { agentUpdateView } from "./agent-update.js";
import { createLogger } from "./log.js";

const log = createLogger("status-agent");

/** 页面上最多列多少个会话（清单里多出来的只报总数）。 */
const SESSIONS_MAX = 200;
/** 接入端给的短串（版本、主机名、归属、错误文本）进页面前的长度上限。 */
const SHORT_MAX = 300;
/** 问清单 / 拉尾巴的时限：Status 页不许被一台慢机器挂住。 */
const REQUEST_TIMEOUT_MS = 10_000;

function clip(v: unknown, max = SHORT_MAX): string | null {
  return typeof v === "string" && v ? v.slice(0, max) : null;
}

function sessionRow(s: ProcSession): AgentSessionRow {
  return {
    ch: s.ch,
    status: s.status,
    cmd: clip(s.cmd, PROC_CMD_MAX) ?? "",
    startedAt: s.startedAt,
    kind: clip(s.tag["kind"], 40),
    projectId: clip(s.tag["projectId"], 128),
    stderrBytes: s.out["2"],
  };
}

function errCode(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Z0-9_]{1,32}$/.test(code) ? code : "EIO";
}

/**
 * 链路状态只读 3-1 的 `machineState`（「工作机不可用」的那一个事实：up 的 sinceMs = 这条链路 hello 的时刻，reconnecting / lost 的 = 断开的时刻，
 * `neverConnected` 时是开机的时刻）；冒烟可以换一个同形的来源。没有活链路时的机器 id = 这个 Space 配的工作机（接入端面的 `workMachine()`，配置只在那里读）。
 */
/** 3-2 · 工作机链路状态的读数（`GET /api/status/agent` 的 `link` 与 hub 推给客户端的 `agentLink` 帧同一份）：机器 id + `machineState` 的三态。 */
export function agentLinkInfo(stateOf: (machine: MachineId) => MachineState = machineState): { machineId: MachineId; link: AgentLinkInfo } {
  const machineId = currentWorkAgent()?.machineId ?? workMachine();
  const st = stateOf(machineId);
  return { machineId, link: { state: st.state, since: st.sinceMs > 0 ? st.sinceMs : null, neverConnected: st.neverConnected } };
}

export async function agentStatus(stateOf: (machine: MachineId) => MachineState = machineState): Promise<AgentStatusView> {
  const link = currentWorkAgent();
  const view: AgentStatusView = {
    ...agentLinkInfo(stateOf),
    update: agentUpdateView(), // 4-4 · 接入端包与这份发布的对照（agent-update.ts 一处判）
    agent: null,
    roots: [],
    sessions: null,
    sessionsTotal: 0,
    sessionsError: link ? null : "EUNREACHABLE",
  };
  if (!link) return view;
  const { info } = link;
  view.agent = {
    version: clip(info.version, 64) ?? "?",
    sha: clip(info.sha, 40),
    dirty: info.dirty,
    via: info.via,
    hostname: clip(info.host.hostname, 255) ?? "?",
    arch: clip(info.host.arch, 32) ?? "?",
  };
  // 根：只列认得的种类，值已是 parseFrame 验过的规整绝对路径（≤ 4096）
  const roots = link.roots;
  view.roots = HOST_ROOT_NAMES.filter((name) => roots[name]).map((name) => ({ name, machinePath: roots[name]! }));
  try {
    const listed = procSessionsOf(await link.request("proc.list", {}, REQUEST_TIMEOUT_MS), link.machineId);
    view.sessions = listed.slice(0, SESSIONS_MAX).map(sessionRow);
    view.sessionsTotal = listed.length;
  } catch (err) {
    view.sessionsError = errCode(err);
  }
  return view;
}

/** 接入端的拉取接口在 Studio 这一侧用到的那几样（冒烟换成说谎的接入端，验这一侧的收件判据）。 */
export type TailLink = Pick<AgentLinkHost, "request" | "noteBadReply" | "machineId">;

export type TailOutcome = { ok: true; tail: AgentLogTail } | { ok: false; status: number; code: string; message: string };

/** 接入端拒的码 → HTTP：名字不认得 404、请求不合 400；其余（没连着 / 超时 / 坏回执）一律 409，原因在 `code`。
 *  不答 5xx：这条路由经 Cloudflare 暴露，CF 会把 5xx 的正文整个换掉，`code` 与 `message` 就到不了页面（http.ts `businessResult` 的注释）。 */
const TAIL_STATUS: Readonly<Record<string, number>> = { ENOENT: 404, EINVAL: 400 };

/** 浏览器的请求体 `{ what, ch?, bytes? }` → 经接入端拉一段尾巴。 */
export async function pullAgentLogTail(body: unknown, link: TailLink | null = currentWorkAgent()): Promise<TailOutcome> {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const check = diagTailCall(b["what"], b["ch"] ?? null, b["bytes"] ?? DIAG_TAIL_DEFAULT_BYTES);
  if ("code" in check) return { ok: false, status: 400, code: check.code, message: check.message };
  const fail = (code: string, message: string): TailOutcome => ({ ok: false, status: TAIL_STATUS[code] ?? 409, code, message });
  if (!link) return fail("EUNREACHABLE", "the work machine is not connected");
  let reply: Record<string, unknown>;
  try {
    reply = await link.request("diag.tail", { ...check.call }, REQUEST_TIMEOUT_MS);
  } catch (err) {
    return fail(errCode(err), clip(err instanceof Error ? err.message : String(err)) ?? "diagnostics failed");
  }
  const tail = diagTailOf(reply);
  if (!tail) {
    link.noteBadReply("diag.tail", "malformed or larger than DIAG_TAIL_MAX_BYTES");
    return fail("EBADFRAME", "the agent sent a malformed or oversized tail");
  }
  const raw = Buffer.from(tail.data, "base64");
  log.info("work-machine log tail pulled", { machineId: link.machineId, what: check.call.what, bytes: raw.length, size: tail.size });
  return { ok: true, tail: { what: check.call.what, ch: check.call.ch, text: raw.toString("utf8"), bytes: raw.length, size: tail.size, truncated: tail.truncated } };
}
