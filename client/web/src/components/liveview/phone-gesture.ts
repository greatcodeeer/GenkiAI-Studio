/**
 * 手机实时画面的手势分类与坐标换算（纯计算，`phone-view` 探针核对；iOS 端是同一套规则）。
 *
 * 坐标：上行的 x / y 是**画出来的那张图**里的比例 0..1（不是 canvas 元素、更不是整块画面区）——画面区按手机的长宽比
 * 等比放进去（contain），四周的黑边不算手机。
 *
 * 分类（契约 D.1）：按下 → 抬起，离按下点最远处 < 10 px 且 < 500 ms ⇒ tap；< 10 px 且 ≥ 500 ms ⇒ long（ms = 按住的时长，
 * 夹在 300..5000）；否则 ⇒ swipe（ms = 手势时长，夹在 50..2000）。按下点在图外 ⇒ 不发（点在黑边上）；swipe 的终点夹进图里。
 */
import type { PhoneViewInput } from "@genkiai-studio/shared";

/** 按下到抬起离按下点最远不到这么多 CSS 像素才算点（tap / long）。 */
export const TAP_SLOP_PX = 10;
/** 按住这么久（含）以上算长按。 */
export const LONG_PRESS_MS = 500;
/** 长按时长的上下限（helper `live` 的 `long.ms` 范围）。 */
export const LONG_MIN_MS = 300;
export const LONG_MAX_MS = 5000;
/** 滑动时长的上下限。 */
export const SWIPE_MIN_MS = 50;
export const SWIPE_MAX_MS = 2000;

export interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** 一次指针手势：按下点 (x0, y0, t0)、抬起点 (x1, y1, t1)（client 坐标、毫秒）；moved = 途中离按下点最远的距离（不给 = 按下与抬起两点的距离）。 */
export interface GestureTrack {
  x0: number;
  y0: number;
  t0: number;
  x1: number;
  y1: number;
  t1: number;
  moved?: number;
}

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
/** 比例保留 4 位小数（够 1 万像素宽的屏，帧也小）。 */
const round4 = (v: number): number => Math.round(v * 10_000) / 10_000;

/** 宽 iw × 高 ih 的图等比放进 box（object-fit: contain）画在哪：居中，宽或高贴满。图或盒子没有尺寸 ⇒ 盒子本身。 */
export function containRect(box: Rect, iw: number, ih: number): Rect {
  if (!(iw > 0) || !(ih > 0) || !(box.width > 0) || !(box.height > 0)) return { ...box };
  const scale = Math.min(box.width / iw, box.height / ih);
  const width = iw * scale;
  const height = ih * scale;
  return { left: box.left + (box.width - width) / 2, top: box.top + (box.height - height) / 2, width, height };
}

/** client 点 (x, y) 在画出来的图 rect 里的比例位置（夹在 0..1）；inside = 点落在图上（含边）。 */
export function phoneFraction(rect: Rect, x: number, y: number): { x: number; y: number; inside: boolean } {
  if (!(rect.width > 0) || !(rect.height > 0)) return { x: 0, y: 0, inside: false };
  const fx = (x - rect.left) / rect.width;
  const fy = (y - rect.top) / rect.height;
  return { x: round4(clamp(fx, 0, 1)), y: round4(clamp(fy, 0, 1)), inside: fx >= 0 && fx <= 1 && fy >= 0 && fy <= 1 };
}

/** 一次手势 ⇒ 上行的一条输入（tap / long / swipe）；按下点不在图上 ⇒ null。 */
export function classifyGesture(g: GestureTrack, rect: Rect): Extract<PhoneViewInput, { t: "tap" | "long" | "swipe" }> | null {
  const start = phoneFraction(rect, g.x0, g.y0);
  if (!start.inside) return null;
  const ms = Math.max(0, g.t1 - g.t0);
  const moved = Math.max(g.moved ?? 0, Math.hypot(g.x1 - g.x0, g.y1 - g.y0));
  if (moved < TAP_SLOP_PX) {
    if (ms < LONG_PRESS_MS) return { t: "tap", x: start.x, y: start.y };
    return { t: "long", x: start.x, y: start.y, ms: Math.round(clamp(ms, LONG_MIN_MS, LONG_MAX_MS)) };
  }
  const end = phoneFraction(rect, g.x1, g.y1);
  return { t: "swipe", x1: start.x, y1: start.y, x2: end.x, y2: end.y, ms: Math.round(clamp(ms, SWIPE_MIN_MS, SWIPE_MAX_MS)) };
}
