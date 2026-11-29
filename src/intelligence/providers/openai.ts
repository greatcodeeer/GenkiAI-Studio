import OpenAI from "openai";
import type { AIProvider } from "../types.js";
import type { ChatParams, ChatResponse, ChatChunk } from "../../shared/types.js";
import { createLayerLogger } from "../../shared/logger.js";

const log = createLayerLogger("provider:openai");

/** 2026-10-30 自节点 · OpenAI 兼容口的可选项（Vercel AI Gateway 也是这一种口）。全不给 = 原来的官方 OpenAI 客户端。 */
export interface OpenAIProviderOptions {
  /** 根地址（如 `https://ai-gateway.vercel.sh/v1`）；缺省 SDK 的官方根。 */
  baseURL?: string;
  /** 日志 / 重试归属的名字；缺省 `openai`，网关向量化传 `gateway`。 */
  name?: string;
  /** SDK 自带重试；缺省 SDK 的值。调用方自己包重试（manager 的 withRetry）时传 0，免得两层叠加。 */
  maxRetries?: number;
}

export class OpenAIProvider implements AIProvider {
  readonly name: string;
  private defaultModel: string;
  private readonly apiKey: () => string | null;
  private readonly opts: OpenAIProviderOptions;
  /** 当前这把 key 建出来的客户端；key 变了（管理页后填 / 换 key）就重建。 */
  private built: { key: string; client: OpenAI } | null = null;

  /** `apiKey` 可以是 getter（2026-10-30 自节点：key 在运行中才到 / 会换，见 shared/gateway-key.ts）；字符串 = 原来的固定 key。 */
  constructor(apiKey: string | (() => string | null), defaultModel = "gpt-4o", opts: OpenAIProviderOptions = {}) {
    this.name = opts.name ?? "openai";
    this.defaultModel = defaultModel;
    this.opts = opts;
    this.apiKey = typeof apiKey === "function" ? apiKey : () => apiKey;
    if (typeof apiKey === "string") this.built = { key: apiKey, client: this.build(apiKey) };
  }

  private build(apiKey: string): OpenAI {
    return new OpenAI({
      apiKey,
      ...(this.opts.baseURL ? { baseURL: this.opts.baseURL } : {}),
      ...(this.opts.maxRetries !== undefined ? { maxRetries: this.opts.maxRetries } : {}),
    });
  }

  /** 现在有没有 key（getter 形态才可能为假）。 */
  hasKey(): boolean {
    return !!this.apiKey();
  }

  private get client(): OpenAI {
    const key = this.apiKey();
    if (!key) throw new Error(`${this.name}: API key not configured`);
    if (this.built?.key !== key) {
      if (this.built) log.info({ provider: this.name }, "API key changed — client rebuilt");
      this.built = { key, client: this.build(key) };
    }
    return this.built.client;
  }

  isAvailable(): boolean {
    return true;
  }

  /** Convert ChatParams.messages (+ systemPrompt) into OpenAI request
   *  messages. Shared by chat() and chatStream() so both carry assistant
   *  `tool_calls` — OpenAI 400s when a role:"tool" message doesn't follow an
   *  assistant message bearing the matching tool_calls. */
  private toMessages(params: ChatParams): OpenAI.ChatCompletionMessageParam[] {
    const messages: OpenAI.ChatCompletionMessageParam[] = [];

    if (params.systemPrompt) {
      messages.push({ role: "system", content: params.systemPrompt });
    }

    for (const m of params.messages) {
      if (m.role === "tool") {
        messages.push({
          role: "tool",
          content: m.content,
          tool_call_id: m.toolCallId ?? "",
        });
      } else if (m.role === "assistant" && m.toolCalls?.length) {
        messages.push({
          role: "assistant",
          // OpenAI expects content:null (not "") on a pure tool-call turn.
          content: m.content || null,
          tool_calls: m.toolCalls.map((tc) => ({
            id: tc.id,
            type: "function" as const,
            function: { name: tc.name, arguments: tc.arguments },
          })),
        });
      } else {
        messages.push({
          role: m.role as "system" | "user" | "assistant",
          content: m.content,
        });
      }
    }

    return messages;
  }

  async chat(params: ChatParams): Promise<ChatResponse> {
    const messages = this.toMessages(params);

    const tools = params.tools?.map((t) => ({
      type: "function" as const,
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      },
    }));

    const response = await this.client.chat.completions.create({
      model: params.model ?? this.defaultModel,
      messages,
      temperature: params.temperature,
      max_tokens: params.maxTokens,
      tools: tools?.length ? tools : undefined,
      // tool_choice is only legal when tools are declared.
      tool_choice: tools?.length && params.toolChoice === "none" ? "none" : undefined,
      response_format: params.responseFormat === "json"
        ? { type: "json_object" }
        : undefined,
    });

    const choice = response.choices[0];
    const content = choice?.message?.content ?? "";
    const toolCalls = choice?.message?.tool_calls?.map((tc) => ({
      id: tc.id,
      name: tc.function.name,
      arguments: tc.function.arguments,
    }));

    return {
      content,
      toolCalls: toolCalls?.length ? toolCalls : undefined,
      usage: {
        promptTokens: response.usage?.prompt_tokens ?? 0,
        completionTokens: response.usage?.completion_tokens ?? 0,
      },
      finishReason: choice?.finish_reason ?? undefined,
    };
  }

  async *chatStream(params: ChatParams): AsyncIterable<ChatChunk> {
    // Match chat() shape via the shared builder — including tool-role
    // messages AND assistant tool_calls. Previously the stream path dropped
    // assistant tool_calls, which 400s on OpenAI as soon as the history
    // contains a tool round-trip (tool messages must follow an assistant
    // message with tool_calls).
    const messages = this.toMessages(params);

    const stream = await this.client.chat.completions.create({
      model: params.model ?? this.defaultModel,
      messages,
      temperature: params.temperature,
      max_tokens: params.maxTokens,
      stream: true,
    });

    for await (const chunk of stream) {
      const delta = chunk.choices[0]?.delta?.content;
      if (delta) {
        yield { content: delta, done: false };
      }
    }
    yield { content: "", done: true };
  }

  /** Embedding — OpenAI 兼容 `POST <base>/embeddings`（2026-10-30 自节点：Vercel AI Gateway 收根级 `dimensions`，
   *  自己映射成 Gemini 的 `outputDimensionality`）。按 EMBED_BATCH 条一发、最多 EMBED_CONCURRENCY 发并行；`attempt`
   *  包每一发（manager 把 withRetry 传进来，429 只重发那一小批）。`encoding_format: "float"` 写明：SDK 不写时默认要 base64
   *  再自己解码，OpenAI 兼容口未必回 base64。 */
  async embed(
    texts: string[],
    model = "text-embedding-3-small",
    dimensions = 1536,
    attempt: <T>(call: () => Promise<T>) => Promise<T> = (call) => call(),
  ): Promise<number[][]> {
    if (texts.length === 0) return [];
    const EMBED_BATCH = 16;
    const EMBED_CONCURRENCY = 4;
    const batches: number[] = [];
    for (let i = 0; i < texts.length; i += EMBED_BATCH) batches.push(i);
    const results = new Array<number[]>(texts.length);
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < batches.length) {
        const start = batches[next++]!;
        const input = texts.slice(start, start + EMBED_BATCH);
        const response = await attempt(() => this.client.embeddings.create({
          model,
          input,
          dimensions,
          encoding_format: "float",
        }));
        const rows = [...response.data].sort((a, b) => a.index - b.index);
        if (rows.length !== input.length || rows.some((d) => !Array.isArray(d.embedding) || d.embedding.length === 0)) {
          throw new Error(`${this.name} embedding returned ${rows.length} vectors for ${input.length} inputs`);
        }
        rows.forEach((d, j) => {
          results[start + j] = d.embedding;
        });
      }
    };
    await Promise.all(Array.from({ length: Math.min(EMBED_CONCURRENCY, batches.length) }, () => worker()));
    return results;
  }
}
