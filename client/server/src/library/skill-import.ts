/**
 * Library「从 GitHub 导入 skill」（91b3fd0b）。拆分形态下的落法（与 `project-reaper` 同一条线：碰租户机器的那一半在工作机上）：
 * - **下载在工作机上**：`git ls-remote / clone / ls-tree / checkout` 只经唯一 git 执行口 `gitExec`（接入端 proc.spawn，平台身份
 *   `instance:library-import`），工作目录是公共自定义根里的隐藏临时目录（`lib-public/skills/.import-*`，`-C` 在执行口换成机器路径）。
 *   租户挑的仓库字节只落租户自己的机器：控制面不出网、不暂存任何一个字节（C8 / C11）；母舰上本机接入端跑的就是从前那条 git。
 * - **检查与整理经这个根的文件缝**（调用方给的 `UnitFs`）：清点、合成入口 / 元数据都在下载下来的目录里**就地**做，调用方再 rename 进落点 ——
 *   不经控制面中转拷贝。控制面只读 SKILL.md / skill.json 的文本、只取名字与描述两个字符串（不可信输入，C12）。
 */
import { join, relative, resolve, sep } from "node:path";
import { instanceWorkloadCtx } from "../engine/tenant-env.js";
import { gitExec } from "../git-exec.js";
import { FS_PARALLEL, isUnitFsAbsent, mapLimit, type UnitFs } from "../units/fs.js";

export class SkillImportError extends Error {
  constructor(public code: string, message: string) { super(message); }
}

/** 技能名净化（导入写盘 + 读盘成形共用）：单行、去控制符与双向控制符、折叠空白、封顶 80。
 *  name 原样进每个席位的系统提示清单，第三方不得借它塞多行文本或 bidi 混淆。 */
export function sanitizeSkillName(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
}

/** 技能描述净化（R6-C4，与 name 同一道）：description 也会原样进每个席位的系统提示清单，
 *  第三方 skill 作者不得借它塞 CR / U+2028-2029 / bidi 控制符假扮成宿主写的新一行提示结构。
 *  单行化、去控制符与双向控制符、折叠空白、封顶 160（描述比 name 长，上限各自定）。 */
export function sanitizeSkillDescription(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160);
}

export interface SkillSource {
  url: string;
  repository: string;
  /** Everything after /tree/; resolved against actual refs so branch names may contain slashes. */
  tree: string[];
}

export function parseSkillSource(raw: string): SkillSource {
  let url: URL;
  try { url = new URL(raw.trim()); } catch { throw new SkillImportError("bad_url", "Enter a public GitHub repository or skill folder URL"); }
  if (url.protocol !== "https:" || url.hostname !== "github.com" || url.port || url.username || url.password) {
    throw new SkillImportError("bad_url", "Only public https://github.com repository and folder URLs are supported");
  }
  let parts: string[];
  try { parts = url.pathname.replace(/\/$/, "").slice(1).split("/").map(decodeURIComponent); }
  catch { throw new SkillImportError("bad_url", "Invalid GitHub URL"); }
  const [owner, repo, mode, ...tree] = parts;
  if (!owner || !repo || !/^[\w.-]+$/.test(owner) || !/^[\w.-]+$/.test(repo) ||
      (mode !== undefined && (mode !== "tree" || !tree.length)) ||
      tree.some((p) => !p || p === "." || p === ".." || p.includes("/") || p.includes("\\") || /[\x00-\x1f\x7f]/.test(p))) {
    throw new SkillImportError("bad_url", "Enter a GitHub repository URL or a /tree/ branch and folder URL");
  }
  const repository = `https://github.com/${owner}/${repo.replace(/\.git$/, "")}.git`;
  return { url: raw.trim(), repository, tree };
}

const MAX_BYTES = 256 * 1024 * 1024;
const MAX_FILES = 20_000;
const tooLarge = () => new SkillImportError("too_large", "Skill packages must contain at most 20,000 files and 256 MB");

/** 下载这一趟的归属：Space 级（公共自定义根），接入端以平台身份跑（决议 21）。 */
const IMPORT_CTX = instanceWorkloadCtx("library-import");
const GIT_FLAGS = ["-c", "core.hooksPath=/dev/null", "-c", "credential.helper=", "-c", "protocol.allow=never", "-c", "protocol.https.allow=always", "-c", "http.followRedirects=false"];
/** 只认公开仓库：不问终端、不读机器上的 git 全局 / 系统配置（凭据助手、insteadOf 改写）、不拉 LFS。env 是在接入端环境上的增量（PROTOCOL §4.1）。 */
const gitEnv = (): NodeJS.ProcessEnv => ({ ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_COUNT: "0", GIT_LFS_SKIP_SMUDGE: "1" });

/**
 * 一次导入的总时限（从收到请求算起）。经 relay 的请求只等 60 s（relay `REQ_TIMEOUT_MS`）：四步 git 各给 60 s、没有总账的话，慢仓库会先让客户端
 * 收到 504，后台却照样发布 —— 条目装上了、客户端拉不到（Library 修订号不推送），重试撞 `slug_conflict`（post-ship 审计 @ d520b4f1 #4）。
 * 时限到了就不再发布（`checkImportDeadline` 在 rename 前最后一道）；留 15 s 给整理、发布、重扫与回程。
 */
export const SKILL_IMPORT_BUDGET_MS = 45_000;
/** 单步 git 的上限（总时限剩得更少时取剩下的）。 */
const GIT_STEP_MAX_MS = 60_000;
const importTimedOut = () => new SkillImportError("import_timeout", "Importing the skill took too long, so nothing was installed. Retry, or import a smaller repository or a single skill folder");

/** 总时限已过 ⇒ 抛 `import_timeout`（这一趟什么都不发布）。 */
export function checkImportDeadline(deadline: number): void {
  if (Date.now() >= deadline) throw importTimedOut();
}

async function git(cwd: string, args: string[], deadline: number): Promise<string> {
  checkImportDeadline(deadline);
  try {
    return await gitExec(IMPORT_CTX, cwd, [...GIT_FLAGS, ...args], { timeoutMs: Math.min(GIT_STEP_MAX_MS, deadline - Date.now()), maxBytes: 8 * 1024 * 1024, env: gitEnv() });
  } catch {
    checkImportDeadline(deadline); // 被总时限截断的那一步报超时，不报「下载失败」
    // Never echo Git stderr: it can contain local credential/config information.
    throw new SkillImportError("download_failed", "Could not download the public GitHub skill; check the URL, branch and network, then retry");
  }
}

/**
 * T288 · 一次导入的分段账（毫秒）：只上 `/api/library/skills/custom` 的慢行。从前那条慢行只有 `{path, ms}`，答不出慢在上游（GitHub）还是本机。
 * `fetch` = ls-remote + clone（上游网络），`checkout` = 清点 + 检出（本机盘），`prepare` = 整理包 + 改权限，`publish` = 冲突复核 + rename，
 * `refresh` = 重扫公共清单。没跑到的段记 0（慢行形状不随失败点变），失败的那一段记到失败点为止。
 */
export interface SkillImportStages {
  target: number;
  fetch: number;
  checkout: number;
  prepare: number;
  publish: number;
  refresh: number;
}

export const emptySkillImportStages = (): SkillImportStages => ({ target: 0, fetch: 0, checkout: 0, prepare: 0, publish: 0, refresh: 0 });

/** 下到 `workDir/repository`（工作机上），返回选中的 skill 目录（Studio 视角的路径，经 `fs` 碰）。每步 git 都记在 `deadline`（epoch ms）的总账上。
 *  `stages` 给了就记 `fetch` / `checkout` 两段（T288）。 */
export async function downloadSkillSource(fs: UnitFs, source: SkillSource, workDir: string, deadline: number, stages?: SkillImportStages): Promise<string> {
  const started = Date.now();
  let fetchedAt: number | null = null;
  try {
    return await downloadAndCheckout(fs, source, workDir, deadline, () => { fetchedAt = Date.now(); });
  } finally {
    // 在 clone 之前或之中失败 ⇒ 整段记 fetch、checkout 记 0
    const end = Date.now();
    if (stages) {
      stages.fetch = (fetchedAt ?? end) - started;
      stages.checkout = fetchedAt === null ? 0 : end - fetchedAt;
    }
  }
}

async function downloadAndCheckout(fs: UnitFs, source: SkillSource, workDir: string, deadline: number, fetched: () => void): Promise<string> {
  let branch: string | undefined;
  let folder: string[] = [];
  if (source.tree.length) {
    const refs = await git(workDir, ["ls-remote", "--heads", "--tags", source.repository], deadline);
    const candidates = refs.split("\n").map((line) => line.split("\t")[1]?.replace(/^refs\/(heads|tags)\//, ""))
      .filter((ref): ref is string => !!ref && !ref.endsWith("^{}"));
    const tail = source.tree.join("/");
    branch = candidates.sort((a, b) => b.length - a.length).find((ref) => tail === ref || tail.startsWith(`${ref}/`));
    if (!branch) throw new SkillImportError("bad_ref", "The GitHub branch or tag does not exist");
    folder = source.tree.slice(branch.split("/").length);
  }
  const repoDir = join(workDir, "repository");
  // 克隆目标给相对名：git 以 workDir（执行口换成的机器路径）为当前目录跑，Studio 视角的绝对路径在工作机上没有意义
  await git(workDir, ["clone", "--depth", "1", "--no-checkout", ...(branch ? ["--branch", branch] : []), "--", source.repository, "repository"], deadline);
  fetched();
  // Inspect before checkout: reject external links/submodules and oversized repositories.
  const entries = (await git(repoDir, ["ls-tree", "-r", "-l", "-z", "HEAD"], deadline)).split("\0").filter(Boolean);
  let bytes = 0;
  for (const entry of entries) {
    const [mode, , , size] = entry.slice(0, entry.indexOf("\t")).trim().split(/\s+/);
    if (mode !== "100644" && mode !== "100755") throw new SkillImportError("unsupported_file", "Skills with symbolic links or Git submodules cannot be imported");
    bytes += Number(size);
  }
  if (entries.length > MAX_FILES || bytes > MAX_BYTES) throw new SkillImportError("too_large", "Skill repositories must contain at most 20,000 files and 256 MB");
  await git(repoDir, ["checkout", "--force", "HEAD"], deadline);
  const selected = resolve(repoDir, ...folder);
  if (selected !== repoDir && !selected.startsWith(`${repoDir}${sep}`)) throw new SkillImportError("bad_url", "Invalid skill folder path");
  const st = await fs.lstat(selected).catch((err: unknown) => {
    if (isUnitFsAbsent(err)) return null;
    throw err; // 决议 33：读故障不当「没有」
  });
  if (!st?.isDirectory()) throw new SkillImportError("missing_folder", "The skill folder does not exist in this repository");
  return selected;
}

/**
 * 把 `dir` 就地整理成一个可发现的 skill 包：文件留在原来的相对位置，`.git` 不发布，只合成入口（缺根 SKILL.md 时）与元数据（skill.json）。
 * 先清点（一层一帧）：只许普通文件与目录、总量有上限、至少一个 SKILL.md —— 不合格就抛，`dir` 里什么都不写。
 */
export async function prepareSkillPackage(fs: UnitFs, dir: string, input: { slug: string; name?: string; description?: string; url: string }): Promise<{ files: number; bytes: number }> {
  const skillFiles: string[] = [];
  const gitEntries: string[] = [];
  let files = 0;
  let bytes = 0;
  let upstreamMetaBytes: number | null = null;
  let level = [dir];
  while (level.length) {
    const next: string[] = [];
    await mapLimit(level, FS_PARALLEL, async (d) => {
      const { entries, truncated } = await fs.readdirStat(d);
      if (truncated) throw tooLarge();
      for (const e of entries) {
        const path = join(d, e.name);
        if (e.name === ".git") {
          gitEntries.push(path);
          continue;
        }
        if (e.stat.isDirectory()) next.push(path);
        else if (e.stat.isFile()) {
          files++;
          bytes += e.stat.size;
          if (files > MAX_FILES || bytes > MAX_BYTES) throw tooLarge();
          if (e.name === "SKILL.md") skillFiles.push(relative(dir, path).split(sep).join("/"));
          if (d === dir && e.name === "skill.json") upstreamMetaBytes = e.stat.size;
        } else throw new SkillImportError("unsupported_file", "Skills with symbolic links or special files cannot be imported");
      }
    });
    level = next;
  }
  if (!skillFiles.length) throw new SkillImportError("missing_skill", "This repository or folder contains no SKILL.md");
  await Promise.all(gitEntries.map((p) => fs.rm(p, { recursive: true, force: true })));
  const master = skillFiles.includes("SKILL.md") ? "SKILL.md" : skillFiles.includes("skills/SKILL.md") ? "skills/SKILL.md" : skillFiles.length === 1 ? skillFiles[0] : null;
  if (!skillFiles.includes("SKILL.md")) {
    const entry = master
      ? `Read [${master}](${master}) before using this skill package. Resolve its relative resources from that file's directory.`
      : `Read the relevant workflow below before using this skill package. Resolve relative resources from each workflow's directory.\n\n${skillFiles.sort().map((p) => `- [${p}](${p})`).join("\n")}`;
    const synthesized = `# ${input.name?.trim() || input.slug}\n\n${entry}\n`;
    await fs.writeFile(join(dir, "SKILL.md"), synthesized);
    files++;
    bytes += Buffer.byteLength(synthesized);
  }
  const text = await fs.readFile(join(dir, master ?? "SKILL.md"), "utf8");
  const front = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1] ?? "";
  const field = (key: string) => {
    const match = front.match(new RegExp(`^${key}:[ \\t]*(.*)(?:\\r?\\n((?:[ \\t]+[^\\r\\n]*(?:\\r?\\n|$))*))?`, "m"));
    const line = match?.[1]?.trim();
    return line && /^[>|][-+]?$/.test(line)
      ? match?.[2]?.trim().split(/\r?\n/).map((s) => s.trim()).join(" ")
      : line?.replace(/^['"]|['"]$/g, "");
  };
  let meta: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(await fs.readFile(join(dir, "skill.json"), "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) meta = parsed as Record<string, unknown>;
  } catch { /* Public skills commonly only have frontmatter. */ }
  // 只保留白名单字段：上游 skill.json 的其它任意键（尤其 restrict_to —— 决定哪些席位看到、母舰上还会带「主动执行」语义）一律不写入。
  // name 单行化、去控制符、封顶，避免第三方把多行文本注进每个席位的系统提示清单。
  const rawName = input.name?.trim() || (typeof meta.name === "string" ? meta.name : field("name")) || input.slug;
  const metaText = `${JSON.stringify({
    name: sanitizeSkillName(rawName) || input.slug,
    description: sanitizeSkillDescription(input.description?.trim() || (typeof meta.description === "string" ? meta.description : field("description")) || ""),
    sourceUrl: input.url,
  }, null, 2)}\n`;
  await fs.writeFile(join(dir, "skill.json"), metaText);
  // T288 · 返回的是发布出去的包：合成的 SKILL.md 算进去，skill.json 按改写后的大小算（上游原有的那份换掉）。
  if (upstreamMetaBytes === null) files++;
  bytes += Buffer.byteLength(metaText) - (upstreamMetaBytes ?? 0);
  return { files, bytes };
}
