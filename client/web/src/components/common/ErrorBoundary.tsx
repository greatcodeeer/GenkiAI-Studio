/**
 * 根级 ErrorBoundary（2026-09-12 Ethan：iPad Safari 进 Space 加载一会整页黑屏）。
 *
 * 此前 web 没有任何 boundary：React 树里任何一处 render / effect 抛出 ⇒ React 卸掉整棵树 ⇒ `#root` 空 ⇒ 只剩
 * body 底色 —— 暗色主题下就是"黑屏"，人拿不到任何线索，服务端日志也没有。这一层接住之后：
 *   · 画一块可读的错误面板（错误名 / 消息 / 栈头 / 组件栈头 / 版本 / UA / 房间），**Reload** 一键重来，
 *     **Copy details** 把现场拷到剪贴板（iPad 上截图也认得出来）；
 *   · `componentDidCatch` 把同一份现场经 `reportClientError` 送到服务端日志（`client error`，kind:"render"）。
 * 面板不依赖 i18n 以外的任何 store / 组件（它们可能正是炸掉的那一个），样式只用 theme.css 的 token。
 */
import { Component, type ErrorInfo, type ReactNode } from "react";
import { t } from "../../i18n.js";
import { crashContext, reportClientError } from "../../lib/client-error.js";

interface State {
  error: Error | null;
  componentStack: string | null;
  copied: boolean;
}

function headLines(s: string | null | undefined, n: number): string {
  if (!s) return "";
  return s.split("\n").slice(0, n).join("\n");
}

export function crashDetails(error: Error, componentStack: string | null): string {
  const ctx = crashContext();
  return [
    `${error.name}: ${error.message}`,
    headLines(error.stack, 14),
    componentStack ? `--- component stack ---\n${headLines(componentStack.trim(), 10)}` : "",
    `--- context ---`,
    `version: ${ctx.version ?? "?"}`,
    `room: ${ctx.room ?? "-"}`,
    `at: ${ctx.at}`,
    `ua: ${ctx.ua}`,
  ]
    .filter(Boolean)
    .join("\n");
}

export class ErrorBoundary extends Component<{ children: ReactNode }, State> {
  override state: State = { error: null, componentStack: null, copied: false };

  static getDerivedStateFromError(error: unknown): Partial<State> {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  override componentDidCatch(error: unknown, info: ErrorInfo): void {
    const err = error instanceof Error ? error : new Error(String(error));
    const componentStack = info.componentStack ?? null;
    this.setState({ componentStack });
    reportClientError({ kind: "render", message: `${err.name}: ${err.message}`, stack: err.stack, componentStack: componentStack ?? undefined });
  }

  private copy = async () => {
    const { error, componentStack } = this.state;
    if (!error) return;
    const text = crashDetails(error, componentStack);
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // Safari 没有用户手势 / 权限时 clipboard 会拒：退回选中文本让人长按复制
      const el = document.querySelector<HTMLPreElement>(".crash-details");
      if (el) {
        const range = document.createRange();
        range.selectNodeContents(el);
        const sel = window.getSelection();
        sel?.removeAllRanges();
        sel?.addRange(range);
      }
    }
    this.setState({ copied: true });
  };

  override render(): ReactNode {
    const { error, componentStack, copied } = this.state;
    if (!error) return this.props.children;
    return (
      <div className="crash-panel" role="alert">
        <div className="crash-card">
          <div className="crash-title">{t("crash.title")}</div>
          <div className="crash-sub">{t("crash.sub")}</div>
          <pre className="crash-details">{crashDetails(error, componentStack)}</pre>
          <div className="crash-actions">
            <button className="crash-btn primary" onClick={() => window.location.reload()}>
              {t("crash.reload")}
            </button>
            <button className="crash-btn" onClick={() => void this.copy()}>
              {copied ? t("crash.copied") : t("crash.copy")}
            </button>
          </div>
        </div>
      </div>
    );
  }
}
