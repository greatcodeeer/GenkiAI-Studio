/**
 * 连接 / 水合 / 同步遮罩（2026-07-28 起，2026-07-29 全屏化+同步态）—— 对应 iOS 的 `ReconnectOverlay`。
 *
 * 判据**全部来自 shared 的 `useOverlayState()`**，这里只负责画。两端各写一份判据的时代到此为止：
 * 新语义（回前台先盖上 / 快照没回来算没同步完 / 两道超时兜底）任何一处分叉都会变成
 * 「一端锁死一端放行」。
 *
 * 形态沿用 iOS 那轮用户拍板的：全屏阻断 / 带手动 Retry；1.2s 宽限只留给**非 resume** 的普通抖动。
 * 2026-07-29 起卡片改成**整屏 full-bleed 面板**（不再是居中小 HUD），出入场都有动画。
 *
 * 2026-08-28（Meng 拍板）：软相位（syncing / reconnecting）不再走这层 —— `show` 只对硬相位
 * 为真，软相位由 Composer 发送键的 `connBusy` 三柱动画表达（见 sync-gate 的出口分流）。
 * 下面 syncing 的双行渲染分支**保留**：updating 复用它，且落幕尾巴的 latch 相位可能还是 syncing。
 *
 * **必须配合 `App` 那边对底层子树的 `inert`** —— 单靠这层 fixed 元素只挡得住指针，挡不住键盘：
 * 断线前若焦点还在 Composer 的 textarea 上，Enter 照样能穿到底下（review #3 @ `90a7eac` 的 major）。
 */
import { useEffect, useRef, useState } from "react";
import { connectStudio, logoutStudio, useConfirmStore, useOverlayState, type OverlayState } from "@genkiai-studio/shared";
import { IcoAlertTriangle, IcoLoadingRing } from "./icons.js";
import { t } from "../../i18n.js";

/** 退场动画时长；必须与 theme.css 里 `.conn-overlay.leaving` 的 transition 对齐。 */
const LEAVE_MS = 160;

export type ConnectionState = OverlayState;

/** `App` 用它决定是否 `inert` 掉底层子树，本组件用它渲染 —— 同一个对象，不可能分叉。 */
export function useConnectionState(): ConnectionState {
  return useOverlayState();
}

export function ConnectionOverlay({ state }: { state: ConnectionState }) {
  const { show, phase, syncingProjectName, countdown, authError, updatingVersion } = state;
  const [retrying, setRetrying] = useState(false);
  const cardRef = useRef<HTMLDivElement>(null);
  /** 确认框（画在遮罩之上、不吃 inert）开着时，焦点归它 */
  const confirmOpen = useConfirmStore((s) => !!s.current);

  /**
   * 退场动画：`show` 落下后先挂 `.leaving` 播 160ms 淡出，再真正卸载。
   * iOS 侧本来就有 `FadeIn/FadeOut`，web 之前只有入场的 `fadeIn` —— 遮罩是"啪"地消失的。
   */
  const [mounted, setMounted] = useState(show);
  const [leaving, setLeaving] = useState(false);
  useEffect(() => {
    if (show) {
      setMounted(true);
      setLeaving(false);
      return;
    }
    if (!mounted) return;
    setLeaving(true);
    const timer = setTimeout(() => {
      setMounted(false);
      setLeaving(false);
    }, LEAVE_MS);
    return () => clearTimeout(timer);
  }, [show, mounted]);

  useEffect(() => {
    if (!retrying) return;
    const timer = setTimeout(() => setRetrying(false), 1200);
    return () => clearTimeout(timer);
  }, [retrying]);

  // 把焦点从底层（可能是 Composer 的 textarea）拽进遮罩：inert 会让底层不可聚焦，
  // 但已经落在那儿的焦点得主动挪走，否则这一次的 Enter 仍会打在旧目标上。
  //
  // **但确认框开着时不能抢**（review #2 @ `0ef2021d`）：`ConfirmHost` 画在遮罩**之上**且
  // 不吃 inert，把键盘/读屏焦点拽到下面这层，等于让用户对着一个看不见的对话框打字。
  useEffect(() => {
    if (!show || confirmOpen) return;
    cardRef.current?.focus();
  }, [show, confirmOpen]);

  if (!mounted) return null;

  const retry = () => {
    setRetrying(true);
    // connectStudio 会关掉旧 socket（连同排队的退避定时器）另开一发 —— 正是"立刻重拨"
    connectStudio();
  };

  const fatal = phase === "fatal";
  const stopped = phase === "stopped";
  const syncing = phase === "syncing";
  const hydrating = phase === "hydrating";
  /** T157 · 租户机自更新：切换 + 重启期间的断线说「正在更新」，完成后自动重连 */
  const updating = phase === "updating";
  /** 水合期 / 同步态 / 更新中不该让用户点 Retry —— 但按钮要留着占位，见下方渲染处的注释 */
  const hideAction = syncing || hydrating || updating;

  /**
   * **穷尽 switch + `never` 兜底**：将来谁往 shared 的 `OverlayPhase` 加一档，这里 tsc 直接
   * 编译不过，而不是悄悄落进某个兜底分支。iOS 侧正是因为末尾兜底成 "Connecting"，
   * 把新加的 `hydrating` 显示成了「Connecting + Retry now」（review #1 @ `773df478`）；
   * web 当时凑巧写全了，但同样的坑值得一并封死。
   */
  const title = ((): string => {
    switch (phase) {
      case "hydrating":
        return t("conn.loading");
      case "fatal":
        return t("conn.sessionEnded");
      case "stopped":
        return t("conn.offline");
      case "syncing":
        // 渲染处对 syncing 走专用双行块（Syncing / 项目名各一行 —— 2026-08-14 Ethan：
        // 单行拼接长项目名必然省略号；iOS 已改，此处对齐）。这里保留返回值只为穷尽 switch。
        return t("conn.syncing");
      case "reconnecting":
        return t("conn.reconnecting");
      case "connecting":
        return t("conn.connecting");
      case "updating":
        // 渲染处同 syncing 走双行块（Updating / 目标版本）；这里只为穷尽 switch
        return t("conn.updating");
      default: {
        const never: never = phase;
        return never;
      }
    }
  })();

  /**
   * 副标题：把"正在自动重试…"这句永远不变的空话换成会走的秒数。三态互斥且都要说得准：
   *   · 排着队 → 「Retrying in 3s…」（数字来自真正的定时器，不是另算一份）
   *   · 正在拨 → 回落到原来那句（此刻确实没有可倒数的东西，显示 0s 会像卡住）
   *   · 停手了 → 说清「不会再自动重试了，点按钮」
   */
  const sub = ((): string => {
    switch (phase) {
      case "hydrating":
        return t("conn.loadingSub");
      case "fatal":
        return authError ?? "";
      case "stopped":
        return t("conn.retryStopped");
      case "syncing":
        return t("conn.syncingSub");
      case "reconnecting":
      case "connecting":
        return countdown != null ? t("conn.retryIn", { s: countdown }) : t("conn.retryingAuto");
      case "updating":
        return t("conn.updatingSub");
      default: {
        const never: never = phase;
        return never;
      }
    }
  })();

  // aria-busy 必须跟着"真的还在忙"走：停手之后底下什么都没跑，还报 busy 是骗读屏用户
  return (
    <div
      className={leaving ? "conn-overlay leaving" : "conn-overlay"}
      role="alertdialog"
      // 确认框在上时由它当模态，遮罩不能同时声称自己是（读屏会打架）
      aria-modal={!confirmOpen}
      aria-live="polite"
      aria-busy={!fatal && !stopped}
      ref={cardRef}
      tabIndex={-1}
    >
      <div className="conn-scrim" />
      <div className="conn-card">
        {fatal ? (
          <>
            <div className="conn-glyph fatal">
              <IcoAlertTriangle size={26} />
            </div>
            {/* 标题区恒高（.conn-title-zone）：与 syncing 双行形态同框等高，列高不随相位变 */}
            <div className="conn-title-zone">
              <div className="conn-title">{title}</div>
            </div>
            <div className="conn-sub">{sub}</div>
            <button className="conn-action" onClick={() => void logoutStudio()}>
              {t("conn.signInAgain")}
            </button>
          </>
        ) : (
          <>
            {/* 停手之后不能再转圈：转圈是"正在努力"的承诺，而此刻底下一个定时器都没有 */}
            <div className={stopped ? "conn-glyph idle" : "conn-glyph"}>
              {stopped ? <IcoAlertTriangle size={26} /> : <IcoLoadingRing size={38} />}
            </div>
            {/* 标题区恒高：syncing 拆成「Syncing / 项目名」两行小字（2026-08-14 Ethan ——
                单行拼接必然省略号；缩字 + 换行才放得下完整项目名），其余相位仍是单行大字。
                两种形态装在同一个定高 zone 里居中，列高不随相位变（iOS 同款治法）。 */}
            <div className="conn-title-zone">
              {syncing ? (
                <>
                  <div className="conn-sync-label">{t("conn.syncing")}</div>
                  <div className="conn-sync-name">{syncingProjectName ?? t("conn.syncingFallback")}</div>
                </>
              ) : updating ? (
                <>
                  {/* T157 · 复用 syncing 的双行形态：Updating / 目标版本 —— 不新写模块 */}
                  <div className="conn-sync-label">{t("conn.updating")}</div>
                  <div className="conn-sync-name">{updatingVersion?.to ?? updatingVersion?.from ?? ""}</div>
                </>
              ) : (
                <div className="conn-title">{title}</div>
              )}
            </div>
            {/**
             * **倒数期间必须把这块从 live region 里摘出去**：外层是 `aria-live="polite"`，
             * 而秒数每 1s 变一次 —— 不摘的话读屏会一秒一遍地念「Retrying in 5s、4s、3s…」。
             * 只在倒数时关：翻到「已停手」那一刻文案是要念的（title 同时变，一并播报）。
             */}
            <div className="conn-sub" aria-live={!stopped && !syncing && countdown != null ? "off" : undefined}>
              {sub}
            </div>
            {/**
             * **Retry 按钮永远占位，只是不显示**（bugfind #1 @ `f23d1e4c` 的治本第 1 条，
             * 与 iOS `ReconnectOverlay` 同一处修法 —— 两端同源同 bug，只修一端下轮必复现）。
             *
             * 语义没变：水合期没有可重拨的连接、同步态是连接好好的只是数据在路上，两者都
             * 不该让用户点。变的是实现 —— 旧写法把「该不该点」直接映射成「节点存不存在」，
             * 而 `.conn-card` 是 `height:100%` + `justify-content:center` 的整列居中：
             * 按钮一进一出，列高就变，居中把差值一分为二，上方的图标/标题跟着位移。
             *
             * `visibility:hidden` 而不是 `display:none`：前者**保留布局盒子**（正是我们要的），
             * 而且天然不进无障碍树、不吃指针事件。再加 `disabled` + `tabIndex={-1}`，
             * 键盘 Tab 也走不进来 —— 不能留一颗看不见却能聚焦触发的按钮。
             */}
            <button
              className={hideAction ? "conn-action is-hidden" : "conn-action"}
              disabled={retrying || hideAction}
              aria-hidden={hideAction || undefined}
              tabIndex={hideAction ? -1 : undefined}
              onClick={retry}
            >
              {retrying ? t("conn.retrying") : t("conn.retryNow")}
            </button>
          </>
        )}
      </div>
    </div>
  );
}
