import type {
  ChatParams,
  ChatResponse,
  ChatChunk,
  ExtractionParams,
  ModelRole,
} from "../shared/types.js";
import { resolveEmbeddingConfig, type AIConfig, type EmbeddingConfig, type Config } from "../shared/config.js";
import { compatEndpointCredential, resolveGatewayKey } from "../shared/gateway-key.js";
import { ProviderRefusalError, type AIProvider, type IntelligenceLayer, type UrlContent } from "./types.js";
import { GeminiProvider } from "./providers/gemini.js";
import { ClaudeProvider } from "./providers/claude.js";
import { OpenAIProvider } from "./providers/openai.js";
import { ClaudeCliProvider } from "./providers/claude-cli.js";
import { FailoverManager } from "./failover.js";
import OpenAI from "openai";
import { createLayerLogger } from "../shared/logger.js";
import { parseLLMJson } from "../shared/utils.js";
import { noteAiFailure, noteAiSuccess } from "./upstream-health.js";

const log = createLayerLogger("intelligence");

// ─── Retry Configuration ───────────────────────────────────────────────────

const DEFAULT_MAX_RETRIES = 3;
const BASE_DELAY_MS = 1000;
const MAX_DELAY_MS = 16_000;
const JITTER_FACTOR = 0.25; // ±25% random variance

type ErrorCategory = "billing" | "rate_limit" | "server_error" | "connection" | "auth" | "unknown";

/** 账户没钱的几种说法：Gemini 预付额度用完、Anthropic 余额不足、DeepSeek 余额不足。 */
const BILLING_MESSAGE = /prepayment credits are depleted|credit balance is too low|insufficient balance/;

/** SDK 错误对象上的机器码（OpenAI 的 `insufficient_quota` 在 `.code` 或 `.error.code`，不在 message 里）。 */
function extractCode(err: unknown): string {
  if (!err || typeof err !== "object") return "";
  const e = err as { code?: unknown; error?: { code?: unknown } };
  for (const v of [e.code, e.error?.code]) if (typeof v === "string") return v.toLowerCase();
  return "";
}

/** Pull an HTTP status code off SDK error objects. Anthropic / OpenAI APIError
 *  carry `.status`; Gemini REST errors carry `.status` or a nested
 *  `.error.code`; some shims put a numeric (or numeric-string) `.code` at the
 *  top level. Checked numerically BEFORE any message-text regexing. */
function extractStatus(err: unknown): number | undefined {
  if (!err || typeof err !== "object") return undefined;
  const e = err as { status?: unknown; code?: unknown; error?: { code?: unknown } };
  for (const v of [e.status, e.code, e.error?.code]) {
    if (typeof v === "number" && v >= 100 && v < 600) return v;
    if (typeof v === "string" && /^\d{3}$/.test(v)) return parseInt(v, 10);
  }
  return undefined;
}

function classifyError(err: unknown): { category: ErrorCategory; retryable: boolean; status?: number } {
  // Structured status from SDK error properties first; regex over the message
  // text only as fallback (older SDKs / wrapped errors).
  let status = extractStatus(err);
  const msg = err instanceof Error ? err.message.toLowerCase() : "";
  if (status === undefined && msg) {
    const statusMatch = msg.match(/status(?:\s*code)?[:\s]*(\d{3})/);
    status = statusMatch ? parseInt(statusMatch[1]!, 10) : undefined;
  }

  // Billing (402 / 账户没钱)：重试没有用，要平台的人去充值。这一条必须排在限流前面。
  // Gemini 预付额度用完回的是 HTTP 402 + `status: RESOURCE_EXHAUSTED`，按消息文本会被下面那条认成限流，白等三次退避（约 8.6 秒）。
  if (status === 402 || BILLING_MESSAGE.test(msg) || extractCode(err) === "insufficient_quota") {
    return { category: "billing", retryable: false, status };
  }
  // Rate limit (429)
  if (status === 429 || msg.includes("rate limit") || msg.includes("too many requests") || msg.includes("quota") || msg.includes("resource_exhausted")) {
    return { category: "rate_limit", retryable: true, status: 429 };
  }
  // Auth errors (401, 403) — not retryable
  if (status === 401 || status === 403 || msg.includes("unauthorized") || msg.includes("forbidden") || msg.includes("invalid api key")) {
    return { category: "auth", retryable: false, status };
  }
  // Server errors (500, 502, 503, 529)
  if ((status && status >= 500) || msg.includes("overloaded") || msg.includes("internal server error") || msg.includes("service unavailable") || msg.includes("unavailable")) {
    return { category: "server_error", retryable: true, status };
  }
  // Connection / timeout errors (408 Request Timeout is retryable too)
  if (status === 408 || msg.includes("econnreset") || msg.includes("econnrefused") || msg.includes("etimedout") || msg.includes("fetch failed") || msg.includes("network") || msg.includes("socket") || msg.includes("deadline exceeded")) {
    return { category: "connection", retryable: true, status };
  }
  return { category: "unknown", retryable: false, status };
}

function getRetryDelay(attempt: number): number {
  const baseDelay = Math.min(BASE_DELAY_MS * Math.pow(2, attempt), MAX_DELAY_MS);
  const jitter = baseDelay * JITTER_FACTOR * (Math.random() * 2 - 1);
  return Math.round(baseDelay + jitter);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withRetry<T>(
  operation: () => Promise<T>,
  context: { role: string; provider: string },
  maxRetries = DEFAULT_MAX_RETRIES,
): Promise<T> {
  let lastError: unknown;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const out = await operation();
      noteAiSuccess(context.provider);
      return out;
    } catch (err) {
      // A decline is an answer, not a fault: nothing to retry or classify.
      if (err instanceof ProviderRefusalError) throw err;
      lastError = err;
      const { category, retryable, status } = classifyError(err);
      // 账户没钱：记进上游故障台账（/health.ai 与 424 `ai_upstream` 都读它），见 upstream-health.ts
      if (category === "billing") noteAiFailure(context, "billing", err);

      if (!retryable || attempt >= maxRetries) {
        log.error(
          { role: context.role, provider: context.provider, attempt, category, status, err: err instanceof Error ? err.message : String(err) },
          `AI call failed (${category}), not retrying`,
        );
        throw err;
      }

      const delay = getRetryDelay(attempt);
      log.warn(
        { role: context.role, provider: context.provider, attempt: attempt + 1, maxRetries, category, status, delayMs: delay },
        `AI call failed (${category}), retrying in ${delay}ms`,
      );
      await sleep(delay);
    }
  }

  throw lastError;
}

/**
 * Intelligence Manager — unified AI interface with model role assignment.
 *
 * Each role maps to one provider. A failed call propagates its error — the
 * request is not replayed on another provider, since providers handle
 * images/tools differently; later calls skip a provider in cooldown (see
 * FAILOVER_CHAINS). The one same-call move is a provider declining the
 * request (ProviderRefusalError): it goes to the next provider in the chain.
 */
/** Match x.com or twitter.com URLs */
const X_URL_PATTERN = /https?:\/\/(?:(?:www\.)?(?:x\.com|twitter\.com))\/\S+/i;
/** Match YouTube URLs (youtube.com/watch, youtu.be, youtube.com/shorts, etc.) */
const YOUTUBE_URL_PATTERN = /https?:\/\/(?:(?:www\.)?youtube\.com\/(?:watch\?[^\s]*v=|shorts\/|live\/)|youtu\.be\/)\S+/i;

/**
 * Provider failover chains (role-based resolution only — a forced provider
 * via withProvider() never degrades to a different provider).
 * Candidates that weren't constructed (missing API key) are filtered out at
 * resolve time. Providers without an entry get a single-element chain so
 * failover health (cooldowns) is consulted uniformly.
 */
const FAILOVER_CHAINS: Record<string, string[]> = {
  "claude-cli": ["claude-cli", "gemini"],
  "claude":     ["claude", "gemini"],
  "gemini":     ["gemini", "claude", "openai"],
};

export class IntelligenceManager implements IntelligenceLayer {
  private providers = new Map<string, AIProvider>();
  private failover = new FailoverManager();
  private aiConfig: AIConfig;
  private embeddingConfig: EmbeddingConfig;
  private geminiProvider?: GeminiProvider;
  private openaiProvider?: OpenAIProvider;
  /** 2026-10-30 自节点 · `embedding.provider: "gateway"` 时的向量化客户端（Vercel AI Gateway，key 每次经 getter 取、换了就重建）。 */
  private gatewayEmbedder?: OpenAIProvider;
  private xaiClient?: OpenAI;
  private xaiApiKey?: string;
  private xaiModel?: string;

  /** The currently active role (determines which provider/model to use) */
  private activeRole: ModelRole = "chat";
  /** If set, forces a specific provider (bypasses role-based lookup) */
  private forcedProvider?: string;

  constructor(config: Config) {
    this.aiConfig = config.ai;
    // 2026-10-30 自节点 · 不写 provider = gemini（现网，其余字段原样）；gateway 补缺省。没经 loadConfig 的直接构造（冒烟）同一口径
    this.embeddingConfig = resolveEmbeddingConfig(config.embedding);
    this.initProviders();
  }

  private initProviders(): void {
    const ai = this.aiConfig;

    if (ai.gemini?.api_key) {
      // Provider default model must be provider-native. Reading a role's
      // model id (chat / extraction / ...) is only safe when that role is
      // actually configured to use this provider — otherwise on failover
      // `injectRoleModel` deliberately skips injection (role.provider !==
      // resolved.name) and the provider falls back to defaultModel, which
      // would now be a foreign model id (e.g. a Claude id sent to Gemini).
      const geminiDefault = ai.chat?.provider === "gemini" ? ai.chat.model : undefined;
      const provider = new GeminiProvider(ai.gemini.api_key, geminiDefault ?? "gemini-2.5-flash");
      this.providers.set(provider.name, provider);
      this.geminiProvider = provider;
    }

    if (ai.claude?.api_key) {
      const claudeDefault = ai.extraction?.provider === "claude" ? ai.extraction.model : undefined;
      const provider = new ClaudeProvider(ai.claude.api_key, claudeDefault ?? "claude-sonnet-5-5");
      this.providers.set(provider.name, provider);
    }

    // 一把网关 key 的 getter（env GENKIAI_GATEWAY_KEY → GENKIAI_GATEWAY_KEY_FILE → ai.vercel_gateway.api_key）：gateway 向量化与
    // 「openai 的 base_url 不是 OpenAI 官方」（抽取走网关）共用；两者都不用时不建，不多记日志。
    // 2026-10-30 自节点 review#2 · 两把凭据分开（compatEndpointCredential）：base_url 指网关 ⇒ 只用网关 key，`ai.openai.api_key`
    // （会议转写直连 OpenAI 那把）哪怕写了也不发给 Vercel；base_url 没配 / 是 api.openai.com ⇒ 只用 `ai.openai.api_key`。
    const openaiBase = ai.openai?.base_url?.trim() || undefined;
    const openaiCredential = compatEndpointCredential(openaiBase);
    const openaiViaGateway = openaiCredential === "gateway";
    const gatewayKey = this.embeddingConfig.provider === "gateway" || openaiViaGateway
      ? resolveGatewayKey(ai.vercel_gateway?.api_key)
      : null;

    if (openaiViaGateway || ai.openai?.api_key) {
      // 2026-10-30 自节点 · `ai.openai.base_url`（如网关 /v1）让抽取角色可配 openai + 网关模型 id；没配 = 原来的官方客户端
      // maxRetries 0：重试只由本文件的 withRetry / 流式那一段做，SDK 不再叠一层。SDK 自己会把 HTTP 429 重发两次，
      // 而 OpenAI 的「账户没钱」（`insufficient_quota`）也是 429 —— 不关掉的话 billing 的「不重试」在这条路上不成立。
      const provider = new OpenAIProvider(
        openaiViaGateway ? gatewayKey! : ai.openai.api_key,
        undefined,
        { ...(openaiBase ? { baseURL: openaiBase } : {}), maxRetries: 0 },
      );
      this.providers.set(provider.name, provider);
      this.openaiProvider = provider;
    }

    if (this.embeddingConfig.provider === "gateway") {
      // maxRetries 0：重试由 embed() 的 withRetry 按小批做，SDK 不再叠一层
      this.gatewayEmbedder = new OpenAIProvider(gatewayKey!, this.embeddingConfig.model, { baseURL: this.embeddingConfig.base_url!, name: "gateway", maxRetries: 0 });
    }

    // xAI (Grok) — OpenAI-compatible, used for X/Twitter URL content reading
    if (ai.xai?.api_key) {
      this.xaiApiKey = ai.xai.api_key;
      this.xaiClient = new OpenAI({
        apiKey: ai.xai.api_key,
        baseURL: "https://api.x.ai/v1",
      });
      this.xaiModel = ai.xai.model ?? "grok-4-1-fast";
      log.info({ model: this.xaiModel }, "xAI (Grok) client initialized for X/Twitter URL reading");
    }

    // Claude CLI provider — uses local CLI binary with Pro/Max subscription, no API key needed
    const cliProvider = new ClaudeCliProvider();
    this.providers.set(cliProvider.name, cliProvider);

    // Register all providers with failover manager
    for (const provider of this.providers.values()) {
      this.failover.register(provider);
    }

    log.info(
      { providers: [...this.providers.keys()], hasXai: !!this.xaiClient, ...(this.openaiProvider ? { openaiKey: openaiViaGateway ? "gateway" : "ai.openai.api_key" } : {}) },
      "Intelligence providers initialized",
    );
    const emb = this.embeddingConfig;
    log.info(
      { provider: emb.provider, model: emb.model, dims: emb.dimensions, ...(emb.provider === "gateway" ? { keyNow: this.gatewayEmbedder!.hasKey() } : {}) },
      `embedding provider: ${emb.provider} model=${emb.model} dims=${emb.dimensions}`,
    );
  }

  /**
   * Resolve the provider for the current role or forced provider.
   * ALL providers go through failover health (chainless providers get a
   * single-element chain, so cooldowns recorded by reportFailure matter for
   * them too). Chain candidates that weren't constructed (missing API key)
   * are skipped. A forced provider (withProvider) is pinned to itself —
   * callers force a provider for capability reasons (e.g. gemini for
   * multimodal attachments), so degrading it to a sibling would be wrong.
   */
  private resolveProvider(): AIProvider {
    const name = this.forcedProvider ?? this.aiConfig[this.activeRole]?.provider ?? "gemini";

    const chain = (this.forcedProvider ? [name] : FAILOVER_CHAINS[name] ?? [name])
      .filter((n) => this.providers.has(n));

    if (chain.length > 0) {
      const resolved = this.failover.resolve(chain);
      if (resolved) {
        if (resolved.name !== name) {
          log.warn({ role: this.activeRole, requested: name, resolved: resolved.name }, "Provider degraded via failover");
        }
        return resolved;
      }
    }

    // Nothing in the chain was constructed — direct lookup for the error path
    const provider = this.providers.get(name);
    if (!provider) {
      throw new Error(`AI provider "${name}" not configured (role: ${this.activeRole})`);
    }
    return provider;
  }

  /**
   * Inject the active role's configured model (ai.<role>.model) into the
   * params when the caller didn't set one — this is what makes
   * ai.lightweight.model / ai.judgment.model live knobs instead of dead
   * config. Only injected when the RESOLVED provider is the role's configured
   * provider: pushing a role model into a failover substitute or a forced
   * provider would send e.g. a Gemini model id to the Claude API.
   */
  private injectRoleModel(params: ChatParams, provider: AIProvider): ChatParams {
    if (params.model) return params;
    const roleCfg = this.aiConfig[this.activeRole];
    if (!roleCfg?.model || roleCfg.provider !== provider.name) return params;
    return { ...params, model: roleCfg.model };
  }

  /** Create a copy of this manager scoped to a specific role */
  withRole(role: ModelRole): IntelligenceLayer {
    const scoped = Object.create(this) as IntelligenceManager;
    scoped.activeRole = role;
    scoped.forcedProvider = undefined;
    return scoped;
  }

  /** Create a copy that forces a specific provider (e.g. "claude") */
  withProvider(providerName: string): IntelligenceLayer {
    const scoped = Object.create(this) as IntelligenceManager;
    scoped.forcedProvider = providerName;
    return scoped;
  }

  /**
   * Where a declined request goes next: the first usable provider after
   * `current` in the role's failover chain. None for a forced provider
   * (pinned for capability reasons) or at the end of the chain.
   */
  private providerAfter(current: AIProvider): AIProvider | null {
    if (this.forcedProvider) return null;
    const name = this.aiConfig[this.activeRole]?.provider ?? "gemini";
    const chain = (FAILOVER_CHAINS[name] ?? [name]).filter((n) => this.providers.has(n));
    const at = chain.indexOf(current.name);
    const rest = at === -1 ? [] : chain.slice(at + 1);
    return rest.length > 0 ? this.failover.resolve(rest) : null;
  }

  async chat(params: ChatParams): Promise<ChatResponse> {
    let provider = this.resolveProvider();
    for (;;) {
      try {
        return await this.chatOn(provider, params);
      } catch (err) {
        const next = err instanceof ProviderRefusalError ? this.providerAfter(provider) : null;
        if (!next) throw err;
        log.warn(
          { role: this.activeRole, provider: provider.name, next: next.name, err: (err as Error).message },
          "Provider declined the request, sending it to the next provider in the chain",
        );
        provider = next;
      }
    }
  }

  private async chatOn(provider: AIProvider, params: ChatParams): Promise<ChatResponse> {
    const effectiveParams = this.injectRoleModel(params, provider);

    // Log the request
    const userMsg = params.messages.filter((m) => m.role === "user").pop();
    log.info(
      {
        role: this.activeRole,
        provider: provider.name,
        model: effectiveParams.model,
        messageCount: params.messages.length,
        userMessage: userMsg?.content.slice(0, 100),
        hasSystemPrompt: !!params.systemPrompt,
        hasTools: !!params.tools?.length,
      },
      "AI chat request",
    );

    const start = Date.now();
    let result: ChatResponse;
    try {
      result = await withRetry(
        () => provider.chat(effectiveParams),
        { role: this.activeRole, provider: provider.name },
      );
      this.failover.reportSuccess(provider.name);
    } catch (err) {
      // A decline is about this request, not the provider's health: no cooldown.
      if (!(err instanceof ProviderRefusalError)) {
        this.failover.reportFailure(provider.name, err instanceof Error ? err.message : String(err));
      }
      throw err;
    }
    const elapsed = Date.now() - start;

    log.info(
      {
        provider: provider.name,
        role: this.activeRole,
        elapsed,
        responseLength: result.content.length,
        response: result.content.slice(0, 200),
        usage: result.usage,
        finishReason: result.finishReason,
        hasToolCalls: !!result.toolCalls?.length,
      },
      "AI chat response",
    );
    return result;
  }

  async *chatStream(params: ChatParams): AsyncIterable<ChatChunk> {
    let provider = this.resolveProvider();
    let effectiveParams = this.injectRoleModel(params, provider);
    log.debug({ provider: provider.name, role: this.activeRole, model: effectiveParams.model }, "Starting chat stream");

    // Retry only when the provider failed before yielding its first chunk
    // ("stream initialization"). Once any chunk has been yielded the consumer
    // has already appended/rendered it; replaying the full stream would
    // duplicate that prefix in the user-visible output. So mid-stream errors
    // propagate untouched.
    let attempts = 0;
    while (true) {
      const iter = provider.chatStream(effectiveParams)[Symbol.asyncIterator]();
      let yielded = false;
      try {
        while (true) {
          const next = await iter.next();
          if (next.done) return;
          yielded = true;
          yield next.value;
        }
      } catch (err) {
        if (yielded) throw err;
        // Declined before any chunk: same move as chat(), on a fresh retry budget.
        const next = err instanceof ProviderRefusalError ? this.providerAfter(provider) : null;
        if (next) {
          log.warn(
            { role: this.activeRole, provider: provider.name, next: next.name, err: (err as Error).message },
            "Provider declined the request, sending it to the next provider in the chain",
          );
          provider = next;
          effectiveParams = this.injectRoleModel(params, provider);
          attempts = 0;
          continue;
        }
        const { retryable } = classifyError(err);
        if (!retryable || attempts >= DEFAULT_MAX_RETRIES) throw err;
        const delay = getRetryDelay(attempts);
        log.warn({ provider: provider.name, attempt: attempts + 1, delayMs: delay }, "Stream init failed, retrying");
        await sleep(delay);
        attempts++;
      }
    }
  }

  async extract<T>(params: ExtractionParams): Promise<T> {
    const extractionRole = this.withRole("extraction") as IntelligenceManager;

    const messages = params.messages ?? [
      { role: "user" as const, content: params.input },
    ];

    const systemPrompt = [
      params.instruction ?? "Extract the requested information from the input.",
      "Respond with valid JSON matching this schema:",
      JSON.stringify(params.schema, null, 2),
    ].join("\n\n");

    // extract() already benefits from withRetry inside chat(),
    // so no additional retry wrapper needed here
    const result = await extractionRole.chat({
      messages,
      systemPrompt,
      responseFormat: "json",
      temperature: 0,
    });

    try {
      return parseLLMJson<T>(result.content);
    } catch (err) {
      log.warn(
        { degraded: "extraction_parse", err, rawContent: result.content.slice(0, 300) },
        "DEGRADED: Extraction result is not valid JSON",
      );
      throw new Error("Extraction result is not valid JSON");
    }
  }

  /**
   * Pre-fetch content from URLs found in the user's message.
   * X/Twitter URLs → xAI (Grok), YouTube URLs → Gemini.
   * Called before intent analysis so the AI always has the actual content.
   */
  async prefetchUrls(text: string): Promise<UrlContent[]> {
    const urls = text.match(/https?:\/\/\S+/gi) ?? [];
    if (urls.length === 0) return [];

    const results: UrlContent[] = [];
    const tasks: Promise<void>[] = [];

    for (const url of urls) {
      if (X_URL_PATTERN.test(url) && this.xaiClient) {
        tasks.push(
          this.fetchXContent(url).then((content) => {
            if (content) results.push({ url, content, source: "xai" });
          }).catch((err) => {
            log.warn({ url, err: err instanceof Error ? err.message : String(err) }, "DEGRADED: X/Twitter prefetch failed, skipping");
          }),
        );
      } else if (YOUTUBE_URL_PATTERN.test(url) && this.geminiProvider) {
        tasks.push(
          this.fetchYoutubeContent(url).then((content) => {
            if (content) results.push({ url, content, source: "gemini" });
          }).catch((err) => {
            log.warn({ url, err: err instanceof Error ? err.message : String(err) }, "DEGRADED: YouTube prefetch failed, skipping");
          }),
        );
      }
    }

    if (tasks.length > 0) await Promise.all(tasks);
    return results;
  }

  private async fetchXContent(url: string): Promise<string | null> {
    log.info({ url }, "Pre-fetching X/Twitter post via xAI Responses API (x_search)");
    const start = Date.now();
    try {
      // xAI Responses API with x_search tool — the only way to get real-time X post data.
      // Uses /v1/responses endpoint (NOT /v1/chat/completions) with { type: "x_search" } tool.
      const body = {
        model: this.xaiModel!,
        input: [
          {
            role: "user",
            content: `Read this X/Twitter post and provide a detailed summary of its full content. Include the real post date, author handle, and all key points, arguments, and data. URL: ${url}`,
          },
        ],
        tools: [{ type: "x_search" }],
      };
      const res = await fetch("https://api.x.ai/v1/responses", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.xaiApiKey}`,
        },
        body: JSON.stringify(body),
      });

      if (!res.ok) {
        const errText = await res.text();
        log.warn({ url, status: res.status, error: errText.slice(0, 200) }, "xAI Responses API error");
        return null;
      }

      const json = (await res.json()) as {
        output?: Array<{
          type: string;
          content?: Array<{ type: string; text?: string }>;
        }>;
        output_text?: string;
      };
      const elapsed = Date.now() - start;

      // Extract text from the message output item
      const content =
        json.output_text ||
        json.output
          ?.filter((item) => item.type === "message")
          .flatMap((item) => item.content ?? [])
          .filter((c) => c.type === "output_text")
          .map((c) => c.text ?? "")
          .join("\n") ||
        "";

      log.info(
        { url, elapsed, responseLength: content.length, response: content.slice(0, 300) },
        "X/Twitter post pre-fetched via xAI",
      );
      return content || null;
    } catch (err) {
      log.warn({ url, err }, "Failed to pre-fetch X/Twitter post via xAI");
      return null;
    }
  }

  private async fetchYoutubeContent(url: string): Promise<string | null> {
    log.info({ url }, "Pre-fetching YouTube video via Gemini");
    const start = Date.now();
    try {
      const content = await this.geminiProvider!.readVideo(
        url,
        "Please provide a detailed summary of this video. Include the main topics discussed, key points, arguments, conclusions, and any important details.",
      );
      const elapsed = Date.now() - start;
      log.info(
        { url, elapsed, responseLength: content.length, response: content.slice(0, 200) },
        "YouTube video pre-fetched via Gemini",
      );
      return content || null;
    } catch (err) {
      log.warn({ url, err }, "Failed to pre-fetch YouTube video via Gemini");
      return null;
    }
  }

  async embed(texts: string[]): Promise<number[][]> {
    // 2026-10-30 自节点 · gateway 分支（自节点空库起步，不与 gemini 库互通）。key 没到 ⇒ 当次抛明确的错、不打网关、不重试；
    // 调用方（recall / 蒸馏）照旧按失败收口，key 文件出现后下一次调用就通。
    if (this.embeddingConfig.provider === "gateway") {
      const gw = this.gatewayEmbedder!;
      if (!gw.hasKey()) {
        throw new Error("gateway embedding key not configured (GENKIAI_GATEWAY_KEY / GENKIAI_GATEWAY_KEY_FILE / ai.vercel_gateway.api_key)");
      }
      return gw.embed(
        texts,
        this.embeddingConfig.model,
        this.embeddingConfig.dimensions,
        (call) => withRetry(call, { role: "embedding", provider: "gateway" }),
      );
    }

    // gemini 分支（现网）：以下与改前一字不差
    if (!this.geminiProvider) {
      throw new Error("Gemini provider not configured — required for embeddings");
    }

    // Retried per text: without it one transient 429 from the embedding API
    // fails a recall outright (and a distillation's whole batch).
    return this.geminiProvider.embed(
      texts,
      this.embeddingConfig.model,
      this.embeddingConfig.dimensions,
      (call) => withRetry(call, { role: "embedding", provider: "gemini" }),
    );
  }

  getHealthReport() {
    return this.failover.getHealthReport();
  }

  /**
   * Gracefully shut down every constructed provider that exposes shutdown()
   * (currently claude-cli, which kills its pooled CLI children and flushes
   * the session-id map). Errors are logged, never thrown — this runs inside
   * the daemon's shutdown sequence. Wave 2 wires the call into index.ts.
   */
  async shutdownProviders(): Promise<void> {
    await Promise.all(
      [...this.providers.values()].map(async (provider) => {
        if (typeof provider.shutdown !== "function") return;
        try {
          await provider.shutdown();
          log.info({ provider: provider.name }, "Provider shut down");
        } catch (err) {
          log.warn(
            { provider: provider.name, err: err instanceof Error ? err.message : String(err) },
            "Provider shutdown failed (continuing)",
          );
        }
      }),
    );
  }
}
