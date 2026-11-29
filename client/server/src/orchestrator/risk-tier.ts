/**
 * T320 · 风险分档 —— 一组改动按路径分 low / medium / high 三档，驱动 review 深度
 * 与 ops 弹窗的激活事实（契约见 client/ARCHITECTURE.md「闸的收敛规则」）。
 *
 *   high   —— 任一路径命中 `isSensitivePath()`（协议 / 状态 / 安全面的词表），
 *             或落在部署面：接入端 / relay / 供给脚本 / ops Worker / CI（`SURFACE_PREFIXES`），
 *             或是那几支直接管重启与权限的服务端文件（`SURFACE_FILES`），或是 client/scripts 下的 shell 脚本；
 *   low    —— 每一条路径都是文档（.md / .txt、docs/、rubrics/）或冒烟 / 测试脚本；文档在部署面目录下也不抬档；
 *   medium —— 其余；空路径表（取不到范围、或真没改动）也是 medium，理由 `no-paths`：拿不到证据不降档。
 *
 * PLAN 块的 `Risk:` 行（`planRisk`）**只能升不能降**：提交者知道某处比路径看起来更危险时可以把档抬上去，
 * 但路径证据说 high 的改动不会因为一行文字变成 low。
 *
 * 判档是纯函数；取路径的 `changedPathsSince` 也住在这里（经 `gitExec` 走接入端），调用方先取再判。理由串刻意是机器口吻的短串
 * （`sensitive:<path>` / `surface:<前缀或文件>` / `plan:Risk: <tier>` / `docs-only`…），整串进 runLog
 * 那一条 `risk tier:` 行，账本按前缀归类。
 */
import type { TenantCtx } from "../engine/exec.js";
import { gitExec } from "../git-exec.js";

export type RiskTier = "low" | "medium" | "high";

/** 提交者手动要严格 review 的标记：title / detail 任一处出现即算（review 深度抬到 thorough）。大小写不敏感。 */
export const STRICT_TAG_RE = /\[strict\]|\[严格\]|【严格】/i;

export function hasStrictTag(text: string): boolean {
  return STRICT_TAG_RE.test(text);
}

/**
 * 「协议 / 状态 / 安全面」的路径词表：按**路径段的词**（用 `-` `_` `.` 切开）整词匹配，
 * 目录名与文件名都算。刻意不做「`state` / `session` / `types`」这类泛词：主仓引擎会话文件
 * 都叫 `*-session.ts`，收进来等于每一项都 high，档位就没有区分力了。
 * 守卫脚本 / 测试 / 文档不算改动面（`SENSITIVE_PATH_SKIP_RE`）：改一支叫 token-revoke 的冒烟
 * 不是碰安全面。
 */
export const SENSITIVE_PATH_WORDS: ReadonlySet<string> = new Set([
  "protocol", "protocols",
  "schema", "schemas",
  "migration", "migrations",
  "auth", "oauth", "authn", "authz",
  "permission", "permissions", "acl", "rbac",
  "security", "secret", "secrets",
  "token", "tokens",
  "billing", "payment", "payments",
  "crypto",
  "db", "database",
  "store",
]);

export const SENSITIVE_PATH_SKIP_RE = /(^|\/)(scripts|tests?|__tests__|spec|specs|docs?|rubrics|archive)\/|(^|\/)(pnpm-lock\.yaml|package-lock\.json|npm-shrinkwrap\.json)$|\.(md|txt|lock)$/i;

export function isSensitivePath(path: string): boolean {
  if (SENSITIVE_PATH_SKIP_RE.test(path)) return false;
  for (const segment of path.split("/")) {
    for (const word of segment.split(/[-_.]/)) {
      if (word && SENSITIVE_PATH_WORDS.has(word.toLowerCase())) return true;
    }
  }
  return false;
}

export function sensitivePathsOf(paths: readonly string[]): string[] {
  return paths.filter(isSensitivePath);
}

/**
 * 本组改动的路径全集：`baseSha` 到工作树的 tracked diff + 未跟踪文件。取不到（baseSha 缺席、
 * 非 git 仓、git 失败、接入端连不上）⇒ null，调用方把范围记成取不到（档位不降、理由 `diff-unavailable`）。
 * 经唯一的 git 执行口 `gitExec` 走接入端（cwd 在那里换成工作机上的项目目录；与编排器其余 git 调用同一条路）。
 * 已知缺口：比的是整个工作树，同一仓里别的席位 / 别的 item 尚未提交的改动也会算进本组，
 * 可能凭别人的改动抬高档位（reviewer 的审查范围同理）。
 */
export async function changedPathsSince(ctx: TenantCtx, projectPath: string, baseSha: string | null): Promise<string[] | null> {
  if (!baseSha) return null;
  try {
    const run = (args: string[]) => gitExec(ctx, projectPath, args, { maxBytes: 8 * 1024 * 1024 });
    const tracked = await run(["-c", "core.quotepath=false", "diff", "--name-only", baseSha, "--"]);
    const untracked = await run(["-c", "core.quotepath=false", "ls-files", "--others", "--exclude-standard"]);
    const paths = new Set<string>();
    for (const line of `${tracked}\n${untracked}`.split("\n")) {
      const p = line.trim();
      if (p) paths.add(p);
    }
    return [...paths].sort();
  } catch {
    return null;
  }
}

export const RISK_TIER_ORDER: Readonly<Record<RiskTier, number>> = Object.freeze({ low: 0, medium: 1, high: 2 });

export interface RiskTierVerdict {
  tier: RiskTier;
  reasons: string[];
}

/** 部署面目录：改了就是改了别的机器上跑的东西（接入端、relay、供给、ops Worker、CI）。 */
export const RISK_SURFACE_PREFIXES: readonly string[] = [
  "client/relay/",
  "client/agent/",
  "client/scripts/provision/",
  "client/ops/",
  ".github/",
];

/** 部署面单文件：ops 管理口、主项目重启链、席位权限表。 */
export const RISK_SURFACE_FILES: ReadonlySet<string> = new Set([
  "client/server/src/ops-api.ts",
  "client/server/src/main-project-restart.ts",
  "client/server/src/staff/acl.ts",
]);

/** client/scripts 下的 shell 脚本（任意深度：host/control 的槽位脚本同样是部署面）。 */
const SURFACE_SHELL_RE = /^client\/scripts\/.+\.sh$/;

const DOC_PATH_RE = /\.(md|txt)$|(^|\/)(docs|rubrics)\//i;
const SMOKE_PATH_RE = /^client\/server\/scripts\/[^/]+-smoke\.mjs$|(^|\/)(tests|__tests__)\//;

/** 理由串最多留几条：再多的命中也只需要说明「为什么是这一档」，不必把整张 diff 抄进 runLog。 */
const MAX_REASONS = 8;

function normalizePath(path: string): string {
  return path.trim().replace(/^\.\//, "");
}

/** 部署面命中时的理由串：前缀命中记前缀（同一前缀下多少文件都只算一条），单文件 / shell 脚本记路径本身。 */
function surfaceOf(path: string): string | null {
  for (const prefix of RISK_SURFACE_PREFIXES) {
    if (path.startsWith(prefix)) return prefix;
  }
  if (RISK_SURFACE_FILES.has(path)) return path;
  if (SURFACE_SHELL_RE.test(path)) return path;
  return null;
}

function capReasons(reasons: string[]): string[] {
  if (reasons.length <= MAX_REASONS) return reasons;
  return [...reasons.slice(0, MAX_REASONS), `+${reasons.length - MAX_REASONS} more`];
}

export function riskTierOf(paths: readonly string[], opts?: { planRisk?: RiskTier | null }): RiskTierVerdict {
  const list = [...new Set(paths.map(normalizePath).filter((p) => p.length > 0))];
  let tier: RiskTier;
  let reasons: string[];
  if (list.length === 0) {
    tier = "medium";
    reasons = ["no-paths"];
  } else {
    const high: string[] = [];
    const seen = new Set<string>();
    const push = (reason: string) => {
      if (!seen.has(reason)) {
        seen.add(reason);
        high.push(reason);
      }
    };
    for (const p of list) {
      // 文档不抬档：部署面目录下的 README / PROTOCOL.md 改的是说明，不是别的机器上跑的东西（Ethan 10-19 定）。
      if (DOC_PATH_RE.test(p)) continue;
      if (isSensitivePath(p)) push(`sensitive:${p}`);
      const surface = surfaceOf(p);
      if (surface) push(`surface:${surface}`);
    }
    if (high.length > 0) {
      tier = "high";
      reasons = capReasons(high);
    } else {
      const docs = list.filter((p) => DOC_PATH_RE.test(p));
      const smokes = list.filter((p) => !DOC_PATH_RE.test(p) && SMOKE_PATH_RE.test(p));
      const code = list.length - docs.length - smokes.length;
      if (code === 0) {
        tier = "low";
        reasons = [smokes.length === 0 ? "docs-only" : docs.length === 0 ? "smoke-only" : "docs+smoke-only"];
      } else {
        tier = "medium";
        reasons = [`code-paths:${code}`];
      }
    }
  }
  // 计划只能升档：比路径档高才生效、才记一条理由；相等或更低就当没写（不出噪声理由）。
  const planRisk = opts?.planRisk ?? null;
  if (planRisk && RISK_TIER_ORDER[planRisk] > RISK_TIER_ORDER[tier]) {
    tier = planRisk;
    reasons = [...reasons, `plan:Risk: ${planRisk}`];
  }
  return { tier, reasons };
}

const RISK_WORDS: Readonly<Record<string, RiskTier>> = Object.freeze({
  low: "low",
  medium: "medium",
  high: "high",
  "低": "low",
  "中": "medium",
  "高": "high",
});

/**
 * `Risk:` 行的值 → 档位。只认第一个词（括号 / 逗号 / 破折号后面的说明不算），大小写不敏感，
 * 外层反引号 / 引号会剥掉；不认识的词 ⇒ null（调用方出 warning，不猜）。
 */
export function parseRiskTier(text: string | null | undefined): RiskTier | null {
  if (typeof text !== "string") return null;
  const head = text.trim().replace(/^[`'"“”‘’*]+/, "").split(/[\s,，;；:：(（\[【—`'"“”‘’*。.]+/)[0] ?? "";
  if (!head) return null;
  return RISK_WORDS[head.toLowerCase()] ?? null;
}
