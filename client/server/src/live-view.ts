/**
 * Live View — 每个 team 成员"自己的云端浏览器"的实时画面 + 接管操作
 * （2026-08-29，Meng 拍板：不走队列直改；勘察实证见当日 chat）。
 *
 * 形态：CloakBrowser 后端（headful Chrome on X11，`--fingerprint` 指纹分支）本来就按
 * fingerprint 一人一 Chrome。这里给每个 Studio 用户**服务端推导**一个稳定指纹
 * （`liveViewFingerprint(userId)` —— 客户端无法指定别人的指纹，这就是访问边界），
 * 经 CDP `Page.startScreencast` 把画面帧中继给浏览器客户端，反向注入
 * `Input.dispatch*` 事件 —— 即"像远程协助一样看 + 操作"。
 *
 * 上游协议与 skills/cloak-browser/cdp.mjs 同源（GET /json/version?fingerprint= 拿
 * webSocketDebuggerUrl；target 在 ws 断开后由后端保留，登录态天然延续）。
 * 每个 viewer 连接独立开一条上游 CDP ws（勘察已实证同指纹多连接共存）。同指纹的并发 viewer（iOS + web 同时开着接管卡）
 * **收敛到同一个 tab**：同指纹一本「当前 tab」登记（`LiveViewManager.currentByFp`，经 `ViewerIdentity.currentTarget / publishTarget`）
 * —— 最近一次被选定 / 换挂到的 target 为准：起流选 target 时先看登记（每指纹一把锁串行跑，`selectTarget`；选定即登记，不等 attach
 * 回包），任何一条连接换挂（跟 popup / skill open / 重找）都在换挂开始时登记，登记一变别的连接就跟过去（`followCurrent`，执行时再读
 * 登记，中间又换了就跟最新的）；换挂中途新 tab 没了（attach 失败）不留「有 target 没 session」的死态，清态重找。review #6–#9 四轮
 * 对抗验证逐一钉住的交错：两端同时起流、换挂窗口里加入、换挂中旧 tab 被关、第二次换挂排在队里、popup 秒关。
 *
 * 挂上的 tab 必须在前台：Chrome 对后台 tab 不出合成帧，screencast 只给起流那一两帧，`Input.dispatchMouseEvent`
 * 的 mouseWheel 排在合成器队列里永远不回（pointer 照常回）—— 这正是 2026-10-15 10:16 远程浏览器卡死的形状
 * （133 次 wheel cdp_timeout、每条连接只收到 2 帧、刷新重连也只拿 2 帧，直到 AI 开了新 tab）。viewer 挑 target 看的是
 * `Target.getTargets` 的「最后一个真实页」，列表顺序不稳定，多 tab 时可能挑中一个被别的 tab 盖住的页；本地 Chrome 实证
 * 后台 tab 的 wheel 全超时、帧为 0，`Page.bringToFront` 后立刻恢复。所以每次 attach（起流 / 换挂）都 `Page.bringToFront`。
 *
 * 下行帧流控：ack 制 —— 在途窗口 2 ~ 3 帧（`LIVEVIEW_WINDOW_*`；`FlowController` 按 ack 往返调窗口与画质档，拥塞退回 1 帧），
 * viewer 收到帧即回 {t:"ack"}（两端都不等渲染），排队的帧有界、满了丢最老的并在下一帧上标出丢了几帧（`FrameQueue`；上游 ack 照回，
 * 不憋死 Chrome 的 screencast 队列）。同指纹只有活跃的那条连接收帧（`deactivated` 之后到的帧只 ack 上游、不进队列）。
 *
 * 路径（3-5，E7 第一版）：容器在工作机上，帧的路是 容器 → 接入端（`cloak` 隧道）→ Studio → viewer —— 上游的 HTTP 与 CDP WebSocket
 * 都跑在 `CloakUpstream` 给的流上（cloak-upstream.ts），Studio 不自己连容器。viewer 直连工作机取帧是 §12 的后续项。
 *
 * 驾驶权互斥不在这层：AI 需要接管时用既有 ask 卡片阻塞自己的轮（ask 未答 = AI 停驶），
 * 用户操作完在卡片上点完成即交还 —— 复用 internal-ask，无新状态机。
 */
import { createHash, randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, WebSocket, type RawData } from "ws";
import type { User } from "@genkiai-studio/shared";
import { CB_BODY_MAX_BYTES } from "@genkiai-studio/shared/agent-protocol";
import { BROWSER_STATE_DEBOUNCE_MS, browserStateErrText, browserStateFailureOf, lastAgentBrowserActivity } from "./cloak-browser-state.js";
import { cloakBrowserPath, cloakWebSocket, cloakWsOpen, type CloakUpstream } from "./cloak-upstream.js";
import { createLogger, type Span } from "./log.js";
import { WarnFolder, warnFoldWindowMs, type FoldSummary } from "./warn-fold.js";
import { IDENT_UNSPECIFIED, parseClientIdentity, type ClientIdentity } from "./ws-identity.js";

/**
 * T316 ① · 这条 viewer 连接是谁 —— `liveview open / attached / closed`、`action failed`、`failures folded` 都带：连接 id、客户端自报的
 * platform / clientId（`/ws/liveview?clientId=…&platform=…`，与 Hub 同一套查询串；老客户端没带 ⇒ unspecified），以及同指纹此刻有几个 viewer（含自己）。
 * 10-15 10:16 远程浏览器卡死（133 次 wheel cdp_timeout、75 s 内 11 个 viewer 关闭）时行里只有 user / fp，读不出是不是 iOS + web 两端同时在看。
 */
export interface ViewerIdentity {
  connId: string;
  client: ClientIdentity;
  viewersOf: () => number;
  /** 同指纹的「当前 tab」登记：最近一次被选定 / 换挂到的 target（没有 ⇒ null）。起流 / 换挂 / 重找都先看它。 */
  currentTarget: () => string | null;
  /** 把 target 登记为同指纹的当前 tab；登记变了就让同指纹别的 viewer 跟过去（`LiveViewConn.followCurrent`）。 */
  publishTarget: (targetId: string) => void;
  /** 登记的 target 没了：登记等于它才清（别的 target 没了不动登记）。 */
  forgetTarget: (targetId: string) => void;
  /** 同指纹的「选 target」串行化：`task` 在这把锁里跑完（含选定即登记）才轮到下一条连接去选。 */
  selectTarget: <T>(task: () => Promise<T>) => Promise<T>;
  /** 2026-10-17 · 同指纹只有一个 viewer 收画面（Ethan：哪台设备活跃就推哪台，不全推）：这条连接要画面了（新开 / 有输入 / 点了「在这里看」）⇒ 它成为活跃的，别的连接停流。 */
  claimActive: () => void;
}

const log = createLogger("liveview");

const PATH = "/ws/liveview";

/**
 * **CDP 请求预算 —— 单一事实源**（T190，rubric R2）。
 *
 * 病灶：从前它是 `send()` 里 `setTimeout(..., 15_000)` 的一个匿名字面量 —— 全文件仅此一处，
 * 没有名字、没有导出，也**没有进过任何一条日志行**。于是 26 条超时 WARN 里读不出"等了几秒"，
 * 而在打印点另写一个 `timeoutMs: 15000` 只会造出第二处硬编码：改这里时那个数会悄悄漂开。
 * 行里的 `timeoutMs` 必须从这里取。
 *
 * `STUDIO_CDP_TIMEOUT_MS` 是**测试专用**覆写（冒烟把 15s 压到秒级，与 `STUDIO_READY_SLOW_MS`
 * 同一先例）；生产不设。每次调用都读 —— 冒烟要在同一进程里改预算。
 */
export function cdpTimeoutMs(): number {
  const v = Number(process.env["STUDIO_CDP_TIMEOUT_MS"]);
  return Number.isFinite(v) && v > 0 ? v : 15_000;
}

/** 失败分类 —— 折叠键的一格：不同类的失败各自成串，不许互相折叠。 */
export type CdpErrClass = "cdp_timeout" | "cdp_error" | "not_open" | "closed";

/**
 * CDP 请求失败的**结构化事实**（照 `engine/cli-session.ts` 把 `proc` 挂在 Error 上的先例）。
 * 本 item 的根因就是这里从前只有一句散文 —— **产生点把数字变成数据，捕获点才有格可打**。
 * `elapsedMs` 四条失败路都给：只给超时那一路补耗时，等于把"CDP 回了 error 帧但慢得离谱"
 * 这类问题继续留在盲区里。
 */
export interface CdpFailure {
  method: string;
  errClass: CdpErrClass;
  timeoutMs: number;
  elapsedMs: number;
  /** 这一条根本没发出去：被 `LateStateCalls` 的上限挡下了（按超时类报）。`limit` = 上限，`outstanding` = 当时占着名额的条数。 */
  refused?: "late_state_calls";
  limit?: number;
  outstanding?: number;
}

function cdpError(message: string, cdp: CdpFailure): Error {
  return Object.assign(new Error(message), { cdp });
}

/** 从捕获到的 err 里取回那份结构化事实（不是 `send()` 抛的 ⇒ 如实归 `other`，不编数字）。 */
export function cdpFactsOf(err: unknown): { errClass: string; timeoutMs?: number; elapsedMs?: number; refused?: string; limit?: number; outstanding?: number } {
  const f = (err as { cdp?: CdpFailure } | null)?.cdp;
  if (!f) return { errClass: "other" };
  return { errClass: f.errClass, timeoutMs: f.timeoutMs, elapsedMs: f.elapsedMs, ...(f.refused ? { refused: f.refused, limit: f.limit, outstanding: f.outstanding } : {}) };
}

/** 每用户稳定指纹：小写化的 id 片段保可读（后端进程表能对上人），4 位 sha1 保去碰撞。
 *  后端 seed 只收 [a-zA-Z0-9_-]（cloak sanitize 语义），这里的输出天然合规。 */
export function liveViewFingerprint(userId: string): string {
  const clean = userId.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 24);
  const h = createHash("sha1").update(userId).digest("hex").slice(0, 4);
  return `lv-${clean}-${h}`;
}

/**
 * Stage 2 · AI 按人指纹 —— 席位 prompt 的行为规范段，**对话席与引擎席共用这一份文本**（改用法/措辞只改这里，两席自动同步）。
 *
 * 名单只列**这一轮替谁跑的那一个人**（`principal`）：网关与浏览器态端点只放行他的指纹（browser-access.ts），列出别人只会让模型去撞 403。
 * `others` = 这段对话里出现的别的成员：他们的浏览器要本人在卡上点同意才开（同一份规则写给模型，免得它猜）。
 * `standing` = 引擎席的常驻段（系统提示，起流时定、跨轮不变）：不列任何人，只讲规则 —— 每一轮替谁跑由那一轮的 prompt 带。
 * 没有发起人、也没有别人可列、又不是常驻段 ⇒ 空串（不留死段落）。
 */
export function cloudBrowserPromptSection(
  principal: { id: string; name: string } | null,
  opts?: { others?: Array<{ id: string; name: string }>; standing?: boolean },
): string {
  const others = new Map<string, string>();
  for (const u of opts?.others ?? []) if (u.id !== principal?.id && !others.has(u.id)) others.set(u.id, u.name);
  if (!principal && others.size === 0 && !opts?.standing) return "";
  const row = (id: string, name: string): string => `- ${name} → \`--id ${liveViewFingerprint(id)}\`, \`browserUserId: ${id}\``;
  const open = principal
    ? `The host opens ONE of them to this turn — the browser of the person the turn runs for. Pass that fingerprint as the cloak-browser \`--id\`; their logins/cookies persist in their own browser, and they can watch or take over the very same screen live right inside the chat card:\n${row(principal.id, principal.name)}`
    : opts?.standing
      ? `The host opens ONE of them to each turn — the browser of the person that turn runs for (a chat turn: whoever sent the message; a queued task: its "Submitted by:" person). That turn's prompt names them with their cloak-browser \`--id\` and \`browserUserId\`; a turn that names no one has no personal browser open.`
      : `No personal browser is open to this turn by default.`;
  const closed = others.size
    ? `\nOther members' browsers are closed to this turn — the gateway refuses their \`--id\` until that member approves:\n${[...others].map(([id, name]) => row(id, name)).join("\n")}`
    : "";
  const consent = `To use another member's browser, first call \`ask_user\` with \`browserTakeover: true\` and THAT member's \`browserUserId\`: the host turns it into an approval card only they can answer. Approval covers this turn only; without it the gateway answers 403 — do not retry, work in the requester's browser or say what is missing.`;
  return `## Cloud browsers (Live View)
Each team member owns a personal remote browser on this host (a CloakBrowser fingerprint). ${open}${closed}
${consent}
For interactive work, use cloak-browser open/step with that exact --id. Keep the browser session open during a handoff; fetch/flow close their browser when they finish.
Studio preserves this user's cookies and localStorage when that same --id is closed and reopened. Do not export cookie values into chat or clear saved site data unless the user asks to log out or reset it. Expired site credentials can still require a new login.
When the user requests registration or login with a GenkiAI mailbox, follow any password instructions they give. Otherwise, handle the password yourself. For a new account, generate a unique random password and enter it on the service's registration page. Save the accepted password in the working directory's private, git-ignored \`KEYS.md\` under the service, mailbox address, and mailbox owner. For login, use only the entry for that owner, service, and address. Keep passwords out of chat, command output, and logs. Complete verification links and codes sent to the selected mailbox yourself.
Complete ordinary form controls yourself. If the site runs an automatic browser check, wait for the result and continue when it passes.
When the site asks for human verification, click the visible, enabled checkbox once if there is one. Wait briefly for the result and continue if verification passes. Request a handoff if you cannot click the checkbox, the click fails, verification does not pass, or the site presents an interactive challenge such as an image or audio CAPTCHA.
If human verification needs a handoff, name the control in the handoff card. If the site displays an accessible verification option, tell the user where to find it. Request a handoff for other steps that require the person, such as a personal authenticator, payment, or QR scan.
For that handoff, stop driving that browser and call \`ask_user\` with \`browserTakeover: true\` and THAT person's \`browserUserId\` from the mapping above, plus options like ["完成，交还给 AI", "取消任务"] — the card embeds the live browser view directly: the human watches AND operates it right there in the card (no separate browser panel). In shared rooms, use the person who requested this task, not automatically the room owner or the last speaker. Their answer hands control back to you; re-read the page state (screenshot/eval) before continuing, and never drive the browser while the card is unanswered. A cancellation or EXPIRED result is not approval; stop the task. Close the browser when the task is finished.

`;
}

/**
 * 引擎席 / 定时席没有逐轮重建的名册：常设提示只讲规矩（`standing`），这一轮开的是谁的浏览器由起轮方用这一行点名。
 * 没有发起人的轮不加这一行 —— 常设提示已经写明「没点名 = 没有个人浏览器」。
 */
export function cloudBrowserTurnLine(principal: { id: string; name: string }): string {
  return `[Cloud browser open to this turn: ${principal.name} → \`--id ${liveViewFingerprint(principal.id)}\`, \`browserUserId: ${principal.id}\`. Any other member's browser needs their approval card first.]\n\n`;
}

/**
 * audit#1 (critical) · /ws/liveview 握手闸 —— **只认显式 `?token=`，禁 cookie/relay 兜底**。
 * SameSite=Lax 的会话 cookie 是环境凭证：/preview/ 反代下的恶意预览页（与 Studio 同源）、
 * same-site 邻居子域页，开 WS 时浏览器都会自动带上；bearer token 攻击页拿不到。
 * Origin 必须在场且与 Host 同宿主：viewer 一定是浏览器页面（web studio / 原生 WebView 内
 * 的页面都发 Origin；sandbox iframe 的 "null" origin 在 parse 处淘汰）。对拍 Host 而非静态
 * 配置 —— 直连域、relay 子域（relay 把 Host 改写成公网形态、Origin 原样透传）、LAN IP 多
 * 宿主并存，Host 才是"这一发进来的那个 origin"的事实源。
 * token 的真伪校验仍在 auth 层（main.ts 拿返回的 token 查库）——这里只管携带方式与来源。
 */
export function liveViewHandshakeGate(
  req: Pick<IncomingMessage, "url" | "headers">,
): { ok: true; token: string } | { ok: false; reason: "no_token" | "no_origin" | "bad_origin" } {
  const token = new URL(req.url ?? "/", "http://x").searchParams.get("token");
  if (!token) return { ok: false, reason: "no_token" };
  const origin = req.headers.origin;
  if (typeof origin !== "string" || !origin) return { ok: false, reason: "no_origin" };
  let originHost: string;
  try {
    const o = new URL(origin);
    if (o.protocol !== "http:" && o.protocol !== "https:") return { ok: false, reason: "bad_origin" };
    originHost = o.host.toLowerCase();
  } catch {
    return { ok: false, reason: "bad_origin" };
  }
  const host = String(req.headers.host ?? "").split(",")[0]!.trim().toLowerCase();
  if (!host || originHost !== host) return { ok: false, reason: "bad_origin" };
  return { ok: true, token };
}

/** 控制键 → CDP dispatchKeyEvent 所需 VK code（可打印的单个 ASCII 字符走 `printableKeyOf`，其余文字走 insertText）。 */
const CONTROL_KEYS: Record<string, { vk: number; code: string }> = {
  Enter: { vk: 13, code: "Enter" },
  Backspace: { vk: 8, code: "Backspace" },
  Tab: { vk: 9, code: "Tab" },
  Escape: { vk: 27, code: "Escape" },
  Delete: { vk: 46, code: "Delete" },
  ArrowLeft: { vk: 37, code: "ArrowLeft" },
  ArrowRight: { vk: 39, code: "ArrowRight" },
  ArrowUp: { vk: 38, code: "ArrowUp" },
  ArrowDown: { vk: 40, code: "ArrowDown" },
  Home: { vk: 36, code: "Home" },
  End: { vk: 35, code: "End" },
  PageUp: { vk: 33, code: "PageUp" },
  PageDown: { vk: 34, code: "PageDown" },
};

/** 美式键盘上可打印 ASCII 的 code / VK（Shift 打出来的那些标 shift）。 */
const PUNCT_KEYS: Record<string, { code: string; vk: number; shift?: true }> = {
  " ": { code: "Space", vk: 32 },
  "-": { code: "Minus", vk: 189 }, _: { code: "Minus", vk: 189, shift: true },
  "=": { code: "Equal", vk: 187 }, "+": { code: "Equal", vk: 187, shift: true },
  "[": { code: "BracketLeft", vk: 219 }, "{": { code: "BracketLeft", vk: 219, shift: true },
  "]": { code: "BracketRight", vk: 221 }, "}": { code: "BracketRight", vk: 221, shift: true },
  "\\": { code: "Backslash", vk: 220 }, "|": { code: "Backslash", vk: 220, shift: true },
  ";": { code: "Semicolon", vk: 186 }, ":": { code: "Semicolon", vk: 186, shift: true },
  "'": { code: "Quote", vk: 222 }, '"': { code: "Quote", vk: 222, shift: true },
  ",": { code: "Comma", vk: 188 }, "<": { code: "Comma", vk: 188, shift: true },
  ".": { code: "Period", vk: 190 }, ">": { code: "Period", vk: 190, shift: true },
  "/": { code: "Slash", vk: 191 }, "?": { code: "Slash", vk: 191, shift: true },
  "`": { code: "Backquote", vk: 192 }, "~": { code: "Backquote", vk: 192, shift: true },
};
const SHIFTED_DIGITS = ")!@#$%^&*(";

/**
 * 一个可打印 ASCII 字符 ⇒ 真按键（`Input.dispatchKeyEvent` keyDown 带 text、再 keyUp：页面看到 keydown / keypress / input / keyup，
 * 与真人敲键盘同形）；不是单个可打印 ASCII（输入法、中日韩文字、多字粘贴）⇒ null，调用方走 `Input.insertText`。
 */
export function printableKeyOf(text: string): { key: string; code: string; vk: number; shift: boolean } | null {
  if (text.length !== 1) return null;
  const c = text;
  if (c >= "a" && c <= "z") return { key: c, code: `Key${c.toUpperCase()}`, vk: c.toUpperCase().charCodeAt(0), shift: false };
  if (c >= "A" && c <= "Z") return { key: c, code: `Key${c}`, vk: c.charCodeAt(0), shift: true };
  if (c >= "0" && c <= "9") return { key: c, code: `Digit${c}`, vk: c.charCodeAt(0), shift: false };
  const d = SHIFTED_DIGITS.indexOf(c);
  if (d >= 0) return { key: c, code: `Digit${d}`, vk: 48 + d, shift: true };
  const p = PUNCT_KEYS[c];
  return p ? { key: c, code: p.code, vk: p.vk, shift: p.shift === true } : null;
}

/** 真人输入（算「这台浏览器有人在用」）：指针、滚轮、按键、文字、导航。ack / claim / viewport 不算。 */
const HUMAN_INPUT_KINDS: ReadonlySet<string> = new Set(["pointer", "wheel", "key", "text", "nav", "navCmd"]);

type ViewerMsg =
  | { t: "ack" }
  | { t: "nav"; url: string }
  | { t: "viewport"; width: number; height: number; mobile: boolean; dpr?: number }
  | { t: "pointer"; type: "down" | "up" | "move"; x: number; y: number; button?: "left" | "middle" | "right"; clickCount?: number }
  // dx / dy 原样交给 CDP mouseWheel：正 dy = 向下滚，与 DOM WheelEvent 同号（两端客户端按此发）
  | { t: "wheel"; x: number; y: number; dx: number; dy: number }
  | { t: "key"; type: "down" | "up"; key: string }
  | { t: "text"; text: string }
  | { t: "navCmd"; cmd: "back" | "forward" | "reload" }
  // 2026-10-17 · 「在这里看」：这台设备要画面（另一台此刻在收）
  | { t: "claim" };

const num = (v: unknown, lo: number, hi: number): number => {
  const n = typeof v === "number" && Number.isFinite(v) ? v : 0;
  return Math.min(hi, Math.max(lo, n));
};

type TargetInfo = { targetId: string; type: string; url: string };
type NavHistory = { entries?: Array<{ id?: number; url?: string; title?: string }>; currentIndex?: number };
/** 导航历史可用性（Meng 2026-08-29：首页时后退置灰、无前进历史时前进置灰）——
 *  hello/state 帧随带，客户端据此 disable 工具条按钮。
 *  后退可用性要求身后存在**真实页**（http/https/file）：Chrome 新 tab 的历史 entry 0
 *  常是 about:blank，若按裸 index 判，刚开卡就"能后退"、按下去退进空白页
 *  （Meng 2026-08-29 build 204 验收局实测）—— 前导空白页不是后退目标。 */
/** 后退目标 = 身前**最近的真实页**（http/https/file）历史项的下标，无则 -1。
 *  置灰判据（navFlags）与真实跳转（navCmd back）**必须同源取自这一个函数**：audit#1
 *  2026-08-29 minor——从前置灰按"任意更早真实页"点亮、跳转却盲跳 `currentIndex-1`，
 *  历史形如 `[真实页, about:blank, 当前页]` 时按钮亮着、按下去却进空白页。 */
export const backTargetIndex = (nav: NavHistory | null): number => {
  const entries = nav?.entries ?? [];
  const idx = nav?.currentIndex ?? 0;
  for (let i = Math.min(idx, entries.length) - 1; i >= 0; i--) {
    if (/^(https?|file):/i.test(entries[i]?.url ?? "")) return i;
  }
  return -1;
};
export const navFlags = (nav: NavHistory | null): { canGoBack: boolean; canGoForward: boolean } => {
  const entries = nav?.entries ?? [];
  const idx = nav?.currentIndex ?? 0;
  return { canGoBack: backTargetIndex(nav) >= 0, canGoForward: idx < entries.length - 1 };
};
/** 一条 viewer 连接上，`LateStateCalls` 最多记这么多条请求。 */
export const LATE_STATE_CALLS_MAX = 8;
/** 浏览器态模块的这两种请求在浏览器里留下东西（一张隐藏存储页 / 一个 session）：回话迟到时该发什么把它收拾掉。 */
const LATE_STATE_CLEANUP: Record<string, (result: Record<string, unknown>) => { method: string; params: Record<string, unknown> } | null> = {
  "Target.createTarget": (r) => (typeof r["targetId"] === "string" ? { method: "Target.closeTarget", params: { targetId: r["targetId"] } } : null),
  "Target.attachToTarget": (r) => (typeof r["sessionId"] === "string" ? { method: "Target.detachFromTarget", params: { sessionId: r["sessionId"] } } : null),
};
/**
 * 浏览器态模块（browser-state.mjs）经一条 viewer 连接发的建隐藏页 / attach 请求，从发出到回话到达都记在这里。
 * 按这条连接的 CDP 超时拒掉之后回话才到的那几条：页或 session 可能已经在浏览器里了、那一趟存档早就收场 ⇒ 回话一到就收拾掉（`settle` 给出该发的命令）。
 * 条数有上限，上限管的是放行：在途的与迟到未回的合计到了上限，就不再发新的这两种请求（`admits`，调用方按超时拒掉那一次）。
 * 记下的一条都不丢，所以每一条迟到的回话都有人收拾；一直不回话的请求最多占住这么多条，连接断了随它一起没。
 */
export class LateStateCalls {
  private readonly open = new Map<number, { method: string; late: boolean }>();
  /** 这种方法的请求要不要管（建页 / attach）。 */
  static tracks(method: string): boolean {
    return Object.hasOwn(LATE_STATE_CLEANUP, method);
  }
  /** 此刻占着名额的条数（在途的加迟到未回的）。 */
  get outstanding(): number {
    return this.open.size;
  }
  /** 还能不能再发一条这样的请求。 */
  admits(): boolean {
    return this.open.size < LATE_STATE_CALLS_MAX;
  }
  /** 发出去了一条。 */
  sent(id: number, method: string): void {
    this.open.set(id, { method, late: false });
  }
  /** 这一条按超时拒掉了：它的回话从此归这里收拾。 */
  timedOut(id: number): void {
    const call = this.open.get(id);
    if (call) call.late = true;
  }
  /** 一条回话到了。不是迟到的那种（没记过，或者按时回的）⇒ undefined，照常交给等它的人；迟到的 ⇒ 回该发的收拾命令（回的是错误、或者没有可收拾的 ⇒ null）。 */
  settle(id: number, result: Record<string, unknown> | undefined): { method: string; params: Record<string, unknown> } | null | undefined {
    const call = this.open.get(id);
    if (!call) return undefined;
    this.open.delete(id);
    if (!call.late) return undefined;
    return result ? (LATE_STATE_CLEANUP[call.method]?.(result) ?? null) : null;
  }
}
/** viewer 值得看的 target：普通页面，跳过 Chrome 内部页。 */
const isViewablePage = (t: TargetInfo): boolean => t.type === "page" && !t.url.startsWith("chrome://") && !t.url.startsWith("devtools://") && !t.url.endsWith("#genkiai-browser-state");
/** 真实站点页（http/https/file）。attach 选择必须**优先真实页**：`Target.getTargets` 的
 *  顺序不稳定，而历史 viewer 兜底创建的 about:blank 空 tab 会永久留在浏览器里 ——
 *  按序取"最后一个 viewable"等于抽签（2026-08-29 实测同一流程两跑，抽中空页那次
 *  点击/刷新全部无声打进空白 tab，viewer 看到的也是空白帧）。 */
const isRealPage = (t: TargetInfo): boolean => isViewablePage(t) && /^(https?|file):/i.test(t.url);
/** attach 目标优选：真实页在场取最后一个真实页，否则退到空页，全空返回 null。 */
const pickAttachTarget = (targets: TargetInfo[]): TargetInfo | null => {
  const pages = targets.filter(isViewablePage);
  const real = pages.filter(isRealPage);
  return real.length ? real[real.length - 1]! : pages.length ? pages[pages.length - 1]! : null;
};

/** 在途之外最多排几帧（再多只是更旧的画面、更大的延迟：viewer 永远只该看到最新的）。 */
export const LIVEVIEW_QUEUED_FRAMES = 1;
/**
 * 在途窗口（2026-10-17，Ethan）：从前恒为一帧在途、viewer ack 了才放下一帧 —— 帧率上限 = 1 / 端到端 RTT，东京到 us-east-1 的 Space 约 150 ms
 * ⇒ 封在 5 fps，带宽再大也没用（10-15 ~ 10-17 的 close 行：有动作的会话送达 10.8 fps、丢 54%）。现在起步 / 下限 2 帧、上限 3 帧、在途字节
 * ≤ `LIVEVIEW_WINDOW_BYTES`，窗口大小由 `FlowController` 按 ack 往返调（拥塞时退回 1 帧，别在慢链路上堆延迟）。
 */
export const LIVEVIEW_WINDOW_MIN = 2;
export const LIVEVIEW_WINDOW_MAX = 3;
export const LIVEVIEW_WINDOW_BYTES = 1536 * 1024;

/** 下行的一帧：`w` / `h` = 远端 viewport 的 CSS px（客户端拿它做指针坐标映射）。 */
export interface LiveViewFrame {
  data: string;
  w: number;
  h: number;
}
/** 送出的一帧（编码交给连接：文本 JSON 或二进制帧）：`dropped` = 自上一帧送出以来丢了几帧（0 ⇒ 线上不带键）。 */
export interface OutboundFrame extends LiveViewFrame {
  dropped: number;
}
/** 一次 ack 的往返样本（`FlowController` 的输入）：从送出到 viewer 回 ack 的毫秒数、这一帧的字节数。 */
export interface AckSample {
  rttMs: number;
  bytes: number;
  at: number;
}

/**
 * 3-5 · 下行帧的**有界队列 + 在途窗口**（viewer 流控的唯一判据）：在途至多 `window` 帧且在途字节 ≤ `windowBytes`（在途为空时一帧总能发），
 * viewer 回 `ack` 销账一帧（先发先销）；装不进窗口的帧排队，排队至多 `max` 帧、正文合计至多 `maxBytes`（2-5 的 `CB_BODY_MAX_BYTES` 那一档）；
 * 超了**丢最老的**，下一帧带上 `dropped: <自上一帧送出以来丢了几帧>` 作标记（没丢就没有这个键）。送出的顺序永远是产生的顺序。
 * 每次销账给 `onAck` 一份往返样本 —— 窗口大小由外面的 `FlowController` 按它调（`setWindow`）。
 * 经接入端的这一跳让帧更可能扎堆到：队列有界 = 控制面的内存有界、viewer 的延迟有界。
 */
export class FrameQueue {
  private readonly inFlight: Array<{ bytes: number; sentAt: number }> = [];
  private inFlightBytes = 0;
  private readonly queued: LiveViewFrame[] = [];
  private queuedBytes = 0;
  /** 自上一帧送出以来丢掉的帧数（下一帧的标记）。 */
  private pendingDrops = 0;
  /** 本连接一共丢了几帧（close 行记账）。 */
  dropped = 0;
  /** 此刻允许的在途帧数（`setWindow` 调；[1, LIVEVIEW_WINDOW_MAX]）。 */
  window: number;
  private readonly windowBytes: number;
  private readonly now: () => number;
  private readonly onAck: (s: AckSample) => void;

  constructor(
    private readonly deliver: (frame: OutboundFrame) => void,
    private readonly max = LIVEVIEW_QUEUED_FRAMES,
    private readonly maxBytes = CB_BODY_MAX_BYTES,
    opts: { window?: number; windowBytes?: number; now?: () => number; onAck?: (s: AckSample) => void } = {},
  ) {
    this.window = Math.min(LIVEVIEW_WINDOW_MAX, Math.max(1, opts.window ?? LIVEVIEW_WINDOW_MIN));
    this.windowBytes = opts.windowBytes ?? LIVEVIEW_WINDOW_BYTES;
    this.now = opts.now ?? Date.now;
    this.onAck = opts.onAck ?? (() => {});
  }

  get inFlightCount(): number {
    return this.inFlight.length;
  }

  push(frame: LiveViewFrame): void {
    this.queued.push(frame);
    this.queuedBytes += frame.data.length;
    this.drain();
    while (this.queued.length > this.max || (this.queuedBytes > this.maxBytes && this.queued.length > 0)) {
      const old = this.queued.shift()!;
      this.queuedBytes -= old.data.length;
      this.pendingDrops++;
      this.dropped++;
    }
  }

  /** viewer 收到 / 画完了一帧：销最早在途的那一帧，窗口有空就把排着的送出去。 */
  ack(): void {
    const done = this.inFlight.shift();
    if (done) {
      this.inFlightBytes -= done.bytes;
      const at = this.now();
      this.onAck({ rttMs: at - done.sentAt, bytes: done.bytes, at });
    }
    this.drain();
  }

  setWindow(n: number): void {
    this.window = Math.min(LIVEVIEW_WINDOW_MAX, Math.max(1, Math.round(n)));
    this.drain();
  }

  /** 让位（这条连接不再是活跃 viewer）：排着的帧全部丢掉（记进 dropped），在途的照旧等 ack 销账。返回丢了几帧。 */
  clear(): number {
    const n = this.queued.length;
    this.queued.length = 0;
    this.queuedBytes = 0;
    this.pendingDrops += n;
    this.dropped += n;
    return n;
  }

  private canSend(bytes: number): boolean {
    if (this.inFlight.length === 0) return true;
    return this.inFlight.length < this.window && this.inFlightBytes + bytes <= this.windowBytes;
  }

  private drain(): void {
    while (this.queued.length > 0 && this.canSend(this.queued[0]!.data.length)) {
      const next = this.queued.shift()!;
      this.queuedBytes -= next.data.length;
      this.send(next);
    }
  }

  private send(frame: LiveViewFrame): void {
    const bytes = frame.data.length;
    this.inFlight.push({ bytes, sentAt: this.now() });
    this.inFlightBytes += bytes;
    const dropped = this.pendingDrops;
    this.pendingDrops = 0;
    this.deliver({ ...frame, dropped });
  }
}

/** screencast 的画质档（2026-10-17）：拥塞时逐档降（JPEG 质量 + 分辨率缩放），平静 8 s 后逐档回。 */
export const LIVEVIEW_QUALITY_LEVELS: ReadonlyArray<{ quality: number; scale: number }> = [
  { quality: 60, scale: 1 },
  { quality: 45, scale: 0.8 },
  { quality: 35, scale: 0.65 },
];
/** 拥塞判据：ack 往返 > 基线 × 2 + 这个毫秒数。 */
export const LIVEVIEW_CONGESTION_SLACK_MS = 150;
/** 基线 RTT 的下限（毫秒）。 */
export const LIVEVIEW_BASE_RTT_FLOOR_MS = 20;
/** 降画质要连续几个拥塞样本。 */
export const LIVEVIEW_CONGESTED_SAMPLES_FOR_STEP_DOWN = 3;
/** 画质连续降 / 回之间的最短间隔。 */
export const LIVEVIEW_QUALITY_STEP_DOWN_MS = 2_000;
export const LIVEVIEW_QUALITY_STEP_UP_MS = 8_000;

/**
 * 流控控制器（纯判据，冒烟直验）：输入 = 每次 ack 的往返样本，输出 = 在途窗口大小与画质档。
 *  - 基线 RTT = 近 16 个样本的最小值（下限 `LIVEVIEW_BASE_RTT_FLOOR_MS`：同机 / 局域网里 1 ms 的基线会把任何抖动都量成拥塞）；当前 RTT = EMA(0.3)。
 *  - 拥塞 = 当前 > 基线 × 2 + `LIVEVIEW_CONGESTION_SLACK_MS` ⇒ 窗口 1 帧；当前 < 基线 × 1.3 + 30 ms ⇒ 窗口上限；其间 ⇒ 下限。
 *  - 队列的丢帧**不是**判据：源帧率超过「窗口 / 往返」的容量时队列本来就丢最老的（合并），往返恒定也能丢过半。
 *    把它算成拥塞会收窗口 ⇒ 丢得更多 ⇒ 一直「拥塞」，远端健康链路被钉在 1 帧 / 最低画质（review #4 major；`smoke:liveview-path` P2i）。
 *  - 画质：连续 ≥ 3 个拥塞样本、持续 ≥ 600 ms 且离上次换档 ≥ 2 s ⇒ 降一档（单个慢 ack 不算）；平静 ≥ 8 s 且离上次换档 ≥ 8 s ⇒ 回一档。
 */
export class FlowController {
  private readonly recent: number[] = [];
  private ema: number | null = null;
  private readonly all: number[] = [];
  private congestedSince: number | null = null;
  private congestedCount = 0;
  private calmSince: number | null = null;
  private lastLevelChangeAt = Number.NEGATIVE_INFINITY;
  level = 0;
  window = LIVEVIEW_WINDOW_MIN;
  levelChanges = 0;

  constructor(private readonly maxLevel = LIVEVIEW_QUALITY_LEVELS.length - 1) {}

  get baseRttMs(): number {
    return this.recent.length ? Math.min(...this.recent) : 0;
  }

  onAck(s: AckSample): { window: number; level: number } {
    this.recent.push(s.rttMs);
    if (this.recent.length > 16) this.recent.shift();
    if (this.all.length < 1024) this.all.push(s.rttMs);
    this.ema = this.ema === null ? s.rttMs : this.ema * 0.7 + s.rttMs * 0.3;
    const base = Math.max(this.baseRttMs, LIVEVIEW_BASE_RTT_FLOOR_MS);
    const congested = this.ema > base * 2 + LIVEVIEW_CONGESTION_SLACK_MS;
    this.window = congested ? 1 : this.ema < base * 1.3 + 30 ? LIVEVIEW_WINDOW_MAX : LIVEVIEW_WINDOW_MIN;
    if (congested) {
      this.calmSince = null;
      this.congestedCount++;
      if (this.congestedSince === null) this.congestedSince = s.at;
      if (this.congestedCount >= LIVEVIEW_CONGESTED_SAMPLES_FOR_STEP_DOWN && s.at - this.congestedSince >= 600 && s.at - this.lastLevelChangeAt >= LIVEVIEW_QUALITY_STEP_DOWN_MS && this.level < this.maxLevel) {
        this.level++;
        this.levelChanges++;
        this.lastLevelChangeAt = s.at;
        this.congestedSince = s.at;
        this.congestedCount = 0;
      }
    } else {
      this.congestedSince = null;
      this.congestedCount = 0;
      if (this.calmSince === null) this.calmSince = s.at;
      if (s.at - this.calmSince >= LIVEVIEW_QUALITY_STEP_UP_MS && s.at - this.lastLevelChangeAt >= LIVEVIEW_QUALITY_STEP_UP_MS && this.level > 0) {
        this.level--;
        this.levelChanges++;
        this.lastLevelChangeAt = s.at;
        this.calmSince = s.at;
      }
    }
    return { window: this.window, level: this.level };
  }

  /** close 行：ack 往返的 p50 / p95（毫秒，整数；没有样本 ⇒ null）。 */
  percentiles(): { ackP50: number | null; ackP95: number | null; acked: number } {
    if (this.all.length === 0) return { ackP50: null, ackP95: null, acked: 0 };
    const sorted = [...this.all].sort((a, b) => a - b);
    const at = (q: number): number => Math.round(sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!);
    return { ackP50: at(0.5), ackP95: at(0.95), acked: this.all.length };
  }
}

class BrowserStateUnavailableError extends Error {
  constructor() { super("Saved browser login data could not be restored. Please retry."); }
}

/**
 * `liveview closed` 的 `failedBy`：这条连接的失败按类别计数（`failures` 仍是总数）。键是封闭的：
 * action（viewer 的动作）/ switch（target 切换）/ handler（消息处理器逃出的抛出）/ stateSave（登录态存档）/ inflight（关连接时还在途的请求）。
 */
const FAILURE_CATEGORY: Readonly<Record<string, string>> = {
  "liveview action failed": "action",
  "liveview target switch failed": "switch",
  "liveview message handler failed": "handler",
  "browser login state save failed": "stateSave",
};

/**
 * T306 · `liveview closed` 的 `actionsBy`：非 ack 动作按 `t` 计数。键是封闭的 —— `t` 是 viewer 发来的，
 * 白名单之外一律记 `other`，不变成任意日志键。
 */
const ACTION_KINDS: ReadonlySet<string> = new Set(["wheel", "pointer", "key", "text", "viewport", "nav", "navCmd"]);

/** 一条 viewer 连接对应的上游 CDP 会话（独立 ws；close 时只收自己，target 留给后端）。 */
class LiveViewConn {
  private browserState: { flush: (opts?: { debounceMs?: number }) => Promise<unknown> } | null = null;
  private stateTimer: ReturnType<typeof setInterval> | null = null;
  private stateSaving: Promise<void> | null = null;
  private closeRequested = false;
  private readonly stateEvents = new Map<string, Set<(params: Record<string, unknown>, sessionId?: string) => void>>();
  private up: WebSocket | null = null;
  private seq = 0;
  /** T190：连 `method` 与 `startedAt` 一起留档 —— 失败时的 `elapsedMs` 只能在这里算得出。 */
  private readonly pending = new Map<number, { res: (v: Record<string, unknown>) => void; rej: (e: Error) => void; method: string; startedAt: number }>();
  /** 浏览器态模块的建页 / attach 请求，从发出到回话到达（见 `LateStateCalls`、`onUpstream`）。 */
  private readonly lateState = new LateStateCalls();
  private cdpSessionId: string | null = null;
  private casting = false;
  /** 流控（2026-10-17）：在途窗口 + 有界排队（丢最老的、带标记）；每次 ack 的往返喂给控制器，它调窗口与画质档。 */
  private readonly flow = new FlowController();
  private readonly frames = new FrameQueue((f) => this.deliverFrame(f), LIVEVIEW_QUEUED_FRAMES, CB_BODY_MAX_BYTES, { onAck: (s) => this.onAckSample(s) });
  /** 此刻 screencast 用的画质档（`LIVEVIEW_QUALITY_LEVELS` 下标；控制器调）。 */
  private qualityLevel = 0;
  /** 2026-10-17 · 这条连接此刻是不是同指纹的活跃 viewer（只有活跃的收画面；别的挂着 target 不起流，一点「在这里看」/ 有输入就换它）。 */
  private active = true;
  /** 最近一次成为活跃 viewer 的时刻（活跃的那条关掉时，剩下的按它挑继任者）。 */
  lastActiveAt = Date.now();
  private closed = false;
  private viewport = { width: 0, height: 0, dpr: 1, mobile: false }; // width 0 = 未覆盖（跟随远端现状）
  /**
   * audit#1 第 4 条 · target 生命周期跟随：cloak-browser skill 的 `open` 会 closeTarget
   * 旧 tab 再 createTarget 新 tab —— viewer 不跟随就会盯着死 tab，"同屏接管"不成立。
   * 订阅 Target.setDiscoverTargets：attached target 被销毁 ⇒ 重找最新页面；新页面被创建
   * （skill open / 页面 popup）⇒ 原子切挂 + 重启 screencast。切换串行化在 switchChain 上。
   */
  private attachedTargetId: string | null = null;
  private discoverReady = false; // setDiscoverTargets 的存量回放（ack 前送达）不触发切换
  private switchChain: Promise<void> = Promise.resolve();
  /** 连接期收发记账（2026-08-29 实测教训：viewer 报"点按无效"时，close 行若答不出
   *  "这条连接收到过几个动作、发出过几帧"，「客户端没发」与「服务端吞掉」两种病
   *  无从分辨——本轮排障为此把生产 dist 手工插桩了半天）。摊在既有 close 行，零新日志。 */
  private readonly tally = { sentToViewer: 0, acks: 0, actions: 0, droppedNoSid: 0, failures: 0, framesIn: 0, bytesOut: 0 };
  /** `failures` 的按类别拆分（`FAILURE_CATEGORY` 的键 + inflight）；只在有失败时上 close 行。 */
  private readonly failedBy: Record<string, number> = {};
  /** T306 · `actions` 的按类型拆分（`ACTION_KINDS` + other）；只在有动作时上 close 行。答得出「小手拖动折成的 wheel 到底到没到服务端」。 */
  private readonly actionsBy: Record<string, number> = {};
  /** T306 · 连接起点与终点（close 行的 `ms`）、上游最后一帧到达的时刻（失败行的 `lastFrameAgoMs`）。
   *  终点是 viewer 断开的那一刻（`close()`），不是 teardown：关闭时的存档可能再等一个 CDP 预算，那段不算连接开着。 */
  private readonly openedAt = Date.now();
  private viewerClosedAt: number | null = null;
  private lastFrameAt: number | null = null;
  /**
   * T190 · 这条连接的**失败折叠账**（一份判据，动作失败与 target 切换失败共用）。
   * 实例挂在连接上 ⇒ 随 `teardown()` 冲刷并销号，不会跨连接串账、不会悬挂定时器。
   */
  private readonly folder = new WarnFolder((meta, sum) => this.emitFoldSummary(meta, sum));

  /** T316 ① · viewer 关闭那一刻同指纹的并发数（含自己）：closed 行在存档之后才落，那时自己可能已不在表里。 */
  private viewersAtClose: number | null = null;

  /**
   * 这一次 viewer 会话的一段（span `liveview`）：`liveview open`（stage，管理器写）→ `liveview attached`（同指纹第 2 个起的 viewer ⇒ event，
   * 否则 stage）/ `liveview target switched`（stage）→ `liveview closed`（终局行，info，自带 tally 与 reason —— 一次正常会话默认通道 1 行）。
   * 身份格 user / fp 是每一行的头两格；`teardown()` 是唯一收尾处（`closed` 守着只收一次）。
   */
  readonly session: Span;

  constructor(
    private readonly viewer: WebSocket,
    private readonly upstream: CloakUpstream,
    private readonly fingerprint: string,
    private readonly userId: string,
    private readonly stateConfig?: { modulePath: string; stateDir: string },
    private readonly who: ViewerIdentity = { connId: "-", client: { clientId: IDENT_UNSPECIFIED, platform: IDENT_UNSPECIFIED }, viewersOf: () => 1, currentTarget: () => null, publishTarget: () => {}, forgetTarget: () => {}, selectTarget: (task) => task(), claimActive: () => {} },
    /** `binary`：viewer 握手带 `?fmt=bin`（web）⇒ 帧走二进制（头 JSON + JPEG 字节，省掉 base64 的 33% 与 JSON 包裹）；iOS 仍收文本 JSON。
     *  `now`：空闲判定用的时钟（冒烟注入；缺省 Date.now）。 */
    private readonly opts: { binary?: boolean; now?: () => number } = {},
  ) {
    this.session = log.span("liveview", { fields: { user: userId, fp: fingerprint } });
    this.lastInputAt = (opts.now ?? Date.now)(); // 打开卡片本身就是人的动作
  }

  /** 这条 viewer 最近一次真人输入（`HUMAN_INPUT_KINDS`）的时刻；manager 的空闲扫描看它。 */
  lastInputAt: number;

  /** 2 小时没有活动：先告诉客户端为什么（`err` + `LIVEVIEW_IDLE_CODE`，客户端换成专门的那句），再由 manager 关连接。 */
  notifyIdleReleased(): void {
    this.sendViewer({ t: "err", code: LIVEVIEW_IDLE_CODE, message: "This cloud browser was released after 2 hours without activity. Reopen it to continue; your login is restored." });
  }

  /** 2026-10-17 · 成为同指纹的活跃 viewer：告知客户端、挂着 target 的话带到前台并起流。串行在 switchChain 上（与换挂不交叉）。 */
  activated(): void {
    this.active = true;
    this.lastActiveAt = Date.now();
    if (!this.started) return; // hello 帧会带 viewing:"here"
    this.sendViewer({ t: "state", viewing: "here" });
    this.queueSwitch("viewer_claim", async () => {
      if (!this.active || this.closeRequested || this.closed) return;
      const sid = this.cdpSessionId;
      if (!sid) return;
      await this.bringToFront(sid);
      await this.startCast();
    });
  }

  /** 2026-10-17 · 让位给同指纹另一条连接（`by` = 对方的 platform）：停流、告知客户端「正在另一台设备上显示」；target 仍挂着，换回来就是起流。 */
  deactivated(by: string): void {
    this.active = false;
    this.frames.clear(); // 排着的旧帧不再送：这台设备从此刻起不收画面
    if (this.started) this.sendViewer({ t: "state", viewing: "elsewhere", by });
    this.queueSwitch("viewer_yield", async () => {
      if (this.active || this.closeRequested || this.closed) return;
      const sid = this.cdpSessionId;
      if (this.casting && sid) {
        this.casting = false;
        await this.send("Page.stopScreencast", {}, sid).catch(() => {});
      }
    });
  }

  get isActive(): boolean {
    return this.active;
  }

  get platform(): string {
    return this.who.client.platform;
  }

  /** 一帧出门（FrameQueue 的出口）：文本 JSON 或二进制帧（`[u32 BE 头长][头 JSON {t:"frame",w,h,dropped?}][JPEG 字节]`）。 */
  private deliverFrame(f: OutboundFrame): void {
    if (this.viewer.readyState !== WebSocket.OPEN) return;
    const marker = f.dropped > 0 ? { dropped: f.dropped } : {};
    if (this.opts.binary) {
      const header = Buffer.from(JSON.stringify({ t: "frame", w: f.w, h: f.h, ...marker }), "utf8");
      const jpeg = Buffer.from(f.data, "base64");
      const len = Buffer.alloc(4);
      len.writeUInt32BE(header.length, 0);
      const out = Buffer.concat([len, header, jpeg]);
      this.tally.sentToViewer++;
      this.tally.bytesOut += out.length;
      this.viewer.send(out, { binary: true });
      return;
    }
    const raw = JSON.stringify({ t: "frame", data: f.data, w: f.w, h: f.h, ...marker });
    this.tally.bytesOut += raw.length;
    this.sendViewerRaw(raw);
  }

  /** 每次 ack：控制器算出窗口与画质档；窗口当场生效，画质档变了就在 switchChain 上重启 screencast。 */
  private onAckSample(s: AckSample): void {
    const r = this.flow.onAck(s);
    this.frames.setWindow(r.window);
    if (r.level !== this.qualityLevel && !this.closeRequested && !this.closed) {
      const from = this.qualityLevel;
      this.qualityLevel = r.level;
      log.debug("liveview quality level changed", { user: this.userId, fp: this.fingerprint, ...this.viewerFields(), from, to: r.level, window: r.window, ackRttMs: Math.round(s.rttMs), baseRttMs: Math.round(this.flow.baseRttMs) });
      this.queueSwitch("quality_adapt", () => this.restartCast());
    }
  }

  /** `start()` 跑完（挂上 + 起流）才置真：之前别人的登记变化由 start 末尾的那次 `followCurrent` 兜住。 */
  private started = false;
  /** 起流期间（订阅已生效、还没挂好）新开的页：先攒着，挂好之后跟到最新的那一个 —— 订阅在选 target **之前**就发，
   *  这段窗口里 popup / skill open 的新页才不会只出现在刻意不切的存量回放里（review #17 major）。 */
  private startupCreated: TargetInfo[] = [];
  /** 起流期间（订阅已生效、还没挂好）选中的页被销毁了：由 start() 自己兜底换一页再试一次，不另起 switchChain 上的重找 ——
   *  否则起流那条被拒的请求会穿出 start()，把已经恢复好的连接当「后端不可达」关掉（review #19 major）。 */
  private startupLost = false;

  /** 同指纹登记的当前 tab、且仍在 targets 列表里的页；没有 ⇒ null。 */
  private currentTargetIn(targets: TargetInfo[]): TargetInfo | null {
    const cur = this.who.currentTarget();
    return (cur && targets.find((t) => t.targetId === cur && isViewablePage(t))) || null;
  }

  /** 起流的挂上 + 起流：attach → Page.enable → 带到前台 → hello（带 URL 与历史可用性）→ screencast。中途 viewer 断了就停在那一步。 */
  private async attachInitial(targetId: string, pickedUrl: string, viaPeer: boolean): Promise<void> {
    // T316 ① · 同指纹第 2 个起的 viewer：attached 是 event（INFO —— 两端同时在看就是远程浏览器卡死的那种形状）；第 1 个是 stage
    const viewers = this.viewersNow();
    this.session[viewers > 1 ? "event" : "stage"]("liveview attached", { ...this.viewerFields(), viewers, targetId, url: pickedUrl, ...(viaPeer ? { viaPeer: true } : {}) });
    const attach = (await this.send("Target.attachToTarget", { targetId, flatten: true })) as { sessionId: string };
    if (this.closeRequested || this.closed) return; // attach 等待期 viewer 就断了：不挂、不 enable（review #18 minor）
    this.cdpSessionId = attach.sessionId;
    this.attachedTargetId = targetId;
    await this.send("Page.enable", {}, attach.sessionId);
    if (this.closeRequested || this.closed) return; // 起流途中 viewer 就断了：不前台、不起流（同 attachTo，review #13）
    await this.bringToFront(attach.sessionId);
    const nav = (await this.send("Page.getNavigationHistory", {}, attach.sessionId).catch(() => null)) as NavHistory | null;
    if (this.closeRequested || this.closed) return;
    const cur = nav?.entries?.[nav.currentIndex ?? 0];
    this.sendViewer({ t: "hello", fingerprint: this.fingerprint, url: cur?.url ?? "about:blank", title: cur?.title ?? "", ...navFlags(nav), viewing: this.active ? "here" : "elsewhere" });
    await this.startCast();
  }

  /** 同指纹的登记变了（别的 viewer 选定 / 换挂到新 tab）：跟过去。串行在 switchChain 上，执行时再读登记 —— 中间又换了就直接跟最新的。 */
  followCurrent(): void {
    if (!this.started) return;
    this.queueSwitch("peer_follow", async () => {
      if (this.closeRequested || this.closed) return;
      const cur = this.who.currentTarget();
      if (!cur || cur === this.attachedTargetId) return;
      const targets = (await this.send("Target.getTargets")) as { targetInfos: TargetInfo[] };
      if (this.closeRequested || this.closed) return;
      const t = this.currentTargetIn(targets.targetInfos);
      if (t) await this.attachTo(t.targetId, { publish: false });
    });
  }

  /**
   * 把挂上的 tab 带到前台（best effort）：后台 tab 不出合成帧、wheel 永不回（见文件头）。失败只记 debug —— 真失败时
   * 帧流 / wheel 的失败行自会说话（`lastFrameAgoMs` / cdp_timeout）。
   */
  private async bringToFront(sid: string): Promise<void> {
    if (this.closeRequested || this.closed) return; // 关闭中的连接不再驱动浏览器（每个 await 之后都可能已经断了，出口处守）
    await this.send("Page.bringToFront", {}, sid).catch((err) => {
      log.debug("liveview bringToFront failed", { user: this.userId, fp: this.fingerprint, ...this.viewerFields(), err: browserStateErrText(err), ...cdpFactsOf(err) });
    });
  }

  /** T316 ① · 归属三格（每条默认通道的 liveview 行都带）。 */
  private viewerFields(): { connId: string; platform: string; clientId: string } {
    return { connId: this.who.connId, platform: this.who.client.platform, clientId: this.who.client.clientId };
  }

  /** T316 ① · 同指纹此刻并发 viewer 数（含自己）；viewer 已关的连接取关闭那一刻的数。 */
  private viewersNow(): number {
    return this.viewersAtClose ?? Math.max(1, this.who.viewersOf());
  }

  async start(): Promise<void> {
    // 上游（生产 = 接入端的 cloak 隧道）：/json/version 只取路径 —— 容器回的主机名是它自己的视角（cloak-upstream.ts）
    const browserPath = await cloakBrowserPath(this.upstream, this.fingerprint);
    // /json/version 等待期 viewer 就断了：teardown 已经跑过（那时还没有上游 ws），这里再开一条就没人关它了（review #16 minor）
    if (this.closeRequested || this.closed) return;
    const up = cloakWebSocket(this.upstream, browserPath, { perMessageDeflate: false, maxPayload: 64 * 1024 * 1024 });
    this.up = up;
    up.on("message", (raw) => this.onUpstream(raw));
    up.on("close", () => this.teardown("upstream_closed"));
    up.on("error", (err) => {
      log.warn("upstream ws error", { user: this.userId, fp: this.fingerprint, err: String(err) });
      this.teardown("upstream_error");
    });
    await cloakWsOpen(up, 30_000);

    if (this.stateConfig) {
      const bindT0 = Date.now();
      try {
        const { bindBrowserState } = await import(pathToFileURL(this.stateConfig.modulePath).href);
        const state = await bindBrowserState({ id: this.fingerprint, browserId: browserPath, stateDir: this.stateConfig.stateDir, cdp: {
          send: (method: string, params: Record<string, unknown>, sid?: string) => this.send(method, params, sid, true),
          on: (method: string, fn: (params: Record<string, unknown>, sid?: string) => void) => {
            if (!this.stateEvents.has(method)) this.stateEvents.set(method, new Set());
            this.stateEvents.get(method)!.add(fn);
            return () => this.stateEvents.get(method)?.delete(fn);
          },
        } });
        if (this.closed) return;
        this.browserState = state;
        // 每 3 秒一拍，但拍子带去抖窗（见 saveBrowserState）：窗内多半只是一次廉价的「有没有新 origin 开着」检查，不是整份快照
        this.stateTimer = setInterval(() => {
          if (!this.stateSaving) void this.saveBrowserState("periodic");
        }, 3000);
        this.stateTimer.unref();
      } catch (err) {
        // Keep initialization fail-closed, but distinguish storage from connection failure. The viewer never sees the
        // underlying CDP/file error or saved contents; the log gets the error class + message (redacted), stage and timing.
        const f = browserStateFailureOf(err);
        log.warn("browser login state bind failed", { user: this.userId, fp: this.fingerprint, ms: Date.now() - bindT0, err: browserStateErrText(err), ...(f.stage ? { stage: f.stage } : {}), ...(f.method ? { method: f.method } : {}) });
        throw new BrowserStateUnavailableError();
      }
    }

    // target 生命周期订阅（audit#1 第 4 条）先于选 target：CDP 会先补发存量 targetCreated 再回 ack —— discoverReady 在 ack 之后才置真，
    // 存量回放不会把 viewer 从稍后选好的 target 上拽走；订阅生效之后、挂好之前新开的页进 startupCreated，挂好后跟过去
    await this.send("Target.setDiscoverTargets", { discover: true });
    this.discoverReady = true;
    if (this.closeRequested || this.closed) return;

    // 选 target（同指纹一把锁串行，选定即登记）：同指纹登记的当前 tab 优先（两端收敛到同一个 tab），否则优先真实站点页
    // （见 pickAttachTarget 头注——空页/顺序抽签的坑），没有就开一个空白页
    const sel = await this.who.selectTarget(async () => {
      // 排队等锁期间 / getTargets 等待期 viewer 断了：不选、不建页、不写登记（关闭存档还在跑时上游连接仍活着，review #14 / #15）
      if (this.closeRequested || this.closed) return null;
      const targets = (await this.send("Target.getTargets")) as { targetInfos: TargetInfo[] };
      if (this.closeRequested || this.closed) return null;
      const peer = this.currentTargetIn(targets.targetInfos);
      const picked = peer ?? pickAttachTarget(targets.targetInfos);
      let targetId = picked?.targetId ?? null;
      if (!targetId) {
        targetId = ((await this.send("Target.createTarget", { url: "about:blank" })) as { targetId: string }).targetId;
        if (this.closeRequested || this.closed) return null;
      }
      this.who.publishTarget(targetId);
      return { targetId, picked, peer };
    });
    if (!sel) return;
    let { targetId } = sel;
    let pickedUrl = sel.picked?.url ?? "about:blank(created)";
    let viaPeer = !!sel.peer;
    // 挂上 + 起流；选中的页在这中间被销毁（skill open 关掉了它）⇒ 换一页**再试一次**（有界），不把起流的失败当后端不可达
    for (let attempt = 0; ; attempt++) {
      try {
        await this.attachInitial(targetId, pickedUrl, viaPeer);
        break;
      } catch (err) {
        if (this.closeRequested || this.closed || attempt >= 1) throw err;
        this.cdpSessionId = null;
        this.attachedTargetId = null;
        this.casting = false;
        const again = await this.who.selectTarget(async () => {
          if (this.closeRequested || this.closed) return null;
          const targets = (await this.send("Target.getTargets")) as { targetInfos: TargetInfo[] };
          if (this.closeRequested || this.closed) return null;
          const cur = this.currentTargetIn(targets.targetInfos);
          const p = cur ?? pickAttachTarget(targets.targetInfos);
          let id = p?.targetId ?? null;
          if (!id) {
            id = ((await this.send("Target.createTarget", { url: "about:blank" })) as { targetId: string }).targetId;
            if (this.closeRequested || this.closed) return null;
          }
          this.who.publishTarget(id);
          return { id, url: p?.url ?? "about:blank(created)", viaPeer: !!cur };
        });
        if (!again) return;
        log.info("liveview startup target lost, retrying", { user: this.userId, fp: this.fingerprint, ...this.viewerFields(), lost: targetId, next: again.id, err: browserStateErrText(err), ...cdpFactsOf(err) });
        targetId = again.id;
        pickedUrl = again.url;
        viaPeer = again.viaPeer;
      }
    }
    if (this.closeRequested || this.closed) return;
    this.started = true;
    if (this.startupLost) {
      // 挂好之后、started 置真之前它又没了：按常规路重找
      this.startupLost = false;
      this.queueSwitch("target_destroyed", () => this.reacquireTarget());
    }
    // 起流期间新开的页（popup / skill open）：跟到**最新**的那一个（attachTo 会登记，别的 viewer 随之跟来）；最新的就是刚挂上的
    // ⇒ 什么都不做（先过滤再取最新会退回更老的那个，review #18 major）
    const late = this.startupCreated.pop();
    this.startupCreated = [];
    if (late && late.targetId !== this.attachedTargetId) this.queueSwitch("target_created", () => this.attachTo(late.targetId));
    // 再对一次登记：同指纹别的 viewer 在我起流期间换挂到的新页，登记已变 —— 跟过去，两端才收敛（review #7 major）；
    // 之后登记再变由 publishTarget 推过来
    this.followCurrent();
  }

  /** viewer → 上游动作。全部经字段白名单/夹取，未知消息静默丢弃。 */
  async handleViewerMessage(raw: RawData): Promise<void> {
    // 2026-10-30 自节点 review#3 · 关闭中（含被踢：manager 当场 close，不等对端回 close 握手）的 viewer 发来的一律不经 CDP
    if (this.closeRequested || this.closed) return;
    let msg: ViewerMsg;
    try {
      // **`null` 是合法 JSON**（`123` / `"x"` 同理）—— 解析不抛，但下一行的 `msg.t` 解引用会抛，
      // 而那一抛发生在下面那个 try **之外**、又在一个 async 方法里 ⇒ 变成被丢弃的 rejection，
      // Node 默认 `--unhandled-rejections=throw` 直接掀翻网关（review#1 [major] 实测一条 `null`
      // 帧即 exitCode=1，任何已鉴权的 viewer 都发得出）。所以在解引用之前先验形状。
      const parsed: unknown = JSON.parse(String(raw));
      if (typeof parsed !== "object" || parsed === null) return;
      msg = parsed as ViewerMsg;
    } catch {
      return;
    }
    if (msg.t === "ack") {
      // ack 是下行流控，不经 CDP：换挂的「停旧 → attach 新」窗口里 session 为空，这时到的 ack 若跟着动作一起丢，
      // 在途那一帧永远没人销账，新 session 的帧一帧都送不出去（review #10 major）
      this.tally.acks++;
      this.frames.ack();
      return;
    }
    if (msg.t === "claim") {
      // 2026-10-17 · 「在这里看」：不算动作、不经 CDP；manager 把活跃 viewer 换成这条（已是活跃 ⇒ 幂等）
      this.who.claimActive();
      return;
    }
    if (typeof msg.t === "string" && HUMAN_INPUT_KINDS.has(msg.t)) this.lastInputAt = (this.opts.now ?? Date.now)();
    // 2026-10-17 · 非活跃 viewer 有输入 = 这台设备在用：先把画面换过来，再照常注入
    if (!this.active) this.who.claimActive();
    this.tally.actions++;
    // 不强转：`["wheel"]` 经 String() 会冒充 wheel，`{toString:null}` 会在 actions++ 之后抛（review#1 minor）
    {
      const t: unknown = msg.t;
      const kind = typeof t === "string" && ACTION_KINDS.has(t) ? t : "other";
      this.actionsBy[kind] = (this.actionsBy[kind] ?? 0) + 1;
    }
    const sid = this.cdpSessionId;
    if (!sid) {
      // target 切换间隙 / attach 失败后动作只能丢——但必须可见：全静默正是"点按无效"
      // 无从归因的形状（droppedNoSid 首次告警 + close 行计数）。
      if (this.tally.droppedNoSid === 0)
        log.warn("liveview action dropped (no cdp session)", { user: this.userId, fp: this.fingerprint, action: msg.t });
      this.tally.droppedNoSid++;
      return;
    }
    try {
      switch (msg.t) {
        case "nav": {
          const url = String(msg.url ?? "");
          if (!/^https?:\/\//i.test(url)) return;
          await this.send("Page.navigate", { url }, sid);
          return;
        }
        case "viewport": {
          const width = Math.round(num(msg.width, 240, 2560));
          const height = Math.round(num(msg.height, 240, 2560));
          const dpr = num(msg.dpr ?? 1, 1, 3);
          this.viewport = { width, height, dpr, mobile: msg.mobile === true };
          await this.send(
            "Emulation.setDeviceMetricsOverride",
            { width, height, deviceScaleFactor: dpr, mobile: msg.mobile === true },
            sid,
          );
          if (this.closeRequested || this.closed) return; // 2026-10-30 自节点 review#3 · 两步之间被踢 / 关了 ⇒ 不再驱动浏览器
          await this.restartCast();
          return;
        }
        case "pointer": {
          const type = msg.type === "down" ? "mousePressed" : msg.type === "up" ? "mouseReleased" : "mouseMoved";
          await this.send(
            "Input.dispatchMouseEvent",
            {
              type,
              x: num(msg.x, 0, 10_000),
              y: num(msg.y, 0, 10_000),
              button: msg.type === "move" ? "none" : (msg.button === "middle" || msg.button === "right" ? msg.button : "left"),
              clickCount: Math.round(num(msg.clickCount ?? 1, 0, 3)),
            },
            sid,
          );
          return;
        }
        case "wheel": {
          await this.send(
            "Input.dispatchMouseEvent",
            { type: "mouseWheel", x: num(msg.x, 0, 10_000), y: num(msg.y, 0, 10_000), deltaX: num(msg.dx, -2000, 2000), deltaY: num(msg.dy, -2000, 2000) },
            sid,
          );
          return;
        }
        case "key": {
          const k = CONTROL_KEYS[String(msg.key)];
          if (!k) return; // printable 一律走 text/insertText
          await this.send(
            "Input.dispatchKeyEvent",
            {
              type: msg.type === "up" ? "keyUp" : "keyDown",
              key: msg.key,
              code: k.code,
              windowsVirtualKeyCode: k.vk,
              nativeVirtualKeyCode: k.vk,
            },
            sid,
          );
          return;
        }
        case "text": {
          const text = String(msg.text ?? "").slice(0, 4096);
          if (!text) return;
          // 单个可打印 ASCII ⇒ 真按键（keydown / keypress / input / keyup）；输入法 / 中日韩 / 多字粘贴 ⇒ insertText（只有 input）
          const k = printableKeyOf(text);
          if (!k) {
            await this.send("Input.insertText", { text }, sid);
            return;
          }
          const base = { key: k.key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk, modifiers: k.shift ? 8 : 0 };
          // 两条同步发出（不等 keyDown 回话）：上游 ws 按发送顺序送达，快速连打时每个字的 down / up 也紧挨着、不和下一个字交错
          await Promise.all([
            this.send("Input.dispatchKeyEvent", { type: "keyDown", ...base, text, unmodifiedText: text }, sid),
            this.send("Input.dispatchKeyEvent", { type: "keyUp", ...base }, sid),
          ]);
          return;
        }
        case "navCmd": {
          // 卡内工具条（2026-08-29 三改，Meng）：后退/前进/刷新。历史走 CDP 导航历史
          // （越界静默不动，不抛错）；除这三个 cmd 外一律丢弃。
          if (msg.cmd === "reload") {
            await this.send("Page.reload", {}, sid);
            return;
          }
          if (msg.cmd !== "back" && msg.cmd !== "forward") return;
          const hist = (await this.send("Page.getNavigationHistory", {}, sid)) as {
            entries?: Array<{ id: number; url?: string }>;
            currentIndex?: number;
          };
          if (this.closeRequested || this.closed) return; // 2026-10-30 自节点 review#3 · 读历史的空当里被踢 / 关了 ⇒ 不导航
          // back 的目标与置灰判据同源（backTargetIndex）：跳过中间 about:blank，
          // 落到最近的真实页 —— 判据亮着却跳进空白页的分叉不复存在（audit#1 minor）
          const idx = msg.cmd === "forward" ? (hist.currentIndex ?? 0) + 1 : backTargetIndex(hist);
          const entry = idx >= 0 ? hist.entries?.[idx] : undefined;
          if (entry) await this.send("Page.navigateToHistoryEntry", { entryId: entry.id }, sid);
          return;
        }
      }
    } catch (err) {
      // 单个动作失败不拆会话（页面切换间隙的 dispatch 失败是常态），但要可观测。
      // T190：打不打、算第几条**一律问 `folder`** —— 从前这里是无条件 log.warn，
      // 六秒 26 条一字不差地占满了当日 err 通道的 57.8%。
      this.noteFailure("liveview action failed", String(msg.t), { action: msg.t }, err);
    }
  }

  /**
   * T190 · liveview 失败的**唯一**打印口：动作失败与 target 切换失败都从这里走。
   * 「这一条打不打、算第几条」由 `folder` 供出，耗时格由 `send()` 挂在 Error 上的结构化事实供出
   * —— 两件事都不再是调用点就地拍的（那正是本 item 的根因）。
   */
  private noteFailure(template: string, kind: string, fields: Record<string, unknown>, err: unknown): void {
    // 连接收尾之后不再记账、也不再新建折叠定时器：`teardown()` 里 `p.rej(...)` 的处理器是
    // **微任务**，晚于 teardown 余下的同步代码（flush + close 行）—— 那时再记只会让 close 行的
    // 数字变成谎话，还会给一条已经关掉的连接留下一个几秒后才响的摘要定时器（review#1 [minor]
    // 实测 12 个在途 ⇒ close 行 failures:0，随后 5 秒才补出摘要）。在途请求的账由 teardown 当场记。
    if (this.closed) return;
    const facts = cdpFactsOf(err);
    this.tally.failures += 1;
    const category = FAILURE_CATEGORY[template] ?? "other";
    this.failedBy[category] = (this.failedBy[category] ?? 0) + 1;
    const meta = { user: this.userId, fp: this.fingerprint, template, ...fields, ...facts };
    // 折叠键含 errClass：同一个动作的"超时"与"CDP 回错"是两回事，不许混成一串（rubric R3）。
    // 有效窗**不许窄于一个预算**：`switchChain` 把切换串行化，一串超时天然一个预算隔一条
    // （生产 15s 预算 / 5s 窗 ⇒ 四条 15/30/45/60s 各带 nth:1、零汇总 —— 折叠对这一族等于没上线）。
    const windowMs = Math.max(warnFoldWindowMs(), cdpTimeoutMs() + 1_000);
    const d = this.folder.note(`${this.fingerprint}|${template}|${kind}|${facts.errClass}`, meta, windowMs);
    if (!d.emit) return;
    // `err` = 类名 + 消息，过 redactSecrets 并截断（`browserStateErrText`）：存档路上的错误从不带 cookie 值 / 存档内容，这是第二道
    log.warn(template, { user: this.userId, fp: this.fingerprint, ...this.viewerFields(), ...fields, err: browserStateErrText(err), ...facts, ...this.liveState(), nth: d.nth });
  }

  /**
   * T306 · 连接此刻的现场（失败行与汇总行都带）：离上游最后一帧多久（null = 还没收到过帧）、还有几个 CDP 请求在途、viewer 设的视口
   * （width 0 = 未覆盖）。帧还在走而输入超时 = 只有输入卡住；帧也停了 = 渲染整个卡住。
   */
  private liveState(): { lastFrameAgoMs: number | null; pendingCdp: number; viewers: number; active: boolean; viewport?: { width: number; height: number; dpr: number; mobile: boolean } } {
    // T316 ① · viewers = 同指纹并发 viewer 数；viewport 只在客户端真发过 `viewport` 帧时带（观看端不发 ⇒ 不再打 0×0 的死格）
    return { lastFrameAgoMs: this.lastFrameAt === null ? null : Date.now() - this.lastFrameAt, pendingCdp: this.pending.size, viewers: this.viewersNow(), active: this.active, ...(this.viewport.width > 0 ? { viewport: { ...this.viewport } } : {}) };
  }

  /**
   * 兜底口：`handleViewerMessage` 是 async，任何逃出它自己 try 的抛出都会变成**被丢弃的
   * rejection**，Node 默认 `--unhandled-rejections=throw` 会直接掀翻网关。接住之后仍走同一份
   * 折叠判据 —— 真出这种 bug 时它会逐帧发生，逐条打就是又一次刷屏。
   */
  noteHandlerFailure(err: unknown): void {
    this.noteFailure("liveview message handler failed", "handler", {}, err);
  }

  /** 一串连发收尾时的汇总行：`total` 是**真实发生**的条数（不是打印了几条），`spanMs` 是首末跨度。 */
  private emitFoldSummary(meta: Record<string, unknown>, sum: FoldSummary): void {
    log.warn("liveview failures folded", { ...meta, ...this.viewerFields(), total: sum.total, spanMs: sum.spanMs, ...this.liveState() });
  }

  close(): void {
    if (this.closeRequested || this.closed) return;
    this.closeRequested = true;
    this.viewerClosedAt = Date.now();
    this.viewersAtClose = Math.max(1, this.who.viewersOf()); // T316 ① · 自己还在表里：closed 行的 viewers 含自己
    if (this.stateTimer) clearInterval(this.stateTimer);
    if (this.browserState) void this.saveBrowserState("close").finally(() => this.teardown("viewer_closed"));
    else this.teardown("viewer_closed");
  }

  /**
   * 两种存档。periodic（接管中每 3 秒一拍）带去抖窗 `BROWSER_STATE_DEBOUNCE_MS`：这一代在窗内刚快照过、开着的页面与 frame 又都落在存档
   * 已跟踪的 origin 上 ⇒ 这一拍不快照（browser-state.mjs `flush({ debounceMs })`；窗一过下一拍真存，所以人手登录到落档最多一个窗）。
   * close（viewer 关闭）永远真快照。失败走 `noteFailure` 的同一份折叠与记账（close 行 `failedBy.stateSave`）：行里有错误类名 + 消息
   * （过 redactSecrets）、耗时、死在哪一段 / 哪个 CDP 方法、targetId —— 从不带 cookie 值或存档内容（那是 browser-state.mjs 的纪律）。
   */
  private saveBrowserState(mode: "periodic" | "close"): Promise<void> {
    const t0 = Date.now();
    const saving = (this.stateSaving ?? Promise.resolve())
      .then(() => this.browserState?.flush(mode === "periodic" ? { debounceMs: BROWSER_STATE_DEBOUNCE_MS } : {}))
      .then(
        () => undefined,
        (err: unknown) => {
          const f = browserStateFailureOf(err);
          this.noteFailure("browser login state save failed", mode, { mode, targetId: this.attachedTargetId, ms: Date.now() - t0, ...(f.stage ? { stage: f.stage } : {}), ...(f.method ? { method: f.method } : {}) }, err);
        },
      )
      .finally(() => { if (this.stateSaving === saving) this.stateSaving = null; });
    this.stateSaving = saving;
    return saving;
  }

  // ── 内部 ────────────────────────────────────────────────────────────────

  private async startCast(): Promise<void> {
    // 2026-10-17 · 只有同指纹的活跃 viewer 起流：别的连接挂着 target（跟换挂、收 state）但不收帧
    if (!this.active || !this.cdpSessionId || this.casting || this.closeRequested || this.closed) {
      log.debug("liveview startCast skipped", { user: this.userId, fp: this.fingerprint, ...this.viewerFields(), active: this.active, casting: this.casting, sid: this.cdpSessionId, closing: this.closeRequested || this.closed });
      return;
    }
    this.casting = true;
    const lv = LIVEVIEW_QUALITY_LEVELS[this.qualityLevel] ?? LIVEVIEW_QUALITY_LEVELS[0]!;
    await this.send(
      "Page.startScreencast",
      {
        format: "jpeg",
        quality: lv.quality,
        // 覆盖态按 dpr 放大帧分辨率（手机 retina 不糊）；未覆盖跟随远端现状封顶 1280；拥塞降档时再按 scale 缩
        maxWidth: Math.round(Math.min(2560, Math.round((this.viewport.width || 1280) * this.viewport.dpr)) * lv.scale),
        maxHeight: Math.round(Math.min(2560, Math.round((this.viewport.height || 1280) * this.viewport.dpr)) * lv.scale),
        everyNthFrame: 1,
      },
      this.cdpSessionId,
    );
  }

  private async restartCast(): Promise<void> {
    if (!this.cdpSessionId) return;
    if (this.casting) {
      await this.send("Page.stopScreencast", {}, this.cdpSessionId).catch(() => {});
      this.casting = false;
    }
    await this.startCast();
  }

  /** 正在跑的那条切换任务的 label：换挂失败后排的那一次重找沿用它，失败行折进同一串（折叠键含 label）。 */
  private switchLabel: string | null = null;

  /** target 切换全部串行走这条链：并发 created/destroyed 事件不会交叉换挂。 */
  private queueSwitch(label: string, task: () => Promise<void>): void {
    this.switchChain = this.switchChain
      .then(() => {
        this.switchLabel = label;
        return task();
      })
      // T190：与动作失败同族同判据 —— 报告点名"target switch failed 同族一并覆盖"
      .catch((err) => this.noteFailure("liveview target switch failed", label, { label }, err));
  }

  /** 原子换挂：登记（别的连接随之跟来）→ 停旧（stop cast + 撤覆盖 + detach）→ attach 新 → 带到前台 → 恢复 viewport 覆盖 →
   *  state 帧告知新 URL → 重启 screencast。`publish:false` = 这次是跟别人的登记走，不再登记一遍。
   *  attach 之后 CDP 回 error（新 tab 中途没了 —— popup 秒关）：清掉 target / session，排**一次**重找（`recover:false` 的重找自己
   *  不再重找），不留「有 target 没 session」的死态。超时 / 上游没开不重找：后端挂了再试一次只是再等一个预算。 */
  private async attachTo(targetId: string, opts: { publish?: boolean; recover?: boolean } = {}): Promise<void> {
    // 关闭已请求（viewer 断了、正等关闭存档落地）的连接不再驱动浏览器：它挂起的换挂若此刻完成，会把顶替它的新连接刚挂上的
    // tab 盖到后台（刷新键 = 整条 WS 重建，review #12 major）
    if (this.closeRequested || this.closed || targetId === this.attachedTargetId) return;
    if (opts.publish !== false) this.who.publishTarget(targetId);
    const prevSid = this.cdpSessionId;
    if (prevSid) {
      await this.send("Page.stopScreencast", {}, prevSid).catch(() => {});
      await this.send("Emulation.clearDeviceMetricsOverride", {}, prevSid).catch(() => {});
      await this.send("Target.detachFromTarget", { sessionId: prevSid }).catch(() => {});
    }
    this.casting = false;
    this.cdpSessionId = null;
    try {
      const attach = (await this.send("Target.attachToTarget", { targetId, flatten: true })) as { sessionId: string };
      if (this.closeRequested || this.closed) return;
      this.cdpSessionId = attach.sessionId;
      this.attachedTargetId = targetId;
      await this.send("Page.enable", {}, attach.sessionId);
      if (this.closeRequested || this.closed) return; // Page.enable 等待期断开：下面的前台 / 覆盖 / 起流都不做（review #13 major）
      await this.bringToFront(attach.sessionId);
      if (this.viewport.width) {
        await this.send(
          "Emulation.setDeviceMetricsOverride",
          { width: this.viewport.width, height: this.viewport.height, deviceScaleFactor: this.viewport.dpr, mobile: this.viewport.mobile },
          attach.sessionId,
        ).catch(() => {});
      }
      const nav = (await this.send("Page.getNavigationHistory", {}, attach.sessionId).catch(() => null)) as NavHistory | null;
      if (this.closeRequested || this.closed) return;
      this.sendViewer({ t: "state", url: nav?.entries?.[nav.currentIndex ?? 0]?.url ?? "", ...navFlags(nav) });
      await this.startCast();
    } catch (err) {
      this.cdpSessionId = null;
      this.attachedTargetId = null;
      this.casting = false;
      // 重找沿用触发这次换挂的 label：它的失败与这次换挂的失败是同一串事（折叠键含 label，T190）
      if (!this.closeRequested && !this.closed && opts.recover !== false && cdpFactsOf(err).errClass === "cdp_error") this.queueSwitch(this.switchLabel ?? "switch_failed", () => this.reacquireTarget());
      throw err;
    }
    this.session.stage("liveview target switched", { targetId });
  }

  /** attached target 没了：先找现存最新页面；skill 的 close→create 有毫秒级间隙，等一拍把
   *  机会留给 targetCreated；实在全空（AI 关掉了最后一个 tab）才开空白页兜底。 */
  private async reacquireTarget(): Promise<void> {
    for (let i = 0; i < 2; i++) {
      if (this.closeRequested || this.closed || this.attachedTargetId) return; // targetCreated 已接走
      // 同指纹登记的当前 tab 优先（同一把选择锁）：两条连接各开一个空白页兜底会互相把对方的页盖到后台
      const picked = await this.who.selectTarget(async () => {
        if (this.closeRequested || this.closed) return null; // 排队等锁期间断了（review #15 minor）
        const targets = (await this.send("Target.getTargets")) as { targetInfos: TargetInfo[] };
        if (this.closeRequested || this.closed) return null;
        const p = this.currentTargetIn(targets.targetInfos) ?? pickAttachTarget(targets.targetInfos);
        if (p) this.who.publishTarget(p.targetId);
        return p;
      });
      if (picked) return this.attachTo(picked.targetId, { publish: false, recover: false });
      await new Promise((r) => setTimeout(r, 500));
    }
    if (this.closeRequested || this.closed || this.attachedTargetId) return;
    const created = await this.who.selectTarget(async () => {
      if (this.closeRequested || this.closed) return null; // 排队等锁期间断了：不给关闭中的连接开空白页（别的 viewer 会跟过去，review #15 minor）
      // 锁里再看一眼：最后那 500 ms / 等锁期间刚开出来的真实页（skill open 的 create 迟到）要用它，不开空白页盖住它（review #20 major）
      const targets = (await this.send("Target.getTargets")) as { targetInfos: TargetInfo[] };
      if (this.closeRequested || this.closed) return null;
      const p = this.currentTargetIn(targets.targetInfos) ?? pickAttachTarget(targets.targetInfos);
      if (p) {
        this.who.publishTarget(p.targetId);
        return { targetId: p.targetId };
      }
      const c = (await this.send("Target.createTarget", { url: "about:blank" })) as { targetId: string };
      if (this.closeRequested || this.closed) return null;
      this.who.publishTarget(c.targetId);
      return c;
    });
    if (created) await this.attachTo(created.targetId, { publish: false, recover: false });
  }

  private onUpstream(raw: RawData): void {
    let msg: { id?: number; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown>; error?: { message: string }; sessionId?: string };
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (msg.id) {
      const cleanup = this.lateState.settle(msg.id, msg.error ? undefined : (msg.result ?? {}));
      if (cleanup !== undefined) {
        if (cleanup) void this.send(cleanup.method, cleanup.params).catch(() => {});
        return;
      }
    }
    if (msg.id && this.pending.has(msg.id)) {
      const p = this.pending.get(msg.id)!;
      this.pending.delete(msg.id);
      // 非超时失败同样带耗时（rubric R2）：「CDP 回了 error 帧但慢得离谱」不许留在盲区
      if (msg.error) p.rej(cdpError(String(msg.error.message), { method: p.method, errClass: "cdp_error", timeoutMs: cdpTimeoutMs(), elapsedMs: Date.now() - p.startedAt }));
      else p.res(msg.result ?? {});
      return;
    }
    if (typeof msg.method === "string") {
      for (const fn of this.stateEvents.get(msg.method) ?? []) fn(msg.params ?? {}, msg.sessionId);
    }
    if (msg.method === "Target.targetCreated") {
      const info = (msg.params as { targetInfo?: TargetInfo }).targetInfo;
      if (this.closeRequested || !this.discoverReady || !info || !isViewablePage(info)) return;
      if (info.targetId === this.attachedTargetId) return;
      if (!this.started) {
        this.startupCreated.push(info); // 起流还没挂好：先攒着，start() 末尾跟到最新的
        return;
      }
      // skill 的 open（closeTarget 旧 + createTarget 新）/ 页面 popup —— 跟到最新页面
      this.queueSwitch("target_created", () => this.attachTo(info.targetId));
      return;
    }
    if (msg.method === "Target.targetDestroyed") {
      if (this.closeRequested) return;
      const tid = (msg.params as { targetId?: string }).targetId;
      // 登记的当前 tab 自己没了才清登记：换挂中旧 tab 被关（skill open 的 close→create、popup 之后关旧页）时新 tab 仍是有效的
      // 登记，清掉它会让这段窗口里加入的 viewer 读不到、各挑各的（review #8 major）。换挂中的新 tab 没了 ⇒ attach 失败那一路重找
      if (tid) this.who.forgetTarget(tid);
      if (!tid || tid !== this.attachedTargetId) return;
      this.attachedTargetId = null;
      this.cdpSessionId = null;
      this.casting = false;
      if (!this.started) {
        this.startupLost = true; // 起流还没完成：start() 自己兜底（见 startupLost）
        return;
      }
      this.queueSwitch("target_destroyed", () => this.reacquireTarget());
      return;
    }
    // 页面级事件只认当前 attach 的 session（切换后旧 target 可能还活着——popup 场景）
    if (msg.sessionId && msg.sessionId !== this.cdpSessionId) return;
    if (msg.method === "Page.screencastFrame") {
      this.lastFrameAt = Date.now();
      const params = msg.params as { data: string; sessionId: number; metadata?: { deviceWidth?: number; deviceHeight?: number } };
      // 上游无条件 ack（不憋 Chrome）；下行按 viewer ack 流控，排队有界、满了丢最老的（FrameQueue）。
      // w/h = 远端 viewport 的 CSS px（客户端拿它做指针坐标映射，与像素分辨率无关）。
      if (this.cdpSessionId) {
        void this.send("Page.screencastFrameAck", { sessionId: params.sessionId }, this.cdpSessionId).catch(() => {});
      }
      if (typeof params.data === "string") {
        this.tally.framesIn++;
        // 让位后（`deactivated`）Page.stopScreencast 还排在 switchChain 上、或还没到 Chrome 的那段时间里来的帧：上游照 ack（上面），
        // 这台设备不再收 —— 不然两台会同时出画面（review #3 minor）
        if (!this.active) return;
        this.frames.push({ data: params.data, w: params.metadata?.deviceWidth ?? 0, h: params.metadata?.deviceHeight ?? 0 });
      }
      return;
    }
    if (msg.method === "Page.frameNavigated") {
      const frame = (msg.params as { frame?: { parentId?: string; url?: string } }).frame;
      if (frame && !frame.parentId) void this.pushNavState(frame.url ?? "");
    }
    if (msg.method === "Page.navigatedWithinDocument") {
      // SPA pushState/replaceState 同样改导航历史（back/forward 可用性会翻），frameNavigated 不发
      const url = (msg.params as { url?: string }).url;
      void this.pushNavState(url ?? "");
    }
  }

  /** 导航后告知 viewer 新 URL + 历史可用性。URL 一律用事件自带的（历史查询失败也不丢
   *  URL 更新——那种情况下发不带 flags 的 state，客户端保持上一次的按钮态）。 */
  private async pushNavState(url: string): Promise<void> {
    const sid = this.cdpSessionId;
    if (!sid) return;
    const nav = (await this.send("Page.getNavigationHistory", {}, sid).catch(() => null)) as NavHistory | null;
    if (this.closed || this.cdpSessionId !== sid) return; // 等待期间换挂/拆场，别发旧 target 的读数
    this.sendViewer(nav ? { t: "state", url, ...navFlags(nav) } : { t: "state", url });
  }

  /** `fromState`：浏览器态模块发的（存档读写用这条连接时经它的适配器进来）。它的建页 / attach 请求超时之后归 `lateState` 收尾。 */
  private send(method: string, params: Record<string, unknown> = {}, sessionId?: string, fromState = false): Promise<Record<string, unknown>> {
    const up = this.up;
    const timeoutMs = cdpTimeoutMs();
    const late = fromState && LateStateCalls.tracks(method);
    // 四条失败路**都**带结构化事实（T190）：上游没开这一路 elapsedMs 如实为 0（还没等过）,
    // 不编一个像模像样的数字。
    if (!up || up.readyState !== WebSocket.OPEN) {
      return Promise.reject(cdpError("upstream not open", { method, errClass: "not_open", timeoutMs, elapsedMs: 0 }));
    }
    // 在途的加上迟到未回的到了上限 ⇒ 这条连接上不再发新的建页 / attach：这一次按超时拒掉（没有发出去，elapsedMs 如实为 0），
    // 事实里写明是被上限挡下的、上限几条、占着几条（失败行原样带出）
    if (late && !this.lateState.admits()) {
      return Promise.reject(cdpError(`cdp timeout: ${method}`, { method, errClass: "cdp_timeout", timeoutMs, elapsedMs: 0, refused: "late_state_calls", limit: LATE_STATE_CALLS_MAX, outstanding: this.lateState.outstanding }));
    }
    const id = ++this.seq;
    const startedAt = Date.now();
    return new Promise((res, rej) => {
      this.pending.set(id, { res, rej, method, startedAt });
      up.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
      if (late) this.lateState.sent(id, method); // 真发出去了才记：没发成的那一条不占名额
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          if (late) this.lateState.timedOut(id);
          rej(cdpError(`cdp timeout: ${method}`, { method, errClass: "cdp_timeout", timeoutMs, elapsedMs: Date.now() - startedAt }));
        }
      }, timeoutMs).unref?.();
    });
  }

  private sendViewer(frame: Record<string, unknown>): void {
    this.sendViewerRaw(JSON.stringify(frame));
  }

  private sendViewerRaw(raw: string): void {
    if (this.viewer.readyState === WebSocket.OPEN) {
      this.tally.sentToViewer++;
      this.viewer.send(raw);
    }
  }

  private teardown(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    if (this.stateTimer) clearInterval(this.stateTimer);
    this.stateTimer = null;
    this.stateEvents.clear();
    const sid = this.cdpSessionId;
    const up = this.up;
    if (up && up.readyState === WebSocket.OPEN && sid) {
      // 尽力清场：停流 + 撤 viewport 覆盖（AI 接手时按自己的 viewport 重设），然后收自己的 ws。
      // target/Chrome 留给后端 —— 这就是"自己的电脑"跨会话延续的语义。
      try {
        up.send(JSON.stringify({ id: ++this.seq, method: "Page.stopScreencast", params: {}, sessionId: sid }));
        up.send(JSON.stringify({ id: ++this.seq, method: "Emulation.clearDeviceMetricsOverride", params: {}, sessionId: sid }));
      } catch {
        /* best effort */
      }
    }
    // T190 · 折叠账在关连接前冲刷：最后一串的汇总不许随连接一起消失（那就是"折叠丢账"）。
    // T306 · 冲刷在清掉在途请求之前：汇总行的 `pendingCdp` 是关连接那一刻真实的在途数。
    this.folder.flush();
    // 在途请求的账**当场记**：它们的 reject 处理器是微任务，跑到时 close 行早打完了。
    // 这些失败是"关连接"的常态 —— 记数不告警，逐条 WARN 正是本 item 要消灭的形状。
    this.tally.failures += this.pending.size;
    if (this.pending.size > 0) this.failedBy["inflight"] = (this.failedBy["inflight"] ?? 0) + this.pending.size;
    for (const [, p] of this.pending) p.rej(cdpError("liveview closed", { method: p.method, errClass: "closed", timeoutMs: cdpTimeoutMs(), elapsedMs: Date.now() - p.startedAt }));
    this.pending.clear();
    setTimeout(() => up?.close(), 150).unref?.();
    if (this.viewer.readyState === WebSocket.OPEN) this.viewer.close();
    this.session.end("liveview closed", {
      ...this.viewerFields(),
      viewers: this.viewersNow(),
      reason,
      ms: (this.viewerClosedAt ?? Date.now()) - this.openedAt,
      ...this.tally,
      ...(this.tally.actions > 0 ? { actionsBy: { ...this.actionsBy } } : {}),
      ...(this.tally.failures > 0 ? { failedBy: { ...this.failedBy } } : {}),
      droppedFrames: this.frames.dropped,
      // 2026-10-17 · 流控读数：ack 往返 p50 / p95、关连接那一刻的窗口与画质档、换过几次档、帧是不是二进制、关时是不是活跃 viewer
      ...this.flow.percentiles(),
      window: this.frames.window,
      quality: this.qualityLevel,
      qualityChanges: this.flow.levelChanges,
      binary: !!this.opts.binary,
      active: this.active,
      ...(this.viewport.width > 0 ? { viewport: { ...this.viewport } } : {}),
      targetId: this.attachedTargetId,
    });
  }
}

/** A2-2 · viewer 帧的单帧上限：只有输入事件（text 截到 4096 字）、视口与导航，1 MiB 绰绰有余（`ws` 缺省 100 MiB）。 */
export const LIVEVIEW_WS_MAX_PAYLOAD = 1024 * 1024;
/** 2026-10-30 自节点 review#3 · 被踢的 viewer 等对端回 close 握手的上限：过了还没关上 ⇒ terminate（`ws` 自己要等 30 s）。 */
export const LIVEVIEW_REVOKE_GRACE_MS = 2_000;

/**
 * 2 小时没有活动就关 viewer：这条 viewer 的最后真人输入与这只浏览器的最后 agent 活动（席位的 `/internal/browser-state`，
 * cloak-browser-state.ts `lastAgentBrowserActivity`）都早于这么久 ⇒ 关。之后 cloak-reaper 的同一条 2 小时规则把浏览器收掉（lv-* 先存登录态）。
 * 镜像 skills/cloak-browser/cloak-reaper.mjs `IDLE_RELEASE_MS`（跨包不 import；`smoke:liveview-path` 核两边相等）。
 */
export const LIVEVIEW_IDLE_MS = 2 * 60 * 60_000;
/** 空闲扫描的间隔。 */
export const LIVEVIEW_IDLE_SWEEP_MS = 60_000;
/** 因空闲被关时发给客户端的 `err` 码（web LiveViewCard 换成专门的那句）。 */
export const LIVEVIEW_IDLE_CODE = "idle_released";
/** 因空闲被关的 close 码（4401 之外的私有码；客户端只看上面那条 err）。 */
const LIVEVIEW_IDLE_CLOSE = 4408;

export interface LiveViewIdleOptions {
  /** 冒烟注入：时钟、这只浏览器最后一次 agent 活动、扫描间隔（0 ⇒ 不起定时器，冒烟直接调 `sweepIdle`）。 */
  now?: () => number;
  agentActivity?: (fingerprint: string) => number | null;
  sweepMs?: number;
}

/** 一条 viewer 连接的登记：握手的票、是谁、踢它的口（置位 + auth.err + 4401 + 当场清场 + 宽限后 terminate）、空闲时关它的口。 */
interface ViewerEntry {
  token: string;
  userId: string;
  revoke: () => void;
  conn: LiveViewConn;
  fp: string;
  connId: string;
  idleClose: () => void;
}

export class LiveViewManager {
  readonly wss = new WebSocketServer({ noServer: true, maxPayload: LIVEVIEW_WS_MAX_PAYLOAD });
  /** T229 grade#1 · 每条 viewer 连接握手用的票 —— 登出删票时要能按票找到它踢掉（与 Hub 同一条纪律）。
   *  2026-10-30 自节点 review#2 · 连带记人：账号变动按人踢（`revokeUser`），不靠 Hub 上碰巧同票的连接。 */
  private readonly viewers = new Map<WebSocket, ViewerEntry>();
  /** T316 ① · 指纹 → 此刻开着的 viewer 连接（并发数的唯一来源；连接关了就摘）。 */
  private readonly byFp = new Map<string, Set<LiveViewConn>>();
  /** 指纹 → 「选 target」的串行链（review #6）：同指纹并发起流 / 重找的选择一条接一条跑，前一条选定即登记后下一条才去选。 */
  private readonly selectChains = new Map<string, Promise<void>>();
  /** 指纹 → 「当前 tab」登记（最近一次被选定 / 换挂到的 target）；最后一条 viewer 关掉就清。 */
  private readonly currentByFp = new Map<string, string>();
  /** 2026-10-17 · 指纹 → 此刻收画面的那一条 viewer（新开的 / 有输入的 / 点了「在这里看」的）；它关掉就把最近活跃过的另一条接上。 */
  private readonly activeByFp = new Map<string, LiveViewConn>();

  private readonly now: () => number;
  private readonly agentActivity: (fingerprint: string) => number | null;

  /** `upstream`：生产 = 接入端的 `cloak` 隧道（studio.ts 给 `agentCloakUpstream`）。 */
  constructor(private readonly upstream: CloakUpstream, private readonly stateConfig?: { modulePath: string; stateDir: string }, idle: LiveViewIdleOptions = {}) {
    this.now = idle.now ?? Date.now;
    this.agentActivity = idle.agentActivity ?? lastAgentBrowserActivity;
    const sweepMs = idle.sweepMs ?? LIVEVIEW_IDLE_SWEEP_MS;
    if (sweepMs > 0) setInterval(() => this.sweepIdle(), sweepMs).unref();
  }

  /** 关掉 2 小时没有活动的 viewer（见 `LIVEVIEW_IDLE_MS`）；回关掉的条数。 */
  sweepIdle(): number {
    const now = this.now();
    let n = 0;
    for (const v of [...this.viewers.values()]) {
      const agentAt = this.agentActivity(v.fp);
      const last = Math.max(v.conn.lastInputAt, agentAt ?? 0);
      if (now - last < LIVEVIEW_IDLE_MS) continue;
      n += 1;
      log.info("liveview viewer closed after 2 hours without activity", { user: v.userId, fp: v.fp, connId: v.connId, inputIdleMs: now - v.conn.lastInputAt, agentIdleMs: agentAt == null ? null : now - agentAt });
      v.idleClose();
    }
    return n;
  }

  /**
   * T229 grade#1 · 票作废传到 **每一条** 持票 WS —— `/ws/liveview` 与 `/ws` 用的是同一张票，
   * 此前只有 Hub 会被踢，LiveView 的 viewer 带着已删的票还能一直看。与 Hub.revokeToken 同一帧、同一 close 码。
   */
  revokeToken(token: string): number {
    let n = 0;
    // 踢的时候当场清场（从表里摘掉）⇒ 先拍一份再走
    for (const v of [...this.viewers.values()]) {
      if (v.token !== token) continue;
      n += 1;
      v.revoke();
    }
    return n;
  }

  /**
   * 2026-10-30 自节点 review#2 · 按人作废：删人 / owner 重置密码 / 本人改密之后，此人**每一条** viewer 都 auth.err + 4401
   * （与 revokeToken 同帧同码）。从前只踢 Hub 上被踢连接的同票 viewer —— 单开 `/ws/liveview`、没有 `/ws` 的那条带着已删的票照看照操作。
   * `exceptToken` = 持这张票的 viewer 不动（本人改密留住正在用的这台）。回踢掉的条数。
   */
  revokeUser(userId: string, opts: { exceptToken?: string | null } = {}): number {
    let n = 0;
    for (const v of [...this.viewers.values()]) {
      if (v.userId !== userId) continue;
      if (opts.exceptToken && v.token === opts.exceptToken) continue;
      n += 1;
      v.revoke();
    }
    if (n) log.info("liveview viewers revoked", { user: userId, closed: n });
    return n;
  }

  /**
   * 2026-10-30 自节点 review#3 · 踢一条 viewer：先同步置位（之后到的帧一律不处理 —— 对端扣着 close 握手不回，ws 在 CLOSING 照样 emit message），
   * 再发 auth.err + close 4401，**当场**清场（摘表、关上游、交接活跃 viewer；不等 `close` 事件），宽限 `LIVEVIEW_REVOKE_GRACE_MS` 后还没关上 ⇒ terminate。
   */
  private signOut(ws: WebSocket, markRevoked: () => void, cleanup: () => void, who: { userId: string; connId: string }): void {
    markRevoked();
    try {
      ws.send(JSON.stringify({ t: "auth.err", message: "Session expired. Please sign in again." }));
    } catch {
      /* already closing */
    }
    try {
      ws.close(4401, "unauthorized");
    } catch {
      /* already closing */
    }
    cleanup();
    const t = setTimeout(() => {
      if (ws.readyState === WebSocket.CLOSED) return;
      log.info("liveview revoked viewer terminated (no close handshake)", { user: who.userId, connId: who.connId, graceMs: LIVEVIEW_REVOKE_GRACE_MS });
      ws.terminate();
    }, LIVEVIEW_REVOKE_GRACE_MS);
    t.unref?.();
  }

  matches(url: string): boolean {
    return url === PATH || url.startsWith(PATH + "?");
  }

  /** 2026-10-17 · 把同指纹的活跃 viewer 换成 `conn`：原来那条停流并收到「正在另一台设备上显示」，`conn` 起流。已是活跃 ⇒ 幂等。 */
  private activate(fp: string, conn: LiveViewConn): void {
    const prev = this.activeByFp.get(fp);
    if (prev === conn) return;
    this.activeByFp.set(fp, conn);
    if (prev) {
      prev.deactivated(conn.platform);
      log.info("liveview active viewer switched", { fp, from: prev.platform, to: conn.platform, viewers: this.byFp.get(fp)?.size ?? 0 });
    }
    conn.activated();
  }

  /** main.ts 在 upgrade 路由里先 authenticate 再调这里 —— user 是已鉴权身份，
   *  指纹只从它推导，请求里没有任何"指定别人浏览器"的口子。 */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, user: User, token: string): void {
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      const fp = liveViewFingerprint(user.id);
      // T316 ① · viewer 归属：客户端自报的 platform / clientId（与 /ws 同一套查询串，老客户端 ⇒ unspecified）、连接 id、同指纹并发 viewer 数
      const client = parseClientIdentity(req.url);
      const connId = randomBytes(4).toString("hex");
      // 2026-10-17 · `?fmt=bin`（web）⇒ 帧走二进制；没带（iOS / 老客户端）⇒ 文本 JSON，逐字节同从前
      const binary = new URL(req.url ?? "/", "http://x").searchParams.get("fmt") === "bin";
      const peers = this.byFp.get(fp) ?? new Set<LiveViewConn>();
      this.byFp.set(fp, peers);
      // 名册 / 登记一律按调用那一刻的 `byFp` 取，不抓这一帧的 `peers`：最后一条 viewer 断开后名册会被删掉再为顶替者重建，
      // 旧连接（关闭存档没落地、上游还活着）迟到的选择若还按旧名册写登记、通知旧名册，顶替者就被带到别的 tab（review #14 major）。
      // 登记只接受此刻名册里的连接写。
      const livePeers = (): Set<LiveViewConn> | undefined => this.byFp.get(fp);
      const conn: LiveViewConn = new LiveViewConn(ws, this.upstream, fp, user.id, this.stateConfig, {
        connId,
        client,
        viewersOf: () => livePeers()?.size ?? 0,
        currentTarget: (): string | null => this.currentByFp.get(fp) ?? null,
        publishTarget: (targetId: string): void => {
          const live = livePeers();
          if (!live || !live.has(conn)) return;
          if (this.currentByFp.get(fp) === targetId) return;
          this.currentByFp.set(fp, targetId);
          for (const c of live) if (c !== conn) c.followCurrent();
        },
        forgetTarget: (targetId: string): void => {
          const live = livePeers();
          if (!live || !live.has(conn)) return;
          if (this.currentByFp.get(fp) === targetId) this.currentByFp.delete(fp);
        },
        selectTarget: <T>(task: () => Promise<T>): Promise<T> => {
          const prev = this.selectChains.get(fp) ?? Promise.resolve();
          const run = prev.then(task, task); // 前一条选失败也不卡住后面的
          const settled = run.then(() => undefined, () => undefined);
          this.selectChains.set(fp, settled);
          void settled.then(() => { if (this.selectChains.get(fp) === settled && peers.size === 0) this.selectChains.delete(fp); });
          return run;
        },
        claimActive: (): void => {
          if (livePeers()?.has(conn)) this.activate(fp, conn);
        },
      }, { binary, now: this.now });
      peers.add(conn);
      this.activate(fp, conn); // 新开的卡片就是人正在看的那台：它收画面，同指纹别的连接停流
      // 2026-10-30 自节点 review#3 · 被踢 ⇒ 这一位当场置上，message 回调第一行就挡；清场只跑一次（踢的那一刻或 close，谁先谁跑）
      let revoked = false;
      let cleaned = false;
      const cleanup = (): void => {
        if (cleaned) return;
        cleaned = true;
        this.viewers.delete(ws);
        conn.close();
        peers.delete(conn);
        if (peers.size === 0 && this.byFp.get(fp) === peers) {
          this.byFp.delete(fp);
          this.selectChains.delete(fp);
          this.currentByFp.delete(fp);
          this.activeByFp.delete(fp);
        } else if (this.activeByFp.get(fp) === conn) {
          // 活跃的那条走了：最近活跃过的另一条接上（它的 target 还挂着，起流即可）
          this.activeByFp.delete(fp);
          let next: LiveViewConn | null = null;
          for (const c of this.byFp.get(fp) ?? []) if (!next || c.lastActiveAt > next.lastActiveAt) next = c;
          if (next) this.activate(fp, next);
        }
      };
      this.viewers.set(ws, {
        token,
        userId: user.id,
        revoke: () => this.signOut(ws, () => (revoked = true), cleanup, { userId: user.id, connId }),
        conn,
        fp,
        connId,
        idleClose: () => {
          revoked = true; // 之后到的帧不再驱动浏览器
          conn.notifyIdleReleased();
          try {
            ws.close(LIVEVIEW_IDLE_CLOSE, "idle");
          } catch {
            /* already closing */
          }
          cleanup();
        },
      });
      conn.session.stage("liveview open", { connId, platform: client.platform, clientId: client.clientId, viewers: peers.size }); // 会话段的起始行（user / fp 是段的身份格）
      ws.on("message", (raw) => {
        if (revoked) return;
        conn.handleViewerMessage(raw).catch((err) => conn.noteHandlerFailure(err));
      });
      ws.on("close", cleanup);
      ws.on("error", () => conn.close());
      conn.start().catch((err) => {
        log.warn("liveview start failed", { user: user.id, fp, err: String(err) });
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ t: "err", code: err instanceof BrowserStateUnavailableError ? "browser_state_unavailable" : "backend_unreachable", message: String(err) }));
          ws.close();
        }
      });
    });
  }
}
