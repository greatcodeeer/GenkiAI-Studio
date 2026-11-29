import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { ToolDefinition } from "../shared/types.js";
import { createLayerLogger } from "../shared/logger.js";

const log = createLayerLogger("memory-mcp-client");

interface McpToolShape {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}

/**
 * In-process MCP client for the memory server. One long-lived instance shared
 * by the Controller. Tool definitions are prefetched once on init() and cached
 * — single source of truth is the server's tools/list, no static mirror.
 */
export class MemoryMcpClient {
  private client: Client | null = null;
  private toolDefs: ToolDefinition[] = [];

  constructor(private baseUrl: string) {}

  async init(): Promise<void> {
    const transport = new StreamableHTTPClientTransport(new URL(this.baseUrl));
    this.client = new Client({ name: "genkiai-controller", version: "1.0.0" }, { capabilities: {} });
    await this.client.connect(transport);
    const { tools } = await this.client.listTools();
    this.toolDefs = (tools as McpToolShape[]).map((t) => ({
      name: t.name,
      description: t.description ?? "",
      parameters: t.inputSchema,
    }));
    log.info({ toolCount: this.toolDefs.length }, "Memory MCP client initialized; tools cached");
  }

  /**
   * Cached LLM-visible tool definitions. Excludes append_session_message —
   * that's controller-driven session bookkeeping, not an LLM-callable tool.
   */
  getToolDefinitionsForLLM(): ToolDefinition[] {
    return this.toolDefs.filter((t) => t.name !== "append_session_message");
  }

  /** True for any tool name the memory server owns (for controller dispatch routing). */
  ownsTool(name: string): boolean {
    return this.toolDefs.some((t) => t.name === name);
  }

  /**
   * Call a memory tool. Returns the unwrapped JSON result. On a tool error
   * (isError) the server returns descriptive text; we return that text string
   * so the caller can feed it back to the LLM as a tool result.
   */
  async callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    if (!this.client) throw new Error("MemoryMcpClient not initialized");
    const result = await this.client.callTool({ name, arguments: args });
    const content = (result as { content?: Array<{ type: string; text?: string }> }).content;
    const text = content?.find((c) => c.type === "text")?.text;
    if (text === undefined) return null;
    try {
      return JSON.parse(text);
    } catch {
      return text; // isError text or non-JSON payload
    }
  }

  async close(): Promise<void> {
    if (this.client) {
      await this.client.close();
      this.client = null;
    }
  }
}
