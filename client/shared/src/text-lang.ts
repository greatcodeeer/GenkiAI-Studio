/**
 * 「翻译」按钮的总闸（2026-09-21 Ethan）：team 里出现了不止一种语言，chat 消息 / ask 卡 / Issue 卡
 * 就挂一颗「翻译」按钮，读者点了才翻成自己的语言、再点回原文。
 *
 * **没有内容判断**：不猜这段字是不是读者的语言（AI 的回复语言跟着提问者走，对读者本来就不确定），
 * 也没有自动翻译 —— 同日先后试过的占优语言判据与面板自动翻译路已整条摘除，自动翻译以后另做。
 */
import type { UserLang } from "./types.js";

/** team 的语言构成（`ProjectInfo.teamLangs`）里是否出现了不止一种语言。 */
export function isMixedLangTeam(teamLangs: readonly UserLang[] | undefined): boolean {
  return !!teamLangs && new Set(teamLangs).size > 1;
}

/** 按钮上的字跟着读者的 Output Lang 走（两端 UI 本体只有英文一份，这颗钮恰恰是给读者语言用的）。 */
export function translateLabel(lang: UserLang | null | undefined, on: boolean): string {
  if (lang === "zh-CN") return on ? "原文" : "翻译";
  return on ? "Original" : "Translate";
}
