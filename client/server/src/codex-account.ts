import { activeAccount, providerMirror } from "./cli-credentials.js";

/**
 * Codex 账号在 Studio 这一侧的**只读视图**（工作包 2-8，E11 / C13）—— `claude-account.ts` 的镜像。
 * 注册表与 `auth.json` 都在工作机、归接入端（client/agent/src/account-registry.ts）；真 refresh_token 只留在账号 home（0600）。
 * 宿主身份席位的 CODEX_HOME 由接入端起席位时按 `tag.account` 定；单元身份不定 CODEX_HOME，改经 fd-3 私有副本（refresh_token 换占位）落单元自有 auth.json（决议 48）。
 */

export interface CodexAccountEntry {
  id: string;
  label: string;
  /** CODEX_HOME（工作机上的绝对路径）。 */
  home: string;
  /** 这台机器上的缺省目录（`~/.codex`：CODEX_HOME 不设）—— 接入端说了算（shared `AccountView.isDefault`）。 */
  isDefault: boolean;
  exists: boolean;
  /** `<home>/auth.json` 里 id_token 的 email（接入端读、只报邮箱）。 */
  email: string | null;
  loggedIn: boolean;
}

export interface CodexAccountState {
  active: string;
  accounts: CodexAccountEntry[];
}


/** 镜像 → 旧形状；接入端从没回过话 ⇒ 空名单。 */
export function readCodexAccounts(): CodexAccountState {
  const p = providerMirror("codex");
  if (!p) return { active: "", accounts: [] };
  return { active: p.active, accounts: p.accounts.map((a) => ({ id: a.id, label: a.label, home: a.dir, isDefault: a.isDefault, exists: a.exists, email: a.email, loggedIn: a.loggedIn })) };
}

/** 镜像里活跃账号的 home（额度归属 / 显示）；没有镜像 ⇒ null。 */
export function currentCodexHome(): string | null {
  return activeAccount("codex")?.dir ?? null;
}

/** 启动快照里的那一格（形状沿用 `{home, envSet}`）。 */
export function codexHomeSummary(): { home: string | null; envSet: boolean } {
  const active = activeAccount("codex");
  return { home: active?.dir ?? null, envSet: !!active && !active.isDefault };
}

/** 该账号在终端登录要跑的命令（给 UI 复制用）；缺省目录（接入端说的 `isDefault`）不带前缀。 */
export function codexLoginCommand(account: Pick<CodexAccountEntry, "home" | "isDefault">): string {
  return account.isDefault ? "codex login" : `CODEX_HOME=${account.home} codex login`;
}
