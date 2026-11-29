import { readdir, readFile, access } from "node:fs/promises";
import { resolve, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import type { SkillMeta, SkillResult, ToolDefinition } from "../shared/types.js";
import type { Skill, SkillContext, SkillRegistry as ISkillRegistry } from "./types.js";
import { createLayerLogger } from "../shared/logger.js";

const log = createLayerLogger("skill-registry");

/**
 * Skill Registry — discovers and manages skills from the skills/ directory.
 *
 * Convention:
 *   skills/<name>/skill.json  — metadata
 *   skills/<name>/index.ts    — entry point (exports `skill` object)
 *
 * Load order: try index.js first (compiled), then index.ts (dev/tsx).
 */
export class SkillRegistry implements ISkillRegistry {
  private skills = new Map<string, Skill>();
  /** Per-QA-project skill maps. Project skills shadow global on name conflict. */
  private projectSkills = new Map<string, Map<string, Skill>>();
  private skillsDir: string;

  constructor(skillsDir?: string) {
    this.skillsDir = skillsDir ?? resolve(process.cwd(), "skills");
  }

  /** Scan the skills/ directory and load all valid skills */
  async discover(): Promise<void> {
    await this.loadSkillsFromDir(this.skillsDir, this.skills, "global");
    log.info({ count: this.skills.size }, "Skill discovery complete");
  }

  /**
   * Discover skills under a QA project's `skills/` directory. These are scoped
   * to that project and only surfaced when a QA flow asks for `projectName`.
   */
  async discoverProject(projectName: string, projectSkillsDir: string): Promise<void> {
    const map = new Map<string, Skill>();
    const loaded = await this.loadSkillsFromDir(projectSkillsDir, map, `project:${projectName}`);
    if (loaded > 0) {
      this.projectSkills.set(projectName, map);
    }
  }

  /** Shared loader. Returns count of skills loaded into `target`. */
  private async loadSkillsFromDir(
    dir: string,
    target: Map<string, Skill>,
    scope: string,
  ): Promise<number> {
    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch {
      log.debug({ dir, scope }, "Skills directory not found, skipping discovery");
      return 0;
    }

    for (const entry of entries) {
      // Convention: skip support directories and dotfiles (e.g. _shared, .git)
      if (entry.startsWith("_") || entry.startsWith(".")) continue;

      const skillDir = join(dir, entry);
      const metaPath = join(skillDir, "skill.json");

      try {
        const metaText = await readFile(metaPath, "utf-8");
        const meta = JSON.parse(metaText) as SkillMeta;

        // T170 · skill.json 的 `enabled` 闸已废除 —— 三档策略层（Studio 侧
        // library/policy.ts）是全仓唯一的启停机制，这里不再看它。字段留在 json 里
        // 是死字段（本条不动 40+ 份 json），见 DESIGN.md「Skill discovery」。
        const modulePath = await this.resolveSkillModule(skillDir);
        if (!modulePath) {
          // Documentation-only marker skill (e.g. ones with only SKILL.md +
          // skill.json). Not registry-callable, but its skill.json is still
          // read by buildSkillsContext for the LLM-visible skill listing.
          log.debug({ skill: entry, scope }, "Skill has no entry point, treating as documentation-only marker");
          continue;
        }

        const moduleUrl = pathToFileURL(modulePath).href;
        const mod = (await import(moduleUrl)) as { default?: Skill; skill?: Skill };
        const skill = mod.default ?? mod.skill;

        if (!skill) {
          // 模块压根没导出 `default`/`skill` —— 它不是 registry 形态的 skill，而是被 handler
          // 直接 import 的 helper 模块（ai-common-bug / generate-images-in-cli / project-mode
          // 都是这一类）。T170 移除 `enabled` 闸后它们才走到这里，不该每次启动各刷一条 WARN。
          log.debug({ skill: entry, scope }, "Module exports no skill object, treating as helper module");
          continue;
        }
        if (typeof skill.execute !== "function") {
          // 导出了 skill 却缺 execute = 真的坏了，诊断力保留在 WARN。
          log.warn({ skill: entry, scope }, "Skill module missing execute function");
          continue;
        }

        skill.meta = meta;
        target.set(meta.name, skill);
        log.info({ skill: meta.name, version: meta.version, scope }, "Skill loaded");
      } catch (err) {
        log.warn({ skill: entry, scope, err }, "Failed to load skill");
      }
    }
    return target.size;
  }

  list(): SkillMeta[] {
    return [...this.skills.values()].map((s) => s.meta);
  }

  /**
   * List skills available to a specific QA project: global ∪ that project's skills.
   * On name collision, project skills win (they intentionally override globals).
   */
  listForProject(projectName?: string): SkillMeta[] {
    const merged = new Map<string, Skill>(this.skills);
    if (projectName) {
      const p = this.projectSkills.get(projectName);
      if (p) for (const [name, skill] of p) merged.set(name, skill);
    }
    return [...merged.values()].map((s) => s.meta);
  }

  get(name: string): Skill | undefined {
    return this.skills.get(name);
  }

  /** Resolve a skill name in project scope first, then global. */
  getForProject(projectName: string | undefined, name: string): Skill | undefined {
    if (projectName) {
      const p = this.projectSkills.get(projectName);
      if (p?.has(name)) return p.get(name);
    }
    return this.skills.get(name);
  }

  /**
   * Convert all loaded skills to LLM-compatible tool definitions.
   * These are passed to the AI model for function calling.
   */
  getToolDefinitions(): ToolDefinition[] {
    return [...this.skills.values()]
      .filter((s) => !SkillRegistry.isModeRestricted(s))
      .map((s) => ({
        name: s.meta.name,
        description: s.meta.description,
        parameters: s.meta.parameters,
      }));
  }

  /** Tool definitions scoped to a QA project (global ∪ project, project wins). */
  getToolDefinitionsForProject(projectName?: string): ToolDefinition[] {
    const merged = new Map<string, Skill>(this.skills);
    if (projectName) {
      const p = this.projectSkills.get(projectName);
      if (p) for (const [name, skill] of p) merged.set(name, skill);
    }
    return [...merged.values()]
      .filter((s) => !SkillRegistry.isModeRestricted(s))
      .map((s) => ({
        name: s.meta.name,
        description: s.meta.description,
        parameters: s.meta.parameters,
      }));
  }

  /** A skill with non-empty `restrict_to` is a mode-scoped feature skill —
   *  it must be invoked directly by its owning handler (e.g. DevHandler.runSkit),
   *  never surfaced as a generic LLM tool. */
  private static isModeRestricted(s: Skill): boolean {
    return Array.isArray(s.meta.restrict_to) && s.meta.restrict_to.length > 0;
  }

  /** Execute a skill by name with AbortController-based timeout */
  async execute(
    name: string,
    params: Record<string, unknown>,
    ctx: SkillContext,
  ): Promise<SkillResult> {
    const skill = this.skills.get(name);
    if (!skill) return { success: false, error: `Skill not found: ${name}` };
    return this.runSkill(name, skill, params, ctx);
  }

  /**
   * Execute a skill in the scope of a QA project: project skills take precedence
   * over global ones. Used by QaRoute Gemini tool dispatch.
   */
  async executeForProject(
    projectName: string,
    name: string,
    params: Record<string, unknown>,
    ctx: SkillContext,
  ): Promise<SkillResult> {
    const skill = this.getForProject(projectName, name);
    if (!skill) return { success: false, error: `Skill not found: ${name}` };
    return this.runSkill(name, skill, params, ctx);
  }

  private async runSkill(
    name: string,
    skill: Skill,
    params: Record<string, unknown>,
    ctx: SkillContext,
  ): Promise<SkillResult> {
    // Guard against malformed manifests: `timeout: 0` (or negative / NaN /
    // non-number) with plain `??` would mean an instant abort — treat anything
    // that isn't a positive finite number as the 30s default.
    const rawTimeout = skill.meta.timeout;
    const timeout =
      typeof rawTimeout === "number" && Number.isFinite(rawTimeout) && rawTimeout > 0
        ? rawTimeout
        : 30_000;
    const controller = new AbortController();
    const ctxWithSignal: SkillContext = { ...ctx, signal: controller.signal };

    const timer = setTimeout(() => {
      controller.abort(new Error(`Skill "${name}" timed out after ${timeout}ms`));
    }, timeout);

    // NOTE on abort semantics: JavaScript can't force-stop an async task.
    // When the timer fires we abort the signal and Promise.race rejects so
    // the CALLER moves on, but `skill.execute()` keeps running until it
    // naturally settles. Skills that own child_process / fetch handles must
    // listen on `ctx.signal` and kill them on abort (see SkillContext doc) —
    // otherwise the process work survives the registry's "timed out" reply.
    try {
      const result = await Promise.race([
        skill.execute(params, ctxWithSignal),
        new Promise<never>((_, reject) => {
          controller.signal.addEventListener("abort", () => {
            reject(controller.signal.reason ?? new Error(`Skill "${name}" aborted`));
          });
        }),
      ]);
      return result;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log.error(
        { skill: name, err: message, aborted: controller.signal.aborted, timedOut: controller.signal.aborted && (controller.signal.reason as Error | undefined)?.message?.includes("timed out") },
        "Skill execution failed",
      );
      return { success: false, error: message };
    } finally {
      clearTimeout(timer);
      if (!controller.signal.aborted) {
        controller.abort();
      }
    }
  }

  // ─── Internal ───────────────────────────────────────────────────────────

  /** Resolve which file to dynamically import for a skill, in this order:
   *
   *   1. `dist/<skillDir-relative-from-cwd>/index.js`
   *      Production preferred. Cross-skill imports inside the source TS use
   *      `.js` extensions (ESM contract) — those only resolve when we load the
   *      compiled .js sibling that actually exists at the imported path. If we
   *      loaded the source .ts directly, an import like `../news/index.js` from
   *      `skills/news-local-skill/index.ts` would 404 because there is no
   *      sibling `.js` next to the source.
   *
   *   2. `<skillDir>/index.js`
   *      In-place compiled output (rare — most skills don't have one in source).
   *
   *   3. `<skillDir>/index.ts`
   *      Dev fallback (tsx / Node 22+ native TS). Skills that don't cross-import
   *      from siblings still load fine here.
   */
  private async resolveSkillModule(skillDir: string): Promise<string | null> {
    const skillRel = relative(process.cwd(), skillDir);
    const distJs = join(process.cwd(), "dist", skillRel, "index.js");
    const sourceJs = join(skillDir, "index.js");
    const sourceTs = join(skillDir, "index.ts");

    for (const candidate of [distJs, sourceJs, sourceTs]) {
      try {
        await access(candidate);
        return candidate;
      } catch {
        // try next
      }
    }
    return null;
  }
}
