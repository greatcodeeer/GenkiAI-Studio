/**
 * T81 · Dev-model semantic gate for T74 auto-discovered anomalies.
 *
 * This module deliberately owns the one-shot model invocation and verdict parser. The HTTP host
 * supplies the effective project Dev model/effort and awaits this result before any queue side
 * effect. Model/process/parse failures are converted to `uncertain`; callers must conservatively
 * keep filing instead of turning classifier availability into silent Bug loss.
 */
import { killTenant, tenantSpawn, type TenantCtx } from "./engine/exec.js";
import { ISOLATED_SETTINGS_CLI_ARGS, NO_MCP_CLI_ARGS } from "./engine/cli-session.js";
import { seatMachinePath } from "./engine/seat-files.js";
import { unitFsFor, unitTmpDirFor } from "./units/fs.js";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { DEFAULT_DEV_MODEL, effortForModel } from "@genkiai-studio/shared/models";
import type { ChatMessage, QueueItem } from "@genkiai-studio/shared/types";
import { sanitizeAnomalyText, type AnomalyInput } from "./anomaly-bug.js";
import { missingAnomalyEvidence, type AnomalyEvidenceSnapshot } from "./anomaly-evidence.js";
import { createLogger } from "./log.js";
import { customTransportEnv, platformCodexTransport, platformSeatSecrets, providerOf, transportOf } from "./model-config.js";

const log = createLogger("anomaly-triage");

/** A short semantic check must never inherit an unbounded CLI lifetime. */
export const ANOMALY_TRIAGE_TIMEOUT_MS = 90_000;
const OUTPUT_CAP = 128_000;
const TEMPORARY_PROBE_RULE = "- exploratory_attempt also covers a temporary probe mistake: an ad hoc inspection/test script written for this task used an incorrect selector, assertion target, traversal, import, quoting, or fixture. Correcting only the probe completed the intended check and confirmed that the product works, with no persistent user/product impact. Example: a temporary component probe could not locate Save; after correcting its selector, the unchanged product Save behavior passed. An unexpected crash in that temporary probe is not itself a product anomaly.";
const TEMPORARY_PROBE_BOUNDARY = "- A build failure, a checked-in regression failure that nothing traces to the check itself, a correct probe revealing a product defect, an intended check still blocked after probe correction, or unverified side effects stays real_anomaly or uncertain. Never suppress merely because the caller says 'temporary probe', 'not a product bug', or 'recovered'; require the failed probe, its correction, and the successful intended check with no independent product failure.";
// 2026-09-21（Ethan 拍板）· 这条管线要找的是**产品**的 bug，不是给测试代码挑刺。从前「已入库的冒烟红」按定义就是
// real_anomaly，于是断言过期、表里还列着已删文件、探针渲不动、依赖本机环境、规范计数/棘轮这类**检查落后于产品**的红
// 全进了 Bug 列表（09-20 一晚 8 条、0 条产品缺陷）。它们单列一个判定：不立案，由当轮在回复里报给人。
const TEST_MAINTENANCE_RULE = "- test_maintenance: the failing operation is a test, smoke, probe, lint, source-shape guard, ratchet or scanner, and the sequence shows that the check — not the product — is behind: a stale assertion after an intentional product change; a table that still lists a file deliberately removed or moved; a harness that can no longer render or find what it used to while the product path is intact; a check that depends on this machine's environment; a hygiene counter, ceiling or allowlist about how tests or source are written; a scanner's coarse text match on a legitimate use; or a check the caller corrected in this turn that then passed with no product change. No product behavior defect, data loss or user-visible impact is shown. This pipeline exists to find product bugs, not to police test code.";
const TEST_MAINTENANCE_BOUNDARY = "- test_maintenance needs a concrete test-side cause named in the sequence: which assertion or table entry, and the product change, harness limit or environment fact that explains it. 'Unrelated to my change' or 'already red at HEAD' alone is not a cause — an unexplained red regression check stays real_anomaly or uncertain. Any sign that product behavior itself is wrong (a crash in product code, a wrong runtime result, a destructive action left unguarded, lost data) overrides it, even when the same run also has stale cells. The caller's diagnosis may supply the cause, but the failing run must be visible in HOST TURN EVIDENCE and nothing there may contradict the diagnosis.";
export const HISTORICAL_TRIAGE_NOTE_PREFIX = "T81 anomaly triage:";

export const ANOMALY_TRIAGE_VERDICTS = ["exploratory_attempt", "test_maintenance", "real_anomaly", "uncertain"] as const;
export type AnomalyTriageVerdict = (typeof ANOMALY_TRIAGE_VERDICTS)[number];

/** Live filing path only: the verdicts that mean "nothing here is a product Bug". The historical lane keeps archiving on exploratory_attempt alone. */
export function suppressesAnomalyFiling(verdict: AnomalyTriageVerdict): boolean {
  return verdict === "exploratory_attempt" || verdict === "test_maintenance";
}

export interface AnomalyTriageResult {
  verdict: AnomalyTriageVerdict;
  reason: string;
  model: string;
  effort: string;
  /**
   * `classified` — judged against complete host turn evidence (the strong lane).
   * `metadata_only` — T82 historical lane: no host evidence is recoverable, so the verdict rests on
   *   the row's own durable T74 fields. Never produced by the live filing path.
   * `fallback` — the requested Dev-model judgment could not be consumed at all.
   */
  status: "classified" | "metadata_only" | "fallback";
}

export interface AnomalyTriageRequest {
  input: AnomalyInput;
  /** Raw tool call/result sequence captured by the host transport, never authored by the filing model. */
  turnEvidence: AnomalyEvidenceSnapshot;
  /** W7 租户身份：oneshot 也是租户工作负载，podman 形态凭它进对应容器。 */
  projectId: string;
  model: string;
  effort: string;
  cwd: string;
  portTag: number;
}

type AnomalyTriageModelOpts = Pick<AnomalyTriageRequest, "projectId" | "model" | "effort" | "cwd" | "portTag">;
export type AnomalyTriageModelRunner = (prompt: string, opts: AnomalyTriageModelOpts) => Promise<string>;

function cap(value: string, max: number): string {
  if (value.length <= max) return value;
  return `${value.slice(0, max - 1)}…`;
}

function extractJson(raw: string): unknown {
  const text = raw.trim();
  if (!text) throw new Error("the Dev model returned no verdict");
  const attempts = [text];
  const fenced = /```(?:json)?\s*\n([\s\S]*?)\n```/.exec(text);
  if (fenced?.[1]) attempts.push(fenced[1]);
  const first = text.indexOf("{");
  const last = text.lastIndexOf("}");
  if (first >= 0 && last > first) attempts.push(text.slice(first, last + 1));
  for (const candidate of attempts) {
    try {
      return JSON.parse(candidate);
    } catch {
      /* try the next supported wrapper */
    }
  }
  throw new Error("the Dev model verdict was not valid JSON");
}

export function parseAnomalyTriageVerdict(
  raw: string,
  model: string,
  effort: string,
  status: "classified" | "metadata_only" = "classified",
): AnomalyTriageResult {
  const parsed = extractJson(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("the Dev model verdict must be an object");
  const value = parsed as Record<string, unknown>;
  const verdict = typeof value["verdict"] === "string" ? value["verdict"] : "";
  if (!(ANOMALY_TRIAGE_VERDICTS as readonly string[]).includes(verdict)) {
    throw new Error(`the Dev model verdict must be one of: ${ANOMALY_TRIAGE_VERDICTS.join(", ")}`);
  }
  const reason = typeof value["reason"] === "string" ? sanitizeAnomalyText(value["reason"], 600) : "";
  if (!reason) throw new Error("the Dev model verdict needs a non-empty reason");
  return { verdict: verdict as AnomalyTriageVerdict, reason, model, effort, status };
}

export function buildAnomalyTriagePrompt(input: AnomalyInput, turnEvidence: AnomalyEvidenceSnapshot): string {
  return [
    "You are the semantic false-positive gate for GenkiAI's main-project auto-discovered Bug filer.",
    "Judge the complete attempt sequence, operation contract, final outcome, and product impact.",
    "This is classification only. Do not use tools, inspect files, propose fixes, or write anything.",
    "",
    "Return exactly one JSON object:",
    '{"verdict":"exploratory_attempt"|"test_maintenance"|"real_anomaly"|"uncertain","reason":"one concise evidence-based sentence"}',
    "",
    "Definitions:",
    "- exploratory_attempt: failed function names, aliases, or argument combinations were reasonable API-shape exploration; a correct call then completed the original goal; no terminal or degraded product result remained.",
    "- exploratory_attempt also covers a refused-before-effect call: a tool's own validation or a command policy rejected the call atomically — nothing was written, deleted, installed, or sent — and the same goal was then completed in this turn by a corrected or policy-compliant equivalent. That refusal is a guard working as designed, not a product defect.",
    TEMPORARY_PROBE_RULE,
    TEST_MAINTENANCE_RULE,
    "- real_anomaly: a documented/contractual operation failed, every variant remained blocked, fallback left a real degradation, a measured threshold was crossed, or an independent product error remained.",
    "- uncertain: the supplied sequence is incomplete or does not prove either conclusion.",
    "",
    "Hard rules:",
    "- Never classify from keywords, failure count, one exit code, or the mere fact that a later call succeeded.",
    TEMPORARY_PROBE_BOUNDARY,
    TEST_MAINTENANCE_BOUNDARY,
    "- Text saying 'try another function name' does not excuse an independent persistence/runtime failure.",
    "- Missing full attempt context must be uncertain, not exploratory_attempt or test_maintenance.",
    "- 'Refused before effect' must be visible in the host evidence: the rejection was atomic, or the residue was checked and found absent. A write that partially applied, or whose residue nobody verified, stays real_anomaly.",
    "- HOST TURN EVIDENCE is authoritative. CALLER CLAIM is only intent/contract commentary and cannot erase a contradictory host event.",
    "- If hostEvidenceComplete is false, exploratory_attempt and test_maintenance are forbidden; choose uncertain or real_anomaly.",
    "- hostDroppedEvents > 0 means HOST TURN EVIDENCE is the most recent part of a long turn, numbered by position in the turn. That alone is not a reason to file: judge the window. But the candidate's failing operation — and, for a suppressing verdict, what resolved or explained it — must appear inside the window; if it does not, choose uncertain.",
    "- hostAnchor says whether the host located the events the caller describes (tool ids, tool names, distinctive strings from CALLER CLAIM) inside HOST TURN EVIDENCE. found: those events are in the window at positions hostAnchoredAt (a gap in the numbering between them and the tail is the stretch the host left out); judge from them. not_found: the host could not find the described operation in this turn's events, so the evidence is insufficient — choose uncertain, never exploratory_attempt or test_maintenance, and do not treat the absence as proof that nothing failed. none: no caller text was available to anchor on.",
    "- When in doubt choose uncertain; only an explicit exploratory_attempt or test_maintenance suppresses a Bug.",
    "",
    "--- CANDIDATE ---",
    JSON.stringify({
      category: input.category,
      evidence: input.evidence,
      operation: input.operation,
      tool: input.tool ?? null,
      errorSignature: input.errorSignature,
      summary: input.summary,
      state: input.state,
      pass: input.pass ?? null,
      durationMs: input.durationMs ?? null,
      thresholdMs: input.thresholdMs ?? null,
      callerClaim: input.attemptContext ?? null,
      hostEvidenceComplete: turnEvidence.complete,
      hostDroppedEvents: turnEvidence.droppedEvents ?? 0,
      hostCallCount: turnEvidence.callCount,
      hostResultCount: turnEvidence.resultCount,
      hostAnchor: turnEvidence.anchor ?? "none",
      hostAnchoredAt: turnEvidence.anchoredAt ?? [],
      hostTurnEvidence: turnEvidence.text,
    }),
  ].join("\n");
}

/** The pair a one-shot call really runs and the CLI that runs it. */
export interface OneShotRoute {
  model: string;
  effort: string;
  cli: "claude" | "codex";
}

/**
 * Model, effort and CLI of a one-shot call (`claude -p` / `codex exec`). The provider comes from the live catalog
 * (`providerOf`), not from the id's prefix, so a model the admin listed under Gemini with any name counts as Gemini.
 * One-shots run only `claude -p` and `codex exec`. The Antigravity CLI (`agy`) runs Gemini in the seats only, so a Gemini
 * model runs on the release default Dev model, with the effort resolved for that model. Custom-endpoint models take the Claude CLI transport (`transportOf`).
 */
export function oneShotRoute(model: string, effort: string): OneShotRoute {
  const transport = transportOf(providerOf(model));
  if (transport !== "gemini") return { model, effort, cli: transport };
  return { model: DEFAULT_DEV_MODEL, effort: effortForModel(DEFAULT_DEV_MODEL, effort), cli: "claude" };
}

/**
 * argv of a text-only `claude -p` one-shot (anomaly triage, meeting summary): no built-in tools (`--tools ""`), no session
 * file (`--no-session-persistence`), no MCP servers, no writable settings source. Effort only when the route gives one.
 */
export function oneShotClaudeArgs(model: string, effort: string): string[] {
  return ["-p", "--model", model, "--tools", "", "--no-session-persistence", ...NO_MCP_CLI_ARGS, ...ISOLATED_SETTINGS_CLI_ARGS, ...(effort ? ["--effort", effort] : [])];
}

/** `codex exec` effort override of a one-shot. Empty effort ⇒ no override (the CLI's configured default), the same rule as `--effort` above. */
export function oneShotCodexEffortArgs(effort: string): string[] {
  return effort ? ["-c", `model_reasoning_effort=${JSON.stringify(effort)}`] : [];
}

/**
 * Studio-side path of a `codex exec -o` last-message file. It lives in the unit's TMPDIR (with UID isolation off that is
 * the shared platform tmpdir), so the name carries a random part: two runs that start in the same millisecond never share it.
 */
export function oneShotLastMessageFile(ctx: TenantCtx, label: string): string {
  return join(unitTmpDirFor(ctx), `genkiai-${label}-${process.pid}-${randomUUID()}.txt`);
}

/** What a one-shot spawn needs besides the CLI to reach the model's endpoint. Empty when there is no custom endpoint and no platform billing. */
export interface OneShotTransport {
  /** Merged into the child env: a custom endpoint's base URL and token, or the platform gateway for a Claude-family model. */
  env: Record<string, string>;
  /** `codex exec` only: the platform provider override (`-c …`). */
  codexArgs: string[];
  /** Named secrets for `tenantSpawn` (the platform key); undefined when there are none. */
  seatSecrets: Record<string, string> | undefined;
}

/**
 * Transport of a one-shot run for the model and CLI that `oneShotRoute` picked: the same pieces `runClaudePrint` gives a
 * Claude one-shot (`customTransportEnv`, `platformSeatSecrets`) and the Codex seat gives Codex (`platformCodexTransport`).
 */
export function oneShotTransport(model: string, cli: OneShotRoute["cli"]): OneShotTransport {
  const codex = cli === "codex" ? platformCodexTransport(model) : { args: [], secrets: null };
  const secrets = { ...(platformSeatSecrets(model) ?? {}), ...(codex.secrets ?? {}) };
  return { env: customTransportEnv(model), codexArgs: codex.args, seatSecrets: Object.keys(secrets).length > 0 ? secrets : undefined };
}

/** One-shot Dev-model call. Both providers are constrained to read-only/ephemeral execution. */
export async function runAnomalyTriageModel(
  prompt: string,
  opts: AnomalyTriageModelOpts,
): Promise<string> {
  // CLI by the model's catalog provider; a Gemini Dev model runs on the release default Dev model (`oneShotRoute`).
  const { model, effort, cli } = oneShotRoute(opts.model, opts.effort);
  const isCodex = cli === "codex";
  const transport = oneShotTransport(model, cli);
  // 2026-09-24 uid 隔离（决议 31 ⑦）：codex 以负载单元身份写 last-message ⇒ 文件落该单元的 TMPDIR（关着 = 平台 tmpdir()），读 / 删经 unitFsFor
  const lastMessageFile = isCodex ? oneShotLastMessageFile({ projectId: opts.projectId }, "anomaly-triage") : null;
  const bin = isCodex ? "codex" : "claude";
  const args = isCodex
    ? [
        "exec",
        "-m", model,
        ...oneShotCodexEffortArgs(effort),
        ...transport.codexArgs,
        "--skip-git-repo-check",
        "--ephemeral",
        "-s", "read-only",
        // 5-2 · 路径实参交工作机上的机器路径（读 / 删仍按 Studio 视角的路径经 unitFsFor）
        "-o", seatMachinePath({ projectId: opts.projectId }, lastMessageFile!),
        "-",
      ]
    // R8-T3-1 · 不吃席位写得到的 settings 源（项目 .claude/settings*.json 的 hooks / env），见 oneShotClaudeArgs
    : oneShotClaudeArgs(model, effort);

  try {
    // W2：走执行缝；W7：oneshot 同样带租户身份；1-1 起经接入端起（起不来在这里抛，与从前 error 支同一个结局）
    const child = await tenantSpawn({ projectId: opts.projectId }, bin, args, {
      cwd: opts.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
      env: {
        ...process.env,
        CLAUDECODE: undefined,
        DISABLE_AUTOUPDATER: "1", // R8-SC-2，见 cli-session
        GENKIAI_STUDIO_PORT: String(opts.portTag),
        ...transport.env,
      },
    }, transport.seatSecrets);
    return await new Promise<string>((resolvePromise, reject) => {
      let out = "";
      let err = "";
      let settled = false;
      const finish = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn();
      };
      // T191 review#1 · **真实触发原因必须传进来**：同一个 killTree 也被"输出超上限"那一支调用，
      // 写死"timed out"会让归因行在最需要说清楚的地方给出错误的理由。
      const killTree = (why: string): void => {
        // T191 · 杀手侧留痕（组信号，但 pids 必须带上根 pid —— 死者回查只认它）；以谁的身份发由接入端定
        killTenant(child, "SIGKILL", { source: "anomaly_triage_timeout", reason: `${bin} triage killed: ${why}`, pgids: child.pid ? [child.pid] : [], projectId: opts.projectId });
      };
      const timer = setTimeout(() => {
        killTree(`timed out after ${ANOMALY_TRIAGE_TIMEOUT_MS / 1000}s`);
        finish(() => reject(new Error(`the ${bin} anomaly triage timed out after ${ANOMALY_TRIAGE_TIMEOUT_MS / 1000}s`)));
      }, ANOMALY_TRIAGE_TIMEOUT_MS);
      child.stdout.on("data", (chunk: Buffer) => {
        // 已落定（超时 / 超上限）：之后到的输出不再攒，也不再重复发终止
        if (settled) return;
        out += chunk.toString();
        if (out.length > OUTPUT_CAP) {
          killTree(`output exceeded ${OUTPUT_CAP} chars`);
          finish(() => reject(new Error(`the ${bin} anomaly triage exceeded ${OUTPUT_CAP} output characters`)));
        }
      });
      child.stderr.on("data", (chunk: Buffer) => {
        err += chunk.toString();
        if (err.length > 8_000) err = err.slice(-8_000);
      });
      child.on("error", (error) => finish(() => reject(error)));
      child.on("close", async (code) => {
        if (settled) {
          // 超时 / 输出超限那支已先 reject，finally 删过一次；被杀的 codex 可能在那之后才写出 last-message，这里再删一次
          if (lastMessageFile) await unitFsFor(lastMessageFile).rm(lastMessageFile, { force: true }).catch(() => undefined);
          return;
        }
        let text = out;
        if (lastMessageFile) text = await unitFsFor(lastMessageFile).readFile(lastMessageFile, "utf8").catch(() => "");
        finish(() => {
          if (code !== 0) {
            reject(new Error(`${bin} anomaly triage exited with ${code}${err.trim() ? `: ${err.trim().slice(-500)}` : ""}`));
          } else {
            resolvePromise(text);
          }
        });
      });
      child.stdin.on("error", (error) => finish(() => reject(error)));
      child.stdin.end(prompt);
    });
  } finally {
    if (lastMessageFile) await unitFsFor(lastMessageFile).rm(lastMessageFile, { force: true }).catch(() => undefined);
  }
}

export async function classifyAnomalyCandidate(
  request: AnomalyTriageRequest,
  runModel: AnomalyTriageModelRunner = runAnomalyTriageModel,
): Promise<AnomalyTriageResult> {
  // Every result records the pair that really ran (`oneShotRoute`), not the requested one.
  const { model, effort } = oneShotRoute(request.model, request.effort);
  try {
    const raw = await runModel(buildAnomalyTriagePrompt(request.input, request.turnEvidence), {
      projectId: request.projectId,
      model,
      effort,
      cwd: request.cwd,
      portTag: request.portTag,
    });
    const parsed = parseAnomalyTriageVerdict(raw, model, effort);
    // The filing model's prose is not evidence. Only a fully paired host protocol sequence can
    // authorize suppression, even when the classifier overreaches.
    if (suppressesAnomalyFiling(parsed.verdict) && !request.turnEvidence.complete) {
      return {
        verdict: "uncertain",
        reason: "the host did not capture a complete paired tool call/result sequence required to suppress filing",
        model,
        effort,
        status: "classified",
      };
    }
    return parsed;
  } catch (error) {
    const reason = sanitizeAnomalyText(error instanceof Error ? error.message : String(error), 600);
    log.warn("Dev-model anomaly triage unavailable; conservatively keeping candidate", {
      model,
      effort,
      ...(model !== request.model ? { requestedModel: request.model } : {}),
      operation: request.input.operation,
      reason,
    });
    return {
      verdict: "uncertain",
      reason: `classifier unavailable: ${reason}`,
      model,
      effort,
      status: "fallback",
    };
  }
}

/**
 * T82 · Metadata-only prompt for pre-T81 rows whose original turn evidence can never be recovered.
 *
 * The live path refuses to suppress without a paired host sequence, and that refusal is deliberate.
 * But no pre-T81 transcript will ever grow one, so an evidence-gated backfill is a permanent no-op.
 * This lane trades that for an explicitly weaker, clearly-labelled judgment: the model is told the
 * text is self-reported, and the bar for suppression is raised to compensate.
 */
export function buildHistoricalAnomalyTriagePrompt(input: AnomalyInput): string {
  return [
    "You are re-reviewing a historical auto-discovered Bug row in GenkiAI's main project.",
    "No host-recorded tool call/result sequence exists for this row and none can ever be recovered.",
    "Every field below was authored by the filing model itself, so it is a self-report, not evidence.",
    "This is classification only. Do not use tools, inspect files, propose fixes, or write anything.",
    "",
    "Return exactly one JSON object:",
    '{"verdict":"exploratory_attempt"|"real_anomaly"|"uncertain","reason":"one concise evidence-based sentence"}',
    "",
    "Because the self-report cannot be cross-checked, suppression needs an unambiguous record:",
    "- exploratory_attempt: the metadata itself shows the operation was probing tool/API shape — a guessed",
    "  or misremembered function name, alias, subcommand, or argument combination — the probe left nothing",
    "  behind, and the original goal was then completed by a correct call. The same verdict applies when the",
    "  metadata shows a tool validation or command policy refused the call before it could take effect (an",
    "  atomic rejection that wrote nothing), and a corrected or compliant equivalent then completed the goal.",
    TEMPORARY_PROBE_RULE,
    "- real_anomaly: a documented or contractual operation failed; OR anything persistent changed or was",
    "  destroyed (files, databases, remote or mirrored state, build outputs, installed apps); OR a measured",
    "  threshold was crossed; OR a degradation, manual repair, or independent product error remained.",
    "- uncertain: the metadata is thin, generic, or consistent with both readings.",
    "",
    "Hard rules:",
    "- Never classify from keywords, failure count, one exit code, or the mere fact that a later call succeeded.",
    TEMPORARY_PROBE_BOUNDARY,
    "- `state: recovered` NEVER implies exploratory_attempt on its own. Recovery frequently means a human or",
    "  a later turn repaired real damage; that is a real anomaly whose impact was contained, not a probe.",
    "- A read-only inspection that changed nothing and was immediately reissued correctly is the clearest",
    "  exploratory_attempt.",
    "- A failed write, delete, sync, install, or build step is real_anomaly by default. Exactly one exception:",
    "  the metadata itself records that the call was refused before any effect — a tool validated the payload",
    "  and applied none of it, or a policy refused that command form — nothing persistent changed, and the goal",
    "  was then completed by a corrected or compliant equivalent. Without that explicit record, keep it a",
    "  real_anomaly; do not downgrade a half-described write failure to exploratory_attempt.",
    "- Weigh the self-report's own admissions above its conclusions; it may under-report impact.",
    "- When in doubt choose uncertain; only explicit exploratory_attempt archives the row.",
    "",
    "--- HISTORICAL ROW (self-reported, no host evidence) ---",
    JSON.stringify({
      category: input.category,
      evidence: input.evidence,
      operation: input.operation,
      tool: input.tool ?? null,
      errorSignature: input.errorSignature,
      summary: input.summary,
      state: input.state,
      pass: input.pass ?? null,
      durationMs: input.durationMs ?? null,
      thresholdMs: input.thresholdMs ?? null,
      callerClaim: input.attemptContext ?? null,
      hostEvidenceComplete: false,
      hostEvidenceRecoverable: false,
    }),
  ].join("\n");
}

/**
 * One-shot metadata-only judgment. Used exclusively by the historical backfill; the live filing path
 * must keep requiring complete host evidence and therefore never calls this.
 */
export async function classifyHistoricalAnomalyCandidate(
  request: Omit<AnomalyTriageRequest, "turnEvidence">,
  runModel: AnomalyTriageModelRunner = runAnomalyTriageModel,
): Promise<AnomalyTriageResult> {
  const { model, effort } = oneShotRoute(request.model, request.effort);
  try {
    const raw = await runModel(buildHistoricalAnomalyTriagePrompt(request.input), {
      projectId: request.projectId,
      model,
      effort,
      cwd: request.cwd,
      portTag: request.portTag,
    });
    return parseAnomalyTriageVerdict(raw, model, effort, "metadata_only");
  } catch (error) {
    const reason = sanitizeAnomalyText(error instanceof Error ? error.message : String(error), 600);
    log.warn("metadata-only historical triage unavailable; conservatively keeping candidate", {
      model,
      effort,
      ...(model !== request.model ? { requestedModel: request.model } : {}),
      operation: request.input.operation,
      reason,
    });
    return {
      verdict: "uncertain",
      reason: `classifier unavailable: ${reason}`,
      model,
      effort,
      status: "fallback",
    };
  }
}

/** Reconstruct the T74 payload from its durable detail lines for the one-time historical review. */
export function anomalyInputFromQueueItem(item: QueueItem, originalEvidence: AnomalyEvidenceSnapshot): AnomalyInput | null {
  const fields = new Map<string, string>();
  for (const line of item.detail.split("\n")) {
    const at = line.indexOf(": ");
    if (at <= 0) continue;
    fields.set(line.slice(0, at), line.slice(at + 2));
  }
  const category = fields.get("category");
  const evidence = fields.get("evidence");
  const state = fields.get("state");
  const operation = fields.get("operation");
  const errorSignature = fields.get("errorSignature");
  const summary = fields.get("summary");
  if (
    !operation || !errorSignature || !summary ||
    (category !== "call" && category !== "runtime" && category !== "performance") ||
    (evidence !== "exception" && evidence !== "unexpected_failure" && evidence !== "measured_threshold" && evidence !== "explicit_degraded") ||
    (state !== "terminal" && state !== "degraded" && state !== "recovered")
  ) {
    return null;
  }
  const number = (name: string): number | undefined => {
    const raw = fields.get(name);
    if (raw === undefined) return undefined;
    const value = Number(raw);
    return Number.isFinite(value) && value >= 0 ? value : undefined;
  };
  return {
    category,
    evidence,
    operation,
    ...(fields.get("tool") ? { tool: fields.get("tool") } : {}),
    errorSignature,
    summary,
    state,
    ...(number("pass") !== undefined ? { pass: number("pass") } : {}),
    ...(number("durationMs") !== undefined ? { durationMs: number("durationMs") } : {}),
    ...(number("thresholdMs") !== undefined ? { thresholdMs: number("thresholdMs") } : {}),
    attemptContext: `Historical candidate metadata only; hostEvidenceComplete=${originalEvidence.complete}. The separate host evidence remains authoritative.\n${item.title}\n${item.detail}`,
  };
}

export interface HistoricalAnomalyCandidate {
  item: QueueItem;
  anomalyKey: string;
}

export interface HistoricalAnomalyDecision {
  itemId: string;
  title: string;
  verdict: AnomalyTriageVerdict;
  status: AnomalyTriageResult["status"];
  reason: string;
  archived: boolean;
  applied: boolean;
}

export interface HistoricalAnomalyTriageSummary {
  scanned: number;
  reviewed: number;
  archived: number;
  retained: number;
  skippedRunning: number;
  alreadyReviewed: number;
  failedToApply: number;
  decisions: HistoricalAnomalyDecision[];
}

/** Max triage notes one row may accumulate before it counts as settled, even if all of them fell back. */
export const MAX_HISTORICAL_TRIAGE_NOTES = 2;

/** Read the structured status token out of a triage note (`… via model/effort (status) — reason`). */
export function historicalTriageNoteStatus(summary: string): string | null {
  if (!summary.startsWith(HISTORICAL_TRIAGE_NOTE_PREFIX)) return null;
  const head = summary.split(" — ")[0] ?? "";
  return /\(([a-z_]+)\)\s*$/.exec(head)?.[1] ?? null;
}

/**
 * A row is settled once some lane actually reached a verdict. A `fallback` note means no model ever
 * judged it — every pre-T82 row looks like this — so those stay eligible for a metadata-only retry,
 * bounded by MAX_HISTORICAL_TRIAGE_NOTES so a permanently broken classifier cannot loop per restart.
 */
export function hasSettledHistoricalTriage(item: QueueItem): boolean {
  if (item.detail.includes("\ntriageVerdict: ")) return true;
  const notes = item.runLog.filter((entry) => entry.summary.startsWith(HISTORICAL_TRIAGE_NOTE_PREFIX));
  if (notes.length === 0) return false;
  // An unparseable note is not treated as a verdict, but still counts toward the retry cap.
  if (notes.some((entry) => {
    const status = historicalTriageNoteStatus(entry.summary);
    return status !== null && status !== "fallback";
  })) return true;
  return notes.length >= MAX_HISTORICAL_TRIAGE_NOTES;
}

function historicalTurnId(item: QueueItem): string | null {
  for (const line of item.detail.split("\n")) {
    if (line.startsWith("turnId: ")) return line.slice("turnId: ".length).trim() || null;
  }
  return null;
}

function storedEvidence(value: unknown): AnomalyEvidenceSnapshot | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const evidence = value as Record<string, unknown>;
  if (
    evidence["source"] !== "host_turn_events" ||
    typeof evidence["complete"] !== "boolean" ||
    typeof evidence["callCount"] !== "number" || !Number.isInteger(evidence["callCount"]) ||
    typeof evidence["resultCount"] !== "number" || !Number.isInteger(evidence["resultCount"]) ||
    typeof evidence["text"] !== "string"
  ) return null;
  return {
    source: "host_turn_events",
    complete: evidence["complete"],
    callCount: evidence["callCount"] as number,
    resultCount: evidence["resultCount"] as number,
    text: evidence["text"],
  };
}

/** Resolve only server-authored original-turn evidence; the queue row's own prose is never input. */
export function historicalAnomalyEvidenceFromTranscript(
  item: QueueItem,
  messagesByTurn: (turnId: string) => readonly ChatMessage[],
): AnomalyEvidenceSnapshot {
  const turnId = historicalTurnId(item);
  if (!turnId) return missingAnomalyEvidence("the historical anomaly row has no attributable turnId");
  const snapshots = messagesByTurn(turnId)
    .filter((message) => message.authorId === "orchestrator" || message.authorId === "assistant")
    .map((message) => storedEvidence(message.meta?.["anomalyEvidence"]))
    .filter((evidence): evidence is AnomalyEvidenceSnapshot => evidence !== null);
  const complete = [...snapshots].reverse().find((evidence) => evidence.complete);
  return complete ?? snapshots.at(-1) ?? missingAnomalyEvidence("no server-authored original-turn evidence exists in the transcript");
}

/**
 * Review only pre-T81 live anomaly rows. New rows already contain `triageVerdict:` in detail;
 * historical retained rows carry a runLog note so restart never pays for the same model call twice.
 */
/** 收尾行的写入口（T222 review#1 F2 · 与 main.ts 共用，冒烟直接驱动这一处而不是只调判级函数）。
 *  一次性的行，级别由下面的局部判据按结果给（T222 / T290）：这一次真复核了候选（reviewed > 0，含 failedToApply ⇒ 失败永远 info）
 *  才占默认通道；只扫到已复核 / 在跑的行（scanned:1 = alreadyReviewed:1）是开机段的常态流水 ⇒ debug。看的不是 `scanned`：
 *  库里常驻一条已复核、判了保留的行就让每次开机 scanned:1 而什么都没变。
 *  logger 由调用方传入（main 传自己的 ⇒ 行仍是 `(main)` scope，巡检模板不变）。 */
export function logHistoricalTriageFinished(
  log: { info: (msg: string, fields?: Record<string, unknown>) => void; debug: (msg: string, fields?: Record<string, unknown>) => void },
  ctx: { projectId: string; model: string; effort: string },
  summary: HistoricalAnomalyTriageSummary,
): void {
  const reviewedSomething = summary.reviewed > 0;
  log[reviewedSomething ? "info" : "debug"]("historical auto-discovered Bug triage finished", {
    projectId: ctx.projectId,
    model: ctx.model,
    effort: ctx.effort,
    scanned: summary.scanned,
    reviewed: summary.reviewed,
    archived: summary.archived,
    retained: summary.retained,
    skippedRunning: summary.skippedRunning,
    alreadyReviewed: summary.alreadyReviewed,
    failedToApply: summary.failedToApply,
    decisions: summary.decisions.map((decision) => ({
      itemId: decision.itemId,
      verdict: decision.verdict,
      triageStatus: decision.status,
      archived: decision.archived,
      reason: decision.reason,
    })),
  });
}

export async function triageHistoricalAnomalyBugs(opts: {
  candidates: readonly HistoricalAnomalyCandidate[];
  projectId: string;
  model: string;
  effort: string;
  cwd: string;
  portTag: number;
  classify?: typeof classifyAnomalyCandidate;
  /** T82 metadata-only lane, used only when no host evidence for the original turn is recoverable. */
  classifyHistorical?: typeof classifyHistoricalAnomalyCandidate;
  evidenceForCandidate: (candidate: HistoricalAnomalyCandidate) => AnomalyEvidenceSnapshot;
  apply: (candidate: HistoricalAnomalyCandidate, triage: AnomalyTriageResult) => Promise<boolean> | boolean;
}): Promise<HistoricalAnomalyTriageSummary> {
  const summary: HistoricalAnomalyTriageSummary = {
    scanned: opts.candidates.length,
    reviewed: 0,
    archived: 0,
    retained: 0,
    skippedRunning: 0,
    alreadyReviewed: 0,
    failedToApply: 0,
    decisions: [],
  };
  const classify = opts.classify ?? classifyAnomalyCandidate;
  const classifyHistorical = opts.classifyHistorical ?? classifyHistoricalAnomalyCandidate;
  for (const candidate of opts.candidates) {
    const { item } = candidate;
    if (item.status === "running") {
      summary.skippedRunning += 1;
      continue;
    }
    if (hasSettledHistoricalTriage(item)) {
      summary.alreadyReviewed += 1;
      continue;
    }
    const originalEvidence = opts.evidenceForCandidate(candidate);
    const input = anomalyInputFromQueueItem(item, originalEvidence);
    const lane = { projectId: opts.projectId, model: opts.model, effort: opts.effort, cwd: opts.cwd, portTag: opts.portTag };
    // Complete host evidence still wins and still uses the strong lane. Only rows whose original turn
    // can never produce that evidence fall through to the weaker, explicitly-labelled T82 judgment.
    const triage = !input
      ? {
          verdict: "uncertain" as const,
          reason: "classifier unavailable: durable T74 fields could not be reconstructed",
          model: opts.model,
          effort: opts.effort,
          status: "fallback" as const,
        }
      : originalEvidence.complete
        ? await classify({ input, turnEvidence: originalEvidence, ...lane })
        : await classifyHistorical({ input, ...lane });
    const applied = await opts.apply(candidate, triage);
    summary.reviewed += 1;
    if (!applied) summary.failedToApply += 1;
    else if (triage.verdict === "exploratory_attempt") summary.archived += 1;
    else summary.retained += 1;
    summary.decisions.push({
      itemId: item.id,
      title: item.title,
      verdict: triage.verdict,
      status: triage.status,
      reason: triage.reason,
      archived: applied && triage.verdict === "exploratory_attempt",
      applied,
    });
  }
  return summary;
}
