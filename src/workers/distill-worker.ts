/**
 * Distillation Worker Thread
 *
 * Runs distillation in a separate thread to keep the main event loop free.
 * Initializes its own database connections from serialized config.
 */

import { resolve } from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import type { Config } from "../shared/config.js";
import { IntelligenceManager } from "../intelligence/manager.js";
import { GraphDb, type FileIdent } from "../storage/graph-db.js";
import { EmbeddingService } from "../storage/embeddings.js";
import { FileSessionBuffer } from "../storage/session-buffer.js";
import { SqliteFragmentGraph } from "../storage/fragment-graph.js";
import { SqliteEventGraph } from "../storage/event-graph.js";
import { SqliteConceptGraph } from "../storage/concept-graph.js";
import { ProfileStore } from "../storage/profile-block.js";
import { Distiller, DistillRefusedError, DISTILL_INPUT_MAX_CHARS } from "../storage/distiller.js";
import { createLayerLogger } from "../shared/logger.js";
import { setAiHealthRelay } from "../intelligence/upstream-health.js";

const log = createLayerLogger("distill-worker");

// ─── Message Types ───────────────────────────────────────────────────────────

interface DistillRequest {
  type: "distill";
  sessionKeys: string[];
}

interface ShutdownRequest {
  type: "shutdown";
}

/** 主线程对一次蒸馏准入的回答（refuse = 不许的原因；null = 放行并已记账）。 */
interface AdmitReply {
  type: "admit-reply";
  id: number;
  refuse: string | null;
}

type WorkerRequest = DistillRequest | ShutdownRequest | AdmitReply;

interface DistillProgress {
  type: "progress";
  sessionKey: string;
  /** refused = 被额度拒掉（不是失败：会话原样留在缓冲里，过一阵再试） */
  status: "done" | "error" | "skipped" | "refused";
  error?: string;
}

interface DistillComplete {
  type: "complete";
  total: number;
  succeeded: number;
  failed: number;
  skipped: number;
}

// ─── Initialize Services ─────────────────────────────────────────────────────

const { config, graphIdent, distillMaxInputChars } = workerData as { config: Config; graphIdent: FileIdent | null; distillMaxInputChars?: number };

/** 额度表只在主线程：每次调抽取模型之前发一条 `admit` 回去问，等 `admit-reply`（30 秒没回按不许处理，会话留在缓冲里）。 */
const ADMIT_TIMEOUT_MS = 30_000;
let admitSeq = 0;
const admitWaiters = new Map<number, (refuse: string | null) => void>();

function askAdmit(sessionKey: string, chars: number): Promise<void> {
  return new Promise<void>((done, fail) => {
    const id = ++admitSeq;
    const timer = setTimeout(() => {
      admitWaiters.delete(id);
      fail(new Error("distill admission timed out"));
    }, ADMIT_TIMEOUT_MS);
    admitWaiters.set(id, (refuse) => {
      clearTimeout(timer);
      admitWaiters.delete(id);
      if (refuse) fail(new Error(refuse));
      else done();
    });
    parentPort!.postMessage({ type: "admit", id, sessionKey, chars });
  });
}

let distiller: Distiller;
let graph: GraphDb;
let embeddings: EmbeddingService;

async function initialize(): Promise<void> {
  log.info("Initializing distill worker...");

  // AI 上游故障台账每个线程各一份，`/health` 读的是主线程那一份：本线程的每一笔记账转发回去（upstream-health.ts）。
  // 蒸馏的模型调用几乎都在这条线程里，不转发的话账户没钱时 `/health.ai` 是空的、母舰不告警。
  setAiHealthRelay((event) => parentPort!.postMessage({ type: "ai-health", event }));

  const intelligence = new IntelligenceManager(config);

  const sessionBuffer = new FileSessionBuffer();
  await sessionBuffer.initialize();

  // 与主线程同一个文件、各自一个连接（WAL）：路径上的文件不是主线程打开的那个（被换 / 被删）⇒ 不开连接，初始化失败
  graph = new GraphDb(resolve(process.cwd(), config.storage.graph.file));
  graph.open(graphIdent ?? undefined);

  embeddings = new EmbeddingService();
  await embeddings.connect(config.storage.vector, config.embedding);
  embeddings.setIntelligence(intelligence);

  const fragments = new SqliteFragmentGraph(graph);
  const events = new SqliteEventGraph(graph);
  const concepts = new SqliteConceptGraph(graph);

  distiller = new Distiller(
    intelligence,
    sessionBuffer,
    fragments,
    events,
    concepts,
    embeddings,
    {
      idleMinutes: config.storage.distill.idle_minutes,
      afterMidnight: config.storage.distill.after_midnight,
      timezone: (config.cron as { timezone?: string } | undefined)?.timezone,
    },
  );

  // 2026-10-23 · 画像块：worker 自己的连接上开一份存储（蒸馏后的重写在这条线程里调模型）
  distiller.setProfileStore(new ProfileStore(graph));
  // 一批跑到一半图文件被换：后面的会话在调模型之前就停下，不记失败
  distiller.setStoreCheck(() => graph.stale());
  // 单次输入上限随 workerData 带过来；每日额度在主线程（admit / embed 两条消息）
  distiller.setBudget({
    maxInputChars: typeof distillMaxInputChars === "number" && distillMaxInputChars > 0 ? distillMaxInputChars : DISTILL_INPUT_MAX_CHARS,
    admit: askAdmit,
    noteEmbed: (sessionKey, chars) => parentPort!.postMessage({ type: "embed", sessionKey, chars }),
  });

  log.info("Distill worker initialized");
}

// ─── Message Handler ─────────────────────────────────────────────────────────

async function handleDistill(sessionKeys: string[]): Promise<void> {
  // 图文件已不是本线程打开时那个（被删 / 被换）：整批直接报错 —— 不调模型，也不碰失败计数（恢复之后这些会话照常重试）
  const stale = graph.stale();
  if (stale) {
    log.error({ file: graph.file, stale, sessions: sessionKeys.length }, "Graph store not usable — batch not distilled");
    for (const sessionKey of sessionKeys) {
      parentPort!.postMessage({ type: "progress", sessionKey, status: "error", error: stale } satisfies DistillProgress);
    }
    parentPort!.postMessage({ type: "complete", total: sessionKeys.length, succeeded: 0, failed: sessionKeys.length, skipped: 0 } satisfies DistillComplete);
    return;
  }

  let succeeded = 0;
  let failed = 0;
  let skipped = 0;

  for (const sessionKey of sessionKeys) {
    try {
      // Guarded: sessions with repeated consecutive failures are skipped
      // (token-burn protection); the counter is persisted by the Distiller.
      const outcome = await distiller.distillSessionGuarded(sessionKey);
      if (outcome === "skipped") {
        skipped++;
        parentPort!.postMessage({
          type: "progress",
          sessionKey,
          status: "skipped",
        } satisfies DistillProgress);
        continue;
      }
      succeeded++;
      parentPort!.postMessage({
        type: "progress",
        sessionKey,
        status: "done",
      } satisfies DistillProgress);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (err instanceof DistillRefusedError) {
        skipped++;
        log.warn({ sessionKey, reason: message }, "Distillation refused — session stays buffered");
        parentPort!.postMessage({ type: "progress", sessionKey, status: "refused", error: message } satisfies DistillProgress);
        continue;
      }
      failed++;
      log.error({ sessionKey, err }, "Distillation failed for session");
      parentPort!.postMessage({
        type: "progress",
        sessionKey,
        status: "error",
        error: message,
      } satisfies DistillProgress);
    }
  }

  parentPort!.postMessage({
    type: "complete",
    total: sessionKeys.length,
    succeeded,
    failed,
    skipped,
  } satisfies DistillComplete);
}

async function shutdown(): Promise<void> {
  log.info("Distill worker shutting down...");
  graph?.close();
  await embeddings?.disconnect();
  process.exit(0);
}

// ─── Bootstrap ───────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  await initialize();

  parentPort!.on("message", async (msg: WorkerRequest) => {
    if (msg.type === "admit-reply") {
      admitWaiters.get(msg.id)?.(msg.refuse);
    } else if (msg.type === "distill") {
      await handleDistill(msg.sessionKeys);
    } else if (msg.type === "shutdown") {
      await shutdown();
    }
  });

  parentPort!.postMessage({ type: "ready" });
}

main().catch((err) => {
  log.fatal({ err }, "Distill worker fatal error");
  process.exit(1);
});
