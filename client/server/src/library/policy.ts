/**
 * T165 · Library 三档策略层 ——「生效集合 = 目录扫描 ∩ 主管理员档位 ∩ 租户勾选」的
 * **全仓唯一实现**（rubric R3）。
 *
 * 三档语义（Skills 与 MCP 同一套）：
 *   - required（必须）：系统作业依赖，强制引入。租户面板锁定勾选，服务端入口就拒任何
 *     关闭写入（`setTenantEnabled`），不只 UI disabled。
 *   - allowed（允许）：默认打勾；租户可取消，取消即从生效集合剔除 —— 下一次席位 spawn
 *     的注入 / `--mcp-config` 里就没有它。
 *   - hidden（不公开）：不进租户面板、不进生效集合；主管理员（owner）可手动开放。
 *
 * 口径纪律：
 *   - 档位与勾选**只存 SQLite**（store 由 db.ts 提供），**绝不写回 skill.json / skills/ 目录**
 *     —— 那是 git 内容，宿主自更新会覆盖，写回去的策略会静默回滚（rubric 基线 6）。
 *   - prompt/config 注入（chat/staff/engine 三席）、两个面板 API、健康检查期望，**全部**
 *     从这里的 `effectiveSkills` / `effectiveMcp` 取成员资格；消费点只许在输出之上做
 *     展示加工（scope 裁剪、排序、来源标签），不许自己再拼一遍交集。
 *   - 旧 `STUDIO_HOST_BLACKLIST` 与 restrict_to 非 Studio 域的判断被吸收进「不进面板」
 *     （notApplicable）：宿主没有对应管道的条目不属于三档，任何面板与生效集合都看不见它。
 *
 * 自定义条目（Ethan 拍板：允许带可执行脚本 —— 租户机独占，等价于给自己的机器加进程）：
 *   - 存 repo 工作区**之外**的自定义根（自更新不清）：租户机落租户根（数据卷）
 *     `<tenantRoot>/library-custom/{skills,mcp}`（2026-09-10 起；席位写到哪见下面 W7 段；母舰/开发态仍落
 *     dataDir 的 skills-custom/ 与 mcp-custom/，见 `libraryCustomRoots`）。
 *   - 搬家前的旧根**继续扫描**（`legacy*`），已装过的条目不因换落点而消失；
 *     新建只落新根，Library 面板改 / 删旧根里的条目时就地写旧根（见 `LibraryRoots`）。多根扫描合并：内置 > 新自定义根 > 旧自定义根，slug 冲突时靠前者胜出。
 *
 * W7（2026-09-25 决议 41 ②）· 租户 uid 隔离开着时公共根 `library-custom/{skills,mcp}` 归 genkiai-svc 755 / 644、**只有 Studio
 * 写**（Library 面板）；席位自己装的东西落各自的**私有根** `library-custom/{skills,mcp}/units/<单元>`（0700 归单元）。
 * 私有根 Studio 读不了，只经 `roots.fsFor`（= unitFsFor，以该单元身份的助手）在席位 spawn 前 `primeUnit(unit)` 一步扫进
 * 按单元的缓存；之后同步的 `effectiveSkills(root, unit)` / `effectiveMcp(opts, unit)` 从缓存合并。合并序 内置 > 公共 > 私有
 * （同 slug 私有让位）；私有条目 `source: "private"`、恒生效、不进管理面层级 / 租户勾选（那是 Space 级的公共目录）；
 * Library 面板（不带 unit）只列公共。没有 unit（开关关 / 主项目 / 没有 tenantRoot）⇒ 与从前逐字节相同。
 *
 * 拆分 1-7 · 公共面（内置 skills 根、自定义根、搬家前的旧根）同样是席位读的租户树 ⇒ 本模块**不再 import node:fs**，扫描一律
 * 经 `fsFor(root)`（缺省 `unitFsFor`；今天这些根没有路由 ⇒ 平台直碰，行为不变），因此是 async 的，结果进缓存：
 *   - `refreshPublic(skillsRoot?)`：启动时装一次（studio.ts，播种之后）、自定义条目写入之后（写完再扫，面板立刻看得见）；
 *   - `primePublic(skillsRoot?)`：席位 spawn 前（engine/mcp-config.ts `primeSeatLibrary`）与 Library 面板读之前 await ——
 *     自定义 MCP 每次现扫（从前 `rawCustomMcp` 不缓存、每次建流都扫：席位在会话里刚装的 MCP 下一次 spawn 就要在），
 *     skills 按 TTL（与从前同：`SCAN_TTL_MS` 内不重扫）；
 *   - 同步的 `skillEntries` / `effectiveSkills` / `mcpEntries` / `effectiveMcp` 读缓存；缓存过期 / 缺席 ⇒ 后台补扫一趟
 *     （stale-while-revalidate，与 ws-hub `phaseOf` 同一手法），本次照旧返回手上那份；
 *   - skills / MCP 的根没扫成（根读不了 / 链路超时）⇒ 这个根沿用上一次的条目、时间戳不刷新（下一次取用照样重扫），绝不换成空表；
 *     并按 30 s / 60 s / 120 s、之后每 5 分钟自己再扫（一格一个定时器，扫成即停）—— 慢链路上不必等链路重连或重启才恢复。
 *   - 重扫扫出的条目与缓存里的不一样（比内容键，与顺序无关）⇒ bump 修订号：链路恢复后补回的条目让活着的席位进程下一轮换新；没变化不 bump。
 * 冲突判定（建自定义条目）不信缓存：现扫一遍再判 —— 缓存可能落后 TTL，拿它判会放过刚被手放进来的同名目录。现扫没扫成 / 某个根问不动 ⇒
 * 拒收（`root_unreadable`），不拿上一次的清单判「没占用」；落点一律独占创建（skill 目录非递归 mkdir、MCP 定义文件独占写：已有 ⇒ 冲突，绝不覆盖）。
 */
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { createLogger } from "../log.js";
import { unitFsFor, type UnitFs } from "../units/fs.js";
import { BoundedRetry, chmodTree, type RetryTimers } from "./seed.js";
import { checkImportDeadline, downloadSkillSource, emptySkillImportStages, parseSkillSource, prepareSkillPackage, sanitizeSkillDescription, sanitizeSkillName, SKILL_IMPORT_BUDGET_MS, SkillImportError, type SkillImportStages, type SkillSource } from "./skill-import.js";

const log = createLogger("library");

export type LibraryKind = "skill" | "mcp";
export type LibraryTier = "required" | "allowed" | "hidden";
/** 内置 MCP 的在场 / 生效判据（面板是全实例一份）：matlab 配齐才在目录里；elevenlabs 永远在目录里、本 Space 配了 key 才生效
 *  （elevenlabs-key.ts）。http.ts 的面板 ctx 与 engine/mcp-config.ts 的注入都按同一份口径填。 */
export type McpCtx = { matlabConfigured: boolean; elevenlabsConfigured: boolean };
export type LibraryCtx = { skillsRoot: string } & McpCtx;
/** 来源标识：system = 系统作业依赖的内置项；platform = 其余内置项；custom = 租户自定义。 */
/** `private` = W7 单元私有根里的条目（只对那一个单元可见、恒生效）。 */
export type LibrarySource = "system" | "platform" | "custom" | "private";

export interface PolicyRow {
  kind: string;
  slug: string;
  tier: string | null;
  enabled: number | null;
}

/** 策略状态的持久层（生产 = db.ts 的 library_policy 表；探针/冒烟可用内存实现）。 */
export interface LibraryPolicyStore {
  all(): PolicyRow[];
  set(kind: string, slug: string, patch: { tier?: string | null; enabled?: boolean | null }): void;
}

export interface SkillEntry {
  kind: "skill";
  slug: string;
  /** 该条目所在的扫描根（内置 skillsRoot 或自定义根）—— 文档路径按它拼。 */
  root: string;
  name: string;
  description: string;
  hasSkillMd: boolean;
  restrictTo: string[];
  source: LibrarySource;
  tier: LibraryTier;
  /** 租户勾选（required 恒 true）。 */
  enabled: boolean;
  /** 在生效集合内（= 档位 ∩ 租户勾选 的结论位，T170 起三档是唯一权威）。 */
  effective: boolean;
}

export interface McpCustomDef {
  command: string;
  args: string[];
  env?: Record<string, string>;
  description?: string;
}

export interface McpEntry {
  kind: "mcp";
  slug: string;
  name: string;
  description: string;
  source: LibrarySource;
  tier: LibraryTier;
  enabled: boolean;
  effective: boolean;
  /** 自定义条目的 server 定义（内置条目的定义在 mcp-config.ts，那里只按成员资格取用）。 */
  custom?: McpCustomDef;
}

export type LibraryEntry = SkillEntry | McpEntry;

/** 租户面一条条目的详情（Library 面板点行打开的编辑面，`GET /api/library/<kind>/entries/<slug>`）。 */
export interface LibraryEntryDetail {
  /** 自定义条目 ⇒ true（可改、可删）；内置 ⇒ false（只读）。 */
  editable: boolean;
  name: string;
  description: string;
  /** skill：SKILL.md 正文。没有 SKILL.md ⇒ null；超过 `SKILL_MD_EDIT_MAX` ⇒ null 且 `workflowTooLarge`（编辑面不改正文）。 */
  workflow?: string | null;
  workflowTooLarge?: boolean;
  /** 自定义 MCP 的定义。env 只给键名：值可能是凭据，不离开服务端（改的时候用 `keepEnv` 保留原值）。 */
  command?: string;
  args?: string[];
  envKeys?: string[];
}

/** 编辑面读回 SKILL.md 的上限：再大的正文（导入包）只改 name / description，正文原样不动。 */
const SKILL_MD_EDIT_MAX = 512 * 1024;

// ── 默认档位表（rubric 基线 7，冻结）────────────────────────────────────────────
/** 系统作业 skills：引擎系统作业轮（review/bugfind/…）依赖，必须档。 */
// T236 · project-mode 已删除（Studio 在 engine/prompts.ts 持有移植版）；2026-10-25 grader 随 grade 相位退役，系统作业只剩四件。
const SKILL_REQUIRED_DEFAULT = new Set(["review", "bugfinder", "file-main-anomaly", "sim-debug"]);
/** API 凭据类：租户机默认没有对应凭据，默认不公开；主管理员可手动开放。 */
const SKILL_HIDDEN_DEFAULT = new Set(["alpha-vantage", "ark-trades", "crypto-holdings", "polymarket", "news", "grok-search", "github"]);
/** 宿主不适用（旧接入管道投递类）：不属于三档，不进任何面板 —— 吸收旧 STUDIO_HOST_BLACKLIST。
 *  T236 · 名单里的两条（discuss-push / schedule-reminder）已随外部平台接入删除，集合暂空；日后再有只靠别的宿主触发的 skill 往这里点名。 */
const SKILL_NOT_APPLICABLE = new Set<string>([]);
/** 内置/保留 MCP slug：自定义不得占用（genkiai-staff 是 staff 席变体追加的系统 server）。 */
const MCP_RESERVED = new Set(["genkiai-ask-user", "matlab", "genkiai-staff", "elevenlabs"]);
/**
 * 自定义 MCP 新建 / 编辑时拒收的前缀：`genkiai-` 归 Studio 自己的 server（engine/mcp-config.ts 构造）。宿主待遇（Studio 的 env、
 * `trust`、只读席位放行）只按构造处给的名单发（`hostMcpServerNames`），不按前缀；这里拒收是免得清单里出现看着像系统 server 的条目。
 * 已经存着的这种条目照常加载，只是从来拿不到宿主待遇。
 */
const MCP_RESERVED_PREFIX = "genkiai-";
const RESERVED_PREFIX_ERROR = { error: `Slugs starting with "${MCP_RESERVED_PREFIX}" are reserved for Studio's own MCP servers`, code: "reserved_slug" } as const;

const SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** restrict_to 指向 Studio 之外（旧频道域）的条目：宿主不适用，不进面板。 */
function studioApplicable(restrictTo: string[]): boolean {
  return restrictTo.length === 0 || restrictTo.includes("main") || restrictTo.includes("project");
}

function defaultSkillTier(slug: string, source: LibrarySource): LibraryTier {
  if (source === "custom") return "allowed";
  if (SKILL_REQUIRED_DEFAULT.has(slug)) return "required";
  if (SKILL_HIDDEN_DEFAULT.has(slug)) return "hidden";
  return "allowed";
}

function defaultMcpTier(slug: string, source: LibrarySource): LibraryTier {
  if (source === "custom") return "allowed";
  return slug === "genkiai-ask-user" ? "required" : "allowed";
}

interface SkillJson {
  name?: string;
  description?: string;
  restrict_to?: string[];
}

interface RawSkill {
  slug: string;
  root: string;
  name: string;
  description: string;
  hasSkillMd: boolean;
  restrictTo: string[];
  source: "builtin" | "custom" | "private";
}

/** 解析好的 skill.json → 条目（同步 / 助手两条扫描路共用的唯一成形处；parse 留在各自的读盘现场，library-policy R4 的
 *  「读 skill.json 的 parse 现场」静态扫描认的是 `JSON.parse(<读 skill.json 的表达式>) as SkillJson` 这一形态）。 */
function skillFromMeta(root: string, dir: string, meta: SkillJson, hasSkillMd: boolean, source: RawSkill["source"]): RawSkill {
  return {
    slug: dir,
    root,
    // name 与 description 都进席位系统提示清单：单行化、去控制符、封顶，防多行 / bidi 注入（导入 + 内置同一道）。
    // R6-C4 · description 从前只 `.split("\n")[0].slice(0,160)`，漏了 CR / U+2028-2029 / bidi 控制符 —— 这里是所有 skill
    // 成形的唯一读口，补成与 name 同一道净化（`sanitizeSkillDescription`，封顶 160），也兜住非字符串 meta.description。
    name: sanitizeSkillName(meta.name) || dir,
    description: sanitizeSkillDescription(meta.description),
    hasSkillMd,
    restrictTo: Array.isArray(meta.restrict_to) ? meta.restrict_to.filter((x): x is string => typeof x === "string") : [],
    source,
  };
}

/** 链路级失败（接入端不回 / 连不上）：这一趟扫描的结果不可信，不是「这一条坏了」。 */
function isLinkFailure(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === "ETIMEDOUT" || code === "EUNREACHABLE";
}

/** 单根扫描（内置与自定义同一套语义：skill.json 必需、单条坏不拖累全表）。拆分 1-7：经该根的身份读（`fs` = fsFor(root)）。
 *  根不存在 = 空表；根读不了、或某一条撞上链路级失败 ⇒ 抛（调用方沿用这个根上一次的结果，见 `scanSkillsRoot`）—— 慢链路上一次超时
 *  曾把 Skills 面板与席位清单整个换成空表。 */
async function scanPublicSkills(fs: UnitFs, root: string, source: "builtin" | "custom"): Promise<RawSkill[]> {
  const entries: RawSkill[] = [];
  if (!(await fs.exists(root))) return entries;
  for (const d of await fs.readdir(root)) {
    const dir = d.name;
    if (dir.startsWith(".") || dir.startsWith("_")) continue;
    try {
      const metaPath = join(root, dir, "skill.json");
      const meta = JSON.parse(await fs.readFile(metaPath, "utf-8")) as SkillJson;
      const hasSkillMd = await fs.exists(join(root, dir, "SKILL.md")).catch((err: unknown) => {
        if (isLinkFailure(err)) throw err;
        return false;
      });
      entries.push(skillFromMeta(root, dir, meta, hasSkillMd, source));
    } catch (err) {
      if (isLinkFailure(err)) throw err;
      /* 缺 skill.json（含根下的普通文件）/ 单个 skill.json 坏了：不拖累全表 */
    }
  }
  return entries;
}

/** MCP 定义文件正文 → 定义（公共 / 私有共用）；不是可用定义 ⇒ null。`env` 只收字符串对：它会原样进 `--mcp-config`。 */
function mcpDefFrom(text: string): McpCustomDef | null {
  const def = JSON.parse(text) as McpCustomDef;
  if (typeof def.command !== "string" || !def.command.trim()) return null;
  const env =
    def.env && typeof def.env === "object"
      ? Object.fromEntries(Object.entries(def.env).filter(([k, v]) => typeof k === "string" && typeof v === "string"))
      : undefined;
  return {
    command: def.command,
    args: Array.isArray(def.args) ? def.args.map(String) : [],
    ...(env && Object.keys(env).length > 0 ? { env } : {}),
    ...(typeof def.description === "string" ? { description: def.description } : {}),
  };
}

/** W7 · 私有 skills 根：经该单元身份的助手扫（目录 0700 归单元，平台自己读不了）。存在性 / 权限错误抛给调用方（primeUnit 兜）。
 *  slug 按 SLUG_RE 收口：私有条目的名字会进提示词与 --mcp-config 的键。 */
async function scanPrivateSkills(fs: UnitFs, root: string): Promise<RawSkill[]> {
  const entries: RawSkill[] = [];
  if (!(await fs.exists(root))) return entries;
  for (const d of await fs.readdir(root)) {
    const dir = d.name;
    if (dir.startsWith(".") || dir.startsWith("_") || !SLUG_RE.test(dir)) continue;
    try {
      const metaPath = join(root, dir, "skill.json");
      const meta = JSON.parse(await fs.readFile(metaPath, "utf-8")) as SkillJson;
      entries.push(skillFromMeta(root, dir, meta, await fs.exists(join(root, dir, "SKILL.md")), "private"));
    } catch {
      /* 缺 skill.json / 坏 JSON：单条不拖累全表 */
    }
  }
  return entries;
}

async function scanPrivateMcp(fs: UnitFs, root: string): Promise<Array<{ slug: string; def: McpCustomDef }>> {
  const out: Array<{ slug: string; def: McpCustomDef }> = [];
  if (!(await fs.exists(root))) return out;
  for (const d of await fs.readdir(root)) {
    if (!d.name.endsWith(".json")) continue;
    const slug = d.name.slice(0, -5);
    if (!SLUG_RE.test(slug) || MCP_RESERVED.has(slug)) continue;
    try {
      const def = mcpDefFrom(await fs.readFile(join(root, d.name), "utf-8"));
      if (def) out.push({ slug, def });
    } catch {
      /* 单条坏不拖累全表 */
    }
  }
  return out;
}

/** 公共 MCP 单根扫描（自定义新根 / 旧根）：`*.json` 一条一个 server；slug 收口、保留名挡掉；单条坏不拖累全表。
 *  根不存在 = 空表；根读不了、或某一条撞上链路级失败 ⇒ 抛（调用方沿用这个根上一次的结果，见 `scanCustomMcp`）。 */
async function scanPublicMcp(fs: UnitFs, root: string): Promise<McpRow[]> {
  const out: McpRow[] = [];
  if (!(await fs.exists(root))) return out;
  for (const d of await fs.readdir(root)) {
    if (!d.name.endsWith(".json")) continue;
    const slug = d.name.slice(0, -5);
    if (!SLUG_RE.test(slug) || MCP_RESERVED.has(slug)) continue;
    try {
      const def = mcpDefFrom(await fs.readFile(join(root, d.name), "utf-8"));
      if (def) out.push({ slug, def });
    } catch (err) {
      if (isLinkFailure(err)) throw err;
      /* 单条坏不拖累全表 */
    }
  }
  return out;
}

type McpRow = { slug: string; def: McpCustomDef };

/** 冲突判定要读的根此刻读不了（链路超时 / 不可达）：拒收，不拿上一次的清单去判「没占用」。 */
const ROOT_UNREADABLE = { error: "The custom library root could not be read right now (the work machine did not answer); try again", code: "root_unreadable" } as const;

const SCAN_TTL_MS = 30_000;

/** W7 · 某个单元私有根的一次扫描结果（按单元缓存，TTL = SCAN_TTL_MS；`fingerprint` 进流指纹）。 */
interface UnitLibrary {
  at: number;
  rev: number;
  skills: RawSkill[];
  mcp: Array<{ slug: string; def: McpCustomDef }>;
  fingerprint: string;
}

/** 公共面一格缓存的内容键（逐条序列化后排序：与扫描顺序无关）。重扫扫出的条目真变了才 bump 修订号 —— 链路恢复后的重扫补回条目要让活着的
 *  席位进程下一轮换新（--mcp-config / skills 清单），TTL 到点的例行重扫没变化就不许回收它们。 */
function scanContentKey(rows: ReadonlyArray<RawSkill | McpRow>): string {
  return createHash("sha256").update(rows.map((r) => JSON.stringify(r)).sort().join("\n")).digest("hex");
}

function fingerprintOf(skills: RawSkill[], mcp: Array<{ slug: string; def: McpCustomDef }>): string {
  const body = JSON.stringify({
    skills: skills.map((s) => [s.slug, s.name, s.description, s.hasSkillMd, s.restrictTo]),
    mcp: mcp.map((m) => [m.slug, m.def]),
  });
  return createHash("sha256").update(body).digest("hex").slice(0, 16);
}

/**
 * 自定义条目的根。`legacy*` = 2026-09-10 搬家前的旧根（dataDir 下）：照旧扫描，**新建只落新根** ——
 * 已经装过的条目不能因为换了落点就凭空消失；新根同 slug 时新根胜出。Library 面板改 / 删旧根里的条目时就地写旧根
 * （改的是列表里显示的那一份；删除两根同 slug 一起删，只删一边会在下次扫描时冒回来）。
 *
 * 这两位必须活在**类型**里而不是只靠 `libraryCustomRoots()` 的返回值在运行时捎带 ——
 * 否则任何一个用字面量调 `initLibraryPolicy` 的新调用方（含冒烟）都会静默丢掉它们，
 * 而丢掉的后果正是"旧条目消失"这条本来要防的事。
 */
export type LibraryRoots = {
  customSkillsRoot: string | null;
  customMcpRoot: string | null;
  legacySkillsRoot?: string | null;
  legacyMcpRoot?: string | null;
  /** W7（决议 41 ②）· 私有根的父目录 `library-custom/{skills,mcp}/units`（下一级 = 单元名，各 0700 归单元；root 0711 让
   *  平台 existsSync 得到）。没有 tenantRoot ⇒ 缺席 = 私有面整体关闭。 */
  privateSkillsUnitsRoot?: string | null;
  privateMcpUnitsRoot?: string | null;
  /** 读私有根用的文件缝（studio.ts 传 `unitFsFor`：按绝对路径路由到该单元身份的助手）；缺席 ⇒ 私有面整体关闭。 */
  fsFor?: (absPath: string) => UnitFs;
};

export class LibraryPolicyService {
  private rev = 1;
  /** 拆分 1-7 · 公共 skills 扫描缓存（按内置根分格；只有 refreshSkills 写，同步取用的读它）。 */
  private skillsScan = new Map<string, { at: number; entries: RawSkill[] }>();
  /** 拆分 1-7 · 公共 MCP 扫描缓存（自定义新根 + 旧根合并后的结果）。 */
  private mcpScan: { at: number; entries: McpRow[] } | null = null;
  /** 同一格同一时刻只扫一趟（后台补扫与 await 的 prime 撞在一起时共用那一趟）。 */
  private inflight = new Map<string, Promise<void>>();
  /** W7 · 按单元的私有根缓存（只有 `primeUnit` 写；同步取用的一律读最近一次扫描的结果，不等、不扫）。 */
  private unitCache = new Map<string, UnitLibrary>();
  /** 自定义 MCP 每个根上一次扫成的结果（合并前）：某个根没扫成时沿用它。 */
  private mcpByRoot = new Map<string, McpRow[]>();
  /** 扫描失败后的有界重扫，一格一个定时器（`s:<内置根>` / `m`）：30 s、60 s、120 s，之后每 5 分钟，扫成即停。 */
  private rescans = new Map<string, BoundedRetry>();

  constructor(
    private store: LibraryPolicyStore,
    private roots: LibraryRoots,
    /** 重扫的定时器缝（冒烟注入假时钟）；缺省真定时器（unref —— 本服务没有收摊路径）。 */
    private opts: { timers?: RetryTimers } = {},
  ) {}

  /** 一格扫完：扫成 ⇒ 撤掉这格的重扫；没扫成 ⇒ 按退避排一次重扫（已在等就不另排）。不靠下一次链路重连 / 重启来恢复。 */
  private rescanAfter(key: string, ok: boolean, rescan: () => Promise<void>): void {
    let retry = this.rescans.get(key);
    if (ok) {
      retry?.succeeded(retry.token);
      return;
    }
    if (!retry) {
      retry = new BoundedRetry({ timers: this.opts.timers });
      this.rescans.set(key, retry);
    }
    retry.failed(retry.token, () => void rescan().catch(() => undefined));
  }

  /** 策略修订号：mcp-config 的写盘缓存 / staff 流 fingerprint 拿它当失效键。 */
  revision(): number {
    return this.rev;
  }

  /** 档位 / 勾选只存 SQLite、每次读时现叠加 ⇒ bump 不必丢扫描缓存（盘上内容没变）；自定义条目写入另行 await 重扫。 */
  private bump(): void {
    this.rev += 1;
  }

  /** 内置 MCP 的 Space 级配置变了（elevenlabs 的 key set / clear）：生效集合与 mcp-config 内容随之变，修订号要动 ——
   *  引擎席 / 对话席 / Assistant 席的复用键都带 `revision()`，正在跑的会话下一轮重起、拿到新 config（不动修订号 ⇒ 持久会话继续用旧 config，
   *  「下一轮工具即出现」就是假话；review @ 17cbe52a #2）。 */
  noteBuiltinMcpChanged(): void {
    this.bump();
  }

  /** 建自定义条目的「判冲突 → 落盘」一段串行：两步之间隔着经接入端的 await，两个同 slug 的并发请求会都判「没占用」、后写的静默盖掉先写的
   *（外审 P2）。公共自定义根只有这个 Studio 写（uid 隔离开着时席位写各自单元的私有根），进程内一条链就够。前一段失败不挡后一段。 */
  private placing: Promise<unknown> = Promise.resolve();
  private exclusivePlace<T>(place: () => Promise<T>): Promise<T> {
    const run = this.placing.then(place, place);
    this.placing = run.catch(() => undefined);
    return run;
  }

  /** 读这个根用的文件缝（studio.ts 传 `unitFsFor`；冒烟 / 探针不传 ⇒ 缺省同一个 `unitFsFor`）。 */
  private fsOf(root: string): UnitFs {
    return (this.roots.fsFor ?? unitFsFor)(root);
  }

  /** 同一格去重：`fresh` ⇒ 不搭在途那趟的车，等它完再从头扫一趟（写入之后要的是写入之后开始的扫描）。 */
  private once(key: string, fn: () => Promise<void>, fresh = false): Promise<void> {
    const cur = this.inflight.get(key);
    if (cur && !fresh) return cur;
    const run: Promise<void> = (cur ? cur.catch(() => undefined) : Promise.resolve()).then(fn).finally(() => {
      if (this.inflight.get(key) === run) this.inflight.delete(key);
    });
    this.inflight.set(key, run);
    return run;
  }

  /** 单根扫描；失败 ⇒ 记一笔、沿用 `prev`（缓存里上一次的结果）中这个根的条目（与私有面「keeping the last result」同一口径；没有 ⇒ 空）。 */
  private async scanSkillsRoot(root: string, source: "builtin" | "custom", prev: readonly RawSkill[]): Promise<{ entries: RawSkill[]; ok: boolean }> {
    try {
      return { entries: await scanPublicSkills(this.fsOf(root), root, source), ok: true };
    } catch (err) {
      const kept = prev.filter((e) => e.root === root && e.source === source);
      log.warn("skills directory scan failed", { root, err: String(err), keptPrevious: kept.length });
      return { entries: kept, ok: false };
    }
  }

  /** 内置根 + 自定义新根 + 旧根的 skills 合并进缓存。多根合并：slug 冲突时内置胜出（创建入口本就拒冲突；手工塞进目录的同名项
   *  一律忽略）；新自定义根胜过旧根（搬家期间两边都在时，以新的为准）。
   *  哪个根没扫成就沿用它上一次的条目，时间戳也留上一次的（第一次就失败 ⇒ 0）：缓存照旧算过期，下一次取用 / prime 再扫，扫成才算新。 */
  private refreshSkills(builtinRoot: string, fresh = false): Promise<void> {
    return this.once(
      `s:${builtinRoot}`,
      async () => {
        const last = this.skillsScan.get(builtinRoot);
        const prev = last?.entries ?? [];
        const builtinScan = await this.scanSkillsRoot(builtinRoot, "builtin", prev);
        let ok = builtinScan.ok;
        const builtin = builtinScan.entries;
        const seen = new Set(builtin.map((e) => e.slug));
        const custom: RawSkill[] = [];
        for (const root of [this.roots.customSkillsRoot, this.roots.legacySkillsRoot]) {
          if (!root) continue;
          const scan = await this.scanSkillsRoot(root, "custom", prev);
          ok &&= scan.ok;
          for (const e of scan.entries) {
            if (seen.has(e.slug)) continue;
            seen.add(e.slug);
            custom.push(e);
          }
        }
        const entries = [...builtin, ...custom];
        this.skillsScan.set(builtinRoot, { at: ok ? Date.now() : (last?.at ?? 0), entries });
        // 只有**重扫**（之前扫过一次）扫出的条目变了才 bump：链路恢复后补回的条目让活着的席位下一轮换新。第一次扫描从空表起不是恢复，
        // 起席位的那一步本来就 await 这次扫描拿全清单，bump 只会让它白白重建一次（log-gap-t318 K1：只切 effort 的收尾行多出 policyRev）。
        if (last && scanContentKey(prev) !== scanContentKey(entries)) this.bump(); // 缓存先换好再 bump（见 createCustomSkill 的 minor 3）
        this.rescanAfter(`s:${builtinRoot}`, ok, () => this.refreshSkills(builtinRoot, true));
      },
      fresh,
    );
  }

  /** 自定义 MCP（新根在前、旧根在后：搬家期间两边都在时以新的为准）现扫一遍，不碰缓存。某个根没扫成 ⇒ 记一笔、沿用它上一次扫成的结果
   *（与 skills 同一口径）；`ok` = 每个根这次都真扫到了。 */
  private async scanCustomMcp(): Promise<{ rows: McpRow[]; ok: boolean }> {
    const out: McpRow[] = [];
    const seen = new Set<string>();
    let ok = true;
    for (const root of [this.roots.customMcpRoot, this.roots.legacyMcpRoot]) {
      if (!root) continue;
      let rows: McpRow[];
      try {
        rows = await scanPublicMcp(this.fsOf(root), root);
        this.mcpByRoot.set(root, rows);
      } catch (err) {
        ok = false;
        rows = this.mcpByRoot.get(root) ?? [];
        log.warn("custom mcp scan failed", { root, err: String(err), keptPrevious: rows.length });
      }
      for (const row of rows) {
        if (seen.has(row.slug)) continue;
        seen.add(row.slug);
        out.push(row);
      }
    }
    return { rows: out, ok };
  }

  /** 没扫成 ⇒ 时间戳留上一次的（第一次就失败 ⇒ 0）：缓存照旧算过期，下一次取用再扫。 */
  private refreshMcp(fresh = false): Promise<void> {
    return this.once(
      "m",
      async () => {
        const { rows, ok } = await this.scanCustomMcp();
        const last = this.mcpScan;
        const prev = last?.entries ?? [];
        this.mcpScan = { at: ok ? Date.now() : (last?.at ?? 0), entries: rows };
        if (last && scanContentKey(prev) !== scanContentKey(rows)) this.bump(); // 同 skills：第一次扫描不 bump，重扫扫出变化才 bump
        this.rescanAfter("m", ok, () => this.refreshMcp(true));
      },
      fresh,
    );
  }

  /** 拆分 1-7 · 公共面重扫（await）：启动时（播种之后）、自定义条目写入之后。给了内置根就扫它，不给 ⇒ 扫已知的全部内置根。 */
  async refreshPublic(builtinRoot?: string): Promise<void> {
    const roots = builtinRoot ? [builtinRoot] : [...this.skillsScan.keys()];
    await Promise.all([...roots.map((r) => this.refreshSkills(r, true)), this.refreshMcp(true)]);
  }

  /** 拆分 1-7 · 席位 spawn 前 / Library 面板读之前的一步（await）：自定义 MCP 每次现扫（从前不缓存），skills 过了 TTL 才重扫。
   *  给了内置根而缓存里还没有它 ⇒ 当场扫。
   *  1-5 review minor 3：缓存没过期的根，若此刻有一趟扫描在途（自定义条目刚写完、`refreshPublic` 正在重扫）也要**等它** —— 不等的话这一发
   *  拿着旧清单起席位，而修订号（写完扫完才 bump）下一轮才变，旧清单会在这条长活会话里一直留到别的原因重建。 */
  async primePublic(builtinRoot?: string): Promise<void> {
    const roots = new Set(this.skillsScan.keys());
    if (builtinRoot) roots.add(builtinRoot);
    const due = [...roots].filter((r) => {
      const hit = this.skillsScan.get(r);
      return !hit || Date.now() - hit.at >= SCAN_TTL_MS;
    });
    const inflight = [...roots].filter((r) => !due.includes(r)).map((r) => this.inflight.get(`s:${r}`)).filter((p): p is Promise<void> => !!p);
    await Promise.all([...due.map((r) => this.refreshSkills(r)), ...inflight.map((p) => p.catch(() => undefined)), this.refreshMcp(true)]);
  }

  /** **写落点**（安装新条目 / 提示词里给 AI 的路径）：只有新根。 */
  customSkillsRoot(): string | null {
    return this.roots.customSkillsRoot;
  }

  customMcpRoot(): string | null {
    return this.roots.customMcpRoot;
  }

  /**
   * **读授权面**：扫描口径涉及的全部自定义 skills 根（新根 + 搬家前的旧根，去重）。
   *
   * 席位的 `--add-dir` 与 staff ACL 的读 allow 必须用这一份，不能用上面那个单数 ——
   * 否则搬家后住在旧根里的条目会进清单（`rawSkills` 两根都扫）却**没有读授权**，
   * 席位打开自己清单里的 SKILL.md 会被拒：那是"条目还在"这句承诺只兑现了一半。
   */
  customSkillsRoots(unit: string | null = null): string[] {
    return [...new Set([this.roots.customSkillsRoot, this.roots.legacySkillsRoot, this.privateSkillsRootOf(unit)].filter((d): d is string => !!d))];
  }

  // ── W7 · 单元私有面 ─────────────────────────────────────────────────────
  private privateEnabled(): boolean {
    return !!(this.roots.fsFor && this.roots.privateSkillsUnitsRoot && this.roots.privateMcpUnitsRoot);
  }

  /** 该单元的私有 skills 根（席位自己装 skill 的落点、--add-dir / staff ACL 的读授权）；没有私有面 / 没有单元 ⇒ null。 */
  privateSkillsRootOf(unit: string | null | undefined): string | null {
    return unit && this.privateEnabled() ? join(this.roots.privateSkillsUnitsRoot as string, unit) : null;
  }

  privateMcpRootOf(unit: string | null | undefined): string | null {
    return unit && this.privateEnabled() ? join(this.roots.privateMcpUnitsRoot as string, unit) : null;
  }

  /**
   * 席位 spawn 前的一步（await）：以该单元身份扫它的私有根进缓存 —— 之后同步的 `effectiveSkills` / `effectiveMcp` /
   * `customSkillsRoots` 才有它的私有条目。TTL 内不重扫；扫描出错（助手不通 / 权限）⇒ warn、沿用上一次结果（没有就空）、
   * **绝不挡 spawn**：私有面缺席只是少几条 skill，不是席位起不来的理由。
   */
  async primeUnit(unit: string): Promise<void> {
    if (!this.privateEnabled()) return;
    const cur = this.unitCache.get(unit);
    if (cur && cur.rev === this.rev && Date.now() - cur.at < SCAN_TTL_MS) return;
    const fsFor = this.roots.fsFor as (absPath: string) => UnitFs;
    const skillsRoot = this.privateSkillsRootOf(unit) as string;
    const mcpRoot = this.privateMcpRootOf(unit) as string;
    let skills = cur?.skills ?? [];
    let mcp = cur?.mcp ?? [];
    try {
      skills = await scanPrivateSkills(fsFor(skillsRoot), skillsRoot);
    } catch (err) {
      log.warn("private skills scan failed — keeping the last result", { unit, root: skillsRoot, err: String(err) });
    }
    try {
      mcp = await scanPrivateMcp(fsFor(mcpRoot), mcpRoot);
    } catch (err) {
      log.warn("private mcp scan failed — keeping the last result", { unit, root: mcpRoot, err: String(err) });
    }
    this.unitCache.set(unit, { at: Date.now(), rev: this.rev, skills, mcp, fingerprint: fingerprintOf(skills, mcp) });
  }

  private unitLibrary(unit: string | null | undefined): UnitLibrary | null {
    return unit ? (this.unitCache.get(unit) ?? null) : null;
  }

  /** 该单元私有面的指纹（进流指纹：席位自己装了 / 删了私有条目 ⇒ 下一轮换新进程）；没 prime / 没私有面 ⇒ ""。 */
  unitLibraryFingerprint(unit: string | null | undefined): string {
    return this.unitLibrary(unit)?.fingerprint ?? "";
  }

  /** 该单元有没有私有 MCP 条目（mcp-config 据此决定要不要写按单元的 config 文件）。 */
  hasPrivateMcp(unit: string | null | undefined): boolean {
    return (this.unitLibrary(unit)?.mcp.length ?? 0) > 0;
  }

  /** 冒烟 / 诊断：清掉按单元的缓存。 */
  resetUnitCache(): void {
    this.unitCache.clear();
  }

  private overrides(): Map<string, PolicyRow> {
    const m = new Map<string, PolicyRow>();
    for (const row of this.store.all()) m.set(`${row.kind}:${row.slug}`, row);
    return m;
  }

  private normalizeTier(raw: string | null | undefined, fallback: LibraryTier): LibraryTier {
    return raw === "required" || raw === "allowed" || raw === "hidden" ? raw : fallback;
  }

  // ── Skills 面 ────────────────────────────────────────────────────────────────
  private rawSkills(skillsRoot: string, unit: string | null = null): RawSkill[] {
    const base = this.rawPublicSkills(skillsRoot);
    // W7 · 私有条目最后合并：同 slug 让位于内置 / 公共（席位不能用私有目录顶掉 Space 级的条目）
    const priv = this.unitLibrary(unit)?.skills ?? [];
    if (priv.length === 0) return base;
    const seen = new Set(base.map((e) => e.slug));
    return [...base, ...priv.filter((e) => !seen.has(e.slug))];
  }

  /** 同步取公共 skills：读缓存；过期 / 缺席 ⇒ 后台补扫一趟（SWR），本次返回手上那份（缺席 = 空 —— 启动时 refreshPublic 已装好）。 */
  private rawPublicSkills(skillsRoot: string): RawSkill[] {
    const hit = this.skillsScan.get(skillsRoot);
    if (!hit || Date.now() - hit.at >= SCAN_TTL_MS) void this.refreshSkills(skillsRoot).catch(() => undefined);
    return hit?.entries ?? [];
  }

  /** Skills 全目录（含 hidden；不含宿主不适用项）—— 主管理员面板视图。
   *  T170：`skill.json` 的 `enabled` 闸已废除，三档 + 租户勾选是全仓唯一的启停机制，
   *  磁盘上扫到的每一条都按它自己的档位如实入目录。 */
  skillEntries(skillsRoot: string, unit: string | null = null): SkillEntry[] {
    const over = this.overrides();
    return this.rawSkills(skillsRoot, unit)
      .filter((raw) => !SKILL_NOT_APPLICABLE.has(raw.slug) && studioApplicable(raw.restrictTo))
      .map((raw) => {
        if (raw.source === "private") {
          // W7 · 私有条目不进管理面层级 / 租户勾选（那是 Space 级的公共目录）：装了就生效，只有这个单元看得见
          return {
            kind: "skill" as const,
            slug: raw.slug,
            root: raw.root,
            name: raw.name,
            description: raw.description,
            hasSkillMd: raw.hasSkillMd,
            restrictTo: raw.restrictTo,
            source: "private" as const,
            tier: "allowed" as const,
            enabled: true,
            effective: true,
          };
        }
        const source: LibrarySource = raw.source === "custom" ? "custom" : SKILL_REQUIRED_DEFAULT.has(raw.slug) ? "system" : "platform";
        const row = over.get(`skill:${raw.slug}`);
        const tier = this.normalizeTier(row?.tier, defaultSkillTier(raw.slug, source));
        const enabled = tier === "required" ? true : row?.enabled == null ? true : row.enabled !== 0;
        return {
          kind: "skill" as const,
          slug: raw.slug,
          root: raw.root,
          name: raw.name,
          description: raw.description,
          hasSkillMd: raw.hasSkillMd,
          restrictTo: raw.restrictTo,
          source,
          tier,
          enabled,
          effective: tier === "required" || (tier === "allowed" && enabled),
        };
      });
  }

  /** 租户面板视图（skills）：只有 hidden 档不出现（T170：三档是唯一权威）。 */
  tenantSkillEntries(skillsRoot: string): SkillEntry[] {
    return this.skillEntries(skillsRoot).filter((e) => e.tier !== "hidden");
  }

  /** **生效集合（skills）** —— 三席注入的唯一来源。`unit`（W7）：带上该单元 prime 过的私有条目。 */
  effectiveSkills(skillsRoot: string, unit: string | null = null): SkillEntry[] {
    return this.skillEntries(skillsRoot, unit).filter((e) => e.effective);
  }

  // ── MCP 面 ──────────────────────────────────────────────────────────────────
  /** 同步取自定义 MCP：读缓存；过期 / 缺席 ⇒ 后台补扫（SWR）。spawn 前的 `primePublic` 每次都现扫一遍，所以建流拿到的是新的。 */
  private rawCustomMcp(): McpRow[] {
    if (!this.mcpScan || Date.now() - this.mcpScan.at >= SCAN_TTL_MS) void this.refreshMcp().catch(() => undefined);
    return this.mcpScan?.entries ?? [];
  }

  /** MCP 全目录（含 hidden）。matlab 只有配齐 matlabRemote 才存在（= 目录扫描的 MCP 版）；elevenlabs 永远在，没 key 时不生效。 */
  mcpEntries(opts: McpCtx, unit: string | null = null): McpEntry[] {
    const over = this.overrides();
    const annotate = (slug: string, source: LibrarySource, name: string, description: string, custom?: McpCustomDef): McpEntry => {
      const row = over.get(`mcp:${slug}`);
      const tier = this.normalizeTier(row?.tier, defaultMcpTier(slug, source));
      const enabled = tier === "required" ? true : row?.enabled == null ? true : row.enabled !== 0;
      return { kind: "mcp", slug, name, description, source, tier, enabled, effective: tier === "required" || (tier === "allowed" && enabled), custom };
    };
    const entries: McpEntry[] = [annotate("genkiai-ask-user", "system", "genkiai-ask-user", "Ask cards / phase gates — the whole human-in-the-loop channel")];
    if (opts.matlabConfigured) entries.push(annotate("matlab", "platform", "matlab", "Remote MATLAB MCP server (runs on the configured MATLAB host)"));
    // 2026-10-21 Ethan · ElevenLabs 官方 MCP 做成内置：每个 Space 都在目录里（platform 档），本 Space 配了 key 才生效、才进 mcp-config
    //（key 由席位经 genkiai-elevenlabs 写进 elevenlabs-key.ts 管的文件；描述里只说明怎么配，不带任何秘密）。
    const eleven = annotate(
      "elevenlabs",
      "platform",
      "elevenlabs",
      opts.elevenlabsConfigured
        ? "ElevenLabs — music, sound effects, speech, voices (official elevenlabs-mcp; this Space's API key is set)"
        : "ElevenLabs — music, sound effects, speech, voices (official elevenlabs-mcp; no API key yet — ask the seat, it runs genkiai-elevenlabs set)",
    );
    entries.push(opts.elevenlabsConfigured ? eleven : { ...eleven, effective: false });
    for (const { slug, def } of this.rawCustomMcp()) entries.push(annotate(slug, "custom", slug, def.description ?? "", def));
    // W7 · 私有 MCP 最后合并：同 slug 让位（内置名早在扫描时被 MCP_RESERVED 挡掉）；恒生效、不进层级 / 勾选
    const seen = new Set(entries.map((e) => e.slug));
    for (const { slug, def } of this.unitLibrary(unit)?.mcp ?? []) {
      if (seen.has(slug)) continue;
      seen.add(slug);
      entries.push({ kind: "mcp", slug, name: slug, description: def.description ?? "", source: "private", tier: "allowed", enabled: true, effective: true, custom: def });
    }
    return entries;
  }

  /** **生效集合（MCP）** —— `--mcp-config` 与健康检查期望的唯一成员来源。`unit`（W7）：带上该单元 prime 过的私有条目。 */
  effectiveMcp(opts: McpCtx, unit: string | null = null): McpEntry[] {
    return this.mcpEntries(opts, unit).filter((e) => e.effective);
  }

  // ── 写入契约（rubric R1：全部在服务端入口成立）───────────────────────────────
  /** 租户勾选（owner / Admin 闸在 HTTP 层 —— 勾选是全 Space 的）。必须档拒关闭；hidden 不在面板 ⇒ 也拒（绕过 UI 直打同样拒）。 */
  setTenantEnabled(
    kind: LibraryKind,
    slug: string,
    enabled: boolean,
    ctx: LibraryCtx,
  ): { ok: true } | { error: string; code: string } {
    const entry = this.find(kind, slug, ctx);
    if (!entry) return { error: `No such ${kind} entry: ${slug}`, code: "unknown_entry" };
    if (entry.tier === "required" && !enabled) return { error: `"${slug}" is required by system jobs and cannot be disabled`, code: "required_locked" };
    // 不在租户面板的条目（hidden 档）：勾选写入一律拒 —— 绕过 UI 直打同拒
    if (entry.tier === "hidden") {
      return { error: `"${slug}" is not published to this panel`, code: "not_in_panel" };
    }
    this.store.set(kind, slug, { enabled });
    this.bump();
    return { ok: true };
  }

  /** 档位调整（owner 闸在 HTTP 层；这里只管值与存在性）。 */
  setTier(
    kind: LibraryKind,
    slug: string,
    tier: string,
    ctx: LibraryCtx,
  ): { ok: true } | { error: string; code: string } {
    if (tier !== "required" && tier !== "allowed" && tier !== "hidden") return { error: `Unknown tier: ${tier}`, code: "bad_tier" };
    const entry = this.find(kind, slug, ctx);
    if (!entry) return { error: `No such ${kind} entry: ${slug}`, code: "unknown_entry" };
    this.store.set(kind, slug, { tier });
    this.bump();
    return { ok: true };
  }

  private find(kind: LibraryKind, slug: string, ctx: LibraryCtx): LibraryEntry | undefined {
    return kind === "skill"
      ? this.skillEntries(ctx.skillsRoot).find((e) => e.slug === slug)
      : this.mcpEntries(ctx).find((e) => e.slug === slug);
  }

  /** 自定义 skill 的落点与冲突判定（新建与导入同一份；导入在 rename 之前再问一次）。 */
  private async customSkillTarget(slug: string, ctx: { skillsRoot: string }): Promise<{ path: string; root: string } | { error: string; code: string }> {
    const root = this.roots.customSkillsRoot;
    if (!root) return { error: "Custom skills are unavailable on this host", code: "no_custom_root" };
    if (!SLUG_RE.test(slug)) return { error: "Slug must be lowercase letters/digits/dots/dashes (max 64)", code: "bad_slug" };
    const taken = await this.skillSlugTaken(slug, ctx.skillsRoot);
    if (taken === null) return ROOT_UNREADABLE;
    if (taken) return { error: `Slug "${slug}" conflicts with an existing skill`, code: "slug_conflict" };
    return { path: join(root, slug), root };
  }

  /** 自定义 skill：落自定义根（repo 外，自更新不清）；slug 与内置冲突入口就拒。拆分 1-7：经根的身份写，写完 await 重扫。 */
  async createCustomSkill(
    input: { slug: string; name?: string; description?: string; workflow?: string },
    ctx: { skillsRoot: string },
  ): Promise<{ ok: true; path: string; files: number; bytes: number } | { error: string; code: string }> {
    const slug = input.slug.trim();
    const meta = `${JSON.stringify({ name: input.name?.trim() || slug, description: input.description?.trim() ?? "" }, null, 2)}\n`;
    const workflow = input.workflow?.trim() ? `${input.workflow.trim()}\n` : `# ${input.name?.trim() || slug}\n\n(Describe the workflow here.)\n`;
    const target = await this.exclusivePlace(async () => {
      const t = await this.customSkillTarget(slug, ctx);
      if ("error" in t) return t;
      const fs = this.fsOf(t.root);
      await fs.mkdir(t.root, { recursive: true });
      // 落点独占：冲突判定与这里之间有人放进同名目录 ⇒ EEXIST 当冲突，不往别人的目录里写
      try {
        await fs.mkdir(t.path);
      } catch (err) {
        if ((err as { code?: unknown } | null)?.code === "EEXIST") return { error: `Slug "${slug}" conflicts with an existing skill`, code: "slug_conflict" };
        throw err;
      }
      await fs.chmod(t.root, 0o755);
      // R6-C4 · 存**主人原文**（只 trim）：净化是读口 `skillFromMeta` 的事（名字 / 描述进席位提示清单前那一道），
      // 导入第三方包另有 `prepareSkillPackage` 兜。写口再净化只会把主人自己敲进去的名字 / 描述默默截断（编辑面读的是原文），
      // 不增任何安全（跨席位注入的威胁在读口已挡）。
      await fs.writeFile(join(t.path, "skill.json"), meta, { exclusive: true });
      await fs.writeFile(join(t.path, "SKILL.md"), workflow, { exclusive: true });
      await chmodTree(fs, t.path);
      return t;
    });
    if ("error" in target) return target;
    // 1-5 review minor 3：先扫完再 bump —— 反过来的话，扫描在途时起的席位拿到「新修订号 + 旧清单」，修订号当失效键就再也不会让它换新
    await this.refreshPublic();
    this.bump();
    return { ok: true, path: target.path, files: 2, bytes: Buffer.byteLength(meta) + Buffer.byteLength(workflow) };
  }

  /**
   * URL 导入：下载在工作机上、落公共根里的隐藏临时目录（skill-import.ts），就地整理成包后 rename 进落点；rename 前重核冲突；
   * 失败不留下可见的半成品（临时目录整个删掉）。整趟有总时限（`SKILL_IMPORT_BUDGET_MS`，`ctx.deadline` 只给冒烟）：过了就不发布，免得客户端已收 504、条目却装上了。
   * T288 · `ctx.stages` 给了就记分段账（`SkillImportStages`；`target` = 冲突判定 + 建临时目录）。删临时目录记在它前面那一段（成功时是 `publish`；下载失败时没有这一段，落进慢行的 `rest`）。
   * 失败的那一趟（抛错或提前返回）在最外层 `finally` 把耗时记进正在跑的那一段，所以慢行指得出是哪一段失败。
   */
  async importCustomSkill(
    input: { slug: string; url: string; name?: string; description?: string },
    ctx: { skillsRoot: string; deadline?: number; stages?: SkillImportStages },
  ): Promise<{ ok: true; path: string; files: number; bytes: number } | { error: string; code: string }> {
    const deadline = ctx.deadline ?? Date.now() + SKILL_IMPORT_BUDGET_MS;
    const stages = ctx.stages ?? emptySkillImportStages();
    let stage: keyof SkillImportStages | null = "target";
    let mark = Date.now();
    /** 把上一刻到现在的耗时记进当前段，再进 `next`（null = 这一段由下载自己记）。 */
    const enter = (next: keyof SkillImportStages | null): void => {
      const t = Date.now();
      if (stage) stages[stage] += t - mark;
      stage = next;
      mark = t;
    };
    try {
      const slug = input.slug.trim();
      const target = await this.customSkillTarget(slug, ctx);
      if ("error" in target) return target;
      const fs = this.fsOf(target.root);
      let workDir: string | undefined;
      let placed: string;
      let size: { files: number; bytes: number };
      try {
        const source = parseSkillSource(input.url);
        await fs.mkdir(target.root, { recursive: true });
        await fs.chmod(target.root, 0o755);
        workDir = await fs.mkdtemp(join(target.root, ".import-"));
        enter(null);
        const pkg = await this.fetchSkillSource(fs, source, workDir, deadline, stages);
        enter("prepare");
        size = await prepareSkillPackage(fs, pkg, { ...input, slug });
        await chmodTree(fs, pkg);
        enter("publish");
        const current = await this.publishImportedSkill(fs, pkg, slug, ctx, deadline);
        if ("error" in current) return current;
        placed = current.path;
      } catch (err) {
        return err instanceof SkillImportError
          ? { error: err.message, code: err.code }
          : { error: "Could not save the imported skill package", code: "import_failed" };
      } finally {
        if (workDir) await fs.rm(workDir, { recursive: true, force: true }).catch(() => undefined);
      }
      enter("refresh");
      await this.refreshPublic();
      this.bump();
      return { ok: true, path: placed, ...size };
    } finally {
      enter(null);
    }
  }

  /** 下载这一步（`downloadSkillSource`，在工作机上跑 git）。单列成方法：冒烟替换它，离线驱动整趟导入（真下载要连 GitHub）。 */
  private fetchSkillSource(fs: UnitFs, source: SkillSource, workDir: string, deadline: number, stages: SkillImportStages): Promise<string> {
    return downloadSkillSource(fs, source, workDir, deadline, stages);
  }

  /**
   * 发布导入好的包：rename 前重核冲突，与 rename 同在串行段里（下载在段外：慢，不挡别人）。总时限在段里看两次 ——
   * 进段时（可能排过队）和冲突扫描之后（扫描要读盘，本身就可能跨过时限）；过了就不发布。
   */
  private async publishImportedSkill(fs: UnitFs, pkg: string, slug: string, ctx: { skillsRoot: string }, deadline: number): Promise<{ path: string; root: string } | { error: string; code: string }> {
    return this.exclusivePlace(async () => {
      checkImportDeadline(deadline);
      const t = await this.customSkillTarget(slug, ctx);
      if ("error" in t) return t;
      checkImportDeadline(deadline);
      await fs.rename(pkg, t.path);
      return t;
    });
  }

  /**
   * 冲突面含**旧根**：搬家后旧根里的条目仍在清单里（公共扫描两根都扫），不看它就会让人在新根建一个同 slug 的、把既有条目静默盖掉
   * —— MCP 那侧 `scanCustomMcp()` 本来就是两根同看，这里对齐它。现扫不信缓存（见文件头）。目录项在不在按根的身份问。
   */
  private async skillSlugTaken(slug: string, builtinRoot: string): Promise<boolean | null> {
    const builtin = await this.scanSkillsRoot(builtinRoot, "builtin", this.skillsScan.get(builtinRoot)?.entries ?? []);
    if (builtin.entries.some((e) => e.slug === slug)) return true;
    // 判不了 ⇒ null（调用方拒收）：内置根没扫成时手上只有上一次的清单，某个根问不动时「不在」不可信 —— 从前当「没占用」照建，会写进既有条目
    if (!builtin.ok) return null;
    const roots = [builtinRoot, ...this.customSkillsRoots()];
    let unknown = false;
    const hits = await Promise.all(
      roots.map((r) =>
        this.fsOf(r)
          .exists(join(r, slug))
          .catch(() => {
            unknown = true;
            return false;
          }),
      ),
    );
    if (hits.some(Boolean)) return true;
    return unknown ? null : false;
  }

  /** 自定义 MCP：同一套安全口径（租户机独占，等价于给自己的机器加进程）。拆分 1-7：冲突现扫、经根的身份写、写完 await 重扫。 */
  async createCustomMcp(input: { slug: string; command: string; args?: string[]; env?: Record<string, string>; description?: string }): Promise<{ ok: true; path: string; files: number; bytes: number } | { error: string; code: string }> {
    const root = this.roots.customMcpRoot;
    if (!root) return { error: "Custom MCP entries are unavailable on this host", code: "no_custom_root" };
    const slug = input.slug.trim();
    if (!SLUG_RE.test(slug)) return { error: "Slug must be lowercase letters/digits/dots/dashes (max 64)", code: "bad_slug" };
    if (slug.startsWith(MCP_RESERVED_PREFIX)) return { ...RESERVED_PREFIX_ERROR };
    const command = input.command?.trim();
    if (!command) return { error: "Command is required", code: "bad_command" };
    const args = Array.isArray(input.args) ? input.args.map(String).filter((a) => a.length > 0) : [];
    const env =
      input.env && typeof input.env === "object"
        ? Object.fromEntries(Object.entries(input.env).filter(([k, v]) => typeof k === "string" && typeof v === "string"))
        : undefined;
    const fs = this.fsOf(root);
    const path = join(root, `${slug}.json`);
    const def: McpCustomDef = { command, args, ...(env && Object.keys(env).length > 0 ? { env } : {}), ...(input.description?.trim() ? { description: input.description.trim() } : {}) };
    const conflict = await this.exclusivePlace(async (): Promise<"taken" | "unreadable" | null> => {
      if (MCP_RESERVED.has(slug)) return "taken";
      const scan = await this.scanCustomMcp();
      if (scan.rows.some((e) => e.slug === slug)) return "taken";
      // 有根没扫成：手上只是上一次的清单，「不在」不可信 ⇒ 拒收（从前照写，会盖掉既有定义）
      if (!scan.ok) return "unreadable";
      await fs.mkdir(root, { recursive: true });
      // 独占创建：落点已有任何条目（含扫描认不出的坏定义文件）⇒ EEXIST 当冲突，绝不覆盖
      try {
        await fs.writeFile(path, `${JSON.stringify(def, null, 2)}\n`, { exclusive: true });
      } catch (err) {
        if ((err as { code?: unknown } | null)?.code === "EEXIST") return "taken";
        throw err;
      }
      return null;
    });
    if (conflict === "unreadable") return ROOT_UNREADABLE;
    if (conflict) return { error: `Slug "${slug}" conflicts with an existing MCP server`, code: "slug_conflict" };
    // 同上（minor 3）：扫完再 bump
    await this.refreshPublic();
    this.bump();
    return { ok: true, path, files: 1, bytes: Buffer.byteLength(`${JSON.stringify(def, null, 2)}\n`) };
  }

  // ── Library 面板点行进编辑：读详情 / 改自定义 / 删自定义（owner / Admin 闸在 HTTP 层）──────────

  /** 租户面上的一条（hidden 档不在面板里 ⇒ 与勾选同一口径拒）；`customOnly` ⇒ 内置条目也拒（改 / 删只对自定义）。 */
  private panelEntry(kind: LibraryKind, slug: string, ctx: LibraryCtx, customOnly: boolean): LibraryEntry | { error: string; code: string } {
    const entry = this.find(kind, slug, ctx);
    if (!entry) return { error: `No such ${kind} entry: ${slug}`, code: "unknown_entry" };
    if (entry.tier === "hidden") return { error: `"${slug}" is not published to this panel`, code: "not_in_panel" };
    if (customOnly && entry.source !== "custom") return { error: `"${slug}" is built in; only custom entries can be changed`, code: "not_custom" };
    return entry;
  }

  /** 编辑面的预填内容。自定义 skill 读 skill.json 原文（列表里的 name / description 是单行化、封顶过的）；内置 skill 只读回正文。 */
  async entryDetail(kind: LibraryKind, slug: string, ctx: LibraryCtx): Promise<{ ok: true; detail: LibraryEntryDetail } | { error: string; code: string }> {
    const entry = this.panelEntry(kind, slug, ctx, false);
    if ("error" in entry) return entry;
    const editable = entry.source === "custom";
    if (entry.kind === "mcp") {
      const def = entry.custom;
      return {
        ok: true,
        detail: { editable: editable && !!def, name: entry.name, description: entry.description, ...(def ? { command: def.command, args: def.args, envKeys: Object.keys(def.env ?? {}) } : {}) },
      };
    }
    const fs = this.fsOf(entry.root);
    const dir = join(entry.root, entry.slug);
    let name = entry.name;
    let description = entry.description;
    if (editable) {
      const meta = JSON.parse(await fs.readFile(join(dir, "skill.json"), "utf-8")) as SkillJson;
      name = typeof meta.name === "string" ? meta.name : entry.slug;
      description = typeof meta.description === "string" ? meta.description : "";
    }
    let workflow: string | null = null;
    let workflowTooLarge = false;
    if (entry.hasSkillMd) {
      if ((await fs.stat(join(dir, "SKILL.md"))).size > SKILL_MD_EDIT_MAX) workflowTooLarge = true;
      else workflow = await fs.readFile(join(dir, "SKILL.md"), "utf-8");
    }
    return { ok: true, detail: { editable, name, description, workflow, workflowTooLarge } };
  }

  /** 改自定义 skill：就地改 skill.json 的 name / description（其它键原样留着）；给了 `workflow` 才重写 SKILL.md。slug 不改（档位与勾选按 slug 记）。 */
  async updateCustomSkill(
    input: { slug: string; name?: string; description?: string; workflow?: string },
    ctx: LibraryCtx,
  ): Promise<{ ok: true } | { error: string; code: string }> {
    const entry = this.panelEntry("skill", input.slug.trim(), ctx, true);
    if ("error" in entry) return entry;
    if (entry.kind !== "skill") return { error: `No such skill entry: ${input.slug}`, code: "unknown_entry" };
    const fs = this.fsOf(entry.root);
    const dir = join(entry.root, entry.slug);
    await this.exclusivePlace(async () => {
      // 就地改 parse 出来的对象、不另起变量：library-policy 冒烟 R4 按 `const x = …meta…` 追 skill.json 对象的别名
      const meta = JSON.parse(await fs.readFile(join(dir, "skill.json"), "utf-8")) as SkillJson;
      // R6-C4 · 同 createCustomSkill：写口存主人原文（只 trim），净化交给读口 `skillFromMeta`，别默默截断主人的输入。
      if (input.name !== undefined) meta.name = input.name.trim() || entry.slug;
      if (input.description !== undefined) meta.description = input.description.trim();
      await fs.writeFile(join(dir, "skill.json"), `${JSON.stringify(meta, null, 2)}\n`);
      if (input.workflow !== undefined) {
        await fs.writeFile(join(dir, "SKILL.md"), input.workflow.trim() ? `${input.workflow.trim()}\n` : `# ${meta.name || entry.slug}\n\n(Describe the workflow here.)\n`);
      }
      await chmodTree(fs, dir);
    });
    await this.refreshPublic();
    this.bump();
    return { ok: true };
  }

  /** 改自定义 MCP：整条定义重写；`keepEnv` 里的键沿用原值（编辑面拿不到值，没动的键靠它保留），`env` 里给了的键用新值。 */
  async updateCustomMcp(
    input: { slug: string; command: string; args?: string[]; env?: Record<string, string>; keepEnv?: string[]; description?: string },
    ctx: LibraryCtx,
  ): Promise<{ ok: true } | { error: string; code: string }> {
    if (input.slug.trim().startsWith(MCP_RESERVED_PREFIX)) return { ...RESERVED_PREFIX_ERROR };
    const entry = this.panelEntry("mcp", input.slug.trim(), ctx, true);
    if ("error" in entry) return entry;
    const command = input.command?.trim();
    if (!command) return { error: "Command is required", code: "bad_command" };
    const args = Array.isArray(input.args) ? input.args.map(String).filter((a) => a.length > 0) : [];
    const given = input.env && typeof input.env === "object" ? Object.entries(input.env).filter(([k, v]) => typeof k === "string" && k.length > 0 && typeof v === "string") : [];
    const keep = new Set(Array.isArray(input.keepEnv) ? input.keepEnv.filter((k): k is string => typeof k === "string") : []);
    const r = await this.exclusivePlace(async (): Promise<{ ok: true } | { error: string; code: string }> => {
      // 新根在前、旧根在后（与扫描同序）：改的是清单里显示的那一份
      for (const root of [this.roots.customMcpRoot, this.roots.legacyMcpRoot]) {
        if (!root) continue;
        const fs = this.fsOf(root);
        const path = join(root, `${entry.slug}.json`);
        if (!(await fs.exists(path))) continue;
        const prev = mcpDefFrom(await fs.readFile(path, "utf-8"));
        const env = Object.fromEntries([...Object.entries(prev?.env ?? {}).filter(([k]) => keep.has(k)), ...given]);
        const description = input.description?.trim();
        const def: McpCustomDef = { command, args, ...(Object.keys(env).length > 0 ? { env } : {}), ...(description ? { description } : {}) };
        await fs.writeFile(path, `${JSON.stringify(def, null, 2)}\n`);
        return { ok: true };
      }
      return { error: `No such mcp entry: ${entry.slug}`, code: "unknown_entry" };
    });
    if ("error" in r) return r;
    await this.refreshPublic();
    this.bump();
    return r;
  }

  /** 删自定义条目：新根与旧根里同 slug 的都删（只删一边，另一边会在下次扫描时冒回来）；档位 / 勾选行清回默认，日后同名重建是一条新条目。 */
  async deleteCustom(kind: LibraryKind, slug: string, ctx: LibraryCtx): Promise<{ ok: true } | { error: string; code: string }> {
    const entry = this.panelEntry(kind, slug.trim(), ctx, true);
    if ("error" in entry) return entry;
    const roots = kind === "skill" ? [this.roots.customSkillsRoot, this.roots.legacySkillsRoot] : [this.roots.customMcpRoot, this.roots.legacyMcpRoot];
    await this.exclusivePlace(async () => {
      for (const root of roots) {
        if (!root) continue;
        const path = kind === "skill" ? join(root, entry.slug) : join(root, `${entry.slug}.json`);
        await this.fsOf(root).rm(path, { recursive: kind === "skill", force: true });
      }
    });
    this.store.set(kind, entry.slug, { tier: null, enabled: null });
    await this.refreshPublic();
    this.bump();
    return { ok: true };
  }
}

// ── 单例（main.ts 启动时用 SQLite store 初始化；未初始化时退到内存 store —— 同一份
//    实现、默认档位生效，仅无持久化，供探针/直接 import 的旧冒烟用）─────────────────
class MemoryStore implements LibraryPolicyStore {
  private rows = new Map<string, PolicyRow>();
  all(): PolicyRow[] {
    return [...this.rows.values()];
  }
  set(kind: string, slug: string, patch: { tier?: string | null; enabled?: boolean | null }): void {
    const key = `${kind}:${slug}`;
    const prev = this.rows.get(key) ?? { kind, slug, tier: null, enabled: null };
    this.rows.set(key, {
      ...prev,
      ...(patch.tier !== undefined ? { tier: patch.tier } : {}),
      ...(patch.enabled !== undefined ? { enabled: patch.enabled == null ? null : patch.enabled ? 1 : 0 } : {}),
    });
  }
}

let active: LibraryPolicyService | null = null;

/**
 * 自定义条目的落点。
 *
 * 2026-09-10（Ethan 拍板 B 方案）· **租户机上落租户根**（数据卷上的 `<tenantRoot>/library-custom/{skills,mcp}`）
 * 而不是 `dataDir`（`/opt/genkiai-studio/data`，属主 genkiai-svc、0751）——
 * 后者**席位用户写不进去**（olaf369 实测 `Permission denied`），于是"在项目会话里让 AI 装一个 MCP"
 * 这件事在结构上就做不到。uid 隔离开着时公共根只有 Studio 写，席位装的东西落各自单元的私有根（见文件头 W7 段）。
 *
 * **代价（Ethan 知情选择）**：席位直写不经服务端那道 owner / Admin 闸（`/api/library/<kind>/custom` 那两条路由只管得住走
 * HTTP 的那条路，闸在 http.ts 的 `canManageLibrary`）；席位写进的是自己单元的私有根，只对该单元生效。
 * 母舰 / 开发态没有 uid 隔离，席位能直接写公共根 —— 那样冒出来的条目没有创建者记录，由启动盘点（`custom-audit.ts`）提示主人。
 *
 * 母舰 / 开发态没有 tenantRoot，一切照旧落 dataDir。
 * `legacy*` 是搬家前的旧根：照旧扫描，让已经装过的条目不因换落点而消失；新建不落旧根（Library 面板改 / 删旧根条目时就地写，见 `LibraryRoots`）。它们是 dataDir 所在机器上的目录 ⇒ 只在 dataDir 与租户树同一台机器时
 * 才存在（`legacy: true`，缺省）；拆分形态（3-6）没有旧根 —— dataDir 在控制机上、从没托管过条目，工作机也没配 `lib-public/legacy-*`，
 * 扫了只会每次 ENXIO ⇒ 两个旧根为 null（不路由、不扫）。
 */
export function libraryCustomRoots(
  dataDir: string,
  tenantRoot?: string | null,
  opts: { legacy?: boolean } = {},
): {
  customSkillsRoot: string;
  customMcpRoot: string;
  legacySkillsRoot: string | null;
  legacyMcpRoot: string | null;
  privateSkillsUnitsRoot: string | null;
  privateMcpUnitsRoot: string | null;
} {
  const legacy = opts.legacy ?? true;
  const dataSkillsRoot = resolve(dataDir, "skills-custom");
  const dataMcpRoot = resolve(dataDir, "mcp-custom");
  const base = tenantRoot?.trim() ? resolve(tenantRoot.trim(), "library-custom") : null;
  return {
    customSkillsRoot: base ? join(base, "skills") : dataSkillsRoot,
    customMcpRoot: base ? join(base, "mcp") : dataMcpRoot,
    legacySkillsRoot: legacy ? dataSkillsRoot : null,
    legacyMcpRoot: legacy ? dataMcpRoot : null,
    // W7（决议 41 ②）· 私有根的父目录（下一级 = 单元名）；母舰 / 开发态没有租户根 ⇒ 没有私有面
    privateSkillsUnitsRoot: base ? join(base, "skills", "units") : null,
    privateMcpUnitsRoot: base ? join(base, "mcp", "units") : null,
  };
}

export function initLibraryPolicy(store: LibraryPolicyStore, roots: LibraryRoots): LibraryPolicyService {
  active = new LibraryPolicyService(store, roots);
  return active;
}

export function libraryPolicy(): LibraryPolicyService {
  if (!active) active = new LibraryPolicyService(new MemoryStore(), { customSkillsRoot: null, customMcpRoot: null });
  return active;
}
