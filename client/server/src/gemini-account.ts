import { dirname } from "node:path";
import type { CliAccountQuota } from "@genkiai-studio/shared/types";
import { activeAccount, providerMirror } from "./cli-credentials.js";

/**
 * Gemini accounts on the Studio side: a read-only view over the mirror, the third sibling of `claude-account.ts` and `codex-account.ts`.
 * Gemini accounts run on the Antigravity CLI (binary `agy`). The registry, the Google token file and the sign-in live on the work machine
 * and belong to the agent (client/agent/src/account-registry.ts, account-agy.ts, account-login.ts). The CLI keeps its state under `$HOME`:
 * an account is a home directory, and the agent starts every `agy` process of a seat with that `HOME`, chosen from `tag.account`.
 * The mirror is empty while the agent does not manage Gemini (`providerUnavailable` in cli-credentials.ts).
 */

export interface GeminiAccountEntry {
  id: string;
  label: string;
  /** The CLI state directory `<account home>/.gemini` (absolute path on the work machine). */
  dir: string;
  /** The account lives in the home directory of the agent's own user (the agent decides: shared `AccountView.isDefault`). The agent never
   *  seeds or adds such an account, and it refuses to start `agy` there: an account needs a directory of its own. */
  isDefault: boolean;
  exists: boolean;
  /** The Google account the CLI recorded in its token file at sign-in (the agent reads it and reports only the address). */
  email: string | null;
  /** The token file holds a refresh token. This is the sign-in evidence besides the email: an account can have no quota row (see `geminiAccountQuota`). */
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
 * The quota cell of a Gemini account row when the quota snapshot has no row for it. The agent reads the quota with `agy usage --json`
 * (agent `account-usage-agy.ts`), but an older agent, an account in the agent user's own home, or a snapshot that is not collected yet
 * gives no row. Then a signed-in account carries no quota (`null`), and an account without credentials carries the same `not_logged_in`
 * row the other providers use, so both clients show "not signed in".
 */
export function geminiAccountQuota(account: Pick<GeminiAccountEntry, "loggedIn">): CliAccountQuota | null {
  return account.loggedIn ? null : { ok: false, error: "not_logged_in", fiveHour: null, sevenDay: null, fable: null };
}

/** A POSIX shell word for `value`: as is when it has only safe characters, single-quoted otherwise. */
function shellWord(value: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * The command that signs this account in from a terminal (shown for copying). `HOME` is the account home: the CLI writes its token file
 * below it. `SSH_CONNECTION` makes the CLI store the token in that file at once instead of asking the OS keyring.
 * `AGY_CLI_DISABLE_AUTO_UPDATE=true` keeps this run from starting the CLI's own updater: Studio's updater replaces the binary.
 */
export function geminiLoginCommand(account: Pick<GeminiAccountEntry, "dir">): string {
  return `HOME=${shellWord(dirname(account.dir))} SSH_CONNECTION="127.0.0.1 0 127.0.0.1 0" AGY_CLI_DISABLE_AUTO_UPDATE=true agy acp --login`;
}
