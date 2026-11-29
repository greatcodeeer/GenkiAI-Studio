/**
 * 随机心情漂移（Ethan 2026-09-08：「给每个 item 加上随机的表情变化，不要让每个 item 都是一样的表情」）。
 *
 * 每只动画中的头像各自持有一台种子随机数发生器：在主人挑的静息表情上停一段（`HOLD_MS` 区间随机），
 * 漂到心情池里随机一枚（不等于当前表情）停一小段（`MOOD_MS` 区间随机），再回到静息表情——引擎 `setExpression`
 * 走 morph，所以看起来是脸色慢慢变，不是硬切。种子按实例取（缺省 `Math.random()`），首段等待也随机，
 * 所以同一列表里的几只从一开始就不同步。
 *
 * 心情池刻意**不含** `colere / triste / effraye`（静息中的助手无缘无故生气、伤心、害怕会被读成出了事）
 * 与 `confus`（那是「记忆不可达」的信号表情，见 `avatarExpressionFor`——留给信号，不让随机漂移稀释它）。
 *
 * 首帧永远是静息表情（漂移只由计时器推进）：服务端渲染 / 探针的静态 markup 保持确定；`animate=false` 的定格头像
 * （选择器缩略图、消息流）不漂。计划本身是纯函数（`planMood`），冒烟直接断它。
 */
import { useEffect, useRef, useState } from "react";
import type { ExpressionId } from "./expressions.js";

/** 静息心情池：静息表情之外可以随机漂到的表情。 */
export const MOOD_POOL: readonly ExpressionId[] = [
  "neutre",
  "attentif",
  "surpris",
  "excite",
  "heureux",
  "hilare",
  "mefiant",
  "curieux",
  "fier",
  "timide",
  "blase",
  "somnolent",
];

/** 在静息表情上停留的时长区间（毫秒） */
export const MOOD_HOLD_MS: readonly [number, number] = [6000, 16000];
/** 一枚心情停留的时长区间（毫秒） */
export const MOOD_STAY_MS: readonly [number, number] = [2500, 5000];

/** mulberry32：够用的小型种子 PRNG（返回 [0,1)）。 */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const between = (rng: () => number, [lo, hi]: readonly [number, number]) => Math.round(lo + rng() * (hi - lo));

export interface MoodPlan {
  /** 先在当前表情上停多久 */
  holdMs: number;
  /** 然后漂到哪一枚（≠ `from`） */
  mood: ExpressionId;
  /** 心情停多久，之后回到静息表情 */
  stayMs: number;
}

/** 下一段漂移计划：纯函数，随机全部来自 `rng`。`from` 是当前显示的表情（心情不会选到它）。 */
export function planMood(rng: () => number, from: ExpressionId): MoodPlan {
  const holdMs = between(rng, MOOD_HOLD_MS);
  const pool = MOOD_POOL.filter((id) => id !== from);
  const mood = pool[Math.floor(rng() * pool.length)] ?? "attentif";
  const stayMs = between(rng, MOOD_STAY_MS);
  return { holdMs, mood, stayMs };
}

export interface MoodDriftOptions {
  /** false ⇒ 不漂（定格头像、记忆不可达信号在场时）；翻 false 立刻回静息表情 */
  enabled: boolean;
  /** 实例种子；缺省每个实例各取一枚随机数 */
  seed?: number;
}

/**
 * 当前该显示的表情：`enabled` 时在 `base` 与随机心情之间按计划往返；否则恒为 `base`。
 * 计时器随组件卸载 / `enabled` 翻 false 撤掉；`base` 变了（主人改了静息表情）当前心情不打断、节奏不重开，
 * 回落与下一段计划都读**最新** base（走 ref——闭包里直接读 base 会锁住 effect 启动时那枚，audit#1 minor）。
 */
export function useMoodDrift(base: ExpressionId, opts: MoodDriftOptions): ExpressionId {
  const { enabled, seed } = opts;
  const [mood, setMood] = useState<ExpressionId | null>(null);
  const baseRef = useRef(base);
  baseRef.current = base;
  useEffect(() => {
    if (!enabled) {
      setMood(null);
      return;
    }
    const rng = seededRandom(seed ?? Math.floor(Math.random() * 0xffffffff));
    let timer: ReturnType<typeof setTimeout> | null = null;
    const cycle = () => {
      const plan = planMood(rng, baseRef.current);
      timer = setTimeout(() => {
        setMood(plan.mood);
        timer = setTimeout(() => {
          setMood(null);
          cycle();
        }, plan.stayMs);
      }, plan.holdMs);
    };
    cycle();
    return () => {
      if (timer) clearTimeout(timer);
    };
  }, [enabled, seed]);
  return enabled ? (mood ?? base) : base;
}
