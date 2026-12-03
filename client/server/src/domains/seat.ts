/**
 * 三席（引擎 / chat / cron）共用的共享域上下文（2026-09-17 Ethan 拍板直改）—— 一处算，三处用。
 *
 * `domainSeatContext(deps, projectId, { enforceable })` 一次算出：
 *   - `addDirs`：本项目所属域的目录（读写）+ crossRead 域里的兄弟项目目录（只读参考；不看受众，2026-10-01 Ethan 拍板）
 *     —— 只列盘上真存在的（claude 对不存在的 --add-dir 直接拒起）；
 *   - `promptSection` / `allowanceLines`：提示段与权限段两行（prompt.ts 纯构造）；
 *   - `settings`：生成的 `--settings` deny 文件内容 ——
 *       ① 兄弟项目只读 + 秘密排除（control-paths.ts 的密钥文件名表与密钥目录表 / data/ / Edit 整树）；
 *       ② 其余非主项目整树 Read 拒（`STUDIO_ENGINE_PROJECT_ISOLATION=off` 关掉）；
 *       ③ sharedRoot 下**不属于本项目成员域**的每个目录整树 Read + Edit 拒（其他域的活目录、`.retired-*` 封存目录、
 *          杂散目录，`listSharedRootDirs` 一次 readdir 全覆盖）—— 装的是别人的 KEYS.md，**不受**②的开关管，永远发
 *          （2026-09-17 review #3/#8/#30）；
 *       `STUDIO_ENGINE_BLOCK_OUTSIDE_READS=1` 另加 blockReadsOutsideWorkingDirectories。
 *     2026-09-17 实测 CLI 2.1.274：bypassPermissions 模式下 deny 照样生效（Read 工具与 Bash cat 都拦；
 *     Edit deny 拦 Write）；node/python 子进程读文件不在覆盖面内 —— 已知边界，写进文档。
 *   - `enforceable`（选项，默认 true）：席位引擎会不会执行 `--settings` deny。claude CLI / mock 引擎 = true；
 *     Codex / Gemini 不读 settings、addDirs 即可写工作区根 ⇒ false：兄弟项目一个都不挂（`mountedSiblings = []`），只在提示段
 *     列为 `Not mounted: <id> — no read-only enforcement on this engine`；域目录照挂（review #9）。
 *   - `fingerprint`：sha256({addDirs, settings, 域身份+成员, 兄弟身份+挂载状态, enforceable}) 前 16 位 + `|d<domainRevision>`
 *     —— 三席各自的流复用检查拿它比对，成员/开关/deny 集/引擎可执行性任一变化 ⇒ 下轮重建流；
 *     提示段正文（含目录清单）刻意不进指纹，席位自己往域内写文件不触发重建（管理面写入经 domainRevision 触发）。
 *
 * 未知项目 ⇒ 空上下文（不挂、不注入、不写 settings）。主项目（isMain，只在母舰上存在）可以入域，但只拿**域目录**（读写挂载 + 提示段），
 * 单向：它不挂兄弟、也永远不作为兄弟挂给别的成员（主仓根的 config.json、client/server/data/ 装着平台凭据，兄弟的 deny 盖不住），
 * 也不写 settings —— 主项目席位的边界本来就是整个仓（默认布局下 sharedRoot、projects/ 都在 repoRoot 下），入域只加挂载与提示段、不收窄。
 * 主项目不在任何域里 ⇒ 仍是空上下文（指纹 "none"，别处的域变化不让它的流重建）。
 */
import { createHash } from "node:crypto";
// 拆分：本文件零 node:fs。租户树（兄弟项目根 / 域目录 / sharedRoot 顶层）一律经 unitFsFor（1-7）；`--settings` 只渲染内容
//（domainSeatSettingsJson），会话 spawn 前经接入端写进席位自己的临时区（engine/seat-files.ts，1-8）。
import type { StudioConfig } from "../config.js";
import type { StudioDb } from "../db.js";
import { SECRET_DIR_NAMES, SECRET_FILE_GLOBS } from "../control-paths.js";
import { entryExists } from "../units/fs.js";
import { domainDir, domainDirExists, domainRevision, listSharedRootDirs } from "./dir.js";
import {
  DOMAIN_ALLOWANCE_LINE,
  SIBLING_ALLOWANCE_LINE,
  UNENFORCEABLE_SIBLING_REASON,
  buildDomainPromptSection,
  domainEntriesOf,
  projectOneLineDescription,
  type DomainPromptView,
} from "./prompt.js";

export interface DomainSeatSettings {
  permissions: { deny: string[]; blockReadsOutsideWorkingDirectories?: boolean };
}

/**
 * 一条 deny 规则的结构（1-8 review major 2）：渲染成 `<tool>(//<path 去掉开头的 />< tail>)`。`path` 是 **Studio 视角**的绝对路径，
 * 写进 `--settings` 文件那一刻才经翻译器换成工作机上的机器路径（`domainSeatSettingsJson(ctx, pathOf)`）；`tail` 原样（`/**`、`/KEYS.md` …）。
 */
export interface DenyRule {
  tool: string;
  path: string;
  tail: string;
}
/** Studio 视角的绝对路径 → 规则里该写的路径（机器路径）；null = 这台机器上没有这个路径（控制面路径交给远程工作机），这条规则不写。 */
export type RulePathOf = (studioAbs: string) => string | null;

export interface DomainSeatContext {
  addDirs: string[];
  promptSection: string;
  allowanceLines: string[];
  /** Studio 视角渲染的 deny（指纹、冒烟对拍用）；交给进程的那份经 `domainSeatSettingsJson(ctx, pathOf)` 按机器路径重渲染。 */
  settings: DomainSeatSettings | null;
  /** `settings.permissions.deny` 的结构（同序）：渲染 `--settings` 文件时逐条换成机器路径。 */
  denyRules: DenyRule[];
  /** `promptSection` 的输入（Studio 视角的路径）：交给席位的那份经 `domainSeatPromptSection(ctx, pathOf)` 按机器路径重渲染（1-8）。
   *  缺席（空上下文 / 手搭的上下文）⇒ 那份就是 `promptSection` 本身。 */
  promptView?: DomainPromptView;
  fingerprint: string;
  domains: Array<{ id: string; name: string; dir: string; members: string[] }>;
  /** 没挂上时 `reason` 说明为什么（引擎不执行 deny，Codex / Gemini）；盘上不存在的目录 mounted=false 且无 reason；挂上了无 reason。 */
  siblings: Array<{ id: string; path: string; mounted: boolean; reason?: string }>;
}

export interface DomainSeatDeps {
  cfg: Pick<StudioConfig, "sharedRoot" | "projectsRoot" | "repoRoot">;
  db: Pick<StudioDb, "domainsOfProject" | "projectsOfDomain">;
  allProjects: () => Array<{ id: string; path: string; isMain: boolean }>;
}

export interface DomainSeatOptions {
  /** 席位引擎能否执行 `--settings` deny：claude CLI / mock 引擎 true；Codex / Gemini false（settings 不读、addDirs 即可写工作区根）。
   *  false ⇒ 不挂任何兄弟项目（只读参考靠 deny 钉住，钉不住就不给），域目录照挂。缺省 true。
   *  三席传 `seatEnforcesSettings(provider, cfg.engine)`（2026-09-17 review #9）。 */
  enforceable?: boolean;
}

/**
 * 这只席位的引擎执行不执行 `--settings` deny（三席同一个判据）：Claude CLI（claude 与自建端点）与 mock 引擎执行；
 * Codex app-server 与 Gemini ACP 不读那份 settings ⇒ false。
 */
export function seatEnforcesSettings(provider: "claude" | "codex" | "gemini" | "custom", engine: string): boolean {
  if (engine === "mock") return true;
  return provider === "claude" || provider === "custom";
}


const EMPTY_CONTEXT: DomainSeatContext = Object.freeze({
  addDirs: [],
  promptSection: "",
  allowanceLines: [],
  settings: null,
  denyRules: [],
  fingerprint: "none",
  domains: [],
  siblings: [],
});

/** staff/acl.ts 同款规则串：`Read(//abs-without-leading-slash/**)`（去掉开头的 `/` 再冠 `//`）。 */
const stripLead = (abs: string): string => abs.replace(/^\/+/, "");
const identityPath: RulePathOf = (p) => p;

/** 一条结构 → 规则串（路径经 `pathOf`；null ⇒ 这条不写）。 */
export function renderDenyRule(r: DenyRule, pathOf: RulePathOf = identityPath): string | null {
  const p = pathOf(r.path);
  return p === null ? null : `${r.tool}(//${stripLead(p)}${r.tail})`;
}
const renderAll = (rules: readonly DenyRule[], pathOf: RulePathOf = identityPath): string[] => rules.map((r) => renderDenyRule(r, pathOf)).filter((s): s is string => s !== null);
const treeRule = (tool: string, absDir: string): DenyRule => ({ tool, path: absDir, tail: "/**" });

/**
 * 兄弟项目只读 + 秘密排除的规则结构。顺序即合同：密钥文件名表（control-paths.ts `SECRET_FILE_GLOBS`）每个名字顶层 / 任意层各一条，
 * 密钥目录表（`SECRET_DIR_NAMES`：.git / .aws / .ssh）每个目录顶层 / 任意层整树各一条，然后 data/、Edit 整树。
 * 已知边界：Read deny 只拦 Read 工具与 Bash 里点名路径的读；子进程自己打开的文件不拦（`git -C <兄弟> remote -v` 读得到 .git/config 里的
 * 凭据 URL，node / python 脚本同理）。OS 层只把兄弟项目顶层的 KEYS.md / .env* / data/ 收成 o-rwx（uid 隔离，
 * client/scripts/host/root/genkiai-unit-admin `privatise_secret_surface`），这张表其余的名字只有这一层 deny。
 */
function siblingDenySpecs(siblingPath: string): DenyRule[] {
  const read = (tail: string): DenyRule => ({ tool: "Read", path: siblingPath, tail });
  return [
    ...SECRET_FILE_GLOBS.flatMap((g) => [read(`/${g}`), read(`/**/${g}`)]),
    ...SECRET_DIR_NAMES.flatMap((d) => [read(`/${d}/**`), read(`/**/${d}/**`)]),
    read("/data/**"),
    treeRule("Edit", siblingPath),
  ];
}

/** 兄弟项目只读 + 秘密排除的规则（`pathOf` 缺省 = Studio 视角；席位渲染 `--settings` 时传机器路径翻译器）。 */
export function siblingDenyRules(siblingPath: string, pathOf?: RulePathOf): string[] {
  return renderAll(siblingDenySpecs(siblingPath), pathOf);
}

/** sharedRoot 下非成员目录的 2 条（Read 整树 + Edit 整树；CLI 文档说 Read deny 已覆盖 Edit，但与 staff/acl.ts 的
 *  显式多工具形状同款，Edit 再写一条）。 */
function sharedRootDenySpecs(dir: string): DenyRule[] {
  return [treeRule("Read", dir), treeRule("Edit", dir)];
}
export function sharedRootDenyRules(dir: string, pathOf?: RulePathOf): string[] {
  return renderAll(sharedRootDenySpecs(dir), pathOf);
}

export function projectIsolationEnabled(): boolean {
  return (process.env["STUDIO_ENGINE_PROJECT_ISOLATION"] ?? "").trim().toLowerCase() !== "off";
}

export function blockOutsideReadsEnabled(): boolean {
  return (process.env["STUDIO_ENGINE_BLOCK_OUTSIDE_READS"] ?? "").trim() === "1";
}

/** 2026-09-24 uid 隔离（决议 31 ⑤）：域目录与兄弟项目的顶层清单 / 一句话描述经各自单元的助手读 ⇒ async。 */
/** ①② 本项目所属域 + crossRead 域里的兄弟成员（按 id 排序 ⇒ 指纹稳定）。`domainSeatContext` 与决议 48 的读者授权表
 *  （`crossReadGrants`）共用 —— 授权与挂载必须出自同一处，否则会出现「挂了读不到」或「没挂却读得到」。
 *  2026-10-01 Ethan 拍板：不看受众（谁能进哪个项目）—— owner 把项目放进开了 crossRead 的域就是授权。
 *  `known` = 认得的全部项目 id（含主项目）：域成员名单按它滤（主项目照样列为成员）；兄弟只从 `byId`（非主项目）里出，
 *  主项目自己也不挂兄弟 —— 主项目入域是单向的（见文件头）。 */
function siblingIdsFor(
  deps: DomainSeatDeps,
  self: { id: string; isMain: boolean },
  byId: ReadonlyMap<string, { id: string; path: string; isMain: boolean }>,
  known: ReadonlySet<string>,
): {
  domains: DomainSeatContext["domains"];
  siblingIds: string[];
} {
  const records = [...deps.db.domainsOfProject(self.id)].sort((a, b) => a.id.localeCompare(b.id));
  const domains: DomainSeatContext["domains"] = [];
  const siblingIds = new Set<string>();
  for (const d of records) {
    const members = deps.db.projectsOfDomain(d.id).filter((pid) => known.has(pid));
    domains.push({ id: d.id, name: d.name, dir: domainDir(deps.cfg, d.id), members });
    if (d.crossRead && !self.isMain) for (const pid of members) if (pid !== self.id && byId.has(pid)) siblingIds.add(pid);
  }
  return { domains, siblingIds: [...siblingIds].sort((a, b) => a.localeCompare(b)) };
}

/**
 * 决议 48（2026-09-26）· 兄弟项目只读的 OS 授权表：目标项目 id → 允许读它的项目 id 集合。= 把每个项目的 crossRead 兄弟
 * 反过来看（T 是 R 的兄弟 ⇒ R ∈ readers(T)）。与引擎无关（Codex 席位不挂兄弟目录，但组授权照给 —— 授权由域决定，挂不挂由引擎决定）。
 * **每个非母舰项目都在表里**（没读者的 = 空集）：对账要把撤掉的授权也收回去（顶层回 0700、删组）。
 */
export function crossReadGrants(deps: DomainSeatDeps): Map<string, Set<string>> {
  const everyone = deps.allProjects();
  const known = new Set(everyone.map((p) => p.id));
  const all = everyone.filter((p) => !p.isMain);
  const byId = new Map(all.map((p) => [p.id, p] as const));
  const grants = new Map<string, Set<string>>(all.map((p) => [p.id, new Set<string>()] as const));
  for (const self of all) {
    for (const target of siblingIdsFor(deps, self, byId, known).siblingIds) grants.get(target)?.add(self.id);
  }
  return grants;
}

export async function domainSeatContext(deps: DomainSeatDeps, projectId: string, opts: DomainSeatOptions = {}): Promise<DomainSeatContext> {
  const enforceable = opts.enforceable ?? true;
  const all = deps.allProjects();
  const self = all.find((p) => p.id === projectId);
  if (!self) return EMPTY_CONTEXT;
  const byId = new Map(all.filter((p) => !p.isMain).map((p) => [p.id, p] as const));

  const { domains, siblingIds } = siblingIdsFor(deps, self, byId, new Set(all.map((p) => p.id)));
  if (self.isMain && domains.length === 0) return EMPTY_CONTEXT;
  const siblings: DomainSeatContext["siblings"] = [];
  const mountedSiblings: Array<{ id: string; path: string }> = [];
  for (const id of siblingIds) {
    const rec = byId.get(id);
    if (!rec) continue;
    // 引擎不执行 deny（Codex / Gemini）⇒ 不挂：只读参考靠 deny 钉住，钉不住就不给
    if (!enforceable) {
      siblings.push({ id: rec.id, path: rec.path, mounted: false, reason: UNENFORCEABLE_SIBLING_REASON });
      continue;
    }
    // 拆分 1-7：兄弟项目根在不在 —— 按父目录（projects/）的身份问（`entryExists`，与从前 existsSync 同权限面、同「读不了 ⇒ false」）
    const mounted = await entryExists(rec.path);
    siblings.push({ id: rec.id, path: rec.path, mounted });
    if (mounted) mountedSiblings.push({ id: rec.id, path: rec.path });
  }

  // ③ addDirs（只挂真存在的）
  const domainPresent = await Promise.all(domains.map((d) => domainDirExists(d.dir)));
  const mountedDomains = domains.filter((_, i) => domainPresent[i]);
  const addDirs = [...mountedDomains.map((d) => d.dir), ...mountedSiblings.map((s) => s.path)];

  // ④ deny 规则（结构 + Studio 视角的串；交给进程的那份在 domainSeatSettingsJson 里按机器路径重渲染 —— 1-8 review major 2）
  // 主项目一条都不发（兄弟本来就没挂；整仓是它的边界，入域不收窄 —— 文件头）。
  const denyRules: DenyRule[] = [];
  for (const s of mountedSiblings) denyRules.push(...siblingDenySpecs(s.path));
  if (!self.isMain && projectIsolationEnabled()) {
    const mountedIds = new Set(mountedSiblings.map((s) => s.id));
    const others = [...byId.values()].filter((p) => p.id !== projectId && !mountedIds.has(p.id)).sort((a, b) => a.id.localeCompare(b.id));
    for (const o of others) denyRules.push(treeRule("Read", o.path));
  }
  // 2026-09-17 review #3/#8/#30 · sharedRoot 下不是本项目成员域的每个目录整树 Read + Edit 拒：其他域的活目录、
  // `.retired-*` 封存目录（retireDomainDir 永不 rm，里面的 KEYS.md 还在）、杂散目录 —— 一次 readdir 全覆盖，
  // 不看库（库只知道活域）。装的是别人的秘密 ⇒ 不受上面项目隔离开关管，开关关掉也照发；只有主项目不发（整仓是它的边界）。
  // 成员域按 domainDir 路径比等（listSharedRootDirs 与 domainDir 同为 resolve(sharedRoot, name)）；成员域目录
  // 不在盘上也没关系 —— 不在盘上的目录 readdir 本来就列不出来。
  const memberDirs = new Set(domains.map((d) => d.dir));
  if (!self.isMain) {
    for (const dir of await listSharedRootDirs(deps.cfg)) {
      if (memberDirs.has(dir)) continue;
      denyRules.push(...sharedRootDenySpecs(dir));
    }
  }
  const deny = renderAll(denyRules);
  const blockOutside = !self.isMain && blockOutsideReadsEnabled();
  const settings: DomainSeatSettings | null =
    deny.length === 0 && !blockOutside ? null : { permissions: { deny, ...(blockOutside ? { blockReadsOutsideWorkingDirectories: true } : {}) } };

  // ⑤ 提示段 + allowance
  const [domainViews, siblingViews] = await Promise.all([
    Promise.all(mountedDomains.map(async (d) => ({
      id: d.id,
      name: d.name,
      dir: d.dir,
      otherMembers: d.members.filter((m) => m !== projectId),
      entries: await domainEntriesOf(d.dir),
    }))),
    Promise.all(mountedSiblings.map(async (s) => ({ id: s.id, path: s.path, description: await projectOneLineDescription(s.path), entries: await domainEntriesOf(s.path) }))),
  ]);
  const view: DomainPromptView = {
    domains: domainViews,
    siblings: siblingViews,
    blocked: siblings
      .filter((s): s is typeof s & { reason: string } => !s.mounted && s.reason !== undefined)
      .map((s) => ({ id: s.id, reason: s.reason })),
  };
  const promptSection = buildDomainPromptSection(view);
  const allowanceLines: string[] = [];
  if (mountedDomains.length > 0) allowanceLines.push(DOMAIN_ALLOWANCE_LINE);
  if (mountedSiblings.length > 0) allowanceLines.push(SIBLING_ALLOWANCE_LINE);

  // 指纹只取**结构**输入（挂哪些目录、deny 了什么、域/兄弟的身份与挂载状态、引擎可执行性），不取提示段正文：
  // 正文里嵌着目录清单（大小 / 日期），席位自己往 LOG.md 追加一行就会改清单 —— 若把它算进指纹，
  // 每次域内写入都会让下一轮重建流（chat 席丢进程内上下文）。清单陈旧无害：正文本来就是现读；
  // 成员 / 开关的变化经 domainRevision 与结构字段照样触发重建。sharedRoot 的非成员 deny 集在 settings 里，
  // 别人建域 / 退役域 ⇒ deny 集变 ⇒ 指纹变 ⇒ 重建（管理面那边同时 bump domainRevision，双保险）。
  const structural = {
    addDirs,
    settings,
    domains: domains.map((d) => ({ id: d.id, name: d.name, members: d.members })),
    siblings: siblings.map((s) => ({ id: s.id, mounted: s.mounted, reason: s.reason ?? null })),
    enforceable,
  };
  const digest = createHash("sha256").update(JSON.stringify(structural)).digest("hex").slice(0, 16);
  return { addDirs, promptSection, allowanceLines, settings, denyRules, promptView: view, fingerprint: `${digest}|d${domainRevision()}`, domains, siblings };
}

/**
 * 交给席位的「Shared Domains」段（1-8）：段里点名的域目录 / 兄弟项目目录也是席位在工作机上打开的路径 —— 按 Studio 的布局写，拆分形态下
 * AI 读到的是 `<dataDir>/work-machine/shared/<域>` 这种名字。与 `domainSeatSettingsJson` 同一手法：上下文照旧按 Studio 视角算，
 * 渲染这一刻经 `pathOf`（席位传 `seatRulePath({ projectId })`）换成机器路径；不传 = Studio 视角（`promptSection` 本身）。
 */
export function domainSeatPromptSection(ctx: Pick<DomainSeatContext, "promptSection" | "promptView">, pathOf?: RulePathOf): string {
  return pathOf && ctx.promptView ? buildDomainPromptSection(ctx.promptView, pathOf) : ctx.promptSection;
}

/**
 * `--settings` 的全文（1-8）：从前落盘 `<dataDir>/engine-settings/<seat>-<projectId>.json`（目录 0755 / 文件 0644 给席位用户读），
 * 拆机之后 CLI 在工作机上读不到 Studio 的数据目录 —— 现在只渲染，会话在 spawn 前经接入端写进这只席位自己的临时区（seat-files.ts），
 * `--settings` 给工作机上的路径。ctx.settings 为 null（主项目 / 无规则）⇒ null（调用方不传 settings）。
 * `pathOf`（1-8 review major 2）：规则**内容**里的路径也是 CLI 在工作机上比对的 —— 三席传 `seatRulePath({ projectId })`（按接入端报的根
 * 换成机器路径；控制面路径交给远程工作机 ⇒ 那条不写）；不传 = Studio 视角（冒烟 / 母舰逐字节同旧）。
 */
export function domainSeatSettingsJson(ctx: DomainSeatContext, pathOf?: RulePathOf): string | null {
  if (!ctx.settings) return null;
  if (!pathOf) return JSON.stringify(ctx.settings, null, 2);
  const block = ctx.settings.permissions.blockReadsOutsideWorkingDirectories ? { blockReadsOutsideWorkingDirectories: true } : {};
  return JSON.stringify({ permissions: { deny: renderAll(ctx.denyRules ?? [], pathOf), ...block } }, null, 2);
}
