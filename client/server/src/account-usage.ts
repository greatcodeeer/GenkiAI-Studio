import { readFileSync } from "node:fs";
import { accountsViewOf, accountUsageOf, type AccountQuota } from "@genkiai-studio/shared/agent-protocol";
import { redactSecrets } from "@genkiai-studio/shared/redact";
import { isCredentialFailure, type CliAccountQuota } from "@genkiai-studio/shared/types";
import { linkOutcomeOf } from "./agent-client/child.js";
import { readClaudeAccounts, type ClaudeAccountEntry, type ClaudeAccountState } from "./claude-account.js";
import { hasClaudeQuotaProbeForTest, observedClaudeQuota, probeClaudeQuotaIfDue } from "./claude-quota-observed.js";
import { accountAgent, noteAgentRevisions } from "./cli-credentials.js";
import { readCodexAccounts, type CodexAccountState } from "./codex-account.js";
import { readGeminiAccounts, type GeminiAccountState } from "./gemini-account.js";
import { createLogger } from "./log.js";

const log = createLogger("account-usage");

/**
 * 多账号 quota 采集（2026-08-20，Ethan 直接指令）——「同时获取全部注册账号的额度」的唯一入口。
 *
 * 2-8（E11 / C13）起**取数在工作机上**：Keychain / `.credentials.json` 读令牌、临期刷新、打 `api/oauth/usage`、起 `codex app-server` 读 rateLimits
 * 全部搬进接入端（client/agent/src/account-usage.ts，`account.usage` 帧只回数字与失败码）；setup-token 账号的 1 token 探测也在接入端
 * （`account.probe`，见 claude-quota-observed.ts）。这里留下的是**不碰凭据**的那一半：5 min 缓存 + 单飞、last-good 遮罩、失败日志的节奏、
 * 令牌账号按席位读数折行 —— 注册表读的是 cli-credentials.ts 的镜像。
 *
 * 全账号并发（Promise.allSettled），60s 缓存 + 单飞。任何一个账号失败只影响它自己那行
 * （error 字段如实带出），绝不放大成整版不可用。
 *
 * 冒烟隔离：`STUDIO_USAGE_STATE_DIR`（旧 monitor 冒烟姿态）或 `STUDIO_LIVE_USAGE=0` 时整体
 * 停用（返回空 map）——隔离实例绝不该摸真 Keychain / 真网络 / 真 codex。
 */

/** 5min 一拍（沿用退役 monitor 的 POLL_INTERVAL_MS 实测节奏）：每轮刷新要对
 *  **每个** codex 账号起停一个 app-server，60s 一轮太挥霍；quota 是 5h/7d 窗口，5min 够新。 */
const CACHE_TTL_MS = 5 * 60_000;
/** `account.usage` 的时限：接入端对每个 codex 账号起停一个 app-server（最长 25 s）+ claude 刷新 / 请求（10 s）并发。 */
const USAGE_REQUEST_TIMEOUT_MS = 45_000;

export interface AccountsQuotaSnapshot {
  fetchedAt: number;
  /** accountId → quota。live 采集停用时三个 map 都为空。 */
  claude: Record<string, CliAccountQuota>;
  codex: Record<string, CliAccountQuota>;
  /** 只有接入端回了行的 Gemini 账号（老接入端回空表；接入端用户自己家目录里的账号不出行）。没有行 ⇒ 展示端照旧只画登录状态（`geminiAccountQuota`）。 */
  gemini: Record<string, CliAccountQuota>;
}

/** **fail-closed**：只有 main bootstrap 在真引擎（非 mock）下显式打开。冒烟隔离实例的
 *  标准姿态是 `STUDIO_ENGINE=mock`，它们大多**不设** STUDIO_USAGE_STATE_DIR —— 只靠那个
 *  env 判，会让每个隔离实例的推送 watcher 都去摸真 Keychain / 打真 usage API / 对真
 *  ~/.codex 起 app-server。 */
let liveUsageAllowed = false;

export function setLiveUsageAllowed(value: boolean): void {
  liveUsageAllowed = value;
}

export function liveUsageEnabled(): boolean {
  if (quotaStubFile()) return true; // 冒烟 stub：走假数据，不摸 Keychain/网络/codex
  if (process.env["STUDIO_LIVE_USAGE"] === "0") return false;
  if (process.env["STUDIO_LIVE_USAGE"] === "1") return true;
  if (!liveUsageAllowed) return false;
  return !process.env["STUDIO_USAGE_STATE_DIR"]?.trim();
}

/** 冒烟注入缝（隔离实例专用，与 STUDIO_MAIN_CONFIG 同手法）：指向一个 JSON 文件
 *  `{ claude: { "<configDir>": CliAccountQuota }, codex: { "<home>": CliAccountQuota }, gemini: { "<账号的 .gemini 目录>": CliAccountQuota } }`
 *  —— 键是**目录**不是账号 id（冒烟里 id 是随机生成的，目录才是可控判据）。 */
function quotaStubFile(): string | null {
  return process.env["STUDIO_QUOTA_STUB_FILE"]?.trim() || null;
}

/** stub 快照（同步、每次现读文件——冒烟改文件即生效，零缓存竞态）。非 stub 姿态返回 null。 */
export function stubAccountsQuota(): AccountsQuotaSnapshot | null {
  const file = quotaStubFile();
  if (!file) return null;
  let byDir: { claude?: Record<string, CliAccountQuota>; codex?: Record<string, CliAccountQuota>; gemini?: Record<string, CliAccountQuota> } = {};
  try {
    byDir = JSON.parse(readFileSync(file, "utf8")) as typeof byDir;
  } catch {
    byDir = {};
  }
  const claudeState = readClaudeAccounts();
  const codexState = readCodexAccounts();
  return {
    fetchedAt: Date.now(),
    claude: Object.fromEntries(
      claudeState.accounts.flatMap((a) => {
        const quota = byDir.claude?.[a.configDir];
        return quota ? [[a.id, quota] as const] : [];
      }),
    ),
    codex: Object.fromEntries(
      codexState.accounts.flatMap((a) => {
        const quota = byDir.codex?.[a.home];
        return quota ? [[a.id, quota] as const] : [];
      }),
    ),
    gemini: Object.fromEntries(
      readGeminiAccounts().accounts.flatMap((a) => {
        const quota = byDir.gemini?.[a.dir];
        return quota ? [[a.id, quota] as const] : [];
      }),
    ),
  };
}

/**
 * 登录成功等「账号面刚变过」的时刻作废缓存——下一次采集立刻重打，不等 5min TTL。
 * T131 review#1：**身份边界**也在这里守 —— 同一凭据域重登成另一个人后，旧身份的
 * last-good 绝不许以 stale 形态挂在新身份的行上，所以 last-good 一并清；
 * generation 递增让**在飞的旧轮采集**（token 还是旧身份的）完成后既不落缓存、也不写
 * last-good（丢一轮保留换身份干净，方向必须是这边）。
 *
 * **失败段的账不在这里清**（`ledger`：段起点、连击、写过 WARN 没有、凭据红态、上次成功时刻）：
 * 一段失败只由一轮真成功闭合（`retainLastGood` 的 ok 分支）。重登正是红态段的出口 —— 在这里把账清掉，登录后第一轮成功探针
 * 看到的 streak 是 0，恢复行一个字都不写，日志里那段红态有始无终；别的账号正数着的失败段也会被这一次登录腰斩
 * （连击归零、`sinceLastOkMs` 变成 `neverOk`）。账按凭据域（key）记、只进日志，不带读数，留着不越身份边界。
 */
export function invalidateAccountsQuotaCache(): void {
  cache = null;
  generation++;
  lastGood.clear();
}

let cache: { at: number; sig: string; value: AccountsQuotaSnapshot; tokenAccounts: TokenAccountRef[] } | null = null;
let inflight: Promise<AccountsQuotaSnapshot> | null = null;
let generation = 0;

/**
 * T131（bugfind #1）：瞬态采集失败不抹掉已知读数 —— 按**凭据域**（claude:configDir /
 * codex:home）保留上一轮成功行；本轮失败时返回 `{...lastGood, stale: true, error: 本轮码}`，
 * 展示端照常出额度、失败降为尾注，瞬态 429 由下一轮 TTL 重试自然抹平。
 * 两条纪律：
 *  - **凭据类失败不遮**（`not_logged_in` 与 T149 的 `token_*` 一族）：凭据没了/刷不动就是没了，
 *    拿旧读数盖住它会把「登录已过期」演成「还有额度，还在重试」——而重试永远不会成功
 *    （grade#1 R3：token_refresh_400 之前会落成 `ok:true stale` 行 + `· retrying` 尾注，
 *    正是本 bug 那句兑现不了的承诺换了个位置复活）。last-good 一并清掉：旧读数属于旧登录态；
 *  - stale 行不是 live 读数：quota-heal 的选人一律不认（T127「只认 live 读数」归属纪律）。
 * 采集失败同时落一行日志（同一账号同一错误码只记一次，恢复/换码后重置——429 每 5min 一轮
 * 不该刷屏）。
 */
const lastGood = new Map<string, CliAccountQuota>();

/** 一段失败（连续失败的那几轮，到一轮真成功为止）的账。 */
interface FailureRun {
  /** T159 · 段起点 = 这一段第一轮失败的时刻（恢复行的 `downMs` 从它算）。 */
  startedAt: number;
  /** T144 · 这一段的连续失败轮数，跨重启累计 —— 让「持续失败」与「偶发抖一次」在日志里分得开。 */
  streak: number;
  /** T159 · 这一段第一行 WARN 的时刻；null = 还没写过 WARN。恢复行**只闭合写过 WARN 的那一段**（Ethan 拍板）。 */
  firstWarnAt: number | null;
  /** 最近一次**写成 WARN** 的错误码（不是"最近一次写过的"）—— 码翻面的判据对它比，也是恢复行的 `lastError`。 */
  lastWarnedCode: string | null;
  /** T355 · 与 `lastWarnedCode` 同一时刻记下的那一句归因（已过 `redactSecrets`、≤ 500 字；那一轮没有归因就是 null，
   *  之后同码的失败轮带着归因时补上 —— 升级前落盘的段也靠这一条拿到归因）——
   *  恢复行与剪枝行的 `lastErrorDetail`。段收口时光有码答不出原因（`token_refresh_400` 是作废还是请求被拒）。 */
  lastWarnedDetail: string | null;
  /** T168(review#1 [2]) · 这一段**是否已处在凭据类失败态**（= 面板已经红着）。
   *  跃迁行的判据是「进入红态那一刻」，不是「失败段的第一轮」—— 两者在混合序列里不等价：
   *  `成功 → keychain_unavailable(streak 1) → not_logged_in(streak 2)` 面板确实翻红了，
   *  而 streak 早已不是 1，于是那一刻一个字都不留（实测复现过）。段闭合时随段一起清。 */
  red: boolean;
  /** 段内经历的 Studio 重启次数（`attachQuotaFailureStore` 读回一段没闭合的段时 +1）。 */
  restarts: number;
}

interface KeyLedger {
  /** 上次成功的时刻；null = 从没成功过（失败行写 `neverOk`）。 */
  lastOkAt: number | null;
  /** 最近一次采集到这个 key 的时刻。账号删掉后它不再前进，开机时过了 `LEDGER_STALE_MS` 就剪掉。 */
  seenAt: number;
  run: FailureRun | null;
}

/**
 * T322 · 失败段的账按凭据域（key）记，**落 studio.db kv、跨重启续上**（`attachQuotaFailureStore`，studio.ts 在 openDb 之后调）。
 * 段的生命期跨进程：一段红态里 owner 会按好几次 Restart services。账只在进程内的话，每次重启都把段切断 ——
 * 重启后第一轮失败又当「进入红态那一刻」重写一行 WARN（`failStreak:1, neverOk:true`），恢复行的 `downMs` / `failStreak`
 * 只算最后一个进程（genkiai-4 的 token_refresh_400 红了 81 h、21 次重启，恢复行写 10.7 h）。
 * 没接 kv（冒烟直驱、隔离实例）⇒ 账只在进程内，节奏与接了 kv 时一样。
 */
const ledger = new Map<string, KeyLedger>();
/** 开机时读回、本进程还没失败过一轮的段：重启后第一轮失败行带 `resumedRun` / `sinceMs` / `restarts`。 */
const resumedRuns = new Set<string>();
export const QUOTA_FAILURE_RUNS_KV_KEY = "account-usage:failure-runs";
/** 这么久没采集到的 key（账号删了 / 换了目录）开机时剪掉。 */
const LEDGER_STALE_MS = 14 * 24 * 3600_000;
let ledgerStore: { kvGet(key: string): string | null; kvSet(key: string, value: string): void } | null = null;
/** 写 kv 失败只在第一次写一行 WARN，写成功一次后复位（磁盘满时不每轮刷一行）。 */
let ledgerPersistFailing = false;

function ledgerOf(key: string, now: number): KeyLedger {
  let entry = ledger.get(key);
  if (!entry) {
    entry = { lastOkAt: null, seenAt: now, run: null };
    ledger.set(key, entry);
  }
  entry.seenAt = now;
  return entry;
}

function persistLedger(): void {
  if (!ledgerStore) return;
  try {
    ledgerStore.kvSet(QUOTA_FAILURE_RUNS_KV_KEY, JSON.stringify({ v: 1, keys: Object.fromEntries(ledger) }));
    ledgerPersistFailing = false;
  } catch (err) {
    if (!ledgerPersistFailing) log.warn("account quota failure ledger not persisted", { err: err instanceof Error ? err.message : String(err) });
    ledgerPersistFailing = true;
  }
}

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** kv 里的一格 ⇒ 账；形状不对 ⇒ null（落盘的值当不可信输入：坏一格只丢这一格）。 */
function ledgerEntryOf(raw: unknown): KeyLedger | null {
  if (!raw || typeof raw !== "object") return null;
  const e = raw as Record<string, unknown>;
  if (!finite(e["seenAt"]) || !(e["lastOkAt"] === null || finite(e["lastOkAt"]))) return null;
  const r = e["run"] as Record<string, unknown> | null | undefined;
  let run: FailureRun | null = null;
  if (r && typeof r === "object") {
    if (!finite(r["startedAt"]) || !finite(r["streak"]) || r["streak"] < 1 || !finite(r["restarts"])) return null;
    run = {
      startedAt: r["startedAt"],
      streak: r["streak"],
      firstWarnAt: finite(r["firstWarnAt"]) ? r["firstWarnAt"] : null,
      lastWarnedCode: typeof r["lastWarnedCode"] === "string" ? r["lastWarnedCode"] : null,
      // 坏值只丢这一格（老进程落的账没有它）
      lastWarnedDetail: typeof r["lastWarnedDetail"] === "string" ? r["lastWarnedDetail"].slice(0, 500) : null,
      red: r["red"] === true,
      restarts: r["restarts"],
    };
  }
  return { lastOkAt: e["lastOkAt"] as number | null, seenAt: e["seenAt"], run };
}

/** 段的终局字段：恢复行与剪枝行同一组。 */
const runFacts = (run: FailureRun, endAt: number) => ({
  failStreak: run.streak,
  downMs: Math.max(0, endAt - run.startedAt),
  lastError: run.lastWarnedCode,
  lastErrorDetail: run.lastWarnedDetail,
  firstWarnAt: run.firstWarnAt === null ? null : new Date(run.firstWarnAt).toISOString(),
  restarts: run.restarts,
});

/**
 * openDb 之后调一次：接上 kv，读回上一个进程留下的账。没闭合的段 ⇒ `restarts + 1`，本进程接着数；
 * 过了 `LEDGER_STALE_MS` 没采集到的 key 剪掉 —— 写过 WARN 的段留一行 INFO `account quota failure run closed {reason: not_collected}`，
 * 段在日志里照样有始有终。值坏了 ⇒ 当空账（采集照常，下一次写盘覆盖掉坏值）。
 */
export function attachQuotaFailureStore(db: { kvGet(key: string): string | null; kvSet(key: string, value: string): void }): void {
  ledgerStore = db;
  const now = Date.now();
  let saved: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(db.kvGet(QUOTA_FAILURE_RUNS_KV_KEY) ?? "null") as { keys?: unknown } | null;
    if (parsed?.keys && typeof parsed.keys === "object") saved = parsed.keys as Record<string, unknown>;
  } catch {
    saved = {};
  }
  for (const [key, raw] of Object.entries(saved)) {
    const entry = ledgerEntryOf(raw);
    if (!entry || ledger.has(key)) continue; // 本进程已经采集过这个 key：内存里的账更新
    if (now - entry.seenAt > LEDGER_STALE_MS) {
      if (entry.run) {
        const fields = { key, reason: "not_collected", ...runFacts(entry.run, entry.seenAt) };
        if (entry.run.firstWarnAt !== null) log.info("account quota failure run closed", fields);
        else log.debug("account quota failure run closed", fields);
      }
      continue;
    }
    if (entry.run) {
      entry.run.restarts += 1;
      resumedRuns.add(key);
    }
    ledger.set(key, entry);
  }
  persistLedger();
}

/** 连击到这个数就算「持续失败」：行里标 `sustained`，也是 WARN 的起点。 */
const SUSTAINED_STREAK = 3;

/**
 * T159 · 这一轮失败写成什么级别。**每一轮都要留痕**，区别只在 warn 还是 debug ——
 * 没有"静默丢弃"的轮，否则排障时会以为那几分钟根本没采集。
 *
 * 为什么是这四条（24h 实测的两族噪音各对应一条）：
 *  - `streak < SUSTAINED_STREAK` ⇒ debug。**codex-genkiai-2 那 18 行全死在这一条上**：交替成功/超时时
 *    streak 不是 1 就是 2，而旧实现的"2 的幂"判据把 1 和 2 都算进去了，于是每次抖动都打一行 WARN。
 *  - `streak === SUSTAINED_STREAK` ⇒ warn。这是"从偶发变成持续"的那一刻，值一行。
 *  - 翻倍点（4/8/16/32/64…）⇒ warn。用 2 的幂而不是"每 N 轮一次"，是要**打印量不随时间线性增长**：
 *    跑 N 轮最多 log2(N) 行，跑 2N 轮也只多**一行**。
 *  - 错误码与**上一次写成 WARN 的**那个不同 ⇒ warn。换了个死法是新事实。
 * 其余一律 debug —— 同一个事实不重复写第二遍（旧实现里 claude-genkiai-4 的 17 行就是这么来的）。
 *
 * 纯函数，冒烟直接驱动。
 */
export function failureLogLevel(streak: number, code: string, lastWarnedCode: string | undefined): "warn" | "debug" {
  if (streak < SUSTAINED_STREAK) return "debug";
  if (streak === SUSTAINED_STREAK) return "warn";
  if ((streak & (streak - 1)) === 0) return "warn";
  return lastWarnedCode === code ? "debug" : "warn";
}

/** 2026-09-23 · `accountId` 是这一族行与 `cli-login` 三行的**共同键**：从前红态 WARN 只有 configDir、登录行只有 accountId，
 *  日志答不出「这条红态是不是正在登录的那个账号、登录成功后有没有转绿」。可选 —— 冒烟直驱与旧调用方不传时行形不变。 */
export function retainLastGood(key: string, fresh: CliAccountQuota, accountId?: string): CliAccountQuota {
  const now = Date.now();
  const ident = accountId ? { accountId } : {};
  const entry = ledgerOf(key, now);
  if (fresh.ok) {
    // T159 · 一段失败的结束行。**只闭合写过 WARN 的那一段**（Ethan 2026-08-23 拍板）：没报过 WARN 的
    // 抖动（如交替成功/超时）没有需要闭合的东西，若每次恢复都写 INFO，那一族会变成每天几百行 ——
    // 等于把噪音从 WARN 挪到 INFO。它仍留一行 debug，排障时看得见这一段有多长。
    // T322 · 段可能是上一个进程开的：`downMs` / `failStreak` / `restarts` 都按落盘的账算整段。
    const run = entry.run;
    if (run) {
      const fields = { key, ...ident, ...runFacts(run, now) };
      if (run.firstWarnAt !== null) log.info("account quota collection recovered", fields);
      else log.debug("account quota collection recovered", fields);
    }
    lastGood.set(key, fresh);
    entry.run = null; // 段闭合（连同红态）：下次再进红态是**新的**跃迁，要重新留痕
    entry.lastOkAt = now;
    resumedRuns.delete(key);
    persistLedger();
    return fresh;
  }
  const code = fresh.error ?? "unknown";
  const masked = !isCredentialFailure(code) && lastGood.has(key);
  const run = (entry.run ??= { startedAt: now, streak: 0, firstWarnAt: null, lastWarnedCode: null, lastWarnedDetail: null, red: false, restarts: 0 });
  run.streak += 1;
  const streak = run.streak;
  // 重启后这一段的第一轮：WARN 已经在上一个进程里写过，这一轮只在行里标出它是续段
  const resumed = resumedRuns.delete(key);

  // ── 日志层 ──────────────────────────────────────────────────────────────
  // **它与下面的返回契约互不影响**：last-good 的存/删、stale 的形态，一律不看这一轮写了什么级别。
  // "因为这一轮不打日志，所以顺手也不清 last-good" 会让 T149 修掉的「登录已过期被旧读数遮成
  // 还有额度、还在重试」静默复活 —— 那一条是本 item 的红线。
  const level = failureLogLevel(streak, code, run.lastWarnedCode ?? undefined);
  const okAt = entry.lastOkAt;
  // 归因明细是接入端交来的文本（codex 那一路是探针的那一句归因，带着上游回的状态与报错原话）：接入端抹过一遍，
  // 落盘前再过一遍 `redactSecrets`（与 cli-login 的 reason 同一条规矩：接入端的回复按不可信输入对待）。
  const detail = fresh.errorDetail ? { errorDetail: redactSecrets(fresh.errorDetail).slice(0, 500) } : {};
  // T355 · Claude 刷新失败时这次刷新为什么发起（`expiring` / `forced` / `no_access_token`）。协议解析只收这三个值。
  const trigger = fresh.refreshTrigger ? { refreshTrigger: fresh.refreshTrigger } : {};
  // T168 · **凭据类翻红是状态跃迁，不是抖动** —— 它删 last-good、把面板变红，用户看得见，
  // 而 T159 的节奏（streak<3 ⇒ debug）会让它在生产 info 级日志里一个字都不剩（本 bug 事后
  // 零痕迹就是这么来的）。所以给它开一条**独立通道**：每段失败的第一轮恰写一行 INFO。
  // 与 warn/debug 那条判据互不影响（`failureLogLevel` 一个字没动，T159 冻结的节奏照旧）；
  // 段内后续轮不再写，段恢复时段账被清 ⇒ 新段重新写一行。
  // 进入红态那一刻恰写一行。**只有一轮真成功才解除红态**（在上面的 fresh.ok 分支里清）——
  // 非凭据类失败不解除：否则 `红 → keychain_unavailable → 红` 会写出第二行假跃迁，
  // 而判据 R2② 要的是"同一段内后续失败轮零行，不论码是否翻面"。
  // T322 · 红态记号随段落盘：重启后同一段的失败轮看到的仍是 `red`，不再当「进入红态那一刻」重写一行。
  if (isCredentialFailure(code) && !run.red) {
    run.red = true;
    // T181 · **抬到 WARN 进 err 通道**：这一行自述 `panel goes red`、`error=not_logged_in`，
    // 是明确的失败态，按级别语义就该进 err。**只换通道，不动 T168 冻结的节奏** ——
    // 上面那个 `run.red` 段闸一个字没改，所以仍然是「进入红态那一刻恰一行、
    // 段内后续轮零行（不论错误码是否翻面）、段恢复后再失败重新写一行」。
    log.warn("account quota credential failure (panel goes red)", { key, ...ident, error: code, ...detail, ...trigger, failStreak: streak, ...(okAt === null ? { neverOk: true } : { sinceLastOkMs: now - okAt }) });
    // **这一行本身就是本段的那条 WARN，段账必须跟着记**（review #1 的 cross-cutting finding）。
    // `firstWarnAt` 的语义是"这一段写过 WARN 了"，恢复行凭它决定闭合行走 INFO 还是 debug
    // （见上面 `retainLastGood` 的 ok 分支）；`lastWarnedCode` 则是恢复行里 `lastError` 的取数。
    // T181 把这条跃迁行从 info 抬成 warn、又在红态段内压掉了下面那条通用 WARN —— 于是两个
    // 段账**一处都没人记**：一次凭据故障报了 WARN，它恢复时却只剩一行 debug、`lastError: null`。
    // 实证（review 侧真跑）：fail→success 探针在改前拿不到任何 `collection recovered` 的 INFO 行。
    run.firstWarnAt ??= now;
    run.lastWarnedCode = code;
    run.lastWarnedDetail = detail.errorDetail ?? null;
  }
  const line = {
    key,
    ...ident,
    error: code,
    ...detail,
    ...trigger,
    lastGoodShown: masked,
    // 严重程度就摆在行里：连击几次、距上次成功多久（从没成过就是 neverOk）
    failStreak: streak,
    ...(okAt === null ? { neverOk: true } : { sinceLastOkMs: now - okAt }),
    ...(streak >= SUSTAINED_STREAK ? { sustained: true } : {}),
    // T322 · 重启后这一段的第一轮：段开了多久、经历了几次重启（WARN 在开段的那个进程里写过，这里不重写）
    ...(resumed ? { resumedRun: true, sinceMs: now - run.startedAt, restarts: run.restarts } : {}),
  };
  // T181 · **红态段内这一族一律不再写第二条 WARN**（grade#1 R2 反例）。
  //
  // 病灶：`failureLogLevel` 在 streak 命中 SUSTAINED_STREAK（以及此后的翻倍点）会返回 warn，
  // 于是一段凭据失败会写出**两条** err 行 —— 段首的 `panel goes red` 一条，第 3 轮再一条
  // `account quota collection failed`。而这两条说的是同一件事：面板已经红了、原因就是那个码。
  // 「这次失败变持续了」对**凭据类**没有新信息量（凭据坏掉从第一轮就是终态，不会自愈），
  // 那条 sustained 提醒的价值在**非凭据类**（超时/限流那种可能自己好的）上才成立。
  //
  // 所以只收窄这一格：**已经处在凭据红态段里**的轮次，本族写 debug（现场字段一格不少，
  // `sustained` 标记照旧落在行里）。非凭据失败、以及红态段外的一切，`failureLogLevel`
  // 一个字没动 —— T159 冻结的节奏在它自己的地盘上原样成立。
  // 判据只问**此刻在不在红态段里**，不问这一轮的码是不是凭据类：`keychain_unavailable`
  // 之类**不算**凭据失败（见 `FailureRun.red` 的 T168 注释：非凭据类不解除红态），
  // 若把它写成 `isCredentialFailure(code) && …`，红态段里换个码失败就又漏出一条 WARN ——
  // 正是 grade#1 R2 反例第 3 轮的形状（错误码翻面 + 恰好命中 SUSTAINED_STREAK）。
  const inRedSegment = run.red;
  if (level === "warn" && !inRedSegment) {
    run.lastWarnedCode = code; // 只有 WARN 才更新"上一次写过的码"——码翻面的判据对它比
    run.lastWarnedDetail = detail.errorDetail ?? null;
    run.firstWarnAt ??= now;
    log.warn("account quota collection failed", line);
  } else {
    log.debug("account quota collection failed", line);
  }
  // T355 · 写过 WARN、段账里的归因却空着，而这一轮的码就是写 WARN 时的那个码 ⇒ 用这一轮的归因补上（不另写行，节奏不动）。
  // 升级前落盘的段在重启后续上就是这样：红态段内后续轮只写 debug，不补的话恢复行的 `lastErrorDetail` 一直是 null（review #74）。
  if (run.firstWarnAt !== null && run.lastWarnedDetail === null && run.lastWarnedCode === code && detail.errorDetail) run.lastWarnedDetail = detail.errorDetail;
  persistLedger();

  // ── 返回契约（T149 / T127；与上面写了什么级别无关）────────────────────────
  if (isCredentialFailure(code)) {
    lastGood.delete(key);
    return fresh;
  }
  const prev = lastGood.get(key);
  if (!prev) return fresh;
  return { ...prev, stale: true, error: fresh.error };
}

/** T131 grade#1 · 冒烟注入缝：替换真实采集器（隔离探针不摸 Keychain/网络/codex），
 *  让「getAccountsQuota 的**生产采集路**真的裹着 retainLastGood」可被直接驱动验证——
 *  只测 retainLastGood 本体时，把采集 map 里的包裹拆掉照样全绿（grader 反例）。 */
let quotaFetchersForTest: {
  claude?: (configDir: string) => Promise<CliAccountQuota>;
  codex?: (home: string, key?: string) => Promise<CliAccountQuota>;
  /** 不给 ⇒ Gemini 账号不出行（老接入端的形态）。 */
  gemini?: (dir: string) => Promise<CliAccountQuota>;
} | null = null;

export function setQuotaFetchersForTest(fetchers: typeof quotaFetchersForTest): void {
  quotaFetchersForTest = fetchers;
}

/**
 * W6（决议 40 ⑦）· 令牌账号（setup-token 通道）的读数。令牌 scope 不含 usage API（`api/oauth/usage` 要 user:profile ⇒ 403），
 * 2026-09-28 起窗口改由 `claude-quota-observed` 给：席位每轮 `rate_limit_event` 带的 unifiedWindows + 空闲时的 1 token 探测。
 * 有读数 ⇒ 与文件凭据账号同形（ok + 5h / 7d + 读到过的 Fable 周窗，**不带** tokenOnly，老客户端照常画百分比）；还没读数 / 读数太老 ⇒ ok + tokenOnly（展示端画「Token」）。
 * 7d 必须读到才算有读数（audit @ 20398729 #2）：只来了 5h 时 quota-heal 的 `worstPercentOf` 会滤掉缺的 7d、拿 5h 排余量，
 * 7d 其实已满的账号就会排到读数完整的账号前面 —— 缺 7d 照「没读数」出 tokenOnly，换号时排最后。
 * 只缺 5h 是另一回事：2026-10-30 起已验证的 Ultra（原 Max 20x）没有 5 小时限额，上游的响应头和 unifiedWindows 都只带 7d
 * ⇒ 这是完整读数，按 `weeklyOnly` 出行（见 `withWeeklyOnly`）；quota-heal 拿 7d 排余量，正是这个账号唯一的限额。
 * 席位吃过 401（`tokenRejectedAt`）或令牌已到期 ⇒ `token_expired` —— 凭据类失败（`isCredentialFailure`），额度行端「登录已过期 · Sign in」。
 */
export function tokenAccountQuota(a: { tokenRejectedAt: number | null; tokenExpiresAt: number | null; id?: string; tokenIssuedAt?: number | null }, now = Date.now()): CliAccountQuota {
  if (a.tokenRejectedAt || (a.tokenExpiresAt !== null && a.tokenExpiresAt <= now)) {
    return { ok: false, error: "token_expired", fiveHour: null, sevenDay: null, fable: null };
  }
  const seen = a.id ? observedClaudeQuota(a.id, a.tokenIssuedAt ?? null, now) : null;
  if (seen?.sevenDay) return withWeeklyOnly({ ok: true, error: null, fiveHour: seen.fiveHour, sevenDay: seen.sevenDay, fable: seen.fable ?? null });
  return { ok: true, error: null, fiveHour: null, sevenDay: null, fable: null, tokenOnly: true };
}

/** Claude 账号行：读到了 7d、没有 5h ⇒ 套餐没有 5 小时限额，标 `weeklyOnly`（展示端只画周窗）。令牌与文件凭据两路同一判据。
 *  文件凭据那一路的 `api/oauth/usage` 对没有的限额回 `five_hour: null`，与令牌路缺 5h 头同义。 */
export function withWeeklyOnly(q: CliAccountQuota): CliAccountQuota {
  return q.ok && !q.tokenOnly && !q.fiveHour && q.sevenDay ? { ...q, weeklyOnly: true } : q;
}

/** 采集那一拍的令牌账号行：该探就先探一次（节流、单飞、永不抛），再按读数出行。
 *  冒烟换了采集器（`setQuotaFetchersForTest`）而没换探测缝 ⇒ 不探：隔离实例不去问接入端。 */
async function collectTokenAccountQuota(a: ClaudeAccountEntry, now: number): Promise<CliAccountQuota> {
  const row = tokenAccountQuota(a, now);
  if (!row.ok || (quotaFetchersForTest && !hasClaudeQuotaProbeForTest())) return row;
  // 2-8 · 令牌原文不出工作机：探测由接入端拿令牌去打（account.probe），这里只决定该不该探、收回来的是响应头里的数字
  await probeClaudeQuotaIfDue(a.id, a.tokenIssuedAt, now);
  return tokenAccountQuota(a, Date.now());
}

/** 令牌账号的行在读缓存时现算：席位每轮都可能带来新读数，不等 5 min 的采集 TTL；到期 / 401 的形态也同一处折。 */
function overlayTokenRows(value: AccountsQuotaSnapshot, tokenAccounts: TokenAccountRef[], now: number): AccountsQuotaSnapshot {
  if (!tokenAccounts.length) return value;
  const claude = { ...value.claude };
  for (const a of tokenAccounts) if (claude[a.id]?.ok) claude[a.id] = tokenAccountQuota(a, now);
  return { ...value, claude };
}

export async function getAccountsQuota(now = Date.now()): Promise<AccountsQuotaSnapshot> {
  const stub = stubAccountsQuota();
  if (stub) return stub;
  if (!liveUsageEnabled()) return { fetchedAt: now, claude: {}, codex: {}, gemini: {} };
  const claudeState = readClaudeAccounts();
  const codexState = readCodexAccounts();
  const geminiState = readGeminiAccounts();
  // W6 · 令牌有无 / 401 记号进签名：签入令牌或吃到 401 的下一次采集立刻换形状，不等 TTL。
  // review#3 #3 · 「令牌已按钟到期」也进签名：到期那一刻起缓存立刻失效，不让一份 ok 形状的旧行撑到 TTL 用完
  // （shared 的登录判据会把 ok 行当登录证据）。
  const sig = quotaSig(claudeState, codexState, geminiState, now);
  if (cache && cache.sig === sig && now - cache.at < CACHE_TTL_MS) return overlayTokenRows(cache.value, cache.tokenAccounts, now);
  if (inflight) return inflight;
  const task = (async (): Promise<AccountsQuotaSnapshot> => {
    const gen = generation;
    const [claudeRows, codexRows, geminiRows] = await collectRows(claudeState, codexState, geminiState, now);
    // 采集期间被 invalidate（登录成功/账号面变更）＝这批行可能属**旧身份**：
    // 原样返回给本次调用方，但不写 last-good、不落缓存（T131 review#1 身份边界）。
    const current = gen === generation;
    const finish = (rows: ReadonlyArray<readonly [string, string, CliAccountQuota]>): Record<string, CliAccountQuota> =>
      Object.fromEntries(rows.map(([id, key, fresh]) => [id, current ? retainLastGood(key, fresh, id) : fresh]));
    const value: AccountsQuotaSnapshot = {
      fetchedAt: Date.now(),
      claude: finish(claudeRows),
      codex: finish(codexRows),
      gemini: finish(geminiRows),
    };
    if (current) cache = { at: Date.now(), sig, value, tokenAccounts: tokenAccountsOf(claudeState) };
    return value;
  })();
  inflight = task;
  try {
    return await task;
  } finally {
    if (inflight === task) inflight = null;
  }
}

type Row = readonly [id: string, key: string, quota: CliAccountQuota];

/**
 * 一轮的每账号行：令牌账号（setup-token）按席位读数 + 探测折（collectTokenAccountQuota）；其余 claude 账号与 codex 账号一次 `account.usage` 问接入端
 * （T206 · key 仍是 `claude:<configDir>` / `codex:<home>`：与接入端的 kill 留痕、cli-login 的日志行按同一个 key 互查；codex 探针失败的回执带码 +
 * `errorDetail`（接入端那行 kill intent 的 `error` 同一句，T275）：上游拒了登录（401 / 403 / 令牌作废的原话）⇒ `usage_api_401` / `usage_api_403`，
 * `retainLastGood` 第一轮就写红态行；其余 `fetch_failed` / `timeout` 的失败行按 T159 节奏连败 3 次才进 WARN，行里带着那一句）。
 * 冒烟换了采集器（setQuotaFetchersForTest）⇒ 逐账号调它，不经接入端。
 */
async function collectRows(claudeState: ClaudeAccountState, codexState: CodexAccountState, geminiState: GeminiAccountState, now: number): Promise<[Row[], Row[], Row[]]> {
  const agentRows = quotaFetchersForTest ? null : await agentUsage();
  const claudeOf = async (a: ClaudeAccountEntry): Promise<CliAccountQuota> => {
    if (a.hasToken) return collectTokenAccountQuota(a, now);
    if (quotaFetchersForTest) return withWeeklyOnly(await (quotaFetchersForTest.claude ?? unavailable)(a.configDir));
    return withWeeklyOnly(rowFrom(agentRows, "claude", a.id));
  };
  const codexOf = async (id: string, home: string): Promise<CliAccountQuota> =>
    quotaFetchersForTest ? (quotaFetchersForTest.codex ?? unavailable)(home, `codex:${home}`) : rowFrom(agentRows, "codex", id);
  // Gemini：只收接入端回了行的账号（key `gemini:<账号家目录>/.gemini` = 凭据域目录，与登录行、接入端探针的 kill intent 行同一个）。没有行的账号不进快照，不当失败
  const geminiOf = async (id: string, dir: string): Promise<CliAccountQuota | null> => {
    if (quotaFetchersForTest) return quotaFetchersForTest.gemini ? quotaFetchersForTest.gemini(dir) : null;
    if (!agentRows) return null;
    if ("error" in agentRows) return rowFrom(agentRows, "gemini", id);
    return agentRows.gemini?.[id] ?? null;
  };
  return Promise.all([
    Promise.all(claudeState.accounts.map(async (a) => [a.id, `claude:${a.configDir}`, await claudeOf(a)] as const)),
    Promise.all(codexState.accounts.map(async (a) => [a.id, `codex:${a.home}`, await codexOf(a.id, a.home)] as const)),
    Promise.all(geminiState.accounts.map(async (a) => [a.id, `gemini:${a.dir}`, await geminiOf(a.id, a.dir)] as const)).then((rows) =>
      rows.flatMap(([id, key, quota]) => (quota ? [[id, key, quota] as const] : [])),
    ),
  ]);
}

const unavailable = async (): Promise<CliAccountQuota> => ({ ok: false, error: "fetcher_missing", fiveHour: null, sevenDay: null, fable: null });

/** 问接入端一轮额度；连不上 / 回执形状不对 ⇒ 带原因的失败（非凭据类：last-good 遮罩、下一轮 TTL 重试）。 */
async function agentUsage(): Promise<{ claude: Record<string, AccountQuota>; codex: Record<string, AccountQuota>; gemini?: Record<string, AccountQuota> } | { error: string }> {
  try {
    const reply = await accountAgent().request("account.usage", { provider: null }, USAGE_REQUEST_TIMEOUT_MS);
    // 回执带账号视图（老接入端不带）：只取其中的凭据版本，见 noteAgentRevisions
    const view = accountsViewOf(reply);
    if (view) noteAgentRevisions(view);
    const usage = accountUsageOf(reply);
    return usage ?? { error: "bad_response" };
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    return { error: linkOutcomeOf(err) ? "agent_unreachable" : code === "ETIMEDOUT" ? "timeout" : "fetch_failed" };
  }
}

function rowFrom(rows: Awaited<ReturnType<typeof agentUsage>> | null, provider: "claude" | "codex" | "gemini", id: string): CliAccountQuota {
  const failed = (error: string): CliAccountQuota => ({ ok: false, error, fiveHour: null, sevenDay: null, fable: null });
  if (!rows) return failed("fetcher_missing");
  if ("error" in rows) return failed(rows.error);
  return rows[provider]?.[id] ?? failed("bad_response");
}

/** 上一次成功采集的缓存（不触发新采集）。/api/meta 组装用它避免把请求挂在慢账号上。
 *  stub 姿态下直接现读 stub —— 消费方（meta 组装/cli-usage）不用各自感知注入缝。 */
export function cachedAccountsQuota(now = Date.now()): AccountsQuotaSnapshot | null {
  const stub = stubAccountsQuota();
  if (stub) return stub;
  if (!cache) return null;
  // review#3 #3 · 同步读缓存的这一侧（quota-heal 选人 / meta 组装）也不能看到到期后仍 ok 的令牌行：按钟到期的当场折成 token_expired
  // （2026-09-28 起令牌行整行在读时现算：到期照折，席位新带来的读数也即时进来）
  return overlayTokenRows(cache.value, cache.tokenAccounts, now);
}

const tokenExpired = (a: { hasToken: boolean; tokenExpiresAt: number | null }, now: number): boolean => a.hasToken && a.tokenExpiresAt !== null && a.tokenExpiresAt <= now;
const quotaSig = (claudeState: ClaudeAccountState, codexState: CodexAccountState, geminiState: GeminiAccountState, now: number): string =>
  JSON.stringify([
    claudeState.accounts.map((a) => [a.id, a.configDir, a.hasToken, a.tokenRejectedAt, tokenExpired(a, now)]),
    codexState.accounts.map((a) => [a.id, a.home]),
    // 签入 / 登出（`loggedIn` 变了）⇒ 下一次采集立刻换形状
    geminiState.accounts.map((a) => [a.id, a.dir, a.loggedIn]),
  ]);
/** 缓存里记下令牌账号的身份格（读缓存时现算它们的行用；401 记号不进 —— 它变了签名就变，缓存整份作废）。 */
type TokenAccountRef = { id: string; tokenRejectedAt: null; tokenExpiresAt: number | null; tokenIssuedAt: number | null };
const tokenAccountsOf = (claudeState: ClaudeAccountState): TokenAccountRef[] =>
  claudeState.accounts.flatMap((a) => (a.hasToken ? [{ id: a.id, tokenRejectedAt: null, tokenExpiresAt: a.tokenExpiresAt, tokenIssuedAt: a.tokenIssuedAt }] : []));


