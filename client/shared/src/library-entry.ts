/**
 * Library 编辑面（web 的 LibraryEntryModal / iOS 的 LibraryEntrySheet）共用的 env 文本框口径。
 * 服务端只回 env 的键名（值可能是凭据）。编辑面给每个已有键画一行 `KEY=••••••`：
 * 这一行原样提交 ⇒ 键进 `keepEnv`（服务端沿用原值）；改了值 ⇒ 进 `env`；删掉这一行 ⇒ 这个键没了。
 */

/** 「沿用原值」的占位值。 */
export const LIBRARY_ENV_KEEP = "••••••";

/** 编辑面 env 文本框的初值：每个已有键一行。 */
export function libraryEnvDraft(keys: readonly string[]): string {
  return keys.map((k) => `${k}=${LIBRARY_ENV_KEEP}`).join("\n");
}

/** `KEY=value` 每行 → `{ env, keepEnv }`。没有 `=` 的行忽略；同一个键后写的胜出。 */
export function parseLibraryEnv(text: string): { env: Record<string, string>; keepEnv: string[] } {
  const env: Record<string, string> = {};
  const keep = new Set<string>();
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    const at = line.indexOf("=");
    if (at <= 0) continue;
    const key = line.slice(0, at).trim();
    const value = line.slice(at + 1).trim();
    if (!key) continue;
    if (value === LIBRARY_ENV_KEEP) {
      keep.add(key);
      delete env[key];
    } else {
      env[key] = value;
      keep.delete(key);
    }
  }
  return { env, keepEnv: [...keep] };
}
