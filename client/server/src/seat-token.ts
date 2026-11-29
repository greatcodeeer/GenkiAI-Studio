/**
 * 席位会话 token（大纲 2-1，PROTOCOL §4.3「认证两层」、威胁模型 S3 / S14）—— 铸、验、作废，只做这一件事。
 *
 * 为什么要它：从前 `/internal/*` 的准入只有「回环或内部 socket」（`isInternalPeer`），拆分形态下席位的回调全部经接入端的 cb 桥进来，
 * 在 Studio 眼里每一个都是「内部 socket 上的连接」—— 连接只证明「这是那台机器」，证明不了「这是哪个项目的会话」。
 * 项目甲的席位拿着自己的 turnKey 去调项目乙的 `/internal/*`，挡它的只剩各处理者自己查的 nonce（有的路由根本不查）。
 * token 把「哪个项目」钉进一枚 Studio 签的凭据里：
 *   - 形状 `v1.<载荷 base64url>.<HMAC-SHA256(key, "v1.<载荷>") base64url>`，载荷 `{m: 机器, p: 项目 id | staff:<id>, ch: 会话, iat, exp}`；
 *   - key 落盘（`<dataDir>/seat-token.key`，0600）：Studio 重启后接回的引擎席（E3）手里那枚照旧验得过；
 *   - **作废按会话**：token 只在「Studio 认为这个会话还活着」时有效 —— 本进程铸的，会话句柄 close 时摘掉（exec.ts 的退出钩子）；
 *     上一个 Studio 进程铸的，只认接入端 hello 里报的还在跑的会话（链路每次起来都整份换掉），对账判为无主收掉的当场摘（reconcile.ts `sweep`）。用正向的活表而不是作废表：
 *     作废表要留到 exp（30 天）才能删，每个 spawn 一条，内存无界；活表的大小就是在跑的会话数。
 *   - exp 是兜底（30 天）：真正的上限是会话退出。长活的引擎 / 对话席跨轮不换进程，exp 不能短过它们的寿命。
 * 接入端没有 key、验不了签（S12：平台密钥不出控制面），它只按形状读 `ch` 当提示（shared `seatTokenClaimsUnverified`）。
 */
import { join } from "node:path";
import { SEAT_TOKEN_ENV, SEAT_TOKEN_RE, seatTokenClaimsUnverified, workloadUnitOf, type ChannelId, type MachineId, type SeatTokenClaims } from "@genkiai-studio/shared/agent-protocol";
import { keyedSignature, keyedSignatureValid, loadOrCreateKeyFile } from "./key-file.js";
import { VAULT_FILES } from "./vault.js";

/** token 的兜底寿命：长过任何一只席位进程可能活的时间；真正的作废点是会话退出。 */
export const SEAT_TOKEN_TTL_MS = 30 * 24 * 60 * 60_000;

export type SeatTokenRefusal = "seat_token_missing" | "seat_token_malformed" | "seat_token_bad_signature" | "seat_token_expired" | "seat_token_revoked";
export type SeatTokenVerdict = { ok: true; claims: SeatTokenClaims } | { ok: false; code: SeatTokenRefusal };

/** 拒绝码 → 给席位看的一句话（401 回包里的 message）。 */
export const SEAT_TOKEN_REFUSAL_TEXT: Record<SeatTokenRefusal, string> = {
  seat_token_missing: "this callback carries no seat session token (GENKIAI_SEAT_TOKEN) — run the tool from inside a Studio seat session",
  seat_token_malformed: "the seat session token is malformed",
  seat_token_bad_signature: "the seat session token was not issued by this Studio",
  seat_token_expired: "the seat session token has expired",
  seat_token_revoked: "the seat session that owned this token has ended — run the tool from a live Studio seat session",
};

/**
 * 这个负载的归属要不要铸 token：项目 id 与 `staff:<id>` 要（它们的席位回调 Studio）；实例级（`instance:*` / `cli-login:*`）与没有归属的不铸 ——
 * 它们没有要碰的项目，给了只多一枚能过准入的凭据。
 */
export function seatTokenScopeOf(projectId: string | null | undefined): string | null {
  const w = workloadUnitOf(projectId);
  return w && w !== "platform" ? projectId! : null;
}

export class SeatTokenAuthority {
  /** 本进程铸的、会话还没退出的：ch → 机器。 */
  private readonly minted = new Map<ChannelId, MachineId>();
  /** 上一个 Studio 进程铸的、接入端 hello 里报着还在跑的：机器 → ch 集合（链路每次起来整份换掉）。 */
  private readonly carried = new Map<MachineId, Set<ChannelId>>();

  constructor(
    private readonly key: Buffer,
    private readonly now: () => number = Date.now,
  ) {
    if (key.length < 32) throw new Error("seat token key must be at least 32 bytes");
  }

  /** 铸一枚：`ch` 必须是 `m` 这台机器的通道（`<m>/<hex>`），否则 claims 形状过不了、铸出来的也验不过 —— 当场抛。 */
  mint(input: { m: MachineId; p: string; ch: ChannelId }): string {
    const iat = this.now();
    const payload = Buffer.from(JSON.stringify({ m: input.m, p: input.p, ch: input.ch, iat, exp: iat + SEAT_TOKEN_TTL_MS }), "utf8").toString("base64url");
    const token = `v1.${payload}.${keyedSignature(this.key, `v1.${payload}`)}`;
    if (!seatTokenClaimsUnverified(token)) throw new Error(`refusing to mint a seat token with a malformed claim set (machine ${input.m}, scope ${JSON.stringify(input.p)})`);
    this.minted.set(input.ch, input.m);
    return token;
  }

  /** 验：形状 → 签名（恒时比较）→ 载荷形状 → 未过期 → 会话还活着。任何一步不过 ⇒ 带原因的拒绝（调用方回 401）。 */
  verify(token: string | null | undefined): SeatTokenVerdict {
    if (typeof token !== "string" || token === "") return { ok: false, code: "seat_token_missing" };
    const m = SEAT_TOKEN_RE.exec(token);
    if (!m) return { ok: false, code: "seat_token_malformed" };
    if (!keyedSignatureValid(this.key, `v1.${m[1]!}`, m[2]!)) return { ok: false, code: "seat_token_bad_signature" };
    const claims = seatTokenClaimsUnverified(token);
    if (!claims) return { ok: false, code: "seat_token_malformed" };
    if (claims.exp <= this.now()) return { ok: false, code: "seat_token_expired" };
    if (!this.isLive(claims.m, claims.ch)) return { ok: false, code: "seat_token_revoked" };
    return { ok: true, claims };
  }

  /** 会话退出（句柄 close）或被对账无主收掉（reconcile.ts `sweep`）：它的 token 从此验不过。 */
  retire(ch: ChannelId): void {
    this.minted.delete(ch);
    for (const set of this.carried.values()) set.delete(ch);
  }

  /** 链路（重）起来：这台机器上还在跑的会话（hello 里报的）整份换掉「上一个进程铸的」那一格。 */
  carry(machine: MachineId, running: Iterable<ChannelId>): void {
    this.carried.set(machine, new Set(running));
  }

  /** 诊断 / 冒烟：这台机器上这个会话此刻算不算活的。 */
  isLive(machine: MachineId, ch: ChannelId): boolean {
    return this.minted.get(ch) === machine || (this.carried.get(machine)?.has(ch) ?? false);
  }
}

/** Studio 的那一把：`<dataDir>/seat-token.key`（坏了就抛 —— 不许静默换新让在跑的席位全体 401 又没人知道）。 */
export function seatTokenAuthorityFor(dataDir: string): SeatTokenAuthority {
  return new SeatTokenAuthority(loadOrCreateKeyFile(join(dataDir, VAULT_FILES.seatTokenKey), "seat token key"));
}

// ─── 进程级的那一个（studio.ts 启动时装；执行缝、http 准入、cb 桥都从这里取） ───────────────

let installed: SeatTokenAuthority | null = null;

export function installSeatTokens(authority: SeatTokenAuthority | null): void {
  installed = authority;
}

/** 没装（进程内的工具 / 冒烟没起 Studio）⇒ null：执行缝不铸，准入一律 401（不装 ≠ 不验）。 */
export function seatTokens(): SeatTokenAuthority | null {
  return installed;
}

/**
 * 一次 spawn 的 env 加上会话 token：先摘掉调用方 env 里带进来的任何一枚（Studio 自己若是在某个席位里起的，它的环境里就有一枚别人的），
 * 这个负载要回调 Studio（env 里有 `GENKIAI_SESSION_KEY`）且归属是项目 / Assistant、装了 authority ⇒ 铸一枚绑定 (机器, 归属, ch) 的。
 * 返回新 env 与「铸了没有」（铸了的，调用方负责在会话退出时 `retire(ch)`）。
 */
export function withSeatToken(
  env: NodeJS.ProcessEnv,
  ctx: { projectId?: string | null },
  machine: MachineId,
  ch: ChannelId,
): { env: NodeJS.ProcessEnv; minted: boolean } {
  const { [SEAT_TOKEN_ENV]: _inherited, ...rest } = env;
  const scope = seatTokenScopeOf(ctx.projectId);
  const authority = installed;
  const sessionKey = rest["GENKIAI_SESSION_KEY"];
  if (!authority || !scope || typeof sessionKey !== "string" || sessionKey === "") return { env: rest, minted: false };
  return { env: { ...rest, [SEAT_TOKEN_ENV]: authority.mint({ m: machine, p: scope, ch }) }, minted: true };
}
