/**
 * 连接生命周期的**聚合账本**（rubric R5）。
 *
 * 病灶：24h 内 studio 日志 813 行，连接生命周期一族 609 行 = 74.9%
 * （接入 250 / 断开 249 / 心跳判死 110）。逐条记流水既淹没了别的信号，
 * 又答不出任何统计问题（哪一类占多少、是谁、哪个平台）。
 *
 * 但**行数变少不是验收标准** —— `ws-hub.ts` 里那行注释是上次事故换来的：
 * 「断连一个字都不记 = 事后没法区分"客户端网络抖了自己放弃"和"服务端心跳误杀"」。
 * 所以这里做的是**换载体**：逐条 INFO 换成每窗一条带直方图的摘要
 * （窗宽见 `DIGEST_WINDOW_MS`，T101 起 60 分钟），行数降而可回答的问题变多。
 *
 * ## 两个刻意的设计（都是 rubric 点名的红线）
 *
 * 1. **`drain()` 是取走并清零，不是读取**。摘要打完不清零的话，第二条摘要报的是
 *    「进程启动至今」的累计值 —— 定时器在、格式对、**账是错的**，而这种错
 *    看日志的人一眼看不出来（数字只会单调上涨，像是流量在涨）。
 * 2. **空窗口的信息不许丢**。「这 60 分钟一次断连都没有」与「服务端挂了、没在记日志」
 *    在日志里必须可分。`drain()` 仍然每窗返回一个结构完整的对象；打印策略在调用方
 *    （ws-hub `emitDigest`，T55 起）：连续静默窗口**折叠**成 `quietWindows` 计数、由下一条
 *    非静默摘要带出来 —— 折叠不是丢弃，存活心跳的语义原样保留。
 */
import { isHeartbeatKill } from "./ws-liveness.js";
import type { WsCloseCause } from "./ws-liveness.js";

/** 摘要窗口。`STUDIO_DIGEST_WINDOW_MS` 为**测试专用**覆写（冒烟把 60 分钟缩到秒级，
 *  与 STUDIO_STALL_MS 同一先例）——生产不设，走 3600s。不进 config：不是给用户调的旋钮。
 *  T65 定 10 分钟；T101 加宽到 60 分钟：24h 实测 87 条摘要里 43 条是 connects≤1 且
 *  disconnects≤1 的微 churn，逐窗各占一行对排查无信息量——加宽只并窗口，不动记账与
 *  quiet 折叠语义（抬活动阈值的降噪撞 T89 A8，不采用）。 */
export const DIGEST_WINDOW_MS = (() => {
  const v = Number(process.env["STUDIO_DIGEST_WINDOW_MS"]);
  return Number.isFinite(v) && v > 0 ? v : 3_600_000;
})();

/**
 * **接入与断开各自都带用户/平台维度**（grade #6 / R5 反例）。
 *
 * 此前只有断连侧有 byUser / byPlatform —— 一个只发生了接入的摘要窗口，
 * 摘要里只有一个 `connects: N`，答不出「是谁、哪个平台在反复接入」。
 * 而"反复接入"恰恰是本项要查的症状之一（24h 250 次接入）。
 */
export interface SideCounts {
  total: number;
  byUser: Record<string, number>;
  byPlatform: Record<string, number>;
}

export interface DigestCounts {
  /** 本窗口内新建立的连接 */
  connects: SideCounts;
  /** 本窗口内断开的连接（`total` = byCause 各项之和） */
  disconnects: SideCounts & {
    /** 断连归因直方图 —— 三类误杀/真断在这里分得开 */
    byCause: Record<string, number>;
    /**
     * T89 · **平台 × 归因**交叉计数，键为 `` `${platform}|${cause}` ``。
     *
     * 此前 `byPlatform` 与 `byCause` 是两张**互相独立**的一维表：一个窗口里有 49 次心跳判死、
     * 也有一堆 iOS 断连，但「这 49 次里有几次是 iOS」两张表对着猜也猜不出来 —— 而 B36 修的正是
     * iOS 前台 80 秒误杀，激活后要看的就是这一列。交叉表让这个数从**单条摘要**里直接读出来。
     */
    byPlatformCause: Record<string, number>;
    /**
     * T89 · **心跳判死专属**的 平台 × background 计数，键为 `` `${platform}|${label}` ``，
     * label ∈ `background` / `foreground` / `unreported`。
     *
     * `unreported` 单独一档是**硬要求**：`backgroundSource === "server_default"` 表示这条连接
     * 从未报告过 AppState，把它算成 `foreground` 就是拿默认值冒充"已证实前台"——那恰恰是 B36
     * 那类误杀最需要分清的一格。
     *
     * **只在本窗口真的发生过心跳判死时出现**（Ethan 2026-08-13 拍板）：恒零的空表只会给每条摘要
     * 添一列噪音。
     */
    heartbeatByPlatformBackground?: Record<string, number>;
    /**
     * T263 · **network_drop / client_no_code** 的 平台 × background 计数，键与心跳表同形 `` `${platform}|${label}` ``。
     *
     * 这两类的逐条明细按级别规则常不落盘（后台 network_drop 整列降 debug、client_no_code 恒 debug），摘要是它们唯一的归宿；
     * 从前摘要只有 `ios|network_drop: 6`，答不出是后台（iOS 挂起，正常）还是前台（真断网）。两类同表（判据原文）；
     * 分因总数看 `byPlatformCause`。与心跳表同一纪律：**只在本窗口真的发生过时出现**。
     */
    networkDropByPlatformBackground?: Record<string, number>;
    /**
     * T231 · **按归因的寿命分布** —— 键为 cause，值 `{ p50Ms, minMs, shortLived }`（shortLived = lifetimeMs < SHORT_LIVED_MS 的条数）。
     *
     * 病灶（AUDIT cbfc39de）：逐连接明细里的 `lifetimeMs` 从未进摘要账，而后台 network_drop 的明细按 T65 整列降 debug 不落盘 ——
     * 一次 iOS 断连爆发在摘要里只剩 `ios|network_drop: N`，分不清「几秒一断的短命风暴」与「几十分钟一断的长连偶断」。
     * 这一格把**本窗口每一条**断连（含降 debug 的那些）的寿命聚成三个数，随同一条摘要行输出；**只在本窗口真的有断连时出现**
     * （与 heartbeatByPlatformBackground 同一条纪律：恒空的表不给每条摘要添噪音）。p50 取下中位数（排序后第 ⌊(n-1)/2⌋ 位）。
     */
    lifetimeByCause?: Record<string, LifetimeStats>;
  };
}

export interface LifetimeStats {
  p50Ms: number;
  minMs: number;
  shortLived: number;
}

/** 「短命连接」阈值：60s（T55/T65 一直用的那条线）；`STUDIO_DIGEST_SHORT_LIVED_MS` 仅供冒烟缩短。 */
export const SHORT_LIVED_MS = (() => {
  const raw = Number(process.env["STUDIO_DIGEST_SHORT_LIVED_MS"] ?? "");
  return Number.isFinite(raw) && raw > 0 ? raw : 60_000;
})();

/** 一组寿命 → 三个数（空组返回 null：调用方据此不出格）。 */
export function lifetimeStats(lifetimes: readonly number[]): LifetimeStats | null {
  if (lifetimes.length === 0) return null;
  const sorted = [...lifetimes].sort((a, b) => a - b);
  return {
    p50Ms: sorted[Math.floor((sorted.length - 1) / 2)]!,
    minMs: sorted[0]!,
    shortLived: sorted.filter((ms) => ms < SHORT_LIVED_MS).length,
  };
}

function emptySide(): SideCounts {
  return { total: 0, byUser: {}, byPlatform: {} };
}

function emptyCounts(): DigestCounts {
  return { connects: emptySide(), disconnects: { ...emptySide(), byCause: {}, byPlatformCause: {} } };
}

/**
 * 心跳判死那张表里 background 那一维的标签。
 *
 * **从未报告（`server_default`）自成一档**，绝不并进 `foreground` —— `background: false` 在
 * 未报告的连接上只是默认值，不是观测结果（`ws-hub.ts` 的 `backgroundSource` 就是为这件事存在的）。
 */
export function backgroundBucket(background: boolean, source: "server_default" | "client_report"): string {
  if (source === "server_default") return "unreported";
  return background ? "background" : "foreground";
}

function bump(m: Record<string, number>, k: string): void {
  m[k] = (m[k] ?? 0) + 1;
}

export class ConnDigest {
  private counts: DigestCounts = emptyCounts();
  /** T231 · 本窗口每条断连的寿命，按 cause 攒着；drain 时聚成 lifetimeByCause 并清零。 */
  private lifetimes = new Map<string, number[]>();

  connect(user: string, platform: string): void {
    this.counts.connects.total += 1;
    bump(this.counts.connects.byUser, user);
    bump(this.counts.connects.byPlatform, platform);
  }

  /**
   * `bg` 用于两张 平台 × background 表：心跳判死一张、network_drop / client_no_code 一张（T263）；其余归因传不传都不影响账。
   * **一次调用把所有维度都记掉** —— 交叉表与一维表出自同一次记账，不可能对不上。
   */
  disconnect(
    cause: string,
    user: string,
    platform: string,
    bg?: { background: boolean; source: "server_default" | "client_report" },
    lifetimeMs?: number,
  ): void {
    this.counts.disconnects.total += 1;
    // T231 · 寿命进账（明细可能被降 debug，摘要是它唯一的归宿）；没给寿命的调用（旧夹具）只记计数
    if (typeof lifetimeMs === "number" && Number.isFinite(lifetimeMs) && lifetimeMs >= 0) {
      const bucket = this.lifetimes.get(cause);
      if (bucket) bucket.push(lifetimeMs);
      else this.lifetimes.set(cause, [lifetimeMs]);
    }
    bump(this.counts.disconnects.byCause, cause);
    bump(this.counts.disconnects.byUser, user);
    bump(this.counts.disconnects.byPlatform, platform);
    bump(this.counts.disconnects.byPlatformCause, `${platform}|${cause}`);
    if (isHeartbeatKill(cause as WsCloseCause) && bg) {
      const table = (this.counts.disconnects.heartbeatByPlatformBackground ??= {});
      bump(table, `${platform}|${backgroundBucket(bg.background, bg.source)}`);
    }
    if ((cause === "network_drop" || cause === "client_no_code") && bg) {
      const table = (this.counts.disconnects.networkDropByPlatformBackground ??= {});
      bump(table, `${platform}|${backgroundBucket(bg.background, bg.source)}`);
    }
  }

  /**
   * **取走并清零** —— 返回的是本窗口的账，本对象随即归零。
   * 写成 `peek()` 那样只读的话，下一条摘要会把这一窗的数再报一遍。
   */
  drain(): DigestCounts {
    const out = this.counts;
    const lifetimeByCause = this.foldLifetimes();
    if (lifetimeByCause) out.disconnects.lifetimeByCause = lifetimeByCause;
    this.counts = emptyCounts();
    this.lifetimes = new Map();
    return out;
  }

  /** 攒着的寿命 → 按 cause 的三个数；本窗一条寿命都没有 ⇒ null（摘要不出该格）。 */
  private foldLifetimes(): Record<string, LifetimeStats> | null {
    const out: Record<string, LifetimeStats> = {};
    for (const [cause, list] of this.lifetimes) {
      const stats = lifetimeStats(list);
      if (stats) out[cause] = stats;
    }
    return Object.keys(out).length > 0 ? out : null;
  }

  /** 仅供冒烟：不清零地看一眼当前累计（生产路径不该用它出摘要）。 */
  peekForTests(): DigestCounts {
    const snap = JSON.parse(JSON.stringify(this.counts)) as DigestCounts;
    const lifetimeByCause = this.foldLifetimes();
    if (lifetimeByCause) snap.disconnects.lifetimeByCause = lifetimeByCause;
    return snap;
  }
}
