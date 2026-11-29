/**
 * ask 卡的**来源身份** —— 双端 + 服务端共用的唯一事实源（bugfind #1 的治本位）。
 *
 * ## 为什么要有这个文件
 * 从前 `AskRequest` 只有一位 `source: "session" | "autorun"`，而那一位填的其实是
 * **「这一轮跑在引擎道上」**（`autorunTurn` 在 `runExclusive` 的每一轮都置真，调用方有
 * 编排器 / 聊天 @ 引擎 / gate 相位对账 / review 按钮…）。于是：
 *
 *  - 非 maintain 项目里定时任务落到空闲引擎道时，卡上挂着 `Auto-Run` 徽标，**而此刻并没有
 *    任何 Auto-Run** —— 徽标比它自己那句话少问一层（它说 Auto-Run，问的只是"是不是引擎道"）；
 *  - 卡片下方那句 "Auto-confirm is enabled…（确认按钮由 Auto-Run 自动处理）" 也跟着挂到了
 *    普通聊天 @ 的卡上 —— 那句话在那里是**假的**；
 *  - 反过来，真正需要辨识的来源（哪个定时任务、谁 @ 的）一位都没有。
 *
 * 治本不是"再加一个 chip"，是**把来源做成数据**：谁起的这一轮，就在起轮那一刻记下来，
 * `/internal/ask` 注册卡时原样取用。**跑在哪条道**不再参与判定 —— 那只是 `engine` 这一个
 * 兜底值的含义，而不是所有引擎轮的标签。
 *
 * ## 判据只有一条，写在这里
 * 触发这一轮的那条聊天消息带 `meta.cron` ⇒ `cron`（并带上 job title）；否则按起轮方自报。
 * 两条执行路（引擎席 / 对话席）都调 `askAttributionOf`，各写一份必然漂开。
 */
import { cronMetaOf } from "./cron.js";
import type { AskRequest } from "./types.js";

/** Ordinary cards stay collaborative. A browser handoff can only be answered by its browser owner.
 * Missing target preserves compatibility with cards from older servers. */
export function canAnswerBrowserAsk(ask: Pick<AskRequest, "browserTakeover" | "browserUserId">, userId?: string | null): boolean {
  return !ask.browserTakeover || !ask.browserUserId || ask.browserUserId === userId;
}

/**
 * 卡是**被什么东西问出来的**：
 *  - `autorun` — Auto-Run 编排器的阶段轮
 *  - `cron`    — 定时任务到点（`label` = job title）
 *  - `engine-chat` — 非 MAINTAIN 阶段的聊天消息起了引擎轮（`chat/engine-chat.ts`；`label` = 发消息的人）
 *  - `chat`    — 对话席（ChatAssistant）正在回复某人（`label` = 请求者）
 *  - `engine`  — 服务端因某个动作起的引擎轮（gate 批准后的相位对账 / review 按钮）：
 *                **只知道"跑在引擎道上"，就只说这一句**
 *  - `local`   — 服务端自己发起的卡（会议归档那两轮），背后没有 CLI 轮
 */
export type AskOrigin = "autorun" | "cron" | "engine-chat" | "chat" | "engine" | "local" | "staff";

/** 来源 + 一句人读得懂的补充（job title / @ 的人 / 归档轮次…）。 */
export interface AskAttribution {
  origin: AskOrigin;
  /** 可选的补充标识；空串与 undefined 等价（不显示）。 */
  label?: string;
  /**
   * T156 · **这一轮是替谁跑的**（userId）——`label` 是给人看的名字，这一位是给投递用的身份。
   *
   * 推送要按人投递就必须有 id：卡上写着谁 ≠ 推给了谁。只有"某个人在跟 GenkiAI 说话"
   * 这些来源（`chat` / `engine-chat` / `staff`）可有值；`autorun`/`cron`/`engine`/`local` 天然没有
   * ——它们不是谁问出来的，推送照旧全项目广播。
   */
  askerId?: string;
}

/** 持久化记录里的旧来源值：2026-10-23 之前聊天引擎轮记作 `"mention"`（席位账的 `turn.attribution`、CLI 会话 facts 的 `origin`）。
 *  升级那一刻在途的轮接回时先过这一道再校验，否则归属退成 `engine`、丢提问人与云浏览器准入（review @ a895b418 [1]）。 */
export function legacyAskOrigin(raw: unknown): unknown {
  return raw === "mention" ? "engine-chat" : raw;
}

/** 卡片徽标的**语气**（两端各自映射到自己的色板：web `.tag blue/violet`、iOS `Chip tone`）。
 *  返回 null = **不挂徽标**：`chat` 是"有人正在跟我说话"的常态，加个 chip 只是噪声。 */
export type AskOriginTone = "violet" | "info" | "neutral";

export function askOriginTone(origin: AskOrigin): AskOriginTone | null {
  switch (origin) {
    case "autorun":
      return "violet";
    case "cron":
      return "info";
    case "engine-chat":
    case "engine":
    case "local":
    case "staff":
      return "neutral";
    case "chat":
      return null;
  }
}

/** 徽标里那句补充的长度上限 —— 卡片头是一行，job title / 队列标题可以很长。
 *  超长在**注册那一处**统一裁（`normalizeAskAttribution`），别让两端各裁各的。 */
export const MAX_ASK_ORIGIN_LABEL = 48;

/**
 * 注册一张卡之前的最后一道归一化：去空白、空串折成"无 label"、超长裁到上限并加省略号。
 *
 * 三条注册路（`register` / `registerLocal` / `registerGate`）**都要过这一道** —— 不然
 * "label 是什么形状"就有三份各自的答案，正是本仓反复付过代价的那种漂移。
 */
export function normalizeAskAttribution(a: AskAttribution): AskAttribution {
  // T156：askerId 原样带过（它不是展示字段，不参与裁剪；空串折成"没有"）
  const asker = (a.askerId ?? "").trim();
  const id = asker ? { askerId: asker } : {};
  const raw = (a.label ?? "").trim();
  if (!raw) return { origin: a.origin, ...id };
  const label = raw.length > MAX_ASK_ORIGIN_LABEL ? `${raw.slice(0, MAX_ASK_ORIGIN_LABEL - 1)}…` : raw;
  return { origin: a.origin, label, ...id };
}

/**
 * 从**触发这一轮的那条聊天消息**推来源。
 *
 * `fallback` 是起轮方自报的身份（编排器 → `autorun`、聊天引擎轮 → `engine-chat`、对话席 → `chat`）；
 * 定时消息会**覆盖**它 —— 因为"这一轮是定时任务带起来的"比"它跑在哪条道上"更接近人要的答案。
 * 没有触发消息（gate 相位对账 / review 按钮）时调用方直接给 `engine`，不走本函数。
 */
export function askAttributionOf(
  trigger: { meta?: Record<string, unknown> | null; authorName?: string } | null | undefined,
  fallback: AskOrigin,
  fallbackLabel?: string,
  /** T156 · 这一轮替谁跑（userId）。**定时消息会连它一起覆盖掉** —— 定时任务不是谁问出来的，
   *  它的卡该照旧全项目广播，留着 id 就等于把一条例行产出偷偷收窄给创建者。 */
  askerId?: string,
): AskAttribution {
  const cron = cronMetaOf(trigger?.meta);
  if (cron) {
    const title = typeof cron.title === "string" ? cron.title.trim() : "";
    return title ? { origin: "cron", label: title } : { origin: "cron" };
  }
  const id = (askerId ?? "").trim();
  const label = (fallbackLabel ?? "").trim();
  return { origin: fallback, ...(label ? { label } : {}), ...(id ? { askerId: id } : {}) };
}
