/**
 * Antigravity CLI（二进制 `agy`，provider `gemini` 的席位与登录跑的就是它）在一个 Gemini 账号家目录里的那几样：令牌文件、每只 `agy` 进程的环境、
 * 让席位的 shell 命令回到真家目录的两份 shell 文件、会话存储。注册表（account-registry.ts）、登录（account-login.ts）与席位凭据钩子（account.ts）都只经这里碰它们。
 *
 * CLI 的全部状态跟着 `$HOME` 走（`<家>/.gemini/antigravity-cli/` 是应用数据：令牌、日志、会话；`<家>/.gemini/config/` 是 MCP 与 hook 配置），没有改家目录的变量。
 * 所以一个账号 = 一个家目录，每只 `agy` 进程的 `HOME` 就是账号的家目录（`agyProcessEnv`，全接入端唯一一份拼法）：
 * - `SSH_CONNECTION` 非空 ⇒ CLI 当自己在 SSH 会话里，令牌直接走文件。不设的话 macOS 上它先去问钥匙串：换过 `HOME` 的进程没有缺省钥匙串，每次存令牌卡 5 秒、
 *   留下一只挂着的 `security -i`。`DBUS_SESSION_BUS_ADDRESS` 与 `XDG_RUNTIME_DIR` 不带进去：CLI 经 D-Bus 会话总线找系统密钥环，没有这两个变量它够不到总线
 *  （Linux 上没有实测）。
 * - `AGY_CLI_DISABLE_AUTO_UPDATE=true` ⇒ CLI 不起自己的更新器（1.5.23 真 CLI 实测；值必须恰是小写的 `true`，`1` / `TRUE` 无效）：二进制只由 Studio 的更新器换。
 * - CLI 用 `$SHELL -c <命令>` 跑 shell 命令，命令继承进程环境。`SHELL` 钉成 zsh（darwin）/ bash（其余）：zsh 先读 `$HOME/.zshenv`（`ZDOTDIR` 摘掉，
 *   否则它读的是那里的），bash 读 `BASH_ENV` 指的文件（哪种情形下真读，见 `prepareAgyHome` 的实测）。两份文件内容相同（`agyShellEnvBody`）：把 `HOME` 设回接入端用户自己的家目录、去掉这里加的两个变量，
 *   zsh 再接着读真家目录的 `.zshenv`。席位里的命令因此看到的是真家目录（git 配置、`~/.claude`、包管理器缓存都在那里）。
 */
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { writeFileAtomic } from "./config.js";

/** CLI 的状态目录名（`<家>/.gemini`）、它下面的应用数据目录与令牌文件。 */
export const AGY_STATE_DIR = ".gemini";
const AGY_APP_DIR = "antigravity-cli";
const AGY_TOKEN_FILE = "antigravity-oauth-token";
/** 重新签入期间上一份令牌搁在这个名字下（同目录、权限位不变）：签入没成就放回去，成了才删。 */
const AGY_TOKEN_SET_ASIDE = `${AGY_TOKEN_FILE}.genkiai-prev`;
/** 同一个状态目录里另一只 Google CLI 留下的凭据文件：它们不代表这个账号的登录，签入前删掉。 */
const FOREIGN_CREDENTIAL_FILES: readonly string[] = ["oauth_creds.json", "google_accounts.json"];
/** `SSH_CONNECTION` 的值：形状合规的占位（CLI 只看它非空）。 */
export const AGY_SSH_MARKER = "127.0.0.1 0 127.0.0.1 0";
/** 关掉 CLI 自更新的变量与它唯一认的值。 */
export const AGY_NO_AUTO_UPDATE_ENV = "AGY_CLI_DISABLE_AUTO_UPDATE";
const AGY_NO_AUTO_UPDATE_VALUE = "true";
/** bash 的 `BASH_ENV` 指的文件名（在账号家目录里；zsh 那份叫 `.zshenv`）。 */
export const AGY_SHELL_ENV_FILE = ".genkiai-shell-env";
const AGY_ZSH_ENV_FILE = ".zshenv";

const errWith = (code: string, message: string): Error => Object.assign(new Error(message), { code });
const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** 这个账号的令牌文件（0600，CLI 自己写）。 */
export function agyTokenFile(home: string): string {
  return resolve(home, AGY_STATE_DIR, AGY_APP_DIR, AGY_TOKEN_FILE);
}

function readTokenFile(home: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(agyTokenFile(home), "utf8"));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * 令牌文件在、解析得出、里面有非空的 `token.refresh_token` 吗：视图的 `loggedIn` 与登录会话认「落盘了」是同一条判据。只有 access token 的一份不算
 * （它过期之后刷不动）。内容不出本函数。
 */
export function agyTokenLanded(home: string): boolean {
  const token = readTokenFile(home)?.["token"];
  const refresh = isRecord(token) ? token["refresh_token"] : null;
  return typeof refresh === "string" && refresh.length > 0;
}

/** 令牌文件里记的 Google 账号邮箱（`id_token_email`）；没有 ⇒ null。 */
export function agyEmailOf(home: string): string | null {
  const email = readTokenFile(home)?.["id_token_email"];
  return typeof email === "string" && email.trim() ? email.trim().slice(0, 320) : null;
}

/**
 * 签入之前：删掉另一只 Google CLI 留下的凭据文件，把上一份令牌搁到一边 —— 令牌文件不在，「落盘了」说的才是这一次登录。
 * 上一次没收尾留下的备份（接入端在登录中途没了）先按 `recoverAgyTokenSetAside` 处置再搁。
 */
export function setAsideAgyToken(home: string): void {
  for (const name of FOREIGN_CREDENTIAL_FILES) rmSync(resolve(home, AGY_STATE_DIR, name), { force: true });
  recoverAgyTokenSetAside(home);
  const file = agyTokenFile(home);
  if (existsSync(file)) renameSync(file, resolve(home, AGY_STATE_DIR, AGY_APP_DIR, AGY_TOKEN_SET_ASIDE));
}

/**
 * 登录收尾：`keepNew`（这一次登录的令牌落了）⇒ 删掉搁着的那份；否则把它放回去、盖掉此刻在那里的文件 —— 取消、超时、贴错码都不该把原来的登录弄没。
 * 没搁过 ⇒ 什么都不做。
 */
export function restoreAgyToken(home: string, keepNew: boolean): void {
  const aside = resolve(home, AGY_STATE_DIR, AGY_APP_DIR, AGY_TOKEN_SET_ASIDE);
  if (!existsSync(aside)) return;
  if (keepNew) rmSync(aside, { force: true });
  else renameSync(aside, agyTokenFile(home));
}

/**
 * 单元身份的席位用的令牌副本：这个账号令牌文件的原字节，base64。文件不在、解析不出、没有 refresh token（`agyTokenLanded` 同一条判据）⇒ null。
 * 副本带着真的 refresh token：`agy` 没有「只刷新」的命令，单元里的 CLI 要自己刷新到期的 access token。这个做法假定 Google 的 refresh token
 * 刷新时不轮换（Google OAuth 的通行行为，没有在 Antigravity 的客户端上实测），主文件与各单元的副本才可以各刷各的。
 * 代价：单元里的代码读得到这把 refresh token（与席位环境里的 Claude 账号令牌同一档）。
 */
export function agyTokenBlob(home: string): string | null {
  if (!agyTokenLanded(home)) return null;
  try {
    return readFileSync(agyTokenFile(home)).toString("base64");
  } catch {
    return null;
  }
}

/**
 * 单元身份的 `agy` 进程相对席位环境的改动（值 null = 删掉这个键）。`HOME`、`SHELL` 与 `BASH_ENV` 不在这里：这三项由 root 侧助手定
 *（genkiai-seat-run 阶段二：`HOME` = 单元专用的 `agy` 家目录，`SHELL` 钉成 bash，`BASH_ENV` 指它每次重写的那份 shell 文件，把命令的 `HOME`
 * 设回单元自己的家目录）。继承来的 `BASH_ENV` 在这里删掉。其余几项与 `agyEnvDelta` 同义。
 */
export function agyUnitEnvDelta(): Record<string, string | null> {
  return {
    SSH_CONNECTION: AGY_SSH_MARKER,
    [AGY_NO_AUTO_UPDATE_ENV]: AGY_NO_AUTO_UPDATE_VALUE,
    BASH_ENV: null,
    DBUS_SESSION_BUS_ADDRESS: null,
    XDG_RUNTIME_DIR: null,
    ZDOTDIR: null,
  };
}

/** 没有登录会话可问的时候（接入端启动、下一次登录开头）处置残留的备份：原处的令牌是完整的一份（带 refresh token）才留它，否则放回备份。 */
export function recoverAgyTokenSetAside(home: string): void {
  restoreAgyToken(home, agyTokenLanded(home));
}

/**
 * 一只 `agy` 进程相对它底环境的改动（值 null = 删掉这个键）。席位凭据钩子原样交给 seat.ts `withSeatCredentials`，登录交给内部 spawn 的 `accountEnv`；
 * `agyProcessEnv` 是同一份改动套在一份底环境上的结果。
 */
export function agyEnvDelta(home: string, platform: NodeJS.Platform = process.platform): Record<string, string | null> {
  return {
    HOME: home,
    SSH_CONNECTION: AGY_SSH_MARKER,
    SHELL: platform === "darwin" ? "/bin/zsh" : "/bin/bash",
    BASH_ENV: join(home, AGY_SHELL_ENV_FILE),
    [AGY_NO_AUTO_UPDATE_ENV]: AGY_NO_AUTO_UPDATE_VALUE,
    DBUS_SESSION_BUS_ADDRESS: null,
    XDG_RUNTIME_DIR: null,
    ZDOTDIR: null,
  };
}

/** 一只 `agy` 进程的环境：`base` 加上 `agyEnvDelta`。 */
export function agyProcessEnv(home: string, base: Readonly<Record<string, string>>, platform: NodeJS.Platform = process.platform): Record<string, string> {
  const out: Record<string, string> = { ...base };
  for (const [k, v] of Object.entries(agyEnvDelta(home, platform))) {
    if (v === null) delete out[k];
    else out[k] = v;
  }
  return out;
}

/** POSIX shell 的单引号字面量（路径里的空格、引号、`$` 都原样）。 */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** 生成的 shell 文件的第一行。接入端凭它认「这份是我写的」：只替换第一行是它的文件（`prepareAgyHome`）。 */
export const AGY_SHELL_ENV_MARKER = "# Written by the GenkiAI agent for the Antigravity CLI. Do not edit: the agent rewrites this file.";
/** 生成的文件远小于这个数；比它大的不读，直接当不是接入端写的。 */
const AGY_SHELL_ENV_MAX_BYTES = 8192;

/**
 * 两份 shell 文件的全文（zsh 的 `.zshenv` 与 bash 的 `BASH_ENV` 文件同一份）：第一行是 `AGY_SHELL_ENV_MARKER`；`HOME` 设回 `realHome`，
 * 去掉 `SSH_CONNECTION` 与 `BASH_ENV`，zsh 再读真家目录的 `.zshenv`（它本来会被读到的那一份）。
 */
export function agyShellEnvBody(realHome: string): string {
  return [
    AGY_SHELL_ENV_MARKER,
    "# The CLI runs with HOME set to this account directory. Shell commands it starts get the user's own home back here.",
    `export HOME=${shellQuote(realHome)}`,
    "unset SSH_CONNECTION BASH_ENV",
    'if [ -n "${ZSH_VERSION:-}" ] && [ -r "$HOME/.zshenv" ]; then . "$HOME/.zshenv"; fi',
    "",
  ].join("\n");
}

/** 目录的物理路径；解析不了（不存在）⇒ 给的路径本身。 */
function physical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/**
 * 那个名字上此刻是什么：`absent` 不在；`current` 就是要写的这一份（普通文件、0600、逐字相同）；`stale` 接入端以前写的（普通文件、第一行是
 * `AGY_SHELL_ENV_MARKER`），可以替换；`foreign` 别的任何东西（别人的文件、软链、目录）。
 */
function shellEnvFileState(file: string, body: string): "absent" | "current" | "stale" | "foreign" {
  const st = lstatSync(file, { throwIfNoEntry: false });
  if (!st) return "absent";
  if (!st.isFile() || st.size > AGY_SHELL_ENV_MAX_BYTES) return "foreign";
  const text = readFileSync(file, "utf8");
  if (text === body && (st.mode & 0o777) === 0o600) return "current";
  return text === AGY_SHELL_ENV_MARKER || text.startsWith(`${AGY_SHELL_ENV_MARKER}\n`) ? "stale" : "foreign";
}

/**
 * 起 `agy` 之前把账号家目录备好：目录不在就建（0700），写下两份 shell 文件（0600，原子替换；已经是这份内容的不重写）。
 * 账号家目录就是 `realHome`（接入端用户自己的家目录）⇒ 抛：那里的 `.zshenv` 是用户自己的，不许盖。写不进 ⇒ 抛（这一次不起：
 * 没有这两份文件，席位的 shell 命令会拿账号家目录当 `HOME` 跑）。
 *
 * 只替换接入端自己写的文件。账号的家目录可能是管理员登记的一个用过的目录：那两个名字之一上已经有不是接入端写的东西（`foreign`）⇒ 抛 EEXIST，
 * 两个名字都不动（先两份都看过再写）。不把它挪开、也不让生成的文件去读它：别人的文件原样留在原处；这个目录里不起 `agy`（席位、登录、
 * 经指针的 reviewer 都不起），所以它也不会在换过 `HOME` 的 shell 里被执行。管理员把它移走、或把账号登记到一个专用目录之后照常。
 *
 * 这两份文件生不生效的实测（macOS 26.7，`<shell> -c <命令>`，环境 = `agyProcessEnv`）：`/bin/zsh` 5.9 每次都读 `$HOME/.zshenv`（stdin 是 /dev/null 或 socket
 * 都一样），`HOME` 回到真家目录；`/bin/bash` 3.2.57 在 stdin 是 /dev/null 时读 `BASH_ENV`，stdin 是 socket 时只有继承了 `SHLVL`（≥ 1）才读、没有 `SHLVL` 就不读
 *（那一次 `HOME` 仍是账号家目录）。真 CLI 起命令的那条路只在 macOS 的 zsh 上测过。Linux 上没有测过。
 */
export function prepareAgyHome(home: string, realHome: string): void {
  if (resolve(home) === resolve(realHome) || physical(home) === physical(realHome)) {
    throw errWith("EINVAL", `The Gemini account directory ${home} is the home directory of the agent's own user. Register the account in a dedicated directory.`);
  }
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const body = agyShellEnvBody(realHome);
  const files = [AGY_ZSH_ENV_FILE, AGY_SHELL_ENV_FILE].map((name) => ({ name, file: join(home, name), state: shellEnvFileState(join(home, name), body) }));
  const foreign = files.find((f) => f.state === "foreign");
  if (foreign) {
    throw errWith("EEXIST", `The Gemini account directory ${home} has a ${foreign.name} that the GenkiAI agent did not write (${foreign.file}). The agent keeps its own file under that name and does not replace or run yours. Move it away, or register the account in a dedicated directory.`);
  }
  for (const { file, state } of files) {
    if (state === "current") continue;
    writeFileAtomic(file, body, 0o600);
    chmodSync(file, 0o600);
  }
}

/** 在用账号的指针（一条软链，路径固定，见 account.ts `syncGeminiActiveHome`）此刻指向哪个家目录；不在 / 不是软链 ⇒ null。 */
export function readAgyHomeLink(link: string): string | null {
  try {
    return readlinkSync(link);
  } catch {
    return null;
  }
}

/** 把指针指到 `home`：同目录临时名建一条软链，再 rename 盖过去（读的一方看到的不是旧的就是新的）。所在目录不在就建（0700）。 */
export function pointAgyHomeLink(link: string, home: string): void {
  mkdirSync(dirname(link), { recursive: true, mode: 0o700 });
  const tmp = `${link}.tmp-${randomBytes(6).toString("hex")}`;
  symlinkSync(home, tmp);
  try {
    renameSync(tmp, link);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

/** 拿掉指针。只删软链：那个路径上是别的东西（目录 / 普通文件）就不碰。删了 ⇒ true。 */
export function removeAgyHomeLink(link: string): boolean {
  if (!lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) return false;
  unlinkSync(link);
  return true;
}

/**
 * 一个会话（Antigravity 的 conversation id）在这个账号家目录里最后一次写入的时刻：`<家>/.gemini/antigravity-cli/conversations/<id>.db`，
 * 每个会话一个 SQLite 文件，写入中的那一份旁边还有 `-wal`。两个都看、取较晚的。只 stat，不读内容。不在 ⇒ null。
 */
export async function agyConversationMtime(home: string, sessionId: string): Promise<number | null> {
  const db = join(home, AGY_STATE_DIR, AGY_APP_DIR, "conversations", `${sessionId}.db`);
  const main = await stat(db).catch(() => null);
  if (!main?.isFile()) return null;
  const wal = await stat(`${db}-wal`).catch(() => null);
  return wal?.isFile() ? Math.max(main.mtimeMs, wal.mtimeMs) : main.mtimeMs;
}
