import Anthropic from "@anthropic-ai/sdk";
import { ProviderRefusalError, type AIProvider } from "../types.js";
import type { ChatParams, ChatResponse, ChatChunk, Message, ToolCall } from "../../shared/types.js";
import { createLayerLogger } from "../../shared/logger.js";

const log = createLayerLogger("provider:claude");

/** System prompts longer than this get sent as a content-block array with
 *  cache_control so high-repetition callers (extraction runs per-message) hit
 *  Anthropic's prompt cache. Shorter prompts stay a bare string — they're
 *  below the model-side minimum cacheable prefix anyway. */
const CACHE_SYSTEM_MIN_CHARS = 1024;
/** Conversations longer than this get a cache breakpoint on the last message
 *  of the history prefix (second-to-last message) — the standard multi-turn /
 *  shared-prefix caching pattern. */
const CACHE_HISTORY_MIN_MESSAGES = 6;

/** Models from before always-on thinking (Claude 3.x, Haiku 4.5, Sonnet/Opus
 *  up to 4.6, dated 4.0 ids): they take sampling parameters and reply without
 *  thinking. Every later model answers 400 to a non-default temperature and
 *  thinks before it replies — for those the caller's temperature is dropped,
 *  effort is set explicitly, and max_tokens is sized for thinking plus the
 *  reply (thinking counts toward it even though its text isn't returned). */
const SAMPLING_MODEL = /^claude-(?:3-|haiku-4-5|(?:sonnet|opus)-4-(?:[0-6]\b|\d{8}))/;
const DEFAULT_MAX_TOKENS = 4096;
const DEFAULT_MAX_TOKENS_THINKING = 16000;
/** What this provider serves is extraction, classification and short chat,
 *  where low effort is the recommended starting point. */
const THINKING_EFFORT = "low";

export class ClaudeProvider implements AIProvider {
  readonly name = "claude";
  private client: Anthropic;
  private defaultModel: string;

  constructor(apiKey: string, defaultModel = "claude-sonnet-5-5") {
    this.client = new Anthropic({ apiKey });
    this.defaultModel = defaultModel;
  }

  isAvailable(): boolean {
    return true;
  }

  async chat(params: ChatParams): Promise<ChatResponse> {
    const req = this.buildRequest(params);

    const response = await this.client.messages.create({
      model: req.model,
      max_tokens: req.maxTokens,
      system: req.system,
      messages: req.messages,
      temperature: req.temperature,
      tools: req.tools,
      tool_choice: req.toolChoice,
      output_config: req.outputConfig,
    });

    // A safety decline is HTTP 200 with no usable content. Raise it so an
    // empty reply isn't parsed as "nothing to extract"; the manager sends the
    // request to the next provider in the chain.
    if (response.stop_reason === "refusal") {
      throw new ProviderRefusalError(this.name, req.model, response.stop_details?.category);
    }

    let content = "";
    const toolCalls: ChatResponse["toolCalls"] = [];

    for (const block of response.content) {
      if (block.type === "text") {
        content += block.text;
      } else if (block.type === "tool_use") {
        toolCalls.push({
          id: block.id,
          name: block.name,
          arguments: JSON.stringify(block.input),
        });
      }
    }

    return {
      content,
      toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
      usage: {
        promptTokens: response.usage.input_tokens,
        completionTokens: response.usage.output_tokens,
      },
      finishReason: response.stop_reason ?? undefined,
    };
  }

  /** Streaming path. Request-side conversion (tool history, tools declaration,
   *  tool_choice, caching) matches chat() exactly, so histories containing
   *  tool_use/tool_result round-trips stream fine. LIMITATION: only text
   *  deltas are yielded — if the model decides to CALL a tool mid-stream, the
   *  tool_use block is not surfaced (ChatChunk carries text only). Callers
   *  running tool turns must use chat(); the controller's tool loop already
   *  does. */
  async *chatStream(params: ChatParams): AsyncIterable<ChatChunk> {
    const req = this.buildRequest(params);

    const stream = this.client.messages.stream({
      model: req.model,
      max_tokens: req.maxTokens,
      system: req.system,
      messages: req.messages,
      temperature: req.temperature,
      tools: req.tools,
      tool_choice: req.toolChoice,
      output_config: req.outputConfig,
    });

    for await (const event of stream) {
      if (
        event.type === "content_block_delta" &&
        event.delta.type === "text_delta"
      ) {
        yield { content: event.delta.text, done: false };
      }
    }
    // Same decline check as chat(). Before any text was yielded the manager
    // can still move to the next provider; after that the consumer has
    // rendered a partial reply and gets the error.
    const final = await stream.finalMessage();
    if (final.stop_reason === "refusal") {
      throw new ProviderRefusalError(this.name, req.model, final.stop_details?.category);
    }
    yield { content: "", done: true };
  }

  /** Shared request assembly for chat() and chatStream(): system prompt
   *  (with cache_control), message conversion (native tool blocks vs textual
   *  flattening), tools declaration and tool_choice mapping, model override,
   *  and the per-model sampling / thinking shape (see SAMPLING_MODEL). */
  private buildRequest(params: ChatParams): {
    model: string;
    maxTokens: number;
    temperature: number | undefined;
    outputConfig: Anthropic.OutputConfig | undefined;
    system: string | Anthropic.TextBlockParam[] | undefined;
    messages: Anthropic.MessageParam[];
    tools: Anthropic.Tool[] | undefined;
    toolChoice: Anthropic.ToolChoice | undefined;
  } {
    const model = params.model ?? this.defaultModel;
    const sampling = SAMPLING_MODEL.test(model);

    const systemPrompt = params.systemPrompt
      ?? params.messages.find((m) => m.role === "system")?.content;

    // FIX 9: system as content-block array with cache_control when large.
    const system: string | Anthropic.TextBlockParam[] | undefined =
      systemPrompt === undefined
        ? undefined
        : systemPrompt.length > CACHE_SYSTEM_MIN_CHARS
          ? [{
              type: "text",
              text: systemPrompt,
              cache_control: { type: "ephemeral" },
            }]
          : systemPrompt;

    let tools: Anthropic.Tool[] | undefined = params.tools?.length
      ? params.tools.map((t) => ({
          name: t.name,
          description: t.description,
          input_schema: t.parameters as Anthropic.Tool.InputSchema,
        }))
      : undefined;

    // toolChoice mapping (FIX 4): "none" forbids NEW tool calls. Anthropic
    // requires `tools` to be declared whenever the history contains
    // tool_use/tool_result blocks, so:
    //   - history has tool blocks → keep tools declared + tool_choice {none}
    //   - history clean           → omit tools entirely (simplest "none")
    const historyHasToolBlocks = params.messages.some(
      (m) => (m.role === "assistant" && m.toolCalls?.length) || m.role === "tool",
    );
    let toolChoice: Anthropic.ToolChoice | undefined;
    if (params.toolChoice === "none") {
      if (historyHasToolBlocks && tools) {
        toolChoice = { type: "none" };
      } else {
        tools = undefined;
      }
    }

    // When no tools end up declared, native tool_use/tool_result blocks in the
    // history would 400 ("requests with tool blocks must define tools") — e.g.
    // the controller's tool-loop-cap-hit final call sends the full tool
    // conversation with NO tools param. Flatten tool traffic to text there.
    const native = !!tools;
    const messages = toAnthropicMessages(params.messages, native);

    // FIX 9: prefix-caching breakpoint on the last message of the history
    // prefix (second-to-last message) for long conversations.
    if (messages.length > CACHE_HISTORY_MIN_MESSAGES) {
      addCacheBreakpoint(messages[messages.length - 2]!);
    }

    return {
      model,
      maxTokens: params.maxTokens ?? (sampling ? DEFAULT_MAX_TOKENS : DEFAULT_MAX_TOKENS_THINKING),
      temperature: sampling ? params.temperature : undefined,
      outputConfig: sampling ? undefined : { effort: THINKING_EFFORT },
      system,
      messages,
      tools,
      toolChoice,
    };
  }
}

/** Parse a ToolCall's JSON argument string with the same tolerance gemini.ts
 *  uses: malformed JSON (possible when history written by another provider is
 *  replayed here) degrades to {} + warn instead of crashing the whole call. */
function safeParseArgs(tc: ToolCall): unknown {
  try {
    return JSON.parse(tc.arguments) as unknown;
  } catch (err) {
    log.warn(
      { err: err instanceof Error ? err.message : String(err), name: tc.name, rawArgs: tc.arguments.slice(0, 200) },
      "Claude history conversion: malformed tool call arguments, using {}",
    );
    return {};
  }
}

/**
 * Convert internal Messages to Anthropic MessageParams (template: gemini.ts
 * toContent).
 *
 * nativeToolBlocks=true (tools declared in the request):
 *   - assistant + toolCalls → content blocks [text?, ...tool_use]
 *   - role:"tool" → user message with a tool_result block; CONSECUTIVE tool
 *     messages merge into ONE user message (Anthropic requires all
 *     tool_results answering one assistant turn grouped in the next user turn)
 *
 * nativeToolBlocks=false (no tools declared): tool traffic is flattened to
 * plain text so the request can't trip Anthropic's "tool blocks require
 * tools" validation. Consecutive same-role messages are fine — the API
 * combines them into a single turn.
 */
function toAnthropicMessages(
  messages: Message[],
  nativeToolBlocks: boolean,
): Anthropic.MessageParam[] {
  const out: Anthropic.MessageParam[] = [];

  for (const m of messages) {
    if (m.role === "system") continue;

    if (m.role === "tool") {
      if (!nativeToolBlocks) {
        out.push({
          role: "user",
          content: `[tool result: ${m.name ?? "tool"}] ${m.content}`,
        });
        continue;
      }
      const block: Anthropic.ToolResultBlockParam = {
        type: "tool_result",
        tool_use_id: m.toolCallId ?? "",
        content: m.content,
      };
      const last = out[out.length - 1];
      const lastIsToolResultGroup =
        last !== undefined &&
        last.role === "user" &&
        Array.isArray(last.content) &&
        last.content.length > 0 &&
        last.content.every((b) => b.type === "tool_result");
      if (lastIsToolResultGroup) {
        (last.content as Anthropic.ToolResultBlockParam[]).push(block);
      } else {
        out.push({ role: "user", content: [block] });
      }
      continue;
    }

    if (m.role === "assistant" && m.toolCalls?.length) {
      if (!nativeToolBlocks) {
        const lines: string[] = [];
        if (m.content) lines.push(m.content);
        for (const tc of m.toolCalls) {
          lines.push(`[tool call] ${tc.name}(${tc.arguments})`);
        }
        out.push({ role: "assistant", content: lines.join("\n") });
        continue;
      }
      const blocks: Anthropic.ContentBlockParam[] = [];
      if (m.content) {
        blocks.push({ type: "text", text: m.content });
      }
      for (const tc of m.toolCalls) {
        blocks.push({
          type: "tool_use",
          id: tc.id,
          name: tc.name,
          input: safeParseArgs(tc),
        });
      }
      out.push({ role: "assistant", content: blocks });
      continue;
    }

    out.push({
      role: m.role === "assistant" ? "assistant" : "user",
      content: m.content,
    });
  }

  return out;
}

/** Attach cache_control to the last content block of a message (converting
 *  string content to a text block first). Skips empty-string content — an
 *  empty text block would 400. */
function addCacheBreakpoint(msg: Anthropic.MessageParam): void {
  if (typeof msg.content === "string") {
    if (!msg.content) return;
    msg.content = [{
      type: "text",
      text: msg.content,
      cache_control: { type: "ephemeral" },
    }];
    return;
  }
  const lastBlock = msg.content[msg.content.length - 1];
  if (!lastBlock) return;
  // All blocks we construct (text / tool_use / tool_result) accept cache_control.
  if (
    lastBlock.type === "text" ||
    lastBlock.type === "tool_use" ||
    lastBlock.type === "tool_result"
  ) {
    lastBlock.cache_control = { type: "ephemeral" };
  }
}
