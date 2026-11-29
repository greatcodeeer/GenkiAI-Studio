/**
 * `useBotFrame` —— 双端共用的动画循环：拿一台 `BotEngine`，按 props 切状态 / 体形 / 表情，
 * 每帧 `sample(clock)` 出一张 `BotFrame` 给渲染层画。
 *
 * - `animate=false` 时不起循环，只在 props 变化时采样一张定格（`frozenAt`），列表里不在视野的行、
 *   选择器里的缩略图都走这一支——不空转（rubric：页面不可见或行未渲染时停止计时器）；
 * - `fps` 节流：iOS 上 react-native-svg 每帧改 path 比 DOM 贵，行里的头像跑 24fps 足够；
 * - 时钟是场景时钟、delta 有上限（0.064s）：标签页切回来不会跳；
 * - 引擎实例随组件生命周期，props 变化经 `setState/setShape/setExpression` 走 morph（不是硬切）。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { BotEngine, type BotFrame } from "./engine.js";
import { EXPRESSION_BY_ID, type ExpressionId } from "./expressions.js";
import { RAYON } from "./repere.js";
import { SHAPE_BY_ID, type ShapeId } from "./skins.js";
import type { StateId } from "./states.js";
import { createFramePacer } from "./frame-pacer.js";

export interface BotFrameOptions {
  state: StateId;
  shape: ShapeId;
  expression: ExpressionId;
  /** false ⇒ 定格（无循环） */
  animate: boolean;
  /** 定格时采样的状态内时刻（秒）；缺省 0.9——idle 已过入场 morph、眼睛睁开 */
  frozenAt?: number;
  /** 循环帧率上限；缺省不节流（跟 rAF） */
  fps?: number;
}

const raf: (cb: (t: number) => void) => number =
  typeof requestAnimationFrame === "function" ? requestAnimationFrame : (cb) => setTimeout(() => cb(Date.now()), 16) as unknown as number;
const caf: (id: number) => void = typeof cancelAnimationFrame === "function" ? cancelAnimationFrame : (id) => clearTimeout(id as unknown as ReturnType<typeof setTimeout>);

export function useBotFrame(opts: BotFrameOptions): BotFrame {
  const { state, shape, expression, animate, fps } = opts;
  const frozenAt = opts.frozenAt ?? 0.9;
  const shapeRadii = SHAPE_BY_ID.get(shape)?.radii ?? null;
  const expr = EXPRESSION_BY_ID.get(expression) ?? null;

  // 引擎只建一次；初值就是当前 props（首帧不 morph）
  const engineRef = useRef<BotEngine | null>(null);
  if (!engineRef.current) engineRef.current = new BotEngine(RAYON, state, shapeRadii, expr);
  const engine = engineRef.current;
  const clockRef = useRef(0);
  const [frame, setFrame] = useState<BotFrame>(() => engine.sample(animate ? 0 : frozenAt));

  // props → 引擎（morph 从当前时钟起算）。定格模式下顺手重采样一张。
  useEffect(() => {
    if (engine.state !== state) engine.setState(state, clockRef.current);
    if (!animate) setFrame(engine.sample(clockRef.current + frozenAt));
  }, [engine, state, animate, frozenAt]);
  useEffect(() => {
    engine.setShape(shapeRadii, clockRef.current);
    if (!animate) setFrame(engine.sample(clockRef.current + frozenAt));
  }, [engine, shapeRadii, animate, frozenAt]);
  useEffect(() => {
    engine.setExpression(expr, clockRef.current);
    if (!animate) setFrame(engine.sample(clockRef.current + frozenAt));
  }, [engine, expr, animate, frozenAt]);

  // 循环：只在 animate 时挂；卸载 / 转定格即撤
  useEffect(() => {
    if (!animate) return;
    let id = 0;
    let last = 0;
    const shouldPaint = createFramePacer(fps);
    const tick = (ms: number) => {
      id = raf(tick);
      const dt = last ? Math.min((ms - last) / 1000, 0.064) : 0;
      last = ms;
      clockRef.current += dt;
      if (!shouldPaint(clockRef.current)) return;
      setFrame(engine.sample(clockRef.current));
    };
    id = raf(tick);
    return () => caf(id);
  }, [engine, animate, fps]);

  return useMemo(() => frame, [frame]);
}
