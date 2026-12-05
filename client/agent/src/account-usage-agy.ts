/**
 * Gemini 账号的额度读数：在账号的家目录里起一次 `agy usage --json`（Antigravity CLI 1.5.22 起有的子命令，不开会话，不耗额度），
 * 读「Gemini Models」组的两个桶。Ethan 2026-12-05 定：用这条官方 CLI 读，**不**拿令牌直接调额度接口（论坛上说那样会封号）；
 * 低频读，同一个账号最多每 15 分钟起一次（`AGY_USAGE_MIN_INTERVAL_MS`，account.ts 按账号记上一次的结果）。
 *
 * 回执的形状（agy 1.5.24 真账号实测）：`{ status: "SUCCESS", command: { name: "usage", data: { groups: [...] } } }`。每组
 * `{ name, buckets: [{ id, window: "5h" | "weekly", remaining_fraction, reset_time }] }`。组有「Gemini Models」（桶 `gemini-5h` /
 * `gemini-weekly`）与「Claude and GPT models」（桶 `3p-5h` / `3p-weekly`）。GenkiAI 的 Gemini 席位只跑 Gemini 组的模型，所以只读这一组。
 * - `percent` = 已用的百分比 = `(1 - remaining_fraction) × 100`（与 Claude / Codex 的窗口同义），保留一位小数。没有 `remaining_fraction` ⇒ null。
 * - `reset_time` 是 ISO 时间。没用过的组写 `1970-01-01T00:00:00Z` ⇒ null。一点没用的窗口（`remaining_fraction` = 1）写的是「此刻 + 窗长」，
 *   每读一次往后挪 ⇒ 也落 null：不然阈值推送每读一次都当成窗口换代（实测 5h 桶剩 100% 时 `reset_time` = 读的时刻 + 5 h；周桶剩 75% 时是固定的时刻）。
 * - 没登录：CLI 打一行 `Please sign in to view account usage…` 退出。令牌文件在却这样说 = 上游不认这份登录 ⇒ `usage_api_401`。
 */
import type { AccountQuota, AccountQuotaWindow } from "@genkiai-studio/shared/agent-protocol";
import { redactSecrets } from "@genkiai-studio/shared/redact";
import { agyEnvDelta } from "./account-agy.js";
import type { CliSpawner } from "./account-usage.js";
import type { Logger } from "./log.js";

/** 一个账号两次起 `agy usage` 的最短间隔（成功与失败都算一次）。 */
export const AGY_USAGE_MIN_INTERVAL_MS = 15 * 60_000;
/** 一次 `agy usage` 的时限：冷启动要几秒做认证，留足；仍在 Studio 给整份 `account.usage` 回执的 45 s 之内。 */
export const AGY_USAGE_TIMEOUT_MS = 30_000;
/** stdout 只留这么多（实测回执约 2 KB）。 */
const OUTPUT_MAX = 256 * 1024;
const NOTE_MAX = 200;
/** 与 codex 探针同一组收尾来源名（`usage_probe_settle` 是例行的，落 debug）。 */
const INTENT = { ok: "usage_probe_settle", timeout: "usage_probe_timeout", failed: "usage_probe_failed" } as const;

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const note = (raw: string): string => redactSecrets(raw).replace(/\s+/g, " ").trim().slice(0, NOTE_MAX);
const failed = (error: string, errorDetail?: string): AccountQuota => ({ ok: false, error, fiveHour: null, sevenDay: null, fable: null, ...(errorDetail ? { errorDetail } : {}) });

function windowOf(bucket: Record<string, unknown>): AccountQuotaWindow {
  const f = bucket["remaining_fraction"];
  const percent = typeof f === "number" && Number.isFinite(f) ? Math.round((1 - Math.min(1, Math.max(0, f))) * 1000) / 10 : null;
  const raw = bucket["reset_time"];
  const at = typeof raw === "string" ? Date.parse(raw) : NaN;
  return { percent, resetAt: Number.isFinite(at) && at > 0 && percent !== 0 ? at : null };
}

/** `agy usage --json` 的 stdout → 一行额度。读不出 Gemini 组或它的两个窗口都没有 ⇒ `bad_response`。 */
export function parseAgyUsage(stdout: string): AccountQuota {
  const text = stdout.trim();
  let reply: unknown = null;
  try {
    reply = JSON.parse(text);
  } catch {
    // 回执前面多了别的行：取最后一行 JSON
    const last = text.split("\n").reverse().find((l) => l.trim().startsWith("{"));
    try {
      reply = last ? JSON.parse(last) : null;
    } catch {
      reply = null;
    }
  }
  if (!isRecord(reply)) return failed("bad_response", "agy usage printed no JSON");
  if (reply["status"] !== "SUCCESS") return failed("fetch_failed", note(`agy usage status=${String(reply["status"])}`));
  const command = reply["command"];
  const data = isRecord(command) ? command["data"] : null;
  const groups = isRecord(data) && Array.isArray(data["groups"]) ? data["groups"].filter(isRecord) : [];
  const bucketsOf = (g: Record<string, unknown>): Record<string, unknown>[] => (Array.isArray(g["buckets"]) ? g["buckets"].filter(isRecord) : []);
  const gemini =
    groups.find((g) => bucketsOf(g).some((b) => typeof b["id"] === "string" && b["id"].startsWith("gemini-"))) ??
    groups.find((g) => typeof g["name"] === "string" && /^gemini\b/i.test(g["name"]));
  if (!gemini) return failed("bad_response", "agy usage has no Gemini group");
  const pick = (window: string, idSuffix: string): AccountQuotaWindow | null => {
    const b = bucketsOf(gemini).find((x) => x["window"] === window) ?? bucketsOf(gemini).find((x) => typeof x["id"] === "string" && x["id"].endsWith(idSuffix));
    return b ? windowOf(b) : null;
  };
  const fiveHour = pick("5h", "-5h");
  const sevenDay = pick("weekly", "-weekly");
  if (fiveHour?.percent == null && sevenDay?.percent == null) return failed("bad_response", "agy usage has no Gemini window with a remaining fraction");
  return { ok: true, error: null, fiveHour, sevenDay, fable: null };
}

/**
 * 一个 Gemini 账号的额度：`agy usage --json`，环境与登录同一份（account-agy.ts `agyEnvDelta`，`HOME` = 账号家目录），工作目录是家目录，
 * 以平台身份起（`instance:account-usage`，与 codex 探针同一个归属：隔离开着也不换单元）。调用方先确认令牌已落盘。
 */
export function fetchAgyAccountQuota(home: string, spawn: CliSpawner, log: Logger, key: string, timeoutMs = AGY_USAGE_TIMEOUT_MS): Promise<AccountQuota> {
  const startedAt = Date.now();
  let child: ReturnType<CliSpawner>;
  try {
    child = spawn({ ctx: { projectId: "instance:account-usage" }, cmd: "agy", args: ["usage", "--json"], env: {}, accountEnv: agyEnvDelta(home), cwd: home, pty: null });
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    return Promise.resolve(code === "ENOENT" ? failed("agy_bin_not_found") : failed("fetch_failed", note(err instanceof Error ? err.message : String(err))));
  }
  return new Promise<AccountQuota>((done) => {
    let settled = false;
    let out = "";
    let err = "";
    const finish = (settle: keyof typeof INTENT, quota: AccountQuota): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.proc.stdout?.removeAllListeners("data");
      child.proc.stderr?.removeAllListeners("data");
      void child.terminate(INTENT[settle], { key, elapsedMs: Date.now() - startedAt, ...(quota.errorDetail ? { error: quota.errorDetail } : quota.error ? { error: quota.error } : {}) });
      if (!quota.ok) log.debug("gemini usage probe failed", { key, error: quota.error, detail: quota.errorDetail ?? null });
      done(quota);
    };
    const timer = setTimeout(() => finish("timeout", failed("timeout", `timed out after ${timeoutMs}ms`)), timeoutMs);
    timer.unref();
    child.proc.stdout?.on("data", (chunk: Buffer) => {
      if (out.length < OUTPUT_MAX) out += chunk.toString("utf8");
    });
    child.proc.stderr?.on("data", (chunk: Buffer) => {
      err = (err + chunk.toString("utf8")).slice(-2000);
    });
    child.proc.on("error", (e: NodeJS.ErrnoException) => finish("failed", e.code === "ENOENT" ? failed("agy_bin_not_found") : failed("fetch_failed", note(`spawn ${e.code ?? e.message}`))));
    child.proc.on("close", (code, signal) => {
      const said = `${out}\n${err}`;
      if (/please sign in|not signed in|sign in to view/i.test(said)) return finish("failed", failed("usage_api_401", note(said)));
      const quota = parseAgyUsage(out);
      if (quota.ok) return finish("ok", quota);
      finish("failed", code === 0 ? quota : failed("fetch_failed", note(`exited code=${code} signal=${signal} ${err || out}`)));
    });
  });
}
