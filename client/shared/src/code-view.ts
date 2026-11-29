/** Small, dependency-free lexical coloring for the read-only source viewer.
 * Source is always escaped. Unknown languages still get selectable text and line numbers.
 */
const extensions: Record<string, string> = {
  js: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript", ts: "typescript", tsx: "typescript",
  swift: "swift", py: "python", rb: "ruby", sh: "shell", bash: "shell", zsh: "shell",
  json: "json", jsonc: "json", yaml: "yaml", yml: "yaml", toml: "toml", ini: "ini",
  html: "html", htm: "html", xml: "html", svg: "html", vue: "html", svelte: "html",
  css: "css", scss: "css", less: "css", sql: "sql", c: "c", h: "c", cpp: "cpp", hpp: "cpp",
  cc: "cpp", m: "c", mm: "cpp", java: "java", kt: "kotlin", kts: "kotlin", go: "go", rs: "rust",
  md: "markdown", markdown: "markdown", dockerfile: "shell", makefile: "shell",
};
const keywords = new Set(("abstract actor any as assert async await begin bool boolean break case catch class const continue def default defer delete do done double elif else elseif end enum except export extends extension false final finally float for from func function guard if implements import in include init inline instanceof int interface internal is lambda let local long match mut namespace new nil None nonlocal not null open operator or override package pass private protected protocol public raise readonly ref repeat require return sealed self Self short some static struct super switch template then this throw throws trait true try type typedef typeof union unless until use using val var virtual void volatile when where while with yield").split(" "));
const sqlKeywords = new Set("select from where join left right inner outer on as and or not null true false insert into values update set delete create table index alter drop order by group having limit offset distinct union all case when then else end asc desc primary key references default begin commit rollback".split(" "));
const escape = (value: string) => value.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export function codeLanguage(path: string): string {
  const name = (path.split("/").pop() ?? path).toLowerCase();
  return extensions[name] ?? extensions[name.split(".").pop() ?? ""] ?? (name.startsWith(".env") ? "shell" : "text");
}

export function renderCode(text: string, path: string): string {
  const language = codeLanguage(path);
  // Bounded coloring work, with the complete remaining source retained as plain text.
  const budget = 300_000;
  const parts: string[] = [];
  const hashComment = ["python", "ruby", "shell", "yaml", "toml", "ini"].includes(language);
  const slashComment = !["python", "ruby", "shell", "yaml", "toml", "ini", "json", "sql", "text", "markdown"].includes(language);
  const token = /\s+|<!--(?:[\s\S]*?)(?:-->|$)|\/\*(?:[\s\S]*?)(?:\*\/|$)|\/\/[^\r\n]*|\#[^\r\n]*|--[^\r\n]*|"""(?:[\s\S]*?)(?:"""|$)|'''(?:[\s\S]*?)(?:'''|$)|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`|<\/?[A-Za-z][^<>]*>|\b(?:0[xX][\da-fA-F]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\b|[A-Za-z_$][\w$]*|[^\w\s]/gy;
  let offset = 0;
  let count = 0;
  while (language !== "text" && offset < text.length && offset < budget && count++ < 30_000) {
    token.lastIndex = offset;
    const match = token.exec(text);
    if (!match) { parts.push(escape(text[offset++]!)); continue; }
    let value = match[0];
    let kind = "";
    const comment = (value.startsWith("#") && hashComment) || (value.startsWith("//") && slashComment) ||
      (value.startsWith("/*") && slashComment) || (value.startsWith("--") && language === "sql") || (value.startsWith("<!--") && language === "html");
    if (comment) kind = "comment";
    else if (/^(?:\/\/|\/\*|#|--|<!--)/.test(value)) value = value[0]!; // Not a comment in this language; keep lexing.
    else if (/^["'`]/.test(value)) kind = "string";
    else if (value.startsWith("<") && ["html", "javascript", "typescript"].includes(language)) kind = "tag";
    else if (value.startsWith("<")) value = "<";
    else if (/^\d/.test(value)) kind = "number";
    else if ((language === "sql" ? sqlKeywords.has(value.toLowerCase()) : keywords.has(value))) kind = "keyword";
    else if (/^[A-Za-z_$]/.test(value) && /^\s*\(/.test(text.slice(offset + value.length, offset + value.length + 80))) kind = "function";
    else if (/^[A-Za-z_$]/.test(value) && /^\s*:/.test(text.slice(offset + value.length, offset + value.length + 80))) kind = "property";
    parts.push(kind ? value.split("\n").map(line => `<span class="code-${kind}">${escape(line)}</span>`).join("\n") : escape(value));
    offset += value.length;
  }
  parts.push(escape(text.slice(offset)));
  return `<pre class="source-code" data-language="${language}"><code>${parts.join("").split("\n").map((line, i) => `<span class="code-line" data-line="${i + 1}">${line}</span>`).join("\n")}</code></pre>`;
}

export const CODE_VIEW_CSS = `
.source-code{--code-fg:#243044;--code-muted:#697789;--code-key:#8b36b2;--code-str:#167449;--code-num:#a25119;--code-fn:#235eb5;--code-tag:#99611d;margin:0;padding:14px 16px 24px 0;color:var(--code-fg);font:12.5px/20px Menlo,Consolas,monospace;tab-size:4;white-space:pre;min-width:max-content;text-align:left;counter-reset:line}
.source-code code{font:inherit}.code-line{position:relative;display:inline-block;min-width:100%;min-height:20px;padding-left:6ch;box-sizing:border-box}.code-line:before{content:attr(data-line);position:absolute;left:0;width:4ch;text-align:right;color:var(--code-muted);user-select:none;-webkit-user-select:none;pointer-events:none}.code-comment{color:var(--code-muted)}.code-keyword{color:var(--code-key)}.code-string{color:var(--code-str)}.code-number{color:var(--code-num)}.code-function{color:var(--code-fn)}.code-tag,.code-property{color:var(--code-tag)}
[data-theme="dark"] .source-code{--code-fg:#e0e6ef;--code-muted:#91a0b4;--code-key:#d8a2ef;--code-str:#8ddab1;--code-num:#e5b07d;--code-fn:#91bbff;--code-tag:#e6c184}
@media(prefers-color-scheme:dark){:root:not([data-theme="light"]) .source-code{--code-fg:#e0e6ef;--code-muted:#91a0b4;--code-key:#d8a2ef;--code-str:#8ddab1;--code-num:#e5b07d;--code-fn:#91bbff;--code-tag:#e6c184}}
`;

/** iOS 的 WKWebView 整页文档。`-webkit-text-size-adjust:100%` 关掉 iOS WebKit 的文字自动放大（text autosizing）：
 *  代码行 `min-width:max-content` 比视口宽，WebKit 就把这些块里的字号抬上去，手机上看起来比设计的 12.5px 大一截
 *  （2026-10-16 Ethan 报"点开代码文件文字特别大"）。桌面浏览器忽略这条，web 侧不受影响。 */
export function codeDocument(text: string, path: string, theme: "light" | "dark"): string {
  return `<!doctype html><html data-theme="${theme}"><head><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><style>html,body{margin:0;-webkit-text-size-adjust:100%;background:${theme === "dark" ? "#0B0D10" : "#F5F7FB"};color-scheme:${theme}}${CODE_VIEW_CSS}</style></head><body>${renderCode(text, path)}</body></html>`;
}
