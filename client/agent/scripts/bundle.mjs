#!/usr/bin/env node
/**
 * 接入端包的打包（2-7）：`pnpm -C client/agent build` = `tsc`（类型检查 + 给冒烟用的 dist/*.js）→ 本脚本。
 *
 * 产物（发布单位，publish-tenant-source.mjs 原样塞进产物，工作机上不需要 pnpm、也不需要构建）：
 *   dist/genkiai-agent.js       接入端本体：esbuild 单文件，node 内建之外只 import 包内的 `../bin/unit-helper.mjs`；@genkiai-studio/shared 从源码内联
 *   dist/ask-user-server.mjs  席位的 ask-user MCP server：连同 @modelcontextprotocol/sdk / zod / shared 捆成一个文件（包里没有 node_modules）
 *   dist/version.json         `{package, version, sha, dirty}`：与钉进本体的 `__GENKIAI_AGENT_BUILD__` 同一份（接入端启动时对拍）
 *   dist/manifest.json        包里每个文件（dist 这三个 + package.json + bin/ 里发出去的）的类型 / 大小 / 可执行位 / sha256 —— 4-4 签名的对象
 * `bin/` 里的席位侧工具（genkiai-*、internal-url、sudo / xcodebuild 垫片、unit-helper、pty-relay）零依赖，原样发，不经打包。
 *
 * 为什么捆成单文件：pluto01 撞过「旧更新器用旧配方构建 ⇒ 新 release 缺 agent/dist」；预构建的一个文件不依赖任何一代构建脚本认识 agent 包，
 * 也正是 4-2 引导时「从控制机取一个文件」的形状。不压缩、不混淆（E4：包放在租户机器上，可读）。
 *
 * 构建即守卫：打包输入里有 Studio 服务端的文件、本体多了外部 import、产物里有 Studio 路径 / 只属于 Studio 的键名 / 像密钥的值 / 构建机路径 ⇒
 * 退 1（判据在 lib/package-guard.mjs，smoke:boundary / smoke:agent-package 用同一份再查一遍）。
 */
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import { bundleProblems, externalImportProblems, hasSeatEnvAllow, inputProblems, manifestEntry, MANIFEST_SCOPE } from "./lib/package-guard.mjs";

const AGENT = resolve(import.meta.dirname, "..");
const CLIENT = resolve(AGENT, "..");
const REPO = resolve(CLIENT, "..");
const DIST = join(AGENT, "dist");
const BIN = join(AGENT, "bin");
const SHARED = join(CLIENT, "shared");

/** 包的布局（与 shared 的 AGENT_PACKAGE_LAYOUT 同名同值；这里是 .mjs、读不到 TS 源，冒烟对拍两边）。 */
export const LAYOUT = {
  entry: "dist/genkiai-agent.js",
  askUserServer: "dist/ask-user-server.mjs",
  version: "dist/version.json",
  manifest: "dist/manifest.json",
  bin: "bin",
};

/** 本体 import 的包内相对文件：不捆（隔离开着时它是以单元身份单独起的助手脚本，search 的 worker 也是它自己 —— 捆进来就成了本体）。 */
export const AGENT_EXTERNAL_RELATIVE = ["../bin/unit-helper.mjs"];

/**
 * bin/ 里**不**发出去的：`*.d.mts`（只给 tsc 看的类型声明）；`ask-user-server.mjs` 源码（发的是 dist 里捆好的那份 —— 源码 import 的 MCP sdk /
 * zod 在工作机上没有，留着只会让人以为它能跑）。publish-tenant-source.mjs 的 pathspec 按同一张表排除。
 */
export const BIN_NOT_SHIPPED = [/\.d\.mts$/, /^ask-user-server\.mjs$/];

/**
 * ask-user-server 的源码：包内 `bin/ask-user-server.mjs`（2-7 从 client/server/bin `git mv` 过来）。
 * 它 import 的第三方包（MCP sdk / zod）是 server 包的依赖：从 agent/bin 按 node 的向上查找找不到，经 `nodePaths` 指到
 * server/node_modules 解析（打包期一次性的事，产物里不留任何路径；agent 包不为此多加依赖）。
 */
function askUserSource() {
  const src = join(BIN, "ask-user-server.mjs");
  if (!existsSync(src)) throw new Error("client/agent/bin/ask-user-server.mjs not found");
  return src;
}

function git(args) {
  return execFileSync("git", ["-C", REPO, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
}

/**
 * 版本戳：package.json 的名字 / 版本 + HEAD 短 sha（12 位，与 publish 的 `rev-parse --short=12` 同）+ 工作树脏不脏（只看已跟踪文件，与 publish 的判据同）。
 * 构建机上没有 git（解开的产物里构建）⇒ 取产物根 version.json 的 sha（publish 写的，那一刻工作树干净）；都没有 ⇒ sha ""。
 */
export function buildStamp() {
  const pkg = JSON.parse(readFileSync(join(AGENT, "package.json"), "utf8"));
  const stamp = { package: pkg.name, version: pkg.version, sha: "", dirty: false };
  try {
    stamp.sha = git(["rev-parse", "--short=12", "HEAD"]);
    stamp.dirty = git(["status", "--porcelain", "--untracked-files=no"]) !== "";
    return stamp;
  } catch {
    /* 不在 git 工作树里 */
  }
  try {
    const artifact = JSON.parse(readFileSync(join(REPO, "version.json"), "utf8"));
    if (typeof artifact.sha === "string") stamp.sha = artifact.sha;
  } catch {
    /* 也不在产物里 */
  }
  return stamp;
}

/**
 * `@genkiai-studio/shared/<子路径>` 从**源码**内联（按 shared/package.json 的 exports 把 `./dist/x.js` 换成 `./src/x.ts`）：
 * 不吃 shared/dist —— 忘了先构建 shared 时捆进去的是旧协议，而旧协议只有在真连上 Studio 时才看得出来。
 */
function sharedFromSource() {
  const exportsMap = JSON.parse(readFileSync(join(SHARED, "package.json"), "utf8")).exports;
  return {
    name: "genkiai-shared-from-source",
    setup(b) {
      b.onResolve({ filter: /^@genkiai-studio\/shared(\/.*)?$/ }, (args) => {
        const sub = args.path === "@genkiai-studio/shared" ? "." : `.${args.path.slice("@genkiai-studio/shared".length)}`;
        const target = exportsMap[sub]?.default;
        if (typeof target !== "string" || !target.startsWith("./dist/")) return { errors: [{ text: `@genkiai-studio/shared has no export ${sub}` }] };
        const src = join(SHARED, "src", target.slice("./dist/".length).replace(/\.js$/, ".ts"));
        if (!existsSync(src)) return { errors: [{ text: `shared export ${sub} → ${relative(CLIENT, src)} does not exist` }] };
        return { path: src };
      });
    },
  };
}

/** 本体里对包内相对文件的 import 原样留着（相对 dist/ 的路径与相对 src/ 的相同：`../bin/…`）。 */
function keepPackageRelative(paths) {
  const set = new Set(paths);
  return {
    name: "genkiai-keep-package-relative",
    setup(b) {
      b.onResolve({ filter: /^\.\.\/bin\// }, (args) => (set.has(args.path) ? { path: args.path, external: true } : undefined));
    },
  };
}

/**
 * esbuild 懒加载：本脚本也被 publish / 冒烟 import 来读布局表与清单函数，那些调用方不该因为 esbuild 没装就起不来；
 * 真要打包时没装 ⇒ 一句说得清的话（锁文件里 esbuild 是 agent 的 devDependency，pnpm install 之后就有）。
 */
async function esbuildBuild(options) {
  let mod;
  try {
    mod = await import("esbuild");
  } catch {
    throw new Error("esbuild is not installed for client/agent — run `pnpm install` in client/ (it is a devDependency of @genkiai-studio/agent)");
  }
  return mod.build(options);
}

/**
 * 原子落盘（先写同目录临时名再 rename）：母舰上 Studio 的本机接入端与席位就从这个 dist 起 —— Push updates 在同一棵树里重新打包时，
 * 正在起的席位读到半截 ask-user-server.mjs 就是一次「genkiai-ask-user not connected」。
 */
function writeAtomic(path, contents, mode) {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, contents);
  if (mode !== undefined) chmodSync(tmp, mode);
  renameSync(tmp, path);
}

/** esbuild 的公共选项：node 24、ESM、不压缩（可读）、UTF-8 原样（中文报错不转义）、metafile 给守卫；不直接写盘（writeAtomic）。 */
const COMMON = { bundle: true, platform: "node", format: "esm", target: "node24", minify: false, charset: "utf8", metafile: true, write: false, logLevel: "warning", absWorkingDir: AGENT, legalComments: "none" };

/** 构建结果里那一个输出文件的内容（write:false ⇒ 在内存里）。 */
function outputText(result, out) {
  const file = result.outputFiles.find((f) => f.path === out);
  if (!file) throw new Error(`esbuild produced no ${relative(AGENT, out)}`);
  return file.text;
}

async function bundleAgent(stamp) {
  const out = join(DIST, "genkiai-agent.js");
  const r = await esbuildBuild({
    ...COMMON,
    entryPoints: [join(AGENT, "src", "main.ts")],
    outfile: out,
    define: { __GENKIAI_AGENT_BUILD__: JSON.stringify(stamp) },
    plugins: [sharedFromSource(), keepPackageRelative(AGENT_EXTERNAL_RELATIVE)],
  });
  return { out, meta: r.metafile, text: outputText(r, out) };
}

/**
 * CJS 的依赖（MCP sdk 下面有几个）在 ESM 产物里调 `require("node:…")` 时，esbuild 的垫片会抛「Dynamic require is not supported」——
 * 顶上给一个真 `require`（createRequire）。它只会被用来取 node 内建：第三方包全捆进来了，包旁边也没有 node_modules 可解析。
 */
const CJS_REQUIRE_BANNER = 'import { createRequire as __genkiaiCreateRequire } from "node:module";\nconst require = __genkiaiCreateRequire(import.meta.url);';

async function bundleAskUser() {
  const out = join(DIST, "ask-user-server.mjs");
  const r = await esbuildBuild({
    ...COMMON,
    entryPoints: [askUserSource()],
    outfile: out,
    nodePaths: [join(CLIENT, "server", "node_modules")],
    banner: { js: CJS_REQUIRE_BANNER },
    plugins: [sharedFromSource()],
  });
  return { out, meta: r.metafile, text: outputText(r, out) };
}

/** bin/ 里发出去的文件（按名字排序；目录不收 —— 包里的 bin 是平的）。 */
export function shippedBinFiles(binDir = BIN) {
  return readdirSync(binDir)
    .filter((name) => !BIN_NOT_SHIPPED.some((re) => re.test(name)))
    .filter((name) => {
      const st = lstatSync(join(binDir, name));
      return st.isFile() || st.isSymbolicLink();
    })
    .sort()
    .map((name) => `${LAYOUT.bin}/${name}`);
}

/**
 * 2026-10-11 · IMD 一键 Claude 主机的机器侧 agent（src/imd-host/main.ts）：零依赖单文件，产物不进本包的 dist / manifest，
 * 直接写到 relay 的 `imd/` 产物目录（Deploy relay 随 dist 一起 rsync；relay 启动时读它算 sha，主机按 sha 自更新）。
 * define 只带版本，不带 git sha —— 源码没变产物就不变，主机不会无谓重启。用量读取复用 src/account-usage.ts，shared 与本体一样从源码内联。
 */
export const IMD_HOST_OUT = join(CLIENT, "relay", "imd", "genki-imd-host.js");
const IMD_HOST_ENTRY = join(AGENT, "src", "imd-host", "main.ts");

/**
 * 2026-11-29 · 这棵树里有没有 IMD 主机这一包要打。公开仓不带它（托管侧的产品：入口源码与 relay 一起留在私有仓）——
 * 入口与 relay 的源码**都**不在 ⇒ 没有这一包，跳过。只缺入口而 relay 源码在 = 私有仓里有人把入口删了 ⇒ 仍算「有」，
 * 让 esbuild 照旧因为找不到入口而失败（不许静默少出一个部署件）。镜像构建带着入口、不带 relay 源码 ⇒ 照旧打。
 */
export function imdHostInTree(exists = existsSync) {
  return exists(IMD_HOST_ENTRY) || exists(join(CLIENT, "relay", "src"));
}

async function bundleImdHost(stamp) {
  const out = IMD_HOST_OUT;
  const r = await esbuildBuild({
    ...COMMON,
    entryPoints: [IMD_HOST_ENTRY],
    outfile: out,
    define: { __GENKIAI_IMD_BUILD__: JSON.stringify({ version: stamp.version }) },
    plugins: [sharedFromSource()],
  });
  return { out, meta: r.metafile, text: outputText(r, out) };
}

function guard(label, problems) {
  if (problems.length === 0) return;
  throw new Error(`${label}:\n  - ${problems.join("\n  - ")}`);
}

function outputImports(meta, out) {
  const key = relative(AGENT, out);
  return meta.outputs[key]?.imports ?? [];
}

/** 构建期守卫：输入没有 Studio 服务端的文件、外部 import 只有允许的、产物文本干净。 */
function checkBundles(agent, ask) {
  const machinePaths = [REPO, homedir()];
  guard("genkiai-agent.js inputs", inputProblems(Object.keys(agent.meta.inputs)));
  guard("genkiai-agent.js imports", externalImportProblems(outputImports(agent.meta, agent.out), AGENT_EXTERNAL_RELATIVE));
  const agentText = agent.text;
  guard("genkiai-agent.js content", [...bundleProblems(agentText, { machinePaths }), ...(hasSeatEnvAllow(agentText) ? [] : ["SEAT_ENV_ALLOW (the seat env whitelist) is missing from the bundle"])]);
  guard("ask-user-server.mjs inputs", inputProblems(Object.keys(ask.meta.inputs)));
  guard("ask-user-server.mjs imports", externalImportProblems(outputImports(ask.meta, ask.out)));
  guard("ask-user-server.mjs content", bundleProblems(ask.text, { machinePaths }));
}

function checkImdHost(imd) {
  const machinePaths = [REPO, homedir()];
  guard("genki-imd-host.js inputs", inputProblems(Object.keys(imd.meta.inputs)));
  guard("genki-imd-host.js imports", externalImportProblems(outputImports(imd.meta, imd.out)));
  guard("genki-imd-host.js content", bundleProblems(imd.text, { machinePaths }));
}

function writeJson(path, value) {
  writeAtomic(path, JSON.stringify(value, null, 2) + "\n");
}

/** 清单：dist 三个文件 + package.json + bin 里发出去的，逐个记类型 / 大小 / 可执行位 / sha256（manifest 自己不在里面）—— 装到工作机的包里，这个范围内不许多出一个文件（package-guard MANIFEST_SCOPE）。 */
export function buildManifest(stamp, pkgDir = AGENT) {
  const paths = [LAYOUT.entry, LAYOUT.askUserServer, LAYOUT.version, ...MANIFEST_SCOPE.files, ...shippedBinFiles(join(pkgDir, LAYOUT.bin))];
  return { ...stamp, layout: LAYOUT, files: paths.map((p) => manifestEntry(pkgDir, p)) };
}

export async function bundle() {
  const stamp = buildStamp();
  mkdirSync(DIST, { recursive: true });
  const agent = await bundleAgent(stamp);
  const ask = await bundleAskUser();
  const imd = imdHostInTree() ? await bundleImdHost(stamp) : null;
  // 守卫在落盘之前：产物不干净就一个字节都不写（dist 里留着的仍是上一份好的）
  checkBundles(agent, ask);
  if (imd) checkImdHost(imd);
  writeAtomic(agent.out, agent.text, 0o755);
  writeAtomic(ask.out, ask.text, 0o644);
  if (imd) {
    mkdirSync(join(imd.out, ".."), { recursive: true });
    writeAtomic(imd.out, imd.text, 0o644);
  }
  writeJson(join(DIST, "version.json"), stamp);
  const manifest = buildManifest(stamp);
  writeJson(join(DIST, "manifest.json"), manifest);
  return { stamp, manifest, bytes: { agent: lstatSync(agent.out).size, askUserServer: lstatSync(ask.out).size, imdHost: imd ? lstatSync(imd.out).size : null } };
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  try {
    const { stamp, manifest, bytes } = await bundle();
    const kib = (n) => `${(n / 1024).toFixed(1)} KiB`;
    console.log(`genkiai-agent ${stamp.version} sha=${stamp.sha || "?"}${stamp.dirty ? "+dirty" : ""}: genkiai-agent.js ${kib(bytes.agent)}, ask-user-server.mjs ${kib(bytes.askUserServer)}, ${manifest.files.length} files in manifest; ${bytes.imdHost === null ? "no IMD host bundle in this tree" : `relay/imd/genki-imd-host.js ${kib(bytes.imdHost)}`}`);
  } catch (err) {
    console.error(`bundle failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
