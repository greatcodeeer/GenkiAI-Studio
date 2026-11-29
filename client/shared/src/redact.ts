/**
 * 日志落盘前抹掉凭据 —— **两个消费点共用一份**（T137 review#1 F1 提出，T150 review#1 F1 收口）。
 *
 * 子进程 stdout/stderr 的原样尾巴里**必然**有授权链接（带 PKCE `state`）和一次性设备码。
 * 它进内存态、进 owner-only 的 API 视图、进 DB 都没问题；进**落盘的 pm2 日志**就不行 ——
 * 那是一个长期存在、会被翻阅/打包/贴出来的文件，等于把有效期内的授权材料抄进去。
 * 失败原因要留，凭据不留。
 *
 * 消费点（凡是把**子进程原始输出**写进落盘日志行的地方，都必须在这里过一道）：
 *  - `cli-login.ts`：登录会话的 `tail` / 错误 message 进 `log.warn` 的 reason（T137）；
 *  - `orchestrator/run-telemetry.ts`：`item end` 的失败原因 —— 它经 `withStderrTail()`
 *    带着最多 2048 字节的原始 CLI stderr（T150 新开的落盘面）；
 *  - `chat/assistant.ts`：`chat discussion response failed` 的 `err`（T160 review#1 F1）——
 *    它裹着子进程输出的**头 + 尾**，而授权链接与设备码恰恰出现在头部；
 *  - `engine/project-session.ts`：resume 失败 / 瞬时错误 / 停滞重试三条 `reason`——
 *    同样经 `withStderrTail()` 带着原始 CLI stderr（同族，一并收口）。
 *
 * 设备码按**整行**匹配（与 cli-login 的 `onChunk` 认设备码的判据同形），不做词内匹配：
 * 像 `STDOUT-ONLY-REASON-9f2a` 这种普通报错文本会被词内匹配误伤，那就把真正有用的原因也抹掉了。
 *
 * T150 review#2 F1 · **只抹 URL 与整行设备码是不够的**：`item end` 这条新沟渠里流的是**任意**
 * 引擎 stderr（不再只是登录会话的 tail），实测 `Authorization: Bearer …`、`OPENAI_API_KEY=sk-…`、
 * JWT 三段式全部原样穿过。现在四族一起抹：URL / auth scheme / 敏感键赋值（吃到行尾）/
 * 已知 token 前缀与 JWT。普通报错文本（路径、file not found 之类）必须原样留下 —— 抹过头
 * 等于把真正有用的失败原因也抹掉。
 *
 * 先裁后抹的调用点（只留开头 / 末尾一段再抹）一律走 `cutHead` / `cutTail`，或裹好的 `redactForLog` / `redactTailForLog`。
 * 切成半截的凭据认不出来：`KEY=` 后面的半截值、半截 JWT 会原样进日志。留开头时切点落在一串中间 ⇒ 那一整串不进结果，换成 `<+N chars>`；
 * 留末尾时窗口起点退到那一行的行首（逐行抹，认值要靠同一行里排在前面的键名、`Bearer`），见 `tailCut`。
 */
/** `Bearer <token>` / `Basic <token>` —— 没有键名、光靠 key=value 那条抓不到。 */
const AUTH_SCHEME = /\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
/** 敏感键的赋值：**吃到行尾**。只吃一个 \S+ 的话，`Authorization: Bearer xyz` 会把
 *  `Bearer` 当成值、把 `xyz` 留在外面 —— 那正是"看起来抹了、其实没抹"。
 *  键名前面的那一串（`OPENAI_` 之类）不进正则：它本来就原样留着，结果一样。在开头放一个不设上限的
 *  `[A-Za-z0-9_.-]*` 只换来回溯 —— 一长串这类字符上是平方耗时（15 KB ≈ 0.24 s，2 MB 要 1 小时以上）。
 *  值用 `[\s\S]`、不用 `.`：行是按 `\n` 切的，CRLF 文本的行尾还留着一个 `\r`，`.` 吃不了它（U+2028 / U+2029 同理），`$` 就够不着 ——
 *  整条赋值原样穿过，同一行里重复的赋值还各自白扫一遍到那个 `\r`（又是平方）。 */
const SENSITIVE_KV = /(API_?KEY|ACCESS_?KEY|SECRET(?:_?KEY)?|TOKEN|PASSWORD|PASSWD|CREDENTIALS?|AUTHORIZATION|PRIVATE_?KEY|SESSION_?KEY|COOKIE)(\s*[:=]\s*)([\s\S]+)$/i;
/** JWT 三段式（授权头、cookie、CLI 报错里都常见）。后两段是可选组：认不成三段的那一串也整段吃掉、原样放回。
 *  不吃掉的话，`eyJ-eyJ-eyJ-…` 里每个 `eyJ` 都要扫到串尾，平方耗时。同一串里靠后的起点能成 JWT 时最前面的起点一定也能，所以结果一样。 */
const JWT = /\beyJ[A-Za-z0-9_-]{4,}(\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b)?/g;
/** 认得出的裸 token 前缀 —— 这些形态自带命名空间，误伤概率极低。 */
const TOKEN_PREFIX = /\b(sk-ant-[A-Za-z0-9_-]{6,}|sk-[A-Za-z0-9_-]{6,}|gh[pousr]_[A-Za-z0-9]{6,}|github_pat_[A-Za-z0-9_]{6,}|xox[abprs]-[A-Za-z0-9-]{6,}|AKIA[0-9A-Z]{12,}|AIza[A-Za-z0-9_-]{20,}|npm_[A-Za-z0-9]{10,}|vck_[A-Za-z0-9_-]{6,}|vcst_[A-Za-z0-9_.-]{6,}|vgt_[A-Za-z0-9]{6,}|gmt_[A-Za-z0-9]{6,})/g;

export function redactSecrets(text: string): string {
  return text
    .split("\n")
    .map((line) => {
      // 顺序有讲究：URL 先（URL 里就可能带着 code/state）；`Bearer x` 先于 key=value，
      // 否则后者会把 `Bearer` 当成值、真 token 反而留在行里。
      let out = line.replace(/https?:\/\/\S+/g, "<redacted-url>");
      out = out.replace(AUTH_SCHEME, (_m, scheme: string) => `${scheme} <redacted>`);
      out = out.replace(SENSITIVE_KV, (_m, key: string, sep: string) => `${key}${sep}<redacted>`);
      out = out.replace(JWT, (m, tail?: string) => (tail ? "<redacted-jwt>" : m));
      out = out.replace(TOKEN_PREFIX, "<redacted-token>");
      return /^[A-Z0-9]{3,8}-[A-Z0-9]{3,8}$/.test(out.trim()) ? "<redacted-code>" : out;
    })
    .join("\n");
}

/**
 * 从头留 `cap` 个字符时的切点：切点落在一串中间就退到那一串的开头（那一整串不进结果）。返回 -1 = 文本不比 `cap` 长，不用切。
 * JWT、带前缀的 token、`Bearer` 后面那一串都是不含分隔符的一整串，切成半截就认不出来了，留着等于把它的开头原样写进日志。
 * `sep` 是这段文本里的分隔符（缺省空白；路径再加 `/`）。找那一串的边界用下标逐个比，不用 `\S+$` 一类的正则 —— 后者在「长串 + 一个分隔符」上又是平方回溯。
 */
function headCut(text: string, cap: number, sep: RegExp): number {
  if (text.length <= cap) return -1;
  let keep = cap;
  if (!sep.test(text.charAt(cap))) while (keep > 0 && !sep.test(text.charAt(keep - 1))) keep--;
  return keep;
}

/**
 * 从尾巴留 `cap` 个字符时窗口的起点。`redactSecrets` 逐行抹，认值要靠同一行里排在前面的键名、`Bearer`，
 * 所以窗口开头落在一行中间时起点退到那一行的行首：留下的每一行都整行过抹，结果跟整段一起抹一样。
 * 只按空白前进到一串的结尾不够：`Cookie: theme=…; sid=…` 切在 `Cookie:` 之后，`sid=…` 照样原样进日志；`Bearer ` 之后正好切在空白上也一样。
 * `cut` = 调用方给的 `text` 前面还有没取进来的内容（按字节取 stderr 窗口的调用方自己知道）：第一行的行首不在 `text` 里，认不全它，
 * 那一行不进结果（起点前进到它的换行；整段没有换行 ⇒ 整段都不进）。返回 -1 = 不用切。
 * 退到行首以后窗口可以比 `cap` 长（一行很长时），多的只是一遍线性扫描：用尾巴版的都是已经在内存里的子进程输出，登录之前就能到的入口只用头版。
 */
function tailCut(text: string, cap: number, cut: boolean): number {
  const base = Math.max(0, text.length - cap);
  if (base === 0 && !cut) return -1;
  const lineStart = base > 0 ? text.lastIndexOf("\n", base - 1) + 1 : 0;
  if (lineStart > 0 || !cut) return lineStart;
  const nl = text.indexOf("\n");
  return nl < 0 ? text.length : nl;
}

/** 从头只留 `cap` 个字符：切点落在一串中间 ⇒ 那一整串不进结果、换成 `<+N chars>`（N = 没进结果的字符数）。先切再做别的处理（折叠、抹凭据、压空白）时用它，不用 `slice`。 */
export function cutHead(text: string, cap: number, sep: RegExp = /\s/): string {
  const keep = headCut(text, cap, sep);
  if (keep < 0) return text;
  return keep < cap ? `${text.slice(0, keep)}<+${text.length - keep} chars>` : text.slice(0, keep);
}

/** 抹凭据之前从尾巴取一段，`cutHead` 的对称写法：末尾 `cap` 个字符，起点退到那一行的行首（所以可以比 `cap` 长）；第一行认不全（`cut`）⇒ 那一行换成 `<+N chars>`。 */
export function cutTail(text: string, cap: number, cut = false): string {
  const start = tailCut(text, cap, cut);
  if (start < 0) return text;
  return start > Math.max(0, text.length - cap) ? `<+${start} chars>${text.slice(start)}` : text.slice(start);
}

/**
 * 进日志的一段外来文本只留开头 `max` 个字符时用这个：抹之前先把输入限在 `max` 的 4 倍以内（`headCut`），抹的开销只跟留下的长度有关、跟对方送来多长无关
 * （登录之前就能到的日志行尤其要这样：`/api/client-error` 的字段、入口拒绝行的 url）。
 */
export function redactForLog(text: string, max: number, sep: RegExp = /\s/): string {
  const cap = max * 4;
  const keep = headCut(text, cap, sep);
  if (keep < 0) return redactSecrets(text).slice(0, max);
  const head = redactSecrets(text.slice(0, keep));
  return (keep < cap ? `${head}<+${text.length - keep} chars>` : head).slice(0, max);
}

/** 只留末尾 `max` 个字符时的对称写法（子进程 stderr 的末尾、resume 报错的末尾）：窗口是末尾 `max` 的 4 倍、起点退到行首（`tailCut`），第一行认不全时那一行不进结果。 */
export function redactTailForLog(text: string, max: number, cut = false): string {
  const cap = max * 4;
  const start = tailCut(text, cap, cut);
  if (start < 0) return redactSecrets(text).slice(-max);
  const tail = redactSecrets(text.slice(start));
  return (start > Math.max(0, text.length - cap) ? `<+${start} chars>${tail}` : tail).slice(-max);
}

/** 请求目标里的分隔符：一枚 JWT 或带前缀的 token 不含 `/`，所以路径按段切，跨在切点上的只丢那一段、前面的路由照留。 */
const PATH_SEP = /[\s/]/;

/**
 * 请求行进日志前的形态：路径照留、query 只留参数名（值一律抹掉，没有 `=` 的裸段也抹）。会话 token 走 `?token=` 的入口（/ws、/ws/liveview、预览）出错时
 * 整条 url 会被记下来 —— 值是什么都不该进落盘日志，参数名与路径足够定位是哪条路。纯文本切分、不经 `URL`：解析不了的 url 正是要记的那种。
 */
export function redactUrlForLog(url: string, max = 200): string {
  const q = url.indexOf("?");
  if (q < 0) return redactForLog(url, max, PATH_SEP);
  const query = url
    .slice(q + 1, q + 1 + max * 4)
    .split("&")
    .map((pair) => {
      const eq = pair.indexOf("=");
      // 没有 `=` 的一段分不出是名还是值（`/ws?<token>` 这种写法值就在这里）⇒ 同样抹掉
      return eq < 0 ? (pair ? "<redacted>" : "") : `${pair.slice(0, Math.min(eq, 40))}=<redacted>`;
    })
    .join("&");
  return `${redactForLog(url.slice(0, q), max, PATH_SEP)}?${query}`.slice(0, max);
}
