/**
 * 账号表在哪种计费方式下列哪几家（web 的 AI BILLING 块用；iOS `CliLoginRules.accountPlatforms` 同一条规则，cli-login 金样对照）。
 *
 * - API KEY（`platform`）：AI 走本 Space 的 key，Claude / Codex 不要账号；Gemini 的席位却总跑在绑定的 Google 账号上，
 *   所以只列 Gemini —— 服务端给了 gemini 那一段且这台机器上能用才列，否则一家都不列（`[]`，同没有账号表）。
 * - Subscription / 还没选 / 老服务端：不限（`null` = 服务端给了的每一家）。
 *
 * 只引类型：金样生成器（`client/shared/scripts/goldens/cli-login.ts`）直接跑这个文件。
 */
import type { AiBillingMode, CliAccountProvider, CliAccountsMeta } from "@genkiai-studio/shared";

export function cliAccountPlatformsFor(mode: AiBillingMode | null | undefined, accounts: CliAccountsMeta | null | undefined): CliAccountProvider[] | null {
  if (mode !== "platform") return null;
  const gemini = accounts?.gemini;
  return gemini && gemini.unavailable === undefined ? ["gemini"] : [];
}
