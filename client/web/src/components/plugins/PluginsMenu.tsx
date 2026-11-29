/**
 * Plugins 入口：左栏 Assistant 页签底部那一行里，New assistant 键左边的一颗方形图标键，和它上方弹出的插件列表。
 *
 * 键：这个人有可用的插件才画（`availablePlugins`：演示账号没有，服务端没给 Mail / iPhone 的也不列）；iPhone 的主机在等批准时右上角一枚琥珀点。
 * 列表：`role="menu"`，宽度与下面那一行对齐；一行一个插件，Mail 在前：中性的瓦片、名字、行尾箭头，没有状态点也没有状态句（Ethan 2026-11-21）。
 * 读屏名是「名字, 状态句」（`mailStatus` / `iphoneStatus` 的整句）。点一行 ⇒ 打开那一页并收起列表。
 * 键盘：打开时焦点落在第一行；↑ ↓ 在行间走（到头接着绕回去）、Home / End 到首尾；Esc 与 Tab 收起，点列表外面也收起；收起后焦点回到键上。
 * 开着哪一个由左栏记（`ui`）：列表或页面开着时左栏要撑住抽屉（ProjectRail 的 `dialogOpen`）。
 */
import { useEffect, useRef, type KeyboardEvent } from "react";
import { usePluginsStore } from "@genkiai-studio/shared";
import { IcoChevronRight, IcoPlugins } from "../common/icons.js";
import { useIsDemo } from "../common/DemoBand.js";
import { t } from "../../i18n.js";
import { availablePlugins, iphoneStatus, mailStatus, pluginStatusLine, pluginsNeedAttention, type PluginId, type PluginStatus } from "./plugin-model.js";
import { PluginTile } from "./plugin-parts.js";

/** 左栏里插件界面开着的是哪一个：列表、某一页，或都没开。 */
export type PluginsUi = "menu" | PluginId | null;

const MENU_ID = "plugins-menu";

export function PluginsButton({ ui, onUi }: { ui: PluginsUi; onUi: (next: PluginsUi) => void }) {
  const plugins = usePluginsStore((s) => s.plugins);
  const demo = useIsDemo();
  const ids = availablePlugins(plugins, demo);
  const open = ui === "menu";
  // 列表开着时插件全没了（帧里撤掉、账号变成演示账号）：键不画了，「开着」也一并收掉
  useEffect(() => {
    if (open && ids.length === 0) onUi(null);
  }, [open, ids.length, onUi]);
  if (ids.length === 0) return null;
  const rows = ids.map((id): PluginRow =>
    id === "mail"
      ? { id, name: t("plugins.mail"), status: mailStatus(plugins.mail!) }
      : { id, name: t("plugins.iphone"), status: iphoneStatus(plugins.iphone!) });
  return (
    <>
      <button type="button" className="plugins-button" data-testid="plugins-button" title={t("plugins.title")} aria-label={t("plugins.title")}
        aria-haspopup="menu" aria-expanded={open} aria-controls={open ? MENU_ID : undefined} onClick={() => onUi(open ? null : "menu")}>
        <IcoPlugins size={18} />
        {pluginsNeedAttention(plugins) && <span className="plugins-button-dot" data-testid="plugins-attention" aria-hidden="true" />}
      </button>
      {open && <PluginsPopover rows={rows} onPick={onUi} onClose={() => onUi(null)} />}
    </>
  );
}

interface PluginRow {
  id: PluginId;
  name: string;
  status: PluginStatus;
}

function PluginsPopover({ rows, onPick, onClose }: { rows: PluginRow[]; onPick: (id: PluginId) => void; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const items = (): HTMLElement[] => [...(ref.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
  useEffect(() => {
    const trigger = ref.current?.parentElement?.querySelector<HTMLElement>(".plugins-button") ?? null;
    items()[0]?.focus();
    const onDown = (e: MouseEvent) => {
      const el = e.target as Node;
      // 键自己不算「外面」：它的点击负责收起
      if (ref.current?.contains(el) || trigger?.contains(el)) return;
      closeRef.current();
    };
    // Esc 在 window 上听：焦点不在列表里（点过说明字）也收得起来
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      closeRef.current();
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
      if (trigger?.isConnected) trigger.focus();
    };
  }, []);
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Tab") {
      onClose();
      return;
    }
    const list = items();
    const at = list.indexOf(document.activeElement as HTMLElement);
    const to = e.key === "ArrowDown" ? (at + 1) % list.length : e.key === "ArrowUp" ? (at - 1 + list.length) % list.length : e.key === "Home" ? 0 : e.key === "End" ? list.length - 1 : -1;
    if (to < 0) return;
    e.preventDefault();
    list[to]?.focus();
  };
  return (
    <div ref={ref} id={MENU_ID} className="plugins-pop" role="menu" aria-label={t("plugins.title")} data-testid="plugins-menu" onKeyDown={onKeyDown}>
      <div className="plugins-pop-cap" role="presentation">{t("plugins.title")}</div>
      {rows.map((row) => (
        <button key={row.id} type="button" role="menuitem" tabIndex={-1} className="plugins-row" data-testid={`plugins-row-${row.id}`}
          aria-label={`${row.name}, ${pluginStatusLine(row.status)}`} onClick={() => onPick(row.id)}>
          <PluginTile id={row.id} />
          <span className="plugins-row-name">{row.name}</span>
          <IcoChevronRight size={16} className="ico plugins-row-chev" />
        </button>
      ))}
    </div>
  );
}
