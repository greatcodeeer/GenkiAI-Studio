/**
 * CDP 网关 —— 席位到 CloakBrowser 的**唯一**通道（2026-09-24 · 租户 uid 隔离 W1，决议 36），3-6 起**听在工作机上**（接入端包里）。
 *
 * 从前 Studio 在控制面回环的 9222 起它、上游再经接入端隧道回到工作机的容器 —— 拆分形态下席位与容器都在工作机，控制面回环上的口席位根本够不着
 *（PROTOCOL §4.4.1 3-5 写明的未做）。现在监听与数据面在这里：席位连 127.0.0.1:<STUDIO_CLOAK_GATEWAY_PORT>（与从前逐字相同的 CLOAK_HOST / CLOAK_PORT），
 * 网关把每个请求带来的单元 token 交给 Studio 验一次（`cloak.admit {token, peerUid, turnKey}` ⇒ `{unit, lv}`：HMAC key 只在控制面，`lv-*` 策略要 db），
 * 然后**本地**连容器（`CLOAK_HOST` / `CLOAK_PORT`，与 tunnel.ts 的 `cloak` 目标同一个落点）—— CDP 字节一个都不过链路。母舰 / 旧形态同一形状（D15）：
 * Studio 不再自己听 9222，接入端环境里有 `STUDIO_CLOAK_GATEWAY_PORT` 就起。
 *
 *  · token = `<单元名>.<HMAC-SHA256(key, 单元名) 前 32 hex>`（shared `CLOAK_TOKEN_RE`；铸 / 验在 Studio `server/src/cloak-gateway.ts`）。这里只按形状取，
 *    形状不对 ⇒ 401 不问；验真的回执按不可信输入再验一遍形状（`cloakAdmitReplyOf`）。Studio 拒（`EAUTH`）⇒ 401，文案与形状不对同一句（S2）；
 *    控制面此刻不在（链路断 / 超时）⇒ 503 `cloak_control_unreachable`；超过 cb 的限速（`ELIMIT`，同一只 `CbRateLimiter`）⇒ 429。
 *    **每个请求问一次**（不按连接缓存）：策略的当下值每次都新鲜 —— 成员被移出后拿着旧 ws 地址连不回去、状态页立刻少一只；一次往返 ≈ 1 ms。
 *    **活着的 `lv-*` 连接每 `LV_RECHECK_MS` 重问一次**（`recheckLiveView`，带握手时的轮 nonce）：握手时的放行只管那一刻，轮结束 / 同意失效后握着旧连接的进程不该还驱动得了
 *    那个人的浏览器 —— 清单里没有了 / token 被拒 ⇒ 关；控制面连续 `LV_UNCONFIRMED_MAX_MS` 答不上来 ⇒ 也关。单元自己的浏览器授权只认 token，不重问。
 *  · token 走 query（`?token=`）：skill 与 Live View 都用 WHATWG WebSocket，加不了请求头。
 *  · 轮 nonce 走 query（`?turn=`，席位 env 的 `GENKIAI_TURN_KEY`）：token 只认得出单元，`lv-*` 要按**轮**判（同一单元里可以同时有几个人的轮），
 *    所以原样放进 `cloak.admit` 的 `turnKey`，回执的 `lv` 就只有那一轮开着的那几只。没带 / 形状不对 ⇒ 当没出示（null）：单元自己的浏览器照常，
 *    `lv-*` 一只都没有。重问（`recheckLiveView`）带握手时的那一枚。
 *  · 三条路：`GET /` 状态页（processes 只留本 ns 的、去前缀，外加放行的 lv-*；proxy 字段去掉账号密码）；`GET /json/version?fingerprint=<id>[&proxy=<url>]`（上游 seed = `<ns>__<id>`；
 *   上游收到的参数只有 fingerprint、验过形状的 proxy、验过形状的身份三项（timezone / locale / platform，`identityQueryOf`）和网关自己按上游 seed 算的
 *   `storage-quota`（`storageQuotaMb`）：cloakserve 把别的参数都转成 Chrome 的 --fingerprint-* 启动参数，席位不能传；
 *    回包 webSocketDebuggerUrl 改指网关并带 token、路径原样；记 uuid → 上游 seed）；`UPGRADE [/fingerprint/<seed>]/devtools/browser/<uuid>`
 *   （路径 seed 须等于记下的；按记住的 seed 当下重核：单元种子看 `<ns>__` 前缀、lv-* 看这次回执里的清单；不认识的 ⇒ 403）。其余 404。
 *  · 对端 uid 只是提示（2-2）：隔离开着时读 /proc/net/tcp 把回环对端的 uid 放进 `cloak.admit`，Studio 拿它与 token 单元的 uid 对一下、对不上记数；
 *    **不据它拒**。uid 本来就只防误伤（威胁模型 S7）。
 *  · `GET /genkiai/online`（平台限定、无 token：对端 uid == 网关自身 uid）与 `POST /genkiai/keep`（token 后）照旧在这里 —— 主机上的回收器单元
 *   （genkiai-cloak-reaper，genkiai-svc）问同一个口；拆分形态的控制面回收器改问 `cloak.online` 帧（同一张表）。保留表落 `<GENKIAI_AGENT_DIR>/cloak-keep.json`。
 *  · A-P4：cloak 按 fingerprint 一只 Chrome，ns 前缀让 A 的 `x` 与 B 的 `x` 是两只 —— tab / cookie 天然分开，不需要 cloak 分 context。
 * 纯判据（seed 映射 / 状态页过滤 / /proc/net/tcp 解析 / token 形状）单独导出，冒烟直验。
 */
import { createHash } from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { connect, type AddressInfo, type Socket } from "node:net";
import { dirname } from "node:path";
import type { Duplex } from "node:stream";
import { LinkError, RateBuckets, type FrameLink } from "@genkiai-studio/shared/agent-link";
import { CB_BODY_MAX_BYTES, CB_RATE_PER_SESSION, CLOAK_ONLINE_MAX, CLOAK_SEED_RE, CLOAK_TOKEN_RE, CLOAK_TURN_KEY_RE, cloakAdmitReplyOf, type CloakGatewayAddress } from "@genkiai-studio/shared/agent-protocol";
import type { Channel } from "./agent.js";
import { createLogger, type Logger } from "./log.js";
import { peerUidFromProcNetTcp } from "./proc-net.js";

export { peerUidFromProcNetTcp };

/** ns 与 id 之间的分隔：单元名里没有下划线，seed 字符集（[A-Za-z0-9_-]）又收它。skills/cloak-browser/cdp.mjs `leaseSeed` 镜像同一形态。 */
export const CLOAK_NS_SEP = "__";
/** W9（决议 43 ④）：平台自用的只读「在线 seed」端点。无 token 面（不给席位用）：只认对端 uid == 网关自身 uid（genkiai-svc）
 *  的回环调用。cloak-reaper（genkiai-svc）用它判孤儿，skills/cloak-browser/cloak-reaper.mjs 镜像同一路径。 */
export const CLOAK_ONLINE_PATH = "/genkiai/online";
/** W9 review #1 [2]：`open --ttl` 的保留声明经网关登记（POST，token 鉴权、按 ns 加前缀）——从前写席位自己 `~/.cloak/keep.json`，
 *  reaper 换成 genkiai-svc 之后读不到（单元 home 0700 + hidepid），TTL 内的浏览器会被当孤儿收掉。表在网关内存 + 接入端目录落盘。 */
export const CLOAK_KEEP_PATH = "/genkiai/keep";
/** 保留声明上限：最长一年（防 until 传个天文数字把浏览器永久钉住）、总条数封顶（一个单元刷指纹也塞不满内存）。 */
const KEEP_MAX_MS = 366 * 24 * 60 * 60_000;
const KEEP_CAP = 2048;
/** 在线表的余留窗口：最后一条连接关掉之后这么久仍报在线（大于回收器 5 分钟一拍，短连接不会漏看）。 */
const ONLINE_LINGER_MS = 10 * 60_000;
/** 余留表的条数上限（在线表整张不超过 `CLOAK_ONLINE_MAX`，否则回执会被当坏形状）。 */
const ONLINE_LINGER_MAX = 1024;
const SEED_RE = /^[A-Za-z0-9_-]{1,120}$/;
const LV_RE = /^lv-/;
/** 席位这一次调用指定的代理（skills/cloak-browser/cdp.mjs `parseProxy` 产出）。cloakserve 把它原样放进 Chrome 的 --proxy-server。长度上限与 `parseProxy` 的 PROXY_SERVER_MAX 相同。网关只验形状：Chrome 不走代理也能访问这些地址，所以不多开任何访问面。 */
const PROXY_PARAM_RE = /^(?=.{1,2048}$)(?:http|https|socks5):\/\/[\x21-\x7e]+$/;
/**
 * 浏览器身份（skills/cloak-browser/cdp.mjs `identityParams`、client/server/src/cloak-upstream.ts `cloakIdentity` 镜像同一套校验）：cloakserve 把它们变成
 * Chrome 的启动参数，所以网关在 fingerprint / proxy 之外**只**多放行这三个，形状不对 ⇒ 400，别的参数一律不转。
 */
const TIMEZONE_PARAM_RE = /^(?=.{1,64}$)[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+){0,2}$/;
const LOCALE_PARAM_RE = /^[A-Za-z]{2,3}(?:-[A-Za-z]{4})?(?:-(?:[A-Za-z]{2}|[0-9]{3}))?$/;
const PLATFORM_PARAMS = new Set(["windows", "macos"]);
function validTimezoneParam(v: string): boolean {
  if (!TIMEZONE_PARAM_RE.test(v)) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: v });
    return true;
  } catch {
    return false;
  }
}
/**
 * `storage-quota`（MB）不收席位送来的值：网关按它真正用的上游 seed 自己算、每次 `/json/version` 都带。cloak 镜像的 Chrome 146 缺省把
 * `navigator.storage.estimate().quota` 报成约 0.45 GB（比 JS 堆上限还小，常见的无痕检测据此判成无痕窗口）；这里给真机上会报的数：
 * 256 GB / 512 GB / 1 TB 系统盘的 60 %，再少 0–3 %，按 seed 固定。与 skills/cloak-browser/cdp.mjs `storageQuotaMb`、
 * client/server/src/cloak-upstream.ts `cloakStorageQuotaMb` 必须逐字节同算法。
 */
const QUOTA_VOLUMES_GIB = [237, 475, 475, 930] as const;
export function storageQuotaMb(seed: string): number {
  const h = createHash("sha256").update(seed).digest();
  const volume = QUOTA_VOLUMES_GIB[h[0]! % QUOTA_VOLUMES_GIB.length]!;
  const trim = 1 - (h.readUInt16BE(1) % 3000) / 100000;
  return Math.floor(volume * 1024 * 0.6 * trim);
}
/** 席位这次送的身份参数 ⇒ 转给上游的查询串（以 `&` 开头）；有一个形状不对 ⇒ null。 */
export function identityQueryOf(params: URLSearchParams): string | null {
  let q = "";
  const tz = params.get("timezone");
  if (tz !== null) {
    if (!validTimezoneParam(tz)) return null;
    q += `&timezone=${encodeURIComponent(tz)}`;
  }
  const locale = params.get("locale");
  if (locale !== null) {
    if (!LOCALE_PARAM_RE.test(locale)) return null;
    q += `&locale=${encodeURIComponent(locale)}`;
  }
  const platform = params.get("platform");
  if (platform !== null) {
    if (!PLATFORM_PARAMS.has(platform)) return null;
    q += `&platform=${platform}`;
  }
  return q;
}
/**
 * 真 cloak（cloakhq/cloakbrowser）回的 webSocketDebuggerUrl 路径是 `/fingerprint/<上游 seed>/devtools/browser/<uuid>`
 * —— 它靠路径里的 seed 把 upgrade 路由到那只 Chrome；裸 `/devtools/browser/<uuid>` 是单 Chrome 的老形状。两种都认：
 * m[1] = 路径里的 seed（可缺），m[2] = uuid（hex+连字符，放宽到 [A-Za-z0-9_-]）。2026-09-25 noah 演练（A-P3）实账：只认裸形状时真上游一律 502。
 */
const WS_PATH_RE = /^(?:\/fingerprint\/([A-Za-z0-9_-]{1,120}))?\/devtools\/browser\/([A-Za-z0-9_-]{1,128})$/;
const ISSUED_CAP = 4096;
/**
 * 5-2 review · 每个回环对端（按 /proc/net/tcp 的 uid；读不到 ⇒ 同一个桶）每秒至多这么多次 `cloak.admit`，在问 Studio **之前**扣：Studio 那头
 * 网关的准入与没带会话 token 的回调共用一个桶（CB_RATE_PER_SESSION / s）—— 一个进程拿随机的合形状 token 灌网关，不许把全机席位的网关都挤成 429。
 * 取那个桶的一半：同机至少还剩一半给别的对端。
 */
const ADMIT_RATE_PER_PEER = CB_RATE_PER_SESSION / 2;
/** 问 Studio 一次准入的期限：控制机就在同一子网，10 s 没回 = 此刻连不上。 */
const ADMIT_TIMEOUT_MS = 10_000;
/** 活着的 lv-* 连接多久重问一次准入：轮结束到连接被关至多这么久（外加一次往返）。按 token 一问，不按连接。 */
const LV_RECHECK_MS = 2_000;
/** 控制面连续这么久没确认过（链路断 / 超时 / 限速 / 坏回执）⇒ 这条 lv-* 连接关掉：答不上来不等于还放行。留得出 Studio 重启的那一段。 */
const LV_UNCONFIRMED_MAX_MS = 60_000;
/**
 * 发给容器的 Host 头：Chrome 的 DevTools HTTP 面只认 IP 或 localhost（防 DNS rebinding）。容器回的 webSocketDebuggerUrl 里的主机名因此没有意义，只取路径
 *（与 Studio 侧 cloak-upstream.ts 的 CLOAK_UPSTREAM_HOST 同一个字面）。
 */
const UPSTREAM_HOST = "localhost";

/** 只解形状、不验真（skill 侧同样只按形状取 ns 做 lease 键）。 */
export function tokenNamespace(token: string | null | undefined): string | null {
  const m = token ? CLOAK_TOKEN_RE.exec(token) : null;
  return m ? m[1]! : null;
}

export function isLiveViewSeed(id: string): boolean {
  return LV_RE.test(id);
}

/** 单元看到的 id → 上游 seed：lv-*（按人的浏览器）原样；其余加 `<ns>__` 前缀。 */
export function upstreamSeed(ns: string, id: string): string {
  return isLiveViewSeed(id) ? id : `${ns}${CLOAK_NS_SEP}${id}`;
}

/** 上游 seed → 本 ns 看到的 id：本 ns 前缀 ⇒ 去前缀；lv-* ⇒ 原样（清单另判）；别人的 ⇒ null。 */
export function localSeed(ns: string, seed: string): string | null {
  const prefix = `${ns}${CLOAK_NS_SEP}`;
  if (seed.startsWith(prefix)) return seed.slice(prefix.length) || null;
  if (isLiveViewSeed(seed)) return seed;
  return null;
}

/**
 * 状态页过滤：`processes` 只留本 ns 的（键与 `.seed` 都去前缀）与放行的 lv-*；`active` 是数字就改成过滤后的个数。
 * 结果表用 null 原型：指纹校验放行的 `__proto__` 这类键落在普通对象上会改原型而不是成为自有条目，
 * 状态页就会把这个浏览器吞掉、席位侧 reap 看不见它（review #5）。
 */
/** 上游状态页的 proxy 字段带解码后的 SOCKS5 账号密码（密码里可以有 @ 和 /，所以截到最后一个 @）。那个口令属于指定代理的那一轮，lv-* 的浏览器又对多个轮可见，这里只留 scheme://host:port。 */
function withoutProxyCredentials(info: Record<string, unknown>): Record<string, unknown> {
  const proxy = info["proxy"];
  return typeof proxy === "string" ? { ...info, proxy: proxy.replace(/^([a-z0-9]+:\/\/).*@/i, "$1") } : info;
}

export function filterStatus(body: unknown, ns: string, lvAllowed: (fingerprint: string) => boolean): unknown {
  if (!body || typeof body !== "object" || Array.isArray(body)) return body;
  const src = (body as { processes?: unknown }).processes;
  const processes: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  if (src && typeof src === "object" && !Array.isArray(src)) {
    for (const [seed, info] of Object.entries(src as Record<string, unknown>)) {
      const local = localSeed(ns, seed);
      if (local === null) continue;
      if (isLiveViewSeed(seed) && !lvAllowed(seed)) continue;
      processes[local] = info && typeof info === "object" && !Array.isArray(info) ? withoutProxyCredentials({ ...(info as Record<string, unknown>), seed: local }) : info;
    }
  }
  const out: Record<string, unknown> = { ...(body as Record<string, unknown>), processes };
  if (typeof out["active"] === "number") out["active"] = Object.keys(processes).length;
  return out;
}

export interface CloakGatewayOptions {
  listenPort: number;
  /** 缺省 127.0.0.1（回环 only：对端 uid 提示只对回环成立，席位 env 里的 CLOAK_HOST 也只许指本机）。 */
  listenHost?: string;
  /** cloak 容器的 CDP 上游（tunnel.ts `cloakUpstreamOf`：接入端自己环境里的 CLOAK_HOST / CLOAK_PORT）。 */
  upstream: { host: string; port: number };
  /** 保留声明（seed → keepUntil ms）的落盘路径（`<GENKIAI_AGENT_DIR>/cloak-keep.json`，0600）；不给 ⇒ 只在内存（冒烟）。 */
  keepFile?: string;
  /** 隔离开着 ⇒ 每个请求把回环对端的 uid（/proc/net/tcp）交给 Studio 当提示；关着 ⇒ 一律 null。 */
  peerUid: boolean;
  /** 对端 uid 的表：缺省 /proc/net/tcp（冒烟指夹具）。 */
  procNetTcpFile?: string;
  /** 冒烟注入；缺省网关自身进程 uid（genkiai-svc）。平台在线表端点用它认「调用方 == 平台」。 */
  ownUid?: () => number;
  admitTimeoutMs?: number;
  /** 冒烟注入；缺省 LV_RECHECK_MS / LV_UNCONFIRMED_MAX_MS。 */
  lvRecheckMs?: number;
  lvUnconfirmedMaxMs?: number;
  /** 冒烟注入；缺省 ONLINE_LINGER_MS。 */
  onlineLingerMs?: number;
  log?: Logger;
}

/** `lvPending`：控制面这一次答不出 lv-* 清单（Studio 刚起、还没把上一个进程的轮接回）—— lv-* 请求回 503 稍后再来，不当「不可见」拒成 403。 */
type Auth = { ok: true; ns: string; token: string; turnKey: string | null; peerUid: number | null; lv: ReadonlySet<string>; lvPending: boolean } | { ok: false; status: number; code: string };

/** 一条活着的 lv-* 连接：握手时的 token / 轮 nonce / 对端 uid（重问时原样带上）与控制面上一次确认它仍放行的时刻。 */
interface LiveViewConn {
  socket: Duplex;
  ns: string;
  token: string;
  turnKey: string | null;
  peerUid: number | null;
  seed: string;
  confirmedAt: number;
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

export class CloakGatewayChannel implements Channel {
  readonly prefix = "cloak";
  readonly capabilities = ["cloak.online"] as const;
  /** 诊断：问 Studio 的准入被拒 / 控制面不在 / 回执坏形状 / 本地限速各几次（只记数，不记 token）；`lvRevoked` = 重问后被关掉的 lv-* 连接数。 */
  readonly stats = { refused: 0, controlUnreachable: 0, badReply: 0, rateLimited: 0, lvRevoked: 0 };
  private readonly server: http.Server;
  private readonly sockets = new Set<Duplex>();
  /** 发出去的 browser uuid → **上游 seed**（插入序；满了淘汰最老的）。uuid 只是"我们见过这只浏览器"的记号，不是授权：
   *  upgrade 时按 seed 当下重核 —— 单元种子看 `<ns>__` 前缀、lv-* 看这次准入回执里的清单（成员被移出后拿着旧 ws 地址不能再连回去）。 */
  private readonly issued = new Map<string, string>();
  /** W9（决议 43 ④）：每个上游 seed 当前的活连接数（upgrade 成功 +1、socket close −1）—— 回收器判「在用」的权威在线表。 */
  private readonly liveBySeed = new Map<string, number>();
  /** seed → 最后一条连接关掉的时刻：`ONLINE_LINGER_MS` 内仍报在线 —— 一次 step 的短连接落在回收器两拍之间也看得见（2 小时规则的活动）。
   *  有界：读时清过期的，条数到 `ONLINE_LINGER_MAX` 挤掉最老的。 */
  private readonly closedAt = new Map<string, number>();
  /** 活着的 lv-* 连接（见 recheckLiveView）；有才起定时器，空了就停。 */
  private readonly lvConns = new Set<LiveViewConn>();
  private lvTimer: NodeJS.Timeout | null = null;
  /** 重问还没回的那一组（token + 轮 nonce）：下一拍不给它叠第二问（别的组照问）。 */
  private readonly lvAsking = new Set<string>();
  /** W9 review #1 [2]：`open --ttl` 的保留声明（上游 seed → keepUntil epoch ms）；过期条目读时剪掉；落盘到 keepFile（接入端重启不丢）。 */
  private readonly keeps = new Map<string, number>();
  private listening = false;
  private link: FrameLink | null = null;
  private readonly log: Logger;
  /** 按对端 uid 的准入限速（见 ADMIT_RATE_PER_PEER）。 */
  private readonly admitRate = new RateBuckets(ADMIT_RATE_PER_PEER);

  constructor(private readonly opts: CloakGatewayOptions) {
    this.log = opts.log ?? createLogger("cloak-gateway");
    this.loadKeeps();
    this.server = http.createServer((req, res) => {
      // 处理器是 async：任何漏网的 reject 都要落成一个回包，不能让请求悬着
      this.handleHttp(req, res).catch((err: unknown) => {
        this.log.error("request handler failed", { err: String(err) });
        if (res.headersSent) res.destroy();
        else json(res, 502, { code: "cloak_gateway_error" });
      });
    });
    this.server.on("upgrade", (req, socket, head) => {
      // 第一句就挂 error：node 交出升级的 socket 时已摘掉自己的 error 监听，下面的 await 期间对端一个 RST 就是进程级异常（接入端整个退出）
      socket.on("error", (err) => this.log.debug("upgrade socket error", { err: err.message }));
      this.handleUpgrade(req, socket, head).catch((err: unknown) => {
        this.log.error("upgrade handler failed", { err: String(err) });
        socket.destroy();
      });
    });
  }

  get host(): string {
    return this.opts.listenHost ?? "127.0.0.1";
  }

  /** 监听端口（listenPort 为 0 时拿实际分到的）。 */
  get port(): number {
    return this.listening ? (this.server.address() as AddressInfo).port : this.opts.listenPort;
  }

  /** 进 `hello.host.cloakGateway`：听上了才报（Studio 据此填席位的 CLOAK_HOST / CLOAK_PORT）。 */
  address(): CloakGatewayAddress | null {
    return this.listening ? { host: this.host, port: this.port } : null;
  }

  linkUp(link: FrameLink): void {
    this.link = link;
  }

  linkDown(): void {
    // 已升级的 CDP 连接照跑（数据不过链路）；新请求在链路回来之前 503。lv-* 连接等不到确认超过 LV_UNCONFIRMED_MAX_MS 会被关（recheckLiveView）
    this.link = null;
  }

  request(t: string, id: string, _frame: Record<string, unknown>, link: FrameLink): void {
    if (t !== "cloak.online") {
      link.fail(id, "EBADFRAME", `unknown ${t}`);
      return;
    }
    link.reply(id, { seeds: this.onlineSeeds(), keeps: this.keepMap() });
  }

  /** 听上。端口被占（EADDRINUSE）按 `retries` × `delayMs` 重试 —— 进程重启的短暂重叠（老 Studio 还占着 9222）；重试用尽仍被占 ⇒ 抛给调用方（接入端拒启，决议 37）。 */
  async start(opts: { retries?: number; delayMs?: number } = {}): Promise<void> {
    const retries = opts.retries ?? 0;
    const delayMs = opts.delayMs ?? 500;
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.listenOnce();
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "EADDRINUSE" || attempt >= retries) throw err;
        if (attempt === 0) this.log.warn("port busy — retrying", { port: this.opts.listenPort, retries, delayMs });
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
  }

  private listenOnce(): Promise<void> {
    return new Promise((resolve, reject) => {
      const onError = (err: Error): void => {
        this.server.removeListener("listening", onListening);
        reject(err);
      };
      const onListening = (): void => {
        this.server.removeListener("error", onError);
        this.listening = true;
        this.log.info("listening", { host: this.host, port: this.port, upstream: `${this.opts.upstream.host}:${this.opts.upstream.port}`, peerUid: this.opts.peerUid });
        resolve();
      };
      this.server.once("error", onError);
      this.server.once("listening", onListening);
      this.server.listen(this.opts.listenPort, this.host);
    });
  }

  close(): Promise<void> {
    return new Promise((resolve) => {
      for (const s of this.sockets) s.destroy();
      this.sockets.clear();
      this.lvConns.clear();
      if (this.lvTimer) clearInterval(this.lvTimer);
      this.lvTimer = null;
      this.server.closeAllConnections();
      this.server.close(() => resolve());
      this.listening = false;
    });
  }

  /**
   * 准入：token 形状对 ⇒ 问 Studio（`cloak.admit`），回执按形状再验 ⇒ 这个单元（ns）与它此刻看得见的 lv-*。
   * 形状不对 / Studio 拒 ⇒ 401（同一句话，S2）；控制面不在 / 超时 ⇒ 503；限速 ⇒ 429；回执坏形状 ⇒ 502。
   */
  private async authenticate(req: IncomingMessage): Promise<Auth> {
    const url = new URL(req.url ?? "/", "http://cloak-gateway");
    const token = url.searchParams.get("token");
    if (!token) return { ok: false, status: 401, code: "cloak_token_required" };
    if (!CLOAK_TOKEN_RE.test(token)) return { ok: false, status: 401, code: "cloak_token_invalid" };
    const link = this.link;
    if (!link || link.isClosed) {
      this.stats.controlUnreachable++;
      return { ok: false, status: 503, code: "cloak_control_unreachable" };
    }
    // 轮 nonce 只按形状取（哪一轮由控制面判）；没带 / 形状不对 ⇒ null，lv-* 一只都拿不到
    const turnRaw = url.searchParams.get("turn");
    const turnKey = turnRaw && CLOAK_TURN_KEY_RE.test(turnRaw) ? turnRaw : null;
    const peerUid = this.peerUidOf(req);
    const bucket = String(peerUid ?? "");
    const now = Date.now();
    if (!this.admitRate.peek(bucket, now)) {
      this.stats.rateLimited++;
      return { ok: false, status: 429, code: "cloak_rate_limited" };
    }
    this.admitRate.take(bucket, now);
    let reply: Record<string, unknown>;
    try {
      reply = await link.request("cloak.admit", { token, peerUid, turnKey }, this.opts.admitTimeoutMs ?? ADMIT_TIMEOUT_MS);
    } catch (err) {
      const code = err instanceof LinkError ? err.code : "EIO";
      if (code === "EAUTH") {
        this.stats.refused++;
        return { ok: false, status: 401, code: "cloak_token_invalid" };
      }
      if (code === "ELIMIT") return { ok: false, status: 429, code: "cloak_rate_limited" };
      this.stats.controlUnreachable++;
      this.log.warn("control plane did not answer the admit request", { code });
      return { ok: false, status: 503, code: "cloak_control_unreachable" };
    }
    const admitted = cloakAdmitReplyOf(reply);
    if (!admitted) {
      this.stats.badReply++;
      this.log.warn("control plane admit reply malformed");
      return { ok: false, status: 502, code: "cloak_control_malformed" };
    }
    return { ok: true, ns: admitted.unit, token, turnKey, peerUid, lv: new Set(admitted.lv), lvPending: admitted.lvPending };
  }

  /**
   * 握手时的放行只说明那一刻这只 lv-* 对出示的那一轮开着（这一轮替那个人跑 / 那个人在这一轮点过同意）。轮结束之后，握着旧连接的进程
   *（跨轮存活的后台脚本）不该还驱动得了那个人已登录的浏览器 —— 所以活着的 lv-* 连接按 token + 轮 nonce 分组定期重问 `cloak.admit`：
   * 清单里没有了 / token 被拒 ⇒ 关；控制面答不上来（链路断、超时、限速、坏回执）⇒ 这一拍不动，连续 `LV_UNCONFIRMED_MAX_MS` 没确认过 ⇒ 关。
   * 不过本地的按对端限速（平台自己发起，每组每拍一问）；Studio 那头的限速照过 —— 被挤掉的重问落在「没确认」上，不会因此留住连接。
   *
   * 两条互不等待：**过期每拍先扫一遍**（同步，不等任何在途的重问）；各组 **并行**问，一组的问还没回，下一拍只跳过它自己。
   * 从前是按 token 串行、整拍互斥 —— admit 一直超时（每个最长 `ADMIT_TIMEOUT_MS`）时 N 个 token 的死线被拖到约 60 + 10N s。
   * 确认时刻记的是**发问那一刻**（不是回执到的那一刻）：回执说的是发问之后某一刻的状态，往早里记只会早关不会晚关。
   */
  private async recheckLiveView(): Promise<void> {
    const maxMs = this.opts.lvUnconfirmedMaxMs ?? LV_UNCONFIRMED_MAX_MS;
    const now = Date.now();
    for (const c of [...this.lvConns]) {
      if (now - c.confirmedAt >= maxMs) this.revokeLiveView(c, "control plane did not confirm it in time");
    }
    // 组键：token 与轮 nonce 的字符集里都没有空格
    const byTurn = new Map<string, LiveViewConn[]>();
    for (const c of this.lvConns) {
      const key = `${c.token} ${c.turnKey ?? ""}`;
      if (this.lvAsking.has(key)) continue;
      const group = byTurn.get(key);
      if (group) group.push(c);
      else byTurn.set(key, [c]);
    }
    await Promise.all(
      [...byTurn].map(async ([key, conns]) => {
        this.lvAsking.add(key);
        try {
          const askedAt = Date.now();
          const lv = await this.liveViewNow(conns[0]!.token, conns[0]!.turnKey, conns[0]!.peerUid);
          if (lv === "unconfirmed") return; // 这一拍不动；过期由每拍开头那一遍判
          for (const c of conns) {
            if (lv?.has(c.seed)) c.confirmedAt = Math.max(c.confirmedAt, askedAt);
            else this.revokeLiveView(c, lv ? "no longer open to this turn" : "token refused");
          }
        } finally {
          this.lvAsking.delete(key);
        }
      }),
    );
  }

  /** 这个 token 的单元里、这枚轮 nonce 指的那一轮此刻开着的 lv-*：清单 / null（token 被拒）/ "unconfirmed"（控制面这一拍答不上来）。 */
  private async liveViewNow(token: string, turnKey: string | null, peerUid: number | null): Promise<ReadonlySet<string> | null | "unconfirmed"> {
    const link = this.link;
    if (!link || link.isClosed) return "unconfirmed";
    try {
      const admitted = cloakAdmitReplyOf(await link.request("cloak.admit", { token, peerUid, turnKey }, this.opts.admitTimeoutMs ?? ADMIT_TIMEOUT_MS));
      // lvPending：控制面答不出（开机对账还没完成）⇒ 与链路断 / 超时同款「这一拍没确认」—— 不是清单空了；LV_UNCONFIRMED_MAX_MS 内不关
      return admitted && !admitted.lvPending ? new Set(admitted.lv) : "unconfirmed";
    } catch (err) {
      return err instanceof LinkError && err.code === "EAUTH" ? null : "unconfirmed";
    }
  }

  private revokeLiveView(conn: LiveViewConn, why: string): void {
    if (!this.lvConns.has(conn)) return;
    this.stats.lvRevoked++;
    this.log.warn("live view connection closed", { ns: conn.ns, fingerprint: conn.seed, why });
    this.unwatchLiveView(conn);
    conn.socket.destroy();
  }

  private watchLiveView(conn: LiveViewConn): void {
    this.lvConns.add(conn);
    if (this.lvTimer) return;
    this.lvTimer = setInterval(() => {
      this.recheckLiveView().catch((err: unknown) => this.log.error("live view recheck failed", { err: String(err) }));
    }, this.opts.lvRecheckMs ?? LV_RECHECK_MS);
    this.lvTimer.unref();
  }

  private unwatchLiveView(conn: LiveViewConn): void {
    if (!this.lvConns.delete(conn) || this.lvConns.size > 0 || !this.lvTimer) return;
    clearInterval(this.lvTimer);
    this.lvTimer = null;
  }

  /** 对端回环 socket 的 uid（/proc/net/tcp）：隔离关着 / 非回环 / 表读不到 ⇒ null。只是交给 Studio 的提示（与本地限速的分桶）。 */
  private peerUidOf(req: IncomingMessage): number | null {
    return this.opts.peerUid ? this.loopbackPeerUid(req) : null;
  }

  /** 回环对端的 uid（非回环 / 表读不到 ⇒ null）：Studio 的提示与平台在线表的「调用方 == 平台」都读它。 */
  private loopbackPeerUid(req: IncomingMessage): number | null {
    const peerPort = req.socket.remotePort;
    if (!peerPort || !/^(127\.0\.0\.1|::ffff:127\.0\.0\.1)$/.test(req.socket.remoteAddress ?? "")) return null;
    try {
      return peerUidFromProcNetTcp(readFileSync(this.opts.procNetTcpFile ?? "/proc/net/tcp", "utf8"), peerPort, this.port);
    } catch (err) {
      this.log.debug("peer uid table unreadable", { err: String(err) });
      return null;
    }
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url0 = new URL(req.url ?? "/", "http://cloak-gateway");
    // W9（决议 43 ④）：平台只读在线表 —— 在 token 鉴权**之前**分流，因为它不吃 token：只认对端 uid == 网关自身 uid（genkiai-svc）的回环调用。
    if (url0.pathname === CLOAK_ONLINE_PATH) return this.platformOnline(req, res);
    const auth = await this.authenticate(req);
    if (!auth.ok) return json(res, auth.status, { code: auth.code });
    if (url0.pathname === CLOAK_KEEP_PATH) return this.keep(auth, req, url0, res);
    if (req.method !== "GET") return json(res, 405, { code: "method_not_allowed" });
    if (url0.pathname === "/") return this.status(auth, res);
    if (url0.pathname === "/json/version") return this.version(auth, url0, res);
    return json(res, 404, { code: "not_found" });
  }

  /** W9（决议 43 ④）：平台只读在线表。无 token —— 只认对端 uid == 网关自身 uid（genkiai-svc）的回环调用。 */
  private platformOnline(req: IncomingMessage, res: ServerResponse): void {
    if (req.method !== "GET") return json(res, 405, { code: "method_not_allowed" });
    const own = (this.opts.ownUid ?? (() => (typeof process.getuid === "function" ? process.getuid() : -1)))();
    const peer = this.loopbackPeerUid(req);
    if (own < 0 || peer === null || peer !== own) {
      this.log.warn("/genkiai/online rejected (not the platform uid)", { peer, own });
      return json(res, 403, { code: "cloak_platform_only" });
    }
    return json(res, 200, { seeds: this.onlineSeeds(), keeps: this.keepMap() });
  }

  /** 回收器判孤儿的权威在线表（决议 43 ④，升序）：当前有活连接的上游 seed，加上最后一条连接关闭还不到 `ONLINE_LINGER_MS` 的 seed
   *  （两拍之间开了又关的短连接，回收器也看得到）。过期的余留在这里清掉；回执至多 `CLOAK_ONLINE_MAX` 个，活连接优先。 */
  onlineSeeds(now = Date.now()): string[] {
    for (const [seed, at] of this.closedAt) {
      if (now - at < (this.opts.onlineLingerMs ?? ONLINE_LINGER_MS)) break; // 按关闭先后排：第一条没过期，后面的都没过期
      this.closedAt.delete(seed);
    }
    const out = new Set([...this.liveBySeed.entries()].filter(([, n]) => n > 0).map(([seed]) => seed));
    // 活连接优先；余留的按最近关闭的先补，补到回执上限为止
    for (const seed of [...this.closedAt.keys()].reverse()) {
      if (out.size >= CLOAK_ONLINE_MAX) break;
      out.add(seed);
    }
    return [...out].sort();
  }

  /** 未过期的保留声明（上游 seed → keepUntil ms）；过期的顺手剪掉（变了就落盘）。 */
  keepMap(now = Date.now()): Record<string, number> {
    let changed = false;
    const out: Record<string, number> = {};
    for (const [seed, until] of this.keeps) {
      if (until <= now) {
        this.keeps.delete(seed);
        changed = true;
      } else out[seed] = until;
    }
    if (changed) this.saveKeeps();
    return out;
  }

  /**
   * `POST /genkiai/keep?fingerprint=<id>&until=<epoch ms>&token=…` —— 单元为自己的一只浏览器登记保留到期点；`until` ≤ 现在 ⇒ 撤销（close 用）。
   * seed 按 ns 加前缀（与 /json/version 同一把尺子：lv-* 要在放行清单里），别的单元的浏览器登记不上。上限：一年 / KEEP_CAP 条。回包 `{ seed, until }`（撤销时 until = 0）。
   */
  private keep(auth: Auth & { ok: true }, req: IncomingMessage, url: URL, res: ServerResponse): void {
    if (req.method !== "POST") return json(res, 405, { code: "method_not_allowed" });
    const id = url.searchParams.get("fingerprint") ?? "";
    if (!id) return json(res, 400, { code: "cloak_fingerprint_required" });
    if (!SEED_RE.test(id)) return json(res, 400, { code: "cloak_fingerprint_invalid" });
    if (isLiveViewSeed(id) && auth.lvPending) return json(res, 503, { code: "cloak_control_unreachable" });
    if (isLiveViewSeed(id) && !auth.lv.has(id)) return json(res, 403, { code: "cloak_fingerprint_forbidden" });
    const untilRaw = url.searchParams.get("until") ?? "";
    if (!/^[0-9]{1,16}$/.test(untilRaw)) return json(res, 400, { code: "cloak_keep_until_invalid" });
    const now = Date.now();
    const until = Math.min(Number(untilRaw), now + KEEP_MAX_MS);
    const seed = upstreamSeed(auth.ns, id);
    this.keepMap(now); // 先剪过期的，再算上限
    if (until <= now) {
      if (this.keeps.delete(seed)) this.saveKeeps();
      return json(res, 200, { seed, until: 0 });
    }
    if (!this.keeps.has(seed) && this.keeps.size >= KEEP_CAP) return json(res, 429, { code: "cloak_keep_full" });
    this.keeps.set(seed, until);
    this.saveKeeps();
    return json(res, 200, { seed, until });
  }

  private loadKeeps(): void {
    if (!this.opts.keepFile) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.opts.keepFile, "utf8"));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") this.log.warn("keep file unreadable — starting empty", { file: this.opts.keepFile, err: String(err) });
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    const now = Date.now();
    for (const [seed, until] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof until === "number" && Number.isFinite(until) && until > now && CLOAK_SEED_RE.test(seed)) this.keeps.set(seed, until);
    }
  }

  /** 落盘（0600，临时文件 + rename）；写不动只告警 —— 保留表丢了最坏是 TTL 内被收，不挡网关。 */
  private saveKeeps(): void {
    const file = this.opts.keepFile;
    if (!file) return;
    try {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.keeps)), { mode: 0o600 });
      renameSync(tmp, file);
    } catch (err) {
      this.log.warn("keep file not written", { file, err: String(err) });
    }
  }

  // ─── 上游（本地容器）────────────────────────────────────────────────

  /** 到容器 CDP 端口的一条本地连接（关 Nagle：CDP 的小帧不攒包，与 tunnel.ts 同一条纪律）。 */
  private connectUpstream(): Socket {
    const sock = connect({ host: this.opts.upstream.host, port: this.opts.upstream.port });
    sock.setNoDelay(true);
    return sock;
  }

  /** 经上游发一个 GET（状态页 / `/json/version`）。正文上限 `CB_BODY_MAX_BYTES`；超时 / 断流 / 超上限 ⇒ reject。 */
  private upstreamGet(path: string, timeoutMs: number): Promise<{ status: number; contentType: string | null; text: string }> {
    return new Promise((resolve, reject) => {
      const req = http.request(
        { createConnection: () => this.connectUpstream() as never, host: UPSTREAM_HOST, path, method: "GET", headers: { connection: "close" } },
        (res) => {
          const chunks: Buffer[] = [];
          let bytes = 0;
          res.on("data", (c: Buffer) => {
            bytes += c.length;
            if (bytes > CB_BODY_MAX_BYTES) return req.destroy(new Error(`cloak ${path.split("?")[0]}: body over ${CB_BODY_MAX_BYTES} bytes`));
            chunks.push(c);
          });
          res.on("end", () => resolve({ status: res.statusCode ?? 502, contentType: res.headers["content-type"] ?? null, text: Buffer.concat(chunks).toString("utf8") }));
          res.on("error", reject);
          res.on("aborted", () => reject(new Error(`cloak ${path.split("?")[0]}: response aborted`)));
        },
      );
      const timer = setTimeout(() => req.destroy(new Error(`cloak ${path.split("?")[0]}: no answer within ${timeoutMs}ms`)), timeoutMs);
      timer.unref();
      req.on("close", () => clearTimeout(timer));
      req.on("error", reject);
      req.end();
    });
  }

  private async status(auth: Auth & { ok: true }, res: ServerResponse): Promise<void> {
    let body: unknown;
    try {
      const r = await this.upstreamGet("/", 8_000);
      if (r.status < 200 || r.status >= 300) return json(res, 502, { code: "cloak_upstream_status", status: r.status });
      body = JSON.parse(r.text);
    } catch (err) {
      this.log.warn("upstream status unreachable", { err: String(err) });
      return json(res, 502, { code: "cloak_upstream_unreachable" });
    }
    return json(res, 200, filterStatus(body, auth.ns, (fp) => auth.lv.has(fp)));
  }

  private async version(auth: Auth & { ok: true }, url: URL, res: ServerResponse): Promise<void> {
    const id = url.searchParams.get("fingerprint") ?? "";
    if (!id) return json(res, 400, { code: "cloak_fingerprint_required", message: "the gateway serves fingerprinted browsers only (pass --id)" });
    if (!SEED_RE.test(id)) return json(res, 400, { code: "cloak_fingerprint_invalid" });
    if (isLiveViewSeed(id) && auth.lvPending) {
      this.log.info("live view visibility not known yet — control plane still reconciling", { ns: auth.ns, fingerprint: id });
      return json(res, 503, { code: "cloak_control_unreachable" });
    }
    if (isLiveViewSeed(id) && !auth.lv.has(id)) {
      this.log.warn("live view browser not open to this turn", { ns: auth.ns, fingerprint: id, turnPresented: auth.turnKey !== null });
      return json(res, 403, { code: "cloak_fingerprint_forbidden" });
    }
    const proxy = url.searchParams.get("proxy");
    if (proxy !== null && !PROXY_PARAM_RE.test(proxy)) return json(res, 400, { code: "cloak_proxy_invalid" });
    const identity = identityQueryOf(url.searchParams);
    if (identity === null) return json(res, 400, { code: "cloak_identity_invalid" });
    const seed = upstreamSeed(auth.ns, id);
    let r: Awaited<ReturnType<CloakGatewayChannel["upstreamGet"]>>;
    try {
      r = await this.upstreamGet(`/json/version?fingerprint=${encodeURIComponent(seed)}${proxy === null ? "" : `&proxy=${encodeURIComponent(proxy)}`}${identity}&storage-quota=${storageQuotaMb(seed)}`, 15_000); // 头到了正文断掉 / 超时也在这里落成 502
    } catch (err) {
      this.log.warn("upstream /json/version unreachable", { err: String(err) });
      return json(res, 502, { code: "cloak_upstream_unreachable" });
    }
    const text = r.text;
    if (r.status < 200 || r.status >= 300) {
      res.writeHead(r.status, { "content-type": r.contentType ?? "text/plain", "cache-control": "no-store" });
      res.end(text);
      return;
    }
    let info: Record<string, unknown>;
    try {
      info = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return json(res, 502, { code: "cloak_upstream_malformed" });
    }
    let path = "";
    try {
      path = new URL(typeof info["webSocketDebuggerUrl"] === "string" ? info["webSocketDebuggerUrl"] : "").pathname;
    } catch {
      /* 下面按形状拒 */
    }
    const m = WS_PATH_RE.exec(path);
    if (!m) return json(res, 502, { code: "cloak_upstream_malformed", message: "no usable webSocketDebuggerUrl" });
    // 路径里带 seed 的话必须就是我们问的那只（上游答非所问 ⇒ 当坏包，不能把别人的浏览器记到这个 uuid 名下）
    if (m[1] !== undefined && m[1] !== seed) return json(res, 502, { code: "cloak_upstream_malformed", message: "webSocketDebuggerUrl names another seed" });
    this.remember(m[2]!, seed);
    const rewritten = new URL(`ws://${this.host}:${this.port}${path}`);
    rewritten.searchParams.set("token", auth.token);
    // upgrade 是另一条新请求、另一次准入：轮 nonce 跟着地址走，lv-* 的 ws 才接得上
    if (auth.turnKey) rewritten.searchParams.set("turn", auth.turnKey);
    return json(res, 200, { ...info, webSocketDebuggerUrl: rewritten.toString() });
  }

  private remember(uuid: string, seed: string): void {
    this.issued.delete(uuid);
    if (this.issued.size >= ISSUED_CAP) {
      const oldest = this.issued.keys().next().value;
      if (oldest !== undefined) this.issued.delete(oldest);
    }
    this.issued.set(uuid, seed);
  }

  /** upgrade 的准入：这只浏览器（按上游 seed）此刻对这个单元可见吗（lv-* 看这次回执里的清单）。 */
  private browserVisible(auth: Auth & { ok: true }, seed: string | undefined): boolean {
    if (seed === undefined) return false;
    if (isLiveViewSeed(seed)) return !auth.lvPending && auth.lv.has(seed);
    return seed.startsWith(`${auth.ns}${CLOAK_NS_SEP}`);
  }

  private async handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const reject = (status: number, code: string): void => {
      socket.write(`HTTP/1.1 ${status} ${code}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      socket.destroy();
    };
    const auth = await this.authenticate(req);
    if (!auth.ok) return reject(auth.status, auth.code);
    if (socket.destroyed) return;
    const url = new URL(req.url ?? "/", "http://cloak-gateway");
    const m = WS_PATH_RE.exec(url.pathname);
    if (!m) return reject(404, "not_found");
    const seed = this.issued.get(m[2]!);
    // 路径原样转上游、上游按路径里的 seed 路由 ⇒ 路径 seed 必须等于这个 uuid 发出时记下的 seed，
    // 否则单元拿自己的 uuid 配别人的 seed 前缀就能让上游把连接路由到别人的 Chrome（Chrome 会因 uuid 不对拒掉，但不靠它）。
    if (m[1] !== undefined && m[1] !== seed) {
      this.log.warn("ws path seed does not match the issued uuid", { ns: auth.ns, pathSeed: m[1], known: seed !== undefined });
      return reject(403, "cloak_browser_forbidden");
    }
    if (!this.browserVisible(auth, seed)) {
      this.log.warn("ws for a browser not visible to this unit or turn", { ns: auth.ns, known: seed !== undefined, turnPresented: auth.turnKey !== null });
      return reject(403, "cloak_browser_forbidden");
    }
    this.sockets.add(socket);
    // W9（决议 43 ④）：这只 seed 活连接 +1 / 关闭 −1，喂平台在线表。seed 一定有值（browserVisible 已过）。
    const liveSeed = seed!;
    this.liveBySeed.set(liveSeed, (this.liveBySeed.get(liveSeed) ?? 0) + 1);
    const lvConn: LiveViewConn | null = isLiveViewSeed(liveSeed) ? { socket, ns: auth.ns, token: auth.token, turnKey: auth.turnKey, peerUid: auth.peerUid, seed: liveSeed, confirmedAt: Date.now() } : null;
    if (lvConn) this.watchLiveView(lvConn);
    socket.on("close", () => {
      this.sockets.delete(socket);
      if (lvConn) this.unwatchLiveView(lvConn);
      const n = (this.liveBySeed.get(liveSeed) ?? 0) - 1;
      if (n > 0) this.liveBySeed.set(liveSeed, n);
      else {
        this.liveBySeed.delete(liveSeed);
        this.closedAt.delete(liveSeed);
        this.closedAt.set(liveSeed, Date.now());
        while (this.closedAt.size > ONLINE_LINGER_MAX) this.closedAt.delete(this.closedAt.keys().next().value!);
      }
    });
    const headers: Record<string, string | string[] | undefined> = { ...req.headers, host: UPSTREAM_HOST };
    // 升级请求跑在到容器的本地连接上；101 之后同一条连接就是 CDP 字节流，下面双向 pipe —— 字节不过链路
    const upstream = http
      .request({ createConnection: () => this.connectUpstream() as never, host: UPSTREAM_HOST, path: url.pathname, method: "GET", headers })
      .on("upgrade", (upRes, upSocket, upHead) => {
        // 上游还没应答时这条连接就被关了（重问撤掉 / 对端走了）：close 已经发过，下面挂的 done 不会再触发 ⇒ 这里收掉上游那一头
        if (socket.destroyed) return void upSocket.destroy();
        const lines = ["HTTP/1.1 101 Switching Protocols"];
        for (const [k, v] of Object.entries(upRes.headers)) {
          if (Array.isArray(v)) for (const vv of v) lines.push(`${k}: ${vv}`);
          else if (v !== undefined) lines.push(`${k}: ${v}`);
        }
        socket.write(lines.join("\r\n") + "\r\n\r\n");
        if (upHead.length) socket.write(upHead);
        if (head.length) upSocket.write(head);
        upSocket.pipe(socket);
        socket.pipe(upSocket);
        let detached = false;
        const done = (): void => {
          if (detached) return;
          detached = true;
          upSocket.destroy();
          socket.destroy();
        };
        socket.on("close", done);
        socket.on("error", done);
        upSocket.on("close", done);
        upSocket.on("error", done);
      })
      .on("response", (upRes) => reject(upRes.statusCode ?? 502, "cloak_upstream_refused"))
      .on("error", (err) => {
        this.log.warn("upstream ws unreachable", { err: err.message });
        reject(502, "cloak_upstream_unreachable");
      });
    upstream.end();
  }
}
