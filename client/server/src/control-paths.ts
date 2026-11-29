/**
 * R8-D1 / R8-T3-3 · 项目文件读出口的**控制面排除**，只此一份（/file 与 genkiai-attach 的服务端复制共用）。
 *
 * 病灶：母舰上主项目的 root 就是仓根，而 Studio 的数据目录缺省嵌在里面（`client/server/data`：studio.db、seat-token.key、
 * APNs .p8 …），仓根还有 config.json（平台聚合密钥）。`resolveInsideRoot` 只证明「在项目 root 之内」，于是 Admin 团队成员经
 * `/file?path=client/server/data/studio.db` 能直接下载会话库，被注入的席位经 genkiai-attach 能让 Studio 把它复制成任何成员可下载的附件。
 *
 * 规则（按 realpath 之后相对项目 root 的路径判，调用方已证明在 root 之内）：
 * - 任何项目：任一路径段是密钥文件 / 密钥目录的名字（`SECRET_NAME_RE`：KEYS.md、`.env*`、私钥、`.git` …）一律拒 —— T299：
 *   成员（含 owner）在网页上读不到、Studio 也不替席位把它们复制成附件；席位直接读盘，不经这里。
 *   Studio 数据目录、Assistant 席位根（别人的私人席位）落在这个 root 之内时，其下一律拒；
 *   root 本身就在这些目录里（Assistant 席自己的 staffDir、冒烟里嵌在 dataDir 下的项目根）⇒ 那一条不适用。
 * - 主项目（root = 仓根）：再拒仓根下的平台目录与数据库文件（`*.db` / `*.sqlite*`，租户项目里的数据库是项目数据，不拒）。
 * macOS 盘大小写不敏感 ⇒ 比较一律转小写。未登记（单测直接调读出口）⇒ 只剩密钥名那一条。
 */
import { isAbsolute, join, relative, resolve, sep } from "node:path";

interface ControlPlanePaths {
  repoRoot: string;
  dataDir: string;
  staffRoot: string;
}

let registered: ControlPlanePaths | null = null;

/** Studio 起动时登记一次（studio.ts）。 */
export function setControlPlanePaths(paths: ControlPlanePaths): void {
  registered = { repoRoot: resolve(paths.repoRoot), dataDir: resolve(paths.dataDir), staffRoot: resolve(paths.staffRoot) };
}

/** 主项目（仓根）下不交出去的平台目录 / 文件（相对仓根）。 */
export const MAIN_PROJECT_DENY = ["config.json", "config", "data", "backups", "logs", "staff", "client/server/data"] as const;
/**
 * T298 · 密钥文件与密钥目录的名字，只此一份：项目文件的读出口按它拦（`SECRET_NAME_RE`：/file、genkiai-attach、/code/tree、
 * /git/diff、/git/show），兄弟项目的席位 deny 按它渲染（domains/seat.ts `siblingDenySpecs`）。各处都从这里生成，不另写名单。
 * 唯一的照抄是根 `.dockerignore` 的密钥形状段（Docker 读不了这里）：`docker/check-context.mjs` ⑤ 读这两个字面量对拍，改名单就同步改那里。
 * glob 只用 `*`（一个路径段内的任意串）。这张表与 staff 读工具的 `SENSITIVE_SEGMENT_RE`（staff/read-tools.ts）认同一批密钥类：
 * 后缀式 `*.env` / `.envrc`、`.pgpass` / `.htpasswd`、`*.ppk` / `*.jwk` / `*.secret`、`id_dsa*`、`*service-account*.json` /
 * `*adminsdk*.json`、目录 `.gnupg` / `.kube` / `.docker` 都已补齐。staff 那张只在**泛化**的 `*secrets*` / `*credentials*` 子串上更宽
 *（这里不并进来：会误伤 `src/credentials.ts` 这类普通源码，见 `smoke:shared-domains` B0h 的 PLAIN_PATHS）。这里每个名字 staff 都要认。
 */
export const SECRET_FILE_GLOBS = [
  "KEYS.md", ".env", ".env.*", "*.env", ".envrc",
  "*.pem", "*.key", "*.p8", "*.p12", "*.pfx", "*.jks", "*.keystore", "*.ppk", "*.jwk", "*.secret",
  "id_rsa*", "id_ed25519*", "id_ecdsa*", "id_dsa*", "credentials*.json",
  ".npmrc", ".netrc", ".pypirc", ".pgpass", ".htpasswd", ".git-credentials",
  "*service-account*.json", "*adminsdk*.json",
] as const;
/** 整个目录都按密钥处理的目录名（任一层）。 */
export const SECRET_DIR_NAMES = [".git", ".aws", ".ssh", ".gnupg", ".kube", ".docker"] as const;

const globToRe = (g: string): string => g.split("*").map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*");
const SECRET_NAME_SRC = [...SECRET_FILE_GLOBS, ...SECRET_DIR_NAMES].map(globToRe).join("|");
/** T299 · 一个路径段的名字是不是密钥文件 / 密钥目录（上面两张表）。所有项目的读出口都按它拦。 */
export const SECRET_NAME_RE = new RegExp(`^(?:${SECRET_NAME_SRC})$`, "i");
/** 主项目里按任一路径段的名字认出的密钥 / 会话库文件（上面两张表 + 数据库文件）。 */
export const MAIN_PROJECT_DENY_NAME = new RegExp(`^(?:${SECRET_NAME_SRC}|.+\\.(?:db|sqlite3?)(?:-wal|-shm|-journal)?)$`, "i");

/** T299 · 相对路径（`/` 或平台分隔符）里有没有一段是密钥名。/code/tree 与 git 视图按它藏内容。 */
export function isSecretPath(rel: string): boolean {
  return rel.split(/[\\/]/).some((s) => SECRET_NAME_RE.test(s));
}

const fold = (p: string): string => p.toLowerCase();

function insideRel(base: string, target: string): string | null {
  const rel = relative(base, target);
  return rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel) ? rel : null;
}

/**
 * 读出口（`/file`、`/doc`、genkiai-attach）的完整判据：请求的写法（`lexical`，未解 symlink）与解析后的真实路径（`real`）都过
 * `controlPathDenied`。只判 `real`：`.env` 做成 symlink 指向 `environments/production.env`、或 `.aws` 目录 symlink 到普通名字的目录，就放行了；
 * 只判 `lexical`：`README.md` 指向 `.env` 就放行了。两个都已证明在 `rootReal` 之内。
 */
export function readPathDenied(root: string, rootReal: string, lexical: string, real: string): boolean {
  return controlPathDenied(root, rootReal, real) || controlPathDenied(root, rootReal, lexical);
}

/**
 * `real` 是不是控制面路径（应按「没有这个文件」处理）。`root` = 项目 root 的原始写法，`rootReal` = 它的 realpath，
 * `real` = 候选文件的 realpath（已证明在 `rootReal` 之内）。纯函数（除了读登记表）。
 */
export function controlPathDenied(root: string, rootReal: string, real: string): boolean {
  const rel = insideRel(rootReal, real);
  if (!rel) return false;
  const relFolded = fold(rel);
  const segments = relFolded.split(sep);
  if (segments.some((s) => SECRET_NAME_RE.test(s))) return true;
  if (!registered) return false;
  const denied: string[] = [];
  for (const abs of [registered.dataDir, registered.staffRoot]) {
    const r = insideRel(resolve(root), abs) ?? insideRel(rootReal, abs);
    if (r) denied.push(fold(r));
  }
  const isMain = resolve(root) === registered.repoRoot || rootReal === registered.repoRoot;
  if (isMain) denied.push(...MAIN_PROJECT_DENY.map((d) => fold(d.split("/").join(sep))));
  if (denied.some((d) => relFolded === d || relFolded.startsWith(d + sep))) return true;
  return isMain && segments.some((s) => MAIN_PROJECT_DENY_NAME.test(s));
}

/** 会话库文件名（`*.db` / `*.sqlite*`）。staff 读通道的 db 判据。 */
const DB_FILE_RE = /^.+\.(?:db|sqlite3?)(?:-wal|-shm|-journal)?$/i;

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * staff `staff_search` 的 deny 正则源，**相对搜索目录 `searchReal`**（worker 对 `relative(rootReal_worker=searchReal, file)` 判）——
 * 交给搜索 worker 在**扫描前**跳过，使被禁文件根本不被读、不计数、不占 `maxMatches` 配额（段名 excludeRe 做不到根相对，会漏自定义目录名 + 误伤任意层同名源码）。
 * 任意项目：任一层的 `.git`（文件或目录、大小写不敏感——worker 自带的 `SEARCH_SKIP_DIRS` 只跳小写 `.git` 目录）。
 * 主项目另加：平台目录 / 文件（`MAIN_PROJECT_DENY` + 注册的 dataDir / staffRoot，**只取落在搜索目录之内的**——搜子目录时顶层 deny 不在其下、不套用）
 * 与**任意层**的 `*.db` / `*.sqlite*`。
 */
export function staffSearchDenyRelRe(root: string, rootReal: string, searchReal: string): string | null {
  // `.git` 任一层、**文件或目录**、大小写不敏感（worker 以 "i" 编译；worker 自带的 SEARCH_SKIP_DIRS 只跳小写 `.git` 目录、漏 worktree 的 `.git` 文件与 `.GIT`）——所有项目都拒。
  const parts: string[] = [String.raw`(?:^|/)\.git(?:/|$)`];
  if (registered) {
    const isMain = resolve(root) === registered.repoRoot || rootReal === registered.repoRoot;
    if (isMain) {
      // **项目根相对**的 deny 目录 / 文件（统一字符串空间，避开 realpath vs resolve 的软链前缀差，如 macOS /var ↔ /private/var）。
      const fromRoot = MAIN_PROJECT_DENY.map((d) => fold(d.split("/").join("/")));
      for (const abs of [registered.dataDir, registered.staffRoot]) {
        // 与 `staffControlDenied` 同款的多根兜底：dataDir / staffRoot 可能存成 realpath 或 resolve 拼写，挨个试出项目根相对的 rel。
        const r = insideRel(rootReal, abs) ?? insideRel(resolve(root), abs) ?? insideRel(registered.repoRoot, abs);
        if (r) fromRoot.push(fold(r.split(sep).join("/")));
      }
      // 搜索目录相对项目根（rootReal 与 searchReal 同为 realpath 空间）。worker 的 relFromRoot 相对搜索目录，故把 deny 切成相对搜索目录。
      const sdr = insideRel(rootReal, searchReal);
      const searchDirRel = sdr ? fold(sdr.split(sep).join("/")) : "";
      const rels: string[] = [];
      for (const dr of fromRoot) {
        if (searchDirRel === "") rels.push(dr);
        else if (dr.startsWith(`${searchDirRel}/`)) rels.push(dr.slice(searchDirRel.length + 1)); // dr === searchDirRel 搜不进来（禁目录在 resolvePath 就拒）
      }
      const uniq = [...new Set(rels)].filter(Boolean);
      if (uniq.length) parts.push(`^(?:${uniq.map(escapeRe).join("|")})(?:/|$)`);
      parts.push(String.raw`(?:^|/)[^/]+\.(?:db|sqlite3?)(?:-wal|-shm|-journal)?$`); // 任意层的 *.db / *.sqlite*
    }
  }
  return parts.map((p) => `(?:${p})`).join("|");
}

/**
 * Assistant（staff）只读通道专用的控制面 deny —— 只补 `SENSITIVE_SEGMENT_RE` 没盖到的那部分：
 * ① 任意项目：任一层是 `.git`（带远端凭据 / 仓库配置）硬拒；
 * ② 主项目（root = 仓根）：平台目录 / 文件（`MAIN_PROJECT_DENY`：config.json / config / data / backups / logs / staff /
 *    client/server/data，含登记的 dataDir / staffRoot）与会话库 `*.db` / `*.sqlite*` 硬拒。
 * **不含密钥文件**（`.env` / `KEYS.md` / 私钥 / `.ssh` / `.aws` / `.env.example`）：那些在 staff 侧按 `SENSITIVE_SEGMENT_RE`
 * 走 owner 揭示卡（决议 39 的刻意功能，与网页 `/file` 的硬拒策略不同），这里不碰。命中按「没有这个文件」处理。
 * 入参同 `controlPathDenied`：`real` 已证明在 `rootReal` 之内。未登记（单测）⇒ 只剩 `.git` 那一条。
 */
export function staffControlDenied(root: string, rootReal: string, real: string): boolean {
  const rel = insideRel(rootReal, real);
  if (!rel) return false;
  const relFolded = fold(rel);
  const segments = relFolded.split(sep);
  if (segments.includes(".git")) return true;
  if (!registered) return false;
  const isMain = resolve(root) === registered.repoRoot || rootReal === registered.repoRoot;
  if (!isMain) return false;
  const denied = MAIN_PROJECT_DENY.map((d) => fold(d.split("/").join(sep)));
  for (const abs of [registered.dataDir, registered.staffRoot]) {
    const r = insideRel(resolve(root), abs) ?? insideRel(rootReal, abs);
    if (r) denied.push(fold(r));
  }
  if (denied.some((d) => relFolded === d || relFolded.startsWith(d + sep))) return true;
  return segments.some((s) => DB_FILE_RE.test(s));
}

