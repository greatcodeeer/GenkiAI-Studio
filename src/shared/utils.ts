/** T237 · Aide 席位记忆命名空间键的前缀：`aide:<tenant>:<seatId>:<ownerUserId>`（见 src/service/seat-registry.ts）。 */
export const AIDE_KEY_PREFIX = "aide:";

/**
 * 会话键（session key）解析 —— 平台无关（T236）。
 *
 * 记忆引擎按 `<scope>:<userId>[@<group>][#<channelId>]` 这一族键归档与召回；历史数据里的前缀
 * 是当年各接入平台的名字，新接入（Studio 席位）用自己的前缀即可，这里只按形状解析、不认名字。
 *
 *   <scope>:<userId>@<group>#<channelId>  → channelId
 *   <scope>:<threadId>:<parentChannelId>   → parentChannelId（线程共享父频道的隔离域）
 *   <scope>:<userId>                       → null（无隔离）
 */
export function extractChannelId(sessionKey: string): string | null {
  if (sessionKey.startsWith(AIDE_KEY_PREFIX)) return null; // T237 · Aide 命名空间键没有频道维度
  const threadMatch = sessionKey.match(/^[a-z][a-z0-9_-]*:\d+:(\d+)$/i);
  if (threadMatch) return threadMatch[1] ?? null;
  const channelMatch = sessionKey.match(/#(\d+)$/);
  return channelMatch ? (channelMatch[1] ?? null) : null;
}

/**
 * 从会话键里取出用户身份（记忆按它隔离）。**身份是命名空间化的、防撞的**（review#1 major）：
 *
 *   qa:<qaName>:<peer> / qa:group:<qaName>:…   → 原样（问答类整键即身份，与旧 QA 管道兼容）
 *   <scope>:group@<digits>#<digits>            → owner:group_<channel>   （旧接入平台的群聊，数字 id 形状）
 *   <scope>:<digits>@…                         → owner:<digits>          （旧接入平台的成员，数字 id）
 *   <scope>:<digits>:<digits>                  → owner:<threadId>        （旧接入平台的线程）
 *   <scope>:<digits> / <scope>:+<digits>       → owner:<id>              （旧接入平台的私聊 / 电话号）
 *   <scope>:group:<id>                         → owner:group:<id>        （旧接入平台的另一种群聊形状）
 *   line:<id> / line:group:<id>                → <id>                    （历史遗留：不加前缀，和从前一样）
 *   <scope>:<id>（其余，id 非纯数字）           → <scope>:<id>            （新接入：保留 scope，`studio:alice` 与 `aide:alice` 永不同名）
 *   解析不出来的键原样返回（永远不抛）。
 *
 * 为什么按**形状**而不是按平台名判：旧接入平台已退役（T236），代码里不再点名它们；它们的 id 都是纯数字（雪花 id）
 * 或电话号，形状足以还原从前的 `owner:` 命名空间——已蒸馏进图存储的 L1/L2/L3 都按 `owner:<id>` 存，改名等于把
 * 存量记忆孤儿化。新 scope 一律保留前缀：同一个本地 id 在两个 scope 下必须是两个身份。
 */
export function extractUserId(sessionKey: string): string {
  if (sessionKey.startsWith("qa:")) return sessionKey;
  // T237 · Aide 席位记忆：`aide:<tenant>:<seatId>:<ownerUserId>` **整键即命名空间**（服务端由已认证通道拼出，
  // 模型永远不填）。不能走下面的 <scope>:<id> 规则 —— 那会把同一租户的所有席位折成 `aide:<tenant>` 一个身份。
  if (sessionKey.startsWith(AIDE_KEY_PREFIX)) return sessionKey;
  const lineMatch = sessionKey.match(/^line:(?:group:)?(.+)$/);
  if (lineMatch?.[1]) return lineMatch[1];
  const groupSessionMatch = sessionKey.match(/^[a-z][a-z0-9_-]*:group@\d+#(\d+)$/i);
  if (groupSessionMatch?.[1]) return `owner:group_${groupSessionMatch[1]}`;
  const numericMember = sessionKey.match(/^[a-z][a-z0-9_-]*:(\d+)@/i);
  if (numericMember?.[1]) return `owner:${numericMember[1]}`;
  const numericThread = sessionKey.match(/^[a-z][a-z0-9_-]*:(\d+):\d+$/i);
  if (numericThread?.[1]) return `owner:${numericThread[1]}`;
  const numericDm = sessionKey.match(/^[a-z][a-z0-9_-]*:(\+?\d+)$/i);
  if (numericDm?.[1]) return `owner:${numericDm[1]}`;
  // 旧接入平台的另一种群聊形状 <scope>:group:<id>（非 @ 形）：从前整段 `group:<id>` 挂在 owner: 下
  const legacyGroup = sessionKey.match(/^[a-z][a-z0-9_-]*:group:(.+)$/i);
  if (legacyGroup?.[1]) return `owner:group:${legacyGroup[1]}`;
  const scoped = sessionKey.match(/^([a-z][a-z0-9_-]*):([^@:#]+)(?:[@:#].*)?$/i);
  if (scoped?.[1] && scoped[2]) return `${scoped[1]}:${scoped[2]}`;
  return sessionKey;
}

/**
 * 群聊身份：`…#<channelId>` → group_<channelId>；`<scope>:group:<groupId>` → group_<groupId>；其余 null。
 */
export function extractGroupId(sessionKey: string): string | null {
  if (sessionKey.startsWith("qa:")) return null; // 问答类整键即身份，从前也不产出群 id
  if (sessionKey.startsWith(AIDE_KEY_PREFIX)) return null; // T237 · Aide 席位是一对一房，无群
  const channelMatch = sessionKey.match(/#(\d+)$/);
  if (channelMatch?.[1]) return `group_${channelMatch[1]}`;
  const groupMatch = sessionKey.match(/^[a-z][a-z0-9_-]*:group:(.+)$/i);
  return groupMatch?.[1] ? `group_${groupMatch[1]}` : null;
}

export function parseLLMJson<T = unknown>(raw: string): T {
  const text = raw.trim();
  try {
    return JSON.parse(text) as T;
  } catch (err) {
    // Not bare JSON: a code fence, or prose around it (a model reasoning out
    // loud before or after, possibly with brackets or fenced snippets of its
    // own). Scan the whole reply — cutting at a fence first would throw away
    // a payload that precedes one or carries ``` inside a string. Of the
    // bracket-balanced spans that parse, take the longest: the payload, not
    // a stray `[1]` or `[]`.
    let best: { value: T; length: number } | undefined;
    let start = text.search(/[{[]/);
    for (let tries = 0; start !== -1 && tries < 200; tries++) {
      const end = balancedEnd(text, start);
      let from = start + 1;
      if (end !== -1) {
        try {
          const value = JSON.parse(text.slice(start, end + 1)) as T;
          if (!best || end + 1 - start > best.length) best = { value, length: end + 1 - start };
          from = end + 1; // what's nested in a parsed span is not a candidate
        } catch {
          // not JSON: the next bracket inside or after it may open one
        }
      }
      const next = text.slice(from).search(/[{[]/);
      start = next === -1 ? -1 : from + next;
    }
    if (best) return best.value;
    // Nothing bracketed: a fenced scalar (```json\n42\n```).
    const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
    if (fenced) return JSON.parse(fenced[1]!.trim()) as T;
    throw err;
  }
}

/** Index of the bracket closing the one at `start` (strings and escapes
 *  respected), or -1 when it never closes. */
function balancedEnd(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === "\\") i++;
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
    } else if (ch === "{" || ch === "[") {
      depth++;
    } else if ((ch === "}" || ch === "]") && --depth === 0) {
      return i;
    }
  }
  return -1;
}

// ─── Token Estimation ─────────────────────────────────────────────────────

/**
 * CJK characters tokenize at roughly 1 token per character (1–1.5 on real
 * tokenizers); everything else (latin/ASCII) at roughly 4 characters per
 * token. The old flat 3-chars/token estimate under-counted Chinese 2–3x,
 * silently inflating every token budget below for CJK-heavy sessions.
 */
const CJK_TOKENS_PER_CHAR = 1.0;
const NON_CJK_CHARS_PER_TOKEN = 4;

/**
 * True when a UTF-16 code unit is a CJK character for token-estimation
 * purposes: CJK Unified Ideographs, Hiragana/Katakana, Hangul syllables,
 * and CJK punctuation / fullwidth forms (。、，！？ etc.).
 */
export function isCjkCharCode(code: number): boolean {
  return (
    (code >= 0x4e00 && code <= 0x9fff) || // CJK Unified Ideographs
    (code >= 0x3040 && code <= 0x30ff) || // Hiragana + Katakana
    (code >= 0xac00 && code <= 0xd7af) || // Hangul Syllables
    (code >= 0x3000 && code <= 0x303f) || // CJK Symbols and Punctuation（。、「」）
    (code >= 0xff00 && code <= 0xffef)    // Halfwidth/Fullwidth Forms（，！？）
  );
}

/**
 * Estimate token count for a string. CJK-aware: CJK chars count ~1 token
 * each, the rest ~4 chars/token. Single O(n) pass, no allocations — this
 * runs in hot paths (per-message on every turn).
 */
export function estimateTokens(text: string): number {
  let cjk = 0;
  for (let i = 0; i < text.length; i++) {
    if (isCjkCharCode(text.charCodeAt(i))) cjk++;
  }
  return Math.ceil(cjk * CJK_TOKENS_PER_CHAR + (text.length - cjk) / NON_CJK_CHARS_PER_TOKEN);
}

/**
 * Max tokens to keep in session recentMessages buffer.
 * This is the "working memory" — compaction is triggered before hitting this.
 */
export const MAX_SESSION_TOKENS = 12_000;

/**
 * Max tokens for the history portion of a single prompt (excluding system
 * prompt and current message). Single source of truth — context-builder's
 * smart history selection budgets against this.
 */
export const MAX_HISTORY_TOKENS = 5_000;

/**
 * Token threshold to trigger compaction — when the selected relevant history
 * exceeds this, older messages are compacted into a summary. Must stay below
 * MAX_HISTORY_TOKENS: smart selection caps the relevant slice at that budget,
 * so a threshold above it could never fire (it was dead at the old 8_000).
 */
export const COMPACTION_TOKEN_THRESHOLD = 4_000;

/**
 * After a session-buffer trim, keep this many tokens of recent messages.
 * May exceed COMPACTION_TOKEN_THRESHOLD — a trimmed session then simply
 * keeps using the compaction lens for its prompt view.
 */
export const TRIM_TARGET_TOKENS = 5_000;
