/**
 * 渲染层共用的「帧 → 属性」换算：viewBox、点（粒子 / 三点）的填充与变换。
 * web（React SVG）与 iOS（react-native-svg）各自只做标签拼装，数值都从这里来——两端画出来一样。
 */
import type { BotFrame } from "./engine.js";
import { DEMI_VIEWBOX, RAYON } from "./repere.js";
import { mixHex } from "./skins.js";

export const BOT_VIEWBOX = `${-DEMI_VIEWBOX} ${-DEMI_VIEWBOX} ${DEMI_VIEWBOX * 2} ${DEMI_VIEWBOX * 2}`;
export const BOT_VB = DEMI_VIEWBOX;

export type DotAttrs =
  | { kind: "circle"; fill: string; opacity: number; cx: number; cy: number; r: number }
  | { kind: "path"; fill: string; opacity: number; d: string; transform: string };

/** 一个点是简单圆盘，除非状态给了形状（"!" 的斜滴）：path 以球半径为单位、以原点为中心，用 translate/rotate/scale 摆放。
 *  颜色缺省跟主体；`depth` 给粒子——越远越融进纸面。 */
export function dotAttrs(dot: BotFrame["dots"][number], ink: string, paper: string): DotAttrs {
  const fill = dot.color ?? (dot.depth === undefined ? ink : mixHex(paper, ink, dot.depth));
  if (dot.d) return { kind: "path", fill, opacity: dot.opacity, d: dot.d, transform: `translate(${dot.x} ${dot.y}) rotate(${dot.rot ?? 0}) scale(${RAYON})` };
  return { kind: "circle", fill, opacity: dot.opacity, cx: dot.x, cy: dot.y, r: dot.r };
}
