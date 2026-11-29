/**
 * 卡片浏览器「小手」模式与滚轮方向的纯计算。web 用这一份（`smoke:liveview-hand` 核对）；iOS 是 Swift 的
 * `LiveViewPan`（`client/mobile/modules/genkiai-core/ios/Domain/LiveViewPan.swift`，同一套算法，golden `liveview` 与 XCTest 守）。
 *
 * wheel 符号约定：上行 `{t:"wheel"}` 的 dx / dy 与 CDP `Input.dispatchMouseEvent` 的 mouseWheel、
 * DOM `WheelEvent` 同号 —— 正 dy = 向下滚（页面内容上移），正 dx = 向右滚。服务端原样透传。
 *
 * 坐标：「视口」是画面区可见的那一块；「画面」是按 zoom 排版后的远端帧（可大于视口）；
 * 平移偏移 (x, y) = 视口左上角在可滚动内容里的位置。
 */

export const ZOOM_MIN = 1;
export const ZOOM_MAX = 4;

/** 本端平移：当前偏移与上限（内容 − 视口，不足为 0）。 */
export interface Pan {
  x: number;
  y: number;
  maxX: number;
  maxY: number;
}

/** 画面在可滚动内容里的位置与显示尺寸（web 画面比视口窄时居中，left/top 是边距）。 */
export interface Box {
  left: number;
  top: number;
  w: number;
  h: number;
}

export interface DragResult {
  /** 新偏移（已夹在 0..max） */
  x: number;
  y: number;
  /** 本端到边后剩下、要发给远端页面的 wheel（远端 CSS 像素，按上面的符号约定） */
  wheelDx: number;
  wheelDy: number;
}

const NO_PAN: Pan = { x: 0, y: 0, maxX: 0, maxY: 0 };

/** 夹到 1..4；捏合回到 1 倍附近（< 1.03）时吸到 1，web 才回到 fit 排版。 */
export function clampZoom(z: number): number {
  return !(z >= ZOOM_MIN * 1.03) ? ZOOM_MIN : Math.min(ZOOM_MAX, z); // NaN 也落到 1
}

function panAxis(at: number, want: number, max: number): [number, number] {
  const m = Math.max(0, max);
  const from = Math.min(m, Math.max(0, at));
  const to = Math.min(m, Math.max(0, from + want));
  return [to, want - (to - from)];
}

/**
 * 小手拖动：手指 / 鼠标移动 (dx, dy) 个显示像素，内容跟手走（往上拖 = 看下面）。先平移本端
 * 放大的画面，到边以后剩下的量乘 `remotePerDisplay`（远端像素 / 显示像素）滚远端页面；
 * 画面不溢出时（1 倍）上限为 0，整段都滚远端。
 */
export function handDrag(dx: number, dy: number, pan: Pan, remotePerDisplay: number): DragResult {
  const [x, restX] = panAxis(pan.x, -dx, pan.maxX);
  const [y, restY] = panAxis(pan.y, -dy, pan.maxY);
  return { x, y, wheelDx: restX * remotePerDisplay, wheelDy: restY * remotePerDisplay };
}

/** 直接滚远端的拖动（iOS 小手关时的双指拖滚）：内容跟手，不动本端画面。 */
export function wheelForDrag(dx: number, dy: number, remotePerDisplay: number): { dx: number; dy: number } {
  const r = handDrag(dx, dy, NO_PAN, remotePerDisplay);
  return { dx: r.wheelDx, dy: r.wheelDy };
}

/** 视口点 (vx, vy) 落在画面的哪个比例位置（0..1 之外表示在画面外）。 */
export function fractionAt(vx: number, vy: number, panX: number, panY: number, content: Box): { fx: number; fy: number } {
  return {
    fx: content.w > 0 ? (panX + vx - content.left) / content.w : 0.5,
    fy: content.h > 0 ? (panY + vy - content.top) / content.h : 0.5,
  };
}

/** 缩放后让画面比例位置 (fx, fy) 回到视口点 (vx, vy) 下的偏移（未夹范围，调用方按新上限夹）。 */
export function panToKeep(fx: number, fy: number, vx: number, vy: number, content: Box): { x: number; y: number } {
  return { x: content.left + fx * content.w - vx, y: content.top + fy * content.h - vy };
}

/** 视口点 (vx, vy) 对应的远端页面坐标（夹在远端画幅内）：wheel 打在用户正看着的地方。 */
export function remoteAt(vx: number, vy: number, panX: number, panY: number, content: Box, remote: { w: number; h: number }): { x: number; y: number } {
  const { fx, fy } = fractionAt(vx, vy, panX, panY, content);
  const c = (v: number) => Math.min(1, Math.max(0, v));
  return { x: Math.round(c(fx) * remote.w), y: Math.round(c(fy) * remote.h) };
}
