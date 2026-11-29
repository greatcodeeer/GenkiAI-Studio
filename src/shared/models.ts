/** Single source of truth for CLI subprocess model IDs across the main
 *  daemon. Bump here to upgrade the daemon-wide CLI tier — every `src/`
 *  Claude / Codex spawn site (ClaudeCliProvider chat pool, CliStreamSession
 *  default, dev-handler project / GenkiAI-main / housekeeper / deepcall /
 *  image / qa-config routes, skit-batch-worker) imports these constants,
 *  and `scripts/test-deepcall-clis.ts` (deepcall A/B harness) imports them
 *  too so the reproducer tracks production.
 *
 *  Known fork exceptions — tracked spawn sites that intentionally do NOT
 *  import this file. **Check them when bumping below, but none of them
 *  follows this tier automatically — each has its own policy:**
 *    - `remote-agent/server.ts` — has its own tsconfig (`rootDir: "."`,
 *      `include: ["server.ts"]`) and ships as an independent pm2 deploy
 *      unit (EC2 / remote host). Crossing the rootDir boundary would break
 *      the build. **Deliberately pinned to `claude-fable-5`** (its own
 *      cost/latency envelope, not this daemon's tier) — do not lockstep-bump
 *      it here; ENV overrides (`GENKIAI_CLAUDE_MODEL` / `GENKIAI_CODEX_MODEL`) do per-host pinning.
 *    - `skills/review/cli.mjs` and `skills/bugfinder/cli.mjs` — read Studio's
 *      shared model-catalog.json (Claude or Codex); the project's Review
 *      setting supplies their model/effort. Nothing in `src/` spawns Codex,
 *      so there is no Codex constant here. */
export const CLAUDE_CLI_MODEL = "claude-opus-5-5";
