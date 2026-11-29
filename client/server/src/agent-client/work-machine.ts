/**
 * `STUDIO_AGENT_MACHINE`：这个 Space 的工作机 id；不设 ⇒ `local`；不合机器 id 的形状 ⇒ 抛。解析只有这一处 —— 叶子模块：config.ts 的拆分形态守卫
 * `refuseMachineLocalRoots` 在接入端面起来之前就要按它判形态，boot.ts 起面时按它选工作机，两处都从这里 import（3-6 review：从前 config.ts 为这一个
 * 解析器 import 整个 boot.ts，配置加载把接入端面全拖进来）。别处问 `workMachine()`（boot.ts）。
 */
import { LOCAL_MACHINE_ID, MACHINE_ID_RE, type MachineId } from "@genkiai-studio/shared/agent-protocol";

export function workMachineFromEnv(env: NodeJS.ProcessEnv): MachineId {
  const v = (env["STUDIO_AGENT_MACHINE"] ?? "").trim();
  if (!v) return LOCAL_MACHINE_ID;
  if (!MACHINE_ID_RE.test(v)) throw new Error(`STUDIO_AGENT_MACHINE must match ${MACHINE_ID_RE}, got ${JSON.stringify(v)}`);
  return v;
}
