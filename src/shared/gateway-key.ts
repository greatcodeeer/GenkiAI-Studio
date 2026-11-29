import { readFileSync, statSync } from "node:fs";
import { createLayerLogger } from "./logger.js";

const log = createLayerLogger("gateway-key");

/**
 * 2026-10-30 自节点 · 一把 Vercel AI Gateway key 的来源（向量化 gateway 分支 + 语音 key 兜底 + 抽取走网关时共用）。
 *
 * 顺序：env `GENKIAI_GATEWAY_KEY` → env `GENKIAI_GATEWAY_KEY_FILE` 指的文件 → config 里的那把（调用方传 `ai.vercel_gateway.api_key`）。
 * 文件是管理页落的 `<Studio 数据目录>/gateway.key`（compose 只读挂进记忆容器）：管理员可能**启动之后**才填 key、也可能换 / 清掉，
 * 所以每次取都 stat 一下，mtime / 大小 / inode 变了才重读；文件不在、读不了或内容为空 ⇒ 落到下一档。
 * 2026-10-30 自节点 review · 读失败（EACCES / EIO …）不认指纹：chmod 修好权限不改 mtime，按指纹缓存的 null 会一直挡着 —— 同一指纹至多每 5 s 重读一次，warn 同一错误只记一次。
 * 每个来源第一次生效记一行 INFO（只记来源与路径，绝不记 key）；文件里的 key 换了再记一行。日志去重与文件缓存是进程级的：
 * manager（向量化 / 抽取）与 index.ts（语音）各拿一个 getter，同一个来源也只记一次。
 */
export type GatewayKeySource = "env" | "file" | "config";

export const GATEWAY_KEY_ENV = "GENKIAI_GATEWAY_KEY";
export const GATEWAY_KEY_FILE_ENV = "GENKIAI_GATEWAY_KEY_FILE";

/** `GENKIAI_GATEWAY_KEY_FILE` 的值（trim 后；没设 = null）。index.ts 用它决定「key 还没到」时记哪一行。 */
export function gatewayKeyFile(env: NodeJS.ProcessEnv = process.env): string | null {
  return env[GATEWAY_KEY_FILE_ENV]?.trim() || null;
}

const announced = new Set<GatewayKeySource>();
/**
 * 每个 key 文件最近一次读到的内容（按 stat 指纹判要不要重读）；`lastKey` 只用来判「换了 key」记一行，不出本模块。
 * `failedAt` / `failure`：这个指纹上一次读失败的时刻与错误（有它 ⇒ 指纹不作数，过了 READ_RETRY_MS 就重读）。
 * 2026-10-30 自节点 review#2 · `downSince`：这一段连续读失败的**第一次**失败时刻（重试、换指纹都不刷新），恢复那行 INFO 据此报停了多久。
 */
const fileCache = new Map<string, { stamp: string; key: string | null; lastKey: string | null; failedAt?: number; failure?: string; downSince?: number }>();
/** 2026-10-30 自节点 review · 读失败后同一指纹的重读间隔（每次取 key 都会走到这里，不能每发都打一次失败的 open）。 */
const READ_RETRY_MS = 5_000;

function announce(source: GatewayKeySource, extra: Record<string, unknown> = {}): void {
  if (announced.has(source)) return;
  announced.add(source);
  log.info({ source, ...extra }, `gateway key resolved from ${source}`);
}

function fromFile(path: string): string | null {
  const prev = fileCache.get(path);
  let stamp: string;
  try {
    const st = statSync(path);
    stamp = `${st.mtimeMs}:${st.size}:${st.ino}`;
  } catch {
    // 文件不在（还没填 / 被清掉）⇒ 下一档；之后出现时按新文件重读
    if (prev) fileCache.set(path, { stamp: "", key: null, lastKey: prev.lastKey });
    return null;
  }
  if (prev && prev.stamp === stamp) {
    if (prev.failedAt === undefined) return prev.key;
    if (Date.now() - prev.failedAt < READ_RETRY_MS) return null;
  }
  let key: string | null;
  const now = Date.now();
  try {
    key = readFileSync(path, "utf8").trim() || null;
  } catch (err) {
    const failure = err instanceof Error ? err.message : String(err);
    if (!(prev && prev.stamp === stamp && prev.failure === failure)) log.warn({ path, err: failure }, "gateway key file unreadable — falling through, retrying every 5 s");
    fileCache.set(path, { stamp, key: null, lastKey: prev?.lastKey ?? null, failedAt: now, failure, downSince: prev?.downSince ?? now });
    return null;
  }
  // 2026-10-30 自节点 review#2 · 恢复那行带上一次的错误与停了多久（从这一段第一次失败算起）；读到空文件也算恢复（随后照常落下一档）
  if (prev?.failedAt !== undefined) {
    const downSince = prev.downSince ?? prev.failedAt;
    log.info(
      { path, prevErr: prev.failure, downSince: new Date(downSince).toISOString(), downMs: now - downSince, ...(key ? {} : { empty: true }) },
      `gateway key file readable again after ${Math.round((now - downSince) / 1000)} s (was: ${prev.failure})`,
    );
  }
  if (key && prev?.lastKey && prev.lastKey !== key) log.info({ path }, "gateway key file changed — new key in use");
  fileCache.set(path, { stamp, key, lastKey: key ?? prev?.lastKey ?? null });
  return key;
}

export function resolveGatewayKey(cfgKey: string | null | undefined): () => string | null {
  const cfg = cfgKey?.trim() || null;
  return () => {
    const envKey = process.env[GATEWAY_KEY_ENV]?.trim();
    if (envKey) {
      announce("env", { env: GATEWAY_KEY_ENV });
      return envKey;
    }
    const path = gatewayKeyFile();
    if (path) {
      const fileKey = fromFile(path);
      if (fileKey) {
        announce("file", { path });
        return fileKey;
      }
    }
    if (cfg) {
      announce("config");
      return cfg;
    }
    return null;
  };
}

/** Vercel AI Gateway 的主机名（`ai.openai.base_url` / `embedding.base_url` 指它 = 走网关）。 */
export const VERCEL_GATEWAY_HOST = "ai-gateway.vercel.sh";
/** OpenAI 官方 API 主机名：`ai.openai.api_key`（会议转写那把直连 OpenAI 的 key）只发往这里。 */
export const OPENAI_API_HOST = "api.openai.com";

/**
 * 2026-10-30 自节点 review#2 · OpenAI 兼容口（`ai.openai` provider）该用哪把 key：两把凭据分开，不再 `api_key || 网关 key`。
 *  - `base_url` 没配 / 主机是 `api.openai.com` ⇒ `"openai"`：用 `ai.openai.api_key`（现网口径；没写就不建这个 provider）；
 *  - 其余（`ai-gateway.vercel.sh`，或别的 OpenAI 兼容代理 / 冒烟里的假网关）⇒ `"gateway"`：用上面那把网关 key，
 *    哪怕 `ai.openai.api_key` 写了也不发出去 —— 它是会议转写直连 OpenAI 的 key，发给 Vercel 会让四个模型角色全 401，还把 key 交给了第三方。
 * 解析不了的 `base_url` 按 `"gateway"`（不把 OpenAI key 发往认不出的地址；loadConfig 另外拒启非 http(s) 的值）。
 */
export function compatEndpointCredential(baseUrl: string | null | undefined): "openai" | "gateway" {
  const raw = baseUrl?.trim();
  if (!raw) return "openai";
  try {
    return new URL(raw).hostname.toLowerCase() === OPENAI_API_HOST ? "openai" : "gateway";
  } catch {
    return "gateway";
  }
}
