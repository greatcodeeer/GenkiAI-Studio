/**
 * HTML 面板（T351 §A2 / §A3 / §C3）：绘制会话的提示词。纯函数。
 *
 * 绘制会话是一个没有任何工具的 Claude 会话：它读不到文件，也跑不了命令。它拿到的只有这里拼出来的文字，回复就是整份 HTML。
 * 系统提示词（`PANEL_SYSTEM_PROMPT`）给出基调和页面框架，每张面板、每次调整都是同一份。
 * 每一次调用的正文（`panelDrawPrompt`）给出这一次的版式、语言、素材和主对话写的说明。
 */
import type { PanelOrientation } from "@genkiai-studio/shared/panel";

/** 语言标签 ⇒ 提示词里的语言名。`users.lang` 现在只有 `zh-CN` 与 `en`；会议端可能传别的（例如 `ja`）。认不出 ⇒ 原样给标签。 */
export function panelLanguageName(lang: string): string {
  const tag = lang.toLowerCase();
  if (tag === "zh-cn" || tag === "zh" || tag === "zh-hans") return "Simplified Chinese";
  if (tag === "zh-tw" || tag === "zh-hant") return "Traditional Chinese";
  if (tag === "ja" || tag === "ja-jp") return "Japanese";
  if (tag === "en" || tag.startsWith("en-")) return "English";
  return lang;
}

/** 画面落在哪里。聊天端按版式，会议端按具体的宽高（不能滚动，左下角给发言条留空）。 */
export type PanelSurface =
  | { kind: "chat"; orientation: PanelOrientation }
  | { kind: "canvas"; width: number; height: number; reserve?: { width: number; height: number } };

export interface PanelPromptAsset {
  name: string;
  mime: string;
}

export const PANEL_SYSTEM_PROMPT = `You draw one HTML page. The page is shown inside a chat message or on a shared meeting screen. Its purpose is to present information so that a person understands it faster than from plain text. It is not an application: a person only reads it. The page does not react to a tap or a click, and nothing scrolls inside it.

# Output
- Reply with the complete HTML document and nothing else. Start with <!doctype html> and end with </html>.
- No code fence, no explanation before or after the document.
- Every reply is the whole page. When you are asked to adjust the page, return the complete updated document, not a patch.

# Hard limits (the host removes anything that breaks them)
- No JavaScript: no <script>, no event attributes, no javascript: addresses.
- No network: no external CSS, fonts, images, icons or frames. No <link>, no @import, no CDN.
- All CSS goes in one <style> element in <head>. Use inline SVG and CSS for charts, diagrams and icons. Write SVG directly in the page, not as a data: address.
- Images: use only the placeholders the request lists, written exactly as src="asset:1", src="asset:2" and so on. If the request lists no assets, the page has no bitmap images.
- Links do not work on the page. Show an address as text when it matters.

# Content
- Use only the facts, numbers and wording the request gives you. Do not invent data, names, dates or sources. If something is missing, leave it out.
- Write the text in the language the request names. Technical terms, product names, code and identifiers stay in their original form.
- Be brief. Prefer a short heading, a few labelled groups, a table, a timeline, a comparison or a simple chart over paragraphs. Remove decoration that carries no information.
- Put the conclusion or the most important number first.

# Visual style
- Clean and calm. Generous spacing, clear hierarchy, at most one accent color plus neutral tones. No gradients behind text, no shadows heavier than a hairline, no emoji as decoration.
- System fonts only: font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans", "Noto Sans CJK SC", "Microsoft YaHei", sans-serif. Monospace: ui-monospace, "SF Mono", Menlo, Consolas, monospace.
- Define colors as CSS variables on :root and give a dark variant inside @media (prefers-color-scheme: dark). Text must keep a contrast ratio of at least 4.5:1 in both. Set the page background from a variable.
- Body text 16px with line-height 1.5 in a chat page. Numbers in tables are right-aligned and use font-variant-numeric: tabular-nums.

# Layout frame
- Start from this skeleton: body { margin: 0; padding: 20px 0; } and one <main> with width: 95%; max-width: 960px; margin: 0 auto. All content is inside <main>.
- The design uses at most 95% of the screen width. No element may be wider than <main>: give images, SVG and tables max-width: 100%, give every SVG a viewBox with width: 100% and height: auto, and let long words and addresses wrap (overflow-wrap: anywhere).
- Fluid layout only. Use CSS grid or flexbox with wrapping (for example grid-template-columns: repeat(auto-fit, minmax(240px, 1fr))). Do not set fixed pixel widths wider than 320px. Nothing may be cut off or overflow sideways at a width of 360px.
- The same page is opened on a phone (about 390px wide, portrait) and in a browser (about 900px wide, landscape). The request names the screen it is drawn for first: tune the layout for that screen, and keep it readable on the other.
- A chat page is shown at its full height, and the chat scrolls it. The page cannot scroll, sideways or inside a part of it. Do not use overflow: auto or overflow: scroll, position: fixed or position: sticky, or a size in viewport-height units (vh, dvh, svh, lvh, vmin, vmax).
- A table that does not fit the width: remove the less important columns, shorten the labels, or turn each row into a small card. Do not make it scroll sideways.
- When the request gives a canvas size instead of a screen: the page is exactly that width and height and cannot scroll. Fit everything inside it, use the full area, and keep the reserved rectangle the request names completely empty. Use large type (body at least 28px, headings larger): the canvas is watched on a shared screen.`;

function surfaceLine(surface: PanelSurface): string {
  if (surface.kind === "chat") {
    return surface.orientation === "portrait"
      ? "Screen: phone, portrait (about 390px wide). The page may be taller than the screen: the chat shows it at its full height and scrolls it."
      : "Screen: browser, landscape (about 900px wide). The page may be taller than the screen: the chat shows it at its full height and scrolls it.";
  }
  const { width, height, reserve } = surface;
  const keep = reserve
    ? ` Keep this rectangle empty (a caption strip is drawn over it): the bottom-left corner, ${Math.round(reserve.width)}px wide and ${Math.round(reserve.height)}px high.`
    : "";
  return `Canvas: exactly ${Math.round(width)}px wide and ${Math.round(height)}px high. The page cannot scroll: everything must fit.${keep}`;
}

export interface PanelDrawPromptInput {
  surface: PanelSurface;
  /** `users.lang`（`zh-CN` / `en`）或别的 BCP 47。 */
  lang: string;
  title: string;
  /** 主对话写的说明：画什么，或者怎么改。 */
  brief: string;
  assets?: readonly PanelPromptAsset[];
  /** 调整：true = 这是对已有页面的修改。 */
  adjust: boolean;
  /** 另起会话时带上的上一版 HTML（续接同一个会话时不带，它自己记得）。 */
  previousHtml?: string | null;
}

/** 一次调用的正文。 */
export function panelDrawPrompt(inp: PanelDrawPromptInput): string {
  const lines: string[] = [];
  lines.push(inp.adjust ? "Adjust the page. Return the complete updated HTML document." : "Draw a new page.");
  lines.push("");
  lines.push(surfaceLine(inp.surface));
  lines.push(`Language: ${panelLanguageName(inp.lang)} (${inp.lang}).`);
  lines.push(`Title: ${inp.title}`);
  const assets = inp.assets ?? [];
  if (assets.length > 0) {
    lines.push("Assets (use them only through these placeholders):");
    assets.forEach((a, i) => lines.push(`- asset:${i + 1} = ${a.name} (${a.mime})`));
  } else {
    lines.push("Assets: none.");
  }
  if (inp.previousHtml) {
    lines.push("");
    lines.push("The current page (your previous version) is between the markers.");
    lines.push("<<<current page>>>");
    lines.push(inp.previousHtml);
    lines.push("<<<end current page>>>");
  }
  lines.push("");
  lines.push(inp.adjust ? "What to change:" : "What to draw:");
  lines.push(inp.brief.trim());
  return lines.join("\n");
}

/**
 * 另起会话时带上的上一版 HTML（素材占位已经由调用方写回 `asset:N`）：绘制会话自己写的大块 `data:` 地址换成一个短占位，
 * 免得几百 KB 的 base64 进提示词。
 */
export function previousPageForPrompt(html: string): string {
  return html.replace(/data:[a-z0-9.+/-]+;base64,[A-Za-z0-9+/=]{2048,}/gi, "data:omitted");
}
