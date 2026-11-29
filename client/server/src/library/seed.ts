/**
 * 内置 skills 播种 —— 租户机形态的补全（2026-08-28 Meng 拍板：Spaces 携带公用 skills）。
 *
 * 形态差异：母舰/开发树的 skillsRoot 就是仓根 skills/ 本身；租户机的 skillsRoot 是数据卷上
 * 的独立目录（tenant-host-userdata 的 W7 布局），此前从没人往里放东西 —— Spaces 的席位因此
 * 一直是零 skills（Skills 面板"Nothing published here yet"）。发布产物（docker/artifact-boundary.mjs
 * 的 TENANT_SKILLS 白名单）现在把公用内置 skills 带到 release 树根，启动时由本函数镜像进
 * skillsRoot；两条路径相同（realpath 同一目录，即母舰形态）⇒ 整个函数 no-op。
 *
 * 纪律：
 *  - **只动自己账上的目录**：manifest（skillsRoot/.builtin-seed.json）记上一轮播种的 slug；
 *    产物里消失的已播种 slug 跟着删（skill 退役随版本走），不在账上也不在产物里的目录
 *    （租户手放的）一个不碰。自定义 skills 在 library-custom/skills（租户机落租户根，
 *    母舰仍在 dataDir/skills-custom），另一个根，永不相交。
 *  - 镜像：产物是唯一真相，skillsRoot 里的旧版本/手改不保留（要改走 custom root）。
 *  - **同版本跳过**：净账还记着完成那一轮的 `release`（调用方传发布产物的 build sha；未知 ⇒ null，永不命中）。release 相同、slug 集合相同、
 *    每个 slug 目录都在（每个一次 exists，不深走）⇒ 整轮跳过（skipped=same_release）。工作机 fs 链路慢到单次 op 30 s 超时的 Space 上，
 *    每次启动 / 每次链路重连都整树重拷本身就是故障源。
 *  - **先暂存后换位，绝不先删**：每个 slug 先整树写进 `skillsRoot/.seed-staging/new/<slug>`（`.` 前缀：policy 扫描与源清点都跳过），
 *    整树写完才换位 —— 旧树 rename 进 `.seed-staging/old/<slug>`、新树 rename 到位（两次单发 rename，原位只在两步之间空一下；第二步失败把旧树
 *    rename 回来），旧树随暂存目录一起删。为什么：从前「先删后拷」一次 rm 超时就整轮中止，删掉的 slug 再没拷回 ⇒ skills 根半空、席位丢了
 *    cloak-browser（2026-10-18 saturn / mars）。一个 slug 失败不碰别的 slug：每个 slug 要么旧树、要么新树。
 *  - **账本两段写**：开换之前先记一笔脏账（`release: null`，slug = 上一轮 ∪ 这一轮）—— 中途断了，下一次（含回滚到旧版本）不会被当成同版本跳过；
 *    整轮全成才写带 release 的净账。任何 slug 失败 ⇒ 抛（调用方记 builtin skills seeding failed），净账不写。
 *  - 暂存目录开头清一次：先把「旧树在 old/、原位空着」（上一轮断在两次 rename 之间）的账上 / 产物里的 slug rename 回原位，再整个删；放不回 ⇒ 抛、
 *    不删。结尾再清一次（成功那一轮直接删，删不掉只告警，下一轮开头再收）。
 *  - 同一 skills 根的播种在进程内串行：开机那一轮与链路重连那一轮会撞上，两轮共用一个暂存目录、一本账。
 *  - 权限统一 0755/0644（保留执行位）：AI 席位要能读这些文件，
 *    genkiai-svc 进程的 umask 不可依赖。
 *
 * 拆分 1-7：两侧分开碰 —— **源** = 发布树（Studio 自己的代码，控制面只读，`platformFs`），**落点** = 租户的 skillsRoot
 * （席位读的租户树，一律经 `unitFsFor(skillsRoot)` = 单例根 `skills`，接入端以自己的身份写；暂存与换位也在这个根里，rename 不跨根）。本模块因此不再 import node:fs。
 * `cpSync` 换成逐文件「读源 → 写落点 → 定模式」（缝上没有 copy / symlink）：源里的符号链接**不跟随、跳过并记日志**
 * —— 从前 cpSync 原样拷链接；跨机器之后链接指向的是控制面上的路径，拷过去只会是死链或越界指针（今天的 skills/ 里一个链接都没有）。
 * 1-5 review major 2（性能）：先在本机把源树清点成「目录表 + 文件表」（发布树是控制面自己的盘，本地读），落点一侧再成批发：
 * 目录按深度一层一层建（同层并发），文件有界并发（FS_PARALLEL）地写 + 定模式 —— 从前约 2300 次逐个串行的往返。全部 slug 合成一份清单成批写，
 * 失败按 slug 记账（某个 slug 失败后它剩下的条目不再发），不拖累别的 slug。
 */
import { join, relative, resolve, sep } from "node:path";
import { workMachineRemote } from "../agent-client/boot.js";
import { createLogger } from "../log.js";
import { FS_PARALLEL, isUnitFsAbsent, mapLimit, platformFs, unitFsFor, type UnitDirent, type UnitFs, type UnitStat } from "../units/fs.js";
import { UnitFsError } from "../units/fs-error.js";

const log = createLogger("skill-seed");

const MANIFEST = ".builtin-seed.json";
/** 暂存目录：`new/<slug>` = 写全了才换上的新树，`old/<slug>` = 换下来的旧树（随整个目录删）。`.` 前缀 ⇒ policy 扫描与源清点都跳过它。 */
const STAGING = ".seed-staging";
/** manifest 里的 slug 只认这个形状 —— 账本坏了/被改了也绝不会拼出越界路径去删。 */
const SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

export interface SeedResult {
  seeded: string[];
  removed: string[];
  skipped: "no_source" | "same_root" | "same_release" | null;
}

export interface SeedOptions {
  sourceRoot: string;
  skillsRoot: string;
  /** 发布产物的身份（studio.ts 传 build sha）：与净账上的相同 ⇒ 可整轮跳过。缺席 / null ⇒ 永不跳过。 */
  release?: string | null;
}

/** 与 policy.ts 的扫描同一口径：跳 ./_ 前缀，skill.json 必需（stat 跟随链接，与从前 statSync 同）。源 = 发布树（控制面）。 */
async function listSkillDirs(root: string): Promise<string[]> {
  const out: string[] = [];
  for (const e of await platformFs.readdir(root)) {
    const d = e.name;
    if (d.startsWith(".") || d.startsWith("_")) continue;
    try {
      if ((await platformFs.stat(join(root, d))).isDirectory() && (await platformFs.exists(join(root, d, "skill.json")))) out.push(d);
    } catch {
      /* 竞态消失 / 读不了：不进清单 */
    }
  }
  return out;
}

/** 公共 skill 包的模式（跨席位 uid 可读、保留执行位）：目录 0755，文件有执行位 0755、否则 0644 —— 播种与 Library 新建 / 导入同一条。 */
export function publicSkillMode(st: { isDirectory(): boolean; mode: number }): number {
  return st.isDirectory() || st.mode & 0o111 ? 0o755 : 0o644;
}

/**
 * 把一棵公共 skill 包整棵定成 `publicSkillMode`（Library 新建 / 导入之后；不用于单元私有根）。经这个根的文件缝一层一帧地走（同层有界并发）；
 * 链接不跟、不改（chmod 会落到链接指向的东西上 —— 公共包里本来没有链接，导入也拒）。
 */
export async function chmodTree(fs: UnitFs, root: string): Promise<void> {
  let level: Array<{ path: string; st: UnitStat }> = [{ path: root, st: await fs.lstat(root) }];
  while (level.length) {
    const next: typeof level = [];
    await mapLimit(level, FS_PARALLEL, async ({ path, st }) => {
      if (st.isSymbolicLink()) return;
      await fs.chmod(path, publicSkillMode(st));
      if (!st.isDirectory()) return;
      const listing = await fs.readdirStat(path);
      // 5-2 · 接入端按帧预算截断了这一层：剩下的条目定不了模式 ⇒ 抛（宁可整次失败，不静默留一半是旧模式）
      if (listing.truncated) throw new UnitFsError(`E2BIG: ${path} has too many entries to list in one reply; modes were not applied to all of them`, "E2BIG", path);
      for (const e of listing.entries) next.push({ path: join(path, e.name), st: e.stat });
    });
    level = next;
  }
}

/** 待镜像的树：目录（落点绝对路径）+ 文件（源 → 落点、模式），每条记着属于哪个 slug（失败按 slug 记账）。 */
interface CopyPlan {
  dirs: Array<{ slug: string; path: string }>;
  files: Array<{ slug: string; from: string; to: string; mode: number }>;
}

/**
 * 清点发布树里的一棵 skill（本机、控制面自己的盘）：源侧按 lstat 走，符号链接跳过（见文件头），设备 / FIFO 之类也跳过（cpSync 对它们
 * 同样不该拷）。文件模式按执行位 0755 / 0644（与从前 cpSync + chmodTree 的结果同形）。
 */
async function planTree(slug: string, from: string, to: string, plan: CopyPlan, skippedLinks: string[]): Promise<void> {
  const st = await platformFs.lstat(from);
  if (st.isSymbolicLink()) {
    skippedLinks.push(from);
    return;
  }
  if (st.isDirectory()) {
    plan.dirs.push({ slug, path: to });
    for (const e of await platformFs.readdir(from)) await planTree(slug, join(from, e.name), join(to, e.name), plan, skippedLinks);
    return;
  }
  if (!st.isFile()) return;
  plan.files.push({ slug, from, to, mode: publicSkillMode(st) });
}

/**
 * 按清单成批写进暂存区：目录 0755（按深度逐层建，同层并发 —— 父目录总先于子目录）、文件有界并发地「读源 → 写 → 显式 chmod」
 *（模式在写入时给、写完再定一次 —— 平台进程 umask 不可依赖，租户机实测 077）。一条失败只记进 `failed`（每个 slug 记第一条），
 * 那个 slug 剩下的条目跳过；别的 slug 照常写完。
 */
async function applyPlan(plan: CopyPlan, dst: UnitFs, failed: Map<string, unknown>): Promise<void> {
  const guarded = async (slug: string, op: () => Promise<void>): Promise<void> => {
    if (failed.has(slug)) return;
    try {
      await op();
    } catch (err) {
      if (!failed.has(slug)) failed.set(slug, err);
    }
  };
  const byDepth = new Map<number, CopyPlan["dirs"]>();
  for (const d of plan.dirs) {
    const depth = d.path.split(sep).length;
    const level = byDepth.get(depth);
    if (level) level.push(d);
    else byDepth.set(depth, [d]);
  }
  for (const depth of [...byDepth.keys()].sort((a, b) => a - b)) {
    await mapLimit(byDepth.get(depth)!, FS_PARALLEL, (d) =>
      guarded(d.slug, async () => {
        await dst.mkdir(d.path, { recursive: true });
        await dst.chmod(d.path, 0o755);
      }),
    );
  }
  await mapLimit(plan.files, FS_PARALLEL, (f) =>
    guarded(f.slug, async () => {
      await dst.writeFile(f.to, await platformFs.readFile(f.from), { mode: f.mode });
      await dst.chmod(f.to, f.mode);
    }),
  );
}

/**
 * 换位（这个 slug 的暂存树已写全）：原位的旧树（若有）rename 进 old/，暂存树 rename 到位。第二步失败 ⇒ 把旧树 rename 回来再抛
 *（放不回 ⇒ 留在 old/，由 `clearStaging` 放）。两步都是单发 rename：原位从不被删，只在两步之间空一下。
 */
async function swapIn(dst: UnitFs, skillsRoot: string, slug: string): Promise<void> {
  const live = join(skillsRoot, slug);
  const parked = join(skillsRoot, STAGING, "old", slug);
  let moved = false;
  try {
    await dst.rename(live, parked);
    moved = true;
  } catch (err) {
    if (!isUnitFsAbsent(err)) throw err; // 原位本来就没有（新加的 slug）
  }
  try {
    await dst.rename(join(skillsRoot, STAGING, "new", slug), live);
  } catch (err) {
    if (moved) await dst.rename(parked, live).catch(() => undefined);
    throw err;
  }
}

/**
 * 收暂存目录：old/ 里属于 `keep`（账上 / 产物里）的 slug、原位又空着 ⇒ 那是断在两次 rename 之间留下的唯一一份，rename 回原位；然后整个删掉。
 * 放不回 ⇒ 抛、不删（那份旧树是原位唯一的备份）。退役的 slug 不在 `keep` 里，随暂存删掉。
 */
async function clearStaging(dst: UnitFs, skillsRoot: string, keep: ReadonlySet<string>): Promise<void> {
  const oldDir = join(skillsRoot, STAGING, "old");
  let parked: UnitDirent[] = [];
  try {
    parked = await dst.readdir(oldDir);
  } catch (err) {
    if (!isUnitFsAbsent(err)) throw err;
  }
  await mapLimit(
    parked.filter((e) => SLUG_RE.test(e.name) && keep.has(e.name)),
    FS_PARALLEL,
    async (e) => {
      const live = join(skillsRoot, e.name);
      if (!(await dst.exists(live))) await dst.rename(join(oldDir, e.name), live);
    },
  );
  await dst.rm(join(skillsRoot, STAGING), { recursive: true, force: true });
}

interface Manifest {
  slugs: string[];
  release: string | null;
}

/** 上一轮的账（第一次 / 坏账 ⇒ 空账：绝不因此去删任何目录）。读不到但不是「不存在」（链路超时 …）⇒ 抛：空账会让脏账丢掉上一轮的 slug。 */
async function readManifest(dst: UnitFs, skillsRoot: string): Promise<Manifest> {
  const empty: Manifest = { slugs: [], release: null };
  let text: string;
  try {
    text = await dst.readFile(join(skillsRoot, MANIFEST), "utf-8");
  } catch (err) {
    if (isUnitFsAbsent(err)) return empty;
    throw err;
  }
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    return empty;
  }
  const o = (j && typeof j === "object" ? j : {}) as { slugs?: unknown; release?: unknown };
  return {
    slugs: Array.isArray(o.slugs) ? o.slugs.filter((s): s is string => typeof s === "string" && SLUG_RE.test(s)) : [],
    release: typeof o.release === "string" && o.release ? o.release : null,
  };
}

async function writeManifest(dst: UnitFs, skillsRoot: string, m: Manifest): Promise<void> {
  await dst.writeFile(join(skillsRoot, MANIFEST), `${JSON.stringify({ version: 2, release: m.release, slugs: m.slugs, updatedAt: new Date().toISOString() }, null, 2)}\n`);
}

function sameSlugs(a: readonly string[], b: readonly string[]): boolean {
  const sa = new Set(a);
  const sb = new Set(b);
  return sa.size === sb.size && [...sa].every((s) => sb.has(s));
}

/** 播种落点（`skills` 根）与 Studio 在不在同一台机器：按配置判（3-1，boot.ts `workMachineRemote`：这个 Space 的工作机是不是 `local`），不看此刻的链路。 */
function seedTargetOnThisMachine(): boolean {
  return !workMachineRemote();
}

/** 同一 skills 根的播种串行（键 = 解析后的根）：开机那一轮与链路重连那一轮共用暂存目录与账本，交错会互相删掉对方的暂存树。 */
const seedChains = new Map<string, Promise<void>>();

export async function seedBuiltinSkills(opts: SeedOptions): Promise<SeedResult> {
  const key = resolve(opts.skillsRoot);
  const run = (seedChains.get(key) ?? Promise.resolve()).then(() => seedOnce(opts));
  const settled = run.then(
    () => undefined,
    () => undefined,
  );
  seedChains.set(key, settled);
  try {
    return await run;
  } finally {
    if (seedChains.get(key) === settled) seedChains.delete(key);
  }
}

async function seedOnce(opts: SeedOptions): Promise<SeedResult> {
  const { sourceRoot, skillsRoot } = opts;
  const release = opts.release?.trim() || null;
  // same-root no-op（先按字面比，一个字节都不碰）：母舰 / 开发树的 skillsRoot 就是仓根 skills/ 本身 —— 那条路径同时是租户树（单例根
  // `skills`），platformFs 碰它会被 assertPlatformPath 拒；字面相等就是同一目录，不必再问盘
  const lexicalSame = relative(resolve(sourceRoot), resolve(skillsRoot)) === "";
  if (lexicalSame) return { seeded: [], removed: [], skipped: "same_root" };
  const dst = unitFsFor(skillsRoot);
  if (!(await platformFs.exists(sourceRoot).catch(() => false))) return { seeded: [], removed: [], skipped: "no_source" };
  await dst.mkdir(skillsRoot, { recursive: true });
  // same-root 的第二道：两边经链接指到同一处（realpath 相等）。2-7 定了播种源的位置：**Studio 发布树里的 skills/**（接入端包不带 skills，
  // 落点经 fs 通道写进工作机的 `skills` 根）。所以「realpath 字符串相等」只在落点与 Studio 同一台机器时才意味着同一目录 —— 远程工作机上
  // 落点的 realpath 是接入端回的相对路径接回 Studio 视角的根，布局碰巧相同就会被误判成同一处、一次都不播。远程 ⇒ 这一道不做。
  if (seedTargetOnThisMachine()) {
    if ((await platformFs.realpath(sourceRoot)) === (await dst.realpath(skillsRoot))) return { seeded: [], removed: [], skipped: "same_root" };
  }
  // 2026-09-26 · 播种根自己也要是公共可读的 755：租户机上它是租户根的顶层条目，root 助手 layout ensure 已把它列进已知布局
  //（切换时曾被当成表外条目收成 750 ⇒ 单元席位读不到任何 SKILL.md / cli.mjs）；这里每次启动再对齐一遍，属主不是平台时改不动就算
  try {
    await dst.chmod(skillsRoot, 0o755);
  } catch {
    /* 非属主（母舰上某些夹具）：由 root 助手负责 */
  }
  const staging = join(skillsRoot, STAGING);
  const prev = await readManifest(dst, skillsRoot);
  // 清点发布树（本机盘，每轮都做、不碰落点）：读不了的 slug 记进 failed（这一轮不换它）；slug 根本身是链接的不播（见文件头），从清单里去掉
  const failed = new Map<string, unknown>();
  const skippedLinks: string[] = [];
  const plan: CopyPlan = { dirs: [], files: [] };
  const listed = await listSkillDirs(sourceRoot);
  for (const slug of listed) {
    try {
      await planTree(slug, join(sourceRoot, slug), join(staging, "new", slug), plan, skippedLinks);
    } catch (err) {
      failed.set(slug, err);
    }
  }
  const slugs = listed.filter((slug) => !skippedLinks.includes(join(sourceRoot, slug)));
  const ledger = [...new Set([...prev.slugs, ...slugs])];
  // 开头清暂存（上一轮没走完）：断在两次 rename 之间的 slug 先放回原位
  if (await dst.exists(staging)) await clearStaging(dst, skillsRoot, new Set(ledger));
  if (release && prev.release === release && sameSlugs(prev.slugs, slugs)) {
    const present = await mapLimit(slugs, FS_PARALLEL, (slug) => dst.exists(join(skillsRoot, slug)));
    if (present.every(Boolean)) return { seeded: [], removed: [], skipped: "same_release" };
  }
  // 脏账：从这里起原位可能新旧混着，账上的 release 必须先作废；slug 记并集 —— 这一轮要放上去的也是自己的
  await writeManifest(dst, skillsRoot, { release: null, slugs: ledger });
  await dst.mkdir(join(staging, "new"), { recursive: true });
  await dst.mkdir(join(staging, "old"), { recursive: true });
  await applyPlan(plan, dst, failed);
  if (skippedLinks.length > 0) log.warn("builtin skills seeding skipped symbolic links in the release tree", { count: skippedLinks.length, first: skippedLinks.slice(0, 5) });
  await mapLimit(
    slugs.filter((slug) => !failed.has(slug)),
    FS_PARALLEL,
    async (slug) => {
      try {
        await swapIn(dst, skillsRoot, slug);
      } catch (err) {
        failed.set(slug, err);
      }
    },
  );
  if (failed.size > 0) {
    // 失败的 slug 原位仍是旧树（或放回旧树）；能收就收暂存，收不了留给下一轮开头
    await clearStaging(dst, skillsRoot, new Set(ledger)).catch((err: unknown) => log.warn("builtin skills staging cleanup failed — retried on the next run", { root: staging, err: err instanceof Error ? err.message : String(err) }));
    const [slug, err] = [...failed][0]!;
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`${failed.size} of ${slugs.length} builtin skills kept their previous tree (${[...failed.keys()].slice(0, 5).join(", ")}); first failure ${slug}: ${reason}`, { cause: err });
  }
  // 退役：产物里没了的已播种 slug 一次 rename 挪进 old/，深删随暂存
  const current = new Set(slugs);
  const stale = prev.slugs.filter((slug) => !current.has(slug));
  const present = await mapLimit(stale, FS_PARALLEL, (slug) => dst.exists(join(skillsRoot, slug)));
  const removed = stale.filter((_, i) => present[i]);
  await mapLimit(removed, FS_PARALLEL, (slug) => dst.rename(join(skillsRoot, slug), join(staging, "old", slug)));
  await writeManifest(dst, skillsRoot, { release, slugs });
  try {
    await dst.rm(staging, { recursive: true, force: true });
  } catch (err) {
    log.warn("builtin skills staging cleanup failed — retried on the next run", { root: staging, err: err instanceof Error ? err.message : String(err) });
  }
  return { seeded: slugs, removed, skipped: null };
}

// ── 有界重试（库的两处共用：studio.ts 的播种重试、policy.ts 的公共面重扫）──────────────────────────────────────
// 工作机 fs 链路慢到单次 op 30 s 超时的 Space 上，失败一次就等下一次链路重连 / 重启太久：失败之后自己按退避再来，成功即停。

/** 定时器缝：冒烟注入假时钟，不真等。 */
export interface RetryTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

/** 真定时器，一律 unref：重试不吊住进程退出（策略服务没有收摊路径，播种重试也不该挡关停）。 */
export const unrefTimers: RetryTimers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms).unref(),
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

/** 连续第 `failures` 次失败之后等多久：30 s、60 s、120 s，之后每 5 分钟。 */
export function retryBackoffMs(failures: number): number {
  return failures <= 1 ? 30_000 : failures === 2 ? 60_000 : failures === 3 ? 120_000 : 300_000;
}

/** 一次链路起来之后，播种最多试几次（含第 1 次）；链路再起来从头数。 */
export const SEED_MAX_ATTEMPTS = 6;

/**
 * 失败后的有界重试，**同一时刻最多一个定时器**。一轮 = `restart()` 到下一次 `restart()`：`failed(token, run)` 记一次失败、按退避排下一次
 *（返回等待毫秒）—— 已有定时器在等 ⇒ 不另排、不加计数（返回它的等待）；到 `maxAttempts` ⇒ 不排、返回 null；令牌不是这一轮的（上一轮还在跑的
 * 尝试回来了）⇒ 什么都不做。`succeeded(token)` = 扫成 / 播成：撤定时器、计数清零。
 */
export class BoundedRetry {
  private timer: unknown = null;
  private pendingMs: number | null = null;
  private failures = 0;
  private round = 0;

  constructor(private readonly opts: { maxAttempts?: number; timers?: RetryTimers } = {}) {}

  private get timers(): RetryTimers {
    return this.opts.timers ?? unrefTimers;
  }

  /** 这一轮的令牌（不开新一轮）。 */
  get token(): number {
    return this.round;
  }

  /** 有定时器在等。 */
  get pending(): boolean {
    return this.timer !== null;
  }

  private cancel(): void {
    if (this.timer !== null) this.timers.clearTimeout(this.timer);
    this.timer = null;
    this.pendingMs = null;
  }

  /** 开新一轮（链路重连）：撤掉在等的定时器、计数清零；返回新令牌。 */
  restart(): number {
    this.cancel();
    this.failures = 0;
    this.round += 1;
    return this.round;
  }

  succeeded(token: number): void {
    if (token !== this.round) return;
    this.cancel();
    this.failures = 0;
  }

  failed(token: number, run: () => void): number | null {
    if (token !== this.round) return null;
    if (this.timer !== null) return this.pendingMs;
    this.failures += 1;
    if (this.opts.maxAttempts !== undefined && this.failures >= this.opts.maxAttempts) return null;
    const ms = retryBackoffMs(this.failures);
    this.pendingMs = ms;
    this.timer = this.timers.setTimeout(() => {
      this.timer = null;
      this.pendingMs = null;
      run();
    }, ms);
    return ms;
  }
}
