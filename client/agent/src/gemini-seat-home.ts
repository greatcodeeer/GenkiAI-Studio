/**
 * Gemini 席位的家目录（"seat home"）：每只 Gemini 席位进程的 `GEMINI_CLI_HOME` 是它自己临时区里的一个目录（Studio 在 spawn 的
 * `tag.geminiHome` 里给工作机路径），不是账号的家目录。原因：Gemini CLI 只认属主是 root 的系统级设置文件，席位能带的每进程设置只剩
 * 用户级的 `<家目录>/.gemini/settings.json` —— 写进账号家目录就成了所有席位与人手登录共用的一份。
 *
 * Studio 写它自己的两份（`.gemini/settings.json`、`.gemini/GEMINI.md`）；这里补齐账号的状态：`<席位家>/.gemini/<名字>` 软链到
 * `<账号家>/.gemini/<名字>`（名字表见 `GEMINI_SEAT_HOME_LINKS`，按 0.72.0 bundle 的 `Storage` 读出来的）。`settings.json` 从不链：
 * 账号的设置不进席位，席位也写不到账号的设置。会话存储 `tmp/`（`tmp/<项目短名>/chats/`）与 `history/` 链过去 ⇒ 会话落在账号家目录，
 * 下一只席位（另一个席位家）`session/load` 找得到，`account.locate-session` 照旧在账号家目录下找。
 *
 * CLI 写这几样的方式（`chunk-CP2ZRJOD.js`）：`oauth_creds.json` 刷新时写临时文件再 rename（`cacheCredentials`）、`projects.json` 同样
 * rename（`ProjectRegistry.save`）⇒ 席位家里的链接被换成普通文件，账号那份不动（Google 的 refresh token 不轮换，两份都能用；项目短名
 * 另有 `tmp/` 与 `history/` 里的归属标记兜着，下一只席位照样认回同一个短名）；`installation_id` 原地写（跟着链接写进账号家目录）。
 * 账号家目录里缺的源：目录（`tmp`、`history`）建出来；文件照样链（悬空的链接 = 还没有，CLI 当不存在处理；凭据缺 = 没登录，会话自己报）。
 */
import { lstatSync, mkdirSync, realpathSync, symlinkSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

/** 链进席位家的账号状态：`dir` = 账号家里缺了要建的目录。 */
export const GEMINI_SEAT_HOME_LINKS: ReadonlyArray<{ name: string; dir: boolean }> = [
  { name: "oauth_creds.json", dir: false },
  { name: "google_accounts.json", dir: false },
  { name: "installation_id", dir: false },
  { name: "projects.json", dir: false },
  { name: "tmp", dir: true },
  { name: "history", dir: true },
];

const errWith = (code: string, message: string): Error => Object.assign(new Error(message), { code });
const codeOf = (err: unknown): string | null => {
  const c = (err as { code?: unknown } | null)?.code;
  return typeof c === "string" ? c : null;
};
const ourUid = (): number | null => (typeof process.getuid === "function" ? process.getuid() : null);

/** `tag.geminiHome` → 席位家（纯函数；不是规整的绝对路径 ⇒ null = 当没给）。 */
export function geminiHomeOf(tag: Readonly<Record<string, unknown>> | null | undefined): string | null {
  const raw = tag?.["geminiHome"];
  if (typeof raw !== "string" || !raw || !isAbsolute(raw) || resolve(raw) !== raw || raw.includes("\0")) return null;
  return raw;
}

/** 在不在（目录 / 文件 / 软链都算，悬空的软链也算）：lstat 不跟链。查不了（不是 ENOENT / ENOTDIR）⇒ 当在（失败即拒）。 */
function present(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch (err) {
    const code = codeOf(err);
    return code !== "ENOENT" && code !== "ENOTDIR";
  }
}

/**
 * Gemini 席位在这个工作目录能不能起：能 ⇒ null，不能 ⇒ 给用户看的原因（接入端拿它拒这次 spawn）。
 *
 * - `<cwd>/.gemini`（目录、文件、软链，哪一种都算）：CLI 在受信目录里把 `<cwd>/.gemini/settings.json` 按名字合并在席位家的设置之上
 *  （bundle `chunk-6LYJE6DU.js` `_doLoadSettings`），能换掉宿主 MCP 服务的命令；同一个目录下还有 `.env`、`policies/`、`agents/`、
 *   `skills/`、`commands/`、`extensions/`，CLI 都按工作区读。席位必须受信（不受信就一台 MCP 服务都不起），所以不读它的办法只剩不在。
 * - cwd 往上每一层的 `.gemini/.env`：CLI 从 cwd 往根逐层找第一个 env 文件（`findEnvFile`），受信时每层先看 `.gemini/.env`；
 *   席位设置的 `advanced.ignoreLocalEnv` 只跳过普通的 `.env`，跳不过它。
 * 只查 cwd：`--include-directories` 的根 CLI 不读设置、env 与扩展，只找上下文文件（`GEMINI.md`）。公司 Library 因此不作挂载目录（gemini-session.ts `libraryDir`）。
 * 两条路径都查：给的路径（逐字）与它的物理路径（`realpathSync`）。CLI 从进程的 cwd 往上找，进程的 cwd 是物理路径；路径上某一段是
 * 软链时两条的上层不同。同一个目录不查两次。物理路径查不了（不是 ENOENT / ENOTDIR）⇒ 拒（失败即拒）；cwd 不存在 ⇒ 只查给的路径。
 *
 * 查与用之间有窗口：查过之后、CLI 读设置之前（起进程、`session/new`、`session/load` 各读一次）有人在 cwd 下建出 `.gemini`，
 * 这一只进程照样读到它。能在这个窗口里写项目目录的是同一项目里能写的席位或人，下一次 spawn 会再查一次。
 */
export function geminiWorkspaceRefusal(cwd: string): string | null {
  const lexical = resolve(cwd);
  let physical = lexical;
  try {
    physical = realpathSync(lexical);
  } catch (err) {
    const code = codeOf(err);
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      return `The physical path of this project (${lexical}) cannot be resolved (${code ?? "unknown error"}). Gemini seats do not run where the checks for Gemini CLI configuration cannot run. Fix the path, or pick another model for this project.`;
    }
  }
  const roots = physical === lexical ? [lexical] : [lexical, physical];
  for (const root of roots) {
    if (present(join(root, ".gemini"))) {
      return `This project contains a .gemini entry (${join(root, ".gemini")}). Gemini seats do not run in a project that has one: the Gemini CLI would apply its settings over the seat's own. Remove or rename it, or pick another model for this project.`;
    }
  }
  const checked = new Set<string>();
  for (const root of roots) {
    for (let dir = dirname(root); !checked.has(dir); dir = dirname(dir)) {
      checked.add(dir);
      const env = join(dir, ".gemini", ".env");
      if (present(env)) {
        return `A parent directory of this project contains ${env}. Gemini seats do not run below one: the Gemini CLI would load it into the seat's environment. Remove or rename it, or pick another model for this project.`;
      }
    }
  }
  return null;
}

/** 一个必须是「本用户的普通目录、组 / 其他人写不了」的路径：不存在 ⇒ `create` 时建（0700），否则抛。 */
function plainOwnDir(p: string, create: boolean): void {
  let st;
  try {
    st = lstatSync(p);
  } catch (err) {
    if (codeOf(err) !== "ENOENT" || !create) throw errWith("EINVAL", `gemini seat home: ${p} is missing`);
    mkdirSync(p, { mode: 0o700 });
    st = lstatSync(p);
  }
  const uid = ourUid();
  if (!st.isDirectory() || st.isSymbolicLink()) throw errWith("EINVAL", `gemini seat home: ${p} is not a plain directory`);
  if (uid !== null && st.uid !== uid) throw errWith("EPERM", `gemini seat home: ${p} is not owned by the agent user`);
  if ((st.mode & 0o022) !== 0) throw errWith("EPERM", `gemini seat home: ${p} is writable by group or others`);
}

/**
 * 补齐席位家：`<席位家>/.gemini/` 下每个名字一条到账号家的软链（已经有东西的名字不动 —— 幂等，也不盖 Studio 写的文件）。
 * 席位家本身必须已在（Studio 写了它的设置）、是本用户的普通目录；不对 ⇒ 抛（这一次不起：席位不能拿着别的设置跑）。
 * 账号家的 `.gemini/` 与目录型的源缺了就建。返回席位家（= 这只进程的 `GEMINI_CLI_HOME`）。
 */
export function prepareGeminiSeatHome(seatHome: string, accountHome: string): string {
  if (resolve(seatHome) === resolve(accountHome)) throw errWith("EINVAL", "gemini seat home must not be the account home");
  plainOwnDir(seatHome, false);
  const seatDir = join(seatHome, ".gemini");
  plainOwnDir(seatDir, true);
  const accountDir = join(accountHome, ".gemini");
  mkdirSync(accountDir, { recursive: true, mode: 0o700 });
  for (const entry of GEMINI_SEAT_HOME_LINKS) {
    const source = join(accountDir, entry.name);
    const link = join(seatDir, entry.name);
    if (entry.dir) mkdirSync(source, { recursive: true, mode: 0o700 });
    try {
      lstatSync(link);
      continue;
    } catch (err) {
      if (codeOf(err) !== "ENOENT") throw err;
    }
    symlinkSync(source, link);
  }
  return seatHome;
}
