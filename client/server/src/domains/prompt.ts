/**
 * 三席共用的「Shared Domains」提示段（2026-09-17 Ethan 拍板直改）—— 纯字符串构造，无 IO，
 * 冒烟不用 spawn 就能断文本。文本是合同：定位句 + 顶层清单（内容按需再读）+ 规则 + 兄弟项目只读参考。
 *
 * IO 部分（顶层清单、项目一句话描述）在本文件里以独立函数暴露，seat.ts 组装成 view 再喂给 builder。
 */
import { join } from "node:path";
import { unitFsFor } from "../units/fs.js";
import { listTopLevelEntries, type DomainDirEntry } from "./dir.js";

/** 顶层清单最多列多少条，其余折成 "… (+N more)"。 */
export const DOMAIN_LISTING_CAP = 24;
export const DOMAIN_DESCRIPTION_CLIP = 120;

export interface DomainPromptDomainView {
  id: string;
  name: string;
  /** 绝对路径。 */
  dir: string;
  /** 其余成员项目 id（不含本项目）。 */
  otherMembers: string[];
  entries: DomainDirEntry[];
}

export interface DomainPromptSiblingView {
  id: string;
  /** 绝对路径。 */
  path: string;
  description: string;
  entries: DomainDirEntry[];
}

/** enforceable=false 时每个兄弟的 reason 原文（2026-09-17 review #9）。 */
export const UNENFORCEABLE_SIBLING_REASON = "no read-only enforcement on this engine";

export interface DomainPromptView {
  domains: DomainPromptDomainView[];
  /** 真挂上的兄弟项目。 */
  siblings: DomainPromptSiblingView[];
  /** 没挂上的兄弟项目：引擎不执行只读 deny（Codex：settings 不读、addDirs 即可写工作区根 ⇒ 不挂）。 */
  blocked: Array<{ id: string; reason: string }>;
}

function fmtSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function fmtDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** `"<name> — <size> · <YYYY-MM-DD>"`（文件）/ `"<name>/"`（目录），逗号相连，超帽折成 "… (+N more)"。空 ⇒ "(empty)"。 */
export function formatDomainEntries(entries: DomainDirEntry[], cap = DOMAIN_LISTING_CAP): string {
  if (entries.length === 0) return "(empty)";
  const shown = entries.slice(0, cap).map((e) => (e.kind === "dir" ? `${e.name}/` : `${e.name} — ${fmtSize(e.size)} · ${fmtDate(e.mtime)}`));
  const more = entries.length - shown.length;
  return more > 0 ? `${shown.join(", ")}, … (+${more} more)` : shown.join(", ");
}

/** 项目一句话描述：STATUS.md 第一行非空非标题行 > DESIGN.md 第一个标题（去 #）> "(no description)"；截 120。 */
export async function projectOneLineDescription(projectPath: string): Promise<string> {
  const clip = (s: string): string => (s.length > DOMAIN_DESCRIPTION_CLIP ? `${s.slice(0, DOMAIN_DESCRIPTION_CLIP - 1)}…` : s);
  // 2026-09-24 uid 隔离：读的是**兄弟项目**的树 ⇒ 经该项目单元的助手（`unitFsFor(projectPath)`；关着 = 平台直连）
  const fs = unitFsFor(projectPath);
  try {
    const status = join(projectPath, "STATUS.md");
    if (await fs.exists(status)) {
      for (const raw of (await fs.readFile(status, "utf8")).split("\n")) {
        const line = raw.trim();
        if (!line || line.startsWith("#")) continue;
        return clip(line);
      }
    }
  } catch {
    /* 读不了当没有 */
  }
  try {
    const design = join(projectPath, "DESIGN.md");
    if (await fs.exists(design)) {
      for (const raw of (await fs.readFile(design, "utf8")).split("\n")) {
        const line = raw.trim();
        if (!line.startsWith("#")) continue;
        const title = line.replace(/^#+\s*/, "").trim();
        if (title) return clip(title);
      }
    }
  } catch {
    /* 同上 */
  }
  return "(no description)";
}

/** IO 便利：给 seat.ts 用的 view 组装件（顶层清单）。 */
export function domainEntriesOf(dir: string): Promise<DomainDirEntry[]> {
  return listTopLevelEntries(dir);
}

const DOMAIN_RULES = `Rules:
- Credentials: check \`./KEYS.md\` (this project) first, then each domain's \`KEYS.md\`; a local entry wins on conflict. Read them only when a task needs credentials.
- Secrets or facts that concern the whole domain go into the domain's \`KEYS.md\` / \`CONTEXT.md\`, not into this project's files; then append one line to that domain's \`LOG.md\`: \`YYYY-MM-DD · <this project id> · <what changed>\`.
- Never copy domain secrets into tracked files, logs, summaries, or chat replies.
- Before touching a shared contract (API, schema, credential rotation), read \`LOG.md\`; it tells you what sibling projects changed.`;

/**
 * 同域建议（T293）：域里还有别的成员项目时才随 Rules 渲染。从前席位用 Claude Code 自带的跨会话 SendMessage 直连对方席位，
 * Studio 看不见那条线（目标聊天里没消息、不开轮、轮外 ask 卡 409）；现在走 Studio 自己的 `genkiai-suggest`（`/internal/suggest/*`），
 * 跨会话那层在席位环境里由 `CLAUDE_CODE_HARBOR_KITE=0` 关掉（cli-session.ts）。
 */
const SUGGEST_RULE = `- To send a suggestion to a member project, run \`genkiai-suggest targets\`, then \`genkiai-suggest send --to <project id> --body-file <file>\`. The suggestion appears in that project's chat as a GenkiAI message, and that project answers it in its own turn. SendMessage does not reach other projects' sessions.`;

const SIBLING_USE = `Use ls / grep / Read there when you need their code or artifacts. Never edit them, never read their secrets (KEYS.md, .env*, key and credential files, .git/, .aws/, .ssh/) or data/, never run their pm2 processes, builds or scripts that mutate them. These limits are enforced by permission rules.`;

/**
 * 「## Shared Domains」段。没有域且没有兄弟（挂上的或被拦的）⇒ 空串（整段不注入）。
 * 文本逐字是合同（smoke:shared-domains 断它）。
 * `pathOf`（1-8）：段里点名的域目录 / 兄弟项目目录换成席位那台机器上的路径（席位传 `seatRulePath({ projectId })`，经 seat.ts
 * `domainSeatPromptSection`）；null ⇒ 那一块不写。缺省 = 原样（view 里的 Studio 视角路径）。
 */
export function buildDomainPromptSection(view: DomainPromptView, pathOf: (studioAbs: string) => string | null = (p) => p): string {
  if (view.domains.length === 0 && view.siblings.length === 0 && view.blocked.length === 0) return "";
  const parts: string[] = [];
  parts.push(
    `## Shared Domains\nThis project belongs to shared domain(s) with other projects. Each domain directory below is mounted for you (read/write) and holds what those projects jointly own.`,
  );
  for (const d of view.domains) {
    const dir = pathOf(d.dir);
    if (dir === null) continue;
    const withWhom = d.otherMembers.length ? d.otherMembers.join(", ") : "(no other members yet)";
    parts.push(`### Domain: ${d.name} — with ${withWhom}\n\`${dir}\` (read/write; git-tracked locally, never pushed)\nFiles: ${formatDomainEntries(d.entries)}`);
  }
  parts.push(view.domains.some((d) => d.otherMembers.length > 0) ? `${DOMAIN_RULES}\n${SUGGEST_RULE}` : DOMAIN_RULES);
  if (view.siblings.length > 0 || view.blocked.length > 0) {
    const lines: string[] = ["### Sibling projects (read-only reference)"];
    for (const s of view.siblings) {
      const at = pathOf(s.path);
      if (at === null) continue;
      lines.push(`- ${s.id}  \`${at}\` — ${s.description}; top level: ${formatDomainEntries(s.entries)}; KEYS.md (off-limits)`);
    }
    if (lines.length > 1) lines.push(SIBLING_USE); // 至少写出了一个挂上的兄弟
    // "These limits are enforced by permission rules." 只随挂上的兄弟渲染（上一行）—— enforceable=false 时没有挂上的
    // 兄弟，那句自然消失，不会再对 Codex 席撒谎（2026-09-17 review #9）。
    for (const b of view.blocked) lines.push(`Not mounted: ${b.id} — ${b.reason}`);
    parts.push(lines.join("\n"));
  }
  return parts.join("\n\n");
}

/** 链接审批卡上的 cross-read 一行（中英各一句；与 web Library → Shared 勾选框下的说明同义）。 */
export function crossReadCardLine(on: boolean): string {
  return on
    ? "跨读 / Cross-read: on — 成员项目能互相读取整个项目（只读）/ member projects can read each other's whole project (read-only)"
    : "跨读 / Cross-read: off — 成员项目之间只共用本域目录里的配置 / member projects share only this domain's folder";
}

/** 权限段里的两行 allowance（两空格缩进的子弹，追加在 restrictions() 的库行之后）。 */
export const DOMAIN_ALLOWANCE_LINE = `  - Reading and writing the shared-domain directories listed under "Shared Domains"`;
export const SIBLING_ALLOWANCE_LINE = `  - Reading the sibling project directories listed under "Sibling projects" (read-only; their KEYS.md, .env*, key and credential files, .git/, .aws/, .ssh/ and data/ are denied)`;
