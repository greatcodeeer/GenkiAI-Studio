/**
 * 2026-09-23 · TypeSafe **Jev**（System One 类型化判定模型）的最小客户端（Ethan 拍板：选项类判定能交给它的交给它）。
 *
 * Jev 不生成文字：一次请求 = 一份 `state` + 一组具名问题（noul 是/否概率、choice 多选一带置信度、score 分级），
 * 所有问题并行判、一次返回。实测（本机 → api.typesafe.ai）暖连接 ~200–250ms、冷连接 500–800ms，十问与一问同价时。
 *
 * - 凭据：主仓 `config.json` 的 `ai.typesafe`（见 config.ts `jev`）⇒ 直连。租户 Space 不持有 key：经 relay 隧道代调
 *   （`{ relay }` 出站口，key / 模型版本 / 逐次调用日志都在 relay，同翻译那条）；relay 没报能力位 / 隧道断着 ⇒ `available`
 *   为 false，调用方当「没接」处理。两者都没有 ⇒ 调用方拿到 null 客户端，功能整条不启用，行为与接入前一字不差。
 * - **版本钉死**（缺省 `jev-1.13.0`）：`jev-latest` 会在服务端静默换代，判定口径跟着漂。
 * - 失败一律抛 `JevError`（网络 / 超时 / 非 2xx / 形状不对），**不重试**：两个调用方都是 fail-open —— 判不了就照旧，
 *   绝不因为一个外部判定服务挂了拦住立案或翻译。
 */
import { createLogger } from "./log.js";

const log = createLogger("jev");

export const DEFAULT_JEV_MODEL = "jev-1.13.0";
export const DEFAULT_JEV_BASE_URL = "https://api.typesafe.ai/v1";
/** Choice 的选项上限（服务端硬限 255）。 */
export const JEV_MAX_CHOICES = 255;

export interface JevConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
}

export type JevQuestion =
  | { type: "noul"; instructions: string }
  | { type: "choice"; instructions: string; criteria: Record<string, string> }
  | { type: "score"; instructions: string; criteria: string[] };

export interface JevNoulAnswer { type: "noul"; noul: number }
export interface JevChoiceAnswer { type: "choice"; choice: string; confidence: number; probabilities: Record<string, number> }
export interface JevScoreAnswer { type: "score"; score: number; confidence: number; probabilities: Record<string, number> }
export type JevAnswer = JevNoulAnswer | JevChoiceAnswer | JevScoreAnswer;

export interface JevResult {
  model: string;
  answers: Record<string, JevAnswer>;
  inputTokens: number;
  ms: number;
}

export class JevError extends Error {
  /**
   * `unavailable` = 经 relay 时这一次根本没到 Jev：隧道途中断开 / relay 没报能力位 / relay 没配 Jev。等同调用前
   * `available === false` —— 调用方当「没接」，不告警、不进熔断（review @ bf7b0813 工作区 m3：deploy-relay 重启 relay
   * 时正好在途的那次，不该让这台 Space 的功能停 60s）。超时 / Jev 的拒绝不算，照旧熔断。
   */
  constructor(message: string, readonly status: number | null = null, readonly unavailable = false) {
    super(message);
    this.name = "JevError";
  }
}

/** 2026-09-23 · 租户 Space 的出站口：relay 隧道（见 relay-client `jevRequest` / `jevAvailable`）。 */
export interface JevRelay {
  /** relay 报了 Jev 能力位且隧道在线。 */
  available(): boolean;
  call(req: { state: unknown; questions: Record<string, JevQuestion>; timeoutMs: number }): Promise<{
    status: number;
    answers?: unknown;
    model?: string;
    inputTokens?: number;
    /** relay / 隧道给的机器码（封闭集合，不回显内容）。 */
    error?: string;
  }>;
}

/** 直连（本机持 key）或经 relay 代调。 */
export type JevTarget = JevConfig | { relay: JevRelay };

export interface JevClientOpts {
  /** 冒烟注入缝：替换真实 fetch（不摸网络）。产品路径恒为 undefined。 */
  fetchImpl?: typeof fetch;
}

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
/** noul / confidence 是概率：越出 [0,1] 当形状错（fail-open），不能让一个坏值越过调用方的门槛（review#2 @ c89288ba）。 */
const isProb = (v: unknown): v is number => isNum(v) && v >= 0 && v <= 1;

/** choice / score 的 `probabilities` 是文档里的必带字段：缺了、不是对象、或有一个值不是概率 ⇒ 形状错（review @ 47a123be R1）。 */
function parseProbabilities(v: unknown): Record<string, number> | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const out: Record<string, number> = {};
  for (const [k, p] of Object.entries(v)) {
    if (!isProb(p)) return null;
    out[k] = p;
  }
  return out;
}

function parseAnswer(raw: unknown, question: JevQuestion): JevAnswer | null {
  if (!raw || typeof raw !== "object") return null;
  const a = raw as Record<string, unknown>;
  // 判别字段必须和问的类型一致：答非所问不能被按问题类型「扶正」成一个像样的答案（review @ 47a123be R1）。
  if (a["type"] !== question.type) return null;
  if (question.type === "noul") return isProb(a["noul"]) ? { type: "noul", noul: a["noul"] } : null;
  const probabilities = parseProbabilities(a["probabilities"]);
  if (!probabilities) return null;
  if (question.type === "choice") {
    const choice = a["choice"];
    // 类型安全是 Jev 的卖点，但这里仍按封闭集合复核一遍：越界的选项当形状错，不当判定。
    if (typeof choice !== "string" || !(choice in question.criteria) || !isProb(a["confidence"])) return null;
    return { type: "choice", choice, confidence: a["confidence"], probabilities };
  }
  return isNum(a["score"]) && isProb(a["confidence"]) ? { type: "score", score: a["score"], confidence: a["confidence"], probabilities } : null;
}

export class JevClient {
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly target: JevTarget, opts: JevClientOpts = {}) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  get via(): "direct" | "relay" {
    return "relay" in this.target ? "relay" : "direct";
  }

  /** 钉死的版本；经 relay 时由 relay 钉（本端不知道）⇒ null。 */
  get model(): string | null {
    return "relay" in this.target ? null : this.target.model;
  }

  /** 这会儿能不能判：直连恒 true；经 relay = 能力位 + 隧道在线。false ⇒ 调用方直接当「没接 Jev」，不外呼、不告警、不熔断。 */
  get available(): boolean {
    return "relay" in this.target ? this.target.relay.available() : true;
  }

  /** 一次 System One 判定。问题名即答案键；任一问题缺答或形状不对 ⇒ 整次按失败抛（调用方 fail-open）。 */
  async systemOne(state: unknown, questions: Record<string, JevQuestion>, timeoutMs: number): Promise<JevResult> {
    const t0 = Date.now();
    const raw = "relay" in this.target
      ? await this.viaRelay(this.target.relay, state, questions, timeoutMs)
      : await this.direct(this.target, state, questions, timeoutMs);
    const answers: Record<string, JevAnswer> = {};
    const got = raw.answers && typeof raw.answers === "object" ? (raw.answers as Record<string, unknown>) : undefined;
    for (const [name, question] of Object.entries(questions)) {
      const parsed = parseAnswer(got?.[name], question);
      if (!parsed) throw new JevError(`jev answer "${name}" is missing or malformed`, raw.status);
      answers[name] = parsed;
    }
    const ms = Date.now() - t0;
    log.debug("jev call", { model: raw.model, via: this.via, questions: Object.keys(questions).length, inputTokens: raw.inputTokens, ms });
    return { model: raw.model, answers, inputTokens: raw.inputTokens, ms };
  }

  private async direct(cfg: JevConfig, state: unknown, questions: Record<string, JevQuestion>, timeoutMs: number): Promise<RawReply> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${cfg.baseUrl.replace(/\/+$/, "")}/systemone`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${cfg.apiKey}` },
        body: JSON.stringify({ model: cfg.model, state, questions }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const timedOut = err instanceof Error && err.name === "TimeoutError";
      throw new JevError(timedOut ? `jev timed out after ${timeoutMs}ms` : `jev request failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!res.ok) {
      // 响应体可能回显 state（用户内容）——只留状态码，不进日志。
      throw new JevError(`jev returned HTTP ${res.status}`, res.status);
    }
    let body: { model?: unknown; answers?: unknown; usage?: { input_tokens?: unknown } } | null;
    try {
      body = (await res.json()) as typeof body;
    } catch {
      throw new JevError("jev returned a non-JSON body", res.status);
    }
    return {
      status: res.status,
      answers: body?.answers,
      model: typeof body?.model === "string" ? body.model : cfg.model,
      inputTokens: isNum(body?.usage?.input_tokens) ? body!.usage!.input_tokens as number : 0,
    };
  }

  /** relay 的回执已是结构化的（错误体不过路，`error` 是机器码）：0 = 没到达 Jev / 断连 / 超时 / 不支持，非 2xx = Jev 或 relay 的拒绝。 */
  private async viaRelay(relay: JevRelay, state: unknown, questions: Record<string, JevQuestion>, timeoutMs: number): Promise<RawReply> {
    const r = await relay.call({ state, questions, timeoutMs });
    if (r.status === 0) throw new JevError(`jev via relay failed: ${r.error ?? "unknown"}`, null, RELAY_UNAVAILABLE.has(r.error ?? ""));
    if (r.status < 200 || r.status >= 300) throw new JevError(`jev via relay returned HTTP ${r.status}${r.error ? ` (${r.error})` : ""}`, r.status);
    return { status: r.status, answers: r.answers, model: r.model ?? "relay", inputTokens: isNum(r.inputTokens) ? r.inputTokens : 0 };
  }
}

/** relay / 隧道的机器码里「这次没到 Jev」的那几个（relay-client `jevRequest` 与 relay `forwardJev` 给的）。 */
const RELAY_UNAVAILABLE: ReadonlySet<string> = new Set(["relay_disconnected", "relay_unsupported", "unconfigured"]);

interface RawReply {
  status: number;
  answers: unknown;
  model: string;
  inputTokens: number;
}
