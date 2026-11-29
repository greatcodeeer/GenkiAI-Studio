/**
 * 插件页面的外框，Mail 与 iPhone 共用同一个（WorkspaceDialog：Esc 与 × 关闭、Tab 留在框内、关掉后焦点回到打开它的键）。
 * 尺寸：两页、每种状态都一样大，约占视口的 2/3（宽高各 66.7%，笔记本上至少 720 × 520，不超出视口）；小屏（≤ 900px）铺满整屏。
 * 页头（两页同高、同留白）：左边 44px 瓦片 + 标题 + 一行副题（`secondary`：Mail 是地址，iPhone 连上以后是手机名与 iOS 版本，没有就空着），
 * 右边是操作位（`actions`，关闭键的左边；两页的操作只放在这里，用 `PluginAction`），最后是关闭键。
 * 内容区铺满余下的高度，自己管滚动：里面放 `PluginSetup`（居中一栏）、`PluginPane`（铺满的一块）或 `PluginState`（居中的转圈 / 空 / 出错）。
 * 页面里的确认框（ConfirmHost）开着时，Esc 只关确认框：两层都在 window 上听 Esc，这里把自己的那一下让掉。
 * 让得掉靠的是次序：这一层的监听要排在确认框的前面（它先看到「确认框还开着」，确认框随后才把自己关掉）。
 * Modal 的监听跟着 `onClose` 的身份重挂，所以交给它的 `close` 一辈子是同一个函数（调用方的 `onClose` 记在 ref 里）：
 * 监听只在页面打开时挂一次，页面里后开的确认框永远排在它后面，哪怕左栏在确认框开着时重渲过。
 */
import { useCallback, useRef, type ReactNode, type Ref } from "react";
import { useConfirmStore } from "@genkiai-studio/shared";
import { WorkspaceDialog } from "../common/WorkspaceDialog.js";
import type { PluginId, PluginLook } from "./plugin-model.js";
import { PluginTile } from "./plugin-parts.js";

export function PluginDialog({ id, look, title, secondary, secondaryRef, actions, onClose, children }: {
  id: PluginId;
  look: PluginLook;
  title: string;
  /** 标题下面那一行；空串 / 不给 ⇒ 不画（页头高度不变）。 */
  secondary?: string;
  /** 副题那一行的元素（Mail 复制失败时选中地址用）。 */
  secondaryRef?: Ref<HTMLParagraphElement>;
  /** 页头右边的操作位。 */
  actions?: ReactNode;
  onClose: () => void;
  children: ReactNode;
}) {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const close = useCallback(() => {
    if (!useConfirmStore.getState().current) onCloseRef.current();
  }, []);
  const heading = (
    <div className="plugin-head">
      <PluginTile id={id} look={look} large />
      <div className="plugin-head-text">
        <h2>{title}</h2>
        {secondary && <p ref={secondaryRef} data-testid="plugin-secondary">{secondary}</p>}
      </div>
      {actions && <div className="plugin-head-actions" data-testid="plugin-actions">{actions}</div>}
    </div>
  );
  return (
    <WorkspaceDialog title={title} className="plugin-dialog" heading={heading} onClose={close}>
      <div className="plugin-body" data-testid={`plugin-page-${id}`}>{children}</div>
    </WorkspaceDialog>
  );
}
