/**
 * HTML 面板的两个入口（T351 §C3）：
 *   - 席位面：`genkiai-panel` → `POST /internal/panel/{draw,status}`。seat token 对会话键的归属由 http.ts 的 `admitInternal` 过完
 *     （internal-routes.ts：`/internal/panel/` · seat · bySessionKey）。这里再定：这一次调用落在哪间房、替谁画、画成什么版式。
 *   - 成员面：`GET /api/projects/:room/panel/:id/:version` 取页面的 HTML 文本。登录态与房间可见性由 http.ts 过完。
 *
 * 准入规则（`admitPanelCaller`，纯函数，冒烟直接验这张表）：
 *   - 只在**人发起的聊天轮**里可用：项目的对话席、引擎席（聊天里 @ 它的那一轮）、Assistant 的聊天轮。
 *     定时任务、Auto-Run、任务 Logs 的行内回复都不行：这些轮的输出在任务面，任务面不画 HTML 块。
 *   - 发起人 = 这一轮的单一发起人。一轮里有几个人的话 ⇒ 取房间里最近说话的人（只用来定语言和版式，不涉及权限）。
 *   - 语言 = 发起人的语言设置。版式 = 发起人在这间房最近一条消息来自哪个端：手机 ⇒ 竖屏，其余 ⇒ 横屏。
 *   - 演示账号不能用（绘制会话花的钱不在演示预算里）。
 */
import type { ServerResponse } from "node:http";
import { PANEL_ASSETS_MAX, isPanelId, isPanelVersion, panelOrientationFor } from "@genkiai-studio/shared/panel";
import { PANEL_CSP } from "./html.js";
import type { PanelManager } from "./manager.js";

type Body = Record<string, unknown> | null;

export interface PanelPerson {
  id: string;
  name: string;
  lang: string;
  demo: boolean;
}

/** http.ts 交进来的事实。每一项都是现查的，不缓存。 */
export interface PanelAdmitFacts {
  projectExists(projectId: string): boolean;
  /** 项目席：这把 turnKey 指的那一轮。不是人发起的聊天轮（定时 / Auto-Run / 轮已结束 / key 不对）⇒ null。 */
  projectTurn(projectId: string, turnKey: string): { seat: "chat" | "engine"; taskPage: boolean; principalId: string | null } | null;
  /** 项目里最近说话的人。 */
  actingHuman(projectId: string): { id: string } | null;
  /** Assistant 席：seatKey 对不上 ⇒ "stale_seat"；没有活的聊天轮 ⇒ "no_live_turn"。 */
  staffTurn(staffId: string, seatKey: string): { taskPage: boolean; askerId: string | null; ownerId: string | null } | "stale_seat" | "no_live_turn";
  person(userId: string): PanelPerson | null;
  /** 这个人在这间房最近一条消息来自哪个端（`web` / `ios` / `android`）；不知道 ⇒ null。 */
  lastPlatform(room: string, userId: string): string | null;
}

export type PanelCaller =
  | { ok: true; room: string; by: PanelPerson | null; lang: string; platform: string | null }
  | { ok: false; status: number; code: string; message: string };

const NO_LIVE_TURN = "genkiai-panel works only inside a chat turn a person started. This turn has ended, or it is a scheduled task or an Auto-Run item.";
const TASK_PAGE = "HTML panels are shown in the main chat only. This turn writes to the task Logs, where a panel cannot be shown. Answer in text.";

const refuse = (status: number, code: string, message: string): PanelCaller => ({ ok: false, status, code, message });

export function admitPanelCaller(facts: PanelAdmitFacts, body: Body): PanelCaller {
  const sessionKey = typeof body?.["sessionKey"] === "string" ? (body["sessionKey"] as string) : "";
  let room: string;
  let personId: string | null;
  if (sessionKey.startsWith("staff:")) {
    const staffId = sessionKey.slice("staff:".length).replace(/:query$/, "");
    const seatKey = typeof body?.["seatKey"] === "string" ? (body["seatKey"] as string) : "";
    const turn = facts.staffTurn(staffId, seatKey);
    if (turn === "stale_seat") return refuse(403, "stale_seat", "staff seat key mismatch: run genkiai-panel from inside the Assistant's own turn");
    if (turn === "no_live_turn") return refuse(409, "no_live_turn", NO_LIVE_TURN);
    if (turn.taskPage) return refuse(409, "panel_main_chat_only", TASK_PAGE);
    room = `staff:${staffId}`;
    personId = turn.askerId ?? turn.ownerId;
  } else if (sessionKey.startsWith("studio:")) {
    const projectId = sessionKey.slice("studio:".length);
    if (!projectId || !facts.projectExists(projectId)) return refuse(404, "no_project", "Project does not exist");
    const turnKey = typeof body?.["turnKey"] === "string" ? (body["turnKey"] as string) : "";
    const turn = turnKey ? facts.projectTurn(projectId, turnKey) : null;
    if (!turn) return refuse(409, "no_live_turn", NO_LIVE_TURN);
    if (turn.taskPage) return refuse(409, "panel_main_chat_only", TASK_PAGE);
    room = projectId;
    personId = turn.principalId ?? facts.actingHuman(projectId)?.id ?? null;
  } else {
    return refuse(400, "bad_session", "genkiai-panel needs a staff:<id> or studio:<project> session key (run it inside a seat)");
  }
  const by = personId ? facts.person(personId) : null;
  if (by?.demo) return refuse(403, "demo_refused", "HTML panels aren't available in the demo account.");
  const platform = by ? facts.lastPlatform(room, by.id) : null;
  return { ok: true, room, by, lang: by?.lang || "en", platform };
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(payload), "cache-control": "no-store" });
  res.end(payload);
}

/** 一条素材路径的上限（再长就不是路径了）。 */
const ASSET_PATH_MAX_CHARS = 1024;

/**
 * `--asset` 的值：字符串数组，去空、去重。不是数组 ⇒ 空。
 * 条数先判再整理（review#60：请求体上限是 2 MB，装得下几万个名字，逐个去重是平方级的，会把整台 Studio 的事件循环堵十几秒）：
 * 超过一张面板的素材上限 ⇒ null，调用方当场拒。去重用 Set。
 */
export function assetPaths(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return [];
  if (raw.length > PANEL_ASSETS_MAX) return null;
  const out = new Set<string>();
  for (const v of raw) {
    if (typeof v !== "string") continue;
    const p = v.trim();
    if (!p) continue;
    if (p.length > ASSET_PATH_MAX_CHARS) return null;
    out.add(p);
  }
  return [...out];
}

/** 席位面：`draw` / `status`。 */
export async function handlePanelInternal(panels: PanelManager, facts: PanelAdmitFacts, res: ServerResponse, verb: string, body: Body): Promise<void> {
  if (verb !== "draw" && verb !== "status") return send(res, 404, { code: "no_such_endpoint", message: `unknown panel verb: ${verb}` });
  const caller = admitPanelCaller(facts, body);
  if (!caller.ok) return send(res, caller.status, { code: caller.code, message: caller.message });
  if (verb === "status") {
    const id = body?.["id"];
    if (!isPanelId(id)) return send(res, 400, { code: "panel_bad_id", message: "status needs --id <panel id>." });
    const status = await panels.status(caller.room, id);
    if (!status) return send(res, 404, { code: "panel_not_found", message: `Panel ${id} does not exist in this room.` });
    return send(res, 200, status);
  }
  const id = body?.["id"];
  const assets = assetPaths(body?.["assets"]);
  if (assets === null) return send(res, 400, { code: "panel_too_many_assets", message: `A panel holds at most ${PANEL_ASSETS_MAX} image assets, each named by a path of at most ${ASSET_PATH_MAX_CHARS} characters.` });
  const ack = await panels.draw({
    room: caller.room,
    // id 与标题在进一步处理之前先截到合理的长度（面板 id 是 15 个字符；标题本来就会收成 80 个字以内）
    id: typeof id === "string" && id ? id.slice(0, 64) : null,
    brief: typeof body?.["brief"] === "string" ? (body["brief"] as string) : "",
    title: typeof body?.["title"] === "string" ? (body["title"] as string).slice(0, 400) : null,
    surface: { kind: "chat", orientation: panelOrientationFor(caller.platform) },
    lang: caller.lang,
    by: caller.by?.id ?? null,
    assets,
    chatBlock: true,
  });
  if (!ack.ok) return send(res, ack.status, { code: ack.code, message: ack.message });
  return send(res, 200, { id: ack.id, version: ack.version, state: ack.state, queued: ack.queued });
}

/**
 * 成员面：取一个版本的页面。回的是**文本**（`text/plain`），不是能直接打开的网页：
 * 客户端把它放进隔离的容器（web 的 `iframe sandbox=""`、iOS 关掉 JavaScript 的 `WKWebView`）。
 * 有人把这个地址直接贴进浏览器，看到的是源码，页面不会以 Studio 的源渲染。响应头再带一份 CSP，两层都拦。
 */
export async function handlePanelPage(panels: PanelManager, res: ServerResponse, room: string, id: string, versionRaw: string): Promise<void> {
  const version = /^[1-9][0-9]{0,3}$/.test(versionRaw) ? Number(versionRaw) : NaN;
  if (!isPanelId(id) || !isPanelVersion(version)) return send(res, 404, { code: "panel_not_found", message: "No such panel page." });
  const html = await panels.readPage(room, id, version);
  if (html === null) return send(res, 404, { code: "panel_not_found", message: "No such panel page." });
  const payload = Buffer.from(html, "utf-8");
  res.writeHead(200, {
    "content-type": "text/plain; charset=utf-8",
    "content-length": payload.byteLength,
    "x-content-type-options": "nosniff",
    "content-security-policy": `sandbox; ${PANEL_CSP}`,
    // 一个版本的文件写下后不再改：可以放心缓存（私有，带登录态）
    "cache-control": "private, max-age=86400, immutable",
  });
  res.end(payload);
}
