/**
 * 记忆服务的非 JSON 回执（多半是 Cloudflare 边缘错误页：memory.rsi.am 在 Cloudflare 后面）里对人有用的几格。
 *
 * Cloudflare 的 5xx 页前 200 字全是 doctype 与 IE 条件注释，说明故障类型的 `<title>`（`rsi.am | 502: Bad gateway`、
 * `530: Origin is unreachable`）与错误码（1033 隧道断 / 1016 DNS …）都在后面；`cf-ray` / `server` 只在响应头里。
 * 从前通道只留正文前 200 字 ⇒ `memory liveness probe failed` 的 detail 是一段 HTML 头（qmw040bdp）。
 *
 * **relay 那一跳有一份同样的实现**（`client/relay/src/upstream-error.ts`：relay 不依赖 server）。两份由
 * `smoke:memory-upstream` 拿同一批夹具对拍 —— 改这里必须同改那边。
 */

export interface UpstreamError {
  /** `<title>` 文本（解码常见实体、折叠空白、≤ 120 字） */
  title?: string;
  /** Cloudflare 错误码：页面上的 `cf-error-code` / `Error code NNNN`，或纯文本回执的 `error code: NNNN` */
  cfCode?: string;
  /** 响应头 `cf-ray` */
  cfRay?: string;
  /** 响应头 `server` */
  server?: string;
  /** 不是 HTML 的纯文本回执：第一行非空文本（≤ 120 字）。HTML 页不取 —— 正文头不进日志行 */
  excerpt?: string;
}

const FIELD_CAP = 120;
/** 通道里 `error` 的上限：这句会顺着 VoicePlatformError 进用户侧文案（2026-09-09：口述失败不许糊整页 HTML），要短。 */
export const UPSTREAM_LINE_CAP = 200;

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}
const clean = (s: string): string => decodeEntities(s.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim().slice(0, FIELD_CAP);

/** `header(name)`：取响应头（小写名）；拿不到头的路径（relay 旧版本的回执）不传。 */
export function upstreamOf(text: string, header: (name: string) => string | null | undefined = () => undefined): UpstreamError {
  const out: UpstreamError = {};
  const body = typeof text === "string" ? text : "";
  const html = /<(?:!doctype|html|head|body|title)\b/i.test(body);
  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(body)?.[1];
  if (title && clean(title)) out.title = clean(title);
  const code = /class=["'][^"']*\bcf-error-code\b[^"']*["'][^>]*>\s*(\d{3,4})\s*</i.exec(body)?.[1]
    ?? /error\s+code:?\s*(?:<[^>]*>\s*)*(\d{3,4})\b/i.exec(body)?.[1];
  if (code) out.cfCode = code;
  const ray = header("cf-ray")?.trim();
  if (ray) out.cfRay = ray.slice(0, 64);
  const server = header("server")?.trim();
  if (server) out.server = server.slice(0, 64);
  if (!html) {
    const first = body.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
    if (first) out.excerpt = first.replace(/\s+/g, " ").slice(0, FIELD_CAP);
  }
  return out;
}

/** 一行人话：`upstream 530 cloudflare error 1033: memory.rsi.am | 530: Origin is unreachable (cf-ray …)`（≤ 200）。 */
export function upstreamLine(status: number, u: UpstreamError): string {
  const what = u.title ?? u.excerpt ?? "non-JSON reply";
  const line = `upstream ${status}${u.server ? ` ${u.server}` : ""}${u.cfCode ? ` error ${u.cfCode}` : ""}: ${what}${u.cfRay ? ` (cf-ray ${u.cfRay})` : ""}`;
  return line.slice(0, UPSTREAM_LINE_CAP);
}

/** 通道收到非 JSON 正文时放进 `body` 的形：`error` = 一行人话，`upstream` = 结构化的那几格。 */
export function nonJsonBody(status: number, text: string, header?: (name: string) => string | null | undefined): { ok: false; error: string; upstream: UpstreamError } {
  const upstream = upstreamOf(text, header);
  return { ok: false, error: upstreamLine(status, upstream), upstream };
}
