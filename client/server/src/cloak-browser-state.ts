/**
 * 浏览器态存取的 CDP 半（3-5）——`/internal/browser-state`（http.ts；鉴权在那边：restore 只给带有效席位会话 token 的席位，save 另给平台自己的
 * 回环调用）与控制面的回收器（cloak-reaper.ts；它本身就是平台，**进程内**调这里，不经 HTTP、不带 token、更不经 cb 桥）共用这一份。
 *
 * - 容器只经 `CloakUpstream`（接入端的 `cloak` 隧道）碰；存档照旧落控制面 `<dataDir>/cloak-state`（加密与否、内容永不回给调用方 —— browser-state.mjs 的纪律）。
 * - CDP 客户端（cdp.mjs 的 `CDP`）与存取逻辑（browser-state.mjs）从**发布树**取（`platformSkillsDir`）：生效 skills 根在租户机上席位写得了，
 *   import 进来就是在 Studio 主进程里跑席位写的代码（2026-09-24 洞 3）。
 */
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { redactSecrets } from "@genkiai-studio/shared/redact";
import { cloakBrowserPath, cloakStatus, cloakWebSocket, cloakWsOpen, type CloakUpstream } from "./cloak-upstream.js";
import { createLogger } from "./log.js";

const log = createLogger("browser-state");

export interface CloakStateEnv {
  upstream: CloakUpstream;
  /** 发布树里的 skills 根（`platformSkillsDir(cfg)`）。 */
  skillsDir: string;
  /** 存档目录（`<dataDir>/cloak-state`）。 */
  stateDir: string;
  /** 去抖窗的冒烟注入缝（显式参数，不读环境）；生产不给 ⇒ `BROWSER_STATE_DEBOUNCE_MS`。 */
  debounceMs?: number;
}

/**
 * 逐步存档的去抖窗：同一只浏览器（同一代）在这么久之内已经快照过、且开着的页面与 frame 都落在存档已跟踪的 origin 上 ⇒ 这一次不再快照
 * （判据在 browser-state.mjs 的 `flush({ debounceMs })` —— 所有存档调用方共用的那一个口）。被跳过的那一次由本模块的补存定时器兜住：
 * 窗一到就真存一次，所以「最后一次变化到落档」的间隔以这个窗为上限；浏览器被关 / 被收之前的那一次存档从不去抖。
 */
export const BROWSER_STATE_DEBOUNCE_MS = 30_000;

/**
 * 一次 save 是什么触发的（cloak-browser skill 经请求体的 `reason` 报；封闭枚举）：
 *   step / open / tab-close —— 交互会话每一步收尾的例行存档：可去抖；
 *   attach —— 只绑定这一代，不快照。发布树里的 skill 不发它（close / reap 的收尾连接只发最后那一次存档，绑定在那一次请求里做）；
 *            数据盘上版本不同的 skill 副本仍可能发，所以照收；
 *   close / reap —— 浏览器被关 / 被回收之前的最后一次：永远真快照；
 *   trailing —— 本模块自己的补存（不是线上值）；unspecified —— 没带 reason 的调用方（旧版 skill）：按最后一次对待，永远真快照。
 * restore 只有一种触发（席位接上浏览器）：connect。
 */
export const BROWSER_STATE_WIRE_REASONS = ["step", "open", "tab-close", "attach", "close", "reap"] as const;
export type BrowserStateReason = (typeof BROWSER_STATE_WIRE_REASONS)[number] | "trailing" | "connect" | "unspecified";
const DEBOUNCED_REASONS: ReadonlySet<string> = new Set(["step", "open", "tab-close", "trailing"]);

/** 请求体里的 `reason` → 封闭枚举（认不出 / 没带 ⇒ save 记 unspecified、restore 记 connect）。 */
export function browserStateReason(action: "save" | "restore", raw: unknown): BrowserStateReason {
  if (action === "restore") return "connect";
  return (BROWSER_STATE_WIRE_REASONS as readonly unknown[]).includes(raw) ? (raw as BrowserStateReason) : "unspecified";
}

/** browser-state.mjs 的 bind / flush 报回来的账：分段耗时、计数、封闭枚举的结果 —— 没有任何存档内容。 */
export interface BrowserStateStats {
  outcome: string;
  ms?: Record<string, number>;
  counts?: Record<string, number>;
  /** 仅 `debounced`：上一次快照的时刻、离窗满还有多久。 */
  lastAt?: number;
  dueInMs?: number;
}

/**
 * 一次 `/internal/browser-state` 在 bind 段里的明细（给慢行与小时摘要）：
 *   `outcome` —— save：seeded（这只浏览器第一次存：绑定时建的档就是这一次的存档）| saved（内容变了，写了档）| unchanged（快照与存档内容相同）|
 *               debounced（去抖跳过）| stale（存档是别的一代）| attached（attach：只绑定）；
 *               restore：restored | seeded | attached；浏览器不在 / 换代：browser_gone | browser_replaced；抛出：failed；
 *   `bind` —— bind 段的再分段（ms）：save 是 attach（bindBrowserState 整段）+ flush 的 lock / read / peek / snapshot / probe / write，
 *            restore 与 seeded 的 save 是 bindBrowserState 自己的 lock / read / restore / snapshot / probe / write；
 *   `counts` —— cookies / origins / pages / probes / probed（probes = 存档里没有开着的页显示的 origin 数，probed = 这一趟在那一张隐藏页里读了其中几个：
 *              一趟只读到 probe 预算为止，最久没读的先读，没读到的保持存档里的值，下一趟先读它们；排最前却把这一趟的 probe 时间用完的那个
 *              排到别的后面，见 browser-state.mjs 的 `triedAt`）；
 *   `failedStage` / `failedMethod` —— 抛出时死在哪一段、哪个 CDP 方法上。
 */
export interface BrowserStateNote {
  outcome: string;
  bind: Record<string, number>;
  counts: Record<string, number>;
  failedStage?: string;
  failedMethod?: string;
}

/** 真过了一趟快照 / 灌回的结果：只有这些进 `/internal/browser-state` 离群线的基线（去抖跳过、只绑定、被拒的不算）。 */
export const BROWSER_STATE_WORK_OUTCOMES: ReadonlySet<string> = new Set(["saved", "unchanged", "restored", "seeded"]);

export interface BrowserStateHooks {
  /** bind 段收尾时报一次（成功、409、抛出都报）。 */
  note?: (note: BrowserStateNote) => void;
  /** 一次补存跑完（请求早已答完）：结果的封闭枚举，给小时摘要计数。 */
  trailing?: (outcome: string) => void;
}

/** bindBrowserState 要的 CDP 适配器形状（cdp.mjs 的 `CDP` 就是它）。 */
export interface CdpAdapter {
  send(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<Record<string, unknown>>;
  on(method: string, fn: (params: Record<string, unknown>, sessionId?: string) => void): () => void;
}

type BindBrowserState = (opts: { id: string; browserId: string; cdp: CdpAdapter; stateDir: string; restore?: boolean }) => Promise<{
  flush: (opts?: { debounceMs?: number }) => Promise<BrowserStateStats | undefined>;
  bound?: BrowserStateStats;
}>;

/** 一条错误的可打印形：类名 + 消息，过 `redactSecrets`、截断。存档 / cookie 内容从不进错误消息（browser-state.mjs 的纪律），这里是第二道。 */
export function browserStateErrText(err: unknown): string {
  const text = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  return redactSecrets(text).slice(0, 300);
}

/** browser-state.mjs 挂在抛出的错误上的账（死在哪一段、哪个 CDP 方法、已经花掉的分段耗时）。 */
export function browserStateFailureOf(err: unknown): { stage?: string; method?: string; ms: Record<string, number>; counts: Record<string, number> } {
  const f = (err as { browserState?: { stage?: unknown; method?: unknown; ms?: unknown; counts?: unknown } } | null)?.browserState;
  const table = (v: unknown): Record<string, number> =>
    v && typeof v === "object" ? Object.fromEntries(Object.entries(v as Record<string, unknown>).filter((e): e is [string, number] => typeof e[1] === "number")) : {};
  return {
    ...(typeof f?.stage === "string" ? { stage: f.stage } : {}),
    ...(typeof f?.method === "string" ? { method: f.method } : {}),
    ms: table(f?.ms),
    counts: table(f?.counts),
  };
}

function skillModule<T>(env: CloakStateEnv, file: string): Promise<T> {
  return import(pathToFileURL(resolve(env.skillsDir, "cloak-browser", file)).href) as Promise<T>;
}

/** 容器 CDP 帧的上限（与 Live View 的上游同值）。 */
const CDP_MAX_PAYLOAD = 64 * 1024 * 1024;

/**
 * 开一条到这个指纹的浏览器的 CDP 会话（经隧道），跑 `fn`，收尾关掉。`fn` 拿到 CDP 适配器与这只浏览器的 CDP 路径（= 它这一代的身份）。
 */
export async function withCloakCdp<T>(env: CloakStateEnv, fingerprint: string, fn: (cdp: CdpAdapter, browserPath: string) => Promise<T>): Promise<T> {
  const { CDP } = await skillModule<{ CDP: new (ws: unknown) => CdpAdapter }>(env, "cdp.mjs");
  const browserPath = await cloakBrowserPath(env.upstream, fingerprint);
  const ws = cloakWebSocket(env.upstream, browserPath, { perMessageDeflate: false, maxPayload: CDP_MAX_PAYLOAD });
  ws.on("error", () => {}); // 开起来之后的错误由 CDP 客户端的 close 收尾（在途请求被拒）
  await cloakWsOpen(ws);
  try {
    return await fn(new CDP(ws), browserPath);
  } finally {
    ws.close();
  }
}

export type BrowserStateResult = "ok" | "browser_gone" | "browser_replaced";

export interface BrowserStateRequest {
  id: string;
  browserId: string;
  action: "save" | "restore";
  /** 没给 ⇒ save 按 unspecified（永远真快照）、restore 按 connect。 */
  reason?: BrowserStateReason;
}

/**
 * 待补存的浏览器（键 = 存档目录 + 指纹）：一次例行存档被去抖跳过 ⇒ 窗满时由这里真存一次（自己开一条 CDP 连接，只存同一代）。
 * `dirtyAt` = 最近一次被跳过的时刻：补存到点时若发现别人（Live View 的定时存档、close / reap）在那之后已经快照过，就不再存。
 * 进程内状态：Studio 重启即丢 —— 那时由 close / reap 的最后一次存档兜住（它们从不去抖）。定时器 unref，不拦退出。
 */
interface TrailingSave { timer: NodeJS.Timeout; browserId: string; dirtyAt: number }
const trailingSaves = new Map<string, TrailingSave>();
const trailingKey = (env: CloakStateEnv, id: string): string => `${env.stateDir}\n${id}`;

/** 这只浏览器刚被真快照过（或它的存档已属于别的一代）⇒ 没有欠着的补存了。 */
function settleTrailing(env: CloakStateEnv, id: string): void {
  const key = trailingKey(env, id);
  const cur = trailingSaves.get(key);
  if (!cur) return;
  clearTimeout(cur.timer);
  trailingSaves.delete(key);
}

function armTrailing(env: CloakStateEnv, req: { id: string; browserId: string }, dueInMs: number, dirtyAt: number, done: BrowserStateHooks["trailing"]): void {
  const key = trailingKey(env, req.id);
  const cur = trailingSaves.get(key);
  if (cur) {
    // 同一代已经有一枚在等：只把「最近一次被跳过」往后挪，不重排时刻（时刻跟着上一次真快照走，窗不会被连续的跳过无限推后）
    if (cur.browserId === req.browserId) { cur.dirtyAt = Math.max(cur.dirtyAt, dirtyAt); return; }
    clearTimeout(cur.timer);
  }
  const timer = setTimeout(() => { void runTrailing(env, req.id, done); }, Math.max(0, dueInMs));
  timer.unref();
  trailingSaves.set(key, { timer, browserId: req.browserId, dirtyAt });
}

async function runTrailing(env: CloakStateEnv, id: string, done: BrowserStateHooks["trailing"]): Promise<void> {
  const key = trailingKey(env, id);
  const entry = trailingSaves.get(key);
  if (!entry) return;
  trailingSaves.delete(key);
  const t0 = Date.now();
  let outcome = "failed";
  try {
    const noted: { last: BrowserStateNote | null } = { last: null };
    const res = await runBrowserState(env, { id, browserId: entry.browserId, action: "save", reason: "trailing" }, () => {}, { note: (n) => { noted.last = n; }, ...(done ? { trailing: done } : {}) }, entry.dirtyAt);
    outcome = res === "ok" ? (noted.last?.outcome ?? "saved") : res;
    log.debug("browser state trailing save", { fp: id, outcome, ms: Date.now() - t0 });
  } catch (err) {
    // 补存失败不重试：下一次例行存档会重新欠一枚，浏览器被关 / 被收之前的那一次照常真存。只打类名 + 消息（存档内容从不进错误）。
    const f = browserStateFailureOf(err);
    log.warn("browser state trailing save failed", { fp: id, ms: Date.now() - t0, err: browserStateErrText(err), ...(f.stage ? { stage: f.stage } : {}), ...(f.method ? { method: f.method } : {}) });
  }
  try {
    done?.(outcome);
  } catch {
    /* 计数的回调不许把定时器回调掀翻 */
  }
}

/** 冒烟注入缝：清掉欠着的补存定时器（跨场景必须能清干净）。 */
export function resetBrowserStateTrailingForTest(): void {
  for (const cur of trailingSaves.values()) clearTimeout(cur.timer);
  trailingSaves.clear();
}

/**
 * `/internal/browser-state` 的 CDP 半：浏览器不在 ⇒ `browser_gone`；换了一代（CDP 路径不是调用方给的那只）⇒ `browser_replaced`；
 * 否则 restore = 把存档灌进这只新浏览器，save = 把这一代的登录态写回存档（只写同一代 —— 迟到的旧连接盖不了新浏览器）。
 * save 按 `reason` 分三种（见 `BrowserStateReason`）：例行的（step / open / tab-close）带去抖窗调 flush，被跳过就欠一枚补存；attach 只绑定；
 * 其余（close / reap / 没带 reason）永远真快照。被跳过的 save 照样回 `ok` —— 调用方看不出区别，区别在 `hooks.note` 的 `outcome` 里。
 * `lap` 给慢行字段按段计时（T260(2)：backend / connect / bind）；`hooks.note` 报 bind 段的再分段。失败一律抛（调用方回安全的 502，不带 CDP / 存档内容）。
 */
export async function browserStateAction(env: CloakStateEnv, req: BrowserStateRequest, lap: (stage: "backend" | "connect" | "bind") => void = () => {}, hooks: BrowserStateHooks = {}): Promise<BrowserStateResult> {
  const out = await runBrowserState(env, req, lap, hooks, null);
  // 席位每次 open / step / close 都经这里存取一次 ⇒ 「agent 在用这只浏览器」。只记**成了**的那次（浏览器在、是同一代、准入已过 ——
  // restore 的准入在 http.ts 调这里之前），回收器自己的 reap 存档不算：不存在的 id 灌不进这张表。
  if (out === "ok" && req.reason !== "reap") noteAgentBrowserActivity(req.id, Date.now());
  return out;
}

/** 指纹 → 最近一次 agent 经 `/internal/browser-state` 成功碰它的时刻（进程内；Studio 重启即丢 —— 那之后只剩 viewer 自己的输入时刻）。
 *  有界：写入时清掉超过 `AGENT_ACTIVITY_WINDOW_MS` 的条目，条数到 `AGENT_ACTIVITY_MAX` 就挤掉最老的（Map 按写入先后排）。 */
const agentActivity = new Map<string, number>();
/** 比这更老的 agent 活动对 2 小时空闲判定没有意义（镜像 live-view.ts `LIVEVIEW_IDLE_MS`）。 */
const AGENT_ACTIVITY_WINDOW_MS = 2 * 60 * 60_000;
/** 条数上限：每个成员一只 lv-* 浏览器，远低于这个数。 */
export const AGENT_ACTIVITY_MAX = 1024;
function noteAgentBrowserActivity(fingerprint: string, now: number): void {
  agentActivity.delete(fingerprint); // 挪到末尾：最老的总在最前
  agentActivity.set(fingerprint, now);
  for (const [fp, at] of agentActivity) {
    if (agentActivity.size <= AGENT_ACTIVITY_MAX && now - at < AGENT_ACTIVITY_WINDOW_MS) break;
    agentActivity.delete(fp);
  }
}
/** Live View 的 2 小时空闲判定读它（live-view.ts `LIVEVIEW_IDLE_MS`）：这只浏览器最近一次 agent 活动；没有 ⇒ null。 */
export function lastAgentBrowserActivity(fingerprint: string): number | null {
  return agentActivity.get(fingerprint) ?? null;
}
/** @internal 冒烟：表里此刻有几条。 */
export function agentActivitySizeForTest(): number {
  return agentActivity.size;
}

/** `trailingDirtyAt`：只有补存自己给（它要补的那一次跳过发生在什么时候）。 */
async function runBrowserState(env: CloakStateEnv, req: BrowserStateRequest, lap: (stage: "backend" | "connect" | "bind") => void, hooks: BrowserStateHooks, trailingDirtyAt: number | null): Promise<BrowserStateResult> {
  const backend = (await cloakStatus(env.upstream)).processes?.[req.id];
  lap("backend");
  if (!backend) {
    hooks.note?.({ outcome: "browser_gone", bind: {}, counts: {} });
    return "browser_gone";
  }
  return withCloakCdp(env, req.id, async (cdp, browserPath) => {
    lap("connect");
    const note: BrowserStateNote = { outcome: "failed", bind: {}, counts: {} };
    const t0 = Date.now();
    /** save：bindBrowserState 回来的时刻 —— 在它之前抛出的都算 attach 段。 */
    let attachedAt: number | null = null;
    try {
      if (browserPath !== req.browserId) {
        note.outcome = "browser_replaced";
        return "browser_replaced";
      }
      const { bindBrowserState } = await skillModule<{ bindBrowserState: BindBrowserState }>(env, "browser-state.mjs");
      const state = await bindBrowserState({ id: req.id, browserId: req.browserId, cdp, stateDir: env.stateDir, restore: req.action === "restore" });
      if (req.action === "restore") {
        note.outcome = state.bound?.outcome ?? "attached";
        note.bind = { ...(state.bound?.ms ?? {}) };
        note.counts = { ...(state.bound?.counts ?? {}) };
        return "ok";
      }
      attachedAt = Date.now();
      note.bind["attach"] = attachedAt - t0;
      const reason = req.reason ?? "unspecified";
      // 这一次绑定刚给这只浏览器建了档（seeded：锁内一次整份快照，已写档）⇒ 它就是这一次的存档，不紧跟着再快照一遍
      // （一次 save 请求的上限按「两次等锁 + 一趟」算，见 browser-state.mjs `BROKER_SAVE_TIMEOUT_MS`）
      if (reason === "attach" || state.bound?.outcome === "seeded") {
        note.outcome = state.bound?.outcome === "seeded" ? "seeded" : "attached";
        // seeded：那一次快照的分段耗时与计数就在绑定的账里，原样带上（同 restore）
        if (state.bound?.outcome === "seeded") {
          note.bind = { ...(state.bound.ms ?? {}) };
          note.counts = { ...(state.bound.counts ?? {}) };
        }
        return "ok";
      }
      const windowMs = env.debounceMs ?? BROWSER_STATE_DEBOUNCE_MS;
      const out = await state.flush(DEBOUNCED_REASONS.has(reason) ? { debounceMs: windowMs } : {});
      note.outcome = out?.outcome ?? "saved";
      Object.assign(note.bind, out?.ms ?? {});
      note.counts = { ...(out?.counts ?? {}) };
      if (out?.outcome === "debounced") {
        // 例行存档被跳过 ⇒ 欠一枚补存；补存自己被跳过 ⇒ 只有当那次真快照早于它要补的那一次跳过时才续欠（否则已经被盖住了）
        const dirtyAt = trailingDirtyAt ?? Date.now();
        if (trailingDirtyAt === null || (out.lastAt ?? 0) < dirtyAt) armTrailing(env, req, out.dueInMs ?? windowMs, dirtyAt, hooks.trailing);
        else note.outcome = "covered";
      } else {
        settleTrailing(env, req.id);
      }
      return "ok";
    } catch (err) {
      const f = browserStateFailureOf(err);
      if (req.action === "save" && attachedAt === null) {
        note.bind = { attach: Date.now() - t0 };
        note.failedStage = "attach";
      } else {
        Object.assign(note.bind, f.ms);
        note.failedStage = f.stage ?? "bind";
      }
      note.counts = { ...note.counts, ...f.counts };
      if (f.method) note.failedMethod = f.method;
      throw err;
    } finally {
      lap("bind");
      hooks.note?.(note);
    }
  });
}

/**
 * 回收器收一只孤儿浏览器（与 cdp.mjs `reapFingerprint` 同义，只是控制面自己做）：先把它这一代的登录态存一次（`restore:false` —— 绝不把旧存档
 * 灌进别的一代；lv-* 之外的指纹 bindBrowserState 本来就不存），再发 `Browser.close`（它从不回话）。
 */
export async function reapBrowser(env: CloakStateEnv, seed: string, opts: { saveState: boolean }): Promise<void> {
  await withCloakCdp(env, seed, async (cdp, browserPath) => {
    if (opts.saveState) {
      const { bindBrowserState } = await skillModule<{ bindBrowserState: BindBrowserState }>(env, "browser-state.mjs");
      const state = await bindBrowserState({ id: seed, browserId: browserPath, cdp, stateDir: env.stateDir, restore: false });
      // 收之前的最后一次：不带去抖窗 ⇒ 永远真快照（内容与存档相同才不重写）；存完这只浏览器就没有欠着的补存了
      await state.flush();
      settleTrailing(env, seed);
    }
    cdp.send("Browser.close").catch(() => {});
    await new Promise((r) => setTimeout(r, 200));
  });
}
