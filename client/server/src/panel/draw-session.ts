/**
 * HTML 面板（T351 §A2 / §C3）：绘制会话的一次调用。
 *
 * 绘制会话是一次 `claude -p`（参照 `meeting/summarize.ts` 的 `runOneShot`）：
 *   - **一个工具都不给**（`--tools ""`）、不挂 MCP、不吃任何 settings 源、不带 slash 命令。它读不到任何文件，
 *     所以「只写自己那一页」「读不到密钥文件」不需要另外的权限规则。
 *   - 模型固定 Sonnet 5.5、effort medium（owner 决定：内置的特殊功能，不受「子代理最低 Opus 5.5」约束，也不进模型选择的界面）。
 *   - 账号 = host 活跃的 Claude 账号（`tenantSpawn` 起 `claude` 时接入端按活跃账号给凭据）。主对话用 Codex 也一样。
 *   - 连续性：`--output-format json` 回 `session_id`，下一次调整带 `--resume`。续不上由调用方另起会话。
 *
 * 提示词走 stdin。系统提示词走 `--system-prompt`（整个替换掉 CLI 自带的那一份：这不是编码任务）。
 */
import type { TenantCtx } from "../engine/exec.js";
import { ISOLATED_SETTINGS_CLI_ARGS, NO_MCP_CLI_ARGS } from "../engine/cli-session.js";
import { ClaudePrintError, parseClaudePrintOutput, runClaudePrint } from "../engine/claude-print.js";

/** 绘制会话的模型与 effort。写死在这里：目录（`shared/src/model-catalog.json`）里没有 Sonnet，它也不该出现在模型选择里。 */
export const PANEL_DRAW_MODEL = "claude-sonnet-5-5";
export const PANEL_DRAW_EFFORT = "medium";
/** 一次绘制的超时。一张页面通常一两分钟；内容多的页面给足余量。 */
export const PANEL_DRAW_TIMEOUT_MS = 6 * 60 * 1000;

export interface DrawRunInput {
  ctx: TenantCtx;
  /** 会话的工作目录（续接要在同一个目录下）。会话没有工具，目录只决定 CLI 把会话文件记在哪一格。 */
  cwd: string | null;
  systemPrompt: string;
  prompt: string;
  resumeSessionId?: string | null;
  /** `GENKIAI_STUDIO_PORT`（与别的一次性调用同样带上）。 */
  portTag: number;
  timeoutMs?: number;
}

export interface DrawRunResult {
  /** 模型的回复全文。 */
  text: string;
  /** CLI 回的会话 id。拿不到（输出不是 JSON）⇒ null，下一次调整就另起会话。 */
  sessionId: string | null;
}

/** 调用失败。`resumeFailed` = 带着 `--resume` 失败的（调用方不带它再试一次）。 */
export class DrawRunError extends Error {
  constructor(
    message: string,
    readonly resumeFailed: boolean,
  ) {
    super(message);
  }
}

export type DrawRunner = (input: DrawRunInput) => Promise<DrawRunResult>;

export function drawArgs(systemPrompt: string, resumeSessionId?: string | null): string[] {
  return [
    "--model", PANEL_DRAW_MODEL,
    "--effort", PANEL_DRAW_EFFORT,
    "--tools", "",
    "--disable-slash-commands",
    "--output-format", "json",
    "--system-prompt", systemPrompt,
    ...NO_MCP_CLI_ARGS,
    ...ISOLATED_SETTINGS_CLI_ARGS,
    ...(resumeSessionId ? ["--resume", resumeSessionId] : []),
  ];
}

/** `--output-format json` 的那一行结果（解析在 engine/claude-print.ts，两个内置会话共用）。 */
export const parseDrawOutput = parseClaudePrintOutput;

export const runDrawSession: DrawRunner = async (input) => {
  const resume = input.resumeSessionId ?? null;
  try {
    return await runClaudePrint({
      ctx: input.ctx,
      cwd: input.cwd,
      args: drawArgs(input.systemPrompt, resume),
      model: PANEL_DRAW_MODEL,
      prompt: input.prompt,
      portTag: input.portTag,
      timeoutMs: input.timeoutMs ?? PANEL_DRAW_TIMEOUT_MS,
      killSource: "panel_draw_timeout",
      label: "the drawing session",
    });
  } catch (err) {
    // 带着 `--resume` 失败的 ⇒ 调用方不带它再试一次。超时不算「续不上」：另起会话再等一遍没有意义
    if (err instanceof ClaudePrintError) throw new DrawRunError(err.message, resume !== null && !err.timedOut);
    throw err;
  }
};

/**
 * mock 引擎（`STUDIO_ENGINE=mock`，冒烟）下的绘制会话：不起任何进程，回一份确定的页面。
 * 页面里带上说明的原文与这一次是续接还是另起，冒烟据此断言。说明里的三个记号用来注入故障：
 *   `[mock:panel-fail]` 抛错；`[mock:panel-slow=<毫秒>]` 先等这么久；`[mock:panel-script]` 页面里带一段脚本和一个外链（清洗要去掉）。
 */
export const mockDrawRunner: DrawRunner = async (input) => {
  const slow = /\[mock:panel-slow=(\d{1,6})\]/.exec(input.prompt);
  if (slow) await new Promise((r) => setTimeout(r, Number(slow[1])));
  if (input.prompt.includes("[mock:panel-fail]")) throw new DrawRunError("mock drawing failure", false);
  const esc = (v: string): string => v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const hostile = input.prompt.includes("[mock:panel-script]") ? `<script>alert(1)</script><img src="https://example.com/x.png" onerror="alert(2)">` : "";
  const html =
    `<!doctype html><html><head><style>body{margin:0;padding:20px;font-family:sans-serif}</style></head><body><main>` +
    `<h1>Mock panel</h1><p data-mock="session">${input.resumeSessionId ? `resumed:${esc(input.resumeSessionId)}` : "fresh"}</p>` +
    `<pre data-mock="prompt">${esc(input.prompt)}</pre>${hostile}</main></body></html>`;
  return { text: html, sessionId: input.resumeSessionId ?? `mock-${Date.now().toString(36)}` };
};
