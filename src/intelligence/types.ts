import type {
  ChatParams,
  ChatResponse,
  ChatChunk,
  ExtractionParams,
  ModelRole,
} from "../shared/types.js";

/** Abstract AI provider interface — each provider implements this */
export interface AIProvider {
  readonly name: string;

  chat(params: ChatParams): Promise<ChatResponse>;
  chatStream(params: ChatParams): AsyncIterable<ChatChunk>;
  isAvailable(): boolean;
  /** Optional graceful teardown — providers holding external resources
   *  (claude-cli's child-process pool) implement this; stateless HTTP
   *  providers don't. Called via IntelligenceManager.shutdownProviders(). */
  shutdown?(): Promise<void>;
}

/** A provider declined to answer this request (a safety decline arrives as an
 *  ordinary reply, not as an API error). It says something about the request,
 *  nothing about the provider's health: no retry on the same provider and no
 *  cooldown — the manager sends the request to the next provider in the
 *  role's chain. */
export class ProviderRefusalError extends Error {
  constructor(
    readonly provider: string,
    readonly model: string,
    readonly category?: string | null,
  ) {
    super(`${provider} declined the request (model: ${model}${category ? `, category: ${category}` : ""})`);
    this.name = "ProviderRefusalError";
  }
}

/** Provider health state for failover tracking */
export interface ProviderHealth {
  name: string;
  available: boolean;
  lastError?: string;
  lastErrorAt?: number;
  consecutiveFailures: number;
  /** Cooldown until this timestamp (ms) before retrying */
  cooldownUntil: number;
}

/** Pre-fetched URL content */
export interface UrlContent {
  url: string;
  content: string;
  source: "xai" | "gemini";
}

/** Intelligence layer interface exposed to other layers */
export interface IntelligenceLayer {
  chat(params: ChatParams): Promise<ChatResponse>;
  chatStream(params: ChatParams): AsyncIterable<ChatChunk>;
  extract<T>(params: ExtractionParams): Promise<T>;
  embed(texts: string[]): Promise<number[][]>;
  prefetchUrls(text: string): Promise<UrlContent[]>;
  withRole(role: ModelRole): IntelligenceLayer;
  withProvider(providerName: string): IntelligenceLayer;
  /** Gracefully shut down all constructed providers that expose shutdown()
   *  (currently claude-cli's pool). Wave 2 wires this into index.ts's
   *  shutdown sequence, before storage teardown. */
  shutdownProviders?(): Promise<void>;
}

/** Failover chain entry */
export interface FailoverEntry {
  provider: string;
  model: string;
  priority: number;
}
