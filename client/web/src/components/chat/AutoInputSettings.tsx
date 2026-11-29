import { useEffect, useState } from "react";
import { addAutoInputPreset, AUTO_INPUT_MAX_LEN, AUTO_INPUT_TITLE, refreshAutoInput, removeAutoInputPreset, useAutoInputPresets } from "@genkiai-studio/shared";
import { Modal } from "../common/ui.js";
import { IcoTrash, IcoX } from "../common/icons.js";
import { isImeComposing } from "../common/keyboard.js";
import { t } from "../../i18n.js";

/**
 * 2026-09-17（Ethan）· **Auto-Input 预设列表的设置页**：从 Composer 弹层的设置键进来，**铺满视口**（`Modal className="auto-input-full"`：
 * 100vw × 100dvh、去圆角 / 描边——audit @ 0199111f #1 F2：首版是 640×720 封顶的居中弹窗，不算「全屏」），
 * 最上方标题 Auto-Input + 关闭，往下就是列表（每行一条 + 删除），底部一行添加（Enter / Add）。列表本身活在 shared
 * `auto-input.ts`（服务端正本、跟人走、跨设备 / 跨 Space 同步；2026-09-17 第二版），这里只是它的编辑面；Composer 的弹层订阅同一份，
 * 加完回去敲 `@` 立刻能选。打开时向服务端刷新一次，别的设备加的这里就能看到。
 */
export function AutoInputSettings({ onClose }: { onClose: () => void }) {
  const presets = useAutoInputPresets();
  useEffect(() => {
    refreshAutoInput();
  }, []);
  const [draft, setDraft] = useState("");
  const canAdd = draft.trim().length > 0;
  const add = () => {
    if (!canAdd) return;
    if (addAutoInputPreset(draft)) setDraft("");
  };
  return (
    <Modal onClose={onClose} className="auto-input-full">
      <div className="auto-input-modal" data-testid="auto-input-settings-page">
        <div className="ai-modal-head">
          <h3>{AUTO_INPUT_TITLE}</h3>
          <button type="button" className="ghost ai-modal-close" title={t("common.close")} aria-label={t("common.close")} onClick={onClose}>
            <IcoX size={14} />
          </button>
        </div>
        <div className="ai-modal-hint">{t("autoInput.hint")}</div>
        <div className="ai-modal-list" role="list">
          {presets.length === 0 ? (
            <div className="ai-empty">{t("autoInput.emptySettings")}</div>
          ) : (
            presets.map((p, i) => (
              <div className="ai-modal-row" role="listitem" key={`${i}:${p}`}>
                <span className="ai-modal-text" title={p}>
                  {p}
                </span>
                <button
                  type="button"
                  className="ghost ai-modal-del"
                  title={t("autoInput.remove")}
                  aria-label={t("autoInput.remove")}
                  data-testid="auto-input-remove"
                  onClick={() => removeAutoInputPreset(i)}
                >
                  <IcoTrash size={14} />
                </button>
              </div>
            ))
          )}
        </div>
        <div className="ai-modal-add">
          <input
            value={draft}
            maxLength={AUTO_INPUT_MAX_LEN}
            placeholder={t("autoInput.addPh")}
            aria-label={t("autoInput.addPh")}
            data-testid="auto-input-draft"
            autoFocus
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !isImeComposing(e)) {
                e.preventDefault();
                add();
              }
            }}
          />
          <button type="button" className="primary" disabled={!canAdd} data-testid="auto-input-add" onClick={add}>
            {t("common.add")}
          </button>
        </div>
      </div>
    </Modal>
  );
}
