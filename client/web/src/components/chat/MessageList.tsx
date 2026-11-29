import { createContext, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type AnchorHTMLAttributes, type MouseEvent, type ReactElement, type RefObject } from "react";
import ReactMarkdown, { defaultUrlTransform } from "react-markdown";
import { aideWelcomeLines, aiActiveInRoom, api, attachmentHref, chatFaceOf, DEFAULT_CHAT_ROOM, isAiAuthorId, isAiMention, isMyAide, isPeerContinuation, isPendingChatMessage, isStaffShared, loadOlderMessages, parseStaffRoom, peerSenderName, peerSuggestionOf, isFileLinkForm, projectFileOfLink, projectMembers, replyOutputOnScreen, roomOfMessage, splitMentions, stripLeadingGenkiAIMention, translateGroups, uniqueMentionNames, useActiveProjectStore, useAuthStore, useMinLoading, useMixedLangTeam, useProjectsStore, useSmoothText, useStaffStore, useTeamsStore, useToastStore, useTranslateToggle } from "@genkiai-studio/shared";
import type { AttachmentRef, ChatMessage, TranslateGroup } from "@genkiai-studio/shared";
import { partsToolCount, readReplyParts, replyGroups, tickerText, toolGroupOpen, type ReplyGroup, type ReplyPart } from "@genkiai-studio/shared/reply-parts";
import { timeShort } from "../common/ui.js";
import {
  IcoActivity,
  IcoAlertTriangle,
  IcoBell,
  IcoChevronUp,
  IcoCircleCheck,
  IcoClip,
  IcoClock,
  IcoCronClock,
  IcoFlag,
  IcoImage,
  IcoMic,
  IcoPause,
  IcoPin,
  IcoPlay,
  IcoQueue,
  IcoRefreshCw,
  IcoStop,
} from "../common/icons.js";
import { fmtSize, IMG_EXTS, ImageLightbox, openAuthedFile } from "./attachment-viewers.js";
import { HtmlPanelBlock } from "./HtmlPanelBlock.js";
import { panelMetaOf } from "@genkiai-studio/shared/panel";
import { t } from "../../i18n.js";
import { LangToggle } from "../common/LangToggle.js";
import { remarkGfmSafe } from "../../lib/markdown-gfm.js";
import { replySpeechSources } from "../../lib/speech-source.js";
import { speechRoomKey } from "../../lib/speech-player.js";
import { SpeechKey } from "./SpeechBar.js";

/** 助手统一昵称（历史消息可能仍存旧名 "GenkiAI"，展示时归一到这个）。 */
const AI_NAME = "GenkiAI";
const LEGACY_NOTICE_PREFIXES = [
  { mark: "🔄", tone: "info", icon: "refresh" },
  { mark: "♻️", tone: "info", icon: "refresh" },
  { mark: "⏹️", tone: "danger", icon: "stop" },
  { mark: "⏹", tone: "danger", icon: "stop" },
  { mark: "⏸️", tone: "paused", icon: "pause" },
  { mark: "⏸", tone: "paused", icon: "pause" },
  { mark: "⚠️", tone: "warn", icon: "alert" },
  { mark: "⚠", tone: "warn", icon: "alert" },
  { mark: "❌", tone: "danger", icon: "alert" },
  { mark: "✅", tone: "success", icon: "check" },
  { mark: "▶️", tone: "running", icon: "play" },
  { mark: "▶", tone: "running", icon: "play" },
  { mark: "🏁", tone: "success", icon: "flag" },
  { mark: "📌", tone: "success", icon: "pin" },
  { mark: "📋", tone: "info", icon: "queue" },
] as const;

type NoticeTone = "info" | "success" | "warn" | "danger" | "paused" | "running";
type NoticeIcon = "activity" | "alert" | "check" | "flag" | "pause" | "pin" | "play" | "queue" | "refresh" | "stop";
type NoticeUi = { tone: NoticeTone; icon: NoticeIcon; text: string };

/** 链接的 `file://` 与「文件名:行号」写法先放行给 SafeMarkdownLink 认项目文件（默认过滤会把它们清成空），其余照旧。 */
function chatUrlTransform(url: string, key: string): string {
  return key === "href" && isFileLinkForm(url) ? url : defaultUrlTransform(url);
}

/** 聊天正文的 Markdown（导出：任务 Logs 的行与回复串用同一个渲染，T350）。 */
export const Markdown = memo(function Markdown({ text }: { text: string }) {
  return (
    <div className="md">
      <ReactMarkdown remarkPlugins={[remarkGfmSafe]} urlTransform={chatUrlTransform} components={{ a: SafeMarkdownLink }}>
        {text}
      </ReactMarkdown>
    </div>
  );
});

function SafeMarkdownLink({ href, children, ...props }: AnchorHTMLAttributes<HTMLAnchorElement>) {
  const push = useToastStore((s) => s.push);
  const projectId = useActiveProjectStore((s) => s.projectId);
  const projectPath = useProjectsStore((s) => s.projects.find((p) => p.id === projectId)?.path ?? "");
  const url = typeof href === "string" ? href : "";
  // 指向项目文件的链接（Codex 爱写本机绝对路径，2026-10-13 Ethan「查看反编译结果」打不开）：单击就走鉴权的 /file 打开，与文件 chip 同一条路
  const file = projectPath ? projectFileOfLink(url, projectPath) : null;
  const onClick = (e: MouseEvent<HTMLAnchorElement>) => {
    e.preventDefault();
    e.stopPropagation();
    if (url.startsWith("#")) {
      // 页内锚点（remark-gfm 的脚注）：在本条消息里跳过去；每条消息的脚注 id 相同，所以只在本条里找
      e.currentTarget.closest(".md")?.querySelector(`[id="${CSS.escape(url.slice(1))}"]`)?.scrollIntoView({ block: "nearest", behavior: "smooth" });
      return;
    }
    if (file && projectId) {
      openAuthedFile(`/api/projects/${encodeURIComponent(projectId)}/file?path=${encodeURIComponent(file)}`, file.split("/").pop() ?? file, push);
      return;
    }
    if (!/^[a-z][a-z0-9+.-]*:/i.test(url) || /^file:/i.test(url)) {
      push({ tone: "error", text: t("messages.linkNotInProject") });
      return;
    }
    if (!e.metaKey && !e.altKey) {
      push({ tone: "info", text: t("messages.ctrlClickLink") });
      return;
    }
    if (!isSafeLink(url)) {
      push({ tone: "error", text: t("messages.linkBlocked") });
      return;
    }
    window.open(url, "_blank", "noopener,noreferrer");
  };
  return (
    <a {...props} href={url} target="_blank" rel="noreferrer" title={file ?? t("messages.ctrlClickLink")} onClick={onClick}>
      {children}
    </a>
  );
}

function isSafeLink(href: string): boolean {
  if (!href) return false;
  try {
    // 只认写全的网址：相对路径补成 Studio 自己的地址打开没有意义（项目文件上面已经单独处理）
    const url = new URL(href);
    return url.protocol === "http:" || url.protocol === "https:" || url.protocol === "mailto:";
  } catch {
    return false;
  }
}

/** 快照加载动画：2×2 网格三个方块轮流滑进空位（视觉复刻 SVG Spinners by Utkarsh
 *  Verma, MIT 的 SMIL 原版；12 步 × 0.2s linear 循环）。不用 SMIL —— Chrome 对
 *  React 运行中动态插入的 SMIL 不启动播放（icons.tsx IcoSpinner 同一实测坑），
 *  改为 CSS keyframes 驱动三个 span，样式在 app.css `.blocks-spinner`。 */
function ChatLoadingBlocks() {
  return (
    <div className="blocks-spinner">
      <span />
      <span />
      <span />
    </div>
  );
}

export function MessageList({ onSuggest }: { onSuggest?: (text: string) => void } = {}) {
  const allMessages = useActiveProjectStore((s) => s.messages);
  const activeRoom = useActiveProjectStore((s) => s.activeChatRoom);
  // 多标签页：只画属于当前标签页的消息/草稿/滚动位（staff 房 2026-08-30 起同样分页，
  // 消息恒无 room —— 全量通过，行为与改动前一致）
  const messages = useMemo(() => allMessages.filter((m) => roomOfMessage(m) === activeRoom), [allMessages, activeRoom]);
  const rawDraft = useActiveProjectStore((s) => s.draft);
  const draft = rawDraft && (rawDraft.room ?? DEFAULT_CHAT_ROOM) === activeRoom ? rawDraft : null;
  const turn = useActiveProjectStore((s) => s.turn);
  const rawLiveTool = useActiveProjectStore((s) => s.liveTool);
  const liveTool = rawLiveTool && (rawLiveTool.room ?? DEFAULT_CHAT_ROOM) === activeRoom ? rawLiveTool : null;
  const loading = useActiveProjectStore((s) => s.loading);
  // 翻页耗尽位按页（audit#1 major）：别的页翻到底不再误锁本页
  const exhausted = useActiveProjectStore((s) => s.historyExhaustedRooms.has(s.activeChatRoom));
  const projectId = useActiveProjectStore((s) => s.projectId);
  const mixedLang = useMixedLangTeam(projectId);
  const aiTyping = useActiveProjectStore((s) => s.aiTyping);
  const aiTypingRoom = useActiveProjectStore((s) => s.aiTypingRoom);
  const asks = useActiveProjectStore((s) => s.asks);
  const me = useAuthStore((s) => s.user);
  // 化繁为简 P1 · 席位房间空态要认得出「这是不是我的 Aide」（欢迎词分支）
  const staffRoomId = projectId ? parseStaffRoom(projectId) : null;
  const staffSeat = useStaffStore((s) => (staffRoomId ? s.staffs.find((x) => x.id === staffRoomId) : undefined));
  // `.msgs` 上的 `staff-room` 类只是「这是席位房」的标记（app.css 里现在没有按它排版的规则；壁纸 2026-10-17 删掉）。
  // @ 高亮名单：与 Composer 的候选**同一口径**（能 @ 出谁，才会给谁加蓝）。
  // 在列表顶层算一次往下传，而不是每条消息各算一遍。
  const project = useProjectsStore((s) => s.projects.find((p) => p.id === projectId));
  const teams = useTeamsStore((s) => s.teams);
  const activeTeamId = useTeamsStore((s) => s.activeTeamId);
  const mentionNames = useMemo(
    () => uniqueMentionNames(projectMembers(project, teams, activeTeamId).map((m) => m.name)),
    [activeTeamId, project, teams],
  );

  const scrollRef = useRef<HTMLDivElement>(null);
  // 贴底自动滚。判据只认 ref；改它一律经 setPinnedNow（ref 与 state 同时改），不在渲染时从 state 回写。
  // 往上翻时 ref 必须当场变：同一帧里 ResizeObserver 排在 scroll 事件之后、React 重渲之前回调，
  // 流式输出时它按旧值把刚往上翻的人钉回底部（2026-10-07 Ethan）
  const [pinned, setPinned] = useState(true);
  const pinnedRef = useRef(true);
  const setPinnedNow = useCallback((next: boolean) => {
    pinnedRef.current = next;
    setPinned(next);
  }, []);
  const tailKeyRef = useRef("");
  const lastIdRef = useRef<{ project: string | null; id: string }>({ project: null, id: "" });
  const ownTailRef = useRef<{ id: string; at: number } | null>(null);

  // 快照加载中且无缓存可画 → 中心加载动画；一旦露出至少停留 500ms 防闪
  const showLoading = useMinLoading(loading, 500);

  const showDraft = !!draft?.text;
  const lastMessage = messages[messages.length - 1];
  const lastMessageIsMine = !!lastMessage && (lastMessage.authorId === me?.id || lastMessage.meta?.local === true);
  // 折叠判据的尾巴另取：跳过 ask/answer 无脸提示行（foldPrev）——用户点完 ask 卡后
  // AI 续播的草稿/滚动位不因卡片被当成"换了发言人"而闪出头像。
  const lastSpeaker = foldPrev(messages, messages.length);
  // 二调（多标签页）：三点/等卡占位全部按**当前页**判——aiTypingRoom（对话席）与
  // turn.room（引擎席）是两席各自的归页事实源，新建的空白页不再跟着转。
  const aiHere = aiActiveInRoom({ turn, aiTyping, aiTypingRoom }, activeRoom);
  // 等卡占位：2026-09-16 起这个房间的卡不分 room 全弹在聊天窗口（AskCards 一条队），「卡还没到」= 一张都没有。
  const waitingForAskCard =
    turn.activity === "waiting_user" && (turn.room ?? DEFAULT_CHAT_ROOM) === activeRoom && asks.length === 0;
  // 三点只在这一段回复还什么都看不见时出现；本轮产出一旦上屏就不许回来（bugfind #6）。
  // **原来这里的守卫只与 engineBusyOrQueued 相乘、没盖住 aiTyping**，而 MAINTAIN 那条路
  // （对话助手）恰恰是 aiTyping 当载体、`turn.turnId` 为空 —— 所以 web 在主项目里同样会闪。
  // 现在两端共用 shared 的 replyOutputOnScreen（它把"没有 turn.turnId"这一路也算进去了）。
  const showThinking = !showDraft && (waitingForAskCard || (aiHere && !replyOutputOnScreen(turn, messages)));
  // 工具滚动位在场时它就是"在干活"的指示，三点让位（工具打头的轮不再只有三点可看）。
  // 2026-08-26（Meng 指令·交替显示）：滚动位只在**当前工具组还开着**时在场——正文一接管
  // （流式草稿上屏 / 本轮消息的 parts 已以正文收尾），滚动位让位给消息里的组总结行
  // （`N tool calls · Xs`），下一次工具再点亮一行新的。
  // 2026-09-26（Ethan 报：ask 作答 / 补充之后 tools 刷新不见了）：帧带 msgId 时按**那条消息的 id** 找——切段后的新段
  // 在首段正文前不发布（B18），按「同轮最新 AI 文本消息」找会摸到旧消息（工具组已收口）⇒ 滚动位被判成该让位，
  // 新段的工具全程不可见、直到下一段正文上屏。id 不在时间线上 = 该段还没上屏 ⇒ 独立行；老服务端不带 msgId 时回落旧判据。
  const liveToolMsg = liveTool
    ? liveTool.msgId
      ? messages.find((m) => m.id === liveTool.msgId)
      : [...messages].reverse().find((m) => m.turnId === liveTool.turnId && isAiAuthorId(m.authorId) && m.kind === "text")
    : undefined;
  const showTicker = !!liveTool && !showDraft && (!liveToolMsg || toolGroupOpen(readReplyParts(liveToolMsg.meta)));
  const tailKey = showTicker && liveTool ? `tool:${liveTool.turnId}:${liveTool.seq}` : showDraft && draft ? `draft:${draft.turnId}` : showThinking ? `thinking:${turn.activity}:${turn.queued}:${aiTyping}:${waitingForAskCard}` : (lastMessage?.id ?? "");

  // ── 「翻译」翻面后按钮原地不动（2026-09-22 Ethan；iOS `chat/translateAnchor.ts` 同口径）────────────
  // 按钮在行的**底边**（气泡 meta 行左端 / AI 行正文下方，2026-10-17 Ethan）：翻面改的是它上方的正文，按钮在内容里的 y
  // 跟着行高差移动 ⇒ 守住按钮 = 点下去时记下按钮在内容里的 y（markTranslateRow），翻面落地后量出新 y，
  // scrollTop 从翻面前的值挪过同一段差。会把它带走的另有两件事：
  // ① 贴底时 ResizeObserver 把变长的内容钉回底部；② 目标 scrollTop 超出新上限被浏览器夹回去。
  // ① 让这一次的钉底让路；② 在内容底下垫一段临时留白顶上这段差（只留此刻还需要的那么多，翻回原文时先吃掉留白）。
  const lastScrollTopRef = useRef(0);
  // 点下翻译钮那一刻按钮在**内容**里的 y（与滚到哪无关）；翻面落地时与新 y 相减就是按钮的位移。
  // **每颗钮各记一份**（audit baee78e9 #1 major）：几组译文可以同时在路上（busy 按组算），共用一个槽时先回来的那组
  // 会拿别组的坐标算补偿、还把别组的记号吃掉。`end` = 这颗钮所在翻译组最末一行的底边在内容里的 y：人类组的钮在组头、
  // 续行在钮下方，落地推下方记号的量是**整组**的增量 = end 的位移，不只是钮的位移（audit 810afb1b #1 major）
  const markedButtonsRef = useRef(new Map<HTMLElement, { y: number; end: number }>());
  const spacerRef = useRef<HTMLDivElement>(null);
  const spacerPxRef = useRef(0);
  // ResizeObserver 上一次看到的内容高度；翻面那次提交拿它判断「内容高度到底变没变」
  const innerHeightRef = useRef(0);
  // 「吞一次」的票：翻面自己引起的那一个内容尺寸事件不钉底。一次性；400ms 只是没等到时的作废期限
  const skipResizeUntilRef = useRef(0);
  const setSpacerPx = useCallback((px: number) => {
    spacerPxRef.current = px;
    if (spacerRef.current) spacerRef.current.style.height = `${px}px`;
  }, []);
  /** 程序化钉底。顺手记下落点：它的 scroll 事件下一帧才派发，期间的翻面不能拿到钉底之前的旧 scrollTop。 */
  const pinToBottom = useCallback((el: HTMLElement) => {
    el.scrollTop = el.scrollHeight;
    lastScrollTopRef.current = el.scrollTop;
  }, []);
  const markTranslateRow = useCallback((button: HTMLElement) => {
    const el = scrollRef.current;
    if (el) markedButtonsRef.current.set(button, { y: buttonContentY(el, button), end: groupEndY(el, button) });
    else markedButtonsRef.current.delete(button);
  }, []);
  // 翻历史 prepend 补偿：loadOlderMessages 在顶部插入旧消息会撑高内容，浏览器不会
  // 替我们锚定（.msgs 已 overflow-anchor:none 防双重补偿）→ 手动把 scrollTop 加回
  // 上方新增的高度。基准用「旧首条 DOM 元素的 offsetTop 差」而非 scrollHeight 差：
  // 等待网络期间底部还会长（他人消息 / 流式 draft / 图片），scrollHeight 差会把
  // 底部增量也算进补偿导致过冲；旧首条的 offsetTop 只受上方插入影响。
  const pendingPrependRef = useRef<{ firstId: string; anchorEl: HTMLElement; anchorTop: number } | null>(null);
  // 这次渲染画的行序：settlePrepend 在行的 layout effect 里（holdTranslateRow）也要用，而行的 effect 先于列表自己的跑
  const renderedRef = useRef(messages);
  renderedRef.current = messages;
  /** prepend 到达 ⇒ 把 scrollTop 加回上方新增的高度（一次性；没到达 / 不是真 prepend 时不做事）。列表的 layout effect 与翻面落地
   *  （holdTranslateRow）都会来：等译文期间翻出来的历史把钮上方撑高了 delta，点钮时记下的坐标（钮 y 与组末行底边 end 都是内容坐标）
   *  也要各加 delta，不然落地量出的位移含 delta —— 一页历史远大于半屏时视口判断拿错位置、不守、钮被自己的增量推走，
   *  一页很矮时守的时候把 delta 再滚一遍（audit 0464cd9c #1）。译文与那一页在同一次提交里落地时行先跑：落地先把这一页算进去，
   *  列表的 effect 再来时已经清掉、不补第二遍。 */
  const settlePrepend = useCallback((el: HTMLElement) => {
    const pending = pendingPrependRef.current;
    if (!pending) return;
    const rows = renderedRef.current;
    const firstId = rows[0]?.id ?? null;
    if (firstId === pending.firstId) return; // prepend 还没到达
    pendingPrependRef.current = null;
    // 旧首条仍在列表且不再是首条 = 真 prepend；切项目/New Chat/快照覆盖不补偿
    if (!firstId || rows.findIndex((m) => m.id === pending.firstId) <= 0 || !pending.anchorEl.isConnected) return;
    const delta = pending.anchorEl.offsetTop - pending.anchorTop;
    if (delta <= 0) return;
    el.scrollTop += delta;
    lastScrollTopRef.current = el.scrollTop;
    const marks = markedButtonsRef.current;
    for (const [button, m] of marks) marks.set(button, { y: m.y + delta, end: m.end + delta });
  }, []);
  const holdTranslateRow = useCallback((button: HTMLElement | null) => {
    const el = scrollRef.current;
    // 同组的每一行翻面时都会来一下，只有挂钮那一行带着按钮；别的行（AI 组的钮在组尾，它上方的续行先跑 layout effect）
    // 不许把记下的坐标吃掉（audit b58750ae #1 major）
    if (!el || !button) return;
    // 与这次翻面同一次提交到达的历史页先算进去（记号与 scrollTop 都加上那一页的高度），再读记号
    settlePrepend(el);
    const marks = markedButtonsRef.current;
    const mark = marks.get(button);
    marks.delete(button);
    // 没带记号的翻面不是从这颗钮点出来的，量不出它的位移 ⇒ 其余记号不动
    if (!mark) return;
    // 按钮上方的正文变了 Δ ⇒ 按钮在内容里挪了 Δ
    const delta = buttonContentY(el, button) - mark.y;
    // 这次翻面把组末行底边推了 shift（= 整组的增量，含钮下方的续行）⇒ 下方的记号（连同它们记的组末行底边）各加 shift，
    // 它们各自翻面时只按自己那一段差守。**不照抄落地后的 DOM 位置**（audit 16e3c063 #1 major）：几组译文在同一次提交里落地时，
    // layout effect 先跑的这一组读到的 DOM 已含别组自己的增量，照抄会让别组落地时算出 0 补偿、钮被自己的增量推走。
    // 钮已不在页上的记号顺手清掉
    const shift = groupEndY(el, button) - mark.end;
    for (const [other, m] of [...marks]) {
      if (!other.isConnected) marks.delete(other);
      else if (button.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_FOLLOWING) marks.set(other, { y: m.y + shift, end: m.end + shift });
    }
    // 翻面前的 scrollTop 取记下的那份：此刻（layout effect）读 el.scrollTop 会触发布局，拿到的已是被夹过的值
    const want = lastScrollTopRef.current;
    // 按钮翻面前不在视口里（译文回来时人早滚走了）⇒ 不守：贴底时照旧由 ResizeObserver 钉回底部，
    // 不然会把正在看的最新消息整体推下去、还顺手解了钉
    const buttonY = mark.y - want;
    if (buttonY < -1 || buttonY > el.clientHeight) return;
    // scrollTop 跟着挪同一段 Δ，按钮就留在屏幕原处
    const target = Math.max(0, want + delta);
    const contentHeight = el.scrollHeight - spacerPxRef.current;
    setSpacerPx(Math.max(0, Math.ceil(target + el.clientHeight - contentHeight)));
    const innerHeight = el.firstElementChild instanceof HTMLElement ? el.firstElementChild.offsetHeight : 0;
    if (innerHeight !== innerHeightRef.current) skipResizeUntilRef.current = performance.now() + 400;
    el.scrollTop = target;
    lastScrollTopRef.current = el.scrollTop;
    setPinnedNow(el.scrollHeight - el.scrollTop - el.clientHeight < 60);
  }, [setPinnedNow, setSpacerPx, settlePrepend]);
  const translateAnchor = useMemo(() => ({ mark: markTranslateRow, hold: holdTranslateRow }), [markTranslateRow, holdTranslateRow]);

  // 翻历史 prepend 到达（messages 变了）⇒ 补偿（定义与说明见上方 settlePrepend；与翻面同一次提交到达时行已经补过，这里不做事）
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el) settlePrepend(el);
  }, [messages, settlePrepend]);

  // 新内容时若贴底则滚到底；自己刚发出的消息 / GenkiAI loading 出现时强制回到底部。
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const previousTailKey = tailKeyRef.current;
    const tailChanged = tailKey !== previousTailKey;
    tailKeyRef.current = tailKey;
    // 自己的新消息按「最后一条换成了我的」判，不看尾巴键：AI 在输出时尾巴是草稿 / 工具 / 三点，
    // 轮内并入的那句话从前就这样拉不到底（review 第 17 轮）。记的 id 带项目：切项目那一次不算换（review 第 18 轮）
    const lastId = lastMessage?.id ?? "";
    const lastIdChanged = lastIdRef.current.project === projectId && lastIdRef.current.id !== lastId;
    lastIdRef.current = { project: projectId, id: lastId };
    if (!el) return;
    const ownMessageTail = lastIdChanged && !!lastMessage?.id && lastMessageIsMine;
    // 「AI 接了」那一下只在 AI 还没有指示器时预约（尾巴就是我这条）。输出中发言当场拉到底就够了，
    // 预约了的话人再往上翻，下一次换工具又被拽回底部（review 第 18 轮）
    if (ownMessageTail) ownTailRef.current = tailKey === lastMessage.id ? { id: lastMessage.id, at: Date.now() } : null;
    if (tailChanged && lastMessage && !lastMessageIsMine) ownTailRef.current = null;
    const pendingOwnMessage = ownTailRef.current;
    const ownPendingTail =
      tailChanged &&
      showThinking &&
      !!lastMessage?.id &&
      lastMessageIsMine &&
      pendingOwnMessage?.id === lastMessage.id &&
      Date.now() - pendingOwnMessage.at < 30_000;
    const forceBottom = ownMessageTail || ownPendingTail;
    // 「AI 接了」的占位只拉回一次，用完作废（2026-10-07 Ethan）：滚动位每换一个工具尾巴就变一次，
    // 不作废的话发言后 30s 内、正文上屏前，每次工具刷新都把往上翻的人拽回底部
    if (ownPendingTail) ownTailRef.current = null;
    // 尾巴换了（新消息 / 草稿 / 三点）或自己发了言 ⇒ 翻译留白让位给真内容。输出中发言尾巴不换，
    // 不算上它的话钉底会连留白一起钉，新消息底下空一段（review 第 18 轮）
    if ((tailChanged || ownMessageTail) && spacerPxRef.current > 0 && (pinnedRef.current || forceBottom)) setSpacerPx(0);
    if (pinnedRef.current || forceBottom) {
      pinToBottom(el);
      if (forceBottom && !pinnedRef.current) setPinnedNow(true);
    }
  }, [draft?.text, lastMessage?.id, lastMessageIsMine, messages.length, pinToBottom, projectId, setPinnedNow, showThinking, tailKey]);

  // 切项目回到底部 —— **layout effect**：上一个项目往上翻过（未钉底）时，上面那个钉底 effect 不会钉，普通 effect
  // 要等首帧画完才滚到底 ⇒ 先按旧 scrollTop 画一帧再跳到底，对话越长跳得越明显（2026-10-15 Ethan：切到主项目闪一下）
  useLayoutEffect(() => {
    const el = scrollRef.current;
    setSpacerPx(0);
    skipResizeUntilRef.current = 0;
    if (el) pinToBottom(el);
    tailKeyRef.current = "";
    ownTailRef.current = null;
    setPinnedNow(true);
  }, [pinToBottom, projectId, setPinnedNow, setSpacerPx]);

  // 入场动画只给列表稳定之后新到的行（`.msg-row.enter` 才有 fadeUp，`.msg-row` 自己没有）：切项目 / 快照 / 翻历史整批上屏的行
  // 不动，否则整屏一起淡入就是「闪一下」（2026-10-15 Ethan）。按行判、不按容器判 —— 整批之后再摘一个容器类会让老行从 opacity 0
  // 重播一遍（review #6 minor）。稳定 = 这个项目 loading 落下再过 300ms；那一刻在屏的 id 记成名单，不在名单里的行才是「新到的」。
  // 名单在渲染里按 projectId / 快照次数归零（不能等 effect：切换后的首帧已经按旧名单算过 enter）。同项目重连、存档房迟到的
  // 快照整批换掉时间线时 loading 不翻（applySnapshot 只推 snapshotSeq），断线期间攒下的那批也是整批上屏、不是新到的
  //（review #8 minor）。「新到的」还要比名单里最新的一条更晚：稳定之后往上翻出来的历史（loadOlderMessages 不走 loading）id
  // 也不在名单里，但 createdAt 更早，不算新到（review #7 minor）；服务端按项目单调推 createdAt，新消息永远比在屏的都晚。
  const snapshotSeq = useActiveProjectStore((s) => s.snapshotSeq);
  const settledRef = useRef<{ project: string | null; seq: number; base: { ids: Set<string>; newestAt: number } | null }>({ project: projectId, seq: snapshotSeq, base: null });
  if (settledRef.current.project !== projectId || settledRef.current.seq !== snapshotSeq) settledRef.current = { project: projectId, seq: snapshotSeq, base: null };
  const allMessagesRef = useRef(allMessages);
  allMessagesRef.current = allMessages;
  useEffect(() => {
    if (loading) return;
    const timer = window.setTimeout(() => {
      if (settledRef.current.project !== projectId || settledRef.current.seq !== snapshotSeq) return;
      const all = allMessagesRef.current;
      settledRef.current.base = { ids: new Set(all.map((m) => m.id)), newestAt: all.reduce((t, m) => Math.max(t, m.createdAt), 0) };
    }, 300);
    return () => window.clearTimeout(timer);
  }, [loading, projectId, snapshotSeq]);
  const enters = (m: ChatMessage): boolean => {
    const base = settledRef.current.base;
    return base !== null && !base.ids.has(m.id) && m.createdAt > base.newestAt;
  };

  // 稀疏页主动回填（audit#1 major 的另一半）：页内不足一窗时撑不出滚动条，onScroll
  // 永远不触发——切到该页/快照落定后按页补拉，直到凑满一窗或该页真到底（prepend 后重跑）
  useEffect(() => {
    if (!loading && !exhausted && messages.length < 50) void loadOlderMessages(activeRoom);
  }, [loading, exhausted, activeRoom, messages.length]);

  // 柔和揭示在 AssistantTextRow 内部逐帧撑高内容（父组件无 state 变化）——
  // 贴底时由 ResizeObserver 持续钉底，滚动不脱手。
  // 2026-09-20（Ethan）：滚动容器**自己变矮**也要钉底 —— ask 卡弹出时 `.msgs-wrap` 按 `--ask-cover` 让位（AskCards），
  // 视口从底部缩短而 scrollTop 不动（也不触发 scroll 事件），不补这一下最新几条就缩到卡后面去了。
  useEffect(() => {
    const el = scrollRef.current;
    const inner = el?.firstElementChild;
    if (!el || !inner || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      if (inner instanceof HTMLElement) innerHeightRef.current = inner.offsetHeight;
      // 翻译翻面引起的那一个**内容**尺寸事件不钉底（见 holdTranslateRow）。只吞这一个：容器自己变矮（ask 卡让位）
      // 必须照钉 —— 那种变化不触发 scroll 事件，也不会再有第二个尺寸事件来补
      const ownFlip = performance.now() < skipResizeUntilRef.current && !entries.some((e) => e.target === el);
      skipResizeUntilRef.current = 0;
      if (pinnedRef.current && !ownFlip) pinToBottom(el);
    });
    ro.observe(inner);
    ro.observe(el);
    return () => ro.disconnect();
  }, [pinToBottom]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const previousTop = lastScrollTopRef.current;
    lastScrollTopRef.current = el.scrollTop;
    // 翻译留白只留还在视口里的那一段：往上滚走多少就收掉多少（收掉的都在视口之外，画面不动）
    if (spacerPxRef.current > 0) {
      const visible = Math.max(0, Math.ceil(el.scrollTop + el.clientHeight - (el.scrollHeight - spacerPxRef.current)));
      if (visible < spacerPxRef.current) setSpacerPx(visible);
    }
    // 解钉只认人往上滚（scrollTop 比上次记下的小）。程序化钉底的 scroll 事件下一帧才到，两帧之间内容又长高时
    // 离底会过阈值，可人没动 —— 按离底距离解钉的话 ResizeObserver 从此不再钉底（review 第 18 轮）。
    // 内容变短被浏览器夹回去时 scrollTop 也变小，但那时离底是 0，走的是回到底部这一支
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
    if (nearBottom) {
      if (!pinnedRef.current) setPinnedNow(true);
    } else if (pinnedRef.current && el.scrollTop < previousTop - 1) setPinnedNow(false);
    // loading 中屏上是本地缓存（陈旧游标），不发起翻页——等 snapshot 校准。
    // 闸按页（audit#1）：旧闸 messages.length>=50 拿"页内条数"猜"还有没有更早"，
    // 稀疏页永远不过闸；现在直接问该页的耗尽位
    if (!loading && !exhausted && el.scrollTop < 40 && messages.length > 0) {
      // 触发瞬间记补偿基准（此刻的布局真值）；prepend 到达前重复触发只是刷新同值
      const firstId = messages[0]?.id;
      const anchorEl = el.querySelector<HTMLElement>(".msg-row");
      if (firstId && anchorEl) pendingPrependRef.current = { firstId, anchorEl, anchorTop: anchorEl.offsetTop };
      void loadOlderMessages();
    }
  };

  // 草稿的作者：staff 房间是那只席位（authorId staff:<id>），否则对话助手
  const draftAuthorId = staffRoomId ? `staff:${staffRoomId}` : "assistant";
  const draftGrouped = showDraft && draft ? isAiContinuation(lastSpeaker, draftAuthorId, draft.turnId, Date.now()) : false;
  const assistantTextCounts = new Map<string, number>();
  // 「翻译」按组挂（2026-09-27 Ethan）：同一位发言人被折叠的连发共用一颗钮（人类气泡在组头、AI 回复在组尾），点了整组一起翻。只在混语 team 里算
  const langGroups = mixedLang ? translateGroups(messages.map((m, i) => ({ m, grouped: isTextContinuation(foldPrev(messages, i), m) }))) : undefined;
  // 朗读键：只在 Assistant 房、且 Studio 说此刻能合成（`capabilities.speech`），挂在每条 AI 回复组尾那一行；原文与 iOS 复制键同一口径（speech-source.ts）
  const speechCap = useAuthStore((s) => s.capabilities.speech === true);
  const speechSources = useMemo(
    () => (staffRoomId && speechCap ? replySpeechSources(messages, (i) => isTextContinuation(foldPrev(messages, i), messages[i]!)) : null),
    [messages, staffRoomId, speechCap],
  );
  const speechRoom = projectId && staffRoomId ? speechRoomKey(projectId, activeRoom) : null;
  const renderedMessages = messages.map((m, i) => {
    // T351 · HTML 面板块：meta.panel 解析得出 ⇒ 块替掉正文（整宽、无气泡）；解析不出 ⇒ 照旧按文字画
    const panel = panelMetaOf(m.meta);
    if (panel) {
      return (
        <div key={m.id} className="msg-row plain hp-row">
          <HtmlPanelBlock room={m.projectId} panel={panel} />
        </div>
      );
    }
    // 八调五批：AI 面孔的路由口径 = shared chatFaceOf（对话助手 + staff/Aide 席位 = ai）——
    // 席位回复此前走人类行渲染（无 markdown/无交织），三个聊天面孔从这里开始同一份。
    // T335：同域建议（作者也是 assistant）是 peer ⇒ 走 MessageRow 的「对方」气泡，不进 AI 行。
    if (chatFaceOf(m) === "ai" && m.kind === "text") {
      const segment = takeAssistantTextSegmentIndex(assistantTextCounts, m.turnId ?? m.id);
      const hideTrailingTools = showTicker && !!liveTool && m.turnId === liveTool.turnId;
      const rowLiveTool = showTicker && liveTool && liveToolMsg && m.id === liveToolMsg.id ? liveTool : undefined;
      // 这一轮还在往这条回复里写（工具滚动位 / 流式草稿属于它）⇒ 还不是一条完整的回复，先不挂朗读键（iOS 复制键同口径）
      const replyOpen = hideTrailingTools || !!rowLiveTool || (showDraft && !!draft && !!m.turnId && draft.turnId === m.turnId);
      const speechText = speechSources && speechRoom && projectId && !replyOpen ? speechSources.get(m.id) : undefined;
      // 滚动位正在代言的那个开着的工具组不在消息里重复摆（滚动位一熄，总结行原位补上）
      return (
        <AssistantTextRow
          key={assistantTextSegmentKey(m.turnId, segment, m.id)}
          m={m}
          prev={foldPrev(messages, i)}
          langGroup={langGroups?.get(m.id)}
          hideTrailingTools={hideTrailingTools}
          // 五改（2026-08-30 Meng，与 iOS 同批）：本轮消息已发布时滚动位长在**这只气泡内**
          // （正文末尾 = 轮末总结行将落座的位置），不再是"光头行+空白+独立 ticker 行"三段
          liveTool={rowLiveTool}
          speech={speechText && speechRoom && projectId ? { roomId: projectId, roomKey: speechRoom, text: speechText } : undefined}
        />
      );
    }
    return <MessageRow key={m.id} m={m} prev={foldPrev(messages, i)} langGroup={langGroups?.get(m.id)} mine={m.authorId === me?.id} mentionNames={mentionNames} enter={enters(m)} />;
  });
  const draftSegment = draft?.turnId ? (assistantTextCounts.get(draft.turnId) ?? 0) : 0;

  return (
    <div className="msgs-wrap" style={{ position: "relative", flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}>
      <div className={`msgs ${staffRoomId ? "staff-room" : ""}`} ref={scrollRef} onScroll={onScroll}>
        <TranslateAnchorContext.Provider value={translateAnchor}>
        <div className="msgs-inner">
          {/* 化繁为简 P1：席位房间是 bot 对话，空态用居中问候 + 建议 chip（Grok 形态），
              不再复用项目聊天那两句（"project's chat / whole team" 对席位房间是错话）。
              chip 点击只预填输入框不直接发送——它是开场白起手，用户要接着说细节。
              Aide 房间的问候 = 双语欢迎词（随 Output Lang 渲染；2026-08-30 起带席位实际名）。 */}
          {!showLoading && messages.length === 0 && (
            projectId && parseStaffRoom(projectId) ? (
              <div className="staff-hello">
                {/* 2026-09-11（直改⑳）· 共享席位的房（主人或 team 成员进来）用共享措辞，别对着一屋子人说「仅你可见」
                    2026-09-24 Ethan（直改）· 欢迎语按行排：首行标题、余行副题（席位房「首页」，不再一整句挤一行） */}
                {(() => {
                  // 主人的、或共享给我的席位 = 带名字的欢迎词（随 Output Lang 中 / 英）；都不是 ⇒ 通用的一行
                  const lang = me?.lang === "zh-CN" ? "zh-CN" : "en";
                  const lines = staffSeat && (isMyAide(staffSeat, me?.id) || isStaffShared(staffSeat)) ? aideWelcomeLines(staffSeat.name, lang, isStaffShared(staffSeat)) : [t("chat.staffGreeting")];
                  return (
                    <>
                      <div className="staff-hello-title">{lines[0]}</div>
                      {lines.slice(1).map((line, i) => (
                        <div key={i} className="staff-hello-sub">{line}</div>
                      ))}
                    </>
                  );
                })()}
                <div className="suggest-chips">
                  {(["composer.suggestProblem", "composer.suggestDoc", "composer.suggestChange"] as const).map((k) => (
                    <button key={k} className="suggest-chip" onClick={() => onSuggest?.(t(k) + ": ")}>
                      {t(k)}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              <div className="q-empty" style={{ paddingTop: 60 }}>
                {t("messages.chatEmptyA")}
                <br />
                {t("messages.chatEmptyB")}
              </div>
            )
          )}
          {renderedMessages}

          {showDraft && draft && (
            <AssistantTextRow
              key={assistantTextSegmentKey(draft.turnId, draftSegment, `draft-${draft.turnId}`)}
              draft={draft}
              prev={lastSpeaker}
              grouped={draftGrouped}
            />
          )}
          {/* 五改：本轮消息已发布时条搬进那只气泡（上面的 liveTool prop），独立行只剩
              消息未发布时的回落形态 */}
          {showTicker && liveTool && !liveToolMsg && (
            <ToolTickerRow tool={liveTool} />
          )}
          {showThinking && !showTicker && (
            // 三点行：无头像位、无气泡壳的整宽 AI 行（2026-10-17 Ethan，三房同款）
            <div className="msg-row plain thinking">
              <span className="typing-dots">
                <span />
                <span />
                <span />
              </span>
            </div>
          )}
        </div>
        </TranslateAnchorContext.Provider>
        {/* 翻译留白（见 holdTranslateRow）：高度由 ref 直接写，和 scrollTop 的修正落在同一帧 */}
        <div ref={spacerRef} aria-hidden />
      </div>
      {showLoading && messages.length === 0 && !showThinking && !showDraft && (
        <div className="chat-loading" aria-hidden>
          <ChatLoadingBlocks />
        </div>
      )}
      {!pinned && (
        <button
          className="jump-latest"
          onClick={() => {
            const el = scrollRef.current;
            if (el) pinToBottom(el);
            setPinnedNow(true);
          }}
        >
          {t("messages.jumpLatest")}
        </button>
      )}
    </div>
  );
}

/** MessageList 提供、消息行消费：`mark` = 点下翻译钮那一刻记下按钮在内容里的 y；`hold` = 翻面（译文上屏 / 撤下）的那次提交里
 *  通知列表把按钮守在屏幕原处。参数都是被点的那颗钮。 */
const TranslateAnchorContext = createContext<{ mark: (button: HTMLElement) => void; hold: (button: HTMLElement | null) => void } | null>(null);

/** 按钮在滚动容器**内容**里的 y：视口位置 + scrollTop，与此刻滚到哪无关（layout effect 里读到被夹过的 scrollTop 也不影响） */
function buttonContentY(el: HTMLElement, button: HTMLElement): number {
  return button.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop;
}

/** 这颗钮所在翻译组最末一行的底边在滚动容器**内容**里的 y（行上的 `data-tg` = 组 key；找不到组就是钮自己那一行）：
 *  整组翻面把它下方的内容推了多少 = 这条底边的位移（人类组的钮在组头、续行在钮下方，钮自己的位移量不到续行） */
function groupEndY(el: HTMLElement, button: HTMLElement): number {
  const row = button.closest<HTMLElement>(".msg-row");
  const key = row?.dataset.tg;
  const rows = key ? el.querySelectorAll<HTMLElement>(`.msg-row[data-tg="${CSS.escape(key)}"]`) : [];
  const last = rows[rows.length - 1] ?? row ?? button;
  return last.getBoundingClientRect().bottom - el.getBoundingClientRect().top + el.scrollTop;
}

/** 交给 `<LangToggle beforeToggle>`：点下去、还没翻之前记一次按钮位置（列表之外为 undefined ⇒ 不记） */
function useTranslateMark(): ((button: HTMLButtonElement) => void) | undefined {
  return useContext(TranslateAnchorContext)?.mark;
}

/** 返回的 ref 交给这一行的 `<LangToggle anchorRef>`。`source` = 喂给 `useTranslateToggle` 的那份原文：
 *  只认**点出来的**翻面 —— 原文同时变了（mid-turn 追加正文 ⇒ 译文作废、on 自己落回 false）不算，
 *  那次高度变化里掺着新内容，照旧 scrollTop 守会让贴底的流式输出悄悄脱钩。
 *  组在等译文期间变长（新续行到了）同理：落地时 on 不翻（source 变了，已翻的经 have 显示），那次高度变化不守，
 *  记下的坐标留到下次点钮时覆盖。 */
function useTranslateAnchor(on: boolean, source: string): RefObject<HTMLButtonElement | null> {
  const anchor = useContext(TranslateAnchorContext);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const seen = useRef({ on, source });
  useLayoutEffect(() => {
    const prev = seen.current;
    seen.current = { on, source };
    if (prev.on !== on && prev.source === source) anchor?.hold(buttonRef.current);
  });
  return buttonRef;
}

function takeAssistantTextSegmentIndex(counts: Map<string, number>, key: string): number {
  const next = counts.get(key) ?? 0;
  counts.set(key, next + 1);
  return next;
}

function assistantTextSegmentKey(turnId: string | undefined, segment: number, fallback: string): string {
  return turnId ? `assistant-text:${turnId}:${segment}` : fallback;
}

/** 一个工具组的总结行（2026-08-26 Meng 指令·交替显示）：`N tool calls · Xs`，
 *  嵌在正文段之间它真实发生的位置。**纯展示，不可点击**（展开完整过程已退役）；
 *  老消息没有时间戳时如实只报次数。子代理的组（2026-09-23 Ethan）同一行，蓝条换紫条；
 *  2026-09-24 Ethan：子代理那行不再写 tool calls，改 `N subagent calls · Xs`（同构、同大小写）。 */
function ToolGroupLine({ group }: { group: Extract<ReplyGroup, { t: "tools" }> }) {
  const count = String(group.count);
  const label = group.sub
    ? group.secs !== null
      ? t("messages.subagentGroup", { count, secs: String(group.secs) })
      : t("messages.subagentGroupBare", { count })
    : group.secs !== null
      ? t("messages.toolsGroup", { count, secs: String(group.secs) })
      : t("messages.toolsGroupBare", { count });
  return (
    // tooltip 直接用 summary：它自带 `Name · ` 前缀，再拼 name 会重复（Meng 2026-08-27）
    <div className={`reply-tools-group${group.sub ? " sub" : ""}`} title={group.last.s}>
      <span className="reply-tool-bar" aria-hidden="true" />
      <span className="reply-tools-group-label">{label}</span>
    </div>
  );
}

/** 交替正文：正文段与工具组总结行按真实发生顺序排布（活轮与终稿同一份渲染）。
 *  `hideTrailingTools` = 开着的那组（`g.open`）此刻由底部滚动位代言，不在消息里重复摆——
 *  2026-09-24 起两段正文之间主 / 子最多各一组，开着的未必排在最后，所以按组的 open 标记而不是位置。 */
function PartsBody({ parts, hideTrailingTools, tr }: { parts: ReplyPart[]; hideTrailingTools?: boolean; tr: (text: string) => string }) {
  const groups = replyGroups(parts);
  return (
    <>
      {groups.map((g, i) =>
        g.t === "text" ? (
          <Markdown key={i} text={tr(g.s)} />
        ) : hideTrailingTools && g.open ? null : (
          <ToolGroupLine key={i} group={g} />
        ),
      )}
    </>
  );
}

/** 旧行浅出的时长（ms）——出完才放新行进场，两拍衔接要快、不拖沓。 */
const TICKER_OUT_MS = 120;

/** 当前工具组的单行滚动位：同一时刻只有一行工具在场，新调用整行替换。
 *  2026-08-26（Meng 指令·二改）：**包裹条本体不动**——换行动画只作用在条内的文字上
 *  （旧文字从左往右浅出 → 新文字从左往右浅入），条持续在场，秒表随换行清零。 */
function ToolTickerRow({ tool }: { tool: LiveToolInfo }) {
  // 五改：条本体抽成 ToolTickerChip（气泡内形态共用）；本独立行只剩本轮消息
  // **尚未发布**时的回落形态（消息一发布，条就搬进那条消息里）。
  // 2026-10-17 Ethan · 三房同款：AI 行无头像位、无气泡壳，整宽
  return (
    <div className="msg-row plain tool-ticker-row compact">
      <ToolTickerChip tool={tool} />
    </div>
  );
}

type LiveToolInfo = { turnId: string; name: string; summary: string; seq: number; at: number; sub?: boolean };

/** 当前工具组滚动位的**条本体**（五改抽出）：独立行与气泡内两种宿主共用同一份
 *  换行动画（旧文字浅出 → 新文字浅入，条本体零位移）与秒表。 */
function ToolTickerChip({ tool }: { tool: LiveToolInfo }) {
  const key = `${tool.turnId}:${tool.seq}`;
  const [shown, setShown] = useState({ key, tool, out: false });
  useEffect(() => {
    if (shown.key === key) return;
    setShown((s) => (s.out ? s : { ...s, out: true }));
    const timer = setTimeout(() => setShown({ key, tool, out: false }), TICKER_OUT_MS);
    return () => clearTimeout(timer);
  }, [key, shown.key, shown.out, tool]);
  const secs = useTickerSeconds(shown.tool.at);
  // summary 自带 `Name · ` 前缀，和独立 name 格并排会重复成 "Bash Bash · …"（Meng 2026-08-27）
  const { head, rest } = tickerText(shown.tool.name, shown.tool.summary);
  return (
    <div className={`tool-ticker${shown.tool.sub ? " sub" : ""}`} title={shown.tool.summary}>
      <span key={shown.key} className={`tool-ticker-body ${shown.out ? "out" : "in"}`}>
        <span className="tool-ticker-secs">{secs}s</span>
        {head ? <span className="tool-ticker-name">{head}</span> : null}
        {rest ? <span className="tool-ticker-sum">{rest}</span> : null}
      </span>
    </div>
  );
}

/** 秒表：整秒显示；起点变化（换工具/快照回填）即重算。500ms 采样防边界跳拍。 */
function useTickerSeconds(at: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const iv = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(iv);
  }, []);
  return Math.max(0, Math.floor((now - at) / 1000));
}

export function AssistantTextRow({
  m,
  draft,
  prev,
  grouped: groupedOverride,
  langGroup,
  hideTrailingTools,
  liveTool,
  speech,
}: {
  m?: ChatMessage;
  draft?: { turnId: string; text: string };
  prev?: ChatMessage;
  grouped?: boolean;
  /** 这一行所属的翻译组（shared `translateGroups`）；流式草稿 / 列表之外不传 ⇒ 各翻各的。 */
  langGroup?: TranslateGroup;
  /** 末尾那个开着的工具组此刻由底部滚动位代言（活轮），消息里不重复摆总结行。 */
  hideTrailingTools?: boolean;
  /** 五改：滚动位长在本气泡内（正文末尾 = 轮末总结行将落座的位置）；只有本轮
   *  已发布消息的那一行会收到。 */
  liveTool?: LiveToolInfo;
  /** 朗读键（只有 Assistant 房里一条完整回复的组尾那一行会收到）：请求走的房间、这一页的身份、要念的原文 */
  speech?: { roomId: string; roomKey: string; text: string };
}) {
  const push = useToastStore((s) => s.push);
  const turnId = m?.turnId ?? draft?.turnId;
  // 流式草稿走柔和揭示（防抖 delta 块的生硬跳动）；终稿消息直接透传
  // （2026-07-11：双语双段已废除 + 历史存量已迁移单语，[[zh]]/[[en]] 解析器整体删除）
  const text = useSmoothText(draft?.text ?? m?.text ?? "", !!draft, 33, draft?.turnId);
  const grouped = groupedOverride ?? isAiContinuation(prev, m?.authorId ?? "assistant", turnId, m?.createdAt ?? Date.now(), m);
  // 八调四批（用户指令）：恢复交织——工具调用按 meta.parts 的真实顺序以细行嵌在正文段
  // 之间（B16 的默认收起过程区退役；parts 数据形态不动，它保住的顺序正是现在摆出来的）。
  const parts = m ? readReplyParts(m.meta) : [];
  const interleaved = partsToolCount(parts) > 0;
  // 2026-09-21 · 「翻译」按钮：终稿才挂（流式草稿没有可翻的定稿）；交织消息逐段正文翻，工具总结行不动。
  // 位置在正文下方单独一行靠左（`.msg-foot`，2026-10-17 Ethan）。2026-09-27 Ethan · 连发整组共用一颗钮；钮挂在组**尾**那一行
  //（整条回复的最末一条，2026-10-17 Ethan），其余行不挂；找不到组的行（被别的行隔开 / 那一组已经装满）自己起一组、自己挂
  const langTexts = m ? (interleaved ? parts.flatMap((p) => (p.t === "text" ? [p.s] : [])) : [m.text]) : [];
  const lang = useTranslateToggle(m?.projectId, langTexts, langGroup);
  const langAnchor = useTranslateAnchor(lang.on, langGroup?.source ?? langTexts.join("\u0000"));
  const markAnchor = useTranslateMark();
  const ownsLangToggle = !langGroup || langGroup.tail === m?.id;
  // 入站与 AI 出站统一为 meta.attachments；取回链接只经 attachmentHref（2-6：认 id，旧消息认 path）。
  const attachments = (m?.meta?.attachments as AttachmentRef[] | undefined) ?? [];
  // 只读历史兼容：当前两席已不再写 files；旧消息仍按原工作树端点可下载。
  const legacyFiles = (m?.meta?.files as Array<{ name: string; path: string; size?: number }> | undefined) ?? [];
  const voiceEl = m?.meta?.voice === true && (
    <span className="voice-mark" title={t("voice.marker")}>
      <IcoMic size={11} />
      {t("voice.marker")}
    </span>
  );
  const bodyEl = (
    <div className={draft ? "msg-text streaming" : "msg-text"}>
      {/* 2026-08-26（Meng 指令·二改）：**交替显示**——工具组总结行（`N tool calls · Xs`）
          按真实发生顺序嵌在正文段之间，活轮与终稿同一份渲染；活轮里末尾开着的组
          由底部滚动位代言（hideTrailingTools），滚动位一熄总结行原位补上。
          点开展开完整过程已退役（总结行纯展示、不可点击）。 */}
      {interleaved ? <PartsBody parts={parts} hideTrailingTools={hideTrailingTools} tr={lang.tr} /> : <Markdown text={lang.tr(text)} />}
      {/* 五改：活轮里当前开着的工具组滚动位直接长在气泡内——正文没来时贴头部
          正下方（不再是一段"预留"空白），正文来了在末尾；滚动位一熄，总结行原位换上 */}
      {liveTool ? <ToolTickerChip tool={liveTool} /> : null}
    </div>
  );
  const filesEl = (
    <>
      {attachments.length > 0 && m && (
        <div className="attach-chips" style={{ marginTop: 6 }}>
          {attachments.map((f, i) => (
            <AuthedFileChip
              key={i}
              href={attachmentHref(m.projectId, f) ?? ""}
              name={f.name}
              sizeLabel={typeof f.size === "number" ? fmtSize(f.size) : undefined}
            />
          ))}
        </div>
      )}
      {legacyFiles.length > 0 && m && (
        <div className="attach-chips" style={{ marginTop: 6 }}>
          {legacyFiles.map((file, index) => (
            <AuthedFileChip
              key={`legacy-${index}`}
              href={`/api/projects/${encodeURIComponent(m.projectId)}/file?path=${encodeURIComponent(file.path)}`}
              name={file.name}
              sizeLabel={typeof file.size === "number" ? fmtSize(file.size) : undefined}
            />
          ))}
        </div>
      )}
    </>
  );
  // 2026-10-17 Ethan · AI 回复三房同一副面孔：无气泡壳、无头像位、无头行（不画发言人名与时间，正文直接开头），
  // 整宽铺到 `.msgs` 的 --chat-inset 内缩为止。朗读键（Assistant 房）、翻译钮（只在翻译组**尾**那一行 = 整条回复的最末一条）与 Voice 标在正文**下方**单独一行靠左、留 6px
  //（`.msg-foot`，占位不压正文；与人类气泡的钮同在底部左侧）；没有可挂的就没有这一行。草稿行与终稿同形，轮末草稿换终稿行高零变化。
  const showLang = lang.available && ownsLangToggle;
  // 朗读键排在 foot 行最前（iOS 在复制键右边；web 的 AI 回复没有复制键）
  const speechEl = speech && m && !draft ? <SpeechKey replyId={m.id} roomId={speech.roomId} roomKey={speech.roomKey} text={speech.text} /> : null;
  return (
    <div className={`msg-row plain assistant-text ${grouped ? "compact" : ""}`} data-tg={langGroup?.key}>
      {bodyEl}
      {filesEl}
      {(speechEl || showLang || voiceEl) && (
        <div className="msg-foot">
          {speechEl}
          {showLang && <LangToggle lang={lang} anchorRef={langAnchor} beforeToggle={markAnchor} />}
          {voiceEl}
        </div>
      )}
    </div>
  );
}

/* （八调四批：B16 的折叠过程区 ReplyProcess 退役——用户指令恢复交织，parts 直接摆进正文流。） */

/** 图片附件（按扩展名认）：气泡里不显示文件名（2026-11-20 Ethan「图片附件名不需要显示，没什么用」），只给读屏 */
function isImageName(name: string): boolean {
  return IMG_EXTS.has(name.split(".").pop()?.toLowerCase() ?? "");
}

/** 鉴权文件 chip（AI 交付文件与聊天附件共用）：图片开应用内灯箱预览，
 *  其余沿用 openAuthedFile（PDF 新标签直显，文本与未知类型按原名下载）。
 *  图片 chip 只画图标（与大小），文件名只进 aria-label；其余 chip 照旧「图标 + 文件名 + 大小」，悬停提示文件名。 */
function AuthedFileChip({ href, name, sizeLabel }: { href: string; name: string; sizeLabel?: string }) {
  const push = useToastStore((s) => s.push);
  const [preview, setPreview] = useState(false);
  const isImage = isImageName(name);
  return (
    <>
      <a
        className={isImage ? "attach-chip file-chip img-chip" : "attach-chip file-chip"}
        href={href}
        target="_blank"
        rel="noreferrer"
        title={isImage ? undefined : sizeLabel ? `${name} · ${sizeLabel}` : name}
        aria-label={isImage ? name : undefined}
        onClick={(e) => {
          e.preventDefault();
          if (isImage) setPreview(true);
          else openAuthedFile(href, name, push);
        }}
      >
        {isImage ? <IcoImage size={14} /> : <><IcoClip size={11} /> <b>{name}</b></>}
        {sizeLabel ? <span className="fc-size">{sizeLabel}</span> : null}
      </a>
      {preview && <ImageLightbox href={href} name={name} onClose={() => setPreview(false)} />}
    </>
  );
}

/** GenkiAI 未读标：seenTs 之后的人类发言，且确有消费者要来（@ 排队/引擎轮/助手打字）。
 *  下一轮开读（水位推进帧）即熄灭 —— 「提交多条后哪些还没被读到」一眼可见。
 *  注意：这个 per-row 订阅同时是 chatPending 帧到达时刷新行的机制（列表本身不订阅它）。 */
function usePendingMark(m: ChatMessage): boolean {
  return useActiveProjectStore((s) => isPendingChatMessage(s, m));
}

// export 仅供渲染冒烟（force-mention-render-smoke）直渲一行断言"气泡里看不到 @GenkiAI"——
// 判据要的是**渲染输出**，只调 stripLeadingGenkiAIMention 辅助函数证明不了这一层
// （grade#1 R3 CE：把这里改成直渲 m.text，只测辅助函数的冒烟照绿）。生产渲染路径不变。
export function MessageRow({
  m,
  voiceLabel = t("voice.marker"),
  prev,
  langGroup,
  mine,
  mentionNames,
  enter = false,
}: {
  m: ChatMessage;
  voiceLabel?: string;
  prev?: ChatMessage;
  /** 这一行所属的翻译组（shared `translateGroups`）；列表之外（渲染冒烟）不传 ⇒ 各翻各的。 */
  langGroup?: TranslateGroup;
  mine: boolean;
  mentionNames: readonly string[];
  /** 列表稳定之后新到的行才带入场动画（`.msg-row.enter`，挂载时定死）；整批上屏的行不带。 */
  enter?: boolean;
}) {
  const push = useToastStore((s) => s.push);
  // 挂载那一刻定死：之后的重渲（名单落定、别的行变化）不许给已在屏的行补播入场动画
  const [enterOnMount] = useState(enter);
  const rowCls = enterOnMount ? "msg-row enter" : "msg-row";
  const pendingMark = usePendingMark(m);
  const text = m.text;
  // 2026-09-21 · 「翻译」按钮只给正文消息（tool / system / run / ask / answer 这些提示行不挂）；
  // 人类消息翻的是剥掉开头 @GenkiAI 之后的那段（与渲染同一份字）
  const humanBody = m.authorId === "assistant" ? m.text : stripLeadingGenkiAIMention(m.text);
  // 2026-09-27 Ethan · 连发被折叠的续行跟着头部那一行的钮一起翻（整组共用一颗），自己不挂
  const lang = useTranslateToggle(m.projectId, m.kind === "text" ? [humanBody] : [], langGroup);
  const langAnchor = useTranslateAnchor(lang.on, langGroup?.source ?? (m.kind === "text" ? humanBody : ""));
  const markAnchor = useTranslateMark();
  const ownsLangToggle = !langGroup || langGroup.key === m.id;
  // 工具 chip：紧凑的整宽 AI 行（无头像位、无气泡壳）
  if (m.kind === "tool") {
    return (
      <div className={`${rowCls} plain compact`}>
        <span className="tool-chip" title={String(m.meta?.tool ?? "")}>
          <span className="dot" style={{ background: "var(--info)" }} />
          {m.text}
        </span>
      </div>
    );
  }
  // 无脸提示行（system / run / answer）：居中成窄条（Telegram 的 service message），三房同款，不带头像位；ask 行靠左（见下）
  const notice = (inner: ReactElement) => <div className={`${rowCls} notice`}>{inner}</div>;
  if (m.kind === "system") return notice(<NoticeLine kind="system" text={text} meta={m.meta} />);
  if (m.kind === "run") return notice(<NoticeLine kind="run" text={text} meta={m.meta} />);
  // ask 提示行（2026-10-18 Ethan）：问题全文、靠左、保留换行（`.msg-row.notice.ask`），不截 120 字也不居中；answer 行仍是居中的窄条
  if (m.kind === "ask") {
    return (
      <div className={`${rowCls} notice ask`}>
        <span className="sys-line">
          <IcoBell size={12} /> {t("messages.askPrefix")}{m.text}
        </span>
      </div>
    );
  }
  if (m.kind === "answer") {
    return notice(<span className="sys-line">{t("messages.answerChosen", { name: m.authorName, answer: m.text })}</span>);
  }

  const isAssistant = m.authorId === "assistant";
  // T335：同域建议走到这里（chatFaceOf = peer）——「对方」气泡，发言人「<来源项目名> Project」，正文照 AI 写的 markdown 渲染
  const face = chatFaceOf(m);
  const peer = peerSuggestionOf(m);
  const authorLabel = peer ? peerSenderName(peer) : isAssistant ? AI_NAME : m.authorName;
  // 人类消息渲染层剥掉开头的 @GenkiAI（线上文本不动，服务端仍读原文）；剥到了就说明
  // 这条是发给 AI 的，挂个机器人角标顶替原本靠 @ 字样提供的「回看自解释」。
  const humanText = lang.tr(humanBody);
  // （八调三批 · 用户指令：撤掉「发给 AI」的 GenkiAI 头像角标——项目房间消息本就默认
  //  发给 GenkiAI，这颗小头像混在**用户**消息里反而像是遗留噪声。剥 @ 的渲染逻辑保留。）
  const grouped = peer ? isPeerContinuation(prev, m) : isAssistant ? isAiContinuation(prev, m.authorId, m.turnId, m.createdAt, m) : isHumanContinuation(prev, m);
  const atts = (m.meta?.attachments as AttachmentRef[] | undefined) ?? [];
  // 定时任务触发的那一发（服务端以创建者名义代发，meta.cron 随消息落库）——
  // 挂闹钟角标，不然它和本人手打的 @ 一模一样，归属看起来像"这人在疯狂发任务"。
  const cron = m.meta?.cron as { title?: string } | undefined;

  // 角标进气泡内右下角的 meta 行（每条气泡都有 meta，连发折叠的续行也不丢标；iOS 同位）
  const cronEl = cron && (
    <span className="cron-mark" title={t("messages.cronMark", { title: cron.title ?? "", name: m.authorName })}>
      <IcoCronClock size={14} />
    </span>
  );
  const textEl = (
    <div className="msg-text">
      {isAssistant ? (
        <Markdown text={lang.tr(text)} />
      ) : (
        <PlainText text={humanText} names={mentionNames} />
      )}
    </div>
  );
  const attsEl = atts.length > 0 && (
    <div className="attach-chips" style={{ marginTop: 5 }}>
      {atts.map((a, i) => {
        // 已发送附件可回看：uploads 区取回端点（图片进灯箱预览，PDF/文本新标签直显，其余下载）
        const href = attachmentHref(m.projectId, a);
        if (!href) {
          return isImageName(a.name) ? (
            <span key={i} className="attach-chip img-chip" aria-label={a.name}>
              <IcoImage size={14} />
            </span>
          ) : (
            <span key={i} className="attach-chip">
              <IcoClip size={11} /> <b>{a.name}</b>
            </span>
          );
        }
        return <AuthedFileChip key={i} href={href} name={a.name} />;
      })}
    </div>
  );
  const pendEl = pendingMark && (
    <span className="msg-pend" title={t("messages.pendingMark")}>
      <IcoClock size={12} />
    </span>
  );
  // T244 · 语音通话的转写（meta.voice）：气泡 meta 行 / 项目房 head 都挂一枚「Voice」标
  const voiceEl = m.meta?.voice === true && (
    <span className="voice-mark" title={voiceLabel}>
      <IcoMic size={11} />
      {voiceLabel}
    </span>
  );
  // 人类消息（本人 / 队友）：Telegram 式气泡——本人靠右用出站色、其余靠左用入站色，无头像位、无昵称行；
  // 时间戳 / 发送中 / 未读钟 / cron 角标落在气泡内右下角的 meta 行（2026-10-17 Ethan：三房同款）。
  // 翻译钮在气泡**底部左端**（meta 行首，`.bubble-lang` 的 margin-right:auto 把其余 meta 推到右边；只在翻译组头那只气泡，2026-10-17 Ethan）：
  // 翻面时按钮随它上方的正文高度差移动，holdTranslateRow 按点下时记的坐标把 scrollTop 挪同一段。
  // 「对方」气泡（2026-10-17 Ethan）：最窄半行宽、meta 行与正文之间多留 6px（CSS `.msg-row.bubble.theirs`）
  return (
    <div className={`${rowCls} bubble ${mine ? "mine" : "theirs"} ${grouped ? "compact" : ""}`} data-tg={langGroup?.key}>
      <div className="bubble-box">
        {textEl}
        {attsEl}
        <span className="bubble-meta">
          {lang.available && ownsLangToggle && (
            <LangToggle lang={lang} anchorRef={langAnchor} beforeToggle={markAnchor} className="bubble-lang" />
          )}
          {voiceEl}
          {cronEl}
          {mine && m.meta?.local === true && <span className="ts">{t("messages.sending")}</span>}
          {/* 2026-09-12 Ethan · 「对方」气泡的时间左边带发言人名（「Jiang Zoe · 22:15」；同域建议「AutoTrader Project · 22:15」）；AI 作者 Studio 绿；本人不带 */}
          {!mine && <span className={`bubble-who${face === "ai" ? " ai" : ""}`}>{authorLabel} ·</span>}
          <span className="ts">{timeShort(m.createdAt)}</span>
          {pendEl}
        </span>
      </div>
    </div>
  );
}

/** 八调四批（用户指令）：连续同发送者的消息折成一条（续行 `.compact` 收紧上沿、并入前一行的翻译组）——AI 同轮延续必折之外，
 *  **跨轮**也折（3 分钟窗口，与用户消息折叠同一口径），视觉上就是一整条消息在继续长。
 *  八调五批：作者按 authorId 相等判（isAiAuthorId 一族）——项目房间里对话助手与被 @ 的
 *  席位可能交替发言，跨作者不折。
 *  T293：同域建议（`self` 或 prev 是 `peerSuggestionOf`）是另一个项目发来的话，作者虽同为 assistant 也不折——
 *  它自成一行，紧跟它的本项目回复也另起一行。 */
function isAiContinuation(prev: ChatMessage | undefined, authorId: string, turnId: string | undefined, at: number, self?: ChatMessage): boolean {
  if (!prev || prev.authorId !== authorId || (prev.kind !== "text" && prev.kind !== "tool")) return false;
  if (peerSuggestionOf(prev) || (self && peerSuggestionOf(self))) return false;
  if (!!turnId && prev.turnId === turnId) return true;
  return at - prev.createdAt < 180_000;
}

/** 人类消息的连发折叠：同一个人 3 分钟内紧跟着的正文。 */
function isHumanContinuation(prev: ChatMessage | undefined, m: ChatMessage): boolean {
  return !!prev && prev.authorId === m.authorId && prev.kind === "text" && m.createdAt - prev.createdAt < 180_000;
}

/** 这条**正文**消息是不是续行（不画头像 / 昵称行）—— 三种正文行各自的折叠判据，给「翻译」归组用（同一份判据，
 *  归出来的组才与屏上看到的折叠一致）。AI 正文走 AssistantTextRow，同域建议与人类走 MessageRow。 */
function isTextContinuation(prev: ChatMessage | undefined, m: ChatMessage): boolean {
  if (m.kind !== "text") return false;
  const face = chatFaceOf(m);
  if (face === "peer") return isPeerContinuation(prev, m);
  return face === "ai" ? isAiContinuation(prev, m.authorId, m.turnId, m.createdAt, m) : isHumanContinuation(prev, m);
}

/** ask 卡与其作答是**无脸提示行**（带 gutter 的 sys-line，没有头像/昵称），不构成
 *  「发言人切换」—— 折叠判据取 prev/尾巴时跳过它们（iOS chatTail.speakerTail 同口径），
 *  否则用户一点卡片，AI 续播的草稿/滚动位/新消息就凭空多出一行头像+昵称。 */
function foldPrev(msgs: readonly ChatMessage[], before: number): ChatMessage | undefined {
  for (let i = before - 1; i >= 0; i--) {
    const m = msgs[i]!;
    if (m.kind !== "ask" && m.kind !== "answer") return m;
  }
  return undefined;
}

function NoticeLine({ kind, text, meta }: { kind: "system" | "run"; text: string; meta?: Record<string, unknown> }) {
  const ui = noticeUi(text, meta, kind);
  const Icon = iconFor(ui.icon);
  return (
    <div className={`notice-line ${kind} ${ui.tone}`}>
      <span className="notice-ico">
        <Icon size={13} />
      </span>
      <div className="notice-text">
        <Markdown text={ui.text} />
      </div>
    </div>
  );
}

function noticeUi(text: string, meta: Record<string, unknown> | undefined, kind: "system" | "run"): NoticeUi {
  const raw = (meta?.ui ?? null) as Record<string, unknown> | null;
  const metaTone = raw?.tone;
  const metaIcon = raw?.icon;
  const tone = isNoticeTone(metaTone) ? metaTone : kind === "system" ? "info" : "running";
  const icon = isNoticeIcon(metaIcon) ? metaIcon : kind === "system" ? "activity" : "play";
  for (const p of LEGACY_NOTICE_PREFIXES) {
    if (text.startsWith(p.mark)) {
      return { tone: p.tone, icon: p.icon, text: text.slice(p.mark.length).trimStart() };
    }
  }
  return { tone, icon, text };
}

function isNoticeTone(v: unknown): v is NoticeTone {
  return v === "info" || v === "success" || v === "warn" || v === "danger" || v === "paused" || v === "running";
}

function isNoticeIcon(v: unknown): v is NoticeIcon {
  return v === "activity" || v === "alert" || v === "check" || v === "flag" || v === "pause" || v === "pin" || v === "play" || v === "queue" || v === "refresh" || v === "stop";
}

function iconFor(icon: NoticeIcon) {
  switch (icon) {
    case "alert":
      return IcoAlertTriangle;
    case "check":
      return IcoCircleCheck;
    case "flag":
      return IcoFlag;
    case "pause":
      return IcoPause;
    case "pin":
      return IcoPin;
    case "play":
      return IcoPlay;
    case "queue":
      return IcoQueue;
    case "refresh":
      return IcoRefreshCw;
    case "stop":
      return IcoStop;
    default:
      return IcoActivity;
  }
}

/**
 * 普通文本 + @提及低调高亮（聊天软件式）。
 *
 * **只有命中真实成员的 @ 才加蓝**。原先是 `text.split(/(@[\w一-龥·-]+)/g)` —— 谁都不认，
 * 只要 `@` 后跟着字母就上色，于是邮箱 `someone@gmail.com` 里的 `@gmail` 也被染蓝（用户实测报的）。
 * 判据搬进 `shared/composer.ts` 的 `splitMentions`（成员名单最长匹配；输入框自 2026-09-17 起不再补人名，见 auto-input.ts）。
 */
function PlainText({ text, names }: { text: string; names: readonly string[] }) {
  const parts = splitMentions(text, names);
  return (
    <span style={{ whiteSpace: "pre-wrap" }}>
      {parts.map((p, i) =>
        p.mention ? (
          <span key={i} className={`mention ${isAiMention(p.text) ? "ai" : ""}`}>
            {p.text}
          </span>
        ) : (
          p.text
        ),
      )}
    </span>
  );
}
