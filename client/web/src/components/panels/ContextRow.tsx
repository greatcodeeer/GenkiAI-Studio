/**
 * 「会话上下文」行（2026-07-28 起）——此前散在 Chat 头部的 ctx pill + 弹层
 * + New Chat 按钮整体搬到这里，让聊天头部只留与当轮直接相关的控件（Interrupt）。
 * 挂载点：2026-07-28 起在 Status / Settings 的 Current 分区；**2026-09-28（Ethan）起在项目设置弹窗的模型表上方**
 * （`ProjectSettingsModal`），Current 从 MODEL 开始。**2026-09-29（Ethan）起任意项目的设置都挂**：数据与动作目标来自
 * `useProjectContext(弹窗的项目)`（活跃项目读 store 实时值，别的项目按需拉 + 列表帧驱动重拉），由弹窗传进 `view`；
 * 不传时退回活跃项目（冒烟直接渲染本组件走的就是这条）。
 *
 * 搬家顺带把弹层拆平：Chat 头部空间紧张才需要点开才看细节，Status 这边直接摊开、少一次点击——
 * 第一行（`.status-ctx-actions`）左边是「Context」小标题、右边并排放 Compact 与重置（New Chat）两颗动作键，
 * 第二行才是百分比 / 进度条 / tokens（2026-09-17 Ethan：动作键不再与进度挤在同一行；2026-09-20 Ethan：动作键居右、
 * 左侧补小标题、标题行提到数字行之上，Compact 的常驻解释句撤掉 —— 解释只留在按钮的 title 里，面板更清爽）。
 *
 * **T116（2026-08-18）撤掉了「主项目特判」这道假门，不要再加回来。** 原先这里有一支
 * `isMain ? <一句"主项目上没有引擎会话"的文案> : <整行>`（那条 i18n 键与它专用的样式类已随
 * 本次一并删除），依据是「主项目
 * MAINTAIN 直通 ChatAssistant 无持久引擎会话」。那条依据说的是**聊天路由**归谁消费
 * （server `main.ts` 的 `routesToAssistant`），推不到**引擎会话是否存在**：主项目的队列
 * 任务一直走 `project-session` 的真引擎会话，服务端对它照发 `session.hasSession=true`
 * 与实时 ctx，屏幕上那句话是在说一件与自家数据相反的假话（AUDIT `79eb53d3`；同一条依据
 * 对 20+ 个 MAINTAIN 子项目一字不差地成立，而它们从来都正常显示百分比）。
 * 所以这一行的一切分歧只许来自 `session` / `ctx` 这两份**数据**，不许来自项目身份 ——
 * 要表达"没有引擎会话"就问 `session.hasSession`，不要问 `isMain`。
 */
import type { CSSProperties } from "react";
import { confirmDialog, useActiveProjectStore, useProjectContext, type ProjectContextState } from "@genkiai-studio/shared";
import { IcoAlertTriangle, IcoCircleCheck, IcoCompact, IcoNewChat, IcoSpinner } from "../common/icons.js";
import { timeShort } from "../common/ui.js";
import { t } from "../../i18n.js";

/** 「Start a new chat?」确认 ⇒ 项目房 New Chat。项目设置里的重置钮与聊天卡标题行的新对话钮（ChatWorkspaceHeader）共用这一个确认框。 */
export function confirmProjectNewChat(newChat: () => void): void {
  void confirmDialog({
    title: t("chat.newChatConfirmTitle"),
    body: t("chat.newChatConfirmBody"),
    confirmLabel: t("chat.newChat"),
  }).then((ok) => {
    if (ok) newChat();
  });
}

export function ContextRow({ view }: { view?: ProjectContextState }) {
  const activeId = useActiveProjectStore((s) => s.projectId);
  const own = useProjectContext(view ? null : activeId);
  const { projectId, ctx, session, turn, aiTyping, loaded, failed, compact, newChat } = view ?? own;
  // 没有项目时整行无意义（ctx 与重置都是项目级的；席位房 useProjectContext 也回 null）
  if (!projectId) return null;

  const pct = ctx.percent;
  const tone = pct != null && pct >= 90 ? "danger" : pct != null && pct >= 70 ? "warn" : "";
  const busy = turn.activity !== "idle";
  // 八调八批的席位房禁用（数字是上一个项目的、动作却打到席位房）随 2026-09-29 的按项目取数退场：
  // 动作一律带本行项目的 id 发帧，席位房在 useProjectContext 里就被挡掉了。没拉到 / 拉取失败 ⇒ 数字不可信，两颗都禁。
  const canCompact = pct != null && pct >= 20 && !busy && !ctx.compacting && session.hasSession && loaded && !failed;
  // 与 Chat 头部旧按钮同一条守卫：aiTyping 也算忙，助手基于旧上下文的回复不该落进新对话
  const canReset = !busy && !aiTyping && loaded && !failed;

  const requestNewChat = () => confirmProjectNewChat(newChat);

  return (
    <div className="status-ctx">
      {/* 2026-09-17（Ethan）：两颗动作键不再与百分比 / 进度条 / tokens 挤在同一行 —— 自成一行、并排（.status-ctx-actions）。
          2026-09-20（Ethan）：这一行升为标题行 —— 左「Context」、两颗键居右，数字行落到它下面。
          守卫 / 判据一字不动：canCompact / canReset 与按钮的 class、glyph、文字都还是原来的。 */}
      <div className="status-ctx-actions">
        <span className="status-ctx-title">{t("chat.ctxUsage")}</span>
        {/* 化繁为简 P0（2026-08-25 用户拍板）：图标补可见文字——T63「去文字纯图标」被推翻
            （触屏/iPad 拿不到 title，无文字按钮等于无解释）。glyph 素材与守卫真值表不动，
            ctx-icons-smoke 的"文本节点空集"断言随本批翻面；compacting 仍以 spinner 替位。 */}
        <button
          className="ghost icon-btn ctx-compact-btn ctx-labeled"
          disabled={!canCompact}
          aria-label={ctx.compacting ? t("chat.compacting") : t("chat.compact")}
          title={ctx.compacting ? t("chat.compacting") : t("chat.compactHint")}
          onClick={() => compact()}
        >
          {ctx.compacting ? <IcoSpinner size={20} /> : <IcoCompact size={20} />}
          <span className="ctx-btn-label">{ctx.compacting ? t("chat.compacting") : t("chat.compact")}</span>
        </button>
        {/* 重置从前钉在数字行右端（margin-left:auto；2026-09-17 起两颗并排在本行，CSS 把这一行里的 auto margin 归零 ——
            2026-09-20 起把两颗一起推到右边的是左侧标题的 margin-right:auto）。
            不要改回 <span class="spacer">：`.spacer` 在本仓没有全局规则，只有 .chat-head/.panel-head
            等限定作用域的定义，放这儿命中不到任何规则、宽度恒为 0。
            glyph = Material Symbols reset（T63 指定素材） */}
        <button
          className="ghost icon-btn status-ctx-reset ctx-labeled"
          aria-label={t("chat.newChat")}
          title={t("chat.newChatTitle")}
          disabled={!canReset}
          onMouseDown={(e) => e.preventDefault()}
          onClick={requestNewChat}
        >
          {/* 20px：与它在 chat 头部时同尺寸，搬家不改外观 */}
          <IcoNewChat size={20} />
          <span className="ctx-btn-label">{t("chat.newChat")}</span>
        </button>
      </div>
      <div className="status-ctx-row">
        <span className={`ctx-pct ${tone}`.trim()} title={t("chat.ctxTitle")}>
          {pct == null ? "—" : `${pct}%`}
        </span>
        <div className={`ctx-bar ${tone}`.trim()} title={t("chat.ctxTitle")}>
          <i style={{ width: `${pct ?? 0}%` } as CSSProperties} />
        </div>
        {ctx.windowTokens !== null && (
          <span className="ctx-tokens">
            {t("chat.ctxTokens", { used: fmtTokens(ctx.usedTokens ?? 0), window: fmtTokens(ctx.windowTokens) })}
          </span>
        )}
      </div>

      {failed && <div className="ctx-sub">{t("chat.ctxLoadFailed")}</div>}
      {ctx.updatedAt !== null && !ctx.compacting && <div className="ctx-sub">{t("chat.ctxUpdated", { time: timeShort(ctx.updatedAt) })}</div>}
      {busy && !ctx.compacting && <div className="ctx-sub">{t("chat.compactBusyHint")}</div>}
      {ctx.lastCompact && !ctx.compacting && (
        <div className={`ctx-status ${ctx.lastCompact.ok ? "ok" : "err"}`}>
          {ctx.lastCompact.ok ? <IcoCircleCheck size={12} /> : <IcoAlertTriangle size={12} />}
          <span>
            {ctx.lastCompact.ok
              ? ctx.lastCompact.preTokens !== undefined && ctx.lastCompact.postTokens !== undefined
                ? t("chat.compactOk", { pre: fmtTokens(ctx.lastCompact.preTokens), post: fmtTokens(ctx.lastCompact.postTokens) })
                : t("chat.compactOkPlain")
              : t("chat.compactFailed", { error: ctx.lastCompact.error ?? "" })}
            {" · "}
            {timeShort(ctx.lastCompact.at)}
          </span>
        </div>
      )}
    </div>
  );
}

/** 从 ChatPane **原样**搬来（那边的 CtxMenu 已撤，原地无调用点）——搬家不顺手改数字格式，
 *  否则同一份 tokens 在两个版本间会显示出差异，看着像数据变了。 */
function fmtTokens(n: number): string {
  if (n >= 100_000) return `${Math.round(n / 1000)}k`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}
