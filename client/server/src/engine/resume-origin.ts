/**
 * T295 · resume id 的来处：哪个家目录（模型账号）记下的、最近一次确认还活着是什么时候。
 *
 * CLI 的 transcript 落在席位的家目录里（claude `CLAUDE_CONFIG_DIR/projects/…`，codex `CODEX_HOME/sessions/…`，gemini `<账号家目录>/.gemini/antigravity-cli/conversations/…`）。宿主身份的席位，
 * 接入端按 spawn 帧里的账号引用（`tag.account`；没给 ⇒ 它此刻的活跃账号；给了但注册表里已没有 ⇒ 拒起）定家目录（client/agent/src/account.ts `claudeSeatEnv`）；单元身份的席位钉在 `units/<user>/…`，
 * 不随账号变（client/agent/src/seat.ts）。所以 id 要与记下它的账号一起存：切号后拿 A 账号目录里记下的 id 去 B 账号目录
 * `--resume` 必败（CLI 起来 1–2 s 就报 No conversation found），这一跳起流前就能认出来、不必撞上再自愈；
 * 真撞上了（不是切号造成的），失败行也要答得出是哪个账号的 id、多久没用。
 *
 * 账号只取一次（review #1）：建流时 `pinSeatAccount`（cli-credentials.ts）取一份，续接判定、spawn 的 `tag.account`（session 的 `seatAccount`）、
 * 来处与失败行的 accountId 都用这一份 —— 判定与进程不会落在两个账号上。接回的流（Studio 重启后）的家从席位账里读回（建流时记进账的 `home`，
 * project-session.ts `openJournal` / `adoptEngine`）；账上没有（这次改动之前开的账）⇒ 接回的流报的新 id 不记来处，下次起流按「没有来处」处理。
 *
 * 来处存在 id 键旁边的兄弟键里（项目席 `cli-session-origin:<provider>:<projectId>`，staff 席 `staff.session-origin.<staffId>`；
 * 对话席的 id 只在内存里，来处跟着它的流状态走）。兄弟键里记着 id 本身：与 id 键对不上（id 被清 / 换了）就作废，
 * 所以清 id 的各处不必一一同步清它。账号 null 的来处是真的没有账号（没登记账号 ⇒ 席位用默认家目录），不是「不知道」。
 *
 * 没有来处的 id（这次改动之前存下的；旧账接回的流报的）起流前补一次（`recoverResumeOrigin`）：问接入端 transcript 落在哪个账号目录、
 * 最后写入是什么时候，补上的来处落回兄弟键，之后的判定与失败行照常用它。补不上 ⇒ 不续（2026-10-08 Ethan「补不上就不续」）：
 * 起新会话（项目席另有聊天历史回放），打一行 INFO `resume skipped: origin unknown`（带 `reason`，见 `OriginUnknownReason`）。所以每一条 resume 失败行
 * 都答得出 id 是哪个账号的、多久没用；代价是租户里单元席位 / 旧接入端上这次改动之前的会话各丢一次上下文（之后的新 id 都有来处）。
 */
import { ACCOUNT_SESSION_ID_RE, accountSessionLocationOf } from "@genkiai-studio/shared/agent-protocol";
import type { CliAccountProvider } from "@genkiai-studio/shared/types";
import { accountAgent, accountRequest, providerUnavailable, type SeatAccountPin } from "../cli-credentials.js";
import { spawnsAsUnit } from "../units/identity.js";
import type { TenantCtx } from "./tenant-env.js";

/** 这只席位 spawn 时落进哪个家：账号（没有镜像 ⇒ null）+ 是不是单元身份（家目录不随账号变）。 */
export type ResumeHome = { account: string | null; unit: boolean };

export type ResumeOrigin = ResumeHome & {
  /** 这份来处属于哪个 id。 */
  id: string;
  /** 最近一次确认这个 id 还活着（记下 / 一轮跑完）的时刻。 */
  savedAt: number;
};

/** 引擎 → 它的家目录跟哪个模型账号走：codex 走 codex 账号，gemini 走 gemini 账号；claude 与自建端点（同一个 claude 二进制，exec.ts `seatAccountFor`）走 claude 账号。 */
export function accountProviderOf(engine: string): CliAccountProvider {
  return engine === "codex" ? "codex" : engine === "gemini" ? "gemini" : "claude";
}

/** 这只流的家：账号取自建流时那一次选择（`pinSeatAccount`），不另读镜像。 */
export function resumeHomeOf(pin: SeatAccountPin, ctx: TenantCtx): ResumeHome {
  return { account: pin.id, unit: spawnsAsUnit(ctx) };
}

/** 席位账里记的家（`openJournal` 写进 tag 的 `home`）：形状不对 / 没有 ⇒ null（这次改动之前开的账）。 */
export function resumeHomeFromTag(v: unknown): ResumeHome | null {
  if (!v || typeof v !== "object") return null;
  const o = v as { account?: unknown; unit?: unknown };
  if (o.account !== null && typeof o.account !== "string") return null;
  if (typeof o.unit !== "boolean") return null;
  return { account: o.account, unit: o.unit };
}

export function encodeResumeOrigin(id: string, home: ResumeHome, savedAt: number = Date.now()): string {
  return JSON.stringify({ id, account: home.account, unit: home.unit, savedAt });
}

/** 读兄弟键：坏值 / 与 `id` 对不上 ⇒ null（当作没有来处）。 */
export function readResumeOrigin(raw: string | null | undefined, id: string): ResumeOrigin | null {
  if (!raw) return null;
  try {
    const o = JSON.parse(raw) as Partial<ResumeOrigin> | null;
    if (!o || o.id !== id || typeof o.savedAt !== "number") return null;
    return { id, account: typeof o.account === "string" ? o.account : null, unit: o.unit === true, savedAt: o.savedAt };
  } catch {
    return null;
  }
}

/** 起流前问接入端的时限：只 stat 账号目录，几百个文件以内；超时 / 出错 ⇒ 补不上（不为补来处卡住起流）。 */
const LOCATE_TIMEOUT_MS = 3_000;

/** 补不上来处的原因（INFO `resume skipped: origin unknown` 的 `reason`）。 */
export type OriginUnknownReason =
  | "unit_home" // 这次要起的家是单元身份：transcript 在单元自己 0700 的家目录里，接入端看不到
  | "unrecognized_id" // id 不是 CLI 会话 id 的形状，不拿去问
  | "agent_unsupported" // 接入端没声明 `account.locate-session`（旧接入端），或 gemini 的来处而接入端不管 Gemini 账号
  | "locate_failed" // 问不了（接入端没连上）/ 问了出错 / 超时
  | "transcript_not_found"; // 哪个账号目录里都没有这个 id 的 transcript

export type RecoveredOrigin = { origin: ResumeOrigin; reason?: undefined } | { origin: null; reason: OriginUnknownReason };

/**
 * 补来处：手里已有来处 ⇒ 原样回；这次要起的家是单元身份 ⇒ 不问（接入端看不到单元的家目录）；否则问接入端 `account.locate-session`，
 * 找到 ⇒ `{account: 那个账号, unit: false, savedAt: transcript 最后写入}`。补不上 ⇒ `origin: null` + 原因，调用方据此不续。
 */
export async function recoverResumeOrigin(provider: CliAccountProvider, id: string, ctx: TenantCtx, known: ResumeOrigin | null): Promise<RecoveredOrigin> {
  if (known) return { origin: known };
  if (spawnsAsUnit(ctx)) return { origin: null, reason: "unit_home" };
  if (!ACCOUNT_SESSION_ID_RE.test(id)) return { origin: null, reason: "unrecognized_id" };
  try {
    // 旧接入端不认这一帧（不声明能力）：它整帧丢、不回，问了只会等满时限 ⇒ 不问
    if (!accountAgent().info.capabilities.includes("account.locate-session") || providerUnavailable(provider)) return { origin: null, reason: "agent_unsupported" };
    const at = accountSessionLocationOf(await accountRequest("account.locate-session", { provider, sessionId: id }, LOCATE_TIMEOUT_MS));
    return at ? { origin: { id, account: at.accountId, unit: false, savedAt: at.savedAt } } : { origin: null, reason: "transcript_not_found" };
  } catch {
    return { origin: null, reason: "locate_failed" };
  }
}

/** 起流前的判定：两边都按账号定家目录、两个账号都已知且不同 ⇒ transcript 不在这次要起的家里，不传 `--resume`。
 *  单元身份（任一边）不跳：它的家目录不随账号变，切号不影响续接。 */
export function accountSwitched(origin: ResumeOrigin | null, home: ResumeHome): origin is ResumeOrigin & { account: string } {
  return !!origin && !origin.unit && !home.unit && !!origin.account && !!home.account && origin.account !== home.account;
}

/** 三条 resume 自愈 WARN 与 spawn / 收尾行共用的归因字段：id 是哪个账号记下的、本次是哪个账号在续、这个 id 多久没确认过。
 *  补不上来处的 id 不续（见上），所以续接的那一只手里总有来处；账号 null = 那个家本来就没有账号。 */
export function resumeAttribution(origin: ResumeOrigin | null, home: ResumeHome | null, now: number = Date.now()): { resumeAccountId: string | null; accountId: string | null; resumeAgeMs: number | null } {
  return { resumeAccountId: origin?.account ?? null, accountId: home?.account ?? null, resumeAgeMs: origin ? Math.max(0, now - origin.savedAt) : null };
}
