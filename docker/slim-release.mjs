#!/usr/bin/env node
/**
 * 2026-10-31 · 公开镜像瘦身（Ethan 拍板「转公开，但先瘦身」）。只在 docker/Dockerfile 的 build 阶段对 /release 跑；
 * Space 的 release 树（build-release.sh）不做这一步 —— 那边的读者是我们自己的主机。
 *
 * 做三件事，目的都是提高阅读成本，不是保护（JS 终究可读、可反读）：
 *   1. 编译产物去注释并压缩空白与语法：client/{server,shared,agent}/dist 与 client/scripts/host 下的 .js / .mjs / .cjs，
 *      用 release 树自带的 esbuild（client/agent 的依赖）transform —— **不改标识符**（minifyIdentifiers 关），日志里的类名 /
 *      函数名、`constructor.name` 一类判断照旧，hashbang 保留；legalComments none。
 *   2. 删类型声明：client/ 下所有 *.d.ts / *.d.ts.map（运行时不读）。
 *   3. 删随包文档：client/ 下所有 *.md（server/AUDIT.md、agent/{MODULES,PROTOCOL,THREAT-MODEL}.md、scripts/host/CONTROL-MACHINE.md …）
 *      与 client/pnpm-lock.yaml。skills/ 不碰（SKILL.md 是运行时要读的）。node_modules 一律不碰。
 *
 * 用法：node docker/slim-release.mjs <release 根>（根下是 client/、skills/ …）。stdout 一行 JSON 汇总；任何一个文件 transform 失败 ⇒ 退出码 1、
 * 不写半截（每个文件先 transform 再覆盖，失败的那个保持原样并中止）。
 * 2026-10-31 review#14 major · 参数必须显式给（不给不再退到 cwd —— 在仓根跑会把开发树的 dist 压掉、把 AUDIT.md 一类文档删掉），
 * 而且目标里不能有 .git 或 client/server/src：release 树（build-release.sh 出的）两样都没有，有就是一份源码 checkout，拒绝。
 */
import { createRequire } from "node:module";
import { readdirSync, readFileSync, writeFileSync, statSync, unlinkSync, existsSync } from "node:fs";
import { join, resolve, extname } from "node:path";

const arg = process.argv[2];
if (!arg) {
  console.error("usage: slim-release.mjs <release root with client/> (the argument is required; this never defaults to the current directory)");
  process.exit(64);
}
const root = resolve(arg);
if (!existsSync(join(root, "client"))) {
  console.error(`slim-release: ${root} has no client/ — not a release root`);
  process.exit(64);
}
for (const marker of [".git", "client/server/src", "client/shared/src", "client/web/src"]) {
  if (existsSync(join(root, marker))) {
    console.error(`slim-release: refusing — ${root} contains ${marker}; this is a source checkout, not a release tree (build-release.sh leaves no src/ behind)`);
    process.exit(66);
  }
}
const esbuild = createRequire(join(root, "client/agent/package.json"))("esbuild");

const walk = (dir, out = []) => {
  for (const d of readdirSync(dir, { withFileTypes: true })) {
    if (d.name === "node_modules") continue;
    const p = join(dir, d.name);
    if (d.isSymbolicLink()) continue;
    if (d.isDirectory()) walk(p, out);
    else if (d.isFile()) out.push(p);
  }
  return out;
};

const MINIFY_DIRS = ["client/server/dist", "client/shared/dist", "client/agent/dist", "client/scripts/host"].map((d) => join(root, d)).filter((d) => existsSync(d));
let transformed = 0;
let before = 0;
let after = 0;
for (const dir of MINIFY_DIRS) {
  for (const file of walk(dir)) {
    const ext = extname(file);
    if (ext !== ".js" && ext !== ".mjs" && ext !== ".cjs") continue;
    const src = readFileSync(file, "utf8");
    let out;
    try {
      out = esbuild.transformSync(src, {
        loader: "js",
        format: ext === ".cjs" ? "cjs" : "esm",
        target: "node24",
        charset: "utf8",
        minifyWhitespace: true,
        minifySyntax: true,
        minifyIdentifiers: false,
        legalComments: "none",
        sourcefile: file,
      }).code;
    } catch (err) {
      console.error(`slim-release: transform failed for ${file}: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
    writeFileSync(file, out);
    transformed += 1;
    before += Buffer.byteLength(src);
    after += Buffer.byteLength(out);
  }
}

const clientRoot = join(root, "client");
let deleted = { dts: 0, md: 0, lock: 0 };
for (const file of walk(clientRoot)) {
  if (/\.d\.ts(\.map)?$/.test(file)) {
    unlinkSync(file);
    deleted.dts += 1;
  } else if (/\.md$/i.test(file)) {
    unlinkSync(file);
    deleted.md += 1;
  }
}
const lock = join(clientRoot, "pnpm-lock.yaml");
if (existsSync(lock)) {
  unlinkSync(lock);
  deleted.lock = 1;
}
// 必备件还在（与 host-update-wiring.ts RELEASE_REQUIRED_FILES 同一张表）
for (const f of ["client/server/dist/main.js", "client/agent/dist/genkiai-agent.js", "client/agent/bin/unit-helper.mjs"]) {
  if (!existsSync(join(root, f))) {
    console.error(`slim-release: required file missing after slimming: ${f}`);
    process.exit(65);
  }
}
console.log(JSON.stringify({ transformed, bytesBefore: before, bytesAfter: after, deleted }));
