import { createHash } from "node:crypto";
import { checkQueueDetails, checkQueueTitle } from "@genkiai-studio/shared/limits";
import type { AnomalyTriageResult } from "./anomaly-triage.js";

export const ANOMALY_CATEGORIES = ["call", "runtime", "performance"] as const;
export const ANOMALY_EVIDENCE = ["exception", "unexpected_failure", "measured_threshold", "explicit_degraded"] as const;
export const ANOMALY_STATES = ["terminal", "degraded", "recovered"] as const;

export type AnomalyCategory = (typeof ANOMALY_CATEGORIES)[number];
export type AnomalyEvidence = (typeof ANOMALY_EVIDENCE)[number];
export type AnomalyState = (typeof ANOMALY_STATES)[number];

export interface AnomalyInput {
  category: AnomalyCategory;
  evidence: AnomalyEvidence;
  operation: string;
  tool?: string;
  /** 跨席位/重试稳定的错误类或机器码；人类摘要不参与去重。 */
  errorSignature: string;
  summary: string;
  state: AnomalyState;
  pass?: number;
  durationMs?: number;
  thresholdMs?: number;
  /** Complete relevant call/attempt sequence for the T81 semantic false-positive gate. */
  attemptContext?: string;
}

export interface AnomalyContext {
  projectId: string;
  turnId: string;
  seat: "engine" | "chat";
  phase?: string;
  pass?: number;
  itemId?: string;
  /** Host-owned result of the awaited pre-persistence Dev-model gate. */
  triage?: AnomalyTriageResult;
}

export interface PreparedAnomalyBug {
  anomalyKey: string;
  title: string;
  detail: string;
  input: AnomalyInput;
}

type ParseResult = { ok: true; value: AnomalyInput } | { ok: false; message: string };

const categorySet = new Set<string>(ANOMALY_CATEGORIES);
const evidenceSet = new Set<string>(ANOMALY_EVIDENCE);
const stateSet = new Set<string>(ANOMALY_STATES);

function collapseStructuredPayloads(value: string): string {
  let output = "";
  let index = 0;
  while (index < value.length) {
    const opener = value[index];
    if (opener !== "{" && opener !== "[") {
      output += opener;
      index += 1;
      continue;
    }

    const stack = [opener];
    let cursor = index + 1;
    let quote: '"' | "'" | null = null;
    let escaped = false;
    for (; cursor < value.length && stack.length > 0; cursor += 1) {
      const character = value[cursor];
      if (quote) {
        if (escaped) escaped = false;
        else if (character === "\\") escaped = true;
        else if (character === quote) quote = null;
        continue;
      }
      if (character === '"' || character === "'") {
        quote = character;
        continue;
      }
      if (character === "{" || character === "[") stack.push(character);
      else if (character === "}" && stack.at(-1) === "{") stack.pop();
      else if (character === "]" && stack.at(-1) === "[") stack.pop();
    }

    if (stack.length > 0) {
      output += opener;
      index += 1;
      continue;
    }
    output += "[REDACTED_PAYLOAD]";
    index = cursor;
  }
  return output;
}

/**
 * 2026-09-21 · 测试/冒烟/lint 这类命令的「错误类」只有一个：这支脚本红了。红格名字、通过数是每次、每个作者都不同的
 * 散文（09-20 同一支 run-controls-smoke 先后记成 `…tf.build.log.red` 与 `…stale.assertions.175.of.177` ⇒ 立了两条）。
 * 这类 operation 的签名由宿主收成一个常量：同一支脚本同时只留一条活 Bug。
 */
const TEST_RUNNER_OPERATION = /(?:^|[\s/._-])(?:smoke|tests?|specs?|probe)(?:[._-][\w.-]*)?\.(?:mjs|cjs|js|ts|tsx|sh|py)\b|\b(?:pnpm|npm|yarn|npx)\s+(?:run\s+)?(?:smoke|test|lint|typecheck)\b|\b(?:vitest|jest|pytest)\b|\bxcodebuild\s+test\b/i;
export const TEST_RUNNER_SIGNATURE = "test.run.red";

export function isTestRunnerOperation(operation: string): boolean {
  return TEST_RUNNER_OPERATION.test(operation);
}

/**
 * 同一支脚本的 operation 也是自由文本：`node client/server/scripts/x-smoke.mjs` 与 `node scripts/x-smoke.mjs (client/server)`
 * 是同一件事（两种写法都在真实条目里出现过）。测试类命令的身份取脚本文件名；没有脚本文件的（`pnpm test`、`vitest`）返回 null，
 * 沿用 operation 原文。
 */
const TEST_SCRIPT_BASENAME = /(?:^|[._-])(?:smoke|tests?|specs?|probe)(?:[._-][\w.-]*)?\.(?:mjs|cjs|js|ts|tsx|sh|py)$/i;
function testScriptIdentity(operation: string): string | null {
  const names = operation
    .split(/[\s"'`()[\]{},;:=|&<>]+/)
    .map((token) => token.split(/[\\/]/).pop()!.toLowerCase())
    .filter((name) => TEST_SCRIPT_BASENAME.test(name));
  return names.length > 0 ? [...new Set(names)].sort().join("+") : null;
}

function normalizeErrorSignature(value: string): string {
  const tokens = value.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const tokenSet = new Set(tokens);
  const unavailable =
    tokenSet.has("unavailable") ||
    (["no", "not", "none", "without", "missing", "absent", "zero"].some((token) => tokenSet.has(token)) &&
      ["available", "instance", "runtime", "provider", "service", "capacity", "resource"].some((token) => tokenSet.has(token)));
  if (unavailable) return "unavailable";
  if (tokenSet.has("timeout") || (tokenSet.has("timed") && tokenSet.has("out"))) return "timeout";
  if (tokenSet.has("permission") && (tokenSet.has("denied") || tokenSet.has("forbidden"))) return "permission.denied";
  return tokens.join(".");
}

// 头名与值之间的分隔：`:` / `=` / `=>`，或引号参数间的逗号（`setHeader("Authorization", "Basic …")`）
const HEADER_SEP = String.raw`(?:["']?\s*(?:=>|[:=])\s*["']?|["']\s*,\s*["'])`;
const AUTH_SCHEME = String.raw`(?:bearer|basic|digest|token|negotiate|ntlm|hoba|mutual|vapid|aws4-hmac-sha256|scram-sha-\d+)`;
// `Basic functionality` 这类散文不算凭据：base64 凭据带数字 / `+/=`，或大小写混排；`errorSignature=` 这类字段名不当签名擦
function looksEncoded(cred: string): boolean {
  return /[0-9+/=]/.test(cred) || (/[a-z]/.test(cred.slice(1)) && /[A-Z]/.test(cred.slice(1)));
}

/**
 * Redact before normalization, persistence, broadcast, or error reporting. Keep this helper pure so
 * the endpoint smoke can prove that a sentinel never reaches any downstream surface.
 * Header-ish names match with a prefix (`X_AUTHORIZATION=`, `Proxy-Authorization:`, `auth_cookie=`, `Set-Cookie:`; the prefix
 * is capped at 40 so a long hyphenated run can't make the scan quadratic, and a longer prefix still matches its tail), quoted
 * or not, after `:` / `=` / `=>` or a quoted-argument comma (`setHeader("Authorization", "Basic …")`). A known auth scheme
 * swallows the rest of the line: Digest / AWS4 carry the credential in a comma-separated parameter list, not one token.
 * Scheme credentials without a header name (`Basic <b64>`, `Digest username=…`, `AWS4-HMAC-SHA256 …`, `Signature=`) go too.
 */
export function sanitizeAnomalyText(value: string, max = 2_000): string {
  let text = collapseStructuredPayloads(value)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ")
    .replace(/\b(payload|body|request|response|args|data)\s*[:=]\s*(?:\{|\[(?!REDACTED_PAYLOAD\]))[\s\S]*$/gi, "$1=[REDACTED_PAYLOAD]")
    .replace(new RegExp(`([\\w-]{0,40}authorization)${HEADER_SEP}(?:${AUTH_SCHEME}\\b[^\\r\\n]*|[^\\s,;"'\\]}]+)`, "gi"), "$1: [REDACTED]")
    .replace(new RegExp(`([\\w-]{0,40}cookie)${HEADER_SEP}[^\\r\\n]+`, "gi"), "$1: [REDACTED]")
    .replace(/\b(aws4-hmac-sha256|scram-sha-\d+)\s+[^\r\n]*/gi, "$1 [REDACTED]")
    .replace(/\bdigest\s+(?:username|realm|nonce|uri|response|cnonce|opaque|qop|nc|algorithm)\s*=[^\r\n]*/gi, "Digest [REDACTED]")
    .replace(/\bbasic\s+([\w+/-]{8,}={0,2})(?![\w+/=-])/gi, (m, cred: string) => (looksEncoded(cred) ? "Basic [REDACTED]" : m))
    .replace(/(?<![a-z])((?:x[-_]amz[-_])?signature)\s*=\s*["']?[^\s,;&"']+/gi, "$1=[REDACTED]")
    .replace(/\bbearer\s+[a-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/(["']?(?:api[_-]?key|private[_-]?key|client[_-]?secret|access[_-]?token|refresh[_-]?token|session[_-]?id|card(?:[_-]?number)?|pan|ssn|token|secret|password)["']?\s*[:=]\s*)["']?[^\s,"';}\]]+/gi, "$1[REDACTED]")
    .replace(/\b(api[_-]?key|private[_-]?key|client[_-]?secret|access[_-]?token|refresh[_-]?token|session[_-]?id|card(?:[_-]?number)?|pan|ssn|token|secret|password)\b\s*([:=])\s*["']?[^\s,"';}\]]+/gi, "$1$2[REDACTED]")
    .replace(/\b(?:sk|pk)_(?:live|test)_[a-z0-9_-]+/gi, "[REDACTED_KEY]")
    .replace(/\beyJ[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\b/g, "[REDACTED_JWT]")
    .replace(/\b(?:\d[ -]?){12,18}\d\b/g, "[REDACTED_NUMBER]")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length > max) text = `${text.slice(0, max - 1)}…`;
  return text;
}

function boundedString(raw: unknown, field: string, max: number, required: boolean): { ok: true; value?: string } | { ok: false; message: string } {
  if (raw === undefined || raw === null) {
    return required ? { ok: false, message: `${field} is required` } : { ok: true };
  }
  if (typeof raw !== "string") return { ok: false, message: `${field} must be a string` };
  const value = sanitizeAnomalyText(raw, max);
  if (required && !value) return { ok: false, message: `${field} is required` };
  return value ? { ok: true, value } : { ok: true };
}

function optionalNumber(raw: unknown, field: string, opts: { integer?: boolean; positive?: boolean } = {}): { ok: true; value?: number } | { ok: false; message: string } {
  if (raw === undefined || raw === null) return { ok: true };
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return { ok: false, message: `${field} must be a finite non-negative number` };
  if (opts.integer && !Number.isInteger(raw)) return { ok: false, message: `${field} must be an integer` };
  if (opts.positive && raw <= 0) return { ok: false, message: `${field} must be greater than zero` };
  return { ok: true, value: raw };
}

/** Fail closed on subjective performance reports and mismatched evidence/category pairs. */
export function parseAnomalyInput(raw: unknown): ParseResult {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, message: "anomaly payload must be an object" };
  const body = raw as Record<string, unknown>;
  const category = typeof body["category"] === "string" ? body["category"] : "";
  const evidence = typeof body["evidence"] === "string" ? body["evidence"] : "";
  const state = typeof body["state"] === "string" ? body["state"] : "";
  if (!categorySet.has(category)) return { ok: false, message: `category must be one of: ${ANOMALY_CATEGORIES.join(", ")}` };
  if (!evidenceSet.has(evidence)) return { ok: false, message: `evidence must be one of: ${ANOMALY_EVIDENCE.join(", ")}` };
  if (!stateSet.has(state)) return { ok: false, message: `state must be one of: ${ANOMALY_STATES.join(", ")}` };

  const operation = boundedString(body["operation"], "operation", 160, true);
  const tool = boundedString(body["tool"], "tool", 160, false);
  const errorSignature = boundedString(body["errorSignature"], "errorSignature", 160, true);
  const summary = boundedString(body["summary"], "summary", 2_000, true);
  const pass = optionalNumber(body["pass"], "pass", { integer: true, positive: true });
  const durationMs = optionalNumber(body["durationMs"], "durationMs");
  const thresholdMs = optionalNumber(body["thresholdMs"], "thresholdMs", { positive: true });
  const attemptContext = boundedString(body["attemptContext"], "attemptContext", 12_000, false);
  if (!operation.ok) return operation;
  if (!tool.ok) return tool;
  if (!errorSignature.ok) return errorSignature;
  if (!summary.ok) return summary;
  if (!pass.ok) return pass;
  if (!durationMs.ok) return durationMs;
  if (!thresholdMs.ok) return thresholdMs;
  if (!attemptContext.ok) return attemptContext;

  const pairOk =
    (category === "call" && evidence === "exception") ||
    (category === "runtime" && evidence === "unexpected_failure") ||
    (category === "performance" && (evidence === "measured_threshold" || evidence === "explicit_degraded"));
  if (!pairOk) return { ok: false, message: `evidence ${evidence} does not belong to category ${category}` };

  // Caller wording is evidence, not identity: collapse common semantic aliases before hashing.
  const normalizedSignature = normalizeErrorSignature(errorSignature.value!);
  if (!normalizedSignature) return { ok: false, message: "errorSignature must contain a stable letter or number" };
  const canonicalSignature = category === "runtime" && operation.ok && isTestRunnerOperation(operation.value!) ? TEST_RUNNER_SIGNATURE : normalizedSignature;

  if (evidence === "measured_threshold") {
    if (durationMs.value === undefined || thresholdMs.value === undefined) {
      return { ok: false, message: "measured_threshold requires durationMs and thresholdMs" };
    }
    if (durationMs.value < thresholdMs.value) {
      return { ok: false, message: "durationMs did not cross thresholdMs; subjective/under-threshold slowness is not fileable" };
    }
  }

  return {
    ok: true,
    value: {
      category: category as AnomalyCategory,
      evidence: evidence as AnomalyEvidence,
      operation: operation.value!,
      ...(tool.value ? { tool: tool.value } : {}),
      errorSignature: canonicalSignature,
      summary: summary.value!,
      state: state as AnomalyState,
      ...(pass.value !== undefined ? { pass: pass.value } : {}),
      ...(durationMs.value !== undefined ? { durationMs: durationMs.value } : {}),
      ...(thresholdMs.value !== undefined ? { thresholdMs: thresholdMs.value } : {}),
      ...(attemptContext.value ? { attemptContext: attemptContext.value } : {}),
    },
  };
}

export function anomalySignature(input: AnomalyInput): string {
  const script = input.errorSignature === TEST_RUNNER_SIGNATURE ? testScriptIdentity(input.operation) : null;
  // A red test script is one identity however the seat spelled the command or filled `tool`.
  const source = script
    ? [input.category, `test-script:${script}`, "", input.errorSignature].join("\n")
    : [input.category, input.operation.toLowerCase(), input.tool?.toLowerCase() ?? "", input.errorSignature].join("\n");
  return `anomaly:v1:${createHash("sha256").update(source).digest("hex")}`;
}

/**
 * 2026-09-21 · **宿主自己看见的**工具面缺口（`engine/tool-contract.ts` 的 init 对账）→ 同一条立案通道。
 * 证据是 CLI 的 init 帧本身（机器事实，不是模型转述）⇒ 不过 T81 的模型语义闸，零模型调用。
 * 身份 = (CLI 版本, 缺失名)：同一版同一个名字跨席位 / 跨重启只立一条；下一版还缺会再立一条（那是新事实：升级没修好）。
 */
export function prepareToolContractGapBug(gap: { cliVersion: string; tool: string; projectId: string | null; turnId: string | null }): PreparedAnomalyBug {
  const input: AnomalyInput = {
    category: "call",
    evidence: "unexpected_failure",
    operation: "claude cli init tool surface",
    tool: gap.tool,
    errorSignature: `cli_tool_missing:${gap.cliVersion}:${gap.tool}`,
    summary: `Claude Code ${gap.cliVersion} 的 init.tools 里没有 ${gap.tool} —— 宿主按名字依赖它（提示词点名 / 看门狗分类 / 人等卡）`,
    state: "degraded",
  };
  const title = checkQueueTitle(`[自动发现·调用异常] CLI ${gap.cliVersion} 工具面缺 ${gap.tool}`);
  const detail = checkQueueDetails([
    "由宿主 init 工具面对账（engine/tool-contract.ts）自动归档；证据是 CLI init 帧，未经模型。",
    `category: ${input.category}`,
    `operation: ${input.operation}`,
    `tool: ${gap.tool}`,
    `errorSignature: ${input.errorSignature}`,
    `summary: ${input.summary}`,
    `cliVersion: ${gap.cliVersion}`,
    ...(gap.projectId ? [`observedInProject: ${gap.projectId}`] : []),
    ...(gap.turnId ? [`observedInTurn: ${gap.turnId}`] : []),
    "",
    "处理指引：先查上游 changelog 这个名字是被摘除 / 改名 / 挪到延迟加载；再 grep 宿主里所有按这个名字写的地方",
    "（系统提示、skills、cli-session 的分类、tool-contract.ts 的期望表）逐处对齐；若是宿主期望表写错了，改期望表。",
  ].join("\n"));
  if (!title.ok) throw new Error(`anomaly queue field rejected: ${title.message}`);
  if (!detail.ok) throw new Error(`anomaly queue field rejected: ${detail.message}`);
  return { anomalyKey: anomalySignature(input), title: title.value, detail: detail.value, input };
}

export function prepareAnomalyBug(input: AnomalyInput, context: AnomalyContext): PreparedAnomalyBug {
  // 宿主从活 turn / Auto-Run 状态取到的归属优先；模型字段只补宿主当前取不到的 pass 等上下文。
  const phase = context.phase;
  const pass = context.pass ?? input.pass;
  const itemId = context.itemId;
  const categoryLabel = input.category === "call" ? "调用异常" : input.category === "runtime" ? "运行异常" : "性能异常";
  const summaryLead = input.summary.length > 64 ? `${input.summary.slice(0, 63)}…` : input.summary;
  const rawTitle = `[自动发现·${categoryLabel}] ${input.operation}: ${summaryLead}`;
  const lines = [
    "由主项目 file-main-anomaly skill 在异常发生轮自动归档。",
    `category: ${input.category}`,
    `evidence: ${input.evidence}`,
    `operation: ${input.operation}`,
    ...(input.tool ? [`tool: ${input.tool}`] : []),
    `errorSignature: ${input.errorSignature}`,
    `summary: ${input.summary}`,
    `state: ${input.state}`,
    `projectId: ${context.projectId}`,
    `turnId: ${context.turnId}`,
    `seat: ${context.seat}`,
    ...(itemId ? [`itemId: ${itemId}`] : []),
    ...(phase ? [`phase: ${phase}`] : []),
    ...(pass !== undefined ? [`pass: ${pass}`] : []),
    ...(input.durationMs !== undefined ? [`durationMs: ${input.durationMs}`] : []),
    ...(input.thresholdMs !== undefined ? [`thresholdMs: ${input.thresholdMs}`] : []),
    ...(context.triage
      ? [
          `triageVerdict: ${context.triage.verdict}`,
          `triageStatus: ${context.triage.status}`,
          `triageModel: ${context.triage.model}`,
          `triageEffort: ${context.triage.effort}`,
          `triageReason: ${context.triage.reason}`,
        ]
      : []),
  ];
  const title = checkQueueTitle(rawTitle);
  const detail = checkQueueDetails(lines.join("\n"));
  if (!title.ok) throw new Error(`anomaly queue field rejected: ${title.message}`);
  if (!detail.ok) throw new Error(`anomaly queue field rejected: ${detail.message}`);
  return { anomalyKey: anomalySignature(input), title: title.value, detail: detail.value, input };
}
