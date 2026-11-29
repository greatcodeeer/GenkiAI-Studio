/**
 * 接入端包的守卫判据（2-7）—— 打包脚本（构建即失败）、`smoke:boundary`、`smoke:agent-package` 共用这一份：三处各写一份必然漂开，
 * 而漂开的方向永远是「某一处放宽了、另外两处还以为有人在守」。
 *
 * 包是会放到**租户机器**上、租户 root 可读的东西（E4：可读不混淆），所以守的是「包里不该有什么」：
 *   1. Studio 服务端 / 网页产物的路径（`server/src`、`server/dist`、`web/dist` …）—— 出现就说明打包时把 Studio 的代码拉进来了（C14）；
 *   2. `studio.env` 里**只属于 Studio** 的键名（平台凭据、relay / 登录身份）—— 接入端从不该读它们，也不许点它们的名字（没有豁免：
 *      席位环境是白名单 `SEAT_ENV_ALLOW`，名单里点了任何一个就是把它放进席位进程，这里就红）；
 *   3. 长得像密钥的值（Anthropic / AWS / GitHub / Slack / Stripe / Google / 私钥块）；
 *   4. 构建机上的绝对路径（仓根、家目录）—— 包搬到哪台机器都得成立，也不该泄露构建机的布局。
 * 另有两条结构判据：打包的输入（esbuild metafile）不许有 Studio 服务端的文件；本体的外部 import 只许 node 内建 + 包内的 unit-helper。
 */
import { createHash } from "node:crypto";
import { builtinModules } from "node:module";
import { lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";

/** Studio 服务端 / 网页产物的路径片段。 */
export const STUDIO_PATH_FRAGMENTS = ["client/server/", "server/src/", "server/dist/", "web/dist/", "client/web/"];

/**
 * `studio.env`（及 Studio 进程环境）里只属于 Studio 的键：平台凭据 + relay / 登录 / 门户身份。接入端需要的那几个（隔离开关、席位用户、
 * 席位临时区根、租户根 …）不在这里 —— 旧形态 Space 从 studio.env 起接入端时它们就是接入端的配置。
 */
export const STUDIO_ONLY_ENV_KEYS = [
  "STUDIO_RELAY_KEY", "STUDIO_RELAY_ADMIN_KEY", "STUDIO_TRANSLATE_GATEWAY_KEY", "STUDIO_OPENAI_KEY", "STUDIO_TYPESAFE_API_KEY",
  "STUDIO_MEMORY_SECRET_FILE", "GOOGLE_CLIENT_SECRET", "GOOGLE_CLIENT_ID", "APNS_KEY", "APNS_KEY_ID", "APNS_KEY_PATH", "APNS_TEAM_ID",
  "CLOUDFLARE_API_TOKEN", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN",
  "STUDIO_RELAY_URL", "STUDIO_RELAY_TENANT", "STUDIO_RELAY_ADMIN_URL", "STUDIO_PUBLIC_URL", "STUDIO_PORTAL_URL", "STUDIO_OWNER_EMAIL",
  "STUDIO_OWNER_EMAILS", "STUDIO_DEV_LOGIN", "STUDIO_ALLOW_PUBLIC_DEV_LOGIN", "STUDIO_INTERNAL_TOOLS", "GENKIAI_VAULT_BASE", "GENKIAI_STUDIO_ENV",
];

/** 长得像密钥的值。 */
export const SECRET_PATTERNS = [
  { name: "anthropic key", re: /sk-ant-[A-Za-z0-9_-]{16,}/ },
  { name: "openai key", re: /\bsk-(?:proj-)?[A-Za-z0-9]{32,}/ },
  { name: "aws access key id", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { name: "private key block", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: "github token", re: /\b(?:gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{22,})/ },
  { name: "slack token", re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/ },
  { name: "stripe secret", re: /\b(?:sk|rk)_live_[A-Za-z0-9]{16,}|\bwhsec_[A-Za-z0-9]{16,}/ },
  { name: "google api key", re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
];

/**
 * 一段打包产物的问题清单（空 = 干净）。`machinePaths` = 构建机上不许出现的绝对路径（仓根、家目录）。
 */
export function bundleProblems(text, { machinePaths = [] } = {}) {
  const problems = [];
  for (const frag of STUDIO_PATH_FRAGMENTS) if (text.includes(frag)) problems.push(`Studio path fragment ${JSON.stringify(frag)}`);
  for (const key of STUDIO_ONLY_ENV_KEYS) if (new RegExp(`\\b${key}\\b`).test(text)) problems.push(`Studio-only env key ${key}`);
  for (const { name, re } of SECRET_PATTERNS) if (re.test(text)) problems.push(`looks like a secret (${name})`);
  for (const p of machinePaths) if (p && p.length > 1 && text.includes(p)) problems.push(`build-machine path ${JSON.stringify(p)}`);
  return problems;
}

/** 席位环境白名单的三处形状（本体里 esbuild 保留变量名）：名单、族里的凭据否决、seatEnv 的判据函数用它们。 */
const SEAT_ENV_ALLOW_SHAPES = [
  /^[ \t]*(?:var|let|const) SEAT_ENV_ALLOW = (?:\/\* @__PURE__ \*\/ )?new Set\(\[/m,
  /^[ \t]*(?:var|let|const) SEAT_ENV_CREDENTIAL = \/.*\/[a-z]*;[ \t]*$/m,
  /\bSEAT_ENV_ALLOW\.has\(key\) \|\| \(?SEAT_ENV_ALLOW_FAMILY\.test\(key\) && !SEAT_ENV_CREDENTIAL\.test\(key\)/,
];

/** 本体里席位环境的白名单在不在（在 ⇒ seatEnv 的筛子被捆进来了；正面判据，行为由 server 的 smoke:seat-env 对真接入端验）。 */
export function hasSeatEnvAllow(text) {
  return SEAT_ENV_ALLOW_SHAPES.every((re) => re.test(text));
}

const BUILTINS = new Set(builtinModules.flatMap((m) => [m, `node:${m}`]));

/** node 内建模块名（带不带 `node:` 前缀都认）。 */
export function isBuiltin(spec) {
  return BUILTINS.has(spec) || spec.startsWith("node:");
}

/**
 * 打包输入里不许有的：Studio 服务端 / 网页的源码与产物、server/bin（C14：接入端包不 import server/src）。输入路径是 esbuild metafile 的相对路径；
 * node_modules 里的第三方包不算（ask-user-server 的 MCP sdk / zod 是经 server/node_modules 解析到的，捆进来的是包本身）。
 */
export function inputProblems(inputs) {
  return inputs.filter((p) => STUDIO_INPUT_RE.test(p) && !/(^|\/)node_modules\//.test(p)).map((p) => `bundle input from Studio: ${p}`);
}
/** Studio 服务端 / 网页的源码、产物与 server/bin（2-7 之后那里只剩冒烟夹具 mock-*.mjs，哪个都不该捆进包）。 */
export const STUDIO_INPUT_RE = /(^|\/)(server\/(src|dist|bin)|web\/(src|dist))\//;

/**
 * 产物的外部 import（metafile outputs[..].imports 里 external 的那些）只许 node 内建 + `allowed` 点名的包内相对路径。
 * 本体：`../bin/unit-helper.mjs`（fs 通道进程内宿主的 op 实现，也是隔离开着时以单元身份起的助手脚本 —— 同一个文件，不能捆两份）。
 */
export function externalImportProblems(imports, allowed = []) {
  return imports.filter((i) => i.external && !isBuiltin(i.path) && !allowed.includes(i.path)).map((i) => `external import ${JSON.stringify(i.path)} (only node built-ins and ${allowed.join(", ") || "nothing else"} allowed)`);
}

/** 文件 / 符号链接的清单条目（与 manifest.json 同形）：文件记大小、可执行位、sha256；链接记目标与目标串的 sha256。 */
export function manifestEntry(pkgDir, rel) {
  const abs = join(pkgDir, rel);
  const st = lstatSync(abs);
  if (st.isSymbolicLink()) {
    const target = readlinkSync(abs);
    return { path: rel, type: "symlink", target, sha256: createHash("sha256").update(target).digest("hex") };
  }
  if (!st.isFile()) throw new Error(`${rel} is neither a file nor a symlink`);
  const body = readFileSync(abs);
  return { path: rel, type: "file", executable: (st.mode & 0o111) !== 0, bytes: body.length, sha256: createHash("sha256").update(body).digest("hex") };
}

/** 清单必须覆盖的范围：这两个目录下的每一个文件（递归）+ 这几个文件。发到工作机的包里，范围内多出一个清单没有的文件就是没签过名的东西。 */
export const MANIFEST_SCOPE = { dirs: ["bin", "dist"], files: ["package.json"] };

/** `pkgDir/rel` 下的全部文件 / 符号链接（posix 相对路径；不跟进链接目录）。目录不在 ⇒ 空。 */
function filesUnder(pkgDir, rel) {
  let entries;
  try {
    entries = readdirSync(join(pkgDir, rel), { withFileTypes: true });
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw err;
  }
  return entries.flatMap((e) => (e.isDirectory() && !e.isSymbolicLink() ? filesUnder(pkgDir, `${rel}/${e.name}`) : [`${rel}/${e.name}`]));
}

/**
 * 按 manifest 在 `pkgDir` 下逐项重算：缺的、多了类型的、哈希 / 大小 / 可执行位 / 链接目标对不上的，都算问题。
 * `exact`（装到工作机的包、拷出来的包）：MANIFEST_SCOPE 范围内多出一个清单没有的文件也算问题（清单自己 `manifest.layout.manifest` 除外）；
 * 开发树（dist 里还有 tsc 的产物、bin 里有类型声明）不开。install-agent.sh 自带一份同样的判据（那份脚本不发 package-guard）。
 */
export function manifestProblems(pkgDir, manifest, { exact = false } = {}) {
  const problems = [];
  for (const want of manifest.files ?? []) {
    let got;
    try {
      got = manifestEntry(pkgDir, want.path);
    } catch (err) {
      problems.push(`${want.path}: ${err.code ?? err.message}`);
      continue;
    }
    for (const k of ["type", "sha256", "bytes", "executable", "target"]) {
      if (want[k] !== got[k]) problems.push(`${want.path}: ${k} ${JSON.stringify(got[k])} != manifest ${JSON.stringify(want[k])}`);
    }
  }
  if (exact) {
    const listed = new Set((manifest.files ?? []).map((f) => f.path));
    const self = manifest.layout?.manifest;
    for (const p of [...MANIFEST_SCOPE.dirs.flatMap((d) => filesUnder(pkgDir, d)), ...MANIFEST_SCOPE.files]) {
      if (!listed.has(p) && p !== self) problems.push(`${p}: not in the manifest (unsigned extra file)`);
    }
  }
  return problems;
}
