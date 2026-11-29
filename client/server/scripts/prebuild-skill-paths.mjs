#!/usr/bin/env node
/**
 * server build 的 prebuild 垫片 —— 仓根 skill 路径守卫（scripts/check-skill-paths.mjs）
 * 的**存在性分派**（2026-08-27 Meng 报 space 主机 3/3 卡死的第二段根因）。
 *
 * 为什么不能直接 `node ../../scripts/check-skill-paths.mjs`：租户机从发布产物
 * （publish-tenant-source.mjs）自建，产物边界（T157 item (7)）**有意**不含仓根 scripts/
 * 与 skills/ —— 守卫本体和它检查的输入都不在场，直连引用让每台新开的租户机死在
 * `pnpm -C server build` 第一步（实测，Cannot find module）。
 *
 * 分派规则（fail-closed）：
 *   1. 守卫在场 ⇒ 照跑、退出码原样透传 —— 主仓/开发树的纪律一字不变；
 *   2. 守卫缺席 且 仓根有 version.json（publish-tenant-source.mjs 塞进 tar 根的版本
 *      标记，只有发布产物有）⇒ 跳过并留一行痕；
 *   3. 守卫缺席 且 不是产物 ⇒ 硬红 —— 有人在主仓删了守卫不许静默放行。
 */
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const serverDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = join(serverDir, "..", "..");
const guard = join(repoRoot, "scripts", "check-skill-paths.mjs");

if (existsSync(guard)) {
  const r = spawnSync(process.execPath, [guard], { stdio: "inherit", cwd: serverDir });
  process.exit(r.status ?? 1);
}
if (existsSync(join(repoRoot, "version.json"))) {
  console.log("skill path guard: skipped (tenant artifact — guard and its skills/ input are outside the artifact boundary, see publish-tenant-source.mjs)");
  process.exit(0);
}
console.error(`skill path guard MISSING: ${guard} not found and this tree is not a published artifact (no version.json at repo root)`);
process.exit(1);
