/**
 * ops.rsi.am（`client/ops`，独立的 Cloudflare Worker）打母舰的几条口。放在登录闸**之前**，凭 `Authorization: Bearer <opsToken>`
 *（secrets `opsToken`，≥ 32 字符，定时比较）；没配 opsToken ⇒ 一律 404（不泄露存在），配了但不对 ⇒ 401。
 * T299 · 配了 `opsAccess`（Cloudflare Access 应用）⇒ 先验 Access 签的 JWT（ops-access.ts），不对 ⇒ 401 `access_required`
 *（取不到公钥 ⇒ 503），再验 bearer。没配 ⇒ 只验 bearer（`status.opsAccess` = false，ops 页标出来）。写了但不合格（`"invalid"`）
 * ⇒ 一律 503 `access_misconfigured`，不退回只验 bearer。
 *
 * deploy-relay / push-updates 要跑几十秒到几分钟 —— Cloudflare 源站 100s 超时 —— 所以这两条是**后台作业**：立刻回 jobId，
 * Worker 轮询 `jobs/:id`（作业记录只在内存、1 小时；重启丢了 Worker 会显示"母舰不可达 / 作业不存在"，不冒充成功）。
 * restart-services 本来就是异步流水（hub.startMainServiceRestart），进度在 `status.restart`。
 * T285 · `status.host` = 母舰本机的 CPU / 内存 / 硬盘读数（host-readings.ts）。
 * T320 · `status.git` = 装机根仓库的激活事实（HEAD、工作树干不干净、最近一次 `audit @` 之后还有几个 commit 没 review、自在线 build 起
 * 还没上线的 commit 与各自的风险档）；ops 页 Restart services 的确认弹窗把它写成三行事实，按钮不因它禁用。「在线 build」= 本进程启动时认的版本
 *（`deps.build`，build-version.ts：母舰上先认 `<dataDir>/builds/active.json` 激活戳 —— 回滚之后是恢复的那一代，不是 HEAD；没有戳 / 产物指纹对不上 ⇒ HEAD），
 * `status.build.activated` 说它是不是来自激活戳。`status.build.prev` = 能回滚到的上一个 build（main-project-restart.ts `DistSnapshots`）；
 * `restart-services` 的体带 `rollback: true` ⇒ 不 build、恢复它再重启。
 *
 * 路由：`GET status` · `POST restart-services` · `POST deploy-relay` · `POST push-updates` · `GET jobs/:id` ·
 * 2026-10-30 自节点 · `GET nodes`（代打 relay `/admin/nodes`：`{ ok:true, nodes: SelfNodeRow[], upstream }`；relay 失败 ⇒ 仍 200
 * `{ ok:false, code:"relay_error", detail, upstream }` —— 5xx 会被 Cloudflare 换成 HTML 页）与 `POST nodes/:id/disable {disabled, reason?}`
 *（同步、几毫秒；`ops node disable` 一行带 via / reason / nodeId / disabled）。这两条与 deploy-relay / push-updates 一样要 relayAdmin，否则 404 `not_admin_host`。
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { gitExec, isGitFailed } from "./git-exec.js";
import type { HttpDeps } from "./http.js";
import { createLogger } from "./log.js";
import { inspectPrevBuild, type MainRestartRunOptions, type SavedBuild } from "./main-project-restart.js";
import { AccessJwtVerifier, type OpsAccessConfig } from "./ops-access.js";
import { RISK_TIER_ORDER, riskTierOf, type RiskTier } from "./orchestrator/risk-tier.js";
import { NODE_ID_RE } from "./relay-admin.js";

const log = createLogger("ops-api");
const JOB_TTL_MS = 60 * 60_000;
/** T309 · 作业跑过这么久还没收尾 ⇒ 一次 WARN `ops job still running`（实测 deploy-relay 18.6–23.2 s、push-updates 6.2–6.6 s）。`STUDIO_OPS_JOB_STUCK_MS` 是冒烟的测试缝，生产不设；每次起作业都读。 */
function opsJobStuckMs(): number {
  const v = Number(process.env["STUDIO_OPS_JOB_STUCK_MS"]);
  return Number.isFinite(v) && v > 0 ? v : 120_000;
}
const MAX_JOBS = 50;
const MAX_BODY = 16 * 1024;

export interface OpsJob {
  id: string;
  kind: "deploy-relay" | "push-updates";
  startedAt: number;
  endedAt?: number;
  state: "running" | "done" | "failed";
  result?: Record<string, unknown>;
}

type OpsDeps = Pick<HttpDeps, "hub" | "relayAdmin" | "build" | "cfg" | "hostReadings">;

const jobs = new Map<string, OpsJob>();

let verifier: AccessJwtVerifier | null = null;
/** 公钥缓存跟着 verifier 走：配置不变就一直用同一个。 */
function verifierFor(cfg: OpsAccessConfig): AccessJwtVerifier {
  if (!verifier || verifier.cfg.teamDomain !== cfg.teamDomain || verifier.cfg.aud !== cfg.aud) verifier = new AccessJwtVerifier(cfg);
  return verifier;
}

/** JWT 不对的拒绝行按原因节流：同一原因 60 s 内只记一行，下一行带这段时间压下的次数 —— 局域网上的扫描不能把日志刷满。 */
const REJECT_LOG_GAP_MS = 60_000;
const rejectLog = new Map<string, { at: number; suppressed: number }>();
function logAccessReject(reason: string, req: IncomingMessage, path: string): void {
  const now = Date.now();
  const prev = rejectLog.get(reason);
  if (prev && now - prev.at < REJECT_LOG_GAP_MS) {
    prev.suppressed++;
    return;
  }
  rejectLog.set(reason, { at: now, suppressed: 0 });
  const cfIp = req.headers["cf-connecting-ip"];
  log.warn("ops request refused: no valid Cloudflare Access token", {
    reason,
    path,
    peer: req.socket?.remoteAddress ?? null,
    ...(typeof cfIp === "string" ? { cfIp: cfIp.slice(0, 64) } : {}),
    ...(prev?.suppressed ? { suppressed: prev.suppressed } : {}),
  });
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.end(JSON.stringify(body));
}

/** 按**字节**长度先比（UTF-16 等长的非 ASCII 假 token 字节数不等，timingSafeEqual 会抛 RangeError 变 500）。 */
function tokenOk(expected: string, req: IncomingMessage): boolean {
  const auth = String(req.headers["authorization"] ?? "");
  const m = /^Bearer\s+(\S+)$/.exec(auth);
  if (!m) return false;
  const a = Buffer.from(m[1]!, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size <= MAX_BODY) chunks.push(c);
    });
    req.on("end", () => {
      if (size > MAX_BODY) return resolve({});
      try {
        const v: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        resolve(v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
      } catch {
        resolve({});
      }
    });
    req.on("error", () => resolve({}));
  });
}

function reasonOf(body: Record<string, unknown>, fallback: string): string {
  const r = typeof body["reason"] === "string" ? body["reason"].replace(/[\r\n\t]+/g, " ").trim().slice(0, 160) : "";
  return r || fallback;
}

function pruneJobs(): void {
  const now = Date.now();
  for (const [id, j] of jobs) if (j.endedAt && now - j.endedAt > JOB_TTL_MS) jobs.delete(id);
  if (jobs.size > MAX_JOBS) {
    const ended = [...jobs.values()].filter((j) => j.endedAt).sort((a, b) => a.endedAt! - b.endedAt!);
    for (const j of ended.slice(0, jobs.size - MAX_JOBS)) jobs.delete(j.id);
  }
}

function runningJob(kind: OpsJob["kind"]): OpsJob | undefined {
  for (const j of jobs.values()) if (j.kind === kind && j.state === "running") return j;
  return undefined;
}

/**
 * T306 · 失败作业的终局行自带原因：`keys` 与 `detail` 的首行（≤200 字）。全文在 `job.result` 里，按 id 查得到。
 * `keys` 每条失败行都带：preflight 不过时是没过的那几条，过了 preflight 才失败（publish 退非零或被杀、relay 不可达 / 拒收）是 `[]`，
 * 那时原因在 `detail`。publish 失败的行另带 `code / timedOut / signal`（被上限或信号杀掉时 code 是 null）、`artifact`（脚本已打出产物行时），
 * `local.lastStage` 是脚本停下时所在的那一步（作业体经 `logFields` 交来）。成功的行形状不变。
 */
function failureFields(result: Record<string, unknown>): Record<string, unknown> {
  const keys = Array.isArray(result["keys"]) ? result["keys"] : [];
  const first = String(result["detail"] ?? "").split("\n", 1)[0]!.slice(0, 200);
  return { keys, ...(first ? { detail: first } : {}) };
}

/**
 * `run` 收到作业 id：作业里的日志行带上它，与 `ops job finished` 对得上（T306）。
 * T309 · 起作业那一刻只落 debug `ops … started`：终局行 `ops job finished` 自己带 startedAt 与 `origin`（reason / via / restartOnly 或 force），started 的每一格它都有。
 * 作业跑过 `opsJobStuckMs()` 还没收尾 ⇒ 一次 WARN `ops job still running`（卡住的作业从前要等它结束才看得见）。
 */
/** 作业体的结果。`logFields`（T311 ②）只并进 `ops job finished` 那一行（分段账：push-updates 的 `local` / `upstream`、deploy-relay 的 `stages`），不进 `job.result`（ops 页读的回执形状不变）。 */
type OpsJobOutcome = Record<string, unknown> & { ok: boolean; logFields?: Record<string, unknown> };

/** T318 D1 · deploy-relay 成功回执里进终局行的那几格（与 relay-admin `deploy relay` 行逐字同名）；relay-admin 标了没读到回执（`degraded`）⇒ 原样带出（它另有 WARN）。 */
/** 回执里与 `ops job finished` 本身撞名的两格：`startedAt` 是 relay 进程的启动时刻，`ms` 是脚本自报的墙钟。 */
const RECEIPT_RENAMES: Readonly<Record<string, string>> = { startedAt: "relayStartedAt", ms: "scriptMs" };

/** T318 D1 · 成功的 deploy 并进 `ops job finished`：作业里降 debug 的那行 `deploy relay` 的每一格这里都有 —— 回执全部字段（撞名的按 RECEIPT_RENAMES 改名，
 *  `stages` 走行上那一格）、`state` 叫 `chosenFrom`（与回给面板的同名）、没读到回执 ⇒ `degraded`。 */
function deployReceiptFields(out: { receipt?: Record<string, unknown>; degraded?: boolean; chosenFrom?: string }, scriptMs: unknown): Record<string, unknown> {
  const chosen = out.chosenFrom ? { chosenFrom: out.chosenFrom } : {};
  if (!out.receipt) return { ...chosen, ...(out.degraded ? { degraded: true } : {}) };
  const receipt: Record<string, unknown> = { ...out.receipt, ...(scriptMs !== undefined ? { ms: scriptMs } : {}) };
  return { ...chosen, ...Object.fromEntries(Object.entries(receipt).filter(([k, v]) => k !== "stages" && v !== undefined).map(([k, v]) => [RECEIPT_RENAMES[k] ?? k, v])) };
}

function startJob(kind: OpsJob["kind"], origin: { reason: string } & Record<string, unknown>, run: (jobId: string) => Promise<OpsJobOutcome>): OpsJob {
  pruneJobs();
  const job: OpsJob = { id: randomBytes(8).toString("hex"), kind, startedAt: Date.now(), state: "running" };
  jobs.set(job.id, job);
  const stuck = setTimeout(() => {
    if (job.state === "running") log.warn("ops job still running", { kind, id: job.id, ms: Date.now() - job.startedAt, ...origin });
  }, opsJobStuckMs());
  stuck.unref();
  void run(job.id)
    .then(({ logFields, ...result }) => {
      clearTimeout(stuck);
      job.endedAt = Date.now();
      job.state = result.ok ? "done" : "failed";
      job.result = result;
      log.info("ops job finished", { kind, id: job.id, ok: result.ok, ms: job.endedAt - job.startedAt, startedAt: job.startedAt, ...origin, ...(result.ok ? {} : failureFields(result)), ...(logFields ?? {}) });
    })
    .catch((err: unknown) => {
      clearTimeout(stuck);
      job.endedAt = Date.now();
      job.state = "failed";
      job.result = { ok: false, detail: (err instanceof Error ? err.message : String(err)).slice(0, 500) };
      log.warn("ops job threw", { kind, id: job.id, startedAt: job.startedAt, ...origin, detail: String(job.result["detail"]) });
    });
  return job;
}

export function listOpsJobs(): OpsJob[] {
  pruneJobs();
  return [...jobs.values()].sort((a, b) => b.startedAt - a.startedAt).slice(0, 10);
}

// ── T320 · 激活事实（status.git）────────────────────────────────────────────

/** 一个还没上线的 commit：自在线 build（`build.sha`）起、HEAD 上新增的那些，各自按改动路径分档（risk-tier.ts，与 Auto-Run 的 review 深度同一份判据）。 */
export interface OpsPendingCommit {
  sha: string;
  subject: string;
  tier: RiskTier;
}

export interface OpsGitFacts {
  head: string | null;
  dirty: boolean;
  /** 最近一个记一轮 review 的 audit 提交（`audit @ <sha> (#N)` / `(#N, …)`，bugfind / grade / 人工关闸那几种不算；往回看 60 个）：它审的是哪个 sha、
   *  那之后还有几个不是 audit 的 commit。没有 ⇒ null */
  lastAudit: { auditCommit: string; reviewedSha: string; commitsSinceReviewed: number } | null;
  /** 最新的在前，最多 `OPS_PENDING_LIST_MAX` 条（`pendingCount` 是全数，`highestTier` 按全数算） */
  pending: OpsPendingCommit[];
  /** 自在线 build 起的 commit 总数；在线 build 的 sha 不知道 / 不在 HEAD 的祖先里 ⇒ null（页面写 unknown，不冒充 none） */
  pendingCount: number | null;
  highestTier: RiskTier | null;
  liveSha: string | null;
  sampledAt: number;
}

/** 一条 git 命令（args 不含 `-C`）；冒烟换成桩。 */
export type OpsGitRunner = (args: string[]) => Promise<string>;

/** 事实最多旧这么久：ops 页每 30 秒取一次总览，重启在跑时每 5 秒 —— 30 秒内同一份，git 一分钟最多起两轮。 */
export const OPS_GIT_TTL_MS = 30_000;
/** status 最多为 git 等这么久；没等到 ⇒ 先回上一份（没有就 null），这一轮在后台跑完填缓存。Worker 对 status 的超时是 12 s：git 慢不许把 Studio 卡片拖红。 */
const OPS_GIT_WAIT_MS = 2_500;
/** 每一条 git 的超时（经 gitExec，后台跑完为止）。 */
const OPS_GIT_CALL_TIMEOUT_MS = 8_000;
const OPS_PENDING_LIST_MAX = 50;
const AUDIT_SUBJECT_RE = /^audit @ ([0-9a-f]{7,40})/;
/**
 * T320 · 标题记的是一轮 review：`audit @ <sha> (#N)` / `(#N, …)`（与 skills/review/evals/build.mjs 的 ROUND_SUBJECT 同形；宿主机械写的
 * `host all-green` / `host minor-only` 也是这个形状、也算 —— reviewer 真审过那个 sha）。括号里点名 bugfind（根因记录）、grade（grade 修复轮）、
 * gate closed（人工关闸）的不算：那个 sha 没有被一轮 review 覆盖，拿它当「上一次 review」会让弹窗说 HEAD 已审过。
 */
const REVIEW_ROUND_RE = /^audit @ ([0-9a-f]{7,40}) \(#\d+(?:\)|,([^)]*)\))/;
const NOT_REVIEW_ROUND_RE = /\bbugfind\b|\bgrade\b|\bgate closed\b/i;

/** 一轮 review 的 audit 标题 ⇒ 它审的 sha（标题里那一截）；其余（bugfind / grade / 人工关闸 / 不是 audit）⇒ null。导出供冒烟直测。 */
export function reviewedShaOfSubject(subject: string): string | null {
  const m = REVIEW_ROUND_RE.exec(subject);
  if (!m) return null;
  return m[2] !== undefined && NOT_REVIEW_ROUND_RE.test(m[2]) ? null : m[1]!;
}
const SHA_RE = /^[0-9a-f]{40,64}$/;

function parseLog(out: string): Array<{ sha: string; subject: string }> {
  const rows: Array<{ sha: string; subject: string }> = [];
  for (const line of out.split("\n")) {
    const tab = line.indexOf("\t");
    const sha = (tab < 0 ? line : line.slice(0, tab)).trim();
    if (SHA_RE.test(sha)) rows.push({ sha, subject: tab < 0 ? "" : line.slice(tab + 1).trim() });
  }
  return rows;
}

/**
 * 把一个（可能是短的）sha 解析成完整的 commit；没有这个对象 ⇒ null，其余失败（超时 / 连不上）上抛。
 * 用 `rev-list --ignore-missing --no-walk`（不认识 ⇒ 空输出、退 0）而不是 `rev-parse --verify`（退 1）：接入端把短命令的非 0 退出记成一行 INFO，
 * 预期之内的「没有」不该每 30 秒占一行默认通道（T286 同类）。短 sha 有歧义 ⇒ git 退 128 ⇒ 同样当没有。
 */
async function resolveCommit(git: OpsGitRunner, rev: string): Promise<string | null> {
  try {
    const out = (await git(["rev-list", "--ignore-missing", "--no-walk", rev, "--"])).trim().split("\n")[0] ?? "";
    return SHA_RE.test(out) ? out : null;
  } catch (err) {
    if (isGitFailed(err)) return null;
    throw err;
  }
}

async function lastAuditOf(git: OpsGitRunner, recent: Array<{ sha: string; subject: string }>): Promise<OpsGitFacts["lastAudit"]> {
  // 只认记一轮 review 的那几种标题：更新的 bugfind / grade audit 叠在上面时，审过的范围仍从那一轮 review 起算
  const at = recent.findIndex((c) => reviewedShaOfSubject(c.subject) !== null);
  if (at < 0) return null;
  const audit = recent[at]!;
  const prefix = reviewedShaOfSubject(audit.subject)!;
  const reviewed = await resolveCommit(git, prefix);
  // 审过的 sha 还在 ⇒ 数 reviewed..HEAD 里不是 audit 的；不在了（改写过历史）⇒ 只数这个 audit 提交之上的（下限，不多报）
  const since = reviewed ? parseLog(await git(["log", "--no-color", "--format=%H%x09%s", "-n", "1000", `${reviewed}..HEAD`])) : recent.slice(0, at);
  return { auditCommit: audit.sha, reviewedSha: reviewed ?? prefix, commitsSinceReviewed: since.filter((c) => !AUDIT_SUBJECT_RE.test(c.subject)).length };
}

async function pendingOf(git: OpsGitRunner, liveSha: string | null, head: string): Promise<{ pending: OpsPendingCommit[]; count: number | null; highest: RiskTier | null }> {
  const unknown = { pending: [], count: null, highest: null };
  if (!liveSha || !/^[0-9a-f]{7,64}$/.test(liveSha)) return unknown;
  const live = await resolveCommit(git, liveSha);
  if (!live) return unknown;
  if (live === head) return { pending: [], count: 0, highest: null };
  // 祖先判定用 merge-base 的输出（= live ⇒ 是祖先），不用 `--is-ancestor` 的退出码：「不是」那一支退 1 会被接入端记成 INFO（同上）。没有共同祖先 ⇒ 退 1 ⇒ 同样 unknown
  let base: string;
  try {
    base = (await git(["merge-base", live, head])).trim();
  } catch (err) {
    if (isGitFailed(err)) return unknown;
    throw err;
  }
  if (base !== live) return unknown;
  // 两条 log、同一个范围同一种走法（顺序一致）：一条带 sha + 标题，一条带每个 commit 的改动路径（与 diff-tree --name-only -r 同义；--no-renames ⇒ 挪走的旧路径也算进分档）
  const rows = parseLog(await git(["log", "--no-color", "--format=%H%x09%s", `${live}..${head}`]));
  const paths = parseNameOnlyZ(await git(["log", "-z", "--no-color", "--no-renames", "--name-only", "--format=%x1e%H", `${live}..${head}`]), rows.map((r) => r.sha));
  // 两条对不上（解析不出同一串 commit）⇒ 不猜：pending 当作不知道（页面写 unknown），不拿少了路径的分档冒充
  if (!paths) return unknown;
  const all: OpsPendingCommit[] = [];
  let highest: RiskTier | null = null;
  rows.forEach((row, i) => {
    const tier = riskTierOf(paths[i]!).tier;
    if (highest === null || RISK_TIER_ORDER[tier] > RISK_TIER_ORDER[highest]) highest = tier;
    all.push({ ...row, subject: row.subject.slice(0, 200), tier });
  });
  return { pending: all.slice(0, OPS_PENDING_LIST_MAX), count: all.length, highest };
}

/**
 * T320 · `git log -z --name-only --format=%x1e%H` 的输出 ⇒ 每个 commit 的改动路径（按 `shas` 的顺序），原样无损：不加 -z 时 git 把非 ASCII / 引号 / 换行
 * 的文件名 C 风格转义并加引号（`"client/ops/src/\303\251.ts"`），带着引号的路径过不了 riskTierOf 的前缀判据，部署面的改动就被报成 medium。
 * -z 下每一项以 NUL 结尾：头一项是 `\x1e<sha>`，路径紧随其后（第一个路径前有 git 补的一个换行，剥掉这一个），空 commit / merge 没有路径。
 * 头只认「下一个应到的 sha」（来自同一范围的另一条 log）：文件名里就算有 `\x1e` 也冒充不了还没出现的 commit。对不上 / 有剩 ⇒ null。导出供冒烟直测。
 */
export function parseNameOnlyZ(out: string, shas: readonly string[]): string[][] | null {
  const lists: string[][] = [];
  let first = false;
  for (const token of out.split("\0")) {
    if (lists.length < shas.length && token === `\x1e${shas[lists.length]}`) {
      lists.push([]);
      first = true;
      continue;
    }
    if (token === "" && !first) continue;
    const current = lists.at(-1);
    if (!current) return null;
    const path = first && token.startsWith("\n") ? token.slice(1) : token;
    first = false;
    if (path) current.push(path);
  }
  return lists.length === shas.length ? lists : null;
}

/** 采一份激活事实。任一条 git 失败（不是「git 答了不」那种）⇒ null，从不抛。 */
export async function sampleOpsGitFacts(git: OpsGitRunner, liveSha: string | null): Promise<OpsGitFacts | null> {
  try {
    const [headOut, statusOut, logOut] = await Promise.all([
      git(["rev-parse", "--verify", "HEAD"]),
      git(["--no-optional-locks", "status", "--porcelain"]),
      git(["log", "--no-color", "--format=%H%x09%s", "-n", "60", "HEAD"]),
    ]);
    const head = headOut.trim();
    if (!SHA_RE.test(head)) return null;
    const [lastAudit, pend] = await Promise.all([lastAuditOf(git, parseLog(logOut)), pendingOf(git, liveSha, head)]);
    return {
      head,
      dirty: statusOut.trim().length > 0,
      lastAudit,
      pending: pend.pending,
      pendingCount: pend.count,
      highestTier: pend.highest,
      liveSha,
      sampledAt: Date.now(),
    };
  } catch (err) {
    log.debug("ops git facts unavailable", { err: err instanceof Error ? err.message.slice(0, 200) : String(err) });
    return null;
  }
}

let gitFactsCache: { key: string; at: number; value: OpsGitFacts | null } | null = null;
let gitFactsFlight: { key: string; promise: Promise<OpsGitFacts | null> } | null = null;
const LATE = Symbol("late");

/** 冒烟用：清掉缓存与在途的那一轮。 */
export function resetOpsGitFactsForTests(): void {
  gitFactsCache = null;
  gitFactsFlight = null;
}

/**
 * 30 秒缓存（失败的 null 也缓存：git 坏着时不每一发都去撞）；同一个 key 同时只跑一轮。等不到 `waitMs` ⇒ 回上一份（同 key，可能旧于 30 秒，
 * `sampledAt` 照实写着），没有就 null。`now` 是冒烟的测试缝。
 */
export async function cachedOpsGitFacts(key: string, sample: () => Promise<OpsGitFacts | null>, opts: { now?: number; waitMs?: number } = {}): Promise<OpsGitFacts | null> {
  const now = opts.now ?? Date.now();
  if (gitFactsCache && gitFactsCache.key === key && now - gitFactsCache.at < OPS_GIT_TTL_MS) return gitFactsCache.value;
  if (!gitFactsFlight || gitFactsFlight.key !== key) {
    const flight: { key: string; promise: Promise<OpsGitFacts | null> } = {
      key,
      promise: sample()
        .catch(() => null)
        .then((value) => {
          gitFactsCache = { key, at: Date.now(), value };
          if (gitFactsFlight === flight) gitFactsFlight = null;
          return value;
        }),
    };
    gitFactsFlight = flight;
  }
  const flight = gitFactsFlight;
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<typeof LATE>((resolveLate) => {
    timer = setTimeout(() => resolveLate(LATE), opts.waitMs ?? OPS_GIT_WAIT_MS);
    timer.unref();
  });
  const v = await Promise.race([flight.promise, late]);
  clearTimeout(timer);
  if (v !== LATE) return v;
  return gitFactsCache && gitFactsCache.key === key ? gitFactsCache.value : null;
}

/** status 用的那一份：装机根（cfg.repoRoot，Restart services 构建的就是它）经唯一 git 执行口（平台身份、每条带超时）；没有 repoRoot（冒烟的假 deps）⇒ null。 */
function opsGitFacts(repoRoot: string | undefined, liveSha: string | null): Promise<OpsGitFacts | null> {
  if (typeof repoRoot !== "string" || !repoRoot) return Promise.resolve(null);
  const git: OpsGitRunner = (args) => gitExec({ projectId: null }, repoRoot, args, { timeoutMs: OPS_GIT_CALL_TIMEOUT_MS, maxBytes: 4 * 1024 * 1024 });
  return cachedOpsGitFacts(`${repoRoot}\0${liveSha ?? ""}`, () => sampleOpsGitFacts(git, liveSha));
}

/** `status.build.prev`：`<dataDir>/builds/prev` 完整 ⇒ 它的 sha 与时刻；否则（还没拍过 / 不完整 / 没有 dataDir）null。 */
async function prevBuildOf(dataDir: string | undefined): Promise<SavedBuild | null> {
  if (typeof dataDir !== "string" || !dataDir) return null;
  const r = await inspectPrevBuild(dataDir).catch(() => null);
  return r && r.ok ? r.build : null;
}

/** 只处理 `/api/ops/*`；调用方已按前缀分发，这里对一切路径都给出响应。 */
export async function handleOpsApi(deps: OpsDeps, req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
  const token = deps.cfg.opsToken;
  if (!token) return json(res, 404, { code: "no_such_route", message: "Unknown route" });
  let via: string | null = null;
  if (deps.cfg.opsAccess === "invalid") {
    logAccessReject("misconfigured", req, path);
    return json(res, 503, { code: "access_misconfigured", message: "Studio's Cloudflare Access settings (opsAccess) are invalid, so the ops API refuses every request until they are fixed" });
  }
  if (deps.cfg.opsAccess) {
    const v = await verifierFor(deps.cfg.opsAccess).verify(req.headers["cf-access-jwt-assertion"]);
    if (!v.ok) {
      logAccessReject(v.reason, req, path);
      return v.status === 503
        ? json(res, 503, { code: "access_certs_unavailable", message: "Studio cannot get the Cloudflare Access public keys" })
        : json(res, 401, { code: "access_required", message: `A valid Cloudflare Access token is required (${v.reason})` });
    }
    via = v.id || null;
  }
  if (!tokenOk(token, req)) return json(res, 401, { code: "unauthorized", message: "ops token required" });
  const viaField = via ? { via } : {};

  if (path === "/api/ops/status" && req.method === "GET") {
    // T320 · 在线 build = 启动时认的那一份（回滚之后是激活戳里 prev 的 sha，不是 HEAD）：pending / highestTier 都从它数起
    const liveSha = deps.build.sha || null;
    const [relayRepo, git, prev] = await Promise.all([
      deps.relayAdmin ? deps.relayAdmin.repoArtifact().catch(() => null) : null,
      opsGitFacts(deps.cfg.repoRoot, liveSha),
      prevBuildOf(deps.cfg.dataDir),
    ]);
    return json(res, 200, {
      ok: true,
      // T320 · prev = 能回滚到的上一个 build（没有 ⇒ null）；老母舰不带这一格 ⇒ ops 页不显示回滚开关。activated = sha 来自激活戳 ⇒ {source, activatedAt}，HEAD 推出 ⇒ null
      build: { version: deps.build.version, sha: deps.build.sha, publishedAt: deps.build.publishedAt, activated: deps.build.activated ?? null, prev },
      restart: deps.hub.mainServiceRestartInfo(),
      busy: deps.hub.hostBusy(),
      relayAdmin: !!deps.relayAdmin,
      // T299 · false ⇒ 只凭 bearer（没配 Cloudflare Access），ops 页在 Studio 卡片上标出来
      opsAccess: !!deps.cfg.opsAccess,
      relayRepo,
      uptimeMs: Math.round(process.uptime() * 1000),
      jobs: listOpsJobs(),
      // T285 · 母舰本机的 CPU / 内存 / 硬盘读数（还没采到 ⇒ null；ops 页那一行显示「—」）
      host: deps.hostReadings?.self() ?? null,
      // T320 · 激活事实（git 不可用 ⇒ null；≤ 30 s 的缓存）
      git,
    });
  }
  if (path === "/api/ops/restart-services" && req.method === "POST") {
    const body = await readBody(req);
    const reason = reasonOf(body, "ops.rsi.am");
    // T320 · `rollback: true` ⇒ 不 build、恢复 `<dataDir>/builds/prev` 再重启。没有完整的 prev ⇒ 当场拒（rollback_unavailable），流水不起、进程不动
    if (body["rollback"] !== undefined && typeof body["rollback"] !== "boolean") return json(res, 400, { ok: false, code: "bad_request", message: "rollback must be true or false" });
    const rollback = body["rollback"] === true;
    if (rollback) {
      const prev = typeof deps.cfg.dataDir === "string" && deps.cfg.dataDir ? await inspectPrevBuild(deps.cfg.dataDir).catch(() => null) : null;
      if (!prev || !prev.ok) {
        const why = prev && !prev.ok ? prev.reason : "Studio has no data directory";
        log.info("ops restart-services", { reason, ok: false, code: "rollback_unavailable", rollback, detail: why, ...viaField });
        return json(res, 200, { ok: false, code: "rollback_unavailable", message: `Studio has no complete previous build (${why}). Restart services without the rollback option.` });
      }
    }
    // hub 的起跑口：rollback 选项原样交给 MainProjectRestarter.run
    const start: (opts?: MainRestartRunOptions) => { ok: boolean; code?: string; message?: string } = deps.hub.startMainServiceRestart.bind(deps.hub);
    const r = rollback ? start({ rollback: true }) : start();
    log.info("ops restart-services", { reason, ok: r.ok, ...(r.code ? { code: r.code } : {}), ...(rollback ? { rollback } : {}), ...viaField });
    return json(res, 200, rollback && r.ok ? { ...r, rollback: true } : r);
  }
  if (path === "/api/ops/deploy-relay" && req.method === "POST") {
    if (!deps.relayAdmin) return json(res, 404, { ok: false, code: "not_admin_host", message: "This Studio is not the GenkiAI admin host" });
    const body = await readBody(req);
    const running = runningJob("deploy-relay");
    if (running) return json(res, 409, { ok: false, code: "job_running", message: `deploy-relay ${running.id} is still running`, jobId: running.id });
    const restartOnly = body["restartOnly"] === true;
    const reason = `deploy-relay via ${reasonOf(body, "ops.rsi.am")}`;
    const relayAdmin = deps.relayAdmin;
    const job = startJob("deploy-relay", { reason, restartOnly, ...viaField }, async (jobId) => {
      const { stages, scriptMs, ...out } = await relayAdmin.deployRelay({ restartOnly, reason, jobId });
      // T318 D1 · 成功的回执事实并进 `ops job finished`：relay-admin 那行 `deploy relay` 在作业里降 debug
      return { ...out, ok: out.ok, logFields: { ...(stages ? { stages } : {}), ...(out.ok ? deployReceiptFields(out, scriptMs) : {}) } };
    });
    log.debug("ops deploy-relay started", { id: job.id, restartOnly, reason, ...viaField });
    return json(res, 200, { ok: true, jobId: job.id });
  }
  if (path === "/api/ops/push-updates" && req.method === "POST") {
    if (!deps.relayAdmin) return json(res, 404, { ok: false, code: "not_admin_host", message: "This Studio is not the GenkiAI admin host" });
    const body = await readBody(req);
    const running = runningJob("push-updates");
    if (running) return json(res, 409, { ok: false, code: "job_running", message: `push-updates ${running.id} is still running`, jobId: running.id });
    const force = body["force"] === true;
    const reason = `push-updates via ${reasonOf(body, "ops.rsi.am")}`;
    const relayAdmin = deps.relayAdmin;
    const job = startJob("push-updates", { reason, force, ...viaField }, async (jobId) => {
      // T311 ② · preflight 失败早退那一支也带 `local`（preflightMs + 各项 checks）：从前在这里被剥掉，1497 ms 对 230 ms 的差读不出来
      const { upstream, local, ...pub } = await relayAdmin.pushUpdates({ force, reason, jobId });
      // publish 失败这一支：进程事实（code / timedOut / signal / artifact）提到行的顶层，与 WARN `publish failed` 同名同值；停在哪一步（lastStage）留在 `local` 里、挨着 scriptStages。
      // 别的分支（成功、preflight 失败、relay 那一发失败）没有 `publish`，行的形状不变
      const { publish, ...timing } = local ?? {};
      // T318 D1 · 成功时 version / nudged / rolling 并进 `ops job finished`：relay-admin 那行 `push updates` 在作业里降 debug
      return { ...pub, ok: pub.ok, logFields: { ...(publish ?? {}), ...(local ? { local: timing } : {}), ...(upstream ? { upstream } : {}), ...(pub.ok ? { version: pub.version, nudged: pub.nudged ?? [], rolling: pub.rolling ?? [] } : {}) } };
    });
    log.debug("ops push-updates started", { id: job.id, force, reason, ...viaField });
    return json(res, 200, { ok: true, jobId: job.id });
  }
  // 2026-10-30 自节点 · 自节点表（relay /admin/nodes，母舰已滤形状）。relay 失败也回 200 + ok:false（同 /api/admin/tenants：5xx 被 Cloudflare 换成 HTML）
  if (path === "/api/ops/nodes" && req.method === "GET") {
    if (!deps.relayAdmin) return json(res, 404, { ok: false, code: "not_admin_host", message: "This Studio is not the GenkiAI admin host" });
    const r = await deps.relayAdmin.nodes();
    if (!r.ok) return json(res, 200, { ok: false, code: "relay_error", detail: r.detail, upstream: r.upstream });
    return json(res, 200, { ok: true, nodes: r.nodes, upstream: r.upstream });
  }
  // 2026-10-30 自节点 · 封禁 / 解封一个自节点（同步转 relay POST /admin/nodes/:id/disable）。nodeId 先过形状再拼 URL；disabled 只收布尔
  {
    const m = /^\/api\/ops\/nodes\/([^/]+)\/disable$/.exec(path);
    if (m && req.method === "POST") {
      if (!deps.relayAdmin) return json(res, 404, { ok: false, code: "not_admin_host", message: "This Studio is not the GenkiAI admin host" });
      const nodeId = m[1]!;
      if (!NODE_ID_RE.test(nodeId)) return json(res, 400, { ok: false, code: "bad_node_id", message: "nodeId must be 32 lowercase hex characters" });
      const body = await readBody(req);
      const disabled = body["disabled"];
      if (typeof disabled !== "boolean") return json(res, 400, { ok: false, code: "bad_request", message: "disabled must be true or false" });
      const reason = reasonOf(body, "ops.rsi.am");
      const r = await deps.relayAdmin.disableNode(nodeId, disabled);
      log.info("ops node disable", { reason, nodeId, disabled, ok: r.ok, ...(r.ok ? {} : { detail: r.detail, relayStatus: r.upstream.status }), ...viaField });
      if (!r.ok) return json(res, 200, { ok: false, code: "relay_error", detail: r.detail, relayCode: r.relayCode, upstream: r.upstream });
      return json(res, 200, { ok: true, nodeId, disabled, upstream: r.upstream });
    }
  }
  {
    const m = /^\/api\/ops\/jobs\/([0-9a-f]{16})$/.exec(path);
    if (m && req.method === "GET") {
      const job = jobs.get(m[1]!);
      if (!job) return json(res, 404, { ok: false, code: "no_such_job", message: "Unknown or expired job" });
      return json(res, 200, { ok: true, job });
    }
  }
  return json(res, 404, { code: "no_such_route", message: "Unknown ops route" });
}
