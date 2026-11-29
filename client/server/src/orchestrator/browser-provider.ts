import type { RunPhase } from "@genkiai-studio/shared/types";

/**
 * Browser-required Auto-Run phases need an explicit provider contract. Without it, the
 * engine treats Studio Browser's empty instance list as the terminal state even when
 * the configured CloakBrowser backend (skills/cloak-browser, selected by CLOAK_HOST: the local
 * container on a tenant Space host, walle on the dev/mothership deployment) is healthy.
 */
export const BROWSER_PROVIDER_PROTOCOL = `
-- Auto-Run browser provider contract --
Apply this contract only when this phase's acceptance actually requires a real browser interaction (navigation, pointer, keyboard/touch, or visual observation). Non-browser phases MUST NOT probe either browser provider.
1. Try the requested/default Studio in-app Browser first.
2. If Studio Browser discovery/selection reports no usable instance, continue in THIS SAME PHASE: read \`skills/cloak-browser/SKILL.md\` and use its supported CloakBrowser/CDP path against the backend the seat environment already selects (CLOAK_HOST / CLOAK_PORT; never assume a specific host or the mothership topology). Use direct/no proxy unless the item explicitly requires one. A health/status response alone is not success: establish the browser session, perform the required real interaction, and close the session.
3. If CloakBrowser succeeds, finish the phase normally. Do not emit a blocked marker and do not ask for a manual retry.
4. Only if Studio Browser has no usable instance AND CloakBrowser health or CDP connection fails, fail closed without restarting either service. End with exactly this compact one-line marker (keep each error summary short and non-empty):
   AUTORUN_BLOCKED: BROWSER_PROVIDERS_UNAVAILABLE {"inApp":"<discovery/selection error>","cloak":"<health/CDP error>"}
Do not merge the two provider errors into a generic "Browser runtime unavailable" message.`;

const BLOCKER_PREFIX = "BROWSER_PROVIDERS_UNAVAILABLE ";
const ERROR_MAX = 120;

export interface BrowserProviderFailure {
  inApp: string;
  cloak: string;
}

export interface BrowserProviderBlockContext {
  projectId: string;
  itemId: string;
  turnId: string;
  phase: RunPhase;
}

function compactError(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const compact = value.replace(/\s+/g, " ").trim();
  if (!compact) return null;
  return compact.slice(0, ERROR_MAX);
}

/** Parse only the exact two-provider terminal emitted by the browser contract. */
export function parseBrowserProviderFailure(reason: string): BrowserProviderFailure | null {
  if (!reason.startsWith(BLOCKER_PREFIX)) return null;
  try {
    const raw = JSON.parse(reason.slice(BLOCKER_PREFIX.length)) as Record<string, unknown>;
    const inApp = compactError(raw.inApp);
    const cloak = compactError(raw.cloak);
    if (!inApp || !cloak) return null;
    return { inApp, cloak };
  } catch {
    return null;
  }
}

/**
 * Enrich the provider-local errors with the identities only the orchestrator knows.
 * The result is stored unchanged in queue error/runLog and in the single Auto-Run
 * terminal message, so an operator can attribute the failure without transcript joins.
 */
export function formatBrowserProviderBlock(
  context: BrowserProviderBlockContext,
  failure: BrowserProviderFailure,
): string {
  return `BLOCKED：${JSON.stringify({
    code: "browser_providers_unavailable",
    projectId: context.projectId,
    itemId: context.itemId,
    turnId: context.turnId,
    phase: context.phase,
    attempts: ["in-app", "cloak"],
    providers: {
      inApp: { status: "unavailable", error: failure.inApp },
      cloak: { status: "unavailable", error: failure.cloak },
    },
  })}`;
}
