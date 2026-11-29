/**
 * Assistant 头像引擎 —— 移植自 bloub（https://github.com/jeremy-prt/bloub，MIT，© 2026 Jérémy Perret）。
 *
 * bloub 是 x.ai 机器人头像的 SVG 复刻：一个黑色主体在 14 个状态间变形、两只眼睛作为 mask 上的洞独立变形，
 * 没有动画库。它的 `src/bot/` 目录**无框架、无时钟**（`engine.sample(t)` 是时间的纯函数），这里原样搬入
 * （decor / engine / expressions / eyefit / face / math / profiles / repere / shape / skins / states），只把
 * 相对导入补成 ESM 的 `.js` 后缀；渲染层由本仓自己写（web `BloubAvatar.tsx` 用 React SVG、iOS 用 react-native-svg），
 * 共享的动画循环在 `use-bot-frame.ts`，Assistant 的头像数据模型与状态映射在 `avatar.ts`。
 *
 * 2026-09-08 Ethan：每只 Assistant 一枚这样的头像，背景色互不相同；忙碌 / 等待 / 心情三种考量分别映射到
 * bloub 的 thinking / notify 状态与静息表情（见 `avatar.ts`）；静息时各只按自己的随机节奏在心情池里漂（`mood.ts`）。
 *
 * MIT 许可覆盖的是这些代码——上游版权与许可声明全文在同目录 `LICENSE`（MIT 要求随副本保留，audit#1 major）；
 * 它模仿的设计归其所有者，本仓与 x.ai 无关。
 */
export * from "./avatar.js";
export * from "./use-bot-frame.js";
export * from "./mood.js";
export * from "./render.js";
export { BotEngine, type BotFrame, type RenderedEye, type Look } from "./engine.js";
export { SHAPES, COLORS, SHAPE_BY_ID, COLOR_BY_ID, DEFAULT_SHAPE, DEFAULT_COLOR, mixHex, type ShapeId, type ColorId } from "./skins.js";
export { EXPRESSIONS, EXPRESSION_BY_ID, DEFAULT_EXPRESSION, type ExpressionId } from "./expressions.js";
export { STATES, STATE_BY_ID, SEQUENCE, type StateId } from "./states.js";
export { RAYON, DEMI_VIEWBOX } from "./repere.js";
export { NOTIF_BLUE } from "./decor.js";
