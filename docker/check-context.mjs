#!/usr/bin/env node
/**
 * 镜像构建前的上下文对拍（docker/README.md「出镜像」第一步；stdout 只打一行 = 这次构建该用的 GIT_SHA）：
 *
 *   GIT_SHA=$(node docker/check-context.mjs) && docker buildx build -f docker/Dockerfile --build-arg GIT_SHA=$GIT_SHA … .
 *   node docker/check-context.mjs --allow-dirty      # 本机试构建：脏树只告警（版本戳照样是 HEAD，镜像不许推）
 *
 * 构建上下文是仓根经 .dockerignore 白名单收口的工作树（不是 git archive），所以要核三件事，不过就退 1：
 *   ① 白名单与 Space 源码产物同一张表（docker/artifact-boundary.mjs）：.dockerignore 的 `!skills/<名>` = TENANT_SKILLS，
 *      ARTIFACT_PATHSPEC 里每个跟踪文件都进上下文（DELIBERATE_OMISSIONS 除外），skills 的 `:(exclude)` 在 .dockerignore 里也排除；
 *      Dockerfile 里每个 `COPY <仓内路径>` 的源都在上下文里，且没有一个跟踪文件被排除模式误伤；
 *   ② 进上下文的东西 = HEAD：放行路径下没有已跟踪改动、没有未跟踪文件（同一个 GIT_SHA 必须是同一份字节；与 publish 的干净树纪律同）；
 *   ③ 放行路径下 git 忽略的东西（node_modules / dist / 本机数据库 / 冒烟残留 …）全被 .dockerignore 排除 —— 它们不在 git 里，
 *      也就不在 Space 产物里，漏一个就是把本机数据塞进镜像构建。
 *   ④ 2026-10-30 自节点 review#2 · .dockerignore 自己 = HEAD（白名单是构建边界本身，没提交的一条 `!` 就能放进任意文件；脏了同 ② 口径，
 *      --allow-dirty 只告警）；再按 Docker 的遍历口径把整个上下文走一遍：白名单放进来的每个文件都必须落在上面盘点的路径里
 *      （ARTIFACT_PATHSPEC / EXTRA_PATHS），否则 ①–③ 根本没看过它 ⇒ 退 1。
 *   ⑥ 2026-11-30 · 公开镜像只从公开树构建：私有源码树跟踪着公开树没有的托管侧文件（Space 主机脚本、专有许可的文档 skill、review 评测数据），
 *      从那里出的镜像会把它们带进公开的包。判据 = 跟踪着导出脚本 `client/scripts/ops/export-public.mjs`（只在私有树里）⇒ 退 1；
 *      --allow-dirty（本机试构建、`smoke:docker-context`）只告警。
 *   ⑤ 密钥形状：名单只认 client/server/src/control-paths.ts 的 SECRET_FILE_GLOBS + SECRET_DIR_NAMES（项目文件读出口用的同一张）。
 *      .dockerignore 对每一项都有任一层的排除（`**` 前缀 + 名字）；按 Docker 遍历口径进上下文的文件，路径任一段命中名单（不分大小写）⇒ 退 1 ——
 *      排除写漏了、后面一条 `!` 又放回来了、名字换了大小写，都在这里红，而不是悄悄进镜像。
 * 匹配按 Docker 的口径实现：Go filepath.Match 的 `*` `?`，`**` 跨任意层（含零层），模式命中路径本身或任一上级目录，最后命中的那条说了算。
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const allowDirty = process.argv.includes("--allow-dirty");
const unknown = process.argv.slice(2).filter((a) => a !== "--allow-dirty");
if (unknown.length) {
  console.error(`check-context: unknown argument(s) ${unknown.join(" ")} (only --allow-dirty)`);
  process.exit(2);
}

/** Space 产物里有、镜像里故意不带的跟踪文件（带原因）。 */
const DELIBERATE_OMISSIONS = new Map([
  ["client/scripts/provision/provision-team-host.sh", "team-host provisioning script; a Docker node is provisioned by compose"],
]);
/** 镜像在 Space 产物之外还要的源码（接入端现场构建、远程协助、记忆服务、docker/ 自己）。 */
const EXTRA_PATHS = ["client/agent", "client/assist", "docker", "src", "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "tsconfig.json"];

const git = (...args) => execFileSync("git", ["-C", ROOT, ...args], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
const lines = (s) => s.split("\n").filter(Boolean);
// 2026-10-30 自节点 review · git 列路径一律 -z、按 NUL 切：不带 -z 时非 ASCII 文件名被 C 引号转义（"skills/\346\226\207.md"），与 .dockerignore 的模式、磁盘路径都对不上
const nulPaths = (s) => s.split("\0").filter(Boolean);
/** `git status --porcelain -z`：每条 `XY <路径>`；改名 / 复制（X 或 Y 为 R / C）后面多跟一个 NUL 字段 = 原路径，跳过。 */
function porcelainPaths(s) {
  const out = [];
  const fields = s.split("\0");
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i];
    if (!f) continue;
    out.push(f.slice(3));
    if (/[RC]/.test(f.slice(0, 2))) i++;
  }
  return out;
}

function globToRegExp(pattern) {
  const segs = pattern.replace(/^\/+/, "").replace(/\/+$/, "").split("/");
  let re = "";
  segs.forEach((seg, i) => {
    const last = i === segs.length - 1;
    if (seg === "**") {
      re += last ? ".*" : "(?:[^/]*/)*";
      return;
    }
    re += seg.replace(/[.+^${}()|\\]/g, "\\$&").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]");
    if (!last) re += "/";
  });
  return new RegExp(`^${re}$`);
}

const ignoreLines = lines(readFileSync(join(ROOT, ".dockerignore"), "utf8")).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
const rules = ignoreLines.map((l) => (l.startsWith("!") ? { neg: true, pat: l.slice(1) } : { neg: false, pat: l })).map((r) => ({ ...r, re: globToRegExp(r.pat) }));

/** Docker 的 MatchesOrParentMatches：路径或任一上级目录命中即算命中，最后命中的规则决定去留。 */
function inContext(path) {
  const p = path.replace(/\/+$/, "");
  const parts = p.split("/");
  const candidates = parts.map((_, i) => parts.slice(0, i + 1).join("/"));
  let excluded = false;
  for (const r of rules) if (candidates.some((c) => r.re.test(c))) excluded = !r.neg;
  return !excluded;
}

// 2026-11-29 · 表在 docker/artifact-boundary.mjs（零依赖）：此前从 client/scripts/ops 的发布脚本取，那个目录不在公开仓里，对拍就跑不起来
const { TENANT_SKILLS, ARTIFACT_PATHSPEC } = await import(join(ROOT, "docker/artifact-boundary.mjs"));
const problems = [];
const warnings = [];

// ① 白名单对拍
const allowedSkills = rules.filter((r) => r.neg && /^skills\/[^/*]+$/.test(r.pat)).map((r) => r.pat.slice("skills/".length));
const missingSkills = TENANT_SKILLS.filter((n) => !allowedSkills.includes(n));
const extraSkills = allowedSkills.filter((n) => !TENANT_SKILLS.includes(n));
if (missingSkills.length) problems.push(`.dockerignore lacks !skills/<name> for TENANT_SKILLS: ${missingSkills.join(", ")}`);
if (extraSkills.length) problems.push(`.dockerignore lets in skills outside TENANT_SKILLS: ${extraSkills.join(", ")}`);
const positive = ARTIFACT_PATHSPEC.filter((p) => !p.startsWith(":("));
const excludes = ARTIFACT_PATHSPEC.filter((p) => p.startsWith(":(exclude)")).map((p) => p.slice(":(exclude)".length));
for (const ex of excludes.filter((p) => p.startsWith("skills/"))) {
  if (inContext(ex)) problems.push(`publish excludes ${ex}, but .dockerignore lets it in`);
}
const tracked = nulPaths(git("ls-files", "-z", "--", ...positive, ...EXTRA_PATHS));
const trackedSet = new Set(tracked);
const under = (f, p) => f === p || f.startsWith(`${p}/`);
// publish 的 `:(exclude)`：skills 那几条在镜像里同样不带（上面已核它们被排除）；接入端包那几条（.d.mts / ask-user-server 源码）
// 镜像现场构建时要用，它们落在 EXTRA_PATHS 的 client/agent 下，照样必须进上下文
const excludeRes = excludes.map((p) => globToRegExp(p));
const publishExcluded = (f) => excludeRes.some((re) => f.split("/").some((_, i, a) => re.test(a.slice(0, i + 1).join("/"))));
const inExtra = (f) => EXTRA_PATHS.some((p) => under(f, p));
for (const f of tracked) {
  if (DELIBERATE_OMISSIONS.has(f) || inContext(f) || (publishExcluded(f) && !inExtra(f))) continue;
  problems.push(`tracked file left out of the build context: ${f}`);
}
// 陈旧 = 文件不在仓里，**且** pathspec 也不再点它的名。只看「没跟踪」会把公开仓判红：那里本来就没有托管侧的开通脚本，
// 而表仍然点着它（表是两边共用的一份）。私有仓里删了文件却没改表的情况由发布脚本的 git archive 当场报（pathspec 匹配不到）。
for (const [f] of DELIBERATE_OMISSIONS) if (!trackedSet.has(f) && !positive.includes(f)) problems.push(`DELIBERATE_OMISSIONS names ${f}, which is neither tracked nor in ARTIFACT_PATHSPEC any more — drop it from the list`);
const dockerfiles = ["docker/Dockerfile", "docker/memory.Dockerfile"];
for (const df of dockerfiles) {
  for (const m of readFileSync(join(ROOT, df), "utf8").matchAll(/^COPY\s+(?!--from)(.+)$/gm)) {
    const srcs = m[1].trim().split(/\s+/).slice(0, -1);
    for (const s of srcs) {
      const p = s.replace(/\/+$/, "");
      // 在不在 git 里归 ② 管；这里只核「盘上有、白名单放行、且在本脚本盘点的路径里」
      if (!existsSync(join(ROOT, p))) problems.push(`${df}: COPY source ${s} does not exist`);
      // 目录源：Docker 在被排除的目录里照样放行例外模式命中的子项（`*` + `!skills/<名>` 之后 `COPY skills` 拷到的就是白名单那几个）
      else if (!(inContext(p) || tracked.some((f) => under(f, p) && inContext(f)))) problems.push(`${df}: COPY source ${s} is excluded by .dockerignore`);
      else if (![...positive, ...EXTRA_PATHS].some((q) => under(p, q) || under(q, p))) problems.push(`${df}: COPY source ${s} is outside ARTIFACT_PATHSPEC / EXTRA_PATHS (this check would not see it)`);
    }
  }
}

// ② 上下文 = HEAD
const contextPaths = [...positive.filter((p) => !DELIBERATE_OMISSIONS.has(p)), ...EXTRA_PATHS];
const modified = porcelainPaths(git("status", "--porcelain", "-z", "--untracked-files=no", "--", ...contextPaths));
const untracked = nulPaths(git("ls-files", "-z", "--others", "--exclude-standard", "--directory", "--", ...contextPaths)).filter((f) => inContext(f));
const dirty = [...modified.map((f) => `modified: ${f}`), ...untracked.map((f) => `untracked: ${f}`)];
if (dirty.length) (allowDirty ? warnings : problems).push(`build context differs from HEAD (${dirty.length}):\n    ${dirty.slice(0, 20).join("\n    ")}${dirty.length > 20 ? "\n    …" : ""}`);

// ③ git 忽略的东西必须被排除
const ignored = nulPaths(git("ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory", "--", ...contextPaths)).filter((f) => inContext(f));
if (ignored.length) problems.push(`git-ignored paths would enter the build context — add exclusions to .dockerignore:\n    ${ignored.slice(0, 20).join("\n    ")}`);

// ④ .dockerignore = HEAD，且上下文里没有盘点之外的文件（2026-10-30 自节点 review#2）
let headIgnore = null;
try {
  headIgnore = execFileSync("git", ["-C", ROOT, "show", "HEAD:.dockerignore"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
} catch {
  /* HEAD 里没有 .dockerignore ⇒ null，下面按「与 HEAD 不同」算 */
}
if (headIgnore !== readFileSync(join(ROOT, ".dockerignore"), "utf8")) {
  (allowDirty ? warnings : problems).push(headIgnore === null ? ".dockerignore is not committed (HEAD has none) — the allowlist that bounds the build context must be HEAD" : ".dockerignore differs from HEAD — the allowlist that bounds the build context must be HEAD");
}
// BuildKit 认 `<Dockerfile>.dockerignore`（与 Dockerfile 同目录）且它压过根 .dockerignore —— 本脚本只按根那份建模，有就拒
for (const df of dockerfiles) if (existsSync(join(ROOT, `${df}.dockerignore`))) problems.push(`${df}.dockerignore exists — BuildKit would use it instead of the root .dockerignore this check models; delete it`);
/**
 * 被排除的目录 dir 底下还能不能被某条 `!` 规则放回来（Docker 遍历时据此决定进不进去）。只有比 dir 更深的模式才可能：
 * 命中 dir 本身或上级的 `!` 在 dir 自己的判定里已经算过（dir 还是被排除 = 后面有排除规则压过它，对子项同样压得住）。
 */
function mayReadmitUnder(dir) {
  const ds = dir.split("/");
  return rules.some((r) => {
    if (!r.neg) return false;
    const ps = r.pat.replace(/^\/+/, "").replace(/\/+$/, "").split("/");
    for (let i = 0; i < ds.length; i++) {
      if (i >= ps.length) return false;
      if (ps[i] === "**") return true;
      if (!globToRegExp(ps[i]).test(ds[i])) return false;
    }
    return ps.length > ds.length;
  });
}
/** 按 Docker 的口径列出会进上下文的文件（符号链接按链接本身算、不跟进；被排除且放不回来的目录整棵跳过）。 */
function walkContext() {
  const out = [];
  const visit = (rel) => {
    for (const ent of readdirSync(rel ? join(ROOT, rel) : ROOT, { withFileTypes: true })) {
      const p = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (inContext(p) || mayReadmitUnder(p)) visit(p);
      } else if (inContext(p)) out.push(p);
    }
  };
  visit("");
  return out;
}
const sent = walkContext();
const stray = sent.filter((f) => !contextPaths.some((p) => under(f, p)));
if (stray.length) problems.push(`.dockerignore admits files outside the inventoried paths (ARTIFACT_PATHSPEC / EXTRA_PATHS; none of the checks above saw them) — exclude them or inventory the path (${stray.length}):\n    ${stray.slice(0, 20).join("\n    ")}${stray.length > 20 ? "\n    …" : ""}`);

// ⑤ 密钥形状（名单读 control-paths.ts 的源码字面量：本脚本在构建前跑，那时不一定有 dist；读不出 ⇒ 退 1，不放过）
const controlPaths = readFileSync(join(ROOT, "client/server/src/control-paths.ts"), "utf8");
// 字面量里只许有双引号串、逗号与空白：别的写法（单引号、模板串、展开）会被下面的取串悄悄漏掉 ⇒ 整张当读不出
const constList = (name) => {
  const m = controlPaths.match(new RegExp(`export const ${name} = \\[([\\s\\S]*?)\\] as const;`));
  if (!m || m[1].replace(/"[^"]*"/g, "").replace(/[\s,]/g, "") !== "") return [];
  return [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
};
const secretNames = [...constList("SECRET_FILE_GLOBS"), ...constList("SECRET_DIR_NAMES")];
if (constList("SECRET_FILE_GLOBS").length === 0 || constList("SECRET_DIR_NAMES").length === 0) {
  problems.push("cannot read SECRET_FILE_GLOBS / SECRET_DIR_NAMES from client/server/src/control-paths.ts — the secret-name check has no list");
} else {
  const excluded = new Set(rules.filter((r) => !r.neg).map((r) => r.pat));
  const unlisted = secretNames.filter((n) => !excluded.has(`**/${n}`));
  if (unlisted.length) problems.push(`.dockerignore lacks a **/<name> exclusion for these secret names (control-paths.ts): ${unlisted.join(", ")}`);
  // 与 control-paths.ts globToRe 同一个口径：`*` = 一个路径段内的任意串，整段匹配，不分大小写
  const secretSeg = new RegExp(`^(?:${secretNames.map((g) => g.split("*").map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*")).join("|")})$`, "i");
  const shaped = sent.filter((f) => f.split("/").some((seg) => secretSeg.test(seg)));
  if (shaped.length) problems.push(`secret-shaped files would enter the build context (names from control-paths.ts SECRET_FILE_GLOBS / SECRET_DIR_NAMES) (${shaped.length}):\n    ${shaped.slice(0, 20).join("\n    ")}${shaped.length > 20 ? "\n    …" : ""}`);
}

// ⑥ 私有源码树不出公开镜像（见头注）
if (git("ls-files", "client/scripts/ops/export-public.mjs").trim()) {
  (allowDirty ? warnings : problems).push("this is the private source tree: build published images from a clone of the public repository (greatcodeeer/GenkiAI-Studio), or the image carries host scripts, proprietary document skills and review data");
}

for (const w of warnings) console.error(`check-context: WARN ${w}`);
if (problems.length) {
  for (const p of problems) console.error(`check-context: ${p}`);
  process.exit(1);
}
console.error(`check-context: ok — ${tracked.filter((f) => inContext(f)).length} tracked files in context (${sent.length} on disk), ${TENANT_SKILLS.length} skills`);
process.stdout.write(`${git("rev-parse", "--short=12", "HEAD").trim()}\n`);
