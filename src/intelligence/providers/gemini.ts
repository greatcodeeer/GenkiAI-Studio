import { GoogleGenAI, FunctionCallingConfigMode } from "@google/genai";
import type { AIProvider } from "../types.js";
import type { ChatParams, ChatResponse, ChatChunk, Message } from "../../shared/types.js";
import { createLayerLogger } from "../../shared/logger.js";

const log = createLayerLogger("provider:gemini");

export class GeminiProvider implements AIProvider {
  readonly name = "gemini";
  private client: GoogleGenAI;
  private defaultModel: string;

  constructor(apiKey: string, defaultModel = "gemini-2.5-flash") {
    this.client = new GoogleGenAI({ apiKey });
    this.defaultModel = defaultModel;
  }

  isAvailable(): boolean {
    return true;
  }

  async chat(params: ChatParams): Promise<ChatResponse> {
    const systemInstruction = params.systemPrompt
      ?? params.messages.find((m) => m.role === "system")?.content;

    const contents = params.messages
      .filter((m) => m.role !== "system")
      .map((m) => toContent(m));

    const tools = params.tools?.length
      ? [{
          functionDeclarations: params.tools.map((t) => ({
            name: t.name,
            description: t.description,
            parametersJsonSchema: t.parameters,
          })),
        }]
      : undefined;

    const result = await this.client.models.generateContent({
      model: params.model ?? this.defaultModel,
      contents,
      config: {
        systemInstruction: systemInstruction ?? undefined,
        temperature: params.temperature,
        maxOutputTokens: params.maxTokens,
        responseMimeType: params.responseFormat === "json" ? "application/json" : undefined,
        responseModalities: params.responseModalities,
        thinkingConfig: params.thinkingBudget !== undefined
          ? { thinkingBudget: params.thinkingBudget } : undefined,
        tools,
        automaticFunctionCalling: tools ? { disable: true } : undefined,
        // toolChoice:"none" → declare tools (history with functionCall /
        // functionResponse parts stays valid) but forbid NEW calls. Default
        // ("auto"/unset) omits toolConfig entirely — request shape identical
        // to the pre-toolChoice behavior.
        toolConfig: tools && params.toolChoice === "none"
          ? { functionCallingConfig: { mode: FunctionCallingConfigMode.NONE } }
          : undefined,
      },
    });

    const candidate = result.candidates?.[0];
    const parts = candidate?.content?.parts ?? [];

    const text = parts
      .filter((p): p is { text: string } => "text" in p && !("thought" in p && p.thought))
      .map((p) => p.text)
      .join("");

    const images = parts
      .filter((p) => p.inlineData?.data && p.inlineData.mimeType?.startsWith("image/"))
      .map((p) => ({
        data: p.inlineData!.data!,
        mimeType: p.inlineData!.mimeType!,
      }));

    const toolCalls = parts
      .filter((p) => p.functionCall?.name)
      .map((p) => ({
        id: p.functionCall!.id ?? `gemini_${p.functionCall!.name}_${Date.now()}`,
        name: p.functionCall!.name!,
        arguments: JSON.stringify(p.functionCall!.args ?? {}),
      }));

    return {
      content: text,
      toolCalls: toolCalls.length ? toolCalls : undefined,
      images: images.length ? images : undefined,
      usage: {
        promptTokens: result.usageMetadata?.promptTokenCount ?? 0,
        completionTokens: result.usageMetadata?.candidatesTokenCount ?? 0,
      },
      finishReason: candidate?.finishReason ?? undefined,
    };
  }

  /**
   * Read a YouTube video using Gemini's native video understanding.
   * Returns the model's summary/analysis of the video content.
   */
  async readVideo(videoUrl: string, prompt: string): Promise<string> {
    const result = await this.client.models.generateContent({
      model: this.defaultModel,
      contents: [
        {
          role: "user",
          parts: [
            { fileData: { fileUri: videoUrl, mimeType: "video/*" } },
            { text: prompt },
          ],
        },
      ],
    });
    return result.text ?? "";
  }

  /** Embedding — uses Gemini's embedContent API. Calls fan out concurrently
   *  since the public SDK doesn't expose a true batch endpoint and sequential
   *  calls are RTT-bound at ~350ms each, but concurrency is CAPPED so a large
   *  batch (a chatty session's 30-50 fragment summaries, or a 100-item
   *  ingestion job) can't fire that many simultaneous requests and trip Gemini
   *  embedding RPM limits — one 429 would otherwise reject the whole batch and,
   *  for the distiller, increment its failure breaker. `attempt` wraps each
   *  text's call: the manager passes its retry there, so a rate-limited text
   *  is retried alone instead of failing (or re-sending) the batch. */
  async embed(
    texts: string[],
    model = "gemini-embedding-2-preview",
    dimensions = 3072,
    attempt: <T>(call: () => Promise<T>) => Promise<T> = (call) => call(),
  ): Promise<number[][]> {
    if (texts.length === 0) return [];
    const CONCURRENCY = 8;
    const results = new Array<number[]>(texts.length);
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < texts.length) {
        const i = next++;
        const response = await attempt(() => this.client.models.embedContent({
          model,
          contents: texts[i]!,
          config: { outputDimensionality: dimensions },
        }));
        const embedding = response.embeddings?.[0];
        if (!embedding?.values) {
          throw new Error("Gemini embedding returned empty result");
        }
        results[i] = embedding.values;
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, texts.length) }, () => worker()));
    return results;
  }

  async *chatStream(params: ChatParams): AsyncIterable<ChatChunk> {
    const systemInstruction = params.systemPrompt
      ?? params.messages.find((m) => m.role === "system")?.content;

    const contents = params.messages
      .filter((m) => m.role !== "system")
      .map((m) => toContent(m));

    const response = await this.client.models.generateContentStream({
      model: params.model ?? this.defaultModel,
      contents,
      config: {
        systemInstruction: systemInstruction ?? undefined,
        temperature: params.temperature,
        maxOutputTokens: params.maxTokens,
      },
    });

    for await (const chunk of response) {
      const text = chunk.text;
      if (text) {
        yield { content: text, done: false };
      }
    }
    yield { content: "", done: true };
  }
}

/** Convert a Message to Gemini content object with correct role and parts. */
function toContent(m: Message): Record<string, unknown> {
  // Tool result → functionResponse (must be role: "user" for Gemini)
  if (m.role === "tool") {
    return {
      role: "user",
      parts: [{
        functionResponse: {
          name: m.name ?? "tool",
          id: m.toolCallId,
          response: { result: m.content },
        },
      }],
    };
  }

  // Assistant with tool calls → include functionCall parts
  if (m.role === "assistant" && m.toolCalls?.length) {
    const parts: Array<Record<string, unknown>> = [];
    if (m.content) {
      parts.push({ text: m.content });
    }
    for (const tc of m.toolCalls) {
      // tc.arguments is a JSON string at our provider boundary. If an upstream
      // provider/model put malformed JSON there and the same history is later
      // replayed through Gemini, an unguarded JSON.parse would throw
      // synchronously and crash the entire chat() call. Fall back to empty
      // args + log so the conversation can continue (the assistant just won't
      // see the failed tool's arg detail; tool result handling further down
      // is unaffected).
      let args: unknown = {};
      try {
        args = JSON.parse(tc.arguments);
      } catch (err) {
        log.warn(
          { err: err instanceof Error ? err.message : String(err), name: tc.name, rawArgs: tc.arguments.slice(0, 200) },
          "Gemini history conversion: malformed tool call arguments, using {}",
        );
      }
      parts.push({
        functionCall: {
          name: tc.name,
          id: tc.id,
          args,
        },
      });
    }
    return { role: "model", parts };
  }

  // Normal message
  return {
    role: m.role === "assistant" ? "model" : "user",
    parts: toParts(m),
  };
}

/** Convert a Message to SDK Part[] (text + optional multimodal attachments). */
function toParts(m: Message): Array<Record<string, unknown>> {
  const parts: Array<Record<string, unknown>> = [];

  if (m.content) {
    parts.push({ text: m.content });
  }

  if (m.attachments) {
    for (const att of m.attachments) {
      parts.push({
        inlineData: {
          data: att.data,
          mimeType: att.mimeType,
        },
      });
    }
  }

  // Ensure at least one part
  if (parts.length === 0) {
    parts.push({ text: "" });
  }

  return parts;
}
