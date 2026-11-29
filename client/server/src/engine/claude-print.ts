/**
 * 一次 `claude -p`：提示词走 stdin，`--output-format json` 的那一行结果解析成正文与会话 id。
 * 给 host 自己的两个内置会话用（T351）：HTML 面板的绘制会话（panel/draw-session.ts）与 Teams 参会的会议大脑（meetbot/brain.ts）。
 * 两者都不是席位：没有长活的流、没有 MCP、不吃 settings 源。区别只在参数（工具、模型、权限规则），由调用方给。
 *
 * 账号 = host 活跃的 Claude 账号（`tenantSpawn` 起 `claude` 时接入端按活跃账号给凭据）。传输 env 与席位同一个口径
 *（`customTransportEnv`）：owner 选了平台额度 ⇒ 打网关的 Claude Code 兼容端点。
 */
import { killTenant, tenantSpawn, type TenantCtx } from "./exec.js";
import { guardChildStdin } from "../child-stdin.js";
import { apiErrorInOutput } from "../meeting/transient.js";
import { customTransportEnv, platformSeatSecrets } from "../model-config.js";
import type { KillSource } from "../kill-intent.js";

export interface ClaudePrintInput {
  ctx: TenantCtx;
  cwd: string | null;
  /** `-p` 之后的全部参数（模型、工具、系统提示词、`--resume` …）。必须含 `--output-format json`。 */
  args: readonly string[];
  /** 用来挑传输 env 的模型 id（与 args 里的 `--model` 相同）。 */
  model: string;
  prompt: string;
  /** `GENKIAI_STUDIO_PORT`（与别的一次性调用同样带上）。 */
  portTag: number;
  timeoutMs: number;
  /** 超时击杀的留痕来源。 */
  killSource: KillSource;
  /** 日志与错误信息里怎么称呼这个会话。 */
  label: string;
  /** 调用方要中止（会议结束、有人打断）。 */
  signal?: AbortSignal;
}

export interface ClaudePrintResult {
  text: string;
  sessionId: string | null;
}

/** 调用失败。`timedOut` = 超时被杀；`aborted` = 调用方中止。别的失败（起不来、退出码、上游错误）两个都是 false。 */
export class ClaudePrintError extends Error {
  constructor(
    message: string,
    readonly timedOut: boolean,
    readonly aborted = false,
  ) {
    super(message);
  }
}

/** `--output-format json` 的那一行结果。不是 JSON ⇒ 把 stdout 当正文（没有会话 id）。 */
export function parseClaudePrintOutput(stdout: string): { text: string; sessionId: string | null; isError: boolean } {
  const raw = stdout.trim();
  try {
    const j = JSON.parse(raw) as Record<string, unknown>;
    if (j && typeof j === "object" && typeof j["result"] === "string") {
      return {
        text: j["result"],
        sessionId: typeof j["session_id"] === "string" && j["session_id"] ? j["session_id"] : null,
        isError: j["is_error"] === true || (typeof j["subtype"] === "string" && j["subtype"] !== "success"),
      };
    }
    if (j && typeof j === "object" && j["is_error"] === true) return { text: "", sessionId: null, isError: true };
  } catch {
    /* 不是 JSON：下面按正文处理 */
  }
  return { text: raw, sessionId: null, isError: false };
}

export async function runClaudePrint(input: ClaudePrintInput): Promise<ClaudePrintResult> {
  if (input.signal?.aborted) throw new ClaudePrintError(`${input.label} was cancelled`, false, true);
  let child;
  try {
    child = await tenantSpawn(
      input.ctx,
      "claude",
      ["-p", ...input.args],
      {
        cwd: input.cwd ?? undefined,
        stdio: ["pipe", "pipe", "pipe"],
        // 自有进程组：超时可以整树收掉，不波及别的进程组
        detached: true,
        env: { ...process.env, CLAUDECODE: undefined, DISABLE_AUTOUPDATER: "1", GENKIAI_STUDIO_PORT: String(input.portTag), ...customTransportEnv(input.model) },
      },
      platformSeatSecrets(input.model) ?? undefined,
    );
  } catch (err) {
    throw new ClaudePrintError(`${input.label} could not start: ${err instanceof Error ? err.message : String(err)}`, false);
  }
  return new Promise<ClaudePrintResult>((resolvePromise, reject) => {
    guardChildStdin(child, { bin: "claude" });
    let out = "";
    let err = "";
    let settled = false;
    const kill = (reason: string): void => {
      killTenant(child, "SIGKILL", { source: input.killSource, reason, pgids: child.pid ? [child.pid] : [], projectId: input.ctx.projectId ?? null });
    };
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", onAbort);
      fn();
    };
    const timer = setTimeout(() => {
      finish(() => {
        const reason = `${input.label} timed out after ${Math.round(input.timeoutMs / 1000)}s`;
        kill(reason);
        reject(new ClaudePrintError(reason, true));
      });
    }, input.timeoutMs);
    const onAbort = (): void => {
      finish(() => {
        kill(`${input.label} was cancelled`);
        reject(new ClaudePrintError(`${input.label} was cancelled`, false, true));
      });
    };
    input.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", (d: Buffer) => {
      out += d.toString();
    });
    child.stderr.on("data", (d: Buffer) => {
      err += d.toString();
      if (err.length > 8_000) err = err.slice(-8_000);
    });
    child.on("error", (e) => finish(() => reject(new ClaudePrintError(e instanceof Error ? e.message : String(e), false))));
    child.on("close", (code) => {
      finish(() => {
        const parsed = parseClaudePrintOutput(out);
        if (code !== 0 && !parsed.text.trim()) return reject(new ClaudePrintError(`claude exited with ${code}${err.trim() ? `: ${err.trim().slice(-400)}` : ""}`, false));
        // 上游 API 错误会被 CLI 打到 stdout（退出码也可能是 0）：它不是模型的回复
        const apiErr = apiErrorInOutput(parsed.text);
        if (apiErr) return reject(new ClaudePrintError(`the claude CLI reported an upstream error: ${apiErr}`, false));
        if (parsed.isError) return reject(new ClaudePrintError(`${input.label} ended with an error${parsed.text.trim() ? `: ${parsed.text.trim().slice(0, 400)}` : ""}`, false));
        resolvePromise({ text: parsed.text, sessionId: parsed.sessionId });
      });
    });
    child.stdin.write(input.prompt);
    child.stdin.end();
  });
}
