#!/usr/bin/env node

import { readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";


export const SOURCE_FILES = [
  "client/server/src/engine/prompts.ts",
];

/**
 * 2026-11-29 · 只在个别主机上才有的 skill：提示词里对它的引用由运行时的主机事实开关（prompts.ts 的 `host.grokSearch`），
 * 发布出去的树（Space 产物、公开仓）不带这些目录。**整个 skill 目录都不在** ⇒ 这条引用不算缺失、计入 skipped。
 * 目录在而文件不在 ⇒ 照红（改名 / 删文件）；名字不在这张表里的 skill 目录缺失 ⇒ 照红（拼错的名字过不去）。
 */
export const HOST_ONLY_SKILLS = ["grok-search"];

/** 这条引用落在一个本树没带的 host-only skill 上吗。 */
function absentHostOnlySkill(repoRoot, target) {
  const skill = posix.normalize(target).split("/")[0];
  if (!HOST_ONLY_SKILLS.includes(skill)) return false;
  try {
    statSync(resolve(repoRoot, "skills", skill));
    return false;
  } catch {
    return true;
  }
}

const PATH_TOKEN = "([A-Za-z0-9._/-]+)";
const ROOT_PATTERNS = [
  new RegExp(String.raw`\$\{(?:skillsDir|skillsRoot)\}/${PATH_TOKEN}`, "g"),
  new RegExp(
    String.raw`\$\{(?:projectPath|repoRoot)\}/skills/${PATH_TOKEN}`,
    "g",
  ),
  new RegExp(String.raw`(^|[^A-Za-z0-9_$}./-])skills/${PATH_TOKEN}`, "gm"),
];


function isGuardedFilename(path) {
  const filename = posix.basename(path);
  return filename === "SKILL.md" || filename === "cli.mjs" || filename.endsWith(".py");
}


function lineNumberAt(source, index) {
  let line = 1;
  for (let cursor = 0; cursor < index; cursor += 1) {
    if (source.charCodeAt(cursor) === 10) line += 1;
  }
  return line;
}


export function collectSkillReferences(source, sourceFile) {
  const references = [];
  const seen = new Set();

  for (const pattern of ROOT_PATTERNS) {
    pattern.lastIndex = 0;
    for (const match of source.matchAll(pattern)) {
      const rawTarget = match.at(-1);
      const target = rawTarget?.replace(/\.+$/u, "");
      if (!target || !isGuardedFilename(target)) continue;
      const targetOffset = match[0].lastIndexOf(rawTarget);
      const index = (match.index ?? 0) + targetOffset;
      const key = `${index}:${target}`;
      if (seen.has(key)) continue;
      seen.add(key);
      references.push({ sourceFile, line: lineNumberAt(source, index), target });
    }
  }

  return references.sort((left, right) => left.line - right.line || left.target.localeCompare(right.target));
}


function validateTarget(repoRoot, reference) {
  const normalized = posix.normalize(reference.target);
  if (
    isAbsolute(reference.target)
    || normalized !== reference.target
    || normalized === ".."
    || normalized.startsWith("../")
  ) {
    return `${reference.sourceFile}:${reference.line}: unsafe skills path ${reference.target}`;
  }

  const skillsRoot = resolve(repoRoot, "skills");
  const targetPath = resolve(skillsRoot, ...normalized.split("/"));
  const escaped = relative(skillsRoot, targetPath);
  if (escaped === ".." || escaped.startsWith(`..${sep}`) || isAbsolute(escaped)) {
    return `${reference.sourceFile}:${reference.line}: skills path escapes root: ${reference.target}`;
  }

  try {
    if (!statSync(targetPath).isFile()) {
      return `${reference.sourceFile}:${reference.line}: target is not a file: skills/${reference.target}`;
    }
  } catch {
    return `${reference.sourceFile}:${reference.line}: missing target: skills/${reference.target}`;
  }
  return null;
}


export function runGuard(repoRoot) {
  const references = [];
  const errors = [];
  const skipped = [];

  for (const sourceFile of SOURCE_FILES) {
    const sourcePath = resolve(repoRoot, sourceFile);
    let source;
    try {
      source = readFileSync(sourcePath, "utf8");
    } catch (error) {
      errors.push(`${sourceFile}: cannot read source: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    references.push(...collectSkillReferences(source, sourceFile));
  }

  if (references.length === 0) {
    errors.push("no concrete skills file references found in the guarded prompt sources");
  }
  for (const reference of references) {
    if (absentHostOnlySkill(repoRoot, reference.target)) {
      skipped.push(reference);
      continue;
    }
    const error = validateTarget(repoRoot, reference);
    if (error) errors.push(error);
  }
  // 全都跳过 = 什么也没核：与「一条引用都没找到」同样算红
  if (references.length > 0 && skipped.length === references.length) {
    errors.push("every skills file reference points at an absent host-only skill; nothing was checked");
  }
  return { references, errors, skipped };
}


function parseRepoRoot(argv) {
  const flagIndex = argv.indexOf("--repo-root");
  if (flagIndex === -1) {
    return resolve(dirname(fileURLToPath(import.meta.url)), "..");
  }
  const value = argv[flagIndex + 1];
  if (!value || argv.length !== 2) {
    throw new Error("usage: check-skill-paths.mjs [--repo-root <absolute-or-relative-path>]");
  }
  return resolve(value);
}


export function main(argv = process.argv.slice(2)) {
  let repoRoot;
  try {
    repoRoot = parseRepoRoot(argv);
  } catch (error) {
    console.error(`skill path guard: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }

  const result = runGuard(repoRoot);
  if (result.errors.length > 0) {
    for (const error of result.errors) console.error(`skill path guard: ${error}`);
    console.error(
      `skill path guard: FAIL (${result.errors.length} error(s), ${result.references.length} reference(s) scanned)`,
    );
    return 1;
  }
  const skippedNote = result.skipped.length > 0
    ? `; ${result.skipped.length} skipped — host-only skill not in this tree: ${[...new Set(result.skipped.map((r) => r.target.split("/")[0]))].join(", ")}`
    : "";
  console.log(
    `skill path guard: PASS (${result.references.length} reference(s) across ${SOURCE_FILES.length} source files${skippedNote})`,
  );
  return 0;
}


const invokedPath = process.argv[1] ? resolve(process.argv[1]) : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
