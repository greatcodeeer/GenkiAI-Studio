import { dirname } from "node:path";
import type { CliAccountQuota } from "@genkiai-studio/shared/types";
import { activeAccount, providerMirror } from "./cli-credentials.js";

/**
 * Gemini accounts on the Studio side: a read-only view over the mirror, the third sibling of `claude-account.ts` and `codex-account.ts`.
 * The registry, the Google OAuth credentials and the sign-in run on the work machine and belong to the agent
 * (client/agent/src/account-registry.ts, account-login.ts). A seat's `GEMINI_CLI_HOME` is set by the agent from `tag.account` when it spawns.
 * The mirror is empty while the agent does not manage Gemini (`providerUnavailable` in cli-credentials.ts).
 */

export interface GeminiAccountEntry {
  id: string;
  label: string;
  /** The CLI state directory `<GEMINI_CLI_HOME>/.gemini` (absolute path on the work machine). */
  dir: string;
  /** The account lives in the machine's own home directory (the agent decides: shared `AccountView.isDefault`). The agent never seeds or
   *  adds such an account: like `~/.claude` / `~/.codex`, the default `~/.gemini` stays empty and is no seat identity. */
  isDefault: boolean;
  exists: boolean;
  /** The Google account the CLI recorded at sign-in (the agent reads it and reports only the address). */
  email: string | null;
  /** The credential file is present. Gemini has no quota reading, so this is the only sign-in evidence besides the email. */
  loggedIn: boolean;
}

export interface GeminiAccountState {
  active: string;
  accounts: GeminiAccountEntry[];
}

/** Mirror → entries. No mirror (the agent never answered, or it does not manage Gemini) ⇒ empty list. */
export function readGeminiAccounts(): GeminiAccountState {
  const p = providerMirror("gemini");
  if (!p) return { active: "", accounts: [] };
  return { active: p.active, accounts: p.accounts.map((a) => ({ id: a.id, label: a.label, dir: a.dir, isDefault: a.isDefault, exists: a.exists, email: a.email, loggedIn: a.loggedIn })) };
}

/** State directory of the active account in the mirror; no mirror ⇒ null. */
export function currentGeminiDir(): string | null {
  return activeAccount("gemini")?.dir ?? null;
}

/**
 * The quota cell of a Gemini account row. Gemini has no usage reading: a signed-in account carries no quota (`null`),
 * an account without credentials carries the same `not_logged_in` row the other providers use, so both clients show "not signed in".
 */
export function geminiAccountQuota(account: Pick<GeminiAccountEntry, "loggedIn">): CliAccountQuota | null {
  return account.loggedIn ? null : { ok: false, error: "not_logged_in", fiveHour: null, sevenDay: null, fable: null };
}

/** The command that signs this account in from a terminal (shown for copying). `NO_BROWSER` makes the CLI print the link instead of opening a browser. */
export function geminiLoginCommand(account: Pick<GeminiAccountEntry, "dir" | "isDefault">): string {
  return account.isDefault ? "NO_BROWSER=true gemini" : `GEMINI_CLI_HOME=${dirname(account.dir)} NO_BROWSER=true gemini`;
}
