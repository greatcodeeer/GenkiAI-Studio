/**
 * 罐头文案 → 读者 Output Lang 的翻译出口（2026-08-20 Ethan 拍板：不做 i18n 双语表——
 * 正文只写英文一份，非英文读者经一次轻量的翻译请求转译；错误通告、卡片、播报
 * 任何出口走同一条路）。
 *
 * - en / 未设 / 空文本 ⇒ 原文直返（零成本零延迟；en 是全库罐头文案的书写语言）。
 * - mock 引擎（STUDIO_ENGINE=mock，冒烟）⇒ 确定性伪翻译 `[[<lang>]] <原文>` ——
 *   既可逐字断言「翻译路被走到、目标语言对」，又保留原文让既有英文断言不塌。
 * - live ⇒ 内存+磁盘缓存（同文同语言只翻一次，重启不重花）→ 一次 **Vercel AI Gateway**
 *   调用（`google/gemini-2.5-flash-lite`，便宜快，翻译不需要大模型）。
 *   **凭据由服务端持有、全部租户共用同一条路**（T151）—— 从前这条路 spawn 的是**租户机上的
 *   claude CLI**，花的是租户自己的账号额度，还要求租户机上装着它。
 * - **任何失败/超时/上游错误 ⇒ 原文兜底**：宁可英文也绝不丢消息。
 * - **失败分两类**（T151 根因）：模型**拒答**不会自己好，计数并在阈值后停发（负缓存）；
 *   瞬态失败（超时/上游非 2xx/形状不对）不计数、保持 WARN。详见 `TranslateFailure`。
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { UserLang } from "@genkiai-studio/shared/types";
import type { TenantCtx } from "../engine/exec.js";
import { createLogger } from "../log.js";
import { languageName } from "./lang.js";
import { TRANSLATION_REJECT_MIN, type TranslationCheck } from "./translation-check.js";

const log = createLogger("translate");

/** 单次翻译的硬超时：罐头文案都很短，20s 还没回来就按失败兜底（消息不能等太久）。 */
const TRANSLATE_TIMEOUT_MS = 20_000;
/** 批量翻译（按需翻译路）的单块硬超时：一块最多 ~4000 字符，产出同量级中文。 */
const BATCH_TIMEOUT_MS = 90_000;
/** 经 relay 代调时单发的等待上限（本端再多等 5s ⇒ 50s，压在隧道 HTTP 的 60s 之内）。 */
export const RELAY_CALL_TIMEOUT_CAP_MS = 45_000;
/**
 * 经 relay 代调时**整次点击**的总预算。块是串行发的，单发上限封不住整次请求：两块各 35s 全部成功，
 * 用户那头也已经 504 了、relay 还在替他打网关（AUDIT @fe1d33af #1）。每块只拿剩余的那一份 ⇒
 * 最后一发最晚在 50s 超时，加本端 5s 余量 = 55s，仍压在隧道 HTTP 的 60s 之内。
 */
export const RELAY_CLICK_BUDGET_MS = 50_000;
/** 剩余预算不到这个数就不再发下一块（一块 ~4000 字符，几秒钟翻不完，发了也只是白打一发网关）。 */
export const RELAY_MIN_CHUNK_BUDGET_MS = 5_000;
/** 批量分块上限：条数与字符双闸。 */
const BATCH_MAX_TEXTS = 30;
const BATCH_MAX_CHARS = 4_000;
/** 单条准入上限，独立于分块字符闸；更长的正文保留原文，不反复外呼。 */
const MAX_SOURCE_CHARS = 12_000;
const MAX_OUTPUT_TOKENS = 32_768;
/** 磁盘缓存条数上限（FIFO 淘汰最老的）：动态拼接文案（带错误详情/计数）会制造长尾；
 *  按需翻译的聊天正文也进这一份，上限按「罐头长尾 + 近期点过翻译的正文」给。
 *  已知缺口：纯 FIFO，`get` 命中不续位 —— 启动预热的罐头通告（assistant `warmNoticeTranslations`）同样会被后来的
 *  4000 条挤掉、退回现翻；要保住它们得在命中时 delete + set（改 LRU）或给预热条目单独留位。 */
const CACHE_CAP = 4_000;
/** 启动排毒扫描枚举的全部读者语言（identity 反证要逐语言算 key；与 shared `UserLang` 同步）。
 *  **导出**是给罐头通告的启动预热用（assistant.warmNoticeTranslations）——「有哪几种读者语言」
 *  只此一份，新增一种语言不必再去别处补一遍。 */
export const USER_LANGS: readonly UserLang[] = ["zh-CN", "en"];

/** 翻译 provider（T151）：Vercel AI Gateway 的 OpenAI 兼容端点。 */
const GATEWAY_URL = "https://ai-gateway.vercel.sh/v1/chat/completions";
const DEFAULT_TRANSLATE_MODEL = "google/gemini-2.5-flash-lite";
/**
 * 拒答连击到这个数就**不再对它发请求**（负缓存，T151 治本）。
 * 3 = 前 3 次真发、第 4 次起不发：「一次失败就永久拉黑」会把一次抖动钉死成永远英文，
 * 「永不拉黑」就是本 bug 本身（同一串每 15 分钟到数小时被拒答一次，永远）。
 */
export const REFUSAL_GIVEUP_AT = 3;

/**
 * 失败分两类，**决定两件事**：算不算负缓存的计数、以及日志级别。
 *
 * - `refusal` —— 模型**拒答**：拿到 2xx，但回来的是散文而不是 JSON 数组
 *   （实测形态：「这串里嵌了 prompt injection / 这不是正常的 UI 文案」）。它**不会自己好** ——
 *   同一串再问一百次还是同一个答案。⇒ 计数、达阈值停发；日志降级（首次与放弃各一条 info，其余 debug）；
 *   只挡这一条（一条被拒答的字符串没有理由连累同批的别的文案）。
 * - `transient` —— 超时 / 上游非 2xx / 网络错 / 形状不对。它下一轮可能就好了 ⇒ **不计数**
 *   （瞬态失败不该被永久钉死成英文），日志保持 WARN。2026-09-21 面板预热路摘除后不再有全局冷却 ——
 *   批量路只剩读者亲手点的按需翻译，再点一次就是真再试一次。
 *
 * 从前三类失败汇进**同一个 catch**，所以既分不开级别、也没有负缓存的依据。
 */
export type FailureKind = "refusal" | "transient";

interface FailureDetails {
  reason?: "truncated";
  bodyBytes?: number;
  finishReason?: string;
  tail?: string;
}

interface GatewayReply {
  content: string;
  finishReason?: string;
}

export class TranslateFailure extends Error {
  constructor(readonly kind: FailureKind, message: string, readonly details: FailureDetails = {}) {
    super(message);
    this.name = "TranslateFailure";
  }
}

/** 非本模块抛出的错误（fetch 内部错、编程错）一律按瞬态对待 —— fail-open 到"还会重试"这一侧，
 *  把真失败误判成拒答会让它被永久钉死，那是不可逆的一侧。 */
export function failureKindOf(err: unknown): FailureKind {
  return err instanceof TranslateFailure ? err.kind : "transient";
}

function failureFields(err: unknown): Record<string, unknown> {
  return { err: String(err), ...(err instanceof TranslateFailure ? err.details : {}) };
}

/**
 * 诊断也可能是源文回显，且恰在任意位置被截断。不能只替换完整 source。
 * 原文/JSON 转义形态里的任一词段（含不完整词段）出现在诊断中时，整段省略；
 * 宁可少一段诊断，也不凭长度阈值放过短前缀。标点保留为结构，不拿它判回显。
 * 只处理失败诊断，绝不修改分类所用正文或成功译文。
 */
function safeDiagnostic(value: string, sources: readonly string[]): string {
  const forms = sources.filter(Boolean).flatMap((source) => [source, JSON.stringify(source).slice(1, -1)]);
  const decoded = value.replace(/\\(?:u[0-9a-fA-F]{4}|["\\/bfnrt])/g, (escape) => JSON.parse(`"${escape}"`) as string);
  const words = (s: string): string[] => s.match(/[\p{L}\p{M}\p{N}\p{S}_]+/gu) ?? [];
  const sourceWords = forms.flatMap(words);
  if (forms.some((source) => value.includes(source))
    || words(decoded).some((word) => forms.some((source) => source.includes(word)) || sourceWords.some((source) => word.includes(source)))) {
    return "[source omitted]";
  }
  // 生成也可能停在一个 \uXXXX 的中间；未完成的转义不能靠 JSON.parse 解码。
  const partialEscape = /\\u([0-9a-fA-F]{0,3})$/.exec(value)?.[1]?.toLowerCase();
  if (partialEscape !== undefined && sources.some((source) => source.split("")
    .some((unit) => unit.charCodeAt(0).toString(16).padStart(4, "0").startsWith(partialEscape)))) {
    return "[source omitted]";
  }
  return value;
}

/**
 * finish reason 收成封闭集合（与 `client/relay/src/protocol.ts` 的 `normalizeFinishReason` **同表**）。
 * 2026-09-22 · 从前它走 `safeDiagnostic`：源文里任何一个是 "stop" 子串的词段（"to" / "s" / "top"…）都会把它
 * 擦成 `[source omitted]` —— pioneer 上三条「truncated JSON」其实全是 finish=stop，日志里却看不出来。
 * 封闭集合里的值不可能是源文回显，不需要擦。
 */
const FINISH_REASONS: ReadonlySet<string> = new Set([
  "stop", "length", "content_filter", "tool_calls", "function_call",
  "max_tokens", "end_turn", "stop_sequence", "tool_use", "safety", "recitation",
  "error", "other", "unknown",
]);
function normalizeFinishReason(raw: unknown): string | undefined {
  const v = typeof raw === "string" ? raw.trim().toLowerCase().replace(/-/g, "_") : "";
  if (!v) return undefined;
  return FINISH_REASONS.has(v) ? v : "other";
}

/**
 * 2026-09-22 · 模型按结构答完了（finish=stop）、JSON 却有小毛病 —— pioneer 实测 `gemini-2.5-flash-lite`（temperature 0，
 * 同一串每次同一个坏法，加预算重试永远好不了）：**字符串里的裸换行**、**数组收尾后多一个 `]`**。
 * 只修结构、不碰内容：字符串内的控制字符补成转义；取第一个配平的顶层值，其后只剩括号 / 空白才丢弃。
 * 没配平（真截断）/ 尾巴上还有别的东西 ⇒ null，调用方按原来的分类走。
 */
function repairJsonArray(body: string): string | null {
  let out = "";
  let inString = false;
  let escaped = false;
  let depth = 0;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (inString) {
      const code = ch.charCodeAt(0);
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      else if (code < 0x20) {
        out += ch === "\n" ? "\\n" : ch === "\r" ? "\\r" : ch === "\t" ? "\\t" : `\\u${code.toString(16).padStart(4, "0")}`;
        continue;
      }
    } else if (ch === '"') inString = true;
    else if (ch === "[" || ch === "{") depth++;
    else if ((ch === "]" || ch === "}") && --depth === 0) {
      return /^[\s\]]*$/.test(body.slice(i + 1)) ? out + ch : null;
    }
    out += ch;
  }
  return null;
}

/**
 * 单条块回了**裸文本**时的方向守卫（同 `localize` 罐头路的判据，补上目标英文的对称一半）：
 * 目标中文却零 CJK、目标英文却仍以 CJK 为主 ⇒ 模型没干活（或在用源语言解释为什么不翻）。
 * 原样吐回不在这里拦 —— JSON 路同样收下它（只进会话缓存），两条路口径一致。
 * 守不住的一种：用**目标语言**写的拒答散文；按需路读者亲手点、「原文」一键可回，代价可见且可逆。
 */
function looksTranslated(source: string, out: string, lang: UserLang): boolean {
  if (!out.trim()) return false;
  if (out.trim() === source.trim()) return true;
  const cjk = (out.match(/[㐀-鿿]/g) ?? []).length;
  return lang === "zh-CN" ? cjk > 0 : cjk * 2 < (out.match(/\p{L}/gu) ?? []).length;
}

/** 预算按源文字符估计；截断后翻倍并增加余量，仍有硬上限。不是 tokenizer 的精确计数。 */
function outputBudget(chars: number, retry: boolean): number {
  return Math.min(MAX_OUTPUT_TOKENS, Math.max(retry ? 2048 : 1024, Math.ceil(chars * (retry ? 3 : 1.5)) + (retry ? 1024 : 512)));
}

export interface TranslatorOpts {
  /** 缓存落盘目录（`<dataDir>/translation-cache.json`）。 */
  dataDir: string;
  /** mock = 冒烟确定性伪翻译；live = 真发网关请求。与 STUDIO_ENGINE 同源（main.ts 接线）。 */
  mode: "mock" | "live";
  /** 覆盖翻译模型（缺省 env STUDIO_TRANSLATE_MODEL → `google/gemini-2.5-flash-lite`）。 */
  model?: string;
  /** Vercel AI Gateway 凭据。**服务端持有、全部租户共用**（缺省 env STUDIO_TRANSLATE_GATEWAY_KEY）。
   *  null/缺失 ⇒ 该路径如实失败并原文兜底，绝不静默假装成功。
   *  2026-10-30 自节点 · 也可以给 getter：**每次调用时**取（管理员在 /admin 运行时填 / 清 Vercel key，不用重启）；
   *  getter 回 null 与直接给 null 同义（落回 env）。 */
  gatewayKey?: string | null | (() => string | null);
  /**
   * 2026-09-21 · 租户 Space 的翻译通道：经已注册的 relay 隧道代调（`RelayHostClient.translateRequest`）。
   * 网关 key 与模型都在 relay，这台机不持有；**只在本机没有 `gatewayKey` 时才走它**（主 Studio 自己有 key，直连）。
   * status 0 = relay 没能到达网关 / 断连 / 超时；2xx 才有 content。
   */
  relayCall?: (req: { prompt: string; maxTokens?: number; timeoutMs?: number }) => Promise<{ status: number; content?: string; finishReason?: string; error?: string }>;
  /** 冒烟注入缝：替换真实的网关调用（不摸网络）。产品路径恒为 undefined。 */
  callOverride?: (prompt: string, timeoutMs: number, maxTokens?: number) => Promise<string>;
  /**
   * 2026-09-23 · 译文落缓存前的语义复核（Jev，见 translation-check.ts）：拦目标语言写的拒答 / 该翻没翻。
   * 缺省 = 不复核（租户 Space / mock / 没配 key），行为与接入前一字不差。
   */
  verifyOutputs?: TranslationCheck;
}

export class Translator {
  private readonly model: string;
  private readonly cachePath: string;
  /** 插入序即淘汰序（Map 保序）；启动时懒加载磁盘缓存。 */
  private cache: Map<string, string> | null = null;
  private readonly inflight = new Map<string, Promise<string>>();
  private flushTimer: NodeJS.Timeout | null = null;
  /** 批量路「原样返回」的键：会话内承认（整段代码、或本来就是读者语言的正文，别反复外呼），
   *  但**绝不落盘**——2026-08-21 实证事故：`New bug queued: {title}` 被模型偷懒原样返回
   *  并写进磁盘缓存，此后每条 bug 建单推送永远英文。原样结果只配活一个进程生命周期。 */
  private readonly sessionOnly = new Set<string>();
  /**
   * **负缓存**（T151 治本）：key → 连续拒答次数。达 `REFUSAL_GIVEUP_AT` 后这个 key
   * 不再被算成"待翻的 miss"，于是后续请求对它**零外呼**（原文兜底不变）。
   * 与 `sessionOnly` 同款寿命 —— 只活一个进程生命周期，重启后给它一次重新证明的机会。
   */
  private readonly refusals = new Map<string, number>();
  /**
   * 被拒答或截断的**多条块**里的键：下一轮各自单独成块。
   * 没有这一步，一条有毒的字符串会把同块的 29 条无辜文案一起算成拒答、一起被拉黑；
   * 隔离之后计数才落到真正那一条身上（无辜的那些单独翻一次就成功落盘了）。
   */
  private readonly batchIsolate = new Set<string>();
  /** 截断恢复独立于拒答计数：下次单条请求使用更充足的输出预算，成功后清掉。 */
  private readonly truncatedRetry = new Set<string>();
  /** 超长跳过每个 key 只记一次；同 CACHE_CAP 有界，不保存源文。 */
  private readonly tooLongLogged = new Set<string>();

  constructor(private readonly opts: TranslatorOpts) {
    this.model = opts.model ?? process.env["STUDIO_TRANSLATE_MODEL"]?.trim() ?? DEFAULT_TRANSLATE_MODEL;
    this.cachePath = join(opts.dataDir, "translation-cache.json");
  }

  /** 2026-10-30 自节点 · 网关 key 按调用时取（`opts.gatewayKey` 可以是 getter）；null ⇒ 落回 env（与从前构造时读一次同一口径）。 */
  private get gatewayKey(): string | null {
    const g = this.opts.gatewayKey;
    const v = typeof g === "function" ? g() : g;
    return v ?? process.env["STUDIO_TRANSLATE_GATEWAY_KEY"]?.trim() ?? null;
  }

  /**
   * 失败行的**内容标识**（负边界：只写标识，**绝不写原文**）。
   * `key` 是 `sha256(lang\n text)` 的前 12 位 —— **从内容推出**，所以同一串跨进程重启仍是
   * 同一个值：「同一条在重试」与「不同条各失败一次」因此在日志里一眼分得开
   * （从前这行只有 `{lang, size, err}`，key 就在同一个 chunk 里却没写进去）。
   */
  private idFields(ctx: TenantCtx, key: string, lang: UserLang): Record<string, unknown> {
    return { project: ctx.projectId ?? null, lang, key: key.slice(0, 12) };
  }

  /** 这个 key 已经被负缓存判死了吗（达阈值 ⇒ 不再发请求）。 */
  private givenUp(key: string): boolean {
    return (this.refusals.get(key) ?? 0) >= REFUSAL_GIVEUP_AT;
  }

  /**
   * 记一次拒答。**只有单条块才计数** —— 多条块先隔离（见 `batchIsolate`），
   * 下一轮各自单独送，计数才落在真正被拒的那一条上。
   * 首次与"就此放弃"各留一条 **info**（默认级别看得见，答得出「哪条、几次、何时停」），
   * 中间几次降 **debug**（不再反复刷 WARN，也不凭空消失）。
   */
  private noteRefusal(ctx: TenantCtx, key: string, lang: UserLang, reason: unknown): void {
    const attempt = (this.refusals.get(key) ?? 0) + 1;
    this.refusals.set(key, attempt);
    const fields = { ...this.idFields(ctx, key, lang), attempt, ...failureFields(reason) };
    if (attempt >= REFUSAL_GIVEUP_AT) {
      log.info("translation refused — giving up on this string (no further requests)", { ...fields, retryAfterRestart: true });
    } else if (attempt === 1) {
      log.info("translation refused by the model", fields);
    } else {
      log.debug("translation refused by the model", fields);
    }
  }

  /**
   * 把一段面向人的英文罐头文案翻成读者的 Output Lang。永不 reject —— 失败原文兜底。
   * `ctx.projectId` 是执行缝的负载归因（W2），不参与翻译内容。
   */
  async localize(ctx: TenantCtx, text: string, lang: UserLang | null | undefined): Promise<string> {
    if (!lang || lang === "en" || !text.trim()) return text;
    if (this.opts.mode === "mock") return `[[${lang}]] ${text}`;
    const key = createHash("sha256").update(`${lang}\n${text}`).digest("hex");
    const cache = this.loadCache();
    const hit = cache.get(key);
    if (hit !== undefined) return hit;
    if (this.givenUp(key)) return text; // 负缓存：这一条已被判死，零请求、原文兜底
    const running = this.inflight.get(key);
    if (running) return running;
    const job = this.runOnce(ctx, text, lang)
      .then(async (translated) => {
        // 罐头路（源文恒为英文散文）的方向守卫：模型把原文原样吐回、或目标中文却零 CJK，
        // 都不是译文——不落缓存（毒一条就是永远英文），本次原文兜底，下次真再试。
        if (translated.trim() === text.trim() || (lang === "zh-CN" && !/[㐀-鿿]/.test(translated))) {
          // T151 · 这也是一种拒答（模型没干活），从前既不计数也不带标识、只把**原文片段**打进日志
          //（`text: text.slice(0, 80)` —— 负边界明令禁止），于是同样无限重试。同族一并收口。
          this.noteRefusal(ctx, key, lang, "the model returned the text effectively untranslated");
          return text;
        }
        // 方向守卫过了、却可能是用目标语言写的拒答散文 —— 落盘前再过一道语义复核（没接 ⇒ 直接收下）。
        const [rejected] = await this.rejectedByCheck([{ source: text, output: translated }], lang);
        if (rejected !== undefined) {
          this.noteRefusal(ctx, key, lang, `the output check flagged it as not a translation (p=${rejected})`);
          return text;
        }
        this.store(key, translated);
        return translated;
      })
      .catch((err) => {
        // 兜底原文：翻译是锦上添花，绝不能让一次上游失败吞掉消息本体。
        // 分类同批量路：拒答计数并降级，瞬态保持 WARN 且不计数。
        if (failureKindOf(err) === "refusal") this.noteRefusal(ctx, key, lang, err);
        else log.warn("translation failed — falling back to the original text", { ...this.idFields(ctx, key, lang), ...failureFields(err) });
        return text;
      })
      .finally(() => this.inflight.delete(key));
    this.inflight.set(key, job);
    return job;
  }

  /**
   * **同步**取版 —— 给不能 await 的调用点（如 WS 帧分发内的状态变更序列：New Chat 的
   * 截点/会话作废与后续帧的处理顺序**不容被 await 撕开**，实测撕开会让紧随的 chat.send
   * 抢跑进旧会话）。缓存命中/en/mock 即刻给终稿；miss 先返回英文原文并**后台预热**缓存
   * （同文下一次即译文）。
   */
  peek(ctx: TenantCtx, text: string, lang: UserLang | null | undefined): string {
    if (!lang || lang === "en" || !text.trim()) return text;
    if (this.opts.mode === "mock") return `[[${lang}]] ${text}`;
    const key = createHash("sha256").update(`${lang}\n${text}`).digest("hex");
    const hit = this.loadCache().get(key);
    if (hit !== undefined) return hit;
    void this.localize(ctx, text, lang); // 后台预热；本次先如实给英文，绝不等
    return text;
  }

  /**
   * **按需**翻译（2026-09-21 Ethan：混语 team 里 chat 消息 / ask 卡 / Issue 卡上的「翻译」按钮）——
   * 读者亲手点的，所以等终稿再返回；同序同长，翻不了的条目原样回去，永不 reject。
   * **不判内容**：要不要翻由读者自己决定，这里只跳过空串（面板的自动翻译路与它的内容跳过闸
   * 已于同日整条摘除）。条数 + 字符双闸分块、缓存 / 负缓存 / 截断守卫照旧。
   */
  async translateOnDemand(ctx: TenantCtx, texts: string[], lang: UserLang | null | undefined): Promise<string[]> {
    return (await this.translateOnDemandReport(ctx, texts, lang)).texts;
  }

  /**
   * 同一次按需翻译，外加**这一次有几条没翻成**（`failed` = 本次真发了请求、而所在块失败的条数）。
   * 2026-09-21 · 原文兜底对读者是对的，但对「翻译」按钮不够：pioneer 上网关 key 缺席，每次点击都整块失败，
   * 接口却照样 200 + 原文 —— 按钮翻到「原文」、正文一字未变，读者分不清是失败还是本来就是这个语言。
   * 超长跳过 / 负缓存放弃是**有意不发**，不计入 failed；经 relay 时总预算见底而没发出去的块**计入**
   * （读者要知道还有没翻的，再点一次只补剩下的 —— 已翻好的块在缓存里）。
   */
  async translateOnDemandReport(ctx: TenantCtx, texts: string[], lang: UserLang | null | undefined): Promise<{ texts: string[]; failed: number }> {
    if (!lang) return { texts, failed: 0 };
    if (this.opts.mode === "mock") return { texts: texts.map((t) => (t.trim() ? `[[${lang}]] ${t}` : t)), failed: 0 };
    let failed = 0;
    const pending = new Map<string, string>(); // key → 原文（同文自动去重）
    for (const text of texts) {
      if (!text.trim()) continue;
      const key = this.keyOf(text, lang);
      if (this.loadCache().get(key) !== undefined) continue;
      if (this.skipTooLong(ctx, key, lang, text.length)) continue;
      if (this.givenUp(key)) continue; // 负缓存：被判死的 key 零请求
      pending.set(key, text);
    }
    // 块**保持串行**（Ethan 2026-09-22）；经 relay 时整次点击一个总预算，每块只拿剩余的那一份（`RELAY_CLICK_BUDGET_MS`）。
    // 见底就停：没发出去的块没失败过 ⇒ 不进 noteChunkFailure（不计负缓存、不隔离），只计 failed、原文兜底。
    const startedAt = Date.now();
    const chunks = chunkEntries([...pending.entries()], this.batchIsolate);
    for (const [i, chunk] of chunks.entries()) {
      const left = this.viaRelay ? RELAY_CLICK_BUDGET_MS - (Date.now() - startedAt) : undefined;
      if (left !== undefined && left < RELAY_MIN_CHUNK_BUDGET_MS) {
        const skipped = chunks.slice(i).reduce((n, c) => n + c.length, 0);
        failed += skipped;
        log.warn("on-demand translation ran out of its relay budget — keeping originals for the unsent chunks", {
          project: ctx.projectId ?? null, lang, chunksLeft: chunks.length - i, size: skipped, elapsedMs: Date.now() - startedAt,
        });
        break;
      }
      try {
        const translated = await this.runBatch(ctx, chunk.map(([, t]) => t), lang, left);
        // 语义复核只看真改了字的那些（原样返回本就只进会话缓存、不落盘）；复核本就逐条判，被拦的那一条直接计拒答
        //（不必像解析层失败那样先隔离），同块其余照常落缓存。
        const changed = chunk.map((_, i) => i).filter((i) => translated[i] !== chunk[i]![1]);
        const verdicts = await this.rejectedByCheck(changed.map((i) => ({ source: chunk[i]![1], output: translated[i]! })), lang);
        const rejected = new Map(changed.map((i, n) => [i, verdicts[n]] as const).filter(([, p]) => p !== undefined));
        chunk.forEach(([key, src], i) => {
          const p = rejected.get(i);
          if (p !== undefined) {
            failed += 1;
            this.noteRefusal(ctx, key, lang, `the output check flagged it as not a translation (p=${p})`);
            return;
          }
          this.store(key, translated[i]!, translated[i] !== src);
        });
      } catch (err) {
        failed += chunk.length;
        this.noteChunkFailure(ctx, chunk, lang, err, "batch translation failed — keeping originals for this chunk");
      }
    }
    // 再读一遍缓存拿终稿（失败块 miss，原样返回）
    return { texts: texts.map((text) => (text.trim() ? (this.loadCache().get(this.keyOf(text, lang)) ?? text) : text)), failed };
  }

  /**
   * 语义复核（`verifyOutputs`）：逐条返回被拦下那条的概率，没被拦 ⇒ undefined。
   * 没接复核 / 复核判不了 ⇒ 全 undefined（照旧收下，fail-open —— 复核挂了不能让翻译整条停摆）。
   */
  private async rejectedByCheck(pairs: Array<{ source: string; output: string }>, lang: UserLang): Promise<Array<number | undefined>> {
    if (!this.opts.verifyOutputs || pairs.length === 0) return pairs.map(() => undefined);
    const scores = await this.opts.verifyOutputs(pairs, lang);
    return pairs.map((_, i) => {
      const p = scores?.[i];
      return p !== undefined && p >= TRANSLATION_REJECT_MIN ? p : undefined;
    });
  }

  private keyOf(text: string, lang: UserLang): string {
    return createHash("sha256").update(`${lang}\n${text}`).digest("hex");
  }

  private skipTooLong(ctx: TenantCtx, key: string, lang: UserLang, sourceChars: number): boolean {
    if (sourceChars <= MAX_SOURCE_CHARS) return false;
    if (!this.tooLongLogged.has(key)) {
      this.tooLongLogged.add(key);
      if (this.tooLongLogged.size > CACHE_CAP) this.tooLongLogged.delete(this.tooLongLogged.values().next().value!);
      log.info("too long to translate", { ...this.idFields(ctx, key, lang), sourceChars, maxSourceChars: MAX_SOURCE_CHARS });
    }
    return true;
  }

  /**
   * 一块翻译失败了 —— 按类分叉（这是本 bug 的两半在代码里的汇合点）。
   *
   * - **拒答**：单条块 ⇒ 计数（`noteRefusal` 自带内容标识与级别）；多条块 ⇒ 先**隔离**，
   *   下一轮各自单独送，计数才落到真正被拒的那一条上，无辜的同块文案单独翻一次就成功了。
   * - **瞬态**：保持 **WARN**，带上这一块的 key 列表（同样只写标识、不写原文）。
   */
  private noteChunkFailure(ctx: TenantCtx, chunk: Array<[string, string]>, lang: UserLang, err: unknown, warnMsg: string): void {
    if (failureKindOf(err) === "refusal") {
      if (chunk.length === 1) {
        this.noteRefusal(ctx, chunk[0]![0], lang, err);
      } else {
        for (const [key] of chunk) this.batchIsolate.add(key);
        log.info("batch translation refused — isolating this chunk for one-by-one retry", {
          project: ctx.projectId ?? null, lang, size: chunk.length,
          keys: chunk.map(([k]) => k.slice(0, 12)), ...failureFields(err),
        });
      }
      return;
    }
    if (err instanceof TranslateFailure && err.details.reason === "truncated") {
      for (const [key] of chunk) {
        this.batchIsolate.add(key);
        this.truncatedRetry.add(key);
      }
    }
    log.warn(warnMsg, {
      project: ctx.projectId ?? null, lang, size: chunk.length,
      keys: chunk.map(([k]) => k.slice(0, 12)), ...failureFields(err),
    });
  }

  private async runBatch(ctx: TenantCtx, texts: string[], lang: UserLang, timeoutMs = BATCH_TIMEOUT_MS): Promise<string[]> {
    const prompt = [
      `Translate each string in the JSON array below into ${languageName(lang)}.`,
      "They are user-facing product texts (project task ledger lines, scheduled-task descriptions, team chat messages, decision-card questions and options).",
      "Keep @mentions, member names, code spans, file paths, URLs, ids, numbers and emoji exactly as they are;",
      "preserve markdown; add nothing and drop nothing.",
      `Reply with ONLY a JSON array of ${texts.length} translated strings, same order — no code fence, no notes.`,
      "",
      JSON.stringify(texts),
    ].join("\n");
    const retry = texts.some((t) => this.truncatedRetry.has(this.keyOf(t, lang)));
    const reply = await this.callGateway(prompt, timeoutMs, texts, outputBudget(texts.reduce((n, t) => n + t.length, 0), retry));
    const body = reply.content.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "").trim();
    const diagnostics = (): { head: string; details: FailureDetails } => {
      const printable = safeDiagnostic(body, texts);
      return { head: printable.slice(0, 80), details: {
        bodyBytes: Buffer.byteLength(body, "utf8"),
        ...(reply.finishReason ? { finishReason: reply.finishReason } : {}),
        tail: printable.slice(-40),
      } };
    };
    let arr: unknown;
    try {
      arr = JSON.parse(body);
    } catch {
      // JSON 开头表示模型正在按结构回答；截断/格式损坏属于可恢复失败，不能计成拒答。
      const structured = /^[\[{"]/.test(body);
      const repaired = body.startsWith("[") ? repairJsonArray(body) : null;
      try {
        if (repaired === null) throw new SyntaxError("not repairable");
        arr = JSON.parse(repaired);
      } catch {
        // 2026-09-22 · 单条块时 flash-lite 常常省掉数组、直接回译文（pioneer：一条 53 字的聊天消息连回三次
        // 裸译文 ⇒ 被计成拒答、判死到重启）。过了方向守卫的裸文本就是译文 —— **前提是它答完了**：
        // 被 token 上限掐断的半句（review #1）落进缓存就是永久的半截译文，必须走截断重试（隔离 + 加预算）。
        // 没闭合的 `"…` 同理：那是按结构回答到一半，不是裸文本。
        const bare = !structured && texts.length === 1 && looksTranslated(texts[0]!, body, lang);
        const cutOff = reply.finishReason === "length" || reply.finishReason === "max_tokens";
        if (bare && !cutOff) return [body];
        const truncated = structured || bare;
        const { head, details } = diagnostics();
        throw new TranslateFailure(truncated ? "transient" : "refusal",
          `the batch translator returned ${truncated ? (bare ? "truncated text" : "truncated JSON") : "non-JSON"} (${head}…)`,
          { ...details, ...(truncated ? { reason: "truncated" as const } : {}) });
      }
    }
    // 同族：单条块回了一个 JSON 字符串（带引号的裸译文）。
    if (texts.length === 1 && typeof arr === "string" && looksTranslated(texts[0]!, arr, lang)) arr = [arr];
    if (!Array.isArray(arr) || arr.length !== texts.length || arr.some((v) => typeof v !== "string" || !(v as string).trim())) {
      // 形状不对是**瞬态**：同一串下一轮很可能就对了，不该被永久钉死成英文。
      throw new TranslateFailure("transient", `the batch translator shape mismatch (got ${Array.isArray(arr) ? arr.length : typeof arr}, want ${texts.length})`, diagnostics().details);
    }
    return arr as string[];
  }

  private runOnce(ctx: TenantCtx, text: string, lang: UserLang): Promise<string> {
    const prompt = [
      `Translate the user-facing product message between the markers into ${languageName(lang)}.`,
      "Keep @mentions, member names, code spans, file paths, URLs, numbers and emoji exactly as they are;",
      "preserve line breaks and markdown; add nothing and drop nothing.",
      "Reply with ONLY the translated message — no quotes, no preamble, no notes.",
      "",
      "<<<MESSAGE",
      text,
      "MESSAGE>>>",
    ].join("\n");
    return this.callGateway(prompt, TRANSLATE_TIMEOUT_MS, [text]).then((reply) => reply.content);
  }

  /** 这台机的网关调用经 relay 代调（本机没有 key、且接了 relayCall；冒烟的 callOverride 优先于两者）。
   *  `callGateway` 的分流与按需翻译的总预算认同一个判据 —— 预算只该压在真走隧道的那条路上。 */
  private get viaRelay(): boolean {
    return !this.opts.callOverride && !this.gatewayKey && !!this.opts.relayCall;
  }

  /**
   * 一次 Vercel AI Gateway 调用（OpenAI 兼容）。**凭据由服务端持有、全部租户共用同一条路**：
   * 不再 spawn 租户机上的 claude CLI、不再花租户的账号额度、也不要求租户机装着它。
   *
   * 失败一律裹成 `TranslateFailure("transient", …)` —— 网络/超时/上游非 2xx 都可能下一轮就好了。
   * **拒答只可能由 runBatch 的解析层判定**（拿到 2xx 正文却不是 JSON），这里不越权分类。
   */
  private async callGateway(prompt: string, timeoutMs: number, sources: readonly string[], maxTokens?: number): Promise<GatewayReply> {
    if (this.opts.callOverride) return { content: await this.opts.callOverride(prompt, timeoutMs, maxTokens) };
    if (this.viaRelay) return this.callRelay(this.opts.relayCall!, prompt, timeoutMs, sources, maxTokens);
    const gatewayKey = this.gatewayKey;
    if (!gatewayKey) {
      // 如实失败并原文兜底 —— 绝不静默假装成功（那会把英文当译文钉进缓存）。
      throw new TranslateFailure("transient", "the translation gateway key is not configured");
    }
    let res: Response;
    try {
      res = await fetch(GATEWAY_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${gatewayKey}` },
        body: JSON.stringify({ model: this.model, messages: [{ role: "user", content: prompt }], temperature: 0,
          ...(maxTokens === undefined ? {} : { max_tokens: maxTokens }) }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const timedOut = err instanceof Error && err.name === "TimeoutError";
      throw new TranslateFailure(
        "transient",
        timedOut
          ? `the translation gateway timed out after ${Math.round(timeoutMs / 1000)}s`
          : `the translation gateway request failed: ${safeDiagnostic(String(err), sources)}`,
      );
    }
    if (!res.ok) {
      const responseBody = await res.text().catch(() => "");
      const printable = safeDiagnostic(responseBody, sources);
      throw new TranslateFailure("transient", `the translation gateway returned HTTP ${res.status}: ${printable.slice(0, 200)}`, {
        bodyBytes: Buffer.byteLength(responseBody, "utf8"), tail: printable.slice(-40),
      });
    }
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      throw new TranslateFailure("transient", "the translation gateway returned a non-JSON envelope");
    }
    const envelope = body as { choices?: Array<{ message?: { content?: unknown }; finish_reason?: unknown; stop_reason?: unknown }>; stop_reason?: unknown } | null;
    const choice = envelope?.choices?.[0];
    const content = typeof choice?.message?.content === "string" ? choice.message.content.trim() : "";
    const rawFinishReason = [choice?.finish_reason, choice?.stop_reason, envelope?.stop_reason]
      .find((v): v is string => typeof v === "string" && v.length > 0);
    const finishReason = normalizeFinishReason(rawFinishReason);
    if (!content) throw new TranslateFailure("transient", "the translation gateway returned nothing", {
      bodyBytes: 0, tail: "", ...(finishReason ? { finishReason } : {}),
    });
    return { content, ...(finishReason ? { finishReason } : {}) };
  }

  /**
   * 2026-09-21 · 同一次调用，换成经 relay 代调（租户 Space：key 在 relay，不在本机）。
   * 失败口径与直连那条路一致 —— 一律 `transient`（断连 / 超时 / 上游非 2xx 都可能下一轮就好），
   * **拒答仍只由 runBatch 的解析层判定**。relay 的 `error` 是封闭集合的机器码（`gateway_timeout` / `unconfigured` /
   * `relay_disconnected` …）⇒ 原样落日志；形状不像机器码的才过 `safeDiagnostic` —— 后者按词擦，一句英文散文里的
   * the / is / no 撞上原文就整段变成 `[source omitted]`，五种失败原因在 Space 的日志里于是长得一模一样。
   *
   * 等待上限 `RELAY_CALL_TIMEOUT_CAP_MS`：Space 上这次点击本身是一发经隧道的 HTTP，relay 给它 60s；批量那条
   * 直连用的 90s 在这条路上只会变成「用户那头已经 504 了，relay 还在替他打网关」。
   */
  private async callRelay(call: NonNullable<TranslatorOpts["relayCall"]>, prompt: string, timeoutMs: number, sources: readonly string[], maxTokens?: number): Promise<GatewayReply> {
    const res = await call({ prompt, timeoutMs: Math.min(timeoutMs, RELAY_CALL_TIMEOUT_CAP_MS), ...(maxTokens === undefined ? {} : { maxTokens }) });
    const finishReason = normalizeFinishReason(res.finishReason);
    if (res.status < 200 || res.status >= 300) {
      const raw = res.error ?? "no_detail";
      const why = /^[a-z0-9_]{1,48}$/.test(raw) ? raw : safeDiagnostic(raw, sources).slice(0, 200);
      throw new TranslateFailure("transient", res.status === 0
        ? `the relay translation service is unreachable: ${why}`
        : `the relay translation service returned HTTP ${res.status}: ${why}`);
    }
    const content = typeof res.content === "string" ? res.content.trim() : "";
    if (!content) throw new TranslateFailure("transient", "the relay translation service returned nothing", {
      bodyBytes: 0, tail: "", ...(finishReason ? { finishReason } : {}),
    });
    return { content, ...(finishReason ? { finishReason } : {}) };
  }

  private loadCache(): Map<string, string> {
    if (this.cache) return this.cache;
    this.cache = new Map();
    try {
      const raw = JSON.parse(readFileSync(this.cachePath, "utf-8")) as Record<string, string>;
      for (const [k, v] of Object.entries(raw)) {
        if (typeof v !== "string") continue;
        // 启动排毒：value 原样 == 源文（key = hash(lang\n源文) 能反证）的历史条目一律不认
        // ——旧代码把模型偷懒的原样返回落了盘（`New bug queued: {title}` 事故），载入即清。
        if (USER_LANGS.some((lang) => this.keyOf(v, lang) === k)) continue;
        this.cache.set(k, v);
      }
    } catch {
      // 没有缓存文件 / 坏 JSON ⇒ 从空缓存开始（坏文件会在下一次 flush 被完整重写）
    }
    return this.cache;
  }

  private store(key: string, translated: string, persist = true): void {
    // 翻成了 ⇒ 这一条不再是"被拒答的"：连击清零、隔离标记摘掉（下次它可以正常同块）。
    this.refusals.delete(key);
    this.batchIsolate.delete(key);
    this.truncatedRetry.delete(key);
    if (persist) this.sessionOnly.delete(key);
    else this.sessionOnly.add(key);
    const cache = this.loadCache();
    cache.set(key, translated);
    while (cache.size > CACHE_CAP) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
    // 落盘去抖（500ms）：一轮里多条罐头同时翻完只写一次；写失败只记日志（缓存是纯加速层）
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      // sessionOnly（批量路原样返回）只活在内存 —— 落盘就成了永久钉死的英文
      const snapshot = Object.fromEntries([...this.loadCache()].filter(([k]) => !this.sessionOnly.has(k)));
      try {
        mkdirSync(dirname(this.cachePath), { recursive: true });
      } catch {
        /* 目录已在（常态） */
      }
      void writeFile(this.cachePath, JSON.stringify(snapshot), "utf-8").catch((e) => {
        log.warn("translation cache flush failed", { err: String(e) });
      });
    }, 500);
    this.flushTimer.unref?.();
  }
}

/**
 * 批量分块：条数与字符双闸（通过单条准入上限后，超过分块字符闸的单条独占一块）。
 * `isolate` 里的 key **各自独占一块**（T151）：一条有毒的字符串害得整块被拒答之后，
 * 下一轮把它们拆开单独送 —— 无辜的那些一次就翻成了，计数只落在真正被拒的那一条上。
 */
function chunkEntries(entries: Array<[string, string]>, isolate: ReadonlySet<string> = new Set()): Array<Array<[string, string]>> {
  const chunks: Array<Array<[string, string]>> = [];
  let batch: Array<[string, string]> = [];
  let chars = 0;
  for (const entry of entries) {
    if (isolate.has(entry[0])) {
      if (batch.length > 0) { chunks.push(batch); batch = []; chars = 0; }
      chunks.push([entry]);
      continue;
    }
    if (batch.length > 0 && (batch.length >= BATCH_MAX_TEXTS || chars + entry[1].length > BATCH_MAX_CHARS)) {
      chunks.push(batch);
      batch = [];
      chars = 0;
    }
    batch.push(entry);
    chars += entry[1].length;
  }
  if (batch.length > 0) chunks.push(batch);
  return chunks;
}
