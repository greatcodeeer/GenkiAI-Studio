/**
 * Gemini 席位（Antigravity CLI，`agy`）的工作目录检查：起席位之前看一眼它的工作区里有没有 CLI 会直接执行的定制（proc.ts `planFor` 调）。
 *
 * CLI 加载工作区定制不问信任（1.5.23 真 CLI 实测）：工作区的每个文件夹（cwd 与每个 `--add-dir`）里，从这个文件夹往上到仓库根的每一层，
 * 四个目录名（`GEMINI_CUSTOMIZATION_DIRS`）下的 hook、MCP 服务与插件（`GEMINI_PROCESS_STARTING_ENTRIES`）都会被它起成进程。项目目录是席位
 *（与项目里的人）写得了的，所以这几样等于「以席位的身份、带着席位的环境执行项目里写的命令」，而且绕过 Studio 给席位定的工具与权限。
 * CLI 没有关掉它的开关，不读它的办法只剩不在：有就不起。与 review / bugfinder 里 Gemini 跑手的检查（skills/review/gemini-runner.mjs
 * `geminiWorkspaceRefusal`）、root 侧助手的检查（genkiai-seat-run `agy_workspace_refusal`，单元身份的席位由它查）查的是同一张表、同一种走法。
 * 那两处另多一条：往上走到的任何一层目录是别的用户写得了的就拒（别人随时能往里放一份）。这里没有那一条：这里只查宿主身份的席位，
 * 它们与接入端、与彼此都是同一个用户。
 */
import { lstatSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/** CLI 认的四个项目定制目录名。 */
export const GEMINI_CUSTOMIZATION_DIRS: readonly string[] = [".agents", ".agent", "_agents", "_agent"];
/** 定制目录里会起进程的四样：MCP 服务表、hook 表、插件目录、插件表。 */
export const GEMINI_PROCESS_STARTING_ENTRIES: readonly string[] = ["mcp_config.json", "hooks.json", "plugins", "plugins.json"];
/** `agy` 加工作区文件夹的参数名（值在下一个参数里，或写成 `--add-dir=<目录>`）。 */
const ADD_DIR_FLAG = "--add-dir";

const codeOf = (err: unknown): string | null => {
  const c = (err as { code?: unknown } | null)?.code;
  return typeof c === "string" ? c : null;
};

/** 在不在（目录 / 文件 / 软链都算，悬空的软链也算）：lstat 不跟最后一段的链。查不了（不是 ENOENT / ENOTDIR）⇒ 当在（失败即拒）。 */
function present(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch (err) {
    const code = codeOf(err);
    return code !== "ENOENT" && code !== "ENOTDIR";
  }
}

/** 拒绝的那一句：点名路径、说 CLI 会在席位里执行它、给两条出路。`where` = 它在哪（项目里 / 上层目录里 / 挂进来的目录里）。 */
function refusal(where: string, file: string): string {
  return `${where} contains ${file}. Gemini seats do not run where one is found: the Antigravity CLI would run it in the seat without asking. Remove or rename it, or pick another model for this project.`;
}

/**
 * 一个工作区文件夹查不查得过：过 ⇒ null，不过 ⇒ 给用户看的原因。`subject` = 这个文件夹在那一句里叫什么（"this project" / "the attached directory <路径>"）。
 *
 * 从这个文件夹往上逐层查，到含 `.git` 的那一层（仓库根，查完它就停）或文件系统的根为止；每一层查四个目录名 × 四样。两条路径都走：给的路径（逐字）
 * 与它的物理路径（`realpathSync`）—— 进程看到的是物理路径，路径上某一段是软链时两条的上层不同。物理路径查不了（不是 ENOENT / ENOTDIR）⇒ 拒（失败即拒）；
 * 文件夹不存在 ⇒ 只走给的路径。
 */
function folderRefusal(folder: string, subject: string): string | null {
  const lexical = resolve(folder);
  let physical = lexical;
  try {
    physical = realpathSync(lexical);
  } catch (err) {
    const code = codeOf(err);
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      return `The physical path of ${subject} (${lexical}) cannot be resolved (${code ?? "unknown error"}). Gemini seats do not run where the checks for Antigravity CLI workspace customizations cannot run. Fix the path, or pick another model for this project.`;
    }
  }
  for (const start of physical === lexical ? [lexical] : [lexical, physical]) {
    for (let dir = start; ; dir = dirname(dir)) {
      for (const name of GEMINI_CUSTOMIZATION_DIRS) {
        for (const entry of GEMINI_PROCESS_STARTING_ENTRIES) {
          const file = join(dir, name, entry);
          if (present(file)) return refusal(dir === start ? `${subject.charAt(0).toUpperCase()}${subject.slice(1)}` : `A parent directory of ${subject}`, file);
        }
      }
      if (present(join(dir, ".git")) || dirname(dir) === dir) break;
    }
  }
  return null;
}

/**
 * Gemini 席位在这个工作目录能不能起：能 ⇒ null，不能 ⇒ 给用户看的原因（查法见 `folderRefusal`）。
 *
 * 查与用之间有窗口：查过之后、CLI 读定制之前（`session/new`、`session/load` 各读一次）有人在工作区里建出这几样之一，这一只进程照样读到它。
 * 能在这个窗口里写项目目录的是同一项目里能写的席位或人，下一次 spawn 会再查一次。
 */
export function geminiWorkspaceRefusal(cwd: string): string | null {
  return folderRefusal(cwd, "this project");
}

/**
 * `agy` 的参数里挂进工作区的目录（每个 `--add-dir <目录>` / `--add-dir=<目录>` 一个，按出现的次序）。`--add-dir` 后面没有值（它是最后一个参数，
 * 或值是空串）⇒ null：这份参数读不出要挂哪些目录。
 */
export function geminiAddDirsOf(args: readonly string[]): string[] | null {
  const dirs: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    let value: string | undefined;
    if (arg === ADD_DIR_FLAG) value = args[++i];
    else if (arg.startsWith(`${ADD_DIR_FLAG}=`)) value = arg.slice(ADD_DIR_FLAG.length + 1);
    else continue;
    if (!value) return null;
    dirs.push(value);
  }
  return dirs;
}

/**
 * 一次 `agy` spawn 能不能起：工作目录与参数里每个 `--add-dir` 的目录（相对路径按工作目录解）都过 `folderRefusal` ⇒ null；任何一个不过 ⇒ 它的原因。
 * `--add-dir` 没有值 ⇒ 拒（查不了要挂的目录）。
 */
export function geminiSeatRefusal(cwd: string, args: readonly string[]): string | null {
  const own = geminiWorkspaceRefusal(cwd);
  if (own) return own;
  const dirs = geminiAddDirsOf(args);
  if (!dirs) return `The ${ADD_DIR_FLAG} option of this seat has no directory. Gemini seats do not run when a directory attached to the seat cannot be checked for Antigravity CLI workspace customizations.`;
  for (const dir of dirs) {
    const attached = resolve(cwd, dir);
    const why = folderRefusal(attached, `the directory attached to this seat (${attached})`);
    if (why) return why;
  }
  return null;
}
