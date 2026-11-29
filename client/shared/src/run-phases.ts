/**
 * Auto-Run 的**阶段顺序**——编排器与两端 UI 的唯一来源。
 *
 * 从前这个数组有三份硬编码拷贝（`orchestrator/templates.ts` 的 `phasesForType`、
 * web `QueuePanel.tsx` 的 `PHASES`、mobile `QueueSection.tsx` 的 `PHASES`）：
 * 编排器按自己那份推进，两端进度条按各自那份画。加一个阶段要改三处，漏一处的表现是
 * **进度条画不出正在跑的那一格**（UI 不报错、只是少一格），属于"改一处忘两处"的静默漂移。
 * T47 收成这一份；两端与服务端一律 import 它，别再就地写数组。
 *
 * 闸只有一道：`review`。它同时审两件事 —— 产出的正确性与跨文件风险，以及条目立项原文
 * （title + detail，宿主随 review 的 stdin 交给 reviewer）的每一条验收有没有做、有没有证据、
 * 证据问的是不是那句话（review 的第 4 条 lens）。独立 grader 相位已退役（2026-10-25，Ethan 拍板
 * 「grade 精简后整段拿掉、并进 review」）：对抗造反例、verifier 投票、判据冻结与升级卡都不再存在。
 * 条目带 `[strict]` 或风险档 high ⇒ review 深度 thorough（`orchestrator/risk-tier.ts`）。
 */
import type { QueueItemType, RunPhase } from "./types.js";

const BUG_PHASES: readonly RunPhase[] = ["bugfind", "fix", "review"];
const FEATURE_PHASES: readonly RunPhase[] = ["implement", "review"];

/** 该类型条目要依次跑的阶段。返回新数组，调用方就地改也污染不到来源。 */
export function phasesForType(type: QueueItemType): RunPhase[] {
  return [...(type === "bug" ? BUG_PHASES : FEATURE_PHASES)];
}

/** 编排器驱动收敛环的阶段（自带 pass 循环，不走普通单轮路径）。 */
export type GatePhase = Extract<RunPhase, "review">;

/** 类型守卫而非 `boolean`：编排器的闸配置表键入 `GatePhase`，所以"新加了一个闸却忘了
 *  配它的解析器/升级提示"是 tsc 错误而不是运行时才发现的漏配。 */
export function isGatePhase(phase: RunPhase): phase is GatePhase {
  return phase === "review";
}
