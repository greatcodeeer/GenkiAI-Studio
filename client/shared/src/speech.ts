/**
 * Assistant 回复朗读（Read aloud）的文本口径与常量。零 import。服务端、web、冒烟共用。
 *
 * 两端（iOS / Web）交来的是那条回复的复制源：显示中的 Markdown（可能是译文），iOS 的几段 AI 正文之间用 `\u0000` 连。
 * Studio 在这里把它变成能念的纯文本（`speechText`），再切成几段去合成（`speechParts`）。
 * 两端不切段：每一发都交整条复制源和段号，Studio 每次按同一口径重新推一遍（无状态，很便宜）。
 */

/**
 * 全平台唯一的语音合成音色（火山语音合成 2.0 的预置音色 id）。
 * 朗读用它，Teams 参会机器人的默认音色（`MEETBOT_DEFAULT_VOICE`）也等于它。要换音色只改这一处。
 * 换成 `MEETBOT_VOICES` 以外的音色时：把它加进那张表、补试听样本，再同步 iOS 的 `MeetBotRules.defaultVoice`。
 */
export const SPEECH_VOICE = "zh_female_linjianvhai_uranus_bigtts";

/** 一条复制源的字数上限。超出 ⇒ 413 `speech_too_long`。 */
export const SPEECH_TEXT_MAX = 20_000;
/** 第一段的字数上限：短，才能尽快出声。 */
export const SPEECH_FIRST_PART_MAX = 140;
/** 之后每段的字数上限。 */
export const SPEECH_PART_MAX = 600;
/** 平台一次合成的字数上限（火山单向流式接口）。每段都在它之内。 */
export const SPEECH_UPSTREAM_MAX = 1_000;
/** 倍速键的三档，按顺序循环。 */
export const SPEECH_RATES = [1, 1.25, 2] as const;
export type SpeechRate = (typeof SPEECH_RATES)[number];
/** 后退 / 前进键一次挪的秒数。 */
export const SPEECH_SKIP_SEC = 10;

/** 朗读接口的错误码（`POST /api/projects/staff%3A<id>/voice/speech`）。 */
export type SpeechErrorCode =
  | "speech_bad_request"
  | "speech_too_long"
  | "speech_part_range"
  | "speech_empty"
  | "speech_budget"
  | "speech_unavailable"
  | "speech_failed";

/** 倍速键的下一档（不认识的值回第一档）。 */
export function nextSpeechRate(rate: number): SpeechRate {
  const i = SPEECH_RATES.indexOf(rate as SpeechRate);
  return SPEECH_RATES[(i + 1) % SPEECH_RATES.length] ?? 1;
}

/** 倍速键上的字：`1x` / `1.25x` / `2x`。 */
export function speechRateLabel(rate: number): string {
  return `${rate}x`;
}

/** 播放条上的时间：整条回复已播的秒数，`m:ss`（`0:07`、`1:23`、`12:05`）。 */
export function speechClock(sec: number): string {
  const s = Number.isFinite(sec) && sec > 0 ? Math.floor(sec) : 0;
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/**
 * 整条回复是不是日语（火山对日语必须显式带语种，不带时回成功却没有声音）。服务端每段带不带 `ja` 由 `speechPartLang` 定，这里是它的整条那一半：
 * 日语回复里只有汉字的那一段也要按日语念。两条都满足才算日语：
 *   · 假名占汉字加假名的五分之一以上（没有汉字时有一个假名就够）；
 *   · 假名加汉字不少于英文词数：英文回复里引一两个假名词（「ねこ」）不算日语。
 */
export function speechLang(text: string): "ja" | null {
  const kana = text.match(/[\u3041-\u3096\u30A1-\u30FA]/g)?.length ?? 0;
  if (kana === 0) return null;
  const han = text.match(/\p{Script=Han}/gu)?.length ?? 0;
  const latinWords = text.match(/[A-Za-z]+/g)?.length ?? 0;
  if (kana + han < latinWords) return null;
  return kana >= 2 && kana * 5 >= kana + han ? "ja" : han === 0 ? "ja" : null;
}

/**
 * 这一段发给火山时带不带日语语种。整条回复是日语 ⇒ 每段都带。别的回复里，有假名的那一段也带：
 * 不带 `ja` 时，中文句子里只要有一个假名，火山就回成功却整句没有声音（`zh`、`crosslingual` 都不行，2026-11-26 实测）。
 * 带 `ja` 时中文照样按中文念（中文识别逐字认回）。半角片假名也算假名。
 * 英文句子里引一个假名词（「The word ねこ means cat」）也带 `ja`：带与不带都念得出、英文识别逐字认回（同日实测），
 * 统一带上，免得同一条规则还要分中文句和英文句。整条英文回复的其它段不受影响（`speechLang` 的英文词数那一条）。
 */
export function speechPartLang(spoken: string, part: string): "ja" | null {
  return speechLang(spoken) === "ja" || /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(part) ? "ja" : null;
}

// ─── speechText ────────────────────────────────────────────────────────────

/** 中日文字符（决定句末补「。」还是「.」、要不要去掉两字之间的空格）。 */
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u3000-\u303F\uFF00-\uFF60]/u;
/** 句末标点（之后跟着的右引号 / 右括号不算）。 */
const SENTENCE_END = /[。！？!?.…;；~～]$/;
const CLOSERS = /(?<![\s"'”’」』）)\]】》])[\s"'”’」』）)\]】》]+$/;
/** 工具组总结行（iOS 把它折成引用行：`> 3 tool calls · 12s`）。 */
const TOOL_FOLD_LINE = /^\s*(?:>\s*)*\d+\s+(?:tool|subagent)\s+calls?(?:\s*·\s*\d+\s*s)?\s*$/i;
// 正文由请求方给（最长 `SPEECH_TEXT_MAX` 字），Studio 在事件循环里同步跑这些规则：每条正则都要线性。
// 守则：两个能吃同一种字的量词不相邻；不锚定开头的「一串 + 可能失败的后缀」带同类的反向断言，只从一串的开头试；
// 懒惰扫描的正文不能跨过下一个开头。冒烟 `smoke:speech` 的 R 组拿病态输入量时间。
const FENCE_OPEN = /^\s*(`{3,}|~{3,})(.*)$/;
const LIST_ITEM = /^(\s*)(?:[-*+•]|\d{1,9}[.)、])\s+(.*)$/;
const HR = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const SETEXT = /^\s{0,3}(?:=+|-+)\s*$/;
const LINK_DEF = /^\s{0,3}\[[^\]]+\]:\s*\S/;
const QUOTE = /^\s*(?:>\s?)+/;
/** 常见顶级域：链接文字是不是一个域名（`Node.js` 这种不是）。 */
const TLDS = "com|org|net|io|ai|am|dev|app|cn|jp|co|me|sh|so|xyz|info|edu|gov|uk|de|fr|tech|cloud|site|page|us|tv|gg|ly|to|fm|link|tw|hk|kr|ru|in|eu|top|vip|cc|biz";
/** Markdown 链接 `[文字](地址)`（第 1 组 = 文字）、引用式链接 `[文字][id]`、自动链接 `<https://…>` / `<a@b.c>`、裸网址。 */
const MD_LINK = /\[([^\][]*)\]\((?:[^()]|\([^()]*\))*\)/g;
const REF_LINK = /\[([^\][]+)\]\[[^\][]*\]/g;
const AUTOLINK = /<(?:[a-z][a-z0-9+.-]*:[^<>\s]*|[^<>\s@]+@[^<>\s]+)>/gi;
const BARE_URL = /(?:(?<![a-z0-9+.-])[a-z][a-z0-9+.-]*:\/\/|\bwww\.)[^\s<>"'`，。！？、；：（）【】「」『』《》]+/gi;
/**
 * 来源段的标签：整块只是「Sources」「来源」「参考资料」「出典」这类词（可带强调、冒号），或者冒号后面只跟链接。
 * 它连同属于它的列表项整段不念（Ethan 2026-11-26「source 中的链接都不需要朗读」）。只有标签、下面的列表项又一个链接都没有 ⇒ 不算来源段。
 */
const SOURCES_LABEL = /^[*_~\s]*(?:sources?|references?|citations?|links?|related links?|further reading|来源|信息来源|资料来源|数据来源|参考|参考资料|参考链接|参考来源|参考文献|引用来源|出处|相关链接|延伸阅读|出典|参考資料|参考リンク|関連リンク|情報源|ソース)[*_~\s]*(?:[:：][*_~\s]*|$)/i;
const DOMAIN = new RegExp(`^(?:[a-z0-9-]+\\.)+(?:${TLDS})(?::\\d+)?(?:[/?#]\\S*)?$`, "i");

interface Block {
  text: string;
  /** 能不能接上下一行（软换行）：段落与列表项能，标题不能。 */
  open: boolean;
  /** 列表项（来源段的标签之后，紧跟的列表项整串不念）。 */
  item: boolean;
  /** 列表项的缩进（制表符算 4 格）；不是列表项 = -1。决定一串列表项属于哪个引子（`subtreeEnd`）。 */
  indent: number;
}

/**
 * 复制源 → 要念的纯文本（一行一个块：段落、标题、列表项、引用行）。
 *
 * 跳过：围栏代码块（``` 与 ~~~，任何信息串，含 `genkiai-attach` 与面板块）、空行之后的缩进代码、行内代码、图片、
 * 只由链接组成的块（连链接文字）、来源段（`SOURCES_LABEL` 连同属于它的列表项）、以冒号引出一串纯链接列表项的短引子（`shortIntro`，可分组）、
 * 句子里的链接地址（链接文字是自然的话才留，本身是网址 / 域名 / 路径就去掉）、裸网址与自动链接、HTML 标签与注释、
 * 公式（`$$…$$`、`\[…\]`、`\(…\)`、行内 `$…$`）、整张表格、分隔线、脚注、emoji、文件路径、像哈希的 id。
 * 标题、强调、列表、引用只去标记、留文字。`\u0000`（段间连接符）= 段落分隔。
 * 每个块末尾没有句末标点的补一个（中日文后补「。」，否则「.」）；删东西留下的空括号、`：。`、连续逗号收干净。
 */
export function speechText(source: string): string {
  if (!source) return "";
  // U+2028 / U+2029 也是换行：留在行内的话，`.` 匹配不了它们，行尾锚定的规则会整行回溯
  const text = source.replace(/\r\n?|[\u2028\u2029]/g, "\n").replace(/\u0000/g, "\n\n");
  const kept = dropCode(text.split("\n")).join("\n");
  // 跨行的公式块（`$$…$$`、`\[…\]`、`\(…\)`）、HTML 注释、脚本与样式整块去掉（代码块已经去掉了，里面的 `$$` 不会误伤）。
  // 之后才把转义字符换成私用区占位：之后的规则不把 `\*` 当强调、不把 `\$` 当公式，最后换回原字
  const plain = dropBetween(dropBetween(dropTagBlocks(kept.replace(/<!--[\s\S]*?(?:-->|$)/g, "\n")).replace(/\$\$[\s\S]*?\$\$/g, "\n"), "\\[", "\\]", "\n"), "\\(", "\\)", " ")
    .replace(/\\([\\`*_{}[\]()#+\-.!|~<>$])/g, (_m, c: string) => String.fromCharCode(0xe000 + c.charCodeAt(0)));
  const out: string[] = [];
  const blocks = blocksOf(plain.split("\n"));
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]!.text;
    // 来源段：标签连同属于它的列表项（`subtreeEnd`）。只有标签、下面列的几项又一个链接都没有（「参考：」下面是几条要点）⇒ 不是来源段，照念
    const label = sourcesLabel(block);
    if (label) {
      const end = subtreeEnd(blocks, i);
      if (label === "links" || end === i + 1 || blocks.slice(i + 1, end).some((b) => hasLink(b.text))) {
        i = end - 1;
        continue;
      }
    }
    // 只由链接组成的块（链接文字也不念）
    if (onlyLinks(block)) continue;
    // 以冒号结尾的短引子（「相关文档：」），属于它的列表项全是链接、或是下面挂着列表项的小标签（「官方：」）：连同那些列表项不念。
    // 小标签下面什么都没有（「然后运行：」后面是已经去掉的代码块）⇒ 不算，整串照念。叶子都得是链接，所以小标签下面也只有链接。
    // 引子是一句话（带逗号、句号这类句内标点：「价格来自 2026 年的报道，以官网为准：」）⇒ 照念，只有链接项不念
    if (shortIntro(block)) {
      const end = subtreeEnd(blocks, i);
      let links = false;
      let k = i + 1;
      for (; k < end; k++) {
        const b = blocks[k]!;
        if (onlyLinks(b.text)) links = true;
        else if (!shortIntro(b.text) || !(blocks[k + 1]?.item && blocks[k + 1]!.indent > b.indent)) break;
      }
      if (links && k === end) {
        i = end - 1;
        continue;
      }
    }
    const line = finishBlock(inline(block));
    if (line) out.push(line);
  }
  return out.join("\n");
}

/**
 * `open` 到它之后第一个 `close`（含两头）整段换成 `sub`。没有收尾的 `open` 原样留下。
 * 与懒惰正则 `open[\s\S]*?close` 同一结果，但用 indexOf 扫：很多没收尾的开头时，正则每个开头都扫到全文末尾。
 */
function dropBetween(t: string, open: string, close: string, sub: string): string {
  let out = "";
  let at = 0;
  for (;;) {
    const i = t.indexOf(open, at);
    if (i < 0) break;
    const j = t.indexOf(close, i + open.length);
    // 这个开头之后没有收尾 ⇒ 更后面的开头也没有
    if (j < 0) break;
    out += t.slice(at, i) + sub;
    at = j + close.length;
  }
  return out + t.slice(at);
}

/** `<script>…</script>`、`<style>…</style>` 整块换成换行（大小写不论）。没有收尾标签的开头原样留下。线性扫描，理由同 `dropBetween`。 */
function dropTagBlocks(t: string): string {
  const open = /<(script|style)\b/gi;
  const unclosed = new Set<string>();
  let out = "";
  let at = 0;
  for (let m = open.exec(t); m; m = open.exec(t)) {
    const name = m[1]!.toLowerCase();
    if (unclosed.has(name)) continue;
    const close = new RegExp(`</${name}\\s*>`, "gi");
    close.lastIndex = open.lastIndex;
    const c = close.exec(t);
    if (!c) {
      unclosed.add(name);
      if (unclosed.size === 2) break;
      continue;
    }
    out += t.slice(at, m.index) + "\n";
    at = c.index + c[0].length;
    open.lastIndex = at;
  }
  return out + t.slice(at);
}

/** ATX 标题（`# 标题`、`## 标题 ##`）→ 标题文字；不是标题 ⇒ null。手写：正则写法的几个空白量词相邻，长空白行会卡住事件循环。 */
function atxHeading(line: string): string | null {
  let i = 0;
  while (i < 3 && /\s/.test(line[i] ?? "")) i++;
  let level = 0;
  while (line[i + level] === "#") level++;
  if (level < 1 || level > 6) return null;
  const rest = line.slice(i + level);
  if (rest && !/^\s/.test(rest)) return null;
  const body = rest.trim();
  // 收尾的一串 `#`：整行只有它，或它前面是空白
  let end = body.length;
  while (end > 0 && body[end - 1] === "#") end--;
  return end === 0 ? "" : end < body.length && /\s/.test(body[end - 1]!) ? body.slice(0, end).trim() : body;
}

/** 表格的分隔行（`|---|:--:|`、`--- | ---`）。手写：正则写法在长空白行上是平方级。 */
function isTableDelim(line: string): boolean {
  let t = line.trim();
  if (t.startsWith("|")) t = t.slice(1);
  if (t.endsWith("|")) t = t.slice(0, -1);
  if (!t) return false;
  return t.split("|").every((cell) => /^:?-+:?$/.test(cell.trim()));
}

/** 去掉围栏代码块与空行之后的缩进代码（列表项下面缩进的续行不算代码）。 */
function dropCode(lines: string[]): string[] {
  const out: string[] = [];
  let fence: { char: string; len: number } | null = null;
  let indented = false;
  let inList = false;
  let prevBlank = true;
  for (const line of lines) {
    const body = line.replace(QUOTE, "");
    if (fence) {
      const close = body.match(/^\s*(`{3,}|~{3,})\s*$/);
      if (close && close[1]![0] === fence.char && close[1]!.length >= fence.len) fence = null;
      out.push("");
      continue;
    }
    const open = body.match(FENCE_OPEN);
    if (open && !(open[1]![0] === "`" && open[2]!.includes("`"))) {
      fence = { char: open[1]![0]!, len: open[1]!.length };
      indented = false;
      out.push("");
      prevBlank = true;
      continue;
    }
    const blank = !line.trim();
    const isIndented = /^(?: {4}|\t)/.test(line);
    if (indented) {
      if (blank || isIndented) {
        out.push("");
        continue;
      }
      indented = false;
    }
    if (!blank && isIndented && prevBlank && !inList) {
      indented = true;
      out.push("");
      continue;
    }
    if (!blank) inList = LIST_ITEM.test(body) || (inList && (isIndented || /^\s+/.test(line)));
    prevBlank = blank;
    out.push(line);
  }
  return out;
}

/** 行 → 块：表格、分隔线、链接定义、工具折叠行整行去掉；标题 / 列表 / 引用去标记；软换行接回上一块。 */
function blocksOf(lines: string[]): Block[] {
  const blocks: Block[] = [];
  let last: Block | null = null;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    if (!raw.trim()) {
      last = null;
      continue;
    }
    if (TOOL_FOLD_LINE.test(raw)) {
      last = null;
      continue;
    }
    const line = raw.replace(QUOTE, "");
    if (!line.trim()) {
      last = null;
      continue;
    }
    // 表格：一行带 `|`、下一行是分隔行 ⇒ 表头、分隔行与其后带 `|` 的行整张去掉
    const next = (lines[i + 1] ?? "").replace(QUOTE, "");
    if (line.includes("|") && next.includes("|") && next.includes("-") && isTableDelim(next)) {
      i++;
      while (i + 1 < lines.length && lines[i + 1]!.trim() && lines[i + 1]!.includes("|")) i++;
      last = null;
      continue;
    }
    // Setext 标题的下划线：上一块是段落 ⇒ 它成了标题（不再接续）
    if (SETEXT.test(line) && last?.open) {
      last.open = false;
      last = null;
      continue;
    }
    if (HR.test(line) || LINK_DEF.test(line)) {
      last = null;
      continue;
    }
    const heading = atxHeading(line);
    if (heading !== null) {
      blocks.push({ text: heading, open: false, item: false, indent: -1 });
      last = null;
      continue;
    }
    const item = line.match(LIST_ITEM);
    if (item) {
      last = { text: item[2]!.replace(/^\[[ xX]\]\s+/, ""), open: true, item: true, indent: item[1]!.replace(/\t/g, "    ").length };
      blocks.push(last);
      continue;
    }
    // 来源标签那一行（「Sources:」）不接到上面的段落里：接上以后它不在块首，认不出来
    if (last?.open && !sourcesLabel(line.trim())) {
      last.text = joinSoft(last.text, line.trim());
      continue;
    }
    last = { text: line.trim(), open: true, item: false, indent: -1 };
    blocks.push(last);
  }
  return blocks;
}

/** 这一块是来源段的标签（见 `SOURCES_LABEL`）：标签之后什么都没有，或者只有链接。 */
function sourcesLabel(block: string): "bare" | "links" | null {
  const m = block.match(SOURCES_LABEL);
  if (!m) return null;
  const rest = block.slice(m[0].length);
  return !rest.trim() ? "bare" : onlyLinks(rest) ? "links" : null;
}

/** 第 `i` 块之后属于它的那串列表项的末尾（不含）：它是列表项时只算缩进比它深的，不是列表项时算紧跟的全部列表项。 */
function subtreeEnd(blocks: Block[], i: number): number {
  const base = blocks[i]!.indent;
  let j = i + 1;
  while (blocks[j]?.item && blocks[j]!.indent > base) j++;
  return j;
}

/** 以冒号结尾、冒号前不是一句话（没有逗号、句号这类句内标点；英文句号要后面跟空白才算，`Node.js` 不算）。 */
function shortIntro(block: string): boolean {
  const colon = /[:：][*_~\s]*$/;
  return colon.test(block) && !/[，,。；;！!？?]|\.\s/.test(block.replace(colon, ""));
}

/** 去掉链接（Markdown 链接、引用式链接、自动链接、裸网址）。 */
function withoutLinks(block: string): string {
  return block.replace(MD_LINK, " ").replace(REF_LINK, " ").replace(AUTOLINK, " ").replace(BARE_URL, " ");
}

/** 这一块里有链接。 */
function hasLink(block: string): boolean {
  return withoutLinks(block) !== block;
}

/** 这一块去掉链接以后，没有剩下一个字母或数字。 */
function onlyLinks(block: string): boolean {
  const rest = withoutLinks(block);
  return rest !== block && !/[\p{L}\p{N}]/u.test(rest);
}

/** 软换行接回：两边都是中日文就直接接，否则隔一个空格。 */
function joinSoft(a: string, b: string): string {
  return CJK.test(a.slice(-1)) && CJK.test(b[0] ?? "") ? a + b : `${a} ${b}`;
}

/** 链接文字是不是自然的话（本身是网址、域名、路径、id 就不是）。 */
function naturalLinkText(raw: string): boolean {
  const t = raw.replace(/[`*_~]/g, "").trim();
  // 只有数字的是引用编号（`[1](…)`）
  if (!t || !/[\p{L}\p{N}]/u.test(t) || /^\d{1,3}$/.test(t)) return false;
  if (/^(?:[a-z][a-z0-9+.-]*:\/\/|www\.|mailto:)/i.test(t) || emailLike(t)) return false;
  if (DOMAIN.test(t) || isPathLike(t) || idLike(t)) return false;
  return true;
}

/** 整串像邮箱：没有空白，`@` 前后都有字，`@` 之后隔至少一个字有 `.`，`.` 之后还有字。手写：正则 `^\S+@\S+\.\S+$` 在一长串 `@.` 上是立方级。 */
function emailLike(t: string): boolean {
  if (/\s/.test(t)) return false;
  const at = t.indexOf("@", 1);
  const dot = t.lastIndexOf(".", t.length - 2);
  return at >= 1 && dot >= at + 2;
}

/** 文件路径：带 `/` 且有扩展名，或以 `./` `../` `~/` `/` 开头。 */
function isPathLike(t: string): boolean {
  if (/\s/.test(t)) return false;
  if (/^(?:~|\.{1,2})?\/[A-Za-z0-9._@%+-]/.test(t)) return true;
  return t.includes("/") && /\.[A-Za-z][A-Za-z0-9]{0,7}(?::\d+)*$|\.[A-Za-z][A-Za-z0-9]{0,7}\//.test(t);
}

/** 像哈希 / 随机 id 的词：某一节是 7 位以上、字母数字都有的十六进制，或 16 位以上、带两个以上数字。 */
function idLike(token: string): boolean {
  if (token.split(/[_-]/).some((s) => s.length >= 7 && /^[0-9a-f]+$/i.test(s) && /\d/.test(s) && /[a-f]/i.test(s))) return true;
  return token.length >= 16 && (token.match(/\d/g)?.length ?? 0) >= 2 && /[A-Za-z]/.test(token);
}

/** 块内的行内标记与不该念的东西。 */
function inline(s: string): string {
  let t = s;
  // 行内代码（任意长度的反引号串）
  t = t.replace(/(?<!`)(`+)(?!`)[\s\S]*?[^`]\1(?!`)/g, " ").replace(/`+/g, " ");
  // 行内公式 `$…$`（`$5` 这种钱数不算：结尾的 `$` 后面跟数字、或开头的 `$` 后面是空白都不成对）
  t = t.replace(/(?<![\\$\w])\$(?=\S)[^$\n]*?[^\s$]\$(?![\d$])/g, " ").replace(/(?<![\\$\w])\$[^\s$]\$(?![\d$])/g, " ");
  // 图片（连同替代文字）、脚注标记
  t = t.replace(/!\[[^\][]*\]\((?:[^()]|\([^()]*\))*\)/g, " ").replace(/!\[[^\][]*\]\[[^\][]*\]/g, " ");
  t = t.replace(/\[\^[^\]\s[]+\]|\[\d{1,3}\](?![(\[])/g, "");
  // 链接：文字是自然的话才留
  t = t.replace(MD_LINK, (_m, text: string) => (naturalLinkText(text) ? text : " "));
  t = t.replace(REF_LINK, (_m, text: string) => (naturalLinkText(text) ? text : " "));
  // 自动链接、HTML 标签、实体
  t = t.replace(AUTOLINK, " ");
  t = t.replace(/<\/?[A-Za-z][A-Za-z0-9:-]*(?:\s[^<>]*)?\/?>/g, " ");
  t = t.replace(/&(nbsp|amp|lt|gt|quot|apos|#39);/g, (_m, e: string) => ({ nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", "#39": "'" })[e] ?? " ");
  // 裸网址与邮箱（句末的英文标点留给句子）
  t = t.replace(BARE_URL, (m) => m.match(/(?<![.,;:!?)\]])[.,;:!?)\]]+$/)?.[0] ?? "");
  t = t.replace(/(?<![\w.+-])[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, " ");
  // 文件路径
  t = t.replace(/\b[A-Za-z]:\\[^\s，。、；：）]+/g, " ");
  t = t.replace(/(?<![\w./~-])(?:~|\.{1,2})?\/[A-Za-z0-9._@%+-]+(?:\/[A-Za-z0-9._@%+-]*)*(?::\d+)*/g, " ");
  t = t.replace(/(?<![\w./~@-])[A-Za-z0-9._@-]+(?:\/[A-Za-z0-9._@-]+)+(?::\d+)*/g, (m) => (isPathLike(m) ? " " : m));
  // 像哈希的 id
  t = t.replace(/(?<![A-Za-z0-9_-])[A-Za-z0-9][A-Za-z0-9_-]{6,}(?![A-Za-z0-9_-])/g, (m) => (idLike(m) ? " " : m));
  // emoji 与装饰符号（© ® 这类也在 Extended_Pictographic 里）
  t = t.replace(/[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}\u{1F3FB}-\u{1F3FF}\uFE0E\uFE0F\u200D\u20E3\u2500-\u259F✓✗✘☐●○◎■□▲△▼▽◆◇▪▫•]/gu, " ");
  // 箭头念成停顿。三步：箭头换成标记，去掉标记前面的空白（只从一串空白的开头试），标记连同后面的空白换成逗号
  t = t.replace(/->|=>|<-|[→⇒←⟶➜➔]/g, "\uE100").replace(/(?<!\s)\s+(?=\uE100)/g, "").replace(/\uE100\s*/g, ", ");
  // 强调
  t = t.replace(/(\*\*|__)(?=\S)((?:(?!\1)[\s\S])*?\S)\1/g, "$2");
  t = t.replace(/(?<![\w*])\*(?=\S)([^*\n]*?\S)\*(?![\w*])/g, "$1");
  t = t.replace(/(?<![A-Za-z0-9_])_(?=\S)([^_\n]*?\S)_(?![A-Za-z0-9_])/g, "$1");
  t = t.replace(/~~(?=\S)((?:(?!~~)[\s\S])*?\S)~~/g, "$1");
  t = t.replace(/(?<!\d\s?)\*+|\*+(?!\s?\d)/g, " ").replace(/\|/g, ", ");
  // 占位换回原字
  t = t.replace(/[\uE000-\uE07F]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xe000));
  // 火山不带语种时念不了的字（2026-11-26 实测）：句子里只要有一个，整句回成功却没有声音，两端整条朗读就停在这一段。
  // 全角英文字母换成半角就能念（全角数字、标点本来就能念）。假名带 `ja` 能念，见 `speechPartLang`。
  // 韩文、西里尔、泰文、阿拉伯、天城文要带各自的语种（ko / ru / th / ar / hi）才念，希伯来文带 he 也不念；
  // 这些文字不念（Ethan 2026-11-26 定），平台的 `/voice/speech` 也只转 `ja`，所以整串去掉，句子里别的字照念。留下汉字、拉丁（含带重音的）、希腊、假名、注音和通用的数字标点。
  t = t.replace(/[Ａ-Ｚａ-ｚ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
  // 跟在这些字后面的附加符号（Script=Inherited：阿拉伯元音符、西里尔重音符、零宽连接符）一起去掉，不留在句子里。
  // 前一个字符类本身不含 Inherited，两个量词吃不到同一个字，线性
  t = t.replace(/(?:[^\p{Script=Common}\p{Script=Inherited}\p{Script=Han}\p{Script=Latin}\p{Script=Greek}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Bopomofo}]\p{Script=Inherited}*)+/gu, " ");
  return tidy(t);
}

/** 空白与删东西留下的标点。反复做到不再变。 */
function tidy(s: string): string {
  let t = s.replace(/[ \t\u00A0\u3000]+/g, " ").trim();
  for (let i = 0; i < 4; i++) {
    const before = t;
    t = t
      // 中日文两字之间的空格、标点前的空格、左括号后的空格
      .replace(/([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u3000-\u303F\uFF00-\uFF60]) +(?=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u3000-\u303F\uFF00-\uFF60])/gu, "$1")
      .replace(/ +([,.;:!?，。！？；：、）」』】》])/g, "$1")
      .replace(/([（(「『【《“]) +/g, "$1")
      // 中日文后面的英文逗号换成中文逗号
      .replace(/([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]),\s*/gu, "$1，")
      // 空括号 / 空引号（里面只剩空白与标点）
      .replace(/[（(][\s，,、；;：:]*[）)]/g, "")
      .replace(/【\s*】|「\s*」|『\s*』|《\s*》|“\s*”|"\s*"|‘\s*’|\[\s*\]/g, "")
      // 左括号后、右括号前的逗号
      .replace(/([（(「『【《])[\s，,、]+/g, "$1")
      .replace(/(?<![\s，,、])[\s，,、]+([）)」』】》])/g, "$1")
      // 连续的逗号留第一个；冒号后跟逗号 ⇒ 逗号
      .replace(/([，,、])\s*(?:[，,、]\s*)+/g, "$1")
      .replace(/[：:]\s*([，,])/g, "$1")
      // 逗号 / 冒号 / 分号后紧跟句末 ⇒ 只留句末（`：。` `，。`）
      .replace(/(?<![，,、；;：:])[，,、；;：:]+\s*([。！？!?]|\.(?!\d))/g, "$1")
      // 句末后紧跟逗号 ⇒ 去逗号；连续的「。」留一个
      .replace(/([。！？!?])\s*[，,、]+/g, "$1")
      .replace(/。{2,}/g, "。")
      // 块首的标点
      .replace(/^(?:[\s，,、。；;：:！!？?）)」』】》]|\.(?![A-Za-z0-9]))+/, "")
      .replace(/ {2,}/g, " ")
      .trim();
    if (t === before) break;
  }
  return t;
}

/** 块末尾补句末标点（中日文的句子补「。」，否则「.」）；末尾悬着的冒号 / 逗号换成句末。只剩标点的块不要。 */
function finishBlock(s: string): string {
  const t = s.trim();
  if (!/[\p{L}\p{N}]/u.test(t)) return "";
  const body = t.replace(CLOSERS, "");
  if (SENTENCE_END.test(body)) return t;
  const bare = t.replace(/(?<![\s，,、：:])[\s，,、：:]+$/, "");
  const lastChar = bare.replace(CLOSERS, "").slice(-1);
  // 中日文的句子以数字 / 英文结尾（「详见 PR #482」）也补「。」：最后一个字是中日文，或中日文字数不少于英文字母
  const cjk = bare.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu)?.length ?? 0;
  const latin = bare.match(/[A-Za-z]/g)?.length ?? 0;
  return bare + (CJK.test(lastChar) || (cjk > 0 && cjk >= latin) ? "。" : ".");
}

// ─── speechParts ───────────────────────────────────────────────────────────

interface Sentence {
  text: string;
  /** 与上一句之间的分隔：英文后面隔一个空格，中日文直接接。 */
  sep: string;
}

/** 按句切：`。！？!?；;` 之后（连着它的右引号 / 右括号一起），英文句点后面跟空白或行尾，以及换行。 */
function sentencesOf(text: string): Sentence[] {
  const out: Sentence[] = [];
  for (const line of text.split("\n")) {
    const l = line.trim();
    if (!l) continue;
    let start = 0;
    let i = 0;
    const push = (end: number): void => {
      const piece = l.slice(start, end).trim();
      if (piece) out.push({ text: piece, sep: "" });
      start = end;
    };
    while (i < l.length) {
      const c = l[i]!;
      let isEnd = /[。！？!?；;]/.test(c);
      if (c === "." && !/\d/.test(l[i - 1] ?? "")) {
        // 英文句点：后面（跳过更多的点与右引号 / 右括号）是空白或行尾才算句末。手写扫描：一长串点时每个点都重扫一遍是平方级
        let dots = i + 1;
        while (l[dots] === ".") dots++;
        let k = dots;
        while (k < l.length && /["'”’」』）)\]]/.test(l[k]!)) k++;
        isEnd = k >= l.length || /\s/.test(l[k]!);
        // 不是句末 ⇒ 这一串里后面的点也不是（它们前面都是点，结论相同），直接跳过
        if (!isEnd) {
          i = dots;
          continue;
        }
      }
      if (isEnd) {
        let j = i + 1;
        while (j < l.length && /[。！？!?；;.…"'”’」』）)\]】》]/.test(l[j]!)) j++;
        push(j);
        i = j;
        continue;
      }
      i++;
    }
    push(l.length);
  }
  for (let k = 1; k < out.length; k++) {
    const prev = out[k - 1]!.text;
    out[k]!.sep = CJK.test(prev.slice(-1)) && CJK.test(out[k]!.text[0] ?? "") ? "" : " ";
  }
  return out;
}

/**
 * 一句太长：在 `max` 之内的逗号类标点之后切（给了 `prefer` 就取 `prefer` 之后的第一个，否则取最后一个）；
 * 没有逗号就在最后一个空白处切；再没有就硬切（不切在英文词中间、不切开代理对）。`commaOnly` ⇒ 找不到逗号就不切（回 null）。
 */
function cutSentence(text: string, max: number, opts: { commaOnly?: boolean; prefer?: number } = {}): [string, string] | null {
  if (text.length <= max) return [text, ""];
  const window = text.slice(0, max);
  const commas: number[] = [];
  for (let i = 1; i < window.length; i++) if (/[，,、：:；;—]/.test(window[i]!)) commas.push(i + 1);
  let at = (opts.prefer !== undefined ? commas.find((c) => c >= opts.prefer!) : undefined) ?? commas.at(-1) ?? -1;
  if (at < 0 && opts.commaOnly) return null;
  if (at < 0) {
    const space = window.lastIndexOf(" ");
    if (space > max / 4) at = space;
  }
  if (at < 0) {
    at = max;
    while (at > max / 2 && /[A-Za-z0-9]/.test(text[at - 1]!) && /[A-Za-z0-9]/.test(text[at]!)) at--;
    if (at <= max / 2) at = max;
    const code = text.charCodeAt(at - 1);
    if (code >= 0xd800 && code <= 0xdbff) at--;
  }
  const head = text.slice(0, at).trim();
  const rest = text.slice(at).trim();
  return head ? [head, rest] : [text.slice(0, max), text.slice(max).trim()];
}

/**
 * 第一段凑够这么多字就收（不必凑满 `SPEECH_FIRST_PART_MAX`）。2026-11-26 实测火山合成约是音频时长的 0.18 倍、外加约 1 秒：
 * 40 来字的第一段 2 秒多就能出声，凑满 140 字要 5 秒多。
 */
const SPEECH_FIRST_PART_TARGET = 40;
/** 第二段起每段不超过上一段的两倍（至少这么多字，最多 `SPEECH_PART_MAX`）：下一段的合成时间约是上一段播放时长的 0.36 倍，两倍速播放也接得上。 */
const SPEECH_PART_MIN = 120;
const nextPartLimit = (prev: number): number => Math.min(SPEECH_PART_MAX, Math.max(SPEECH_PART_MIN, prev * 2));

/**
 * 要念的文字 → 合成的几段。只在句末、换行、逗号、空白处切，不切在词中间。空文字 ⇒ 空数组。
 *   · 第一段：凑够 `SPEECH_FIRST_PART_TARGET` 字的整句就收，最多 `SPEECH_FIRST_PART_MAX`；第一句更长就在它之后的第一个逗号处切，没有逗号硬切；
 *     凑不够而下一句又放不进时，从下一句的逗号处借一截。
 *   · 之后每段：装满整句，不超过上一段的两倍（至少 `SPEECH_PART_MIN`），最多 `SPEECH_PART_MAX`。一句比上限还长 ⇒ 在逗号处切。
 */
export function speechParts(text: string): string[] {
  // 队列用下标走，不用 shift / unshift（上万句时数组整体挪动是平方级）。放回 = 下标退一格写进去：放回的总在刚取出的那一格
  const queue = sentencesOf(text);
  let qi = 0;
  const putBack = (s: Sentence): void => {
    queue[--qi] = s;
  };
  const parts: string[] = [];
  let cur = "";
  let limit = SPEECH_FIRST_PART_MAX;
  const flush = (piece: string): void => {
    parts.push(piece);
    limit = nextPartLimit(piece.length);
    cur = "";
  };
  while (qi < queue.length) {
    const s = queue[qi++]!;
    const joined = cur ? cur + s.sep + s.text : s.text;
    if (joined.length <= limit) {
      cur = joined;
      if (parts.length === 0 && cur.length >= SPEECH_FIRST_PART_TARGET) flush(cur);
      continue;
    }
    if (cur) {
      if (parts.length === 0 && cur.length < SPEECH_FIRST_PART_TARGET) {
        const cut = cutSentence(s.text, limit - cur.length - s.sep.length, { commaOnly: true, prefer: SPEECH_FIRST_PART_TARGET - cur.length - s.sep.length });
        if (cut) {
          flush(cur + s.sep + cut[0]);
          if (cut[1]) putBack({ text: cut[1], sep: "" });
          continue;
        }
      }
      flush(cur);
      putBack(s);
      continue;
    }
    const [head, rest] = cutSentence(s.text, limit, parts.length === 0 ? { prefer: SPEECH_FIRST_PART_TARGET } : {})!;
    flush(head);
    if (rest) putBack({ text: rest, sep: "" });
  }
  if (cur) parts.push(cur);
  return parts;
}
