/**
 * 聊天里的 HTML 面板（T351 · research/html-render-and-teams-join-plan-2026-11-16.md §A / §C3）的**纯逻辑事实源**。
 * 零 import。服务端、web、冒烟共用这一份。iOS 有一份同义的 Swift（`PanelRules.swift`），两边的判据要一起改。
 *
 * 一张页面叫「面板」。面板 id 也就是绘制会话的 id：主对话拿它调整同一张页面。
 * 聊天里的块是一条消息，`meta.panel` 是这里的 `PanelMeta`。同一条消息从 `drawing` 原地变成 `ready` 或 `failed`。
 * 调整一张已有的面板时，host 在聊天的新位置另发一条消息（新的 `version`），旧消息留着旧版本。
 */

export type PanelState = "drawing" | "ready" | "failed";
/** 聊天端的版式：手机竖屏、web 横屏。会议端不用版式，它传具体的宽和高。 */
export type PanelOrientation = "portrait" | "landscape";

export interface PanelMeta {
  id: string;
  /** 这条消息呈现的版本，从 1 起。 */
  version: number;
  state: PanelState;
  title: string;
  orientation: PanelOrientation;
  /** `failed` 时给人看的一句原因。 */
  error?: string;
}

/** `hp_` + 12 位小写字母或数字。 */
export const PANEL_ID_RE = /^hp_[a-z0-9]{12}$/;
export const PANEL_TITLE_MAX_CHARS = 80;
/** 主对话给绘制会话的说明（brief）的上限。 */
export const PANEL_BRIEF_MAX_CHARS = 24_000;
/** 一次调用最多点名几张图片素材。 */
export const PANEL_ASSETS_MAX = 6;
/** 版本号的上限（防一张面板被无限调整，也让 URL 里的版本段有界）。 */
export const PANEL_VERSION_MAX = 500;

export function isPanelId(v: unknown): v is string {
  return typeof v === "string" && PANEL_ID_RE.test(v);
}

export function isPanelVersion(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= PANEL_VERSION_MAX;
}

/** 消息的 `meta.panel`。形状不对（老数据、手搓帧）⇒ null，调用方把这条当普通文字消息画。 */
export function panelMetaOf(meta: Record<string, unknown> | null | undefined): PanelMeta | null {
  const raw = meta?.["panel"];
  if (!raw || typeof raw !== "object") return null;
  const p = raw as Record<string, unknown>;
  if (!isPanelId(p["id"]) || !isPanelVersion(p["version"])) return null;
  const state = p["state"];
  if (state !== "drawing" && state !== "ready" && state !== "failed") return null;
  const orientation = p["orientation"] === "portrait" ? "portrait" : "landscape";
  const title = typeof p["title"] === "string" ? p["title"] : "";
  const error = typeof p["error"] === "string" && p["error"] ? p["error"] : undefined;
  return { id: p["id"], version: p["version"], state, title, orientation, ...(error ? { error } : {}) };
}

/** 一条连接的平台 ⇒ 这一端的版式。只有手机是竖屏。 */
export function panelOrientationFor(platform: string | null | undefined): PanelOrientation {
  return platform === "ios" || platform === "android" ? "portrait" : "landscape";
}

/** 标题栏上要不要有「按本屏重画」：页面已经画好，并且它的版式不是这一端的版式。 */
export function panelNeedsRedraw(panel: PanelMeta, platform: string | null | undefined): boolean {
  return panel.state === "ready" && panel.orientation !== panelOrientationFor(platform);
}

/** 标题收拾成一行、不超长。空的 ⇒ 给一个默认标题。 */
export function normalizePanelTitle(raw: unknown): string {
  const t = typeof raw === "string" ? raw.replace(/\s+/g, " ").trim() : "";
  if (!t) return "HTML panel";
  return t.length > PANEL_TITLE_MAX_CHARS ? `${t.slice(0, PANEL_TITLE_MAX_CHARS - 1)}…` : t;
}

/** 取页面的地址（登录态鉴权，回的是 HTML 文本，客户端自己放进隔离的容器）。 */
export function panelPagePath(room: string, id: string, version: number): string {
  return `/api/projects/${encodeURIComponent(room)}/panel/${encodeURIComponent(id)}/${version}`;
}

/** 消息正文：老客户端看到的就是这一行，下一轮的转写也靠它让主对话认出这张面板的 id。 */
export function panelMessageText(id: string, version: number, title: string): string {
  return `[HTML panel ${id} v${version}] ${title}`;
}
