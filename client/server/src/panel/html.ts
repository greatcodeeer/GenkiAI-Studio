/**
 * HTML 面板（T351 §C3）：把绘制会话的回复变成一份可以放进聊天的页面。纯函数，零 I/O。
 *
 * 两步：
 *   1. `extractPanelHtml`：从回复里取出 HTML（容忍代码围栏和前后的闲话）。
 *   2. `sanitizePanelHtml`：去掉脚本、内嵌框架、事件属性、外链地址，换上素材，在 `<head>` 最前面放 host 的固定段（字符集、视口、CSP）。
 *
 * **隔离不靠这里。** 真正的边界在显示的一侧：web 是 `iframe sandbox=""`（不同源、不跑脚本、不能跳转、不能弹窗），
 * iOS 是关掉 JavaScript、拦掉一切跳转的 `WKWebView`，页面里的 CSP 再挡掉一切联网。这里的清洗是第二层：
 * 页面本来就不该带脚本（重点是呈现，不是交互），留着只会让两端的表现不一致。所以地址一律用**白名单**判：
 * 认不出的写法（实体、空白、大小写的各种绕法）自然落在白名单之外，被去掉。
 */

/** 页面里唯一允许的加载：内联样式、`data:` 图片与字体。没有脚本、没有联网、没有表单提交、没有内嵌框架。 */
export const PANEL_CSP = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:; form-action 'none'; base-uri 'none'";
/** 一份页面（清洗之后、含素材）的上限。 */
export const PANEL_HTML_MAX_BYTES = 4 * 1024 * 1024;
/** 绘制会话回复里 HTML 本身（换上素材之前）的上限。 */
export const PANEL_RAW_HTML_MAX_CHARS = 600_000;

/**
 * 素材在存下来的页面里的写法：`<标记>asset:N<标记>`。标记是一个私用区字符，清洗时先从输入里去掉，所以页面的文字里不可能有它。
 * 取页面时（`resolvePanelAssets`）才换成 `data:` 地址。这样每个版本的文件不带几百 KB 的 base64，素材只存一份。
 */
const ASSET_MARK = "\uE000";
const ASSET_MARK_RE = /\uE000asset:([1-9][0-9]?)\uE000/g;

export interface PanelDocOpts {
  title: string;
  /** BCP 47，写进 `<html lang>`。 */
  lang: string;
  /** 这张面板有几份素材：`asset:1` … `asset:<assetCount>` 才认。 */
  assetCount?: number;
  /** 会议端：页面固定成这个宽高，不能滚动。聊天端不给。 */
  fixedSize?: { width: number; height: number };
}

export interface PanelDoc {
  html: string;
  /** 清洗时去掉了什么（只给日志看，例如 `script×2`、`on*×3`）。 */
  removed: string[];
}

const FENCE_RE = /```[a-zA-Z0-9_-]*[ \t]*\r?\n([\s\S]*?)\r?\n?```/g;
const BLOCK_TAG_RE = /<(?:body|main|section|article|div|svg|table|h[1-6]|ul|ol|p|header|figure|style)\b/i;

/** 从绘制会话的回复里取出 HTML。取不出（它没有回 HTML）⇒ null。返回的可能是整份文档，也可能是一段片段，`sanitizePanelHtml` 都收。 */
export function extractPanelHtml(raw: string): string | null {
  const text = raw.trim();
  if (!text) return null;
  const whole = sliceDocument(text);
  if (whole) return whole;
  // 没有成形的整份文档：看围栏里有没有
  let fenced: string | null = null;
  for (const m of text.matchAll(FENCE_RE)) {
    const body = (m[1] ?? "").trim();
    if (!BLOCK_TAG_RE.test(body) && !/<html\b/i.test(body)) continue;
    if (fenced === null || body.length > fenced.length) fenced = body;
  }
  if (fenced) return sliceDocument(fenced) ?? fenced;
  // 一段没有包起来的片段
  const at = text.search(BLOCK_TAG_RE);
  if (at < 0) return null;
  const end = text.lastIndexOf(">");
  return end > at ? text.slice(at, end + 1) : null;
}

/** `<!doctype html>` 或 `<html` 起，到最后一个 `</html>` 止。 */
function sliceDocument(text: string): string | null {
  const lower = text.toLowerCase();
  const doctype = lower.indexOf("<!doctype html");
  const htmlAt = lower.search(/<html[\s>]/);
  const start = doctype >= 0 && (htmlAt < 0 || doctype < htmlAt) ? doctype : htmlAt;
  if (start < 0) return null;
  const close = lower.lastIndexOf("</html>");
  return close > start ? text.slice(start, close + "</html>".length) : text.slice(start);
}

/** 连同内容整个去掉的元素。 */
const DROP_WITH_CONTENT = new Set(["script", "iframe", "frame", "frameset", "object", "embed", "applet", "noscript", "template", "title"]);
/** 只去掉标签本身（空元素，或内容要留着的）。 */
const DROP_TAG_ONLY = new Set(["base", "link", "meta", "form", "html", "head", "body"]);
/** 值是地址的属性。 */
const URL_ATTRS = new Set(["href", "xlink:href", "src", "poster", "background", "data", "action", "formaction", "ping", "longdesc", "cite", "manifest", "icon"]);
/** 整个去掉的属性。 */
const DROP_ATTRS = new Set(["srcdoc", "srcset", "imagesrcset", "target", "download", "integrity", "nonce", "http-equiv", "autofocus", "contenteditable"]);
const DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|gif|webp|svg\+xml);base64,[A-Za-z0-9+/=\s]+$/;
const DATA_FONT_RE = /^data:(?:font\/(?:woff2?|ttf|otf)|application\/(?:font-woff2?|x-font-ttf|x-font-opentype|octet-stream));base64,[A-Za-z0-9+/=\s]+$/;
const ASSET_RE = /^asset:([1-9][0-9]?)$/;
const FRAGMENT_RE = /^#[A-Za-z0-9_\-:.]*$/;

interface Attr {
  name: string;
  /** null = 没有值的布尔属性。值是源码里的原文（实体没有解开）。 */
  value: string | null;
}

class Tally {
  private readonly counts = new Map<string, number>();
  add(what: string): void {
    this.counts.set(what, (this.counts.get(what) ?? 0) + 1);
  }
  list(): string[] {
    return [...this.counts].map(([k, n]) => (n > 1 ? `${k}×${n}` : k));
  }
}

/**
 * 清洗并装成一份完整的文档。输入可以是整份文档或片段。
 * 文档的骨架（doctype、`<html>`、`<head>`、`<body>`）由这里重写：原文里的这几个标签只取它们的内容，
 * 所以 host 的固定段一定在 `<head>` 的最前面，CSP 管得到后面的一切。
 */
export function sanitizePanelHtml(input: string, opts: PanelDocOpts): PanelDoc {
  const tally = new Tally();
  const assets = Math.max(0, Math.floor(opts.assetCount ?? 0));
  const head: string[] = [];
  const body: string[] = [];
  let inHead = false;
  const out = (s: string): void => {
    (inHead ? head : body).push(s);
  };

  const src = input.split(ASSET_MARK).join("");
  const lower = src.toLowerCase();
  let i = 0;
  while (i < src.length) {
    const lt = src.indexOf("<", i);
    if (lt < 0) {
      out(src.slice(i));
      break;
    }
    if (lt > i) out(src.slice(i, lt));
    // 注释：整段去掉（条件注释之类的也在里面）
    if (src.startsWith("<!--", lt)) {
      const end = src.indexOf("-->", lt + 4);
      i = end < 0 ? src.length : end + 3;
      continue;
    }
    // doctype / CDATA / 处理指令：去掉
    if (src[lt + 1] === "!" || src[lt + 1] === "?") {
      const end = src.indexOf(">", lt);
      i = end < 0 ? src.length : end + 1;
      continue;
    }
    const tag = parseTag(src, lt);
    if (!tag) {
      // 不是标签的 `<`（例如正文里的 a < b）：按文字留下
      out("&lt;");
      i = lt + 1;
      continue;
    }
    i = tag.end;
    const name = tag.name;
    if (tag.closing) {
      if (name === "head") inHead = false;
      else if (!DROP_TAG_ONLY.has(name) && !DROP_WITH_CONTENT.has(name)) out(`</${name}>`);
      continue;
    }
    if (name === "head") {
      inHead = true;
      continue;
    }
    if (name === "body") {
      inHead = false;
      continue;
    }
    if (DROP_WITH_CONTENT.has(name)) {
      if (name !== "title") tally.add(name);
      if (!tag.selfClosing) {
        const close = findClose(lower, name, i);
        i = close < 0 ? (name === "script" ? src.length : i) : close;
      }
      continue;
    }
    if (DROP_TAG_ONLY.has(name)) {
      if (name === "base" || name === "link" || name === "form") tally.add(name);
      continue;
    }
    if (name === "style") {
      // 原始文本元素：内容不按标签解析，整段取出来清洗
      const closeAt = lower.indexOf("</style", i);
      const css = closeAt < 0 ? src.slice(i) : src.slice(i, closeAt);
      const afterClose = closeAt < 0 ? src.length : endOfTag(src, closeAt);
      i = afterClose;
      out(`<style>${cleanCss(css, assets, tally).replace(/<\/style/gi, "")}</style>`);
      continue;
    }
    const kept: string[] = [];
    for (const a of tag.attrs) {
      const an = a.name;
      if (an.startsWith("on")) {
        tally.add("on*");
        continue;
      }
      if (DROP_ATTRS.has(an)) continue;
      if (an === "style") {
        if (a.value !== null) kept.push(`style="${quoteAttr(cleanCss(a.value, assets, tally))}"`);
        continue;
      }
      if (URL_ATTRS.has(an)) {
        const url = allowedUrl(a.value, assets);
        if (url === null) tally.add("url");
        else kept.push(`${an}="${quoteAttr(url)}"`);
        continue;
      }
      kept.push(a.value === null ? an : `${an}="${quoteAttr(a.value)}"`);
    }
    out(`<${name}${kept.length ? ` ${kept.join(" ")}` : ""}${tag.selfClosing ? " /" : ""}>`);
  }

  const size = opts.fixedSize;
  const fixed = size
    ? `<style>html,body{margin:0;width:${Math.round(size.width)}px;height:${Math.round(size.height)}px;overflow:hidden}</style>`
    : "";
  const html =
    `<!doctype html>\n<html lang="${quoteAttr(opts.lang)}">\n<head>\n` +
    `<meta charset="utf-8">\n` +
    `<meta http-equiv="Content-Security-Policy" content="${PANEL_CSP}">\n` +
    `<meta name="viewport" content="${size ? `width=${Math.round(size.width)}` : "width=device-width, initial-scale=1"}">\n` +
    `<meta name="color-scheme" content="light dark">\n` +
    `<title>${escapeText(opts.title)}</title>\n` +
    `${head.join("").trim()}\n${fixed}</head>\n<body>\n${body.join("").trim()}\n</body>\n</html>\n`;
  return { html, removed: tally.list() };
}

/** 地址白名单：页内锚点、`data:` 图片、素材占位。别的一律 null（属性整个去掉）。 */
function allowedUrl(raw: string | null, assets: number): string | null {
  if (raw === null) return null;
  const v = raw.trim();
  if (FRAGMENT_RE.test(v)) return v;
  const asset = ASSET_RE.exec(v);
  if (asset) return assetRef(Number(asset[1]), assets);
  if (DATA_IMAGE_RE.test(v)) return v.replace(/\s+/g, "");
  return null;
}

function assetRef(n: number, assets: number): string | null {
  return n >= 1 && n <= assets ? `${ASSET_MARK}asset:${n}${ASSET_MARK}` : null;
}

/** 样式：去掉 `@import`、`expression()`、`behavior` / `-moz-binding`，`url()` 只留页内锚点、`data:` 图片与字体、素材占位。 */
function cleanCss(css: string, assets: number, tally: Tally): string {
  let out = css.replace(/@import\b[^;]*;?/gi, () => {
    tally.add("@import");
    return "";
  });
  out = out.replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/gi, (_m, dq: string | undefined, sq: string | undefined, bare: string | undefined) => {
    const v = (dq ?? sq ?? bare ?? "").trim();
    if (FRAGMENT_RE.test(v)) return `url(${v})`;
    const asset = ASSET_RE.exec(v);
    const resolved = asset ? assetRef(Number(asset[1]), assets) : DATA_IMAGE_RE.test(v) || DATA_FONT_RE.test(v) ? v.replace(/\s+/g, "") : null;
    if (resolved === null) {
      tally.add("url");
      return "none";
    }
    return `url("${resolved}")`;
  });
  // 老式的 CSS 表达式：整个值去掉（到这条声明结束为止）
  out = out.replace(/expression\s*\([^;}]*/gi, () => {
    tally.add("expression");
    return "";
  });
  out = out.replace(/(?:behavior|-moz-binding)\s*:[^;}]*/gi, () => {
    tally.add("binding");
    return "";
  });
  return out;
}

function quoteAttr(v: string): string {
  return v.replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeText(v: string): string {
  return v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

interface ParsedTag {
  name: string;
  closing: boolean;
  selfClosing: boolean;
  attrs: Attr[];
  /** 这个标签的 `>` 之后的位置。 */
  end: number;
}

const NAME_START_RE = /[A-Za-z]/;
const NAME_CHAR_RE = /[A-Za-z0-9:_-]/;
const SPACE_RE = /\s/;

/** 从 `<` 起解析一个标签。引号里的 `>` 不算结束。不是标签（`<` 后面不是字母或 `/字母`）⇒ null。没有闭合的 `>` ⇒ 吃到文末。 */
function parseTag(src: string, lt: number): ParsedTag | null {
  let i = lt + 1;
  const closing = src[i] === "/";
  if (closing) i++;
  if (i >= src.length || !NAME_START_RE.test(src[i]!)) return null;
  const nameStart = i;
  while (i < src.length && NAME_CHAR_RE.test(src[i]!)) i++;
  const name = src.slice(nameStart, i).toLowerCase();
  const attrs: Attr[] = [];
  let selfClosing = false;
  while (i < src.length) {
    while (i < src.length && SPACE_RE.test(src[i]!)) i++;
    if (i >= src.length) break;
    const c = src[i]!;
    if (c === ">") {
      i++;
      return { name, closing, selfClosing, attrs, end: i };
    }
    if (c === "/") {
      selfClosing = true;
      i++;
      continue;
    }
    selfClosing = false;
    const attrStart = i;
    while (i < src.length && !SPACE_RE.test(src[i]!) && src[i] !== "=" && src[i] !== ">" && src[i] !== "/") i++;
    if (i === attrStart) {
      // 孤零零的 `=` 之类：跳过这个字符，免得原地打转
      i++;
      continue;
    }
    const attrName = src.slice(attrStart, i).toLowerCase();
    while (i < src.length && SPACE_RE.test(src[i]!)) i++;
    let value: string | null = null;
    if (src[i] === "=") {
      i++;
      while (i < src.length && SPACE_RE.test(src[i]!)) i++;
      const q = src[i];
      if (q === '"' || q === "'") {
        const close = src.indexOf(q, i + 1);
        value = close < 0 ? src.slice(i + 1) : src.slice(i + 1, close);
        i = close < 0 ? src.length : close + 1;
      } else {
        const valueStart = i;
        while (i < src.length && !SPACE_RE.test(src[i]!) && src[i] !== ">") i++;
        value = src.slice(valueStart, i);
      }
    }
    // 属性名只留安全的字符：别的写法（引号、反引号、尖括号混在名字里）整个不要
    if (/^[a-z_:][a-z0-9_:.-]*$/.test(attrName)) attrs.push({ name: attrName, value });
  }
  return { name, closing, selfClosing, attrs, end: src.length };
}

/** `</name` 之后那个 `>` 的下一位；找不到 ⇒ -1。 */
function findClose(lower: string, name: string, from: number): number {
  let at = from;
  for (;;) {
    const hit = lower.indexOf(`</${name}`, at);
    if (hit < 0) return -1;
    const after = lower[hit + 2 + name.length];
    if (after === undefined || after === ">" || SPACE_RE.test(after) || after === "/") return endOfTag(lower, hit);
    at = hit + 2 + name.length;
  }
}

function endOfTag(src: string, lt: number): number {
  const gt = src.indexOf(">", lt);
  return gt < 0 ? src.length : gt + 1;
}

/**
 * 素材占位换成 `data:` 地址之后页面有多大（字节）。只数、不展开：一份素材可以被引用很多次，
 * 展开后的大小 = 引用次数 × 素材大小，必须在分配那个字符串之前就知道（review#60：250 次引用能把一页撑到 500 MB）。
 * `dataUrlBytes[n - 1]` = 第 n 份素材的 `data:` 地址有多长。
 */
export function expandedPanelBytes(html: string, dataUrlBytes: readonly number[]): number {
  let total = Buffer.byteLength(html);
  for (const m of html.matchAll(ASSET_MARK_RE)) total += (dataUrlBytes[Number(m[1]) - 1] ?? 0) - Buffer.byteLength(m[0]);
  return total;
}

/** 一份素材的 `data:` 地址有多长（`data:<mime>;base64,` 加上 base64 的长度）。 */
export function panelAssetDataUrlBytes(mime: string, bytes: number): number {
  return "data:".length + mime.length + ";base64,".length + Math.ceil(bytes / 3) * 4;
}

/** 取页面时：把素材占位换成 `data:` 地址。清单里没有的编号（不该出现）⇒ 空串。 */
export function resolvePanelAssets(html: string, dataUrls: readonly string[]): string {
  return html.replace(ASSET_MARK_RE, (_m, n: string) => dataUrls[Number(n) - 1] ?? "");
}

/** 把存下来的页面交回绘制会话当底稿时：素材占位写回它认识的 `asset:N`。 */
export function panelAssetsToPlaceholders(html: string): string {
  return html.replace(ASSET_MARK_RE, (_m, n: string) => `asset:${n}`);
}

/** 素材：按文件头认图片类型（不信扩展名）。不是这四种 ⇒ null。 */
export function sniffImageMime(bytes: Uint8Array): string | null {
  const b = bytes;
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return "image/png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38 && (b[4] === 0x37 || b[4] === 0x39) && b[5] === 0x61) return "image/gif";
  if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return "image/webp";
  return null;
}
