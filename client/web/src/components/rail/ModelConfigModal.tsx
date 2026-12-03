import { useEffect, useState } from "react";
import { api } from "@genkiai-studio/shared";
import type { SpaceModelConfigView } from "@genkiai-studio/shared";
import { Modal } from "../common/ui.js";
import { t } from "../../i18n.js";
import { ModelConfigSection } from "./ModelConfigSection.js";

/**
 * **Model configuration** —— Space 级一份的 claude / codex / gemini 名单 + 自建端点 + Assistant 的模型与 effort（2026-09-24 起独立入口；iOS 的同一页是 `mobile/modules/genkiai-chat/ios/Stores/ModelConfigSheet.swift`）。
 *
 * 从前它是 T158 Space Config 面（多平台绑定 + 备份查看）里的一段；那套 Space 级平台绑定连同页面已按 Ethan 当日拍板
 * 整体删除（机器级凭据改住项目 / 共享域；备份继续无页面运行，超时提醒照推）。这里只剩模型配置一件事。
 *
 * 可见性由服务端 `isSpaceAdmin` 说了算 —— 这里不再自己拼一套角色判断：`GET /api/space/models` 拿不到就什么都不画。
 * 正文（名单编辑 / Test / Save 与保存后的项目覆写修复）全在 `ModelConfigSection`，本文件只管加载与外壳。
 */
export function ModelConfigModal({ onClose }: { onClose: () => void }) {
  const [view, setView] = useState<SpaceModelConfigView | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const r = await api.spaceModelConfig();
        if (cancelled) return;
        setView(r.models);
        setError(null);
      } catch (err) {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <Modal onClose={onClose}>
      <div className="model-config">
        <div className="caps-head">
          <h3>{t("models.title")}</h3>
          <span className="spacer" />
          <button type="button" className="caps-close" aria-label={t("common.close")} onClick={onClose}>
            ×
          </button>
        </div>
        {error ? (
          <div className="status-service-error">{error}</div>
        ) : !view ? (
          <div className="status-service-hint">{t("common.loading")}</div>
        ) : (
          <ModelConfigSection view={view} onSaved={(models) => setView(models)} />
        )}
      </div>
    </Modal>
  );
}
