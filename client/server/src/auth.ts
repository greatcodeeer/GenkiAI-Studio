/**
 * 鉴权 — Google OAuth（code flow，全服务端）+ 邀请制 + dev bypass + 自节点本地账号密码（2026-10-30）。
 * 首个登录者 = owner；此后邮箱必须先被邀请。id_token 经 Google tokeninfo 端点校验
 * （Google 托管校验，无需本地 JWKS 依赖）。准入规则只有一份：`admitIdentity`（Google / relay 门户 / 密码三条路共用）。
 */
import { createHash, randomBytes, scrypt, scryptSync, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { resolve } from "node:path";
import { langFromAcceptLanguage, nodeDefaultLang } from "./lang-detect.js";
import { PORTAL_USER_HEADER, type PortalIdentity, type User, type UserLang } from "@genkiai-studio/shared/types";
import type { StudioConfig } from "./config.js";
import type { StudioDb } from "./db.js";
import { newToken } from "./ids.js";
import { isFromOwnRelayTunnel } from "./relay-proof.js";
import { createLogger } from "./log.js";

const log = createLogger("auth");

/** 三个 cookie 的基名；实际名字经 `AuthService.cookieName`（T298：HTTPS 部署下冠 `__Host-`）。 */
const COOKIE_NAME = "genkiai_token";
/**
 * R8-C2 · 预览首帧 `?token=` 引导种的 cookie：名字另起（`previewCookieHeader`），从不碰会话 cookie；只有 `authenticate` 在 /preview/ 下、
 * 会话票不成时才认它（`previewCookieToken`）⇒ SPA 开机的 /api/session 不会把它当成活跃账号。Path=/（`__Host-` 要求如此），
 * 「只在预览前缀下认」由 `previewCookieToken` 那一判担。
 */
const PREVIEW_COOKIE_NAME = "genkiai_preview_token";
const OAUTH_STATE_COOKIE_NAME = "genkiai_oauth_state";
/** 同一次请求内 relaySignIn 的 memo 键（别铸重复的票）。 */
const RELAY_SIGNIN = Symbol.for("genkiai.relaySignIn");
type RelayMemo = { [RELAY_SIGNIN]?: { user: User; token: string } | null };
/** A11-2 · App 登录 code：60 秒内兑、一次性；表最多这么多张，满了丢最旧的（每张都要一次真 Google 登录才签得出来）。 */
const MOBILE_CODE_TTL_MS = 60_000;
const MOBILE_CODE_MAX = 1_000;
/** 不带 challenge 的 App（A11-2 之前的版本）走到这一句：它的回跳只认 `token=`，新服务端不再往 URL 里放票。 */
const MOBILE_UPDATE_MESSAGE = "This version of GenkiAI Studio is out of date. Update the app to sign in.";

// ── 2026-10-30 自节点 · 本地账号密码（research/self-node-docker-plan-2026-10-30.md §2.2）──────────────
/** scrypt：N=2^15（≈32 MiB、本机 ~45 ms 一次）、r=8、p=1，salt 16 B，派生 32 B。 */
const SCRYPT = { N: 32768, r: 8, p: 1 } as const;
const SCRYPT_SALT_BYTES = 16;
const SCRYPT_KEY_BYTES = 32;
/** 库里的参数超过这么多内存就当坏行（被改过的行不许把一次登录变成内存炸弹）。 */
const SCRYPT_MEM_CAP = 64 * 1024 * 1024;
const PASSWORD_MIN = 8;
const PASSWORD_MAX = 200;
/** 失败滑窗：每 IP、每邮箱 60 秒内 10 次失败 ⇒ 429。判在算哈希之前：被限的来源一次 scrypt 都不花。 */
const FAIL_WINDOW_MS = 60_000;
const FAIL_MAX = 10;
const FAIL_KEYS_MAX = 10_000;
/**
 * 2026-10-30 自节点 review#2 · 失败表的整表清扫间隔：记失败时距上次清扫满这么久就把过期键全扫掉，不再等攒到 FAIL_KEYS_MAX
 * （从前只在满 10,000 键时扫：键少时过期的条目一直挂着）。不每次都扫：坏邀请链接不算哈希、换 IP 刷得很快，每发 O(键数) 就成了 CPU 口子。
 */
const FAIL_SWEEP_MS = 10_000;
/** 邮箱长度上限（RFC 5321 路径 254）：超过的不可能是账号 —— 不查库，限流键按前 EMAIL_MAX+1 个字符归一桶。 */
const EMAIL_MAX = 254;
/**
 * 2026-10-30 自节点 review · 登录口的 scrypt 走异步（libuv 线程池，不堵事件循环），且全进程同时最多这么多次在算：
 * 再来的当场 429（不排队；用 4xx 而不是 503：AuthError 只出 4xx，http 的 5xx 出口登记表不收它 —— push-updates-preflight R2）—— 换着 IP / 邮箱刷登录口也只能占住这几条线程（池缺省 4 条，留两条给 fs / zlib）。
 */
export const SCRYPT_MAX_IN_FLIGHT = 2;
/** 此刻在算的登录口 scrypt 次数（全进程一份）。 */
let scryptInFlight = 0;
/** 登录口 scrypt 并发满了那一句（http.ts 按它认出 `busy`，与同是 429 的「次数太多」分开）。 */
export const AUTH_BUSY_MESSAGE = "Sign-in is busy right now. Try again in a moment.";
const BUSY = AUTH_BUSY_MESSAGE;
/** 无此邮箱 / 没设过密码 / 密码不对：同一句（不给枚举邮箱）。 */
const BAD_CREDENTIALS = "Incorrect email or password.";
const RATE_LIMITED = "Too many attempts. Wait a minute and try again.";
const INVITE_LINK_INVALID = "This invite link is invalid or has expired. Ask an admin for a new one.";
/** 坏 / 过期 / 已用过的重置链接：同一句（不区分哪种，不给探链接的人线索）。 */
const RESET_LINK_INVALID = "This password reset link is invalid or has expired. Ask the owner for a new one.";
/** 邀请链接 7 天过期；再生成一次就换 token（旧链接当场作废）。 */
export const INVITE_LINK_TTL_MS = 7 * 24 * 3600_000;
/**
 * 2026-11-04 自节点 · 一次性密码重置链接（Ethan：owner 不替人定密码，只发链接，本人自己设）。管理页发的 24 h 过期 —— owner 要把链接
 * 转给可能不在线的成员；容器里 owner 自救命令（node-reset-link.ts）发的 15 min：打出来就当场用。两条路同一张表、同一种 token，再发就换新、旧的作废，用一次即删。
 */
export const RESET_LINK_TTL_MS = 24 * 3600_000;
export const RESET_LINK_CLI_TTL_MS = 15 * 60_000;
/** 首启 setup token 的文件名（`<dataDir>/setup-token`，0600）。 */
export const SETUP_TOKEN_FILE = "setup-token";
/** 无此用户时也对它算一次同参数 scrypt：响应耗时不泄露「这个邮箱有没有账号」。 */
const DUMMY_HASH = `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${randomBytes(SCRYPT_SALT_BYTES).toString("base64url")}$${randomBytes(SCRYPT_KEY_BYTES).toString("base64url")}`;

/**
 * T147 · 从 relay 改写过的 Host 推出**这一发实际进来的那个基域**上的共享 OAuth 回调。
 *
 * relay 的 `sanitizeHeaders()` 无条件把 host 改写成 `<tenant>.<base>`，所以去掉第一段
 * 就是 base；scheme 取 `x-forwarded-proto`（TLS 在 CF 边缘终结，本地是纯 HTTP，
 * 拿本地形态推公网 scheme 必错，T110 的老教训）。
 *
 * 三种情况回 `null`（交给兜底）：没有 Host、host 的第一段不是本租户（说明它不是
 * relay 改写出来的那个形状）、或者去掉第一段之后什么都不剩。
 */
export function relayCallbackFromHost(
  hostHeader: string | string[] | undefined,
  tenant: string | undefined,
  proto: string | string[] | undefined,
): string | null {
  const origin = relayBaseOriginFromHost(hostHeader, tenant, proto);
  return origin ? `${origin}/auth/google/callback` : null;
}

/**
 * 同一推导的 origin 形态（`scheme://base[:port]`）——门户就跑在基域上，所以它同时是
 * 「切换 Space」入口的落点：从 meng.rsi.am 进来的人要回 rsi.am 的门户，静态配置只描述
 * 得了一个域。
 */
export function relayBaseOriginFromHost(
  hostHeader: string | string[] | undefined,
  tenant: string | undefined,
  proto: string | string[] | undefined,
): string | null {
  const raw = Array.isArray(hostHeader) ? hostHeader[0] : hostHeader;
  if (!raw || !tenant) return null;
  const host = raw.split(",")[0]!.trim().toLowerCase();
  const hostname = host.split(":")[0]!;
  const prefix = `${tenant.toLowerCase()}.`;
  if (!hostname.startsWith(prefix)) return null;
  const base = hostname.slice(prefix.length);
  if (!base || !base.includes(".")) return null;
  const p = Array.isArray(proto) ? proto[0] : proto;
  const scheme = String(p ?? "").split(",")[0]!.trim().toLowerCase() === "http" ? "http" : "https";
  const port = host.includes(":") ? `:${host.split(":")[1]}` : "";
  return `${scheme}://${base}${port}`;
}

export class AuthService {
  constructor(
    private cfg: StudioConfig,
    private db: StudioDb,
  ) {}

  // ── 请求鉴权 ───────────────────────────────────────────────────────────

  /** Bearer / cookie / ?token= 三种携带方式；都不成时试 relay 的门户断言（T146）。 */
  authenticate(req: IncomingMessage): User | null {
    const token = this.tokenFromRequest(req);
    if (token) {
      const byToken = this.db.getUserByToken(token);
      if (byToken) return byToken;
    }
    // R8-C2 · 预览 cookie 排在会话票之后：浏览器里已有有效会话时它让位（不会被别人的预览链接换掉身份）
    const previewToken = this.previewCookieToken(req);
    if (previewToken) {
      const byPreview = this.db.getUserByToken(previewToken);
      if (byPreview) return byPreview;
    }
    return this.relaySignIn(req)?.user ?? null;
  }

  /** R8-C2 · 只在 /preview/ 下认预览 cookie（它是 Path=/，浏览器处处都带；路径限制只在这一判）。 */
  private previewCookieToken(req: IncomingMessage): string | null {
    if (!new URL(req.url ?? "/", "http://x").pathname.startsWith("/preview/")) return null;
    return parseCookies(req.headers.cookie ?? "")[this.cookieName(PREVIEW_COOKIE_NAME)] || null;
  }

  /**
   * 显式票：`Authorization: Bearer`，或允许走查询串的那几条路径上的 `?token=`。cookie 不算 —— 那是环境凭证。
   *
   * 握手闸（origin-gate.ts 的 `wsHandshakeGate`）与 `tokenFromRequest` 共用这一个取法：闸认下的票必须就是随后认人的那张。
   * 两处各取各的时出过洞 —— `/ws/?token=<任意一张真票>` 闸放行（查询串里有真票）、认人却回落到 cookie（路径不是 `/ws`），
   * 于是兄弟子域的页面拿自己的票就能借受害者的 cookie 连上。
   */
  explicitTokenFromRequest(req: IncomingMessage): string | null {
    const auth = req.headers.authorization;
    if (auth?.startsWith("Bearer ")) return auth.slice(7);
    // ?token= 对 WS 握手 + 预览反代开放（浏览器 WS / 原生 WebView 都无法带 Bearer 头）。
    // 预览侧仅作引导：http 层拿到后立即种 cookie 并 302 抹掉 token（见 http.ts），
    // token 不会落进被预览页的 URL —— 其余请求一律 Bearer / cookie。
    const url = new URL(req.url ?? "/", "http://x");
    if (url.pathname === "/ws" || url.pathname === "/ws/liveview" || url.pathname.startsWith("/preview/")) {
      const qp = url.searchParams.get("token");
      if (qp) return qp;
    }
    return null;
  }

  tokenFromRequest(req: IncomingMessage): string | null {
    const explicit = this.explicitTokenFromRequest(req);
    if (explicit !== null) return explicit;
    return this.sessionCookie(req);
  }

  /** 请求带来的会话 cookie（只认 `cookieName` 给的名字）；没有 ⇒ null。 */
  sessionCookie(req: IncomingMessage): string | null {
    return parseCookies(req.headers.cookie ?? "")[this.cookieName(COOKIE_NAME)] || null;
  }

  userByToken(token: string): User | null {
    return this.db.getUserByToken(token);
  }

  /**
   * T146 · 经 relay 且带合法门户断言时，**不走 Google** 直接建会话。
   *
   * 两道前提缺一不可：**本进程隧道证据** `x-genkiai-relay-proof`（进程内 256 位随机数，
   * 只由本进程的 relay-client 在重发时盖上）**且**断言头能解出邮箱。直连入口没有前者
   * —— 所以塞一个格式完全正确的断言也不作数（rubric R4：回落不能变成后门）。
   *
   * ~~`x-forwarded-by: genkiai-relay`~~ **不是**信任锚（grade#1 推翻）：租户同时直连可达
   * （母舰 `zion.rsi.am` 就在公网），直连时那就是一个谁都能写的普通请求头，两个头一起伪造
   * 就能铸出任意身份的会话。它今天只剩一个用途 —— 判断这一发是不是经 relay 进来的、
   * 好选对 OAuth 回调主机（见 `googleStart`），那是路由元数据，不是认证。
   *
   * **授权仍走既有那套**：这里调的就是 Google 回调用的同一个 `upsertGoogleUser`，
   * 已注册 / 持未认领邀请 / designated owner 的规则一字不改 —— relay 只说"你是谁"
   * （Amendment 1，Ethan 拍板 A）。所以被邀请的队友照样进得来。
   *
   * 同一次请求只铸一次票（memo）：`authenticate()` 可能被路由里多处调用。
   */
  relaySignIn(req: IncomingMessage): { user: User; token: string } | null {
    const memo = (req as RelayMemo)[RELAY_SIGNIN] ;
    if (memo !== undefined) return memo;
    const done = (v: { user: User; token: string } | null): typeof v => {
      (req as RelayMemo)[RELAY_SIGNIN] = v;
      return v;
    };
    // T146(grade#1 R3/R4) · 信任锚是**本进程隧道盖的那枚证据**，不是 `x-forwarded-by`。
    // 后者在经 relay 的路上确实不可伪造，但租户**同时直连可达**（zion.rsi.am 就在公网上）——
    // 直连时它只是个谁都能写的普通头。我原来信它，等于亲手造出 R4 明令禁止的那个后门。
    if (!isFromOwnRelayTunnel(req.headers as Record<string, unknown>)) return done(null);
    const raw = req.headers[PORTAL_USER_HEADER];
    if (typeof raw !== "string" || !raw) return done(null);
    let id: PortalIdentity;
    try {
      const parsed: unknown = JSON.parse(Buffer.from(raw, "base64url").toString("utf-8"));
      if (!parsed || typeof parsed !== "object") return done(null);
      id = parsed as PortalIdentity;
    } catch {
      return done(null);
    }
    const email = typeof id.email === "string" ? id.email.trim().toLowerCase() : "";
    if (!email) return done(null);
    try {
      // 没有 Google sub 的老门户记录：用一个稳定的、不可能与真 sub 相撞的代用键
      let user = this.applyInitialLang(this.upsertGoogleUser(id.sub || `portal:${email}`, email, id.name || email, id.picture), req.headers["accept-language"]);
      // 2026-10-28 · App Review 演示账号：relay 断言带 demo:true ⇒ 记成演示用户（demo-user.ts 限它）。
      // 这个身份绝不能落在管理员账号上（owner / admin 组）：那样限制形同虚设，宁可拒登。
      if (id.demo === true) {
        if (user.role === "owner" || this.db.isAdminMember(user.id)) {
          log.warn("relay demo sign-in refused: the demo identity is a Space admin", { email, role: user.role });
          return done(null);
        }
        if (!user.demo) this.db.markUserDemo(user.id);
        user = { ...user, demo: true };
      }
      this.onUserUpserted?.();
      const token = newToken();
      this.db.createToken(user.id, token);
      log.info("relay portal sign-in", { email, role: user.role, ...(user.demo ? { demo: true } : {}) });
      return done({ user, token });
    } catch (err) {
      // 租户按它自己的规则拒了（例如没有邀请）—— 如实落空，让调用方回落到常规未登录处理
      log.info("relay portal sign-in rejected by tenant rules", { email, reason: err instanceof Error ? err.message : String(err) });
      return done(null);
    }
  }

  // ── dev bypass ─────────────────────────────────────────────────────────

  devLogin(name?: string, acceptLanguage?: string | string[]): { token: string; user: User } {
    if (!this.cfg.devLogin) throw new AuthError(403, "Dev login is not enabled");
    const email = "dev@local";
    let user = this.db.getUserByEmail(email);
    if (!user) {
      const role = this.db.userCount() === 0 ? "owner" : "manager";
      user = this.db.createUser({ email, name: name?.trim() || "Local Developer", role });
      log.info("dev user created", { role });
    }
    if (user.role === "owner") this.ensureAdminMembership(user.id);
    // T239 review#1 · dev 登录也是一条「用户 + admin 成员资格落地」路：与 Google / relay 门户两条路同样喊 onUserUpserted，
    // 否则母舰首推若抢在登录前发出（启动 >3s），这个 owner 要等下一次无关变化才被担保
    this.onUserUpserted?.();
    user = this.applyInitialLang(user, acceptLanguage);
    const token = newToken();
    this.db.createToken(user.id, token);
    return { token, user };
  }

  /**
   * 2026-09-06 Ethan · 初次登录按浏览器/手机语言定 Output Lang 初值：`users.lang` 为 NULL（从未在账号面板选过）
   * 才写，写一次之后就是用户自己的值；选过的永不覆盖。每条登录路（dev / Google 回调 / relay 门户断言 / 自节点的密码登录、凭邀请注册、首启）同一枚。
   * 2026-11-05 Ethan · `nodeDefault` = 自节点的新成员默认语言（只有 `register` 传）：优先于浏览器语言，否则 owner 在管理页选了中文，英文浏览器的新成员还是落到 English。
   */
  applyInitialLang(user: User, acceptLanguage: string | string[] | undefined, nodeDefault?: UserLang): User {
    if (user.lang) return user;
    const initial = nodeDefault ?? langFromAcceptLanguage(acceptLanguage);
    if (!initial) return user;
    this.db.setUserLang(user.id, initial);
    log.info("initial output lang set", { userId: user.id, lang: initial, source: nodeDefault ? "node-default" : "accept-language" });
    return { ...user, lang: initial };
  }

  /** admin 组兜底：不存在则建，owner 必在其中。幂等，boot 与登录路径都会调。 */
  ensureAdminMembership(ownerId: string): void {
    let admin = this.db.getTeam("team-admin");
    if (!admin) admin = this.db.createTeam("Admin", true);
    this.db.addTeamMember(admin.id, ownerId);
  }

  // ── 2026-10-30 自节点 · 本地账号密码（cfg.passwordAuth）──────────────────

  /** 失败滑窗：key（`ip:<addr>` / `email:<addr>`）→ 窗内失败时刻。只在内存：重启清零无妨。 */
  private failures = new Map<string, number[]>();
  /** 上一次整表清扫的时刻（`noteFailure`，见 FAIL_SWEEP_MS）。 */
  private lastFailSweepAt = 0;

  /**
   * 邮箱 + 密码登录 ⇒ 新会话票。无此邮箱 / 没设过密码 / 密码不对一律 401 同一句（耗时也一样：没有哈希就对假哈希算一次）；
   * 同一 IP、同一邮箱 60 秒内失败 10 次 ⇒ 429。登录成功仍走 `admitIdentity`（认领新邀请、指定管理员提权与 Google 路同一套）。
   * 2026-10-30 自节点 review · 哈希异步算（`SCRYPT_MAX_IN_FLIGHT` 封顶，满了 429）；算完再核一次那一行没被换掉 / 人没被删 ——
   * 算的那几十毫秒里 owner 重置了密码，旧密码不许再换出一张票。
   */
  async passwordLogin(emailRaw: unknown, passwordRaw: unknown, acceptLanguage?: string | string[], ip = "?"): Promise<{ token: string; user: User }> {
    this.requirePasswordAuth();
    // 2026-10-30 自节点 review#2 · 邮箱先封顶：超长的照走假哈希、同一句 401；限流键是定长哈希（不把请求里的原串存进表）
    const emailIn = typeof emailRaw === "string" ? emailRaw.trim() : "";
    const email = emailIn.length <= EMAIL_MAX ? emailIn.toLowerCase() : "";
    const keys = [`ip:${ip}`, emailLimitKey(emailIn)];
    this.assertNotLimited(keys);
    if (scryptInFlight >= SCRYPT_MAX_IN_FLIGHT) throw new AuthError(429, BUSY);
    const found = email ? this.db.getUserByEmail(email) : null;
    const stored = found ? this.db.credentialOf(found.id) : null;
    const candidate = typeof passwordRaw === "string" && passwordRaw.length <= PASSWORD_MAX ? passwordRaw : "";
    // 先算哈希、再判人在不在：无此邮箱 / 没设过密码也对假哈希算一次
    scryptInFlight += 1;
    let hashOk: boolean;
    try {
      hashOk = await verifyPasswordHashAsync(candidate, stored ?? DUMMY_HASH);
    } finally {
      scryptInFlight -= 1;
    }
    const passwordOk = hashOk && stored !== null && !!found && this.db.credentialOf(found.id) === stored && this.db.getUserById(found.id) !== null;
    if (!found || !passwordOk) {
      this.noteFailure(keys);
      throw new AuthError(401, BAD_CREDENTIALS);
    }
    const user = this.applyInitialLang(this.admitIdentity({ email: found.email, name: found.name }), acceptLanguage);
    this.onUserUpserted?.();
    const token = newToken();
    this.db.createToken(user.id, token);
    log.info("password sign-in", { email, role: user.role });
    return { token, user };
  }

  /**
   * 凭邀请链接注册：token 的 sha256 对上 `invites.token_hash`、链接没过期、邀请没认领、team 仍在 ⇒ 建用户（`admitIdentity` 的「有邀请」分支，认领即入 team）并落密码。
   * 2026-11-04 用户名制（Ethan：自节点不需要邮箱）：登录名由受邀人自己起（`login`，用户名或邮箱）；管理页发的链接邀请没有邮箱（email 空串），不给 `login` ⇒ 400；
   * 带邮箱的旧邀请不给 `login` 时沿用邀请里的邮箱。那个登录名已经有密码 ⇒ 409（重置走管理页的重置链接，邀请链接不能拿来改别人的密码）。
   */
  register(input: { inviteToken: unknown; login?: unknown; name: unknown; password: unknown; acceptLanguage?: string | string[]; ip?: string }): { token: string; user: User } {
    this.requirePasswordAuth();
    const keys = [`ip:${input.ip ?? "?"}`];
    this.assertNotLimited(keys);
    const raw = typeof input.inviteToken === "string" ? input.inviteToken.trim() : "";
    const invite = /^[A-Za-z0-9_-]{43}$/.test(raw) ? this.db.inviteByTokenHash(sha256Hex(raw)) : null;
    if (!invite || invite.claimedAt !== null || invite.linkExpiresAt === null || invite.linkExpiresAt <= Date.now() || (invite.teamId !== null && !this.db.getTeam(invite.teamId))) {
      this.noteFailure(keys);
      throw new AuthError(400, INVITE_LINK_INVALID);
    }
    const password = passwordInput(input.password);
    const name = cleanDisplayName(input.name);
    if (!name) throw new AuthError(400, "Name cannot be empty");
    const reserved = invite.email.trim().toLowerCase();
    const email = typeof input.login === "string" && input.login.trim() ? loginNameInput(input.login) : reserved;
    if (!email) throw new AuthError(400, "Choose a username.");
    // review#4（security）· 自起的登录名只能是用户名：邮箱形状的登录名只有邀请上写明的那枚（团队面板按邮箱发的旧式邀请）才能用。
    // 否则拿到任意一张链接的人可以预占别人的邮箱当登录名，等 owner 日后按那枚邮箱加人 / 本人用 Google 登录时被认成同一个人（review#1–#4 的整条攻击面）。
    if (email.includes("@") && email !== reserved) throw new AuthError(400, "Choose a username here (lowercase letters, digits, dots, dashes or underscores). An email address works only when the invite was created for that address.");
    // review#6 · 邀请上写明了登录名（团队面板按邮箱 / 用户名发的）就只能用那一个注册：owner 定的名字是席位账本里的那一格，换别的名字 = 同一张邀请能变出第二个账号
    if (reserved && email !== reserved) throw new AuthError(400, `This invite was created for ${reserved}. Use it as your username.`);
    // review#1（critical）· 登录名由受邀人自己起之后，**任何**已有账号的登录名都不许挑：从前登录名钉死在邀请邮箱上，「已存在但没密码」的账号只可能是
    // owner 邀请的那个人自己的；现在拿到任意一张邀请的人都能填别人的（比如 Google 登录过、没设密码的 owner）邮箱，admitIdentity 会把那个账号交出来、
    // 下面再给它装上攻击者的密码 ⇒ 夺号。已有账号一律 409（本人要密码走管理页的重置链接）；配置里指定的 owner 身份（cfg.ownerEmails）同样保留，
    // 否则挑它当登录名就白得 owner（admitIdentity 的指定管理员分支）。
    const existing = this.db.getUserByEmail(email);
    if (existing) throw new AuthError(409, "This username is already taken. Choose a different one, or sign in if it is yours.");
    if (this.designatedOwners().has(email)) throw new AuthError(409, "This username is reserved. Choose a different one.");
    if (this.db.displayNameTaken(name, "")) throw new AuthError(409, "Another member already uses this name. Choose a different one.");
    const admitted = this.admitIdentity({ email, name, inviteId: invite.id });
    this.db.setCredential(admitted.id, hashPassword(password));
    const user = this.applyInitialLang(admitted, input.acceptLanguage, this.cfg.node ? nodeDefaultLang(this.db) : undefined);
    this.onUserUpserted?.();
    const token = newToken();
    this.db.createToken(user.id, token);
    log.info("invite link registration", { email, role: user.role, inviteId: invite.id });
    return { token, user };
  }

  /**
   * 首启：只在密码登录开着且一个用户都没有时；setup token = `<dataDir>/setup-token`（`ensureSetupToken` 开机写的那枚，防抢注）。
   * 对上 ⇒ 建首用户（`admitIdentity` 的首登 owner / 指定管理员分支，进 admin 组）、落密码、删文件。
   */
  setup(input: { setupToken: unknown; email: unknown; name: unknown; password: unknown; acceptLanguage?: string | string[]; ip?: string }): { token: string; user: User } {
    this.requirePasswordAuth();
    const keys = [`ip:${input.ip ?? "?"}`];
    this.assertNotLimited(keys);
    if (this.db.userCount() > 0) throw new AuthError(409, "This node is already set up. Sign in instead.");
    const path = this.setupTokenPath();
    const want = readSetupToken(path);
    const given = typeof input.setupToken === "string" ? input.setupToken.trim() : "";
    if (!want || !given || !safeEqual(sha256Hex(given), sha256Hex(want))) {
      this.noteFailure(keys);
      throw new AuthError(403, want ? "The setup token is incorrect." : "This node has no setup token. Restart it to generate one.");
    }
    const email = loginNameInput(input.email); // 用户名或邮箱（2026-11-04 用户名制）
    const name = cleanDisplayName(input.name);
    if (!name) throw new AuthError(400, "Name cannot be empty");
    const password = passwordInput(input.password);
    const admitted = this.admitIdentity({ email, name });
    this.db.setCredential(admitted.id, hashPassword(password));
    rmSync(path, { force: true });
    const user = this.applyInitialLang(admitted, input.acceptLanguage);
    this.onUserUpserted?.();
    const token = newToken();
    this.db.createToken(user.id, token);
    log.info("node setup complete", { email, role: user.role });
    return { token, user };
  }

  /**
   * 开机调一次（studio.ts：`cfg.passwordAuth && db.userCount() === 0` 时）：没有有效的 setup token 就写一枚（32 B hex，0600），
   * 已有就沿用（重启不换，部署文档里的读取方式不变）；已经有用户 ⇒ 收掉残留文件。回文件路径（null = 不需要 / 写不了）。日志只记路径，从不记 token。
   * 写不了（卷权限不对）只记一行 ERROR、不抛：开机不因它中断，首启口照样答 403 并指向这里。
   */
  ensureSetupToken(): string | null {
    if (!this.cfg.passwordAuth) return null;
    const path = this.setupTokenPath();
    try {
      if (this.db.userCount() > 0) {
        if (existsSync(path)) rmSync(path, { force: true });
        return null;
      }
      if (readSetupToken(path)) {
        chmodSync(path, 0o600);
        log.info("setup token pending", { path });
        return path;
      }
      writeFileSync(path, `${randomBytes(32).toString("hex")}\n`, { mode: 0o600 });
      chmodSync(path, 0o600);
      log.info("setup token written", { path });
      return path;
    } catch (err) {
      log.error("setup token could not be written", { path, err: err instanceof Error ? err.message : String(err) });
      return null;
    }
  }

  /**
   * 2026-11-04 自节点 · owner 给某人铸一枚一次性密码重置 token（管理页 `POST /api/node/users/:id/reset-link`；owner 闸归调用方）。
   * owner 不再替人定密码：拿到链接的人自己设（`resetPassword`）。再发就换新、旧链接作废；没这个人 404。日志只记人与过期时刻，不记 token。
   * 容器里 owner 自救走同一个 `mintResetToken`（node-reset-link.ts），不经这里（那条路没有 AuthService）。
   */
  mintPasswordReset(userId: string, ttlMs = RESET_LINK_TTL_MS): { token: string; expiresAt: number } {
    this.requirePasswordAuth();
    if (!this.db.getUserById(userId)) throw new AuthError(404, "No such user");
    const minted = mintResetToken(this.db, userId, ttlMs);
    log.info("password reset link issued", { userId, expiresAt: minted.expiresAt });
    return minted;
  }

  /**
   * 凭重置链接设新密码（`POST /api/auth/reset`，登录闸之前）：token 的 sha256 对上 `password_resets`、没过期、人还在 ⇒ 落密码、删这一行（一次性）、
   * 收掉此人**全部**会话票（忘记密码 = 旧票一张都不留，偷到旧密码的人那张也在内），再发一张新票（设完就是登录态，与注册 / 首启同形）。
   * 坏 / 过期 / 用过的链接同一句 400，记进来源地址的失败滑窗（与注册口同一把限流）。先核 token 再算哈希：没有合法链接的人让不了服务端算 scrypt；
   * 密码不合格（400）时链接不消耗，本人改对了再提交。在线 WS 归调用方踢（http.ts `revokeUserSessions`，留这一发回执里的新票）。
   */
  resetPassword(input: { token: unknown; password: unknown; acceptLanguage?: string | string[]; ip?: string }): { token: string; user: User } {
    this.requirePasswordAuth();
    const keys = [`ip:${input.ip ?? "?"}`];
    this.assertNotLimited(keys);
    const raw = typeof input.token === "string" ? input.token.trim() : "";
    const tokenHash = /^[A-Za-z0-9_-]{43}$/.test(raw) ? sha256Hex(raw) : null;
    const row = tokenHash ? this.db.passwordResetByHash(tokenHash) : null;
    const target = row && row.expiresAt > Date.now() ? this.db.getUserById(row.userId) : null;
    if (!row || !target || !tokenHash) {
      // 过期 / 人已删：行留着也没用 —— 但只删**这一枚**（review#3：查行到这里的空当里 CLI 可能刚给同一人换了新链接，按 user_id 删会把新链接一起删掉）
      if (row && tokenHash) this.db.consumePasswordReset(row.userId, tokenHash);
      this.noteFailure(keys);
      throw new AuthError(400, RESET_LINK_INVALID);
    }
    const password = passwordInput(input.password);
    const hashed = hashPassword(password);
    // review#1 · 算哈希的那几十毫秒里，容器里的 node-reset-link.ts（另一个进程）可能刚给同一个人换了新链接：只消耗**这一枚**（按 token_hash 删），
    // 没删到 = 已被换掉 ⇒ 当坏链接拒掉、新链接留着；消耗 + 落密码 + 收票在一个事务里，要么全成要么全不动。
    const revoked = this.db.tx(() => {
      if (!this.db.consumePasswordReset(target.id, tokenHash)) return -1;
      this.db.setCredential(target.id, hashed);
      return this.db.deleteTokensOfUser(target.id);
    });
    if (revoked < 0) {
      this.noteFailure(keys);
      throw new AuthError(400, RESET_LINK_INVALID);
    }
    const user = this.applyInitialLang(this.admitIdentity({ email: target.email, name: target.name }), input.acceptLanguage);
    this.onUserUpserted?.();
    const token = newToken();
    this.db.createToken(user.id, token);
    log.info("password reset by link", { userId: user.id, revokedTokens: revoked });
    return { token, user };
  }

  /** 这个人的密码对不对（没设过 ⇒ false；耗时与设过的一样）。 */
  verifyPassword(userId: string, password: unknown): boolean {
    const stored = this.db.credentialOf(userId);
    const candidate = typeof password === "string" && password.length <= PASSWORD_MAX ? password : "";
    return verifyPasswordHash(candidate, stored ?? DUMMY_HASH) && stored !== null;
  }

  /**
   * 本人改密（`POST /api/me/password`）：必须给对当前密码；猜当前密码与登录同一个邮箱滑窗。
   * 2026-10-30 自节点 review · 改成之后收掉本人别的会话票，只留 `keepToken`（发这一发的那张）：改密就是为了把别处的会话踢掉。
   */
  /**
   * 本人改密。2026-10-30 自节点 review#4 · 两次 scrypt（核旧密码 + 算新哈希）都异步、都占登录口那 `SCRYPT_MAX_IN_FLIGHT` 个格（满了 429 busy）；
   * 每人每分钟的改密**尝试**封顶（成功也记）—— 从前只记失败、两次 scrypt 同步算：任何成员拿自己对的密码当 current / next 连发，
   * 每发两次同步 scrypt、永不进失败滑窗，事件循环被占满。算完再核一次那一行没被换掉（owner 重置 / 别的会话改了）、人还在。
   */
  async changePassword(user: User, current: unknown, next: unknown, keepToken?: string | null): Promise<void> {
    this.requirePasswordAuth();
    const emailKey = emailLimitKey(user.email.trim());
    const attemptKey = `change:${user.id}`;
    this.assertNotLimited([emailKey, attemptKey]);
    const nextPassword = passwordInput(next);
    this.noteFailure([attemptKey]); // 每一次要算哈希的尝试都记（成功也记）：每人每分钟 FAIL_MAX 次
    if (scryptInFlight >= SCRYPT_MAX_IN_FLIGHT) throw new AuthError(429, BUSY);
    const stored = this.db.credentialOf(user.id);
    const candidate = typeof current === "string" && current.length <= PASSWORD_MAX ? current : "";
    scryptInFlight += 1;
    let hashed: string;
    try {
      const currentOk = (await verifyPasswordHashAsync(candidate, stored ?? DUMMY_HASH)) && stored !== null;
      if (!currentOk) {
        this.noteFailure([emailKey]);
        throw new AuthError(403, "Current password is incorrect.");
      }
      hashed = await hashPasswordAsync(nextPassword);
    } finally {
      scryptInFlight -= 1;
    }
    if (this.db.credentialOf(user.id) !== stored || this.db.getUserById(user.id) === null) throw new AuthError(409, "The password was changed elsewhere. Sign in again.");
    this.db.setCredential(user.id, hashed);
    // 本人改了密码 ⇒ 之前给他发的重置链接作废：那条链接在旧密码之外还是一把能换掉密码的钥匙，不该留着
    this.db.deletePasswordReset(user.id);
    const revoked = this.db.deleteTokensOfUser(user.id, keepToken);
    log.info("password changed", { userId: user.id, revokedTokens: revoked, keptCurrent: !!keepToken });
  }

  /** owner 给一张未认领邀请生成注册链接 token（32 B base64url，库里只存 sha256）：7 天过期，再生成就换新、旧的作废。 */
  mintInviteLink(inviteId: string): { token: string; expiresAt: number } {
    this.requirePasswordAuth();
    const invite = this.db.inviteById(inviteId);
    if (!invite) throw new AuthError(404, "Invite not found");
    if (invite.claimedAt !== null) throw new AuthError(409, "This invite has already been accepted");
    const token = randomBytes(32).toString("base64url");
    const expiresAt = Date.now() + INVITE_LINK_TTL_MS;
    this.db.setInviteToken(invite.id, sha256Hex(token), expiresAt);
    return { token, expiresAt };
  }

  private requirePasswordAuth(): void {
    if (!this.cfg.passwordAuth) throw new AuthError(404, "Password sign-in is not enabled");
  }

  private setupTokenPath(): string {
    return resolve(this.cfg.dataDir, SETUP_TOKEN_FILE);
  }

  private recentFailures(key: string, now: number): number[] {
    const hits = (this.failures.get(key) ?? []).filter((t) => now - t < FAIL_WINDOW_MS);
    if (hits.length) this.failures.set(key, hits);
    else this.failures.delete(key);
    return hits;
  }

  private assertNotLimited(keys: readonly string[]): void {
    const now = Date.now();
    if (keys.some((k) => this.recentFailures(k, now).length >= FAIL_MAX)) throw new AuthError(429, RATE_LIMITED);
  }

  private noteFailure(keys: readonly string[]): void {
    const now = Date.now();
    // 2026-10-30 自节点 review#2 · 过期键按时清（与键数无关）；清完还满 ⇒ 从最老的挤出去
    if (now - this.lastFailSweepAt >= FAIL_SWEEP_MS || this.failures.size >= FAIL_KEYS_MAX) {
      this.lastFailSweepAt = now;
      for (const k of [...this.failures.keys()]) this.recentFailures(k, now);
    }
    while (this.failures.size >= FAIL_KEYS_MAX) this.failures.delete(this.failures.keys().next().value!);
    for (const k of keys) this.failures.set(k, [...this.recentFailures(k, now), now]);
  }

  // ── Google OAuth ───────────────────────────────────────────────────────

  /** T109 面B：relay 接入形态（共享 Google OAuth client）。main.ts 在 relay client
   *  就绪后注入 —— 回调统一打入口云基域，state 尾段带租户，relay 按它转回本主机。 */
  relayCtx: { tenant: string; callback: () => string | null } | null = null;
  /** T226 · 登录落地（新建用户 / 邮箱随 Google 资料改动 / 邀请认领）后喊一次 —— member-sync 据此重推担保名单。 */
  onUserUpserted: (() => void) | null = null;
  /** A11-2 · 还没兑的 App 登录 code → 谁、绑哪个 challenge、何时过期。只在内存：重启丢了，App 重登一次即可。 */
  private mobileCodes = new Map<string, { userId: string; challenge: string; expiresAt: number }>();

  private redirectUri(req: IncomingMessage): string {
    // relay 形态：redirect_uri 必须是 relay 基域上那**一个**已注册回调（Google 不支持
    // 通配符）；租户路由信息不在 URI 里，在 state 尾段。
    //
    // **只对真经 relay 进来的那条腿生效**：同一台主机可能同时有 relay 子域与自有域名
    // （本仓现状 = zion.rsi.am 直连隧道 + meng.rsi.am 经入口云）。若无条件返回 relay
    // 回调，从自有域名发起的登录会把 OAuth state cookie 种在自有域名上，回调
    // 却被 relay 弹去租户子域 —— 那一跳带不上 cookie，state 校验必败，自有域名的登录
    // 100% 挂掉。判据取 relay 转发时**覆写**的 x-forwarded-by（sanitizeHeaders 里无条件
    // 改写，不是客户端可信任的透传值）。
    const viaRelay = req.headers["x-forwarded-by"] === "genkiai-relay";
    if (viaRelay) {
      // T147 · 入口云可以配**多个**基域（relay `baseDomains`）。hello.ok 下发的那个
      // 静态回调只描述得了**一个**域，照它走会把从第二个域进来的人在登录回跳时甩到
      // 规范域 —— 登录照样成功、状态码照样 200，人却再也回不到自己进来的入口。
      // 正确的答案在**这一发请求自己身上**：relay 转发时无条件把 host 改写成
      // `<tenant>.<实际进来的基域>`，去掉第一段就是那个基域。
      const derived = relayCallbackFromHost(req.headers.host, this.relayCtx?.tenant, req.headers["x-forwarded-proto"]);
      if (derived) return derived;
      const relayCb = this.relayCtx?.callback() ?? null;
      if (relayCb) return relayCb; // 推不出来（Host 异常）才用兜底
    }
    // 回调必须与 OAuth 客户端配置一致；优先显式 publicUrl
    const base = this.cfg.publicUrl ?? `http://${req.headers.host ?? `127.0.0.1:${this.cfg.port}`}`;
    return `${base.replace(/\/+$/, "")}/auth/google/callback`;
  }

  googleStart(req: IncomingMessage, res: ServerResponse, platform: string): void {
    if (!this.cfg.google) {
      redirectWithError(res, "Google sign-in is not configured. Add credentials in server/data/studio.secrets.json or environment variables.");
      return;
    }
    // A11-2 · App 流必带 PKCE challenge（S256，App 先从 `/api/auth/mobile/begin` 领 verifier）。没带的是老版本：
    // 它只认回跳里的 `token=`，而票不再进 URL —— 让它在这里就停，说清要升级，不白走一趟 Google。
    let challenge = "";
    if (platform === "mobile") {
      const ch = pkceChallengeOf(new URL(req.url ?? "/", "http://x").searchParams.get("challenge"));
      if (ch === null) {
        redirectWithError(res, MOBILE_UPDATE_MESSAGE);
        return;
      }
      challenge = `.${ch}`;
    }
    // state = platform.nonce[.challenge]，nonce 同步进短时 cookie —— 防 login-CSRF（review#1 minor#7）
    const nonce = newToken().slice(0, 24);
    const params = new URLSearchParams({
      client_id: this.cfg.google.clientId,
      redirect_uri: this.redirectUri(req),
      response_type: "code",
      scope: "openid email profile",
      prompt: "select_account",
      // relay 形态追加 `.<tenant>` 尾段（relay/src/protocol.ts tenantFromOAuthState 同口径）：
      // 共享回调落在入口云基域，云靠这一段把回调转回对应 team 主机。
      // 与 redirectUri() 同一判据（viaRelay）—— 两者必须同进同退：回调打基域却没有租户
      // 尾段 = 云无从路由（404）；回调打自有域名却带尾段 = 无害但语义错。
      // challenge 段（base64url，没有点）排在租户尾段**前面**：tenantFromOAuthState 取的是最后一段。
      state: `${platform === "mobile" ? "mobile" : "web"}.${nonce}${challenge}${req.headers["x-forwarded-by"] === "genkiai-relay" && this.relayCtx ? `.${this.relayCtx.tenant}` : ""}`,
    });
    res.writeHead(302, {
      "set-cookie": `${this.cookieName(OAUTH_STATE_COOKIE_NAME)}=${nonce}; Path=/; HttpOnly; SameSite=Lax${this.secureAttr()}; Max-Age=600`,
      location: `https://accounts.google.com/o/oauth2/v2/auth?${params}`,
    });
    res.end();
  }

  async googleCallback(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://x");
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state") ?? "";
    const [platformTag, nonce, challengeSeg] = state.split(".");
    const platform = platformTag === "mobile" ? "mobile" : "web";
    const challenge = platform === "mobile" ? pkceChallengeOf(challengeSeg) : null;
    if (!code || !this.cfg.google) {
      redirectWithError(res, "Missing authorization code");
      return;
    }
    const cookieNonce = parseCookies(req.headers.cookie ?? "")[this.cookieName(OAUTH_STATE_COOKIE_NAME)];
    if (!nonce || !cookieNonce || nonce !== cookieNonce || (platform === "mobile" && challenge === null)) {
      redirectWithError(res, "Sign-in state validation failed. Please start sign-in again.");
      return;
    }
    try {
      const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          code,
          client_id: this.cfg.google.clientId,
          client_secret: this.cfg.google.clientSecret,
          redirect_uri: this.redirectUri(req),
          grant_type: "authorization_code",
        }),
      });
      const tokenJson = (await tokenRes.json()) as { id_token?: string; error_description?: string };
      if (!tokenJson.id_token) throw new Error(tokenJson.error_description ?? "Token exchange failed");

      // Google 托管校验
      const infoRes = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(tokenJson.id_token)}`);
      const info = (await infoRes.json()) as { aud?: string; sub?: string; email?: string; name?: string; picture?: string; email_verified?: string | boolean };
      if (info.aud !== this.cfg.google.clientId || !info.sub || !info.email) throw new Error("ID token validation failed");
      // 只认明说的「已验证」（tokeninfo 给字符串 "true"，ID token 的 claim 是布尔）；缺席 / 别的值一律拒 —— 邮箱是邀请与并号的判据
      if (info.email_verified !== "true" && info.email_verified !== true) throw new Error("Email is not verified");

      const user = this.applyInitialLang(this.upsertGoogleUser(info.sub, info.email, info.name ?? info.email, info.picture), req.headers["accept-language"]);
      this.onUserUpserted?.();

      if (platform === "mobile" && challenge !== null) {
        // A11-2 · 原生 App：自定义 scheme 上只走一次性 code（60 s，绑 start 时的 challenge），会话票不进 URL ——
        // 抢到这个跳转的别的 App 没有 verifier，换不出票；票由发起登录的 App 拿 verifier 来 `/api/auth/mobile/exchange` 换。
        res.writeHead(302, { location: `genkiaistudio://auth?code=${this.mintMobileCode(user.id, challenge)}` });
        res.end();
      } else {
        const token = newToken();
        this.db.createToken(user.id, token);
        res.writeHead(302, {
          "set-cookie": this.sessionCookieHeader(token),
          location: "/",
        });
        res.end();
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn("google callback failed", { err: msg });
      redirectWithError(res, msg);
    }
  }

  /** 指定管理员**集合**（`STUDIO_OWNER_EMAILS`/`STUDIO_OWNER_EMAIL`）= 在入口云上创建本
   *  space 的那个账号及其别名（T203）。配了就**取代**「首登即 owner」：只有集合内的邮箱能当
   *  owner，别人哪怕第一个打开也得凭邀请。集合内每个邮箱是独立 Google 账号 = 独立 user 行，
   *  但都提权 owner 并入 admin 组。空集（直连自用主机的老形态）语义一字不变。 */
  private designatedOwners(): ReadonlySet<string> {
    return new Set(this.cfg.ownerEmails.map((e) => e.trim().toLowerCase()).filter(Boolean));
  }

  /** 指定管理员登录时把角色补到位（space 是先开通、后由创建者首次登录才落定身份的）。 */
  private promoteIfDesignated(user: User, email: string): User {
    if (!this.designatedOwners().has(email) || user.role === "owner") {
      if (user.role === "owner") this.ensureAdminMembership(user.id);
      return user;
    }
    this.db.setUserRole(user.id, "owner");
    this.ensureAdminMembership(user.id);
    log.info("designated owner promoted", { email });
    return { ...user, role: "owner" };
  }

  /** Google 回调与 relay 门户断言的入口：准入规则全在 `admitIdentity`。 */
  private upsertGoogleUser(sub: string, email: string, name: string, avatarUrl?: string): User {
    return this.admitIdentity({ googleSub: sub, email, name, avatarUrl });
  }

  /**
   * 准入规则的唯一一份（2026-10-30 自节点从 `upsertGoogleUser` 拆出，Google / relay 门户 / 本地密码三条路共用，规则一字不改）：
   * 已注册用户直接放行（顺带认领可能新增的跨 team 邀请）；指定管理员集合内的邮箱成 owner；没有集合时首用户 = owner（进 admin 组）；
   * 否则必须有未认领邀请（认领即入对应 team）。
   * `googleSub` 缺席 = 密码路：不按 sub 找人、不绑 Google 身份、不改已注册用户的名字。
   * `inviteId` = 凭邀请链接注册：认的是**这一张**邀请（未认领、邮箱对得上、team 仍在），不是这个邮箱名下随便哪张。
   */
  admitIdentity(id: { email: string; name: string; googleSub?: string; avatarUrl?: string; inviteId?: string }): User {
    const { email, name, googleSub: sub, avatarUrl, inviteId } = id;
    const designated = this.designatedOwners();
    // 2026-11-04 用户名制 · 凭链接注册认的是**这一张**邀请（未认领、team 仍在）。链接 token 本身就是凭据，邀请上的邮箱不再是条件：
    // 管理页发的链接邀请没有邮箱（email 空串），受邀人自己起登录名；带邮箱的旧邀请同样放行。认领的始终是这一张（claimLinkInvite）。
    let linkInvite: { id: string } | null = null;
    if (inviteId !== undefined) {
      const invite = this.db.inviteById(inviteId);
      if (!invite || invite.claimedAt !== null || (invite.teamId !== null && !this.db.getTeam(invite.teamId))) throw new AuthError(403, INVITE_LINK_INVALID);
      linkInvite = invite;
    }
    if (sub !== undefined) {
      const bySub = this.db.getUserByGoogleSub(sub);
      if (bySub) {
        // 昵称/头像/邮箱全部跟随 Google 资料
        this.db.bindGoogleIdentity(bySub.id, sub, email, name, avatarUrl);
        this.joinInvitedTeams(bySub.id, email);
        const merged = this.promoteIfDesignated({ ...bySub, name, email, avatarUrl: avatarUrl ?? bySub.avatarUrl }, email);
        return merged;
      }
    }
    const byEmail = this.db.getUserByEmail(email);
    if (byEmail) {
      if (sub === undefined) {
        // review#1 / #2（major）· 密码路（登录 / 凭链接重置 / 凭链接注册）的登录名是本人自己起的，不证明他拥有那个邮箱：
        // 只认领手里这一张链接邀请，**从不**按邮箱批量认领别的 team 的待认领邀请（否则先起个撞邮箱的登录名、再登录一次就蹭进那个 team）。
        // 按邮箱认领只给 Google / 门户路（上面的 bySub 分支与下面的绑定分支：邮箱是身份提供方核过的）。已注册成员进别的 team 走团队面板按用户名直接加。
        if (linkInvite) this.claimLinkInvite(byEmail.id, linkInvite);
        return this.promoteIfDesignated(byEmail, email);
      }
      // review#3（major）· 外部身份（Google / 门户断言）撞上一个**有本地密码**的同邮箱账号：不自动并账。密码路的登录名是本人自起、没核过邮箱，
      // 攻击者可以先用别人的邮箱注册占坑，等本人第一次用 Google 登录就被并进攻击者的账号（攻击者的密码与会话都还在）⇒ 403。
      // 没有密码的同邮箱账号（门户 / Google 自己建的）照旧绑定。
      if (this.db.hasCredential(byEmail.id)) {
        throw new AuthError(403, `An account with the email ${email} already exists with a password. Sign in with that password instead, or ask the owner for a password reset link.`);
      }
      this.db.bindGoogleIdentity(byEmail.id, sub, email, name, avatarUrl);
      this.joinInvitedTeams(byEmail.id, email);
      return this.promoteIfDesignated({ ...byEmail, name, avatarUrl: avatarUrl ?? byEmail.avatarUrl }, email);
    }
    if (designated.size) {
      // 指定了管理员集合：集合内任一邮箱直接成 owner；**其他人不吃「首登即 owner」这条**——
      // 否则谁先打开这个 space 的网址谁就是主人，创建者的所有权形同虚设。
      if (designated.has(email)) {
        const owner = this.db.createUser({ googleSub: sub, email, name, avatarUrl, role: "owner" });
        this.ensureAdminMembership(owner.id);
        return owner;
      }
    } else if (this.db.userCount() === 0) {
      const owner = this.db.createUser({ googleSub: sub, email, name, avatarUrl, role: "owner" });
      this.ensureAdminMembership(owner.id);
      return owner;
    }
    if (!linkInvite && !this.db.hasUnclaimedInvite(email)) {
      // 两条路两句话，status 字面量各写一处（push-updates-preflight R2 从构造点解 AuthError 的状态码，多行 / 变量它解不开）
      if (sub !== undefined) throw new AuthError(403, `This Google account (${email}) is not allowed because it has not been invited. Ask an admin to add you to a team and try again.`);
      throw new AuthError(403, `This account (${email}) has not been invited. Ask an admin for an invite link.`);
    }
    const user = this.db.createUser({ googleSub: sub, email, name, avatarUrl, role: "manager" });
    // review#1（major）· 凭链接注册只入这一张邀请的 team；按邮箱认领全部邀请只给 Google / 门户路（那里的邮箱是身份提供方核过的）
    if (linkInvite) this.claimLinkInvite(user.id, linkInvite);
    else if (sub !== undefined) this.joinInvitedTeams(user.id, email);
    return user;
  }

  /** 2026-11-04 用户名制 · 认领这一张链接邀请并入它的 team（team 已删就只认领；已认领 ⇒ 不动，调用方前面已核过）。 */
  private claimLinkInvite(userId: string, invite: { id: string }): void {
    const claimed = this.db.claimInviteById(invite.id);
    if (claimed?.teamId && this.db.getTeam(claimed.teamId)) this.db.addTeamMember(claimed.teamId, userId);
  }

  private joinInvitedTeams(userId: string, email: string): void {
    for (const teamId of this.db.claimAllInvites(email)) {
      if (this.db.getTeam(teamId)) this.db.addTeamMember(teamId, userId);
    }
  }

  /** A11-2 · App 登录第一步：发一对 S256 PKCE。App 没有 CSPRNG（没装 expo-crypto），verifier 由这里出，只回给发起的这一发。 */
  mobileBegin(): { verifier: string; challenge: string } {
    const verifier = randomBytes(32).toString("base64url");
    return { verifier, challenge: pkceChallengeFor(verifier) };
  }

  /** A11-2 · 兑 code：一次性（对不上 verifier 也当场作废，不给猜第二次）、没过期、sha256(verifier) 等于绑定的 challenge ⇒ 新会话票。 */
  mobileExchange(code: unknown, verifier: unknown): { token: string; user: User } {
    const entry = typeof code === "string" ? this.mobileCodes.get(code) : undefined;
    if (entry) this.mobileCodes.delete(code as string);
    const user = entry && entry.expiresAt > Date.now() && typeof verifier === "string" && safeEqual(pkceChallengeFor(verifier), entry.challenge)
      ? this.db.getUserById(entry.userId)
      : null;
    if (!user) throw new AuthError(400, "Sign-in expired. Please try again.");
    const token = newToken();
    this.db.createToken(user.id, token);
    return { token, user };
  }

  private mintMobileCode(userId: string, challenge: string): string {
    const now = Date.now();
    for (const [c, e] of this.mobileCodes) if (e.expiresAt <= now) this.mobileCodes.delete(c);
    while (this.mobileCodes.size >= MOBILE_CODE_MAX) this.mobileCodes.delete(this.mobileCodes.keys().next().value!);
    const code = randomBytes(24).toString("base64url");
    this.mobileCodes.set(code, { userId, challenge, expiresAt: now + MOBILE_CODE_TTL_MS });
    return code;
  }

  logout(req: IncomingMessage): void {
    const token = this.tokenFromRequest(req);
    if (token) this.db.deleteToken(token);
  }

  cookieHeaderForLogout(): string {
    return `${this.cookieName(COOKIE_NAME)}=; Path=/; HttpOnly; SameSite=Lax${this.secureAttr()}; Max-Age=0`;
  }

  /** HTTPS 公网部署（publicUrl 为 https）：cookie 带 Secure、名字冠 `__Host-`；本地 HTTP 都不带（否则浏览器丢掉 cookie）。
   *  按 URL 解析判（scheme 不分大小写：env `STUDIO_PUBLIC_URL=HTTPS://…` 原样进 cfg，也是 https），与 relay portal 的 `secure` 同一判法。 */
  private secure(): boolean {
    try {
      return new URL(this.cfg.publicUrl ?? "").protocol === "https:";
    } catch {
      return false;
    }
  }

  secureAttr(): string {
    return this.secure() ? "; Secure" : "";
  }

  /**
   * T298 · cookie 的实际名字。HTTPS 部署冠 `__Host-`：浏览器只收带 Secure、Path=/、不带 Domain 的这种 cookie ⇒ 兄弟子域
   * （rsi.am 不在公共后缀表里，各 `<space>.rsi.am` 互为兄弟）用 `Domain=rsi.am` 种不出同名影子；`parseCookies` 同名取最后一个，
   * 影子要是种得进来就会胜出。本地 HTTP 用基名（浏览器不收不带 Secure 的 `__Host-`）。读也只认这一个名字、不回落基名 ——
   * 回落就等于照认影子（代价：改名上线后直连的用户重登一次；经 relay 的由 http.ts 的 relaySignIn 补种）。
   */
  cookieName(base: string): string {
    return this.secure() ? `__Host-${base}` : base;
  }

  /** 会话 token 的 Set-Cookie（web Google 回调 / dev login / relay 签入共用）。 */
  sessionCookieHeader(token: string): string {
    return `${this.cookieName(COOKIE_NAME)}=${token}; Path=/; HttpOnly; SameSite=Lax${this.secureAttr()}; Max-Age=${180 * 24 * 3600}`;
  }

  /** R8-C2 · 预览首帧引导的 Set-Cookie，24 小时。 */
  previewCookieHeader(token: string): string {
    return `${this.cookieName(PREVIEW_COOKIE_NAME)}=${token}; Path=/; HttpOnly; SameSite=Lax${this.secureAttr()}; Max-Age=${24 * 3600}`;
  }
}

export class AuthError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export function parseCookies(header: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    // 坏的百分号编码（`x=%`）会让 decodeURIComponent 抛 URIError —— 这是未登录请求就能带的头，
    // 一枚坏 cookie 只丢它自己，不许连累同一个头里的其余 cookie，更不许抛到调用方（握手 / 请求入口）。
    try {
      out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
    } catch {
      continue;
    }
  }
  return out;
}

/** A11-2 · PKCE（RFC 7636 S256）：challenge = base64url(sha256(verifier))。与 relay 门户（client/relay/src/portal.ts）同口径。 */
function pkceChallengeFor(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

/** start / state 里的 challenge：必须是 32 字节的规范 base64url（43 位）。不是 ⇒ null。 */
function pkceChallengeOf(raw: string | null | undefined): string | null {
  if (typeof raw !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(raw)) return null;
  return Buffer.from(raw, "base64url").toString("base64url") === raw ? raw : null;
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

// ── 2026-10-30 自节点 · 密码哈希与输入收口 ─────────────────────────────

/** `scrypt$N$r$p$<salt b64url>$<key b64url>`；每次新 salt。 */
export function hashPassword(password: string): string {
  const salt = randomBytes(SCRYPT_SALT_BYTES);
  return formatHash(salt, scryptSync(password, salt, SCRYPT_KEY_BYTES, { ...SCRYPT, maxmem: scryptMaxmem(SCRYPT.N, SCRYPT.r) }));
}

/** 2026-10-30 自节点 review#4 · 同一格式的异步版（改密口用：在线程池里算，不堵事件循环）。 */
export function hashPasswordAsync(password: string): Promise<string> {
  const salt = randomBytes(SCRYPT_SALT_BYTES);
  return new Promise((resolve, reject) => {
    scrypt(password, salt, SCRYPT_KEY_BYTES, { ...SCRYPT, maxmem: scryptMaxmem(SCRYPT.N, SCRYPT.r) }, (err, key) => (err ? reject(err) : resolve(formatHash(salt, key))));
  });
}

function formatHash(salt: Buffer, key: Buffer): string {
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString("base64url")}$${key.toString("base64url")}`;
}

/** 库里那行拆出来的参数；格式不对 / 参数越界（被改过的行）⇒ null。 */
function parseStoredHash(stored: string): { N: number; r: number; p: number; salt: Buffer; want: Buffer } | null {
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return null;
  const [N, r, p] = [Number(parts[1]), Number(parts[2]), Number(parts[3])];
  if (!Number.isInteger(N) || N < 2 || (N & (N - 1)) !== 0 || !Number.isInteger(r) || r < 1 || !Number.isInteger(p) || p < 1 || p > 16) return null;
  if (128 * N * r > SCRYPT_MEM_CAP) return null;
  const salt = Buffer.from(parts[4]!, "base64url");
  const want = Buffer.from(parts[5]!, "base64url");
  if (salt.length < 8 || want.length !== SCRYPT_KEY_BYTES) return null;
  return { N, r, p, salt, want };
}

/** 按库里那行自带的参数重算再 timingSafeEqual；格式不对 / 参数越界（被改过的行）⇒ false，不抛。 */
export function verifyPasswordHash(password: string, stored: string): boolean {
  const h = parseStoredHash(stored);
  if (!h) return false;
  const got = scryptSync(password, h.salt, h.want.length, { N: h.N, r: h.r, p: h.p, maxmem: scryptMaxmem(h.N, h.r) });
  return timingSafeEqual(got, h.want);
}

/** 2026-10-30 自节点 review · 同一判法的异步版（登录口用：scrypt 在线程池里算，不堵事件循环）。坏行 ⇒ false，不抛。 */
export function verifyPasswordHashAsync(password: string, stored: string): Promise<boolean> {
  const h = parseStoredHash(stored);
  if (!h) return Promise.resolve(false);
  return new Promise((done) => {
    scrypt(password, h.salt, h.want.length, { N: h.N, r: h.r, p: h.p, maxmem: scryptMaxmem(h.N, h.r) }, (err, got) => done(!err && timingSafeEqual(got, h.want)));
  });
}

/** Node 缺省 maxmem（32 MiB）恰好装不下 N=2^15、r=8（OpenSSL 记账 128·r·(N+2) 再加 B 块 ⇒ memory limit exceeded）：给足再留 1 MiB 余量。 */
function scryptMaxmem(N: number, r: number): number {
  return 128 * r * (N + 2) + 1024 * 1024;
}

function passwordInput(raw: unknown): string {
  if (typeof raw !== "string" || raw.length < PASSWORD_MIN || raw.length > PASSWORD_MAX) {
    throw new AuthError(400, `Password must be ${PASSWORD_MIN} to ${PASSWORD_MAX} characters.`);
  }
  return raw;
}

/**
 * 2026-11-04 用户名制（Ethan：自节点不需要邮箱）· 登录名 = 用户名（2–32 位小写字母 / 数字 / `.` `_` `-`，首位字母或数字）或邮箱。
 * 存进 `users.email` 列、一律小写；首启建 owner、凭链接注册、团队面板按登录名加人都走这一个判据。Space / 母舰仍只认邮箱（Google / 门户路不经这里）。
 */
export const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{1,31}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export function isLoginName(s: string): boolean {
  return USERNAME_RE.test(s) || (s.length <= EMAIL_MAX && EMAIL_RE.test(s));
}
function loginNameInput(raw: unknown): string {
  const login = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (!isLoginName(login)) throw new AuthError(400, "Choose a username of 2-32 lowercase letters, digits, dots, dashes or underscores, or use an email address.");
  return login;
}

/** 显示名：与 `PATCH /api/me` 同一口径（单行、去控制符与 bidi 控制符、折叠空白、封顶 40）—— 名字原样进聊天转写与引擎提示词。 */
export function cleanDisplayName(raw: unknown): string {
  return (typeof raw === "string" ? raw : "")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 40);
}

/**
 * 2026-11-04 自节点 · 给某人铸一枚一次性密码重置 token（32 B base64url，库里只存 sha256，一人一行、再铸就覆盖）。
 * `AuthService.mintPasswordReset`（管理页）与容器里的 node-reset-link.ts（owner 自救）共用这一个函数：两条路写同一张表、同一种形状，
 * `resetPassword` 只认这一种。调用方先确认用户存在。
 */
export function mintResetToken(db: Pick<StudioDb, "setPasswordReset">, userId: string, ttlMs: number): { token: string; expiresAt: number } {
  const token = randomBytes(32).toString("base64url");
  const expiresAt = Date.now() + ttlMs;
  db.setPasswordReset(userId, sha256Hex(token), expiresAt);
  return { token, expiresAt };
}

function sha256Hex(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

/**
 * 2026-10-30 自节点 review#2 · 每邮箱滑窗的键：`email:<sha256 hex>`，定长。从前原样拿请求里的邮箱当键 ——
 * 换着发几十万字的假邮箱（体上限 2 MiB），每把键连同整串留在表里直到 10,000 键清扫。登录与本人改密同一把键（同一邮箱滑窗）。
 */
function emailLimitKey(email: string): string {
  return `email:${sha256Hex(email.slice(0, EMAIL_MAX + 1).toLowerCase())}`;
}

/** setup token 文件里的那枚（64 hex）；没有 / 坏了 ⇒ null。 */
function readSetupToken(path: string): string | null {
  try {
    const raw = readFileSync(path, "utf8").trim();
    return /^[0-9a-f]{64}$/.test(raw) ? raw : null;
  } catch {
    return null;
  }
}

function redirectWithError(res: ServerResponse, message: string): void {
  res.writeHead(302, { location: `/?auth_error=${encodeURIComponent(message)}` });
  res.end();
}
