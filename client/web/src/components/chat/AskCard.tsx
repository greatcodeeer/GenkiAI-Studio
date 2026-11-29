import { useEffect, useLayoutEffect, useRef, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { answerAsk, askCardsHidden, askOriginTone, askQueueOf, canAnswerBrowserAsk, projectDataPending, useActiveProjectStore, useAskDraft, useAuthStore, useAskTranslateToggle, useOverlayState, usePluginsStore, useStaffStore, useTeamsStore } from "@genkiai-studio/shared";
import type { AskRequest } from "@genkiai-studio/shared";
import { t } from "../../i18n.js";
import { isSubmitEnter } from "../common/keyboard.js";
import { LangToggle } from "../common/LangToggle.js";
import { LiveViewCard } from "../liveview/LiveViewCard.js";
import { PhoneViewCard } from "../liveview/PhoneViewCard.js";
import { askStageOf, canUseIphoneInRoom, closePhoneView, usePhoneView } from "../liveview/phone-view-model.js";

/** 来源徽标 —— **挂不挂、挂多重**由 shared 的 `askOriginTone` 单点判定（iOS 同源）；
 *  这里只负责把语气映射到本端色板、把文案交给 i18n。`chat` 不挂标：有人正在跟我说话
 *  是常态，加个 chip 只是噪声。 */
const ORIGIN_CLASS = { violet: "violet", info: "blue", neutral: "" } as const;

function OriginTag({ ask }: { ask: AskRequest }) {
  const tone = askOriginTone(ask.origin);
  if (!tone) return null;
  const label = t(`ask.origin.${ask.origin}`);
  return <span className={`tag ${ORIGIN_CLASS[tone]}`.trim()}>{ask.originLabel ? `${label} · ${ask.originLabel}` : label}</span>;
}

/** `adminOnly` 卡（T109 声明、2026-09-17 共享域审批卡首用）：只有 Space owner 或 admin 组成员能答，
 *  服务端硬闸（非管理员应答 ⇒ err forbidden）；这里只是不给人一个按了必被拒的控件。
 *  admin 组判据：teams 帧里我所属的组含 isAdmin（owner 收全部组、带 members ⇒ 再按 members 核一次自己在不在）。
 *  `spaceAdminOnly` 卡（seat-root 提权，第5轮 B-F1）更窄：只认服务端随 auth.ok 下发的 `user.spaceAdmin`
 *  （`isSpaceAdmin`：`cfg.ownerEmails` 指定管理员，没配才退到 role owner），Admin 组日常管理员也置灰。
 *  selector 只取 s.teams / s.user 字段，派生在这里算（zustand 红线）。 */
function useCanAnswerAsk(ask: AskRequest): boolean {
  const role = useAuthStore((s) => s.user?.role);
  const userId = useAuthStore((s) => s.user?.id);
  const spaceAdmin = useAuthStore((s) => s.user?.spaceAdmin);
  const teams = useTeamsStore((s) => s.teams);
  if (ask.spaceAdminOnly) return !!spaceAdmin;
  if (!ask.adminOnly) return true;
  if (role === "owner") return true;
  return teams.some((tm) => tm.isAdmin && (!tm.members || tm.members.some((m) => m.id === userId)));
}

/** `ownerOnlyOptions`（按选项的权限，首用 = Remote Instance 重新接入卡的「Permanently deny」，Ethan 2026-10-13）：
 *  其余选项人人可选，列出的这几个只有 Space owner 能选 —— 判据与 `spaceAdminOnly` 同一个 `user.spaceAdmin`。
 *  服务端 ask.answer 按选项硬闸（别人选 ⇒ err forbidden）；这里把别人的那几颗置灰并注明「Owner only」。 */
function useOwnerOnlyOption(ask: AskRequest): (label: string) => boolean {
  const spaceAdmin = useAuthStore((s) => s.user?.spaceAdmin);
  return (label) => !spaceAdmin && !!ask.ownerOnlyOptions?.includes(label);
}

/** 挂起的 ask_user 提问：普通卡是底部覆盖层，最高 52vh，composer 同时置 disabled。
 *  browserTakeover 时 LiveViewCard 铺满聊天中区；问询卡片浮在右下角，可拖动且独立滚动。
 *  phoneTakeover（自己的、没共享的 Assistant 房间，iPhone 插件有已配对的主机）同形，铺的是 PhoneViewCard；主人从标题行打开手机画面时也铺在这里（没卡就只有画面）。
 *
 *  **2026-09-16（Ethan 直改）· 统一弹在聊天窗口、一次一张**：这个房间的卡不分来源（Auto-Run 阶段卡 /
 *  门禁卡 / 定时任务卡 / 聊天起的卡 / 浏览器接管卡）排成一条队，先到先弹、答完再弹下一张
 *  （判据在 shared `askQueueOf`，iOS 同源）。Issue 页签与 Sched 面板不再各放一份卡；席位房的
 *  store 按房间分片，Assistant 的卡自然只在它自己的聊天窗口里排队。 */
export function AskCards() {
  const allAsks = useActiveProjectStore((s) => s.asks);
  const projectId = useActiveProjectStore((s) => s.projectId);
  const userId = useAuthStore(s => s.user?.id);
  // loading 窗口里整片卡区藏起来（Ethan 2026-09-09，shared `askCardsHidden` 同源，iOS 同）：
  // 同步没走完时手上这张卡很可能已经被答过了（答案 / 快照还在路上），摆着只会让人以为卡死。
  // 同步一结束它会以正确的状态自己回来。
  const loading = askCardsHidden({ connBusy: useOverlayState().connBusy, dataPending: useActiveProjectStore(projectDataPending) });
  const queue = askQueueOf(allAsks, projectId, userId);
  const asks = queue.current ? [queue.current] : [];
  const shown = !loading && asks.length > 0;
  // 聊天中区的舞台（判据 `askStageOf`）：浏览器接管卡 ⇒ 浏览器；这个房间能用手机（`canUseIphoneInRoom`）时的手机接管卡（phoneTakeover），
  // 或画面开着（标题行的手机键；`usePhoneView` 在失去使用权时自己清掉）⇒ 手机画面。有卡就浮在画面上（同浏览器接管），没卡只铺画面。
  // 画面连的是成员的 iPhone 插件房间（`plugins.iphone.room`）。
  const staffs = useStaffStore((s) => s.staffs);
  const plugins = usePluginsStore((s) => s.plugins);
  const phoneRoom = canUseIphoneInRoom(projectId, staffs, userId, plugins);
  const phoneViewRoom = plugins.iphone?.room ?? "";
  const phoneOpen = usePhoneView((s) => !!projectId && s.room === projectId);
  const { stage, phoneAsk } = askStageOf({ shown, current: queue.current, userId, phoneRoom, phoneOpen });
  const takeover = stage !== null;
  // 2026-09-20（Ethan：web 弹卡时最新几条被卡盖住，iOS 直改㉒早已让位）：覆盖层仍是 absolute（盖输入区的形态不动），
  // 但把它**压到消息区的那一段高度**量出来写进 `.chat-drop-zone` 的 `--ask-cover`，`.msgs-wrap` 用它做底部 padding
  // ⇒ 滚动区缩到卡顶沿、最新消息贴着卡顶（MessageList 的 ResizeObserver 负责缩短后重新贴底）。
  // `.msgs-wrap` 是 flex:1 定尺寸，加 padding 不改它的 border-box ⇒ 量它的 bottom 不会自激；观察它时也必须点名 border-box ——
  // 默认的 content-box 会被我们自己写的 padding 改掉，同深度的回调当帧送不完，浏览器会朝 window 抛一条
  // 「ResizeObserver loop completed with undelivered notifications」（实测）。
  const wrapRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const wrap = wrapRef.current;
    const zone = wrap?.parentElement;
    const list = zone?.querySelector<HTMLElement>(":scope > .msgs-wrap");
    if (!wrap || !zone || !list) return;
    const sync = () => {
      const cover = Math.max(0, Math.round(list.getBoundingClientRect().bottom - wrap.getBoundingClientRect().top));
      zone.style.setProperty("--ask-cover", `${cover}px`);
    };
    sync();
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(sync);
    ro?.observe(wrap);
    ro?.observe(list, { box: "border-box" });
    return () => {
      ro?.disconnect();
      zone.style.removeProperty("--ask-cover");
    };
  }, [shown, takeover]);
  const wrap = (cardsArea: ReactNode) => (
    <div ref={wrapRef} className={takeover ? "ask-wrap takeover" : "ask-wrap"}>
      {stage && (
        <div className="ask-stage">
          {/* 手机画面：手机接管卡弹着时没有关闭键（答卡即收）；主人自己打开的有关闭键、Esc 关 */}
          {stage === "browser" ? <LiveViewCard /> : <PhoneViewCard key={`${projectId ?? ""} ${phoneViewRoom}`} room={phoneViewRoom} onClose={phoneAsk ? undefined : closePhoneView} />}
        </div>
      )}
      {cardsArea}
    </div>
  );
  // 没卡（或卡在同步窗口里藏着）但主人从标题行打开了手机画面 ⇒ 只铺画面；卡区照旧整片不画（卡组件卸载，草稿在组件外）
  if (!shown && stage) return wrap(null);
  if (!shown) return null;
  const cards = (
    <div className="ask-cards">
      {queue.waiting > 0 && <div className="ask-queue-note">{t("ask.queued", { count: queue.waiting })}</div>}
      {asks.map((a) => <SingleAsk key={a.id} ask={a} />)}
    </div>
  );
  return wrap(takeover ? <FloatingAskPanel key={queue.current?.id}>{cards}</FloatingAskPanel> : cards);
}

/** 只在把手上捕获指针，卡内选项、输入和浏览器画面继续各自处理交互。
 *  位置直接写到浮层，拖动不重绘浏览器；松手必贴最近的一条边、自己滑过去（2026-10-10 Ethan：「松手之后严格吸附在边缘」），
 *  另一轴离边 24px 以内也贴（落进角里）；尺寸变化时保持贴边。 */
export function FloatingAskPanel({ children }: { children: ReactNode }) {
  const panelRef = useRef<HTMLDivElement>(null);
  type Edge = "start" | "end" | null;
  const positionRef = useRef<{ x: number; y: number; xEdge: Edge; yEdge: Edge } | null>(null);
  const dragRef = useRef<{ id: number; x: number; y: number; left: number; top: number } | null>(null);
  const snapTimer = useRef<number | null>(null);
  const endSnap = () => {
    if (snapTimer.current !== null) window.clearTimeout(snapTimer.current);
    snapTimer.current = null;
    panelRef.current?.classList.remove("snapping");
  };
  useEffect(() => endSnap, []);
  const moveTo = (x: number, y: number, snap = false) => {
    const panel = panelRef.current;
    const zone = panel?.parentElement;
    if (!panel || !zone) return;
    const maxX = Math.max(0, zone.clientWidth - panel.offsetWidth);
    const maxY = Math.max(0, zone.clientHeight - panel.offsetHeight);
    // 四边共用同一间距；空间不足时一起收缩，不能横纵各算一份。
    const gap = Math.min(12, maxX / 2, maxY / 2);
    const clamp = (value: number, max: number) => Math.min(max - gap, Math.max(gap, value));
    const nearestEdge = (value: number, max: number) => (value - gap <= max - gap - value ? gap : max - gap);
    let nx = clamp(x, maxX), ny = clamp(y, maxY);
    if (snap) {
      const sx = nearestEdge(nx, maxX), sy = nearestEdge(ny, maxY);
      const dx = Math.abs(nx - sx), dy = Math.abs(ny - sy);
      // 一轴没有挪动余地（窄屏卡片占满宽）就不参与比较，否则它离边永远是 0、另一轴永远吸不过去
      const roomX = maxX - 2 * gap > 0, roomY = maxY - 2 * gap > 0;
      if ((roomX && (!roomY || dx <= dy)) || dx <= 24) nx = sx;
      if ((roomY && (!roomX || dy < dx)) || dy <= 24) ny = sy;
    }
    // 没有移动空间时用请求方向保留贴边归属，展开后仍回到对应一边。
    const edgeOf = (next: number, value: number, max: number): Edge => {
      const end = max - gap;
      return next === gap && (next !== end || value <= gap) ? "start" : next === end ? "end" : null;
    };
    const next = { x: nx, y: ny, xEdge: edgeOf(nx, x, maxX), yEdge: edgeOf(ny, y, maxY) };
    positionRef.current = next;
    if (snap && (nx !== panel.offsetLeft || ny !== panel.offsetTop)) {
      endSnap();
      panel.classList.add("snapping");
      snapTimer.current = window.setTimeout(endSnap, 300);
    }
    Object.assign(panel.style, { left: `${next.x}px`, top: `${next.y}px`, right: "auto", bottom: "auto" });
  };
  useLayoutEffect(() => {
    const panel = panelRef.current;
    const zone = panel?.parentElement;
    if (!panel || !zone) return;
    const sync = () => {
      const position = positionRef.current;
      moveTo(
        !position || position.xEdge === "end" ? zone.clientWidth : position.xEdge === "start" ? 0 : position.x,
        !position || position.yEdge === "end" ? zone.clientHeight : position.yEdge === "start" ? 0 : position.y,
      );
    };
    sync();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(sync);
    ro.observe(panel, { box: "border-box" });
    ro.observe(zone, { box: "border-box" });
    return () => ro.disconnect();
  }, []);
  const onPointerDown = (e: PointerEvent<HTMLButtonElement>) => {
    const panel = panelRef.current;
    if (!panel || e.button !== 0 || !e.isPrimary) return;
    e.preventDefault();
    e.currentTarget.focus({ preventScroll: true });
    e.currentTarget.setPointerCapture(e.pointerId);
    // 吸边还在滑：停在此刻滑到的地方接着拖（去掉过渡会直接跳到终点）
    const left = panel.offsetLeft, top = panel.offsetTop;
    endSnap();
    Object.assign(panel.style, { left: `${left}px`, top: `${top}px` });
    dragRef.current = { id: e.pointerId, x: e.clientX, y: e.clientY, left, top };
  };
  const onPointerMove = (e: PointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.id !== e.pointerId) return;
    moveTo(drag.left + e.clientX - drag.x, drag.top + e.clientY - drag.y);
  };
  const onPointerUp = (e: PointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.id !== e.pointerId) return;
    moveTo(drag.left + e.clientX - drag.x, drag.top + e.clientY - drag.y, true);
    dragRef.current = null;
  };
  // 拖动被系统收走（手势被浏览器接管、指针丢了）也算松手：从停下的地方吸边
  const release = () => {
    const panel = panelRef.current;
    if (!dragRef.current || !panel) return;
    dragRef.current = null;
    moveTo(panel.offsetLeft, panel.offsetTop, true);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    const panel = panelRef.current;
    if (!panel) return;
    if (e.key === "Home") {
      e.preventDefault();
      const zone = panel.parentElement;
      if (zone) moveTo(zone.clientWidth, zone.clientHeight);
      return;
    }
    const directions: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
    const direction = directions[e.key];
    if (!direction) return;
    e.preventDefault();
    const step = e.shiftKey ? 50 : 10;
    moveTo(panel.offsetLeft + direction[0] * step, panel.offsetTop + direction[1] * step);
  };
  return (
    <div ref={panelRef} className="ask-float">
      <button
        type="button"
        className="ask-float-handle"
        aria-label={t("ask.moveCard")}
        title={t("ask.moveCard")}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={release}
        onLostPointerCapture={release}
        onKeyDown={onKeyDown}
      >
        <span className="ask-float-grip" aria-hidden="true" />
        {t("ask.needDecision")}
      </button>
      {children}
    </div>
  );
}

/** 卡内草稿（自由输入 / 勾选）走 shared `useAskDraft`，按 ask id 活在组件外（直改㉘，2026-09-12 Ethan）：
 *  loading 窗口里整片卡区会被藏起来（= 卸载），`useState` 的内容随之销毁，同步一结束卡回来人填的却没了。
 *  字段名三种卡各用各的（free / picked、mfree / mpicked、gfree）—— 同一张 ask 在这里与 MultiAsk 里 `picked` 形状不同，不能撞名。 */
function SingleAsk({ ask }: { ask: AskRequest }) {
  const userId = useAuthStore(s => s.user?.id);
  const [free, setFree] = useAskDraft<string>(ask, "free", () => "");
  const [picked, setPicked] = useAskDraft<Set<string>>(ask, "picked", () => new Set<string>());
  const locked = !useCanAnswerAsk(ask);
  const ownerOnly = useOwnerOnlyOption(ask);
  // 2026-09-21 · 「翻译」按钮（混语 team 才挂）：整张卡面向人的字一次翻完。**译文只进显示** ——
  // `answerAsk` 发回去的、`picked` 里记的、门禁精确匹配的，永远是原文 label。
  const lang = useAskTranslateToggle(ask);
  const tr = lang.tr;

  const submitMulti = () => {
    if (picked.size === 0 || locked) return;
    answerAsk(ask.id, [...picked].join(", "));
  };

  if (ask.gate) return <GateCard ask={ask} />;
  if (!canAnswerBrowserAsk(ask, userId)) return (
    <div className="ask-card">
      <div className="ask-header"><OriginTag ask={ask} /><LangToggle lang={lang} /></div>
      <div className="q">{tr(ask.question)}</div>
      <div className="autorun-note">{t("ask.browserWaiting", { name: ask.browserUserName ?? "…" })}</div>
    </div>
  );
  if (ask.questions && ask.questions.length > 0) return <MultiAsk ask={ask} />;

  return (
    <div className={locked ? "ask-card owner-only" : "ask-card"}>
      <div className="ask-header">
        <span className="tag amber">{ask.header ? tr(ask.header) : t("ask.needDecision")}</span>
        {ask.adminOnly && <span className="tag violet">{t("ask.ownerOnlyTag")}</span>}
        <OriginTag ask={ask} />
        <LangToggle lang={lang} />
      </div>
      <div className="q">{tr(ask.question)}</div>

      {ask.options.length > 0 && (
        <div className="opts">
          {ask.options.map((o) => {
            const ownerOnlyOpt = ownerOnly(o.label);
            return (
              <button
                key={o.label}
                className={`opt ${picked.has(o.label) ? "selected" : ""}`}
                title={ownerOnlyOpt ? t("ask.ownerOnlyOptionHint") : o.description && tr(o.description)}
                disabled={locked || ownerOnlyOpt}
                onClick={() => {
                  if (locked || ownerOnlyOpt) return;
                  if (ask.multiSelect) {
                    setPicked((p) => {
                      const n = new Set(p);
                      if (n.has(o.label)) n.delete(o.label);
                      else n.add(o.label);
                      return n;
                    });
                  } else {
                    answerAsk(ask.id, o.label);
                  }
                }}
              >
                {/* description **内联渲染**（2026-07-30）：此前只塞进 `title` 当 tooltip，而
                    mobile 一直是内联的 —— 两端不同源。会议归档的第二轮要求"看得到 title 和
                    相关细节"，tooltip 满足不了（触屏没有 hover，多选时也不可能逐个悬停比对）。
                    有细节的选项才切成两行布局，没细节的保持原来的单行按钮外观。 */}
                {o.description ? (
                  <span className="opt-body">
                    <span className="opt-label">{tr(o.label)}</span>
                    <span className="opt-desc">{tr(o.description)}</span>
                    {ownerOnlyOpt && <span className="opt-owner-hint">{t("ask.ownerOnlyOption")}</span>}
                  </span>
                ) : (
                  <>{tr(o.label)}{ownerOnlyOpt && <span className="opt-owner-hint">{t("ask.ownerOnlyOption")}</span>}</>
                )}
              </button>
            );
          })}
          {ask.multiSelect && (
            <button className="primary" onClick={submitMulti} disabled={picked.size === 0 || locked}>
              {t("ask.confirmPicked", { count: picked.size })}
            </button>
          )}
        </div>
      )}

      <div className="free">
        <input
          placeholder={t("ask.freePlaceholder")}
          value={free}
          disabled={locked}
          onChange={(e) => setFree(e.target.value)}
          onKeyDown={(e) => {
            if (!locked && isSubmitEnter(e) && free.trim()) answerAsk(ask.id, free.trim());
          }}
        />
        <button onClick={() => !locked && free.trim() && answerAsk(ask.id, free.trim())} disabled={locked || !free.trim()}>
          {t("common.reply")}
        </button>
      </div>
      {locked && <div className="autorun-note ask-owner-only-note">{t(ask.spaceAdminOnly ? "ask.spaceOwnerOnly" : "ask.ownerOnly")}</div>}
      {/* 这句话只对**真的 Auto-Run** 成立（bugfind #1）：从前它挂在所有引擎轮的卡上，
          于是普通聊天 @ 的卡也在说"确认按钮由 Auto-Run 自动处理" —— 那是假的。 */}
      {ask.origin === "autorun" && <div className="autorun-note">{t("ask.autorunNote")}</div>}
    </div>
  );
}

/** 多问题卡：每问独立选择/自由输入，全部答完一次提交（单问题模型下引擎把 Q1/Q2/Q3
 *  塞进一段正文，用户点任一选项整卡被 resolve，其余问题的答案就丢了 —— 2026-07-10 实录）。
 *  应答格式与 ask_user 工具描述约定一致：每问一行 `<header|Qn>: <answer>`。 */
function MultiAsk({ ask }: { ask: AskRequest }) {
  const qs = ask.questions!;
  const [picked, setPicked] = useAskDraft<Array<Set<string>>>(ask, "mpicked", () => qs.map(() => new Set<string>()));
  const [free, setFree] = useAskDraft<string[]>(ask, "mfree", () => qs.map(() => ""));
  const locked = !useCanAnswerAsk(ask);
  const lang = useAskTranslateToggle(ask);
  const tr = lang.tr;

  const answerOf = (i: number): string => {
    const f = free[i]!.trim();
    return f || [...picked[i]!].join(", ");
  };
  const allAnswered = qs.every((_, i) => answerOf(i).length > 0);
  const submit = () => {
    if (!allAnswered || locked) return;
    answerAsk(ask.id, qs.map((q, i) => `${q.header ?? `Q${i + 1}`}: ${answerOf(i)}`).join("\n"));
  };
  const toggle = (i: number, label: string, multi: boolean) => {
    setPicked((prev) =>
      prev.map((s, j) => {
        if (j !== i) return s;
        const n = new Set(s);
        if (multi) {
          if (n.has(label)) n.delete(label);
          else n.add(label);
        } else {
          const wasOn = n.has(label);
          n.clear();
          if (!wasOn) n.add(label);
        }
        return n;
      }),
    );
  };

  return (
    <div className={locked ? "ask-card owner-only" : "ask-card"}>
      <div className="ask-header">
        <span className="tag amber">{ask.header ? tr(ask.header) : t("ask.needDecision")}</span>
        <span className="tag">{t("ask.multiCount", { count: qs.length })}</span>
        {ask.adminOnly && <span className="tag violet">{t("ask.ownerOnlyTag")}</span>}
        <OriginTag ask={ask} />
        <LangToggle lang={lang} />
      </div>
      {ask.question && <div className="q">{tr(ask.question)}</div>}
      {qs.map((q, i) => (
        <div key={i} className="ask-sub">
          <div className="ask-sub-head">
            <span className="tag">{q.header ? tr(q.header) : `Q${i + 1}`}</span>
            {answerOf(i) && <span className="ask-sub-done">✓</span>}
          </div>
          <div className="q">{tr(q.question)}</div>
          {q.options.length > 0 && (
            <div className="opts">
              {q.options.map((o) => (
                <button key={o.label} className={`opt ${picked[i]!.has(o.label) ? "selected" : ""}`} title={o.description && tr(o.description)} disabled={locked} onClick={() => !locked && toggle(i, o.label, q.multiSelect)}>
                  {tr(o.label)}
                </button>
              ))}
            </div>
          )}
          <div className="free">
            <input
              placeholder={t("ask.freePlaceholder")}
              value={free[i]}
              disabled={locked}
              onChange={(e) => setFree((p) => p.map((v, j) => (j === i ? e.target.value : v)))}
            />
          </div>
        </div>
      ))}
      <div className="opts" style={{ marginTop: 12 }}>
        <button className="primary" onClick={submit} disabled={!allAnswered || locked}>
          {t("ask.submitAll", { count: qs.length })}
        </button>
      </div>
      {locked && <div className="autorun-note ask-owner-only-note">{t(ask.spaceAdminOnly ? "ask.spaceOwnerOnly" : "ask.ownerOnly")}</div>}
      {/* 这句话只对**真的 Auto-Run** 成立（bugfind #1）：从前它挂在所有引擎轮的卡上，
          于是普通聊天 @ 的卡也在说"确认按钮由 Auto-Run 自动处理" —— 那是假的。 */}
      {ask.origin === "autorun" && <div className="autorun-note">{t("ask.autorunNote")}</div>}
    </div>
  );
}

/** 门禁 chip 文案（化繁为简 P0，2026-08-25）：全部 gate id 人话化——"GATE A"/"Enter DEVELOP"
 *  对不懂状态机的人是黑话。key 齐在 i18n（缺一条会原样吐 key），新增 gate id 必须同步两处。 */
const GATE_CHIP_KEY: Record<string, Parameters<typeof t>[0]> = {
  A: "gate.chipA",
  B: "gate.chipB",
  C: "gate.chipC",
  develop: "gate.chipDevelop",
  design: "gate.chipDesign",
  verify: "gate.chipVerify",
  deploy: "gate.chipDeploy",
  maintain: "gate.chipMaintain",
};

/** 阶段门禁卡：Approve 精确按钮推进服务端状态机；反馈/驳回原样回给模型迭代。 */
function GateCard({ ask }: { ask: AskRequest }) {
  const [free, setFree] = useAskDraft<string>(ask, "gfree", () => "");
  const approve = ask.options[0]?.label ?? "Approve";
  const reject = ask.options[1]?.label ?? "Request changes";
  const lang = useAskTranslateToggle(ask);
  const tr = lang.tr;
  return (
    <div className="ask-card gate-card">
      <div className="ask-header">
        <span className="tag violet">{ask.gate && GATE_CHIP_KEY[ask.gate] ? t(GATE_CHIP_KEY[ask.gate]!) : `${t("gate.chip")} ${ask.gate}`}</span>
        <span className="tag amber">{ask.header && tr(ask.header)}</span>
        {/* 门禁卡同样要说来源（review #1）：`registerGate` 存了 origin 却没人渲染 = 字段
            白存，下一次改动就会把它漂掉。而且**批准 gate 是不可逆的** —— "这张门禁属于
            Auto-Run 的哪一项"比普通 ask 更值得当场说清楚。 */}
        <OriginTag ask={ask} />
        <LangToggle lang={lang} />
      </div>
      <div className="q gate-summary">{tr(ask.question)}</div>
      <div className="opts gate-actions">
        <button className="primary gate-approve" onClick={() => answerAsk(ask.id, approve)}>
          {tr(approve)}
        </button>
        <button className="opt" onClick={() => answerAsk(ask.id, reject)}>
          {tr(reject)}
        </button>
      </div>
      <div className="free">
        <input
          placeholder={t("gate.feedbackPlaceholder")}
          value={free}
          onChange={(e) => setFree(e.target.value)}
          onKeyDown={(e) => {
            if (isSubmitEnter(e) && free.trim()) answerAsk(ask.id, free.trim());
          }}
        />
        <button onClick={() => free.trim() && answerAsk(ask.id, free.trim())} disabled={!free.trim()}>
          {t("common.reply")}
        </button>
      </div>
      <div className="autorun-note">{t("gate.note")}</div>
    </div>
  );
}
