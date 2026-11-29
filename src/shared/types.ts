// ─── AI / Intelligence Types ────────────────────────────────────────────────

export type ModelRole = "chat" | "extraction" | "lightweight" | "judgment";
export type ProviderName = "gemini" | "claude" | "openai";

export interface MessageAttachment {
  mimeType: string;
  data: string; // base64
}

export interface Message {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  attachments?: MessageAttachment[];
  name?: string;
  toolCallId?: string;
  toolCalls?: ToolCall[];
  /** ISO timestamp — used for smart history selection */
  timestamp?: string;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ChatParams {
  messages: Message[];
  tools?: ToolDefinition[];
  temperature?: number;
  maxTokens?: number;
  responseFormat?: "text" | "json";
  systemPrompt?: string;
  responseModalities?: string[];
  /** Thinking budget for models that support it (e.g. Gemini 2.5 Flash). Set 0 to disable thinking. */
  thinkingBudget?: number;
  /** Conversation continuity key. Used by providers that maintain per-session
   *  state (currently: claude-cli's multi-turn long-connection pool) to route
   *  subsequent calls in the same conversation to the same child process.
   *  Providers that don't pool ignore this. */
  sessionKey?: string;
  /** Model id override for this call. When unset, IntelligenceManager injects
   *  the active role's configured model (ai.<role>.model) iff the resolved
   *  provider matches that role's configured provider; otherwise each provider
   *  falls back to its own bound default model. claude-cli ignores this —
   *  shared/models.ts CLAUDE_CLI_MODEL stays the single source of truth for
   *  CLI subprocess models. */
  model?: string;
  /** Tool-choice control. "auto" (default, omitted on the wire) lets the model
   *  decide; "none" forbids NEW tool calls while keeping declared tools visible
   *  so histories containing tool_use/tool_result blocks still validate.
   *  Mapping: gemini → functionCallingConfig {mode: NONE}; openai →
   *  tool_choice: "none"; claude → tool_choice {type: "none"} (or tools omitted
   *  entirely when the history carries no tool blocks). */
  toolChoice?: "auto" | "none";
}

export interface GeneratedImage {
  data: string; // base64
  mimeType: string;
}

export interface ChatResponse {
  content: string;
  toolCalls?: ToolCall[];
  usage?: { promptTokens: number; completionTokens: number };
  finishReason?: string;
  images?: GeneratedImage[];
}

export interface ChatChunk {
  content: string;
  done: boolean;
}

export interface ExtractionParams {
  input: string;
  schema: Record<string, unknown>;
  instruction?: string;
  messages?: Message[];
}

// ─── Skill Types ────────────────────────────────────────────────────────────

export interface SkillMeta {
  name: string;
  displayName: string;
  description: string;
  version: string;
  parameters: Record<string, unknown>;
  timeout: number;
  /** When set, the skill is a mode-scoped feature module (e.g. ["skit"], ["image", "edit"]).
   *  Such skills are NOT registered in the LLM tool pool by SkillRegistry — they are
   *  imported directly by the handler that owns the mode. */
  restrict_to?: string[];
}

export interface SkillResult {
  success: boolean;
  data?: unknown;
  error?: string;
  display?: string;
}

// ─── Storage / Memory Types ─────────────────────────────────────────────────

export interface ColdStartAnchor {
  name: string;
  traits: Array<{ name: string; value: string }>;
  focus: string[];
}

export interface RecallResult {
  fragments: RecalledFragment[];
  events: RecalledEvent[];
  concepts: RecalledConcept[];
}

export interface RecalledFragment {
  memoryId: string;
  contentSummary: string;
  decayScore: number;
  activationScore: number;
  emotionTag: string;
  timestamp: string;
}

export interface RecalledEvent {
  eventId: string;
  eventType: string;
  dateRange: [string, string];
  involvedConcepts: string[];
  outcome: string;
  activationScore: number;
}

export interface RecalledConcept {
  nodeType: "Person" | "Skill" | "Domain" | "Belief" | "DevStyle";
  name: string;
  properties: Record<string, unknown>;
  activationScore: number;
}

// ─── Cron Types ─────────────────────────────────────────────────────────────

export type CronAction =
  | { type: "message"; sessionKey: string; content: string }
  | { type: "skill"; skillName: string; params: Record<string, unknown> }
  | { type: "agent"; prompt: string; sessionKey: string };

export interface CronJob {
  id: string;
  name: string;
  cron: string;
  timezone: string;
  action: CronAction;
  enabled: boolean;
  lastRun?: number;
  nextRun?: number;
}
