import { ACCOUNT_ID_RE } from "@genkiai-studio/shared/agent-protocol";
import { activeAccount, providerMirror } from "./cli-credentials.js";

/**
 * Claude 账号在 Studio 这一侧的**只读视图**（工作包 2-8，E11 / C13）。
 *
 * 2-8 之前这里是注册表本身（`claude-account.json` 的读写、setup-token 原文、`injectClaudeConfigDir` 改写 process.env）。现在注册表与令牌只在工作机、
 * 归接入端（client/agent/src/account-registry.ts）；Studio 读的是 cli-credentials.ts 的镜像（接入端 `account.list` 的回执：没有令牌原文）。
 * 「claude 跑在哪个配置目录」也由接入端在起席位那一刻按 `tag.account` 定（account.ts `seatCredentials`）—— Studio 不再改写自己的 process.env，
 * `currentClaudeConfigDir()` 只是镜像里活跃账号的目录（日志归因 / 额度归属用）。
 */

export type ClaudeAccountId = string;

export interface ClaudeAccountEntry {
  id: ClaudeAccountId;
  label: string;
  /** 工作机上的绝对路径（接入端报的）。 */
  configDir: string;
  /** 这台机器上的缺省目录（`~/.claude`：CLAUDE_CONFIG_DIR 不设）—— 接入端说了算（shared `AccountView.isDefault`）。 */
  isDefault: boolean;
  /** **只表示该目录存在**，不表示「已登录」（macOS 上凭据在 Keychain 里）。 */
  exists: boolean;
  /** 该账号凭据域里登着的邮箱；读不到 → null，UI 回落显示 label。 */
  email: string | null;
  /** 接入端看得见的登录线索（令牌在且没过期 / 凭据文件在 / 邮箱在）；额度行才是权威。 */
  loggedIn: boolean;
  /** 持有 setup-token（原文只在工作机上）。 */
  hasToken: boolean;
  tokenExpiresAt: number | null;
  tokenRejectedAt: number | null;
  tokenIssuedAt: number | null;
}

export interface ClaudeAccountState {
  active: ClaudeAccountId;
  accounts: ClaudeAccountEntry[];
}

/** id 形状（= 协议的 ACCOUNT_ID_RE）；「id 是否真的存在」由镜像回答。 */
export function isClaudeAccountId(value: unknown): value is ClaudeAccountId {
  return typeof value === "string" && ACCOUNT_ID_RE.test(value);
}

/** 镜像 → 旧形状（http / cli-usage / quota-heal 照旧按这个读）。接入端从没回过话 ⇒ 空名单。 */
export function readClaudeAccounts(): ClaudeAccountState {
  const p = providerMirror("claude");
  if (!p) return { active: "", accounts: [] };
  return {
    active: p.active,
    accounts: p.accounts.map((a) => ({
      id: a.id, label: a.label, configDir: a.dir, isDefault: a.isDefault, exists: a.exists, email: a.email, loggedIn: a.loggedIn,
      hasToken: a.hasToken, tokenExpiresAt: a.tokenExpiresAt, tokenRejectedAt: a.tokenRejectedAt, tokenIssuedAt: a.tokenIssuedAt,
    })),
  };
}

/** 镜像里活跃账号的目录（新起的 claude 席位会落在它上面 —— 接入端按同一个活跃账号定）；没有镜像 ⇒ null（调用方按读不到处理，绝不自己回落 `~/.claude`）。 */
export function currentClaudeConfigDir(): string | null {
  return activeAccount("claude")?.dir ?? null;
}

/** 启动快照里的那一格（形状沿用 T72 冻结的 `{configDir, envSet}`）：镜像里活跃账号的目录、它是不是「显式设 CLAUDE_CONFIG_DIR」的那种。 */
export function claudeConfigSummary(): { configDir: string | null; envSet: boolean } {
  const active = activeAccount("claude");
  return { configDir: active?.dir ?? null, envSet: !!active && !active.isDefault };
}

/** 该账号在终端登录要跑的命令（给 UI 复制用）。缺省目录 = 不带 env 前缀的裸命令。字面量留在本文件（claude-account 冒烟的结构守卫）。 */
export function claudeLoginCommand(account: Pick<ClaudeAccountEntry, "configDir" | "isDefault">): string {
  return account.isDefault ? "claude /login" : `CLAUDE_CONFIG_DIR=${account.configDir} claude /login`;
}
