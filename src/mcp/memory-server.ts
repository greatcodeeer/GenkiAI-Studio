import http from "node:http";
import { randomUUID } from "node:crypto";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  isInitializeRequest,
} from "@modelcontextprotocol/sdk/types.js";
import type { RecallService } from "../storage/recall.js";
import type { AnchorService } from "../storage/anchor.js";
import type { GraphDb } from "../storage/graph-db.js";
import type { SessionBufferManager, ConceptGraph, ConceptNodeType } from "../storage/types.js";
import type { RecallResult } from "../shared/types.js";
import { keywordSearch } from "../storage/keyword-search.js";
import { MemoryGateError, type MemoryConcurrencyGate } from "../service/memory-gate.js";
import { MAIN_TENANT } from "../service/seat-registry.js";
import { createLayerLogger } from "../shared/logger.js";

const log = createLayerLogger("memory-mcp-server");

export interface MemoryMcpDeps {
  recallService: RecallService;
  sessionBuffer: SessionBufferManager;
  anchorService: AnchorService;
  conceptGraph: ConceptGraph;
  graph: GraphDb;
}

const CONCEPT_TYPES = ["Person", "Skill", "Domain", "Belief", "DevStyle"];

/**
 * MCP tool definitions (JSON Schema). The 7 read tools are LLM-visible; the
 * client filters out append_session_message before handing the list to the LLM.
 */
// Identity fields (session_key / user_id / user_ids) are CONTROLLER-OWNED, not
// LLM-decided — the controller injects them into args before callTool, so they
// are deliberately absent from these LLM-facing schemas. The LLM only sees the
// query-shaped parameters it can meaningfully choose.
const MEMORY_TOOLS = [
  {
    name: "recall_recent_messages",
    description:
      "Read the most recent messages from the current conversation (L0). Use for quick short-term context — what was just said.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "number", description: "Max messages to return (default 10, max 100)" },
      },
      required: [],
    },
  },
  {
    name: "recall_today_messages",
    description:
      "Read all of today's messages from the current conversation (timezone-aware). Use when the user asks about 'today' or what was discussed earlier today.",
    inputSchema: {
      type: "object",
      properties: {
        timezone: { type: "string", description: "IANA timezone (default Asia/Tokyo)" },
      },
      required: [],
    },
  },
  {
    name: "recall_semantic",
    description:
      "Semantic memory recall across long-term layers (L1 fragments / L2 events / L3 concepts) via vector search + graph spreading. Use when the user references something from past conversations not in recent messages.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Natural-language query describing what to recall" },
        include_layers: {
          type: "array",
          items: { type: "string", enum: ["fragments", "events", "concepts"] },
          description: "Which memory layers to include (default all three)",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "recall_by_date_range",
    description:
      "Read messages from the current conversation within an ISO date range (L0). Use for 'what did we talk about last week / between X and Y'.",
    inputSchema: {
      type: "object",
      properties: {
        start_iso: { type: "string", description: "ISO start timestamp (inclusive)" },
        end_iso: { type: "string", description: "ISO end timestamp (inclusive)" },
        max: { type: "number", description: "Max messages (default 100)" },
      },
      required: ["start_iso", "end_iso"],
    },
  },
  {
    name: "recall_by_keyword",
    description:
      "Keyword (substring) search across session transcripts and L1 fragment summaries. Use for exact-term lookups like a name or project mentioned before.",
    inputSchema: {
      type: "object",
      properties: {
        keyword: { type: "string" },
        max: { type: "number", description: "Max hits (default 10)" },
      },
      required: ["keyword"],
    },
  },
  {
    name: "get_user_anchor",
    description:
      "Get the current user's cold-start identity anchor (name, traits, current focus) from the L3 concept graph. Use to personalize when you don't yet know who the user is.",
    inputSchema: {
      type: "object",
      properties: {},
      required: [],
    },
  },
  {
    name: "list_concepts_by_type",
    description:
      "List the current user's L3 concept nodes of a given type (Person / Skill / Domain / Belief / DevStyle). Use to enumerate what's known about the user in a category.",
    inputSchema: {
      type: "object",
      properties: {
        node_type: { type: "string", enum: CONCEPT_TYPES },
      },
      required: ["node_type"],
    },
  },
  {
    name: "append_session_message",
    description:
      "Append a message to a session's L0 transcript. System bookkeeping — not LLM-facing (excluded from the LLM tool list by the client).",
    inputSchema: {
      type: "object",
      properties: {
        session_key: { type: "string" },
        role: { type: "string" },
        content: { type: "string" },
      },
      required: ["session_key", "role", "content"],
    },
  },
];

/** Merge multiple RecallResults: dedup by id, keep max score, re-sort. */
function mergeRecallResults(results: RecallResult[]): RecallResult {
  const frags = new Map<string, RecallResult["fragments"][number]>();
  const evts = new Map<string, RecallResult["events"][number]>();
  const concepts = new Map<string, RecallResult["concepts"][number]>();
  for (const r of results) {
    for (const f of r.fragments) {
      const ex = frags.get(f.memoryId);
      if (!ex || f.activationScore > ex.activationScore) frags.set(f.memoryId, f);
    }
    for (const e of r.events) {
      const ex = evts.get(e.eventId);
      if (!ex || e.activationScore > ex.activationScore) evts.set(e.eventId, e);
    }
    for (const c of r.concepts) {
      const ex = concepts.get(c.name);
      if (!ex || c.activationScore > ex.activationScore) concepts.set(c.name, c);
    }
  }
  return {
    fragments: [...frags.values()].sort(
      (a, b) => b.decayScore * b.activationScore - a.decayScore * a.activationScore,
    ),
    events: [...evts.values()].sort((a, b) => b.activationScore - a.activationScore),
    concepts: [...concepts.values()].sort((a, b) => b.activationScore - a.activationScore),
  };
}

/** `/mcp` 请求体上限：工具调用都是小 JSON（最大的一格是 `append_session_message` 的一条消息）。从前不设上限 —— 一个体就能把进程内存吃光。 */
const MAX_MCP_BODY = 4 * 1024 * 1024;

/** `/mcp` 的体读不进来：超限 413 / 不是 JSON 400 —— 是请求的错，不落成 500。 */
class McpBodyError extends Error {
  constructor(
    readonly status: 400 | 413,
    message: string,
  ) {
    super(message);
  }
}

/** 超限之后还肯白读（丢弃、不攒）多少：把体读完再回 413，客户端才稳定收得到这条回应；比这还大的中途停读（连接随之断开）。 */
const MCP_BODY_DRAIN_MAX = 16 * 1024 * 1024;

async function readBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_MCP_BODY) {
      if (size > MAX_MCP_BODY + MCP_BODY_DRAIN_MAX) throw new McpBodyError(413, "body too large");
      chunks.length = 0;
      continue;
    }
    chunks.push(chunk as Buffer);
  }
  if (size > MAX_MCP_BODY) throw new McpBodyError(413, "body too large");
  const raw = Buffer.concat(chunks).toString("utf-8");
  if (!raw) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    throw new McpBodyError(400, "body must be JSON");
  }
}

/**
 * In-process MCP server exposing GenkiAI's memory subsystem over Streamable
 * HTTP (127.0.0.1:9101). Stateful sessions (one transport per client session);
 * enableJsonResponse since all our tools are sync request/response (no SSE).
 */
export class MemoryMcpServer {
  private httpServer: http.Server | null = null;
  private transports: Record<string, StreamableHTTPServerTransport> = {};
  /** Late-bound (set after the Distiller is constructed): notified on every
   *  `append_session_message` so the Distiller's idle gate covers sessions
   *  written through MCP (QA tenants write their L0 only this way — without it
   *  a QA conversation could be distilled mid-turn on owner-idle). The owner
   *  Controller records activity directly (index.ts), so this closes the QA gap. */
  private onActivity: ((sessionKey: string) => void) | null = null;
  /** T237 · `/mcp` 之外的路径交给记忆服务 API（/health、/tenant/*、/seat/*）；返回 false = 没认领 ⇒ 404。 */
  private apiHandler: ((req: http.IncomingMessage, res: http.ServerResponse) => Promise<boolean>) | null = null;
  /** T237 · `/mcp` 的准入：回调返回 false ⇒ 401。缺省不设 = 照旧敞开（仅回环、控制器时代口径）。 */
  private mcpGate: ((req: http.IncomingMessage) => boolean) | null = null;
  /** T237 · 通用监听覆盖（`GENKIAI_MEMORY_LISTEN=host:port`）：云上专用机、docker 自节点（`0.0.0.0:9101`）、隔离实例换口都用它；
   *  不设 = start() 的实参（127.0.0.1:9101）。准入只认秘密 / 令牌（memory-api.ts），不看来源地址。 */
  private readonly listenOverride: { host: string; port: number } | null;
  /** 与 `/seat/*` 同一道并发闸：每个工具调用在 main 名下拿一个位子。缺省不设 = 不过闸（只有不经 index.ts 的嵌入用法）。 */
  private concurrency: MemoryConcurrencyGate | null = null;

  constructor(private deps: MemoryMcpDeps) {
    const raw = process.env["GENKIAI_MEMORY_LISTEN"]?.trim();
    const m = raw ? raw.match(/^(.+):(\d{1,5})$/) : null;
    this.listenOverride = m ? { host: m[1]!, port: Number(m[2]) } : null;
  }

  setApiHandler(handler: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<boolean>): void {
    this.apiHandler = handler;
  }

  setMcpGate(gate: (req: http.IncomingMessage) => boolean): void {
    this.mcpGate = gate;
  }

  setConcurrencyGate(gate: MemoryConcurrencyGate): void {
    this.concurrency = gate;
  }

  /** 实际监听地址（覆盖生效时与 start() 实参不同）。 */
  get address(): { host: string; port: number } | null {
    return this.bound;
  }
  private bound: { host: string; port: number } | null = null;

  /** Wire the per-append activity hook (→ Distiller.recordActivity). */
  setActivityHook(hook: (sessionKey: string) => void): void {
    this.onActivity = hook;
  }

  private buildServer(): Server {
    const server = new Server(
      { name: "genkiai-memory", version: "1.0.0" },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: MEMORY_TOOLS }));
    server.setRequestHandler(CallToolRequestSchema, async (req) => {
      const name = req.params.name;
      const args = (req.params.arguments ?? {}) as Record<string, unknown>;
      let release: (() => void) | null = null;
      try {
        // 本机客户端同一刻发几十个读历史的调用，也只有闸的每租户上限那么多在读；等不到位子 ⇒ 工具错误「Memory is busy」
        release = this.concurrency ? await this.concurrency.acquire(MAIN_TENANT) : null;
        const result = await this.callImpl(name, args);
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      } catch (err) {
        // Surface as a tool error (isError) rather than a protocol error, so
        // the LLM sees the failure as tool output and can distinguish
        // "infrastructure failure" from "empty result" — see recall.ts re-throw.
        const msg = err instanceof Error ? err.message : String(err);
        if (!(err instanceof MemoryGateError)) log.error({ tool: name, err }, "Tool execution failed — returning isError");
        return { content: [{ type: "text", text: `Tool "${name}" failed: ${msg}` }], isError: true };
      } finally {
        release?.();
      }
    });
    return server;
  }

  private async callImpl(name: string, args: Record<string, unknown>): Promise<unknown> {
    const { sessionBuffer, recallService, anchorService, conceptGraph, graph } = this.deps;
    switch (name) {
      case "recall_recent_messages": {
        const limit = Math.min(Number(args.limit ?? 10), 100);
        return sessionBuffer.readHistory(String(args.session_key), limit);
      }
      case "recall_today_messages": {
        return sessionBuffer.readToday(
          String(args.session_key),
          args.timezone ? String(args.timezone) : undefined,
        );
      }
      case "recall_semantic": {
        const query = String(args.query);
        const sessionKey = String(args.session_key);
        const ids = Array.isArray(args.user_ids)
          ? (args.user_ids as string[])
          : [String(args.user_ids)];
        const results = await Promise.all(
          ids.map((uid) => recallService.recall(query, sessionKey, uid)),
        );
        let merged = mergeRecallResults(results);
        const layers = args.include_layers as string[] | undefined;
        if (layers && layers.length > 0) {
          merged = {
            fragments: layers.includes("fragments") ? merged.fragments : [],
            events: layers.includes("events") ? merged.events : [],
            concepts: layers.includes("concepts") ? merged.concepts : [],
          };
        }
        return merged;
      }
      case "recall_by_date_range": {
        const sessionKey = String(args.session_key);
        const start = String(args.start_iso);
        const rawEnd = String(args.end_iso);
        // Date-only end (no time component) must mean "through the END of that
        // day": message timestamps are full ISO strings, so a bare "2025-06-01"
        // compares lexicographically BELOW "2025-06-01T08:00:00Z" and would
        // exclude the entire end day. Normalize to the day's last instant.
        const end = rawEnd.includes("T") ? rawEnd : `${rawEnd}T23:59:59.999Z`;
        const max = Number(args.max ?? 100);
        // readHistory returns the latest N — for a date-range query we must scan
        // a wide window (not max*2, which false-empties old ranges when there are
        // many newer messages), then filter by ISO range and cap at max.
        // 已知限制：这一支（与 recall_today_messages、recall_by_keyword）整文件读、没有字节预算。只有本机密钥能调；
        // 主站每个键的历史受 `namespace_l0_total_bytes`（64 MiB）约束，同一刻在读的个数受并发闸 main 的份额约束。
        const all = await sessionBuffer.readHistory(sessionKey, 9999);
        return all
          .filter((m) => m.timestamp !== undefined && m.timestamp >= start && m.timestamp <= end)
          .slice(-max);
      }
      case "recall_by_keyword": {
        return keywordSearch(graph, String(args.keyword), {
          sessionKey: args.session_key ? String(args.session_key) : undefined,
          userId: args.user_id ? String(args.user_id) : undefined,
          max: args.max !== undefined ? Number(args.max) : undefined,
          sessionsDir: sessionBuffer.sessionsDir,
        });
      }
      case "get_user_anchor": {
        return anchorService.getAnchor(String(args.user_id));
      }
      case "list_concepts_by_type": {
        return conceptGraph.getByType(
          String(args.node_type) as ConceptNodeType,
          String(args.user_id),
        );
      }
      case "append_session_message": {
        const key = String(args.session_key);
        await sessionBuffer.append(key, String(args.role), String(args.content));
        // Feed the Distiller's idle gate so MCP-written sessions (QA tenants)
        // distill on THEIR idle, not on owner-idle mid-conversation.
        this.onActivity?.(key);
        return { ok: true };
      }
      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  }

  async start(port: number, host: string): Promise<void> {
    const listenPort = this.listenOverride?.port ?? port;
    const listenHost = this.listenOverride?.host ?? host;
    this.httpServer = http.createServer((req, res) => {
      // 入口兜底：一条请求（路径 / 头 / 体再怎么畸形）不许让进程带着一个没人接的 rejection / 'error' 事件走 ——
      // 响应流的 'error' 没有监听者会升级成 uncaughtException（index.ts 那边是 exit(1)），全平台的记忆与语音一起掉。
      res.on("error", (err) => log.warn({ err: err.message, url: (req.url ?? "").slice(0, 200) }, "response stream error"));
      this.handle(req, res).catch((err: unknown) => {
        log.error({ err, url: (req.url ?? "").slice(0, 200) }, "request handling failed outside its own guard");
        try {
          if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, error: "internal error" }));
          else if (!res.writableEnded) res.end();
        } catch {
          /* 连兜底响应都写不出去（连接已断）：这条请求到此为止，服务照常 */
        }
      });
    });
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => reject(err);
      this.httpServer!.once("error", onError);
      this.httpServer!.listen(listenPort, listenHost, () => {
        this.httpServer!.off("error", onError);
        this.bound = { host: listenHost, port: listenPort };
        log.info({ port: listenPort, host: listenHost, override: !!this.listenOverride }, "Memory MCP server listening");
        resolve();
      });
    });
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const path = (req.url ?? "").split("?")[0];
    if (path !== "/mcp") {
      try {
        if (this.apiHandler && (await this.apiHandler(req, res))) return;
      } catch (err) {
        log.error({ err, path }, "memory API request failed");
        if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, error: "internal error" }));
        return;
      }
      if (!res.headersSent) res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, error: "not found" }));
      return;
    }
    if (this.mcpGate && !this.mcpGate(req)) {
      res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32001, message: "unauthorized" }, id: null }));
      return;
    }
    try {
      const sessionId = req.headers["mcp-session-id"] as string | undefined;
      if (req.method === "POST") {
        const body = await readBody(req);
        let transport = sessionId ? this.transports[sessionId] : undefined;
        if (!transport) {
          if (isInitializeRequest(body)) {
            const created = new StreamableHTTPServerTransport({
              sessionIdGenerator: () => randomUUID(),
              enableJsonResponse: true,
              onsessioninitialized: (sid) => {
                this.transports[sid] = created;
              },
            });
            created.onclose = () => {
              if (created.sessionId) delete this.transports[created.sessionId];
            };
            await this.buildServer().connect(created);
            transport = created;
          } else {
            res
              .writeHead(400, { "content-type": "application/json" })
              .end(
                JSON.stringify({
                  jsonrpc: "2.0",
                  error: { code: -32000, message: "No valid session; expected initialize" },
                  id: null,
                }),
              );
            return;
          }
        }
        await transport.handleRequest(req, res, body);
        return;
      }
      // GET (SSE) / DELETE (session teardown) — route to the existing transport.
      const transport = sessionId ? this.transports[sessionId] : undefined;
      if (!transport) {
        res.writeHead(400).end();
        return;
      }
      await transport.handleRequest(req, res);
    } catch (err) {
      if (err instanceof McpBodyError) {
        if (!res.headersSent) {
          // 413 通常是把体读完（丢弃）之后才抛的；大到中途停读的那种，体没读完，这条连接不能再用
          res
            .writeHead(err.status, { "content-type": "application/json", ...(err.status === 413 && !req.complete ? { connection: "close" } : {}) })
            .end(JSON.stringify({ jsonrpc: "2.0", error: { code: err.status === 413 ? -32600 : -32700, message: err.message }, id: null }));
        }
        return;
      }
      log.error({ err }, "MCP request handling failed");
      if (!res.headersSent) {
        res
          .writeHead(500, { "content-type": "application/json" })
          .end(
            JSON.stringify({
              jsonrpc: "2.0",
              error: { code: -32603, message: "Internal error" },
              id: null,
            }),
          );
      }
    }
  }

  async stop(): Promise<void> {
    for (const t of Object.values(this.transports)) {
      try {
        await t.close();
      } catch {
        /* ignore */
      }
    }
    this.transports = {};
    if (this.httpServer) {
      await new Promise<void>((resolve) => this.httpServer!.close(() => resolve()));
      this.httpServer = null;
    }
    log.info("Memory MCP server stopped");
  }
}
