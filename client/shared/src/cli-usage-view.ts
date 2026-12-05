import type { CliProviderAccountsMeta, CliUsageSnapshot, CliUsageTool, ServerMeta } from "./types.js";

/**
 * Status 的 QUOTA 卡只画「正在用的账号」的读数（Ethan 2026-10-09：web / iOS 切了 claude / codex 账号，Status 还显示之前的数据；
 * 新数据就算没有也要显示空，不沿用旧数据）。
 *
 * 读数卡自己带着属于哪个账号（`CliUsageTool.accountId`，T272）；账号面说现在用的是谁（`cliAccounts` 里 `inUse` 的那个，
 * 只有 T54 `claudeAccounts` 的旧服务端按 `effectiveConfigDir` 找）。两者对不上 ⇒ 这张卡换成空卡（`available:false`，两端画 `—`）。
 * 新账号的读数由切号后那一次 `refreshMeta` 带回来；新账号没有读数时服务端回的也是空卡。
 * 卡上没有 accountId（读数本来就空、或 T272 之前的服务端）、或账号面说不出在用谁 ⇒ 原样不动。没有要换的卡 ⇒ 返回同一个对象。
 */
export function cliUsageForActiveAccounts(meta: ServerMeta): ServerMeta {
  const usage = meta.cliUsage;
  if (!usage) return meta;
  const claude = inUseId(meta.cliAccounts?.claude) ?? legacyClaudeInUse(meta);
  const codex = inUseId(meta.cliAccounts?.codex);
  const gemini = inUseId(meta.cliAccounts?.gemini);
  const stale = (tool: CliUsageTool | undefined, active: string | null): boolean => !!tool?.accountId && !!active && tool.accountId !== active;
  const claudeStale = stale(usage.claudeCli, claude);
  const fableStale = stale(usage.claudeFable, claude);
  const codexStale = stale(usage.codexCli, codex);
  const geminiStale = stale(usage.geminiCli, gemini);
  if (!claudeStale && !fableStale && !codexStale && !geminiStale) return meta;
  const next: CliUsageSnapshot = {
    ...usage,
    claudeCli: claudeStale ? emptyUsageTool() : usage.claudeCli,
    codexCli: codexStale ? emptyUsageTool() : usage.codexCli,
    ...(usage.geminiCli ? { geminiCli: geminiStale ? emptyUsageTool() : usage.geminiCli } : {}),
  };
  // Fable 卡缺席 = 没有读数（服务端在账号没有 Fable 周窗时就不发这张卡）
  if (fableStale) delete next.claudeFable;
  return { ...meta, cliUsage: next };
}

function inUseId(p: CliProviderAccountsMeta | undefined): string | null {
  if (!p) return null;
  return p.accounts.find((a) => a.inUse)?.id ?? (p.active || null);
}

function legacyClaudeInUse(meta: ServerMeta): string | null {
  const c = meta.claudeAccounts;
  if (!c) return null;
  return c.accounts.find((a) => !!c.effectiveConfigDir && a.configDir === c.effectiveConfigDir)?.id ?? (c.active || null);
}

function emptyUsageTool(): CliUsageTool {
  return { available: false, fiveHour: { tokens: null, requests: 0, resetAt: null }, sevenDay: { tokens: null, requests: 0, resetAt: null } };
}
