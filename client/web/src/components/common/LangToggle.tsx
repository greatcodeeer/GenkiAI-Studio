import type { Ref } from "react";
import type { TranslateToggle } from "@genkiai-studio/shared";
import { IcoSpinner } from "./icons.js";
import { t } from "../../i18n.js";

/** 「翻译 / Translate」按钮（2026-09-21 Ethan）：混语 team 里挂在人类气泡 meta 行的左端（组头那只气泡）/ AI 回复组尾那一行的
 *  正文下方靠左（2026-10-17 Ethan）/ ask 卡头 / Issue 卡标题行，点一下翻成我的语言、再点回原文。
 *  挂不挂、翻什么都在 shared `useTranslateToggle`，这里只管长相。 */
export function LangToggle({ lang, className = "", anchorRef, beforeToggle }: { lang: TranslateToggle; className?: string; /** 聊天列表守按钮位置用（MessageList `useTranslateAnchor`） */ anchorRef?: Ref<HTMLButtonElement>; /** 点下去、还没翻之前先记一次按钮位置（MessageList `useTranslateMark`） */ beforeToggle?: (button: HTMLButtonElement) => void }) {
  if (!lang.available) return null;
  return (
    <button
      ref={anchorRef}
      type="button"
      className={`lang-toggle ${lang.on ? "on" : ""} ${lang.failed ? "failed" : ""} ${className}`.replace(/\s+/g, " ").trim()}
      title={lang.failed ? t("lang.failed") : undefined}
      aria-pressed={lang.on}
      aria-busy={lang.busy || undefined}
      disabled={lang.busy}
      onClick={(e) => {
        e.stopPropagation();
        beforeToggle?.(e.currentTarget);
        lang.toggle();
      }}
    >
      {lang.busy && <IcoSpinner size={10} />}
      {/* 字包一层并自带 baseline：消息头是 `align-items: baseline`，不然转圈图标一出现就成了钮的第一个 flex item、
          基线改取图标底边，整颗钮在所在行里上下挪 1px（iOS `ui/LangToggle` 同一个坑，2026-09-22） */}
      <span className="lang-toggle-label">{lang.label}</span>
    </button>
  );
}
