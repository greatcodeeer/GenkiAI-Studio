/**
 * 打开着的那一张插件页（左栏挂在 Assistant 设置弹窗旁边）。页面开着时这个插件没了
 * （`plugins` 帧里那一格被撤掉、账号变成演示账号）⇒ 关掉，不留一张空页。
 */
import { useEffect } from "react";
import { usePluginsStore } from "@genkiai-studio/shared";
import { useIsDemo } from "../common/DemoBand.js";
import { IphonePluginPage } from "./IphonePluginPage.js";
import { MailPluginPage } from "./MailPluginPage.js";
import { availablePlugins, type PluginId } from "./plugin-model.js";

export function PluginPage({ id, onClose }: { id: PluginId; onClose: () => void }) {
  const plugins = usePluginsStore((s) => s.plugins);
  const demo = useIsDemo();
  const gone = !availablePlugins(plugins, demo).includes(id);
  useEffect(() => {
    if (gone) onClose();
  }, [gone, onClose]);
  if (gone) return null;
  return id === "mail" ? <MailPluginPage onClose={onClose} /> : <IphonePluginPage onClose={onClose} />;
}
