/**
 * Mail 页信件列表与阅读区的判据。纯函数，不碰 DOM；`plugins` 探针逐条核对。
 *  - 列表怎么并（`mailMergeFirst` / `mailAppend`）：新信到了（`plugins.mail.unread` 变了）重拉第一页，和手里已经翻到的接上；Load more 接在尾巴后面。
 *  - 一行写什么：发件人（寄出的信写「To: 收件人」，`mailSender`）、日期（今天写钟点，否则月日，往年带年份，`mailListDate`）。
 *  - 阅读区：发件人拆成名字与邮箱（`mailParty`）、完整日期（`mailFullDate`）、附件大小（`mailSize`）、纯文本里的链接（`mailTextParts`）、只放行 http(s) / mailto 的链接（`mailSafeHref`）。
 *  - HTML 正文装进沙箱 iframe 的文档（`mailFrameDoc`）：CSP 禁脚本、链接一律开新页签、没有样式的信也有白纸黑字的默认排版。
 */
import type { MailMessageMeta } from "@genkiai-studio/shared";

/** 手里的列表：从新到旧；`more` = 最后一封后面还有更早的。 */
export interface MailPage {
  items: MailMessageMeta[];
  more: boolean;
}

/** 一页的条数。 */
export const MAIL_PAGE_SIZE = 50;

/**
 * 重拉的第一页并进手里的列表：第一页的最后一封在手里 ⇒ 第一页换上去，后面已经翻到的接着留；
 * 不在（新信多过一页）、第一页已经是全部、或手里还没有 ⇒ 只留第一页。
 */
export function mailMergeFirst(cur: MailPage | null, first: MailPage): MailPage {
  const last = first.items.at(-1);
  if (!cur || !last || !first.more) return first;
  const at = cur.items.findIndex((m) => m.id === last.id);
  if (at < 0) return first;
  return { items: [...first.items, ...cur.items.slice(at + 1)], more: cur.more };
}

/** Load more 回来的一页接在尾巴后面（已经在手里的不重复）。 */
export function mailAppend(cur: MailPage, next: MailPage): MailPage {
  const have = new Set(cur.items.map((m) => m.id));
  return { items: [...cur.items, ...next.items.filter((m) => !have.has(m.id))], more: next.more };
}

/** 一个地址里给人看的名字：`"Jane" <jane@x>` ⇒ Jane；只有地址 ⇒ 地址本身。 */
export function mailName(address: string): string {
  const name = address.replace(/<[^>]*>/g, "").replace(/["']/g, "").trim();
  return name || address.replace(/[<>]/g, "").trim();
}

/** 一个地址拆成名字与邮箱：`"Jane" <jane@x>` ⇒ {name: Jane, email: jane@x}；只有邮箱 ⇒ name 空串。 */
export function mailParty(address: string): { name: string; email: string } {
  const m = address.match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/);
  if (m) return { name: m[1]!.trim(), email: m[2]!.trim() };
  return { name: "", email: address.trim() };
}

/** 列表一行的发件人：收到的写对方的名字，寄出的写「To: 收件人」。 */
export function mailSender(meta: Pick<MailMessageMeta, "dir" | "from" | "to">, toLabel: string): string {
  return meta.dir === "out" ? `${toLabel} ${mailName(meta.to)}` : mailName(meta.from);
}

const sameDay = (a: Date, b: Date) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();

/** 列表一行的日期：今天 ⇒ 钟点（9:12 AM）；今年 ⇒ Nov 19；往年 ⇒ Nov 19, 2025。按本机时区。 */
export function mailListDate(ms: number, now = Date.now()): string {
  const when = new Date(ms);
  const today = new Date(now);
  if (sameDay(when, today)) return when.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  return when.toLocaleDateString("en-US", when.getFullYear() === today.getFullYear() ? { month: "short", day: "numeric" } : { month: "short", day: "numeric", year: "numeric" });
}

/** 阅读区的完整日期：Fri, Nov 21, 2026, 9:12 AM。 */
export function mailFullDate(ms: number): string {
  return new Date(ms).toLocaleString("en-US", { weekday: "short", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });
}

/** 附件大小：820 B / 12 KB / 1.4 MB。 */
export function mailSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** 链接只放行 http(s) 与 mailto；别的（javascript: 之类）⇒ null，不画成链接。 */
export function mailSafeHref(url: string): string | null {
  return /^(https?:\/\/|mailto:)/i.test(url.trim()) ? url.trim() : null;
}

/** 纯文本切成字与链接两种段：只认 http(s)，句尾的标点不算进链接（右括号只在链接里有左括号时才算）。 */
export type MailTextPart = { text: string; url?: undefined } | { text: string; url: string };
export function mailTextParts(text: string): MailTextPart[] {
  const out: MailTextPart[] = [];
  const re = /\bhttps?:\/\/[^\s<>"']+/gi;
  let at = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    let url = m[0];
    while (/[.,;:!?\]}]$/.test(url) || (url.endsWith(")") && !url.includes("("))) url = url.slice(0, -1);
    if (!url) continue;
    if (m.index > at) out.push({ text: text.slice(at, m.index) });
    out.push({ text: url, url });
    at = m.index + url.length;
    re.lastIndex = at;
  }
  if (at < text.length) out.push({ text: text.slice(at) });
  return out;
}

/** iframe 上的沙箱：不给 allow-scripts、不给 allow-same-origin；链接要能开新页签（allow-popups），新页签不带沙箱。 */
export const MAIL_FRAME_SANDBOX = "allow-popups allow-popups-to-escape-sandbox";
/** 信里的 CSP：脚本、表单、嵌套页面一律不行；图片、样式、字体只从 https 与 data: 来。 */
export const MAIL_FRAME_CSP = "default-src 'none'; img-src https: data:; style-src 'unsafe-inline' https:; font-src https: data:; media-src https: data:; form-action 'none'; frame-src 'none'";
const FRAME_STYLE = [
  ":root{color-scheme:light}",
  "html{background:#fff}",
  "body{margin:0;padding:20px 24px;color:#1f2328;font:14px/1.6 -apple-system,BlinkMacSystemFont,\"Segoe UI\",\"PingFang SC\",\"Noto Sans SC\",sans-serif;overflow-wrap:anywhere}",
  "img{max-width:100%;height:auto}",
  "a{color:#0b6bcb}",
  "pre{white-space:pre-wrap}",
  "table{max-width:100%}",
  "blockquote{margin:0 0 0 .8em;padding-left:.8em;border-left:2px solid #d0d7de;color:#57606a}",
].join("");

/**
 * 装进 iframe 的整份文档（srcdoc）。我们的 `<head>` 排在最前：CSP、不带 Referer、`<base target="_blank">`（第一个带 target 的 base 才算数，
 * 信里自己的 base 盖不过它）、默认排版（信自己的样式在后面，写了就以它为准）。白纸底，深色主题下也一样，和常见的邮件客户端一致。
 */
export function mailFrameDoc(html: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${MAIL_FRAME_CSP}"><meta name="referrer" content="no-referrer"><base target="_blank"><style>${FRAME_STYLE}</style></head><body>${html}</body></html>`;
}
