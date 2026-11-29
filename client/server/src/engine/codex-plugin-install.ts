/**
 * 2026-09-10 · Codex 插件安装的**宿主确认通道**（Ethan：治本，直改不进队列）。
 *
 * 起因（olaf369「黄果精选」实证）：Codex 席位调用内置工具 `request_plugin_install`
 * （curated 市场，如 `figma@openai-curated-remote`）时，Codex core 会经 app-server 向**客户端**发一条
 * `mcpServer/elicitation/request`（form 模式、空 schema），`_meta.codex_approval_kind === "tool_suggestion"`，
 * 并带 tool_id / tool_name / suggest_reason / remote_plugin_id / install_url 等字段。Codex 桌面端与 TUI 会为它
 * 弹一张确认卡；Studio 从前对所有 elicitation 一律回 `cancel`，于是工具回执恒为
 * `user_confirmed:false / completed:false`，席位便告诉用户「专用安装卡没出现、需要平台修复」。
 *
 * 协议（本机 `codex app-server generate-json-schema` + 真 app-server 实跑坐实，2026-09-10）：
 * - 回执 `{action: accept|decline|cancel, content?, _meta?}`；`user_confirmed = action===accept`；
 *   decline 且 `_meta.persist==="always"` ⇒ Codex 永久不再建议该工具。
 * - core **不自己装**：客户端要在确认后调 `plugin/install {pluginName, remoteMarketplaceName, installAttemptId}`。
 *   `pluginName` 对远程插件必须是 **remotePluginId**（`plugin_connector_…`），不是短名 —— 用短名后端回
 *   `404 Plugin not found`（真跑坐实）；短名 → id 经 `plugin/read` 取 `summary.remotePluginId`。
 * - 回执 `{authPolicy, appsNeedingAuth: [{id, name, installUrl?}]}`：ON_INSTALL 的连接器要人去 `installUrl`
 *   （chatgpt.com/apps/…）授权，授权在 OpenAI 侧完成 —— 租户机无头也走得通，链接发到聊天里让主人点。
 *
 * 这个模块只做**决策与编排**，零平台依赖：卡由注入的 `askLocal`（AskRegistry.registerLocal）弹，
 * app-server 调用由注入的 `rpc` 发，聊天留痕由注入的 `postNote` 落。三种席（引擎 / 对话 / cron）
 * 共用同一个实例。seat 标识提问席位，供 Hub 归页、计数和选择回复切段对象。
 */
import type { AskOption, AskRequest } from "@genkiai-studio/shared";
import { createLogger } from "../log.js";
import type { AskSeat } from "../internal-ask.js";

const log = createLogger("codex-plugin");

/** Codex core 在 elicitation `_meta` 里给的审批种类：只有这一种是插件/连接器安装建议。 */
export const TOOL_SUGGESTION_KIND = "tool_suggestion";
/** decline 时把它塞进回执 `_meta` ⇒ Codex 永久不再建议该工具（codex-rs/tools/src/request_plugin_install.rs）。 */
export const PLUGIN_INSTALL_PERSIST_KEY = "persist";
export const PLUGIN_INSTALL_PERSIST_ALWAYS = "always";

/** 卡上的三个按钮 —— 文案就是判据（`decisionOf` **精确**匹配 label，与 hub 的 ask.answer 原样回传相配）。 */
export const PLUGIN_INSTALL_OPTIONS: readonly AskOption[] = [
  { label: "Install", description: "安装到这台 Space（全部项目可用；仅 owner/admin）" },
  { label: "Not now", description: "这次不装；席位之后还可以再建议" },
  { label: "Never", description: "永久不再建议这个插件" },
];
export const PLUGIN_AUTH_OPTIONS: readonly AskOption[] = [
  { label: "Authorized", description: "已在链接页完成授权" },
  { label: "Skip", description: "先不授权（插件已装，需要时再授权）" },
];

export interface ToolSuggestion {
  toolType: string;
  suggestType: string;
  suggestReason: string;
  toolId: string;
  toolName: string;
  suggestionId: string | null;
  remotePluginId: string | null;
  appConnectorIds: string[];
  installUrl: string | null;
}

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v : null);

/** 从 `mcpServer/elicitation/request` 的 params 里认出插件安装建议；不是就 null（其余 elicitation 走老路）。 */
export function parseToolSuggestion(params: unknown): ToolSuggestion | null {
  if (!params || typeof params !== "object") return null;
  const p = params as Record<string, unknown>;
  const meta = p["_meta"];
  if (!meta || typeof meta !== "object") return null;
  const m = meta as Record<string, unknown>;
  if (m["codex_approval_kind"] !== TOOL_SUGGESTION_KIND) return null;
  const toolId = str(m["tool_id"]);
  if (!toolId) return null;
  const connectors = Array.isArray(m["app_connector_ids"]) ? (m["app_connector_ids"] as unknown[]).filter((x): x is string => typeof x === "string") : [];
  return {
    toolType: str(m["tool_type"]) ?? "plugin",
    suggestType: str(m["suggest_type"]) ?? "install",
    suggestReason: str(m["suggest_reason"]) ?? str(p["message"]) ?? "",
    toolId,
    toolName: str(m["tool_name"]) ?? toolId,
    suggestionId: str(m["suggestion_id"]),
    remotePluginId: str(m["remote_plugin_id"]),
    appConnectorIds: connectors,
    installUrl: str(m["install_url"]),
  };
}

/** `figma@openai-curated-remote` → { name: "figma", marketplace: "openai-curated-remote" }；没有 @ ⇒ marketplace null。 */
export function splitToolId(toolId: string): { name: string; marketplace: string | null } {
  const at = toolId.indexOf("@");
  if (at <= 0) return { name: toolId, marketplace: null };
  return { name: toolId.slice(0, at), marketplace: toolId.slice(at + 1) || null };
}

export type PluginDecision = "install" | "not_now" | "never" | "withdrawn";

/** 人的回答 → 决策。`EXPIRED:` 前缀 = 宿主撤回（AskRegistry 的唯一撤回口径），不是人的选择。
 *  按钮 label **精确**匹配（大小写不敏感）：ask 卡永远留有自由输入，"install later, not now" 这种句子
 *  按前缀会被判成安装 —— 安装是有副作用的动作，自由文本一律落到 not_now（AUDIT c0b3b7df nit）。 */
export function decisionOf(answer: string): PluginDecision {
  const a = answer.trim();
  if (!a || a.startsWith("EXPIRED:")) return "withdrawn";
  const label = a.toLowerCase();
  if (label === PLUGIN_INSTALL_OPTIONS[2]!.label.toLowerCase()) return "never";
  if (label === PLUGIN_INSTALL_OPTIONS[0]!.label.toLowerCase()) return "install";
  return "not_now";
}

/** 回给 app-server 的 elicitation 结果（`McpServerElicitationRequestResponse`）。 */
export interface ElicitationReply {
  action: "accept" | "decline" | "cancel";
  content: Record<string, never> | null;
  _meta: Record<string, unknown> | null;
}

export const ELICITATION_CANCEL: ElicitationReply = { action: "cancel", content: null, _meta: null };

export interface AppNeedingAuth {
  id: string;
  name: string;
  installUrl: string | null;
}

export interface PluginInstallOutcome {
  reply: ElicitationReply;
  decision: PluginDecision;
  /** plugin/install 是否真的发出并成功（decline 路径为 false）。 */
  installed: boolean;
  appsNeedingAuth: AppNeedingAuth[];
  /** 授权卡的结果（没有需要授权的 app ⇒ null）。 */
  authorized: "done" | "skipped" | "withdrawn" | null;
  error: string | null;
}

export interface PluginInstallRpc {
  request(method: string, params: unknown): Promise<unknown>;
}

export interface PluginInstallContext {
  projectId: string;
  seat: NonNullable<AskSeat>;
  threadId: string | null;
  /** **发起页**（AUDIT c0b3b7df #1）：这条 elicitation 所属那一轮的输出页 —— 引擎席 = 当轮 turnRoom（Auto-Run 轮 = 任务页）、
   *  对话席 = 本轮锚定页、cron 席 = 任务页。确认卡、授权链接、完成 / 失败留痕**全部**钉在这一页；
   *  从前卡按席位归页、留痕无条件走对话席页，授权卡说「在上面那条消息里点开链接」而链接在另一个标签页。
   *  null = 调用方说不出页（冒烟直构 / 老接线）⇒ 卡与留痕都回落各自的缺省归页。 */
  room: string | null;
  /** 2026-09-22 · 留痕是否**不**推进未读对勾（cron 席 = true：定时任务的一切产出都不打勾）。 */
  quietUnread?: boolean;
  suggestion: ToolSuggestion;
  rpc: PluginInstallRpc;
  /** 这张卡背后的会话还活着吗（AskRegistry 的孤儿回收器据此撤卡）。 */
  alive: () => boolean;
}

export interface AskLocalOpts {
  projectId: string;
  question: string;
  header?: string;
  options: AskOption[];
  multiSelect: boolean;
  adminOnly?: boolean;
  liveConsumer?: () => boolean;
  seat?: AskSeat;
  /** 显式归属页（registerLocal 的 room：hub 过 knownRoom 校验后钉在卡上）。 */
  room?: string;
}

export interface PluginInstallHostDeps {
  askLocal: (opts: AskLocalOpts) => { ask: AskRequest; answer: Promise<string> };
  /** 聊天留痕（GenkiAI 文本消息：markdown 渲染 ⇒ 授权链接在 web / iOS 都可点）。`room` = 发起页（缺省走对话席归页）。 */
  postNote: (projectId: string, text: string, room?: string, opts?: { quietUnread?: boolean }) => void;
  /** plugin/install 单次上限（远程拉包 + 后端登记，真跑 1.4s；默认 90s）。 */
  installTimeoutMs?: number;
}

const INSTALL_TIMEOUT_DEFAULT_MS = 90_000;
const HOST_OF = (url: string): string => {
  try {
    return new URL(url).host;
  } catch {
    return "?";
  }
};
/** 授权链接指向本机回环 ⇒ 无头 Space 上人点不开（回调落在租户机自己身上），要明说不支持。 */
export function isLoopbackUrl(url: string): boolean {
  try {
    const h = new URL(url).hostname;
    return h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]" || h === "0.0.0.0";
  } catch {
    return false;
  }
}

export class PluginRpcTimeoutError extends Error {
  constructor(what: string, ms: number) {
    super(`${what} timed out after ${Math.round(ms / 1000)}s`);
    this.name = "PluginRpcTimeoutError";
  }
}

/**
 * 包装层超时 —— 但**底层请求不会因此取消**（app-server 没有取消帧；AUDIT c0b3b7df #3）：超时后仍挂住底层 promise，
 * 迟到的结果交给 `onLate`（成功 / 失败各一条），让调用方把账对上（留痕 + WARN）；回执改不了，起码不骗人。
 */
function withTimeout<T>(p: Promise<T>, ms: number, what: string, onLate?: (r: { value: T } | { error: Error }) => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let timedOut = false;
    const t = setTimeout(() => {
      timedOut = true;
      reject(new PluginRpcTimeoutError(what, ms));
    }, ms);
    p.then(
      (v) => {
        if (timedOut) return onLate?.({ value: v });
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        const err = e instanceof Error ? e : new Error(String(e));
        if (timedOut) return onLate?.({ error: err });
        clearTimeout(t);
        reject(err);
      },
    );
  });
}

export class CodexPluginInstallHost {
  constructor(private deps: PluginInstallHostDeps) {}

  /** 整条流程：确认卡 → （Install）plugin/install → 授权链接 + 授权卡 → elicitation 回执。绝不抛：任何异常都折成 decline/cancel 回执。 */
  async run(ctx: PluginInstallContext): Promise<PluginInstallOutcome> {
    const { projectId, suggestion } = ctx;
    const room = ctx.room ?? undefined;
    const noteOpts = ctx.quietUnread ? { quietUnread: true } : undefined;
    const base = { projectId, seat: ctx.seat, room: ctx.room, toolId: suggestion.toolId, toolType: suggestion.toolType, threadId: ctx.threadId };
    log.info("codex plugin install requested", { ...base, reason: suggestion.suggestReason.slice(0, 200) });
    const { ask, answer } = this.deps.askLocal({
      projectId,
      header: "安装插件 · Install plugin",
      question: [
        `席位想安装 Codex 插件「${suggestion.toolName}」（${suggestion.toolId}）。`,
        suggestion.suggestReason ? `理由：${suggestion.suggestReason}` : "",
        "",
        "Install = 装到这台 Space（所有项目的 Codex 席位可用；需要授权的插件稍后会在聊天里给你一个授权链接）；Not now = 这次不装；Never = 永久不再建议。",
      ].filter((l, i, arr) => l !== "" || (i > 0 && arr[i - 1] !== "")).join("\n"),
      options: [...PLUGIN_INSTALL_OPTIONS],
      multiSelect: false,
      adminOnly: true,
      liveConsumer: ctx.alive,
      seat: ctx.seat,
      ...(room ? { room } : {}),
    });
    const decision = decisionOf(await answer);
    const outcome: PluginInstallOutcome = { reply: ELICITATION_CANCEL, decision, installed: false, appsNeedingAuth: [], authorized: null, error: null };
    if (decision === "withdrawn") {
      log.info("codex plugin install withdrawn", { ...base, askId: ask.id });
      return outcome;
    }
    if (decision === "never") {
      outcome.reply = { action: "decline", content: null, _meta: { [PLUGIN_INSTALL_PERSIST_KEY]: PLUGIN_INSTALL_PERSIST_ALWAYS } };
      this.deps.postNote(projectId, `已拒绝安装插件「${suggestion.toolName}」，并告诉 Codex 以后不要再建议它。`, room, noteOpts);
      log.info("codex plugin install declined", { ...base, askId: ask.id, persist: PLUGIN_INSTALL_PERSIST_ALWAYS });
      return outcome;
    }
    if (decision === "not_now") {
      outcome.reply = { action: "decline", content: null, _meta: null };
      log.info("codex plugin install declined", { ...base, askId: ask.id, persist: null });
      return outcome;
    }
    // Install ——先装、后答（core 在收到 accept 后刷新缓存校验 completed；反过来它看到的还是没装）
    if (!ctx.alive()) {
      log.warn("codex plugin install skipped: session gone before install", { ...base, askId: ask.id });
      return outcome;
    }
    const t0 = Date.now();
    let apps: AppNeedingAuth[] = [];
    try {
      if (suggestion.toolType === "plugin") {
        apps = await this.installPlugin(ctx, ask.id);
      } else {
        // connector：没有 plugin/install 这一步，授权页就是安装页
        apps = suggestion.installUrl ? [{ id: suggestion.toolId, name: suggestion.toolName, installUrl: suggestion.installUrl }] : [];
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      outcome.error = message;
      outcome.reply = { action: "decline", content: null, _meta: null };
      this.deps.postNote(projectId, `安装插件「${suggestion.toolName}」失败：${message.slice(0, 400)}`, room, noteOpts);
      log.warn("codex plugin install failed", { ...base, askId: ask.id, ms: Date.now() - t0, err: message.slice(0, 300), timedOut: err instanceof PluginRpcTimeoutError });
      return outcome;
    }
    outcome.installed = true;
    outcome.appsNeedingAuth = apps;
    log.info("codex plugin installed", { ...base, askId: ask.id, ms: Date.now() - t0, appsNeedingAuth: apps.map((a) => a.name) });
    if (apps.length > 0) outcome.authorized = await this.authorize(ctx, apps);
    const authNote = outcome.authorized === "done" ? "授权已完成" : outcome.authorized === "skipped" ? "授权已跳过，需要时再授权" : outcome.authorized === "withdrawn" ? "授权卡已撤回" : "无需授权";
    this.deps.postNote(projectId, `已安装插件「${suggestion.toolName}」（${suggestion.toolId}），${authNote}。`, room, noteOpts);
    outcome.reply = { action: "accept", content: {}, _meta: null };
    return outcome;
  }

  /** `plugin/install`：远程插件必须用 remotePluginId；缺则经 `plugin/read` 取。 */
  private async installPlugin(ctx: PluginInstallContext, installAttemptId: string): Promise<AppNeedingAuth[]> {
    const { suggestion, rpc } = ctx;
    const { name, marketplace } = splitToolId(suggestion.toolId);
    const timeout = this.deps.installTimeoutMs ?? INSTALL_TIMEOUT_DEFAULT_MS;
    let pluginName = suggestion.remotePluginId;
    if (!pluginName && marketplace) {
      const read = (await withTimeout(rpc.request("plugin/read", { pluginName: name, remoteMarketplaceName: marketplace }), timeout, "plugin/read")) as Record<string, unknown> | undefined;
      const summary = (read?.["plugin"] as Record<string, unknown> | undefined)?.["summary"] as Record<string, unknown> | undefined;
      pluginName = str(summary?.["remotePluginId"]) ?? null;
    }
    if (!pluginName) pluginName = name;
    const params = { pluginName, ...(marketplace ? { remoteMarketplaceName: marketplace } : {}), installAttemptId };
    // 超时只拒绝包装层，底层 plugin/install 仍在后端跑（AUDIT c0b3b7df #3）：迟到成功 ⇒ 补一条留痕 + WARN，
    // 让聊天里的账（「失败」）与实际状态（装上了）对得上；回执那时已经 decline 了，改不了，席位下次再建议时点 Install 会直接成功。
    const result = (await withTimeout(rpc.request("plugin/install", params), timeout, "plugin/install", (late) => this.reconcileLateInstall(ctx, late))) as
      | Record<string, unknown>
      | undefined;
    return CodexPluginInstallHost.appsOf(result);
  }

  private static appsOf(result: Record<string, unknown> | undefined): AppNeedingAuth[] {
    const raw = Array.isArray(result?.["appsNeedingAuth"]) ? (result!["appsNeedingAuth"] as unknown[]) : [];
    return raw
      .filter((a): a is Record<string, unknown> => !!a && typeof a === "object")
      .map((a) => ({ id: str(a["id"]) ?? "", name: str(a["name"]) ?? str(a["id"]) ?? "app", installUrl: str(a["installUrl"]) }))
      .filter((a) => a.id || a.installUrl);
  }

  /** 超时之后底层 plugin/install 才回：成功 ⇒ 留痕 + 授权链接（不再弹卡，会话多半已走远）+ WARN；失败 ⇒ 只记日志（账本来就是「失败」）。 */
  private reconcileLateInstall(ctx: PluginInstallContext, late: { value: unknown } | { error: Error }): void {
    const { projectId, suggestion } = ctx;
    const room = ctx.room ?? undefined;
    const noteOpts = ctx.quietUnread ? { quietUnread: true } : undefined;
    if ("error" in late) {
      log.warn("codex plugin install failed after timeout", { projectId, toolId: suggestion.toolId, err: late.error.message.slice(0, 300) });
      return;
    }
    const apps = CodexPluginInstallHost.appsOf(late.value as Record<string, unknown> | undefined);
    log.warn("codex plugin install completed after timeout", { projectId, seat: ctx.seat, room: ctx.room, toolId: suggestion.toolId, appsNeedingAuth: apps.map((a) => a.name) });
    const lines = [`插件「${suggestion.toolName}」（${suggestion.toolId}）在超时之后仍完成了安装 —— 上面那条「失败」作废；这次已按失败回执 Codex，席位下次再建议时点 Install 会直接成功。`];
    for (const app of apps) {
      if (!app.installUrl) lines.push(`- ${app.name}：需要授权，Codex 没有给出授权链接，请在 Codex 里手动完成。`);
      else if (isLoopbackUrl(app.installUrl)) lines.push(`- ${app.name}：授权回调指向这台机器自己的本地端口，无头 Space 暂不支持这种授权方式。`);
      else lines.push(`- 需要授权：[授权 ${app.name}](${app.installUrl})`);
    }
    this.deps.postNote(projectId, lines.join("\n"), room, noteOpts);
  }

  /** 授权：链接进聊天（markdown，可点）+ 一张「已授权 / 跳过」卡。回环链接明说不支持，不给死链。 */
  private async authorize(ctx: PluginInstallContext, apps: AppNeedingAuth[]): Promise<"done" | "skipped" | "withdrawn"> {
    const { projectId, suggestion } = ctx;
    const room = ctx.room ?? undefined;
    const noteOpts = ctx.quietUnread ? { quietUnread: true } : undefined;
    const lines: string[] = [`插件「${suggestion.toolName}」已装好，还需要你授权它连接的应用（请用这台 Space 登录 Codex 的那个 ChatGPT 账号打开）：`];
    let linkable = 0;
    for (const app of apps) {
      if (!app.installUrl) {
        lines.push(`- ${app.name}：Codex 没有给出授权链接，请在 Codex 里手动完成授权。`);
        continue;
      }
      if (isLoopbackUrl(app.installUrl)) {
        lines.push(`- ${app.name}：授权回调指向这台机器自己的本地端口，无头 Space 暂不支持这种授权方式。`);
        log.warn("codex plugin auth link is loopback; unsupported on headless Space", { projectId, toolId: suggestion.toolId, app: app.name });
        continue;
      }
      linkable += 1;
      lines.push(`- [授权 ${app.name}](${app.installUrl})`);
      log.info("codex plugin auth pending", { projectId, toolId: suggestion.toolId, app: app.name, host: HOST_OF(app.installUrl) });
    }
    // 链接与授权卡同页（卡的文案指着「上面那条消息」，两者不同页就是指空）
    this.deps.postNote(projectId, lines.join("\n"), room, noteOpts);
    if (linkable === 0) return "skipped";
    const { answer } = this.deps.askLocal({
      projectId,
      header: "插件授权 · Plugin authorization",
      question: `在上面那条消息里点开授权链接、按页面提示完成授权，然后回来点 Authorized；现在不方便就点 Skip。`,
      options: [...PLUGIN_AUTH_OPTIONS],
      multiSelect: false,
      adminOnly: true,
      liveConsumer: ctx.alive,
      seat: ctx.seat,
      ...(room ? { room } : {}),
    });
    const a = (await answer).trim();
    if (!a || a.startsWith("EXPIRED:")) {
      log.info("codex plugin auth withdrawn", { projectId, toolId: suggestion.toolId });
      return "withdrawn";
    }
    // 与 decisionOf 同一口径：精确匹配按钮 label，自由文本 = 没授权
    const done = a.toLowerCase() === PLUGIN_AUTH_OPTIONS[0]!.label.toLowerCase();
    log.info("codex plugin auth done", { projectId, toolId: suggestion.toolId, authorized: done });
    return done ? "done" : "skipped";
  }
}
