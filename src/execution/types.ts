import type { SkillMeta, SkillResult, ToolDefinition, CronJob, CronAction } from "../shared/types.js";
import type { IntelligenceLayer } from "../intelligence/types.js";
import type { Config } from "../shared/config.js";

/**
 * Minimal cron access surfaced to skills — mapped onto CronService (which
 * structurally satisfies this interface; see SkillExecutor.setCronService).
 * Lets a skill create / list / cancel scheduled jobs without holding the
 * full service.
 */
export interface CronAccess {
  /** Create a job. Validates the cron expression — throws when invalid. */
  schedule(name: string, cronExpr: string, action: CronAction): Promise<CronJob>;
  /** Stop + delete a job. Returns false when the id is unknown. */
  cancel(jobId: string): Promise<boolean>;
  /** All registered jobs (callers filter, e.g. by their own sessionKey). */
  list(): CronJob[];
}

/** Context passed to skills during execution */
export interface SkillContext {
  sessionKey: string;
  config: Config;
  intelligence: IntelligenceLayer;
  storage: StorageAccess;
  /** Per-project config (historical: per-QA-project config.json) when the
   *  skill is invoked from a QA route. Lets skills read project-scoped
   *  overrides (e.g. customer-specific xAI key) without touching the global
   *  root config. Undefined for non-QA invocations. */
  projectConfig?: Record<string, unknown>;
  /** Cron job access (schedule / list / cancel) — injected by SkillExecutor
   *  when the host process wired a CronService via setCronService (the main
   *  daemon does). Undefined where no cron exists (e.g. QA processes); skills
   *  must handle absence with a clean error. */
  cron?: CronAccess;
  /** Abort signal fired when the skill exceeds its `meta.timeout` budget (or
   *  the caller cancels). JavaScript can't kill an async task from the
   *  outside, so honoring this is a HARD CONTRACT for any skill that spawns
   *  child processes, opens long-lived sockets, or runs lengthy CPU work:
   *    - Pass `signal` to every `fetch()` / `AbortController`-aware API call.
   *    - For `spawn()` child processes, register
   *      `signal.addEventListener("abort", () => child.kill("SIGTERM"))`.
   *    - Inside loops, check `signal.aborted` between iterations and `return`
   *      early.
   *  Skills that ignore the signal will leak child processes / sockets when
   *  they hit timeout, because the registry can only reject the caller's
   *  promise — it cannot reach into the skill's work. */
  signal?: AbortSignal;
}

/** Minimal storage access for skills */
export interface StorageAccess {
  recall(query: string, sessionKey: string, userId: string): Promise<unknown>;
  sessionAppend(sessionKey: string, content: string): Promise<void>;
}

/** Skill module — each skill directory exports this */
export interface Skill {
  meta: SkillMeta;
  execute(
    params: Record<string, unknown>,
    context: SkillContext,
  ): Promise<SkillResult>;
}

/** Skill registry interface */
export interface SkillRegistry {
  discover(): Promise<void>;
  discoverProject(projectName: string, projectSkillsDir: string): Promise<void>;
  list(): SkillMeta[];
  listForProject(projectName?: string): SkillMeta[];
  getToolDefinitions(): ToolDefinition[];
  getToolDefinitionsForProject(projectName?: string): ToolDefinition[];
  execute(
    name: string,
    params: Record<string, unknown>,
    ctx: SkillContext,
  ): Promise<SkillResult>;
  executeForProject(
    projectName: string,
    name: string,
    params: Record<string, unknown>,
    ctx: SkillContext,
  ): Promise<SkillResult>;
  get(name: string): Skill | undefined;
  getForProject(projectName: string | undefined, name: string): Skill | undefined;
}
