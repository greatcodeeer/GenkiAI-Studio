import type { SkillResult } from "../shared/types.js";
import type { SkillContext, CronAccess } from "./types.js";
import { SkillRegistry } from "./registry.js";
import { createLayerLogger } from "../shared/logger.js";

const log = createLayerLogger("executor");

/**
 * Skill Executor — high-level interface for running skills.
 * Wraps the registry with logging, metrics, and context building.
 */
export class SkillExecutor {
  /** Cron access injected into every SkillContext once wired (null until
   *  setCronAccess is called — e.g. never, in QA processes). */
  private cron: CronAccess | null = null;

  constructor(private registry: SkillRegistry) {}

  async initialize(): Promise<void> {
    await this.registry.discover();
    log.info("Executor initialized");
  }

  /**
   * Wire the cron service so skills can manage scheduled jobs through
   * `SkillContext.cron` (e.g. the schedule-reminder skill). CronAccess
   * structurally satisfies CronAccess — only schedule/cancel/list are
   * exposed to skills. Called from index.ts right after cron setup.
   */
  setCronAccess(svc: CronAccess): void {
    this.cron = svc;
    log.info("Cron service wired into skill contexts");
  }

  /** Inject cron access into a caller-built context (callers may override). */
  private withCron(ctx: SkillContext): SkillContext {
    if (!this.cron || ctx.cron) return ctx;
    return { ...ctx, cron: this.cron };
  }

  /** Run a skill and return its result. */
  async run(
    skillName: string,
    params: Record<string, unknown>,
    ctx: SkillContext,
  ): Promise<SkillResult> {
    const start = Date.now();
    log.info({ skill: skillName, params: Object.keys(params) }, "Executing skill");

    const result = await this.registry.execute(skillName, params, this.withCron(ctx));

    const elapsed = Date.now() - start;
    if (result.success) {
      log.info({ skill: skillName, elapsed }, "Skill completed successfully");
    } else {
      log.warn({ skill: skillName, elapsed, error: result.error }, "Skill completed with error");
    }

    return result;
  }

  /**
   * Run a skill in the scope of a QA project. Same shape as `run()` but resolves
   * project-local skills first, falling back to globals.
   */
  async runForProject(
    projectName: string,
    skillName: string,
    params: Record<string, unknown>,
    ctx: SkillContext,
  ): Promise<SkillResult> {
    const start = Date.now();
    log.info({ skill: skillName, project: projectName, params: Object.keys(params) }, "Executing skill (project scope)");

    const result = await this.registry.executeForProject(projectName, skillName, params, this.withCron(ctx));

    const elapsed = Date.now() - start;
    if (result.success) {
      log.info({ skill: skillName, project: projectName, elapsed }, "Skill completed successfully");
    } else {
      log.warn({ skill: skillName, project: projectName, elapsed, error: result.error }, "Skill completed with error");
    }

    return result;
  }

  /** Discover skills under a QA project's `skills/` directory. */
  async discoverProjectSkills(projectName: string, projectSkillsDir: string): Promise<void> {
    await this.registry.discoverProject(projectName, projectSkillsDir);
  }

  /** Check if a skill exists */
  hasSkill(name: string): boolean {
    return this.registry.get(name) !== undefined;
  }

  /** Get tool definitions for LLM function calling */
  getToolDefinitions() {
    return this.registry.getToolDefinitions();
  }

  /** Tool definitions scoped to a QA project (global ∪ project, project wins). */
  getToolDefinitionsForProject(projectName?: string) {
    return this.registry.getToolDefinitionsForProject(projectName);
  }

  /** List all available skills */
  listSkills() {
    return this.registry.list();
  }

  /** List skills available to a QA project (global ∪ project). */
  listSkillsForProject(projectName?: string) {
    return this.registry.listForProject(projectName);
  }
}
