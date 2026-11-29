/**
 * T165 · 主管理员的 Capabilities 面（设置区单一入口，仅 owner 可见）——
 * Skills 与 MCP 是同一弹层里的两个 tab。
 *
 * 全目录视图（含 hidden 档）+ 三档切换（required / allowed / hidden）。
 * 生效时内置绿灯、自定义蓝灯；未生效橙灯，悬停及辅助标签解释档位/租户勾选的原因。
 * 来源紧跟名称，完整描述换行；行尾只留等宽的三档控件。
 * 入口可见性只是 UI 层的礼貌 —— 真正的闸在服务端 /api/library/admin/*（requireOwner，
 * 非 owner 直探路由 403）；这里对非 owner 根本不渲染（StudioView / AccountHud 两层都判）。
 */
import { useDeferredValue, useEffect, useState } from "react";
import { api, filterLibraryEntries, useToastStore } from "@genkiai-studio/shared";
import type { LibraryEntryView, LibraryKindParam, LibraryTier } from "@genkiai-studio/shared";
import { t } from "../../i18n.js";
import { LibrarySearch } from "../common/LibrarySearch.js";

const TIERS: LibraryTier[] = ["required", "allowed", "hidden"];
const KINDS: LibraryKindParam[] = ["skills", "mcp"];

/** 状态灯的悬停/辅助说明：保留档位与租户勾选造成的区别。 */
function whyEffective(e: LibraryEntryView): string {
  if (e.tier === "required") return t("library.effWhyRequired");
  if (e.tier === "hidden") return t("library.effWhyHidden");
  return t(e.enabled ? "library.effWhyAllowedOn" : "library.effWhyAllowedOff");
}

export function LibraryAdminModal({ onClose, initialKind, initialEntries }: { onClose: () => void; initialKind?: LibraryKindParam; initialEntries?: LibraryEntryView[] }) {
  const [kind, setKind] = useState<LibraryKindParam>(initialKind ?? "skills");
  // 两个 tab 各自缓存一份 —— 切回不再过 loading（initialEntries 仅供渲染探针注入：
  // 静态渲染不跑 effect；生产路径经 useEffect 拉真 API）
  const [entries, setEntries] = useState<Partial<Record<LibraryKindParam, LibraryEntryView[]>>>(initialEntries ? { [initialKind ?? "skills"]: initialEntries } : {});
  const [busySlug, setBusySlug] = useState<string | null>(null);
  const [queries, setQueries] = useState({ skills: "", mcp: "" });
  const query = queries[kind];
  const deferredQuery = useDeferredValue(query);
  const push = useToastStore((s) => s.push);

  useEffect(() => {
    let alive = true;
    api
      .libraryAdminEntries(kind)
      .then((list) => alive && setEntries((prev) => ({ ...prev, [kind]: list })))
      .catch((err: unknown) => {
        push({ tone: "error", text: err instanceof Error ? err.message : t("library.adminLoadFailed") });
        onClose();
      });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kind]);

  const setTier = (slug: string, tier: LibraryTier) => {
    if (busySlug) return;
    setBusySlug(slug);
    api
      .setLibraryTier(kind, slug, tier)
      .then((list) => setEntries((prev) => ({ ...prev, [kind]: list })))
      .catch((err: unknown) => push({ tone: "error", text: err instanceof Error ? err.message : t("library.adminSaveFailed") }))
      .finally(() => setBusySlug(null));
  };

  const list = entries[kind] ?? null;
  const visible = list ? filterLibraryEntries(list, deferredQuery) : null;
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal library-admin-modal">
        <div className="caps-head">
          <h3>{t("library.capsLabel")}</h3>
          <span className="caps-tabs" role="tablist" aria-label={t("library.capsLabel")}>
            {KINDS.map((k) => (
              <button key={k} type="button" role="tab" aria-selected={kind === k} className={kind === k ? "on" : ""} onClick={() => setKind(k)}>
                {t(k === "skills" ? "library.adminSkillsLabel" : "library.adminMcpLabel")}
              </button>
            ))}
          </span>
          <span className="spacer" />
          <button type="button" className="caps-close" aria-label={t("common.close")} onClick={onClose}>
            ×
          </button>
        </div>
        <div className="library-admin-hint">{t("library.adminHint")}</div>
        <LibrarySearch value={query} onChange={(value) => setQueries((prev) => ({ ...prev, [kind]: value }))} label={t(kind === "skills" ? "library.searchSkills" : "library.searchMcp")} />
        <div className="library-admin-list">
          {list === null && <div className="rail-empty">{t("common.loading")}</div>}
          {visible?.map((e) => (
            <div key={e.slug} className={`library-admin-row ${e.source}`} title={e.description || e.name}>
              <span className={`caps-status ${e.source} ${e.effective ? "on" : "off"}`} role="img" tabIndex={0}
                aria-label={`${t(e.effective ? "library.effOn" : "library.effOff")}: ${whyEffective(e)}`} title={whyEffective(e)} />
              <span className="caps-ident">
                <span className="caps-name-line">
                  <span className="library-name">{e.name}</span>
                  <span className={`library-src ${e.source}`}>{t(`library.src.${e.source}`)}</span>
                </span>
                {e.description && <span className="caps-desc">{e.description}</span>}
              </span>
              <span className="caps-tier" role="group" aria-label={e.name}>
                {TIERS.map((tier) => (
                  <button
                    key={tier}
                    type="button"
                    className={e.tier === tier ? "on" : ""}
                    disabled={busySlug === e.slug}
                    onClick={() => e.tier !== tier && setTier(e.slug, tier)}
                  >
                    {t(`library.tier.${tier}`)}
                  </button>
                ))}
              </span>
            </div>
          ))}
          {visible?.length === 0 && <div className="rail-empty">{t(query.trim() ? "library.codeSearchEmpty" : "library.empty")}</div>}
        </div>
      </div>
    </div>
  );
}
