/**
 * 同源闸 —— 靠**环境凭证**（SameSite=Lax 会话 cookie / relay 门户断言）认人的写请求与 WS 握手（`/ws`、设备预览手势通道），只认本源页面发出的。
 *
 * 病灶：`rsi.am` 不在 Public Suffix List 上 ⇒ 所有 `*.rsi.am` 互为 same-site，SameSite=Lax 在兄弟子域之间不设防。
 * 任何能在某个 `*.rsi.am` 下放页面的人（别的 Space 的预览页、别的 Space 本身），都能让受害者的浏览器带着会话 cookie
 * （或门户 cookie → relay 断言）对这台 Studio 发写请求、开 `/ws` —— 后者连回包都读得到（WebSocket 不受同源策略约束）。
 *
 * 判据与 Live View 握手闸（live-view.ts）是同一条：`Origin` 的宿主 == 这一发请求的 `Host`。对拍 Host 而不是静态配置 ——
 * 直连域、relay 子域（relay 把 Host 改写成公网形态、Origin 原样透传）、LAN IP、vite dev 代理多宿主并存，
 * Host 才是「这一发进来的那个源」的事实源。另有一张显式名单（publicUrl、过渡中的旧主机名、`STUDIO_ALLOWED_ORIGINS`），
 * 逐项精确匹配、没有通配 —— 给「前面那层代理把 Host 改掉了」的部署用。
 *
 * 不归这道闸管的：
 *   - 显式凭证（`Authorization: Bearer`、`/ws?token=` 且票是真的）：攻击页拿不到受害者的票，带得上的就是票的主人
 *     （握手上认下的票与随后认人的票是同一张 —— 取法只有 `AuthService.explicitTokenFromRequest` 一处）；
 *   - 没有 `Origin` 的请求（App、脚本、冒烟）：浏览器发跨源写请求与 WS 握手时一定带 `Origin`，不带的不是浏览器；
 *     纵深上再看一眼 `Sec-Fetch-Site`，它说 cross-site / same-site 就照样拒；
 *   - GET / HEAD、`/internal/*`（另有 admitInternal）、`/preview/` 反代。
 */
import type { IncomingMessage } from "node:http";

export type OriginVerdict = "same" | "absent" | "cross";

type Headers = Pick<IncomingMessage, "headers">;

const firstOf = (v: string | string[] | undefined): string => String((Array.isArray(v) ? v[0] : v) ?? "").split(",")[0]!.trim();

/** `Origin` 或地址 → 小写 `host[:port]`（默认端口消掉）；解析不了、不是 http(s)（含 sandbox iframe 的 `null`）⇒ null。 */
function hostOfOrigin(origin: string): { host: string; protocol: string } | null {
  try {
    const o = new URL(origin);
    if (o.protocol !== "http:" && o.protocol !== "https:") return null;
    return { host: o.host.toLowerCase(), protocol: o.protocol };
  } catch {
    return null;
  }
}

/**
 * 名单：publicUrl、`STUDIO_ALLOWED_ORIGINS`（逗号分隔的完整 origin）。存的是小写 `host[:port]`。
 * 配错的项（解析不了 / 带通配）丢掉并经 `onInvalid` 报一声 —— 宁可少放，不猜。
 */
export function buildOriginAllowlist(
  cfg: { publicUrl: string | null },
  extra: string | undefined,
  onInvalid: (entry: string) => void = () => {},
): ReadonlySet<string> {
  const out = new Set<string>();
  const add = (raw: string): void => {
    const entry = raw.trim();
    if (!entry) return;
    const parsed = entry.includes("*") ? null : hostOfOrigin(entry);
    if (!parsed) return onInvalid(entry);
    out.add(parsed.host);
  };
  if (cfg.publicUrl) add(cfg.publicUrl);
  for (const e of (extra ?? "").split(",")) add(e);
  return out;
}

/** 这一发请求是从哪儿发出来的：本源 / 没说（非浏览器）/ 别的源。 */
export function originVerdict(req: Headers, allowed: ReadonlySet<string>): OriginVerdict {
  const origin = firstOf(req.headers.origin);
  if (!origin) {
    const site = firstOf(req.headers["sec-fetch-site"]).toLowerCase();
    return site === "cross-site" || site === "same-site" ? "cross" : "absent";
  }
  const o = hostOfOrigin(origin);
  if (!o) return "cross";
  if (allowed.has(o.host)) return "same";
  const host = firstOf(req.headers.host).toLowerCase();
  if (!host) return "cross";
  // Host 按 Origin 的 scheme 解一遍再比：默认端口两边一起消掉（`a.x:443` 与 `https://a.x` 是同一台）
  try {
    return new URL(`${o.protocol}//${host}`).host === o.host ? "same" : "cross";
  } catch {
    return "cross";
  }
}

const SAFE_METHODS = new Set(["GET", "HEAD"]);

/** 这一发 HTTP 请求是不是「靠环境凭证的写」：非 GET/HEAD、落在 `/api/` `/auth/` 下、没带 Bearer。 */
export function isAmbientWrite(req: Pick<IncomingMessage, "method" | "headers">, path: string): boolean {
  if (SAFE_METHODS.has(req.method ?? "GET")) return false;
  if (!path.startsWith("/api/") && !path.startsWith("/auth/")) return false;
  return !req.headers.authorization?.startsWith("Bearer ");
}

/**
 * WS 握手闸（`/ws`、设备预览的手势通道）。显式票（Bearer 头 / 该路径认的 `?token=`）是真的 ⇒ 放行，不看 Origin（原生客户端）。
 * 否则这次握手只能靠 cookie / 门户断言认人 —— 票是假的也一样，`authenticate` 会回落到那两样 —— 就必须是本源页面开的。
 *
 * 「显式票是真的」由调用方用 `AuthService.explicitTokenFromRequest` 算好传进来：闸自己不解析 URL，
 * 认下的票才一定是随后 `authenticate` 用的那张（见该方法的注释）。
 */
export function wsHandshakeGate(
  req: Headers,
  allowed: ReadonlySet<string>,
  explicitTicketLive: boolean,
): { ok: true } | { ok: false; reason: "cross_origin" } {
  if (explicitTicketLive) return { ok: true };
  return originVerdict(req, allowed) === "cross" ? { ok: false, reason: "cross_origin" } : { ok: true };
}
