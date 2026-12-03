import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { assistantEffortFor, assistantModelFor } from "@genkiai-studio/shared/models";
import { ACCOUNT_PROBE_EFFORTS, accountProbeOf, type AccountProbeResult } from "@genkiai-studio/shared/agent-protocol";
import type { CliQuotaWindow } from "@genkiai-studio/shared/types";
import { accountAgent } from "./cli-credentials.js";
import { createLogger } from "./log.js";
import { currentCatalog } from "./model-config.js";

const log = createLogger("claude-quota-observed");

/**
 * 2026-09-28 · setup-token 账号的 5h / 7d / Fable 周窗额度读数（Ethan：Space 直接用 setup-token，绕过了登录，传统取法拿不到）。
 *
 * 传统取法 `api/oauth/usage` 要 `user:profile` scope，`claude setup-token` 铸的令牌只有 `user:inference` ⇒ 403
 * （上游把「给令牌开 usage scope」的需求关成 not planned：anthropics/claude-code#81015、#22450）。换成两个非官方来源，写同一张表：
 *  ① **被动（主）**：席位每轮 stream-json 的 `rate_limit_event.rate_limit_info.unifiedWindows`
 *     （CLI 2.1.28x 起带；`{five_hour, seven_day}` 各 `{utilization: 0..1 的分数（可 > 1）, resetsAt: unix 秒}`）。零额外请求。
 *  ② **主动（补）**：账号 30 min 没有读数（空闲 / 刚重启 / 同一订阅在别处用）时，拿令牌打一次 1 token 的 `/v1/messages`（Assistant 席那一对模型 / effort，见下），
 *     读响应头 `anthropic-ratelimit-unified-{5h,7d,7d_oi}-{utilization,reset}`（同一口径：分数 + unix 秒；429 也带）。
 *     约 10 个 token / 次，算进该账号的窗；失败退避 1 h，401 不判令牌死（缺头 / 被网关拒也会 401 —— 真死由席位的 401 判）。
 *
 * **Fable 周窗**（2026-09-28 实测对拍，同一账号同一时刻）：官方 usage 接口 `limits[]` 里 Fable 的 `weekly_scoped` 17% ⇔
 * 响应头 `anthropic-ratelimit-unified-7d_oi-utilization=0.17` ⇔ 流里 `unifiedWindows.seven_day_overage_included.utilization=0.17`，重置时刻相同。
 * 这一格是「本次请求那个模型的分桶周窗」：只有请求 Fable 时才出现（Haiku / Opus 请求都不带）⇒ 只在本轮 / 探测的模型是 Fable 时认它；
 * 同一轮里也会先来一帧不带它的 ⇒ 写入按格合并，没带 Fable 的读数不冲掉已有的 Fable 读数（各格自带时刻）。
 * 探测用 Assistant 席那一对模型 / effort 发那 1 个 token（Ethan 2026-10-15：`assistantModelFor(currentCatalog())` / `assistantEffortFor(currentCatalog())`，与 staff/seat.ts 同源，不钉模型 id）：
 * 那个模型是 Fable 时顺手补到 Fable 周窗；不是时 Fable 周窗只靠 Fable 席位的被动读数，探测不为它多打。
 *
 * 读数按「账号 id + 令牌身份戳（tokenIssuedAt）」存：重新签入换了令牌（可能是另一个订阅）⇒ 旧读数作废。
 * 身份戳是**键的一部分**，不只是比对格（audit @ 20398729 #1）：换令牌那一刻还在跑的旧席位 / 旧探测迟到的读数
 * 只落旧令牌那一格，冲不掉新令牌的读数；探测的节流 / 单飞同理按令牌分开，新令牌不背旧令牌的退避。
 * 落 `<dataDir>/claude-quota-observed.json`（只有百分比与时刻，没有令牌），重启不丢；超过读数有效期的格写入时顺手清掉。
 *
 * 2-8（E11 / C13）：探测要用令牌 ⇒ 那一次 HTTP 请求在工作机上发（接入端 `account.probe`：Studio 说账号 id + 令牌身份戳 + 模型，接入端回
 * HTTP 状态与那六个额度响应头）。该不该探、用哪对模型 / effort、头怎么读、读数存哪，都还在这里 —— 它们只碰数字。
 */

/** 多久没读数就补一次主动探测。 */
export const PROBE_AFTER_MS = 30 * 60_000;
/** 探测失败（没带额度头 / 网络 / 非 2xx 且无头）后的退避。 */
const PROBE_FAIL_BACKOFF_MS = 60 * 60_000;
/** 读数最老能用多久：再老就当没有（展示回到「Token sign-in」），不拿半天前的百分比冒充现在。 */
export const OBSERVED_MAX_AGE_MS = 6 * 60 * 60_000;
/** 接入端那一跳（它自己的上游时限 10 s）再多给几秒。 */
const PROBE_REQUEST_TIMEOUT_MS = 15_000;
const FABLE_RE = /(^|[-_ ])fable([-_ ]|$)|claude[-_ ]?fable[-_ ]?5/i;
/** 模型 id / 别名是不是 Fable（判据同 account-usage 的 `isFableKey`）。 */
export function isFableModel(model: string | null | undefined): boolean {
  return typeof model === "string" && FABLE_RE.test(model);
}

/** 探针那一对模型 / effort = Assistant 席的（Ethan 2026-10-15），与 `staff/seat.ts` 同源，不钉模型 id。
 *  OAuth 令牌上非 Haiku 模型要求首个 system 块是 Claude Code 的原句，接入端照带。 */
export type ProbeSelection = { model: string; effort: string | null };
let probeSelectionForTest: ProbeSelection | null = null;
export function probeSelection(): ProbeSelection {
  if (probeSelectionForTest) return probeSelectionForTest;
  const catalog = currentCatalog();
  const effort = assistantEffortFor(catalog);
  // API 的 output_config.effort 只有 low / medium / high / max；Assistant 的档不在其中（CLI 的 xhigh 之类）⇒ 不带，API 按默认跑，不猜映射
  return { model: assistantModelFor(catalog), effort: (ACCOUNT_PROBE_EFFORTS as readonly string[]).includes(effort) ? effort : null };
}
/** 冒烟注入缝：替换探针那一对模型 / effort（看 Fable 分支）；null 回到 Assistant 席的。 */
export function setClaudeQuotaProbeSelectionForTest(selection: ProbeSelection | null): void {
  probeSelectionForTest = selection;
}

export interface ObservedWindows {
  fiveHour: CliQuotaWindow | null;
  sevenDay: CliQuotaWindow | null;
  /** Fable 分桶周窗；只有 Fable 请求带（缺 ⇒ 这次没读到，不等于 0）。 */
  fable?: CliQuotaWindow | null;
}

interface Entry {
  accountId: string;
  /** 5h / 7d 那一对的时刻。 */
  at: number;
  tokenIssuedAt: number | null;
  source: "turn" | "probe";
  fiveHour: CliQuotaWindow | null;
  sevenDay: CliQuotaWindow | null;
  fable: CliQuotaWindow | null;
  /** Fable 那一格自己的时刻（与 5h / 7d 分开来：多数读数不带它）。 */
  fableAt: number | null;
}

/** 一格里最近那次读数的时刻（清理过期格用）。 */
const lastSeenOf = (e: Entry): number => Math.max(e.at, e.fableAt ?? 0);

let file: string | null = null;
/** 三张表的键都是「账号 + 令牌身份戳」（文件凭据账号的戳是 null）。 */
let entries: Map<string, Entry> | null = null;
const probeAttemptAt = new Map<string, { at: number; ok: boolean }>();
const probing = new Map<string, Promise<void>>();
const keyOf = (accountId: string, tokenIssuedAt: number | null): string => `${accountId}\u0000${tokenIssuedAt ?? ""}`;

/** bootstrap（cli-credentials 的配置那一刻）接上落盘位置；不配 ⇒ 只在内存里（冒烟 / 隔离实例）。 */
export function configureObservedQuota(dataDir: string | null): void {
  file = dataDir ? join(dataDir, "claude-quota-observed.json") : null;
  entries = null;
}

export function resetObservedQuotaForTest(): void {
  entries = new Map();
  probeAttemptAt.clear();
  probing.clear();
  probeForTest = null;
}

type ProbeRequest = { accountId: string; tokenIssuedAt: number | null; model: string; effort: string | null };
let probeForTest: ((req: ProbeRequest) => Promise<AccountProbeResult>) | null = null;
/**
 * 冒烟注入缝：替换接入端那一跳（`account.probe` 的回执形状 `{status, headers}`）。HTTP 请求本身只在接入端拼（client/agent/src/account-usage.ts
 * `probe`，形状由 smoke:account-channel 对接入端验），这里不另抄一份。
 */
export function setClaudeQuotaProbeForTest(fn: ((req: ProbeRequest) => Promise<AccountProbeResult>) | null): void {
  probeForTest = fn;
}
export function hasClaudeQuotaProbeForTest(): boolean {
  return probeForTest !== null;
}

function load(): Map<string, Entry> {
  if (entries) return entries;
  entries = new Map();
  if (!file || !existsSync(file)) return entries;
  try {
    // `accounts`（按账号 id 的对象）是 2026-09-28 首版的盘面，读进来照样用；写回一律 `readings`
    const raw = JSON.parse(readFileSync(file, "utf8")) as { readings?: Partial<Entry>[]; accounts?: Record<string, Partial<Entry>> };
    const rows = [...(Array.isArray(raw.readings) ? raw.readings : []), ...Object.entries(raw.accounts ?? {}).map(([id, e]) => ({ ...e, accountId: id }))];
    for (const e of rows) {
      if (!e || typeof e.at !== "number" || typeof e.accountId !== "string" || !e.accountId) continue;
      const tokenIssuedAt = typeof e.tokenIssuedAt === "number" ? e.tokenIssuedAt : null;
      const fableAt = e.fable && typeof e.fableAt === "number" ? e.fableAt : null;
      entries.set(keyOf(e.accountId, tokenIssuedAt), { accountId: e.accountId, at: e.at, tokenIssuedAt, source: e.source === "probe" ? "probe" : "turn", fiveHour: e.fiveHour ?? null, sevenDay: e.sevenDay ?? null, fable: fableAt !== null ? e.fable ?? null : null, fableAt });
    }
  } catch (err) {
    log.warn("observed quota file unreadable — starting empty", { err: err instanceof Error ? err.message : String(err) });
  }
  return entries;
}

function save(): void {
  if (!file || !entries) return;
  try {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify({ readings: [...entries.values()] }), { mode: 0o600 });
    renameSync(tmp, file);
  } catch (err) {
    log.warn("observed quota not persisted", { err: err instanceof Error ? err.message : String(err) });
  }
}

const num = (v: unknown): number | null => {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
};

/** 分数（0..1，打满后可 > 1）+ unix 秒 → 展示口径（0..100 夹紧 + ms）。分数缺 ⇒ 这一窗没有。 */
function windowOf(fraction: unknown, resetSec: unknown): CliQuotaWindow | null {
  const f = num(fraction);
  if (f === null) return null;
  const r = num(resetSec);
  return { percent: Math.max(0, Math.min(100, Math.round(f * 1000) / 10)), resetAt: r !== null && r > 0 ? (r > 10_000_000_000 ? r : r * 1000) : null };
}

/** `rate_limit_info.unifiedWindows` → 5h / 7d（+ 本轮模型是 Fable 时的 `seven_day_overage_included` = Fable 周窗）；
 *  形状不对 / 一格都没有 ⇒ null（老 CLI 不带这格）。 */
export function windowsFromUnified(value: unknown, fableModel = false): ObservedWindows | null {
  if (!value || typeof value !== "object") return null;
  const u = value as Record<string, unknown>;
  const pick = (k: string): CliQuotaWindow | null => {
    const w = u[k];
    return w && typeof w === "object" ? windowOf((w as Record<string, unknown>).utilization, (w as Record<string, unknown>).resetsAt) : null;
  };
  const out = { fiveHour: pick("five_hour"), sevenDay: pick("seven_day"), fable: fableModel ? pick("seven_day_overage_included") : null };
  return out.fiveHour || out.sevenDay || out.fable ? out : null;
}

/** `/v1/messages` 响应头 → 5h / 7d（+ 请求的是 Fable 时的 `7d_oi` = Fable 周窗）；一格都没有 ⇒ null。 */
export function windowsFromHeaders(h: Headers, fableModel = false): ObservedWindows | null {
  const w = (k: "5h" | "7d" | "7d_oi") => windowOf(h.get(`anthropic-ratelimit-unified-${k}-utilization`), h.get(`anthropic-ratelimit-unified-${k}-reset`));
  const out = { fiveHour: w("5h"), sevenDay: w("7d"), fable: fableModel ? w("7d_oi") : null };
  return out.fiveHour || out.sevenDay || out.fable ? out : null;
}

/** 记一份读数（席位每轮 / 主动探测）。账号 id 缺 ⇒ 不记（自建端点、未配置）。 */
export function noteClaudeQuotaObserved(accountId: string | null | undefined, tokenIssuedAt: number | null | undefined, windows: ObservedWindows | null, source: "turn" | "probe", at = Date.now()): void {
  if (!accountId || !windows) return;
  // 这条跑在 CLI 子进程 stdout 的同步处理器里：任何抛都不许往外冒
  try {
    const map = load();
    const stamp = tokenIssuedAt ?? null;
    const key = keyOf(accountId, stamp);
    const prev = map.get(key);
    // 按格合并：5h / 7d 成对换；Fable 只在这次带了才换 —— 同一轮先到的那帧、非 Fable 轮、非 Fable 模型的探测都不带它，不许把已有的冲成空。
    // 头一份只有 Fable ⇒ 5h / 7d 的时刻记 0（没读过），不然这对空格会被当成刚读过、30 min 内不探（audit @ ff5f124f 补漏）
    const main = !!(windows.fiveHour || windows.sevenDay);
    const fable = windows.fable ?? null;
    map.set(key, {
      accountId,
      tokenIssuedAt: stamp,
      at: main ? at : prev?.at ?? 0,
      source: main || !prev ? source : prev.source,
      fiveHour: main ? windows.fiveHour : prev?.fiveHour ?? null,
      sevenDay: main ? windows.sevenDay : prev?.sevenDay ?? null,
      fable: fable ?? prev?.fable ?? null,
      fableAt: fable ? at : prev?.fableAt ?? null,
    });
    // 旧令牌那几格没人再读：过了有效期就收掉，表不随换令牌一直长
    for (const [k, e] of map) if (at - lastSeenOf(e) > OBSERVED_MAX_AGE_MS) map.delete(k);
    save();
  } catch (err) {
    log.warn("observed quota not recorded", { accountId, err: err instanceof Error ? err.message : String(err) });
  }
}

/** 过了重置点的窗：用量归零、下一次重置时刻未知（5h 窗从下一条消息起算）。 */
function decay(w: CliQuotaWindow | null, now: number): CliQuotaWindow | null {
  if (!w) return null;
  return w.resetAt !== null && w.resetAt <= now ? { percent: 0, resetAt: null } : w;
}

/** 该账号（该把令牌）的当前读数；没有 / 令牌换过 / 太老 ⇒ null。5h / 7d 与 Fable 各按自己的时刻判老。 */
export function observedClaudeQuota(accountId: string, tokenIssuedAt: number | null, now = Date.now()): (ObservedWindows & { at: number; fableAt: number | null; source: "turn" | "probe" }) | null {
  const e = load().get(keyOf(accountId, tokenIssuedAt));
  if (!e) return null;
  const mainFresh = now - e.at <= OBSERVED_MAX_AGE_MS;
  const fableFresh = e.fableAt !== null && now - e.fableAt <= OBSERVED_MAX_AGE_MS;
  if (!mainFresh && !fableFresh) return null;
  return {
    at: e.at,
    fableAt: fableFresh ? e.fableAt : null,
    source: e.source,
    fiveHour: mainFresh ? decay(e.fiveHour, now) : null,
    sevenDay: mainFresh ? decay(e.sevenDay, now) : null,
    fable: fableFresh ? decay(e.fable, now) : null,
  };
}

function probeDue(accountId: string, tokenIssuedAt: number | null, now: number): boolean {
  const seen = observedClaudeQuota(accountId, tokenIssuedAt, now);
  if (seen && now - seen.at < PROBE_AFTER_MS) {
    // 5h / 7d 新。Fable 那格只有 Fable 请求能补（只跑非 Fable 模型的账号 5h / 7d 一直有轮来刷，Fable 没有）：
    // 探针模型是 Fable 才为它多探一次（频率与空闲账号相同：30 min 一次）；不是 Fable 的探针补不了它，不白打。
    const fableFresh = seen.fableAt !== null && now - seen.fableAt < PROBE_AFTER_MS;
    if (fableFresh || !isFableModel(probeSelection().model)) return false;
  }
  const last = probeAttemptAt.get(keyOf(accountId, tokenIssuedAt));
  return !last || now - last.at >= (last.ok ? PROBE_AFTER_MS : PROBE_FAIL_BACKOFF_MS);
}

/** 探一个模型：经接入端（令牌在那边加）；回执 = HTTP 状态 + 带到的额度响应头。拿不到回执 ⇒ 抛（上层按「探失败」退避）。 */
async function probeOnce(accountId: string, tokenIssuedAt: number | null, model: string, effort: string | null): Promise<{ status: number; headers: Headers }> {
  const reply = probeForTest
    ? await probeForTest({ accountId, tokenIssuedAt, model, effort })
    : accountProbeOf(await accountAgent().request("account.probe", { accountId, tokenIssuedAt, model, effort }, PROBE_REQUEST_TIMEOUT_MS));
  if (!reply) throw new Error("account.probe reply has an unexpected shape");
  return { status: reply.status, headers: new Headers(reply.headers) };
}

/**
 * 需要就探一次（单飞、节流）；不需要 ⇒ 立即返回。永不抛：探不到只是这一轮没有新读数。
 * 2-8 · 不再收令牌：令牌原文只在工作机上，接入端按账号 id + 身份戳现取（戳对不上 = 令牌换过了 ⇒ 接入端拒、这一轮算探失败）。
 */
export async function probeClaudeQuotaIfDue(accountId: string, tokenIssuedAt: number | null, now = Date.now()): Promise<void> {
  if (!probeDue(accountId, tokenIssuedAt, now)) return;
  const key = keyOf(accountId, tokenIssuedAt);
  const running = probing.get(key);
  if (running) return running;
  const task = (async () => {
    let ok = false;
    try {
      const { model, effort } = probeSelection();
      const res = await probeOnce(accountId, tokenIssuedAt, model, effort);
      const windows = windowsFromHeaders(res.headers, isFableModel(model));
      // 带了哪格记哪格（只回 Fable 一格也记下，audit @ ff5f124f #1）；7d 到了就算探到，否则退避（没有第二个模型可退）。
      // 不要求 5h：已验证的 Ultra（2026-10-30 起）没有 5 小时限额，上游只回 7d —— 那是完整读数，不是探失败
      if (windows) noteClaudeQuotaObserved(accountId, tokenIssuedAt, windows, "probe");
      if (windows?.sevenDay) ok = true;
      else log.info("quota probe returned no 7d rate-limit header", { accountId, model, effort, status: res.status, fiveHour: !!windows?.fiveHour, fable: !!windows?.fable });
    } catch (err) {
      log.info("quota probe failed", { accountId, err: err instanceof Error ? err.name : String(err), code: (err as { code?: unknown } | null)?.code ?? null });
    } finally {
      probeAttemptAt.set(key, { at: Date.now(), ok });
      probing.delete(key);
    }
  })();
  probing.set(key, task);
  return task;
}
