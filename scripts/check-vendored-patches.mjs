#!/usr/bin/env node
/**
 * check-vendored-patches —— 本仓对 vendored skill 整包（skills/hyperframes、skills/remotion）的本地补丁守卫。
 *
 * 这两个目录从上游用 `rsync --delete` 整包更新，更新会把本地补丁冲掉。每一处补丁在 VENDORED_PATCHES 里登记
 * 「文件 + 证明补丁还在的原文片段 + 为什么」。根 `prebuild` 跑这支脚本：片段缺了就红，更新上游的人重新打上补丁再 build。
 *
 *   node scripts/check-vendored-patches.mjs
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(import.meta.url), "../..");

export const VENDORED_PATCHES = [
  {
    file: "skills/hyperframes/skills/media-use/audio/scripts/lib/heygen.mjs",
    mustContain: ["export function isHostOnlyKey(", "if (!isHostOnlyKey(key) && !(key in process.env)) process.env[key] = val;"],
    why: "review#5 @ 3f5d2a80：项目 .env 不能设 NODE_OPTIONS / PATH / LD_PRELOAD 等决定 npx 子进程执行什么的键",
  },
  {
    file: "skills/hyperframes/skills/media-use/audio/scripts/lib/heygen.test.mjs",
    mustContain: ["a project's .env cannot set keys that decide what a child process executes"],
    why: "上一条补丁的测试",
  },
];

/** → [{ file, why, missing: string[] }]，只列有缺口的补丁；文件读不到时 missing 是 ["<file unreadable: code>"]。 */
export function missingPatches(root = ROOT, patches = VENDORED_PATCHES) {
  const problems = [];
  for (const patch of patches) {
    let text;
    try {
      text = readFileSync(resolve(root, patch.file), "utf8");
    } catch (error) {
      problems.push({ file: patch.file, why: patch.why, missing: [`<file unreadable: ${error.code ?? error.message}>`] });
      continue;
    }
    const missing = patch.mustContain.filter((fragment) => !text.includes(fragment));
    if (missing.length > 0) problems.push({ file: patch.file, why: patch.why, missing });
  }
  return problems;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const problems = missingPatches();
  if (problems.length === 0) {
    console.log(`check-vendored-patches: ${VENDORED_PATCHES.length} patches in place`);
    process.exit(0);
  }
  for (const problem of problems) {
    console.error(`check-vendored-patches: ${problem.file} lost its local patch (${problem.why})`);
    for (const fragment of problem.missing) console.error(`  missing: ${fragment}`);
  }
  console.error("Re-apply the patch after refreshing the vendored tree (see skills/hyperframes/SKILL.md), then build again.");
  process.exit(1);
}
