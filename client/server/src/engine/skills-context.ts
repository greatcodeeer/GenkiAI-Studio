/**
 * Skills 上下文注入 — 把 skills 清单格式化进各席位的系统提示。
 *
 * T165 起**成员资格不在这里算**：哪些 skill 在场由 library/policy.ts 的生效集合
 * （目录扫描 ∩ 主管理员档位 ∩ 租户勾选）唯一决定 —— 这里只做绿线允许的展示加工：
 * restrict_to 的席位 scope 裁剪、清单排版、文档路径拼接。旧的单根 scan 与
 * STUDIO_HOST_BLACKLIST 已被策略层吸收（双根扫描 + 「不进面板」档）。
 */
import { libraryPolicy, type SkillEntry } from "../library/policy.js";

/**
 * 提示词里点名路径的翻译器（席位传 `seatRulePath({ projectId })`：Studio 视角 → 席位那台机器上的路径；那台机器上没有 ⇒ null ⇒ 那几条不写）。
 * 缺省 = 原样（冒烟 / 母舰逐字节同旧）。
 */
export type PromptPathOf = (studioAbs: string) => string | null;

/** restrict_to 是 prompt inventory 的硬边界：普通项目只见 project，主项目见 project+main。 */
function scopeFilter(scope: "project" | "main") {
  return (entry: SkillEntry): boolean => {
    if (entry.restrictTo.length === 0) return true;
    if (scope === "main") return entry.restrictTo.includes("main") || entry.restrictTo.includes("project");
    return entry.restrictTo.includes("project");
  };
}

function formatSkillsContext(entries: SkillEntry[], heading = "## Available Skills (skills/)", includeReminders = true): string {
  if (entries.length === 0) return "";
  const lines = entries.map((e) => {
    // 文档路径按条目自己的根拼（自定义 skill 住 repo 外的自定义根，不在 skillsRoot 下）
    const doc = e.hasSkillMd ? ` (see \`${e.root}/${e.slug}/SKILL.md\` for the workflow)` : "";
    return `- **${e.name}** — ${e.description}${doc}`;
  });
  const base = `${heading}
Trigger these skills by **semantic intent**, not keyword matching. When a skill applies, first \`Read\` its SKILL.md and **follow the workflow strictly**. Do not bypass it from memory:

${lines.join("\n")}`;
  if (!includeReminders) return base;
  const reviewEntry = entries.find((e) => e.slug === "review");
  const bugfinderEntry = entries.find((e) => e.slug === "bugfinder");
  if (!reviewEntry || !bugfinderEntry) return base;
  return `${base}

Important reminders — review & bugfinder (trigger on SEMANTIC INTENT, not keywords):
- **review skill**: whenever the user's intent is a critical look at the current working tree / staged diff — "review my change", "double-check this", "can I commit this?", "look over what I just wrote", or any equivalent phrasing in any language — immediately read \`${reviewEntry.root}/review/SKILL.md\` and follow its full flow. Do NOT review it yourself: independent Codex review + your verification is the entire value.
- **bugfinder skill**: when the user wants a bug's TRUE root cause dug out independently — "find the real root cause", "don't just patch it, figure out why", "dig into what's actually breaking", or when the debugging is going in circles / the surface explanation smells wrong — read \`${bugfinderEntry.root}/bugfinder/SKILL.md\` and follow it. That flow locates only; it never edits code. review audits an uncommitted diff; bugfinder hunts one symptom across the whole codebase — they don't compete.
- NOT triggers: "fix this bug" (a task), "explain this code" (an explanation), "run the tests" (an action).
- When ambiguous, lean toward triggering — both skills open with an ask_user confirmation button, so a false trigger costs the user one click; silently substituting your own review/investigation loses the independent perspective, which is the real damage.`;
}

/**
 * 2026-09-10 · **怎么给这台 Space 装一个新的 skill / MCP**（Ethan：项目会话里要能继续安装）。
 *
 * 从前席位对此一无所知：自定义根既写不进（在 `/opt/genkiai-studio/data` 下、属主 genkiai-svc），
 * 提示词里也从没说过它在哪、什么格式 —— 于是「在会话里装一个 figma MCP」只能靠猜，
 * 猜出来的往往是一张并不存在的"安装卡"。现在落点在租户根的 library-custom 下、席位写得进（隔离开着时是自己单元的私有根），这一段把路径与格式说清楚。
 * 两个根都取不到（母舰/开发态没配）就整段不注入，绝不给一条走不通的指路。
 */
export function buildLibraryInstallContext(provider: "claude" | "codex" | "gemini" = "claude", unit: string | null = null, toMachine?: PromptPathOf): string {
  const policy = libraryPolicy();
  const at = toMachine ?? ((p: string) => p);
  // 5-2 · 段里点名的四个根都是席位在它那台机器上写的路径（经 toMachine）；任何一个拼不出 ⇒ 整段不注入（不给走不通的指路）
  const publicSkillsRoot = policy.customSkillsRoot() && at(policy.customSkillsRoot()!);
  const publicMcpRoot = policy.customMcpRoot() && at(policy.customMcpRoot()!);
  if (!publicSkillsRoot || !publicMcpRoot) return "";
  // W7（决议 41 ②）· 隔离开着：席位写自己的私有根（公共根归 genkiai-svc、席位只读，Space 级条目由 owner 在 Library 面板装）；
  // 没有单元（开关关 / 主项目）⇒ 公共根即写落点，文字与从前逐字相同。
  const privateSkillsRoot = policy.privateSkillsRootOf(unit);
  const privateMcpRoot = policy.privateMcpRootOf(unit);
  const isPrivate = !!(privateSkillsRoot && privateMcpRoot);
  const skillsRoot = privateSkillsRoot ? at(privateSkillsRoot) : publicSkillsRoot;
  const mcpRoot = privateMcpRoot ? at(privateMcpRoot) : publicMcpRoot;
  if (!skillsRoot || !mcpRoot) return "";
  const where = isPrivate
    ? `Custom entries live outside the platform release tree, so a self-update never wipes them. This seat installs into its own **private** roots (owned by your seat user; no other seat can see them). The Space-wide roots \`${publicSkillsRoot}\` / \`${publicMcpRoot}\` are read-only for seats — entries there are installed by the Space owner in Library → Skills / MCP:`
    : `Custom entries live outside the platform release tree, so a self-update never wipes them. Both roots are writable from your seat:`;
  const visibility = isPrivate
    ? `Slug rules: lowercase letters/digits/dots/dashes, max 64, and it must not collide with a built-in or Space-wide entry (a private entry with a colliding slug is ignored). A private entry is yours alone: it does not appear in Library → Skills / MCP, needs no tier or toggle, and reaches the next seat turn — the current turn keeps the MCP servers it started with, so an MCP install takes effect on the **next** turn, not this one.`
    : `Slug rules: lowercase letters/digits/dots/dashes, max 64, and it must not collide with a built-in entry. A new entry shows up in Library → Skills / MCP as \`custom\`, defaults to the *allowed* tier (on by default), and reaches the next seat turn — the current turn keeps the MCP servers it started with, so an MCP install takes effect on the **next** turn, not this one.`;
  // 2026-09-10 · **按引擎分叉最后一段**：Codex 有自己的 curated 插件市场（figma / github / notion …），
  // 席位用内置 `request_plugin_install` 发起，Studio 把它变成聊天里的确认卡（engine/codex-plugin-install.ts）。
  // Claude 没有这条通道，"没有安装卡"那句对它仍然成立 —— 两段不能混：给 Codex 席说"没有卡"，它就会
  // 像 olaf369 那样把自己工具的回执解释成"平台的卡坏了"。
  // Gemini（与 Claude 一样）没有 curated 插件通道：装 skill / MCP 就是上面两次写文件，收尾用同一句「没有安装卡」。
  const closing =
    provider === "codex"
      ? `Codex curated plugins (Figma, GitHub, Notion, … — the \`<recommended_plugins>\` list you are given) are a separate channel: call your built-in \`request_plugin_install\` tool **once** and wait. Studio turns that request into a confirmation card in this chat (only the Space owner/admin can answer it); if the plugin needs authorization, Studio then posts an authorization link and a second card. Do not retry \`request_plugin_install\` in a loop and never say a "plugin install card failed to render" — the card is this chat's ask card, and a declined card is a human decision. Anything that is not a curated plugin (a custom MCP server, a skill) is installed by the two file writes above.`
      : `There is no "install card" popup in Studio: installing is exactly the two file writes above (or the human doing it by hand in Library → Skills / MCP). Never tell the user to wait for a card.`;
  return `## Installing a new skill or MCP server on this Space

${where}

- **Skill** — create \`${skillsRoot}/<slug>/skill.json\` (\`{"name": "...", "description": "..."}\`) plus \`SKILL.md\` holding the workflow.
- **MCP server** — create \`${mcpRoot}/<slug>.json\` (\`{"command": "npx", "args": ["-y", "some-mcp"], "env": {...}, "description": "..."}\`). The server is spawned by the CLI under your own seat user, so it can do exactly what you can.

${visibility}

${closing}`;
}

/**
 * 1-8 · SKILL.md 指针按席位那台机器的布局写：条目的根（Studio 视角）经 `toMachine`（席位传 `seatRulePath({ projectId })`）换成机器路径；
 * 那台机器上没有的根（null）⇒ 那几条不列（列了是死指针）。
 */
function onSeatMachine(entries: SkillEntry[], toMachine: PromptPathOf): SkillEntry[] {
  return entries.flatMap((e) => {
    const root = toMachine(e.root);
    return root === null ? [] : [{ ...e, root }];
  });
}

/** 引擎席的完整清单（生效集合 → scope 裁剪 → 排版）。`toMachine` 缺省 = 原样（冒烟 / 母舰逐字节同旧）。 */
export function buildSkillsContext(skillsRoot: string, scope: "project" | "main" = "project", unit: string | null = null, toMachine?: PromptPathOf): string {
  const entries = libraryPolicy().effectiveSkills(skillsRoot, unit).filter(scopeFilter(scope));
  return formatSkillsContext(toMachine ? onSeatMachine(entries, toMachine) : entries);
}

/** chat / staff 席的紧凑清单（同一生效集合，不带 review/bugfinder 长提醒）。
 *  `readableRoots` 给了就按它裁剪条目（rubric 绿线1 的席位裁剪）：staff 的工具沙箱是
 *  fail-closed 的，读不到某个根时列它的条目 = 死指针（review#1 [0]）。 */
export function buildChatSkillsContext(skillsRoot: string, scope: "project" | "main" = "project", opts?: { readableRoots?: string[]; unit?: string | null; toMachine?: PromptPathOf }): string {
  const entries = libraryPolicy()
    .effectiveSkills(skillsRoot, opts?.unit ?? null)
    .filter(scopeFilter(scope))
    .filter((e) => !opts?.readableRoots || opts.readableRoots.includes(e.root));
  return formatSkillsContext(opts?.toMachine ? onSeatMachine(entries, opts.toMachine) : entries, "## Available Skills (skills/)", false);
}

/** ChatAssistant 主项目专用：只注 main 专用项（proactive 语义），避免把全表再抄一遍。 */
export function buildMainOnlySkillsContext(skillsRoot: string, toMachine?: PromptPathOf): string {
  const all = libraryPolicy()
    .effectiveSkills(skillsRoot)
    .filter((entry) => entry.restrictTo.includes("main"));
  const entries = toMachine ? onSeatMachine(all, toMachine) : all;
  if (entries.length === 0) return "";
  const context = formatSkillsContext(entries, "## Main-project proactive skills", false);
  return `${context}\n\nThese main-only skills are proactive: when their evidence trigger occurs in the current turn, execute them without waiting for a human request or confirmation.`;
}
