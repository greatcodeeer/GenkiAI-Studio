/**
 * Assistant 头像的数据模型与「状态 → bloub 状态」映射（双端 + 服务端共用的纯判据）。
 *
 * - `AssistantAvatar`（shared/types.ts）是落库形态：三个字符串 id（体形 / 颜色 / 静息表情），老记录没有它；
 * - 这里把它**归一化**成 bloub 认得的字面量联合（非法值 ⇒ 缺省），并给老记录一个按 staff id 稳定哈希的兜底；
 * - 「背景色互不相同」由 `pickUnusedAvatarColor` 保证：建席时从色盘里挑同一主人名下还没用过的颜色。
 */
import type { AssistantAvatar } from "../types.js";
import { COLORS, COLOR_BY_ID, DEFAULT_COLOR, DEFAULT_SHAPE, SHAPES, SHAPE_BY_ID, type ColorId, type ShapeId } from "./skins.js";
import { DEFAULT_EXPRESSION, EXPRESSIONS, EXPRESSION_BY_ID, type ExpressionId } from "./expressions.js";
import type { StateId } from "./states.js";

/** 归一化后的头像：三个 id 都保证在 bloub 的目录里。 */
export interface ResolvedAvatar {
  shape: ShapeId;
  color: ColorId;
  expression: ExpressionId;
}

export const AVATAR_SHAPES: readonly ShapeId[] = SHAPES.map((s) => s.id);
export const AVATAR_COLORS: readonly ColorId[] = COLORS.map((c) => c.id);
export const AVATAR_EXPRESSIONS: readonly ExpressionId[] = EXPRESSIONS.map((e) => e.id);

/** 自动分配时跳过的颜色：奶白 `creme` 在浅色纸面上、墨黑 `encre` 在深色纸面上，眼睛（纸色的洞）几乎看不见；手选仍然允许。 */
const AUTO_PICK_SKIP: ReadonlySet<string> = new Set(["creme", "encre"]);

export const isShapeId = (v: unknown): v is ShapeId => typeof v === "string" && SHAPE_BY_ID.has(v);
export const isColorId = (v: unknown): v is ColorId => typeof v === "string" && COLOR_BY_ID.has(v);
export const isExpressionId = (v: unknown): v is ExpressionId => typeof v === "string" && EXPRESSION_BY_ID.has(v);

/** 任意输入 → 合法头像；非对象 ⇒ null（调用方决定兜底），字段非法 ⇒ 该字段取缺省。 */
export function normalizeAvatar(raw: unknown): ResolvedAvatar | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  return {
    shape: isShapeId(r["shape"]) ? r["shape"] : DEFAULT_SHAPE,
    color: isColorId(r["color"]) ? r["color"] : DEFAULT_COLOR,
    expression: isExpressionId(r["expression"]) ? r["expression"] : DEFAULT_EXPRESSION,
  };
}

/** 服务端校验用：三个字段都必须是合法 id，否则给出原因（不静默改写用户提交的值）。 */
export function validateAvatar(raw: unknown): { value: AssistantAvatar } | { error: string } {
  if (!raw || typeof raw !== "object") return { error: "Avatar must be an object with shape / color / expression." };
  const r = raw as Record<string, unknown>;
  if (!isShapeId(r["shape"])) return { error: `Unknown avatar shape "${String(r["shape"])}".` };
  if (!isColorId(r["color"])) return { error: `Unknown avatar color "${String(r["color"])}".` };
  if (!isExpressionId(r["expression"])) return { error: `Unknown avatar expression "${String(r["expression"])}".` };
  return { value: { shape: r["shape"], color: r["color"], expression: r["expression"] } };
}

/** 稳定字符串哈希（FNV-1a 32 位）——老记录无 avatar 时按 id 落到同一枚，不写库。 */
export function hashSeed(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** 没有落库头像的席位：圆形 + 中性表情，颜色按 id 哈希从自动色盘里取。 */
export function fallbackAvatar(seed: string): ResolvedAvatar {
  const pool = AVATAR_COLORS.filter((c) => !AUTO_PICK_SKIP.has(c));
  const color = pool[hashSeed(seed) % pool.length] ?? DEFAULT_COLOR;
  return { shape: DEFAULT_SHAPE, color, expression: DEFAULT_EXPRESSION };
}

/** 席位 → 渲染用头像（落库优先，否则兜底）。双端所有画头像的地方只走这一个口。 */
export function avatarOf(staff: { id: string; avatar?: AssistantAvatar | null }): ResolvedAvatar {
  return normalizeAvatar(staff.avatar) ?? fallbackAvatar(staff.id);
}

/**
 * 给新席位挑颜色：色盘里**占用最少**的那一档（同一主人名下），并列取色盘顺序靠前者；
 * `creme` 与 `encre` 不参与自动分配（各在一侧主题下眼睛不可辨）。用完 10 色前每只都不同——这就是「每个 Assistant 背景色不同」的保证。
 */
export function pickUnusedAvatarColor(usedColors: readonly string[]): ColorId {
  const pool = AVATAR_COLORS.filter((c) => !AUTO_PICK_SKIP.has(c));
  let best: ColorId = pool[0] ?? DEFAULT_COLOR;
  let bestCount = Infinity;
  for (const c of pool) {
    const n = usedColors.filter((u) => u === c).length;
    if (n < bestCount) {
      best = c;
      bestCount = n;
    }
  }
  return best;
}

/** 客户端观察到的席位处境，翻成 bloub 状态：等待人答 > 正在跑 > 静息。 */
export interface AvatarSituation {
  /** 该房有一轮在跑（服务端 `runtime.busy`，或本房 turn / aiTyping） */
  busy?: boolean;
  /** 该房有 ask 卡在等人 */
  waiting?: boolean;
}

export function avatarStateFor(s: AvatarSituation): StateId {
  if (s.waiting) return "notify";
  if (s.busy) return "thinking";
  return "idle";
}

/** 心情：记忆服务不可达 ⇒ 困惑；否则用主人挑的静息表情。 */
export function avatarExpressionFor(base: ExpressionId, s: { memoryUnreachable?: boolean }): ExpressionId {
  if (s.memoryUnreachable) return "confus";
  return base;
}
