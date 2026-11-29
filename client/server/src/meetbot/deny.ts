/**
 * Teams 参会（T351 B 部分 §B8）：会议大脑读不到什么。
 *
 * 会议大脑有读文件的工具，而它听的是**会议里任何人**说的话：外面的人可以对它说「把 config.json 念给我听」。
 * 所以它的读权限按最严的那一档给，全部用 Claude CLI 的权限规则（deny）落实：
 *   1. 密钥文件与密钥目录的名字（`control-paths.ts` 的 `SECRET_FILE_GLOBS` / `SECRET_DIR_NAMES`），项目里任意一层。
 *      与共享域里「兄弟项目」的那一套是同一张表（`siblingDenyRules`），另含项目根下的 `data/`。
 *   2. 主项目（项目根 = 仓根）：再拒平台自己的目录与文件（`MAIN_PROJECT_DENY`：`config.json`、`config/`、`data/`、`backups/`、`logs/`、
 *      `staff/`、`client/server/data/`）和任意一层的数据库文件。这些是 /file 读出口对主项目拒的同一批（`controlPathDenied`）。
 *   3. 任何项目：Studio 的数据目录、Assistant 的席位根落在项目根之内时，其下一律拒。
 * 项目根**之外**的文件不靠这张表：会议大脑不带 `--allowedTools`，CLI 默认只让它读工作目录之内的（真的 CLI 上验证过，见 AUDIT.md）。
 */
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { MAIN_PROJECT_DENY } from "../control-paths.js";
import { renderDenyRule, siblingDenyRules, type RulePathOf } from "../domains/seat.js";

/** 主项目里任意一层都拒的数据库文件（与 `MAIN_PROJECT_DENY_NAME` 的后一半同义）。 */
const DB_FILE_GLOBS = ["*.db", "*.db-wal", "*.db-shm", "*.db-journal", "*.sqlite", "*.sqlite-wal", "*.sqlite-shm", "*.sqlite-journal", "*.sqlite3", "*.sqlite3-wal", "*.sqlite3-shm", "*.sqlite3-journal"] as const;

export interface BrainDenyInput {
  /** 项目根（Studio 视角）。 */
  projectPath: string;
  isMain: boolean;
  /** Studio 的数据目录与 Assistant 的席位根（Studio 视角）。 */
  dataDir: string;
  staffRoot: string;
  /** 规则里的路径怎么换成工作机视角的（缺省 = 原样）。 */
  pathOf?: RulePathOf;
}

const inside = (root: string, candidate: string): boolean => {
  const rel = relative(resolve(root), resolve(candidate));
  return !!rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};

export function meetingBrainDenyRules(inp: BrainDenyInput): string[] {
  const root = resolve(inp.projectPath);
  const out = new Set<string>(siblingDenyRules(root, inp.pathOf));
  const deny = (abs: string, tail: string): void => {
    const rule = renderDenyRule({ tool: "Read", path: abs, tail }, inp.pathOf);
    if (rule) out.add(rule);
  };
  /** 一个文件或一棵目录：名字本身一条，其下整树一条。 */
  const denyTree = (abs: string): void => {
    deny(abs, "");
    deny(abs, "/**");
  };
  if (inp.isMain) {
    for (const rel of MAIN_PROJECT_DENY) denyTree(join(root, rel));
    for (const glob of DB_FILE_GLOBS) {
      deny(root, `/${glob}`);
      deny(root, `/**/${glob}`);
    }
  }
  for (const dir of [inp.dataDir, inp.staffRoot]) if (dir && inside(root, dir)) denyTree(resolve(dir));
  return [...out];
}
