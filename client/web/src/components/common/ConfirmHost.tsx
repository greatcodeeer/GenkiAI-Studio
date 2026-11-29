import { useState } from "react";
import { isSubmitEnter } from "./keyboard.js";
import { confirmTextMatches, resolveConfirm, useConfirmStore } from "@genkiai-studio/shared";
import { Modal } from "./ui.js";
import { t } from "../../i18n.js";

/** 全站确认对话框（替代 window.confirm）。App 挂一份，confirmDialog() 触发。 */
export function ConfirmHost() {
  const spec = useConfirmStore((s) => s.current);
  const [entry, setEntry] = useState({ spec, text: "" });
  if (!spec) return null;
  const input = entry.spec === spec ? entry.text : "";
  const matches = confirmTextMatches(spec.requiredText, input);
  const submit = () => {
    if (useConfirmStore.getState().current === spec) resolveConfirm(true, input);
  };
  // `aboveConnectionOverlay`：唯一一个要画在连接遮罩**之上**的弹层 —— 断线时仍可能弹确认框
  // （如 Restart services），被自己人挡住就成了死局。它挂在 `.app-shell` 之外，不受 inert 影响。
  // `acknowledge`：告知类弹窗只认那颗确认键 —— Modal 的 Esc / 点遮罩两条关闭路都不作数（T266：点了 OK 才关）。
  return (
    <Modal onClose={() => { if (!spec.acknowledge) resolveConfirm(false); }} aboveConnectionOverlay>
      <div className="confirm-dialog">
        <div className="cd-title">{spec.title}</div>
        {spec.body && <div className="cd-body">{spec.body}</div>}
        {spec.requiredText !== undefined && <label className="cd-name-field">
          <span>{t("common.typeNameToDelete")}</span>
          <strong className="cd-required-name">{spec.requiredText}</strong>
          <input
            value={input}
            onChange={(e) => setEntry({ spec, text: e.target.value })}
            autoFocus autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false}
            aria-label={t("common.confirmName")}
            onKeyDown={(e) => { if (isSubmitEnter(e)) { e.preventDefault(); submit(); } }}
          />
        </label>}
        <div className="cd-actions">
          {!spec.acknowledge && <button onClick={() => resolveConfirm(false)}>{spec.cancelLabel ?? t("common.cancel")}</button>}
          <button className={spec.danger ? "danger-btn" : "primary"} onClick={submit} disabled={!matches} autoFocus={spec.requiredText === undefined}>
            {spec.confirmLabel ?? t("common.confirm")}
          </button>
        </div>
      </div>
    </Modal>
  );
}
