/**
 * Per-CLI effort scales + resolution helpers.
 *
 * Used by:
 *   - dev-handler (channel-topic-driven CLI spawn — claude / codex per topic)
 *   - providers/claude-cli (regular chat path — claude only, no topic)
 *
 * Conventions:
 *   - Each scale is ordered **weakest → strongest**.
 *   - Topic field `effort:` accepts either a literal scale value (e.g. `max`,
 *     `xhigh`) — passed through unchanged — or a negative integer (`-1`,
 *     `-2`, …) — auto-resolves to the corresponding tier for whichever CLI
 *     is wired. `-1` = strongest, `-2` = second strongest, etc.
 *   - When the user doesn't set `effort:` in the topic (or there's no topic
 *     at all), the daemon falls back to `DEFAULT_EFFORT_INDEX` (= `-2`).
 *
 * To rename / add tiers, edit `EFFORT_SCALES` directly. To change the daemon
 * default, edit `DEFAULT_EFFORT_INDEX` here — every spawn site picks it up.
 */

export type CliType = "claude" | "codex";

export const EFFORT_SCALES = {
  claude: ["low", "medium", "high", "max"],
  codex: ["low", "medium", "high", "xhigh"],
} as const satisfies Record<CliType, readonly string[]>;

/** Negative back-index applied when the user hasn't pinned an explicit effort.
 *  `-2` = second strongest tier (= "high" on both scales today). */
export const DEFAULT_EFFORT_INDEX = -2;

/** Return the default effort value for `cliType` (= scale[DEFAULT_EFFORT_INDEX]). */
export function getDefaultEffort(cliType: CliType): string {
  return EFFORT_SCALES[cliType].at(DEFAULT_EFFORT_INDEX)!;
}

/** Resolve a raw topic-effort value against `cliType`'s scale.
 *
 *  - `"-1"` / `"-2"` / … → index from end of `EFFORT_SCALES[cliType]`. Falls
 *    back to the default if the index is out of range.
 *  - any other non-empty string → returned as-is (literal effort).
 *  - empty / undefined → the per-CLI default (`scale[DEFAULT_EFFORT_INDEX]`).
 *
 *  Always returns a non-empty string, so callers don't need to `??` again.
 */
export function resolveEffort(raw: string | undefined, cliType: CliType): string {
  const trimmed = raw?.trim();
  if (!trimmed) return getDefaultEffort(cliType);
  if (/^-\d+$/.test(trimmed)) {
    const idx = parseInt(trimmed, 10);
    return EFFORT_SCALES[cliType].at(idx) ?? getDefaultEffort(cliType);
  }
  return trimmed;
}
