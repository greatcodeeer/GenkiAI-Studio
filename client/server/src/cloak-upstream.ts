/**
 * 控制面到 cloak 容器（云浏览器的 CDP 端口）的**唯一**一条路（3-5，PROTOCOL §4.4）：本 Space 接入端的 `tunnel` 通道、目标名 `cloak`。
 * Live View、浏览器态存取、回收器、CDP 网关的上游都只经这里 —— 容器在工作机上（拆分形态），控制面不自己连它的端口（`smoke:liveview-path` 静态守）。
 * 接入端按它自己的配置连（`CLOAK_HOST` / `CLOAK_PORT`，缺省工作机布局 127.0.0.1:CLOAK_UPSTREAM_PORT）；母舰的本机接入端由 Studio 在起它之前把
 * `cfg.cloak` 写进环境交过去（`exportCloakUpstreamEnv`）—— `cfg.cloak` 从此只是「交给本机接入端的地址」，控制面没有任何代码拨它。
 *
 * 形状：`CloakUpstream` 只有一个动作 `connect()` —— 给一条到容器 CDP 端口的字节流（Duplex）。HTTP（状态页、`/json/version`）与 CDP WebSocket
 * 都跑在这条流上（`http.request` / `ws` 的 `createConnection`），网关的升级直接双向 pipe。冒烟可以换一个上游（直连假后端），生产只有隧道。
 */
import { createHash } from "node:crypto";
import http from "node:http";
import type { Duplex } from "node:stream";
import WebSocket, { type ClientOptions } from "ws";
import { CB_BODY_MAX_BYTES, TUNNEL_TARGET_CLOAK } from "@genkiai-studio/shared/agent-protocol";
import { agentLinkFor } from "./agent-client/boot.js";
import { openTunnel } from "./agent-client/tunnel.js";

export interface CloakUpstream {
  /** 一条到容器 CDP 端口的字节流；开不成 ⇒ 流以错误码出错（EUNREACHABLE = 工作机连不上）。 */
  connect(): Duplex;
  /** 日志里怎么称呼它。 */
  readonly label: string;
}

/**
 * 发给容器的 Host 头：隧道那头的真实地址控制面不知道、也不该知道；Chrome 的 DevTools HTTP 面只认 IP 或 localhost（防 DNS rebinding），
 * 所以一律 `localhost`。容器回的 webSocketDebuggerUrl 里的主机名因此没有意义，调用方只取路径。
 */
export const CLOAK_UPSTREAM_HOST = "localhost";

/** 生产的上游：此刻这个 Space 的接入端链路上开一条 `cloak` 隧道（云浏览器是整台工作机的，不属于某个项目）。 */
export const agentCloakUpstream: CloakUpstream = {
  label: "agent tunnel `cloak`",
  connect: () => openTunnel(() => agentLinkFor({ projectId: null }), TUNNEL_TARGET_CLOAK),
};

/**
 * 母舰 / 旧形态：本机接入端是 Studio 的子进程、继承 Studio 起它那一刻的环境 —— 起之前把 `cfg.cloak` 写进 `CLOAK_HOST` / `CLOAK_PORT`，
 * 本机接入端的 `cloak` 目标就落在 Studio 从前直连的那个地址（母舰：walle；旧形态 Space：studio.env 里的 127.0.0.1:19222）。
 * 拆分形态的接入端不经这里（它的环境是它自己的 systemd 单元）。
 */
export function exportCloakUpstreamEnv(cloak: { host: string; port: number }, env: NodeJS.ProcessEnv = process.env): void {
  env["CLOAK_HOST"] = cloak.host;
  env["CLOAK_PORT"] = String(cloak.port);
}

export interface CloakResponse {
  status: number;
  contentType: string | null;
  text: string;
}

/**
 * 经上游发一个 GET（状态页 / `/json/version`）。正文上限 `CB_BODY_MAX_BYTES`（2-5 那一档）：容器在工作机上、归租户（S5），
 * 回一个没完没了的正文不许把控制面撑爆。超时 / 断流 / 超上限 ⇒ reject。
 */
export function cloakGet(upstream: CloakUpstream, path: string, timeoutMs: number): Promise<CloakResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { createConnection: () => upstream.connect() as never, host: CLOAK_UPSTREAM_HOST, path, method: "GET", headers: { connection: "close" } },
      (res) => {
        const chunks: Buffer[] = [];
        let bytes = 0;
        res.on("data", (c: Buffer) => {
          bytes += c.length;
          if (bytes > CB_BODY_MAX_BYTES) return req.destroy(new Error(`cloak ${path.split("?")[0]}: body over ${CB_BODY_MAX_BYTES} bytes`));
          chunks.push(c);
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 502, contentType: res.headers["content-type"] ?? null, text: Buffer.concat(chunks).toString("utf8") }));
        res.on("error", reject);
        res.on("aborted", () => reject(new Error(`cloak ${path.split("?")[0]}: response aborted`)));
      },
    );
    const timer = setTimeout(() => req.destroy(new Error(`cloak ${path.split("?")[0]}: no answer within ${timeoutMs}ms`)), timeoutMs);
    timer.unref();
    req.on("close", () => clearTimeout(timer));
    req.on("error", reject);
    req.end();
  });
}

/** 经上游开一条 CDP WebSocket（`path` = 容器给的 webSocketDebuggerUrl 的路径）。 */
export function cloakWebSocket(upstream: CloakUpstream, path: string, opts: ClientOptions = {}): WebSocket {
  return new WebSocket(`ws://${CLOAK_UPSTREAM_HOST}${path}`, { ...opts, createConnection: () => upstream.connect() as never });
}

/** 容器的状态页（`GET /`）：`{ processes: { <seed>: { connections, … } } }`。 */
export async function cloakStatus(upstream: CloakUpstream, timeoutMs = 8_000): Promise<{ processes?: Record<string, { connections?: number } | undefined> }> {
  const r = await cloakGet(upstream, "/", timeoutMs);
  if (r.status < 200 || r.status >= 300) throw new Error(`cloak status ${r.status}`);
  return JSON.parse(r.text) as { processes?: Record<string, { connections?: number }> };
}

/**
 * 云浏览器对外呈现的身份（cloakserve 把 `/json/version` 上的 `timezone` / `locale` / `platform` 变成那只 Chrome 自己的启动参数；同一 seed 第一次起的那次说了算）。
 * 每个能起 Chrome 的地方送同一份：这里（Live View、浏览器态存取、回收器、参会）、席位里的 skills/cloak-browser/cdp.mjs `identityParams`（席位 env 由
 * `cloakIdentitySeatEnv` 给，所以两边一致）、租户机上的 CDP 网关（client/agent/src/cloak-gateway.ts 只放行这三个，同样的校验）。三处校验必须一致。
 *   timezone  `CLOAK_TIMEZONE`（`off` = 不送）；没设 ⇒ 本机时区，是 UTC 就不送。
 *   locale    `CLOAK_LOCALE`；没设 ⇒ 不送（不猜语言）。
 *   platform  `CLOAK_PLATFORM`（`windows` | `macos`）；没设 ⇒ 不送（后端缺省 windows）。不按后端 CPU 自动选：ARM 后端上 `macos` 实测更不一致（窗口比屏幕高）。
 * 进程内解析一次（env 与本机时区在进程生命周期内不变）。
 * 另有一个启动参数不是配置：`storage-quota`（`cloakStorageQuotaMb`，按 seed 固定），`cloakBrowserPath` 每次都带。
 */
export interface CloakIdentity {
  timezone: string | null;
  locale: string | null;
  platform: "windows" | "macos" | null;
}
const TIMEZONE_RE = /^(?=.{1,64}$)[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+){0,2}$/;
const LOCALE_RE = /^[A-Za-z]{2,3}(?:-[A-Za-z]{4})?(?:-(?:[A-Za-z]{2}|[0-9]{3}))?$/;
const UTC_ZONE_RE = /^(?:Etc\/)?(?:UTC|UCT|GMT|Zulu|Universal|Greenwich)(?:[+-]0)?$/i;
export function validCloakTimezone(v: unknown): v is string {
  if (typeof v !== "string" || !TIMEZONE_RE.test(v)) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: v });
    return true;
  } catch {
    return false;
  }
}
export const validCloakLocale = (v: unknown): v is string => typeof v === "string" && LOCALE_RE.test(v);
export const validCloakPlatform = (v: unknown): v is "windows" | "macos" => v === "windows" || v === "macos";

export function resolveCloakIdentity(env: NodeJS.ProcessEnv = process.env, systemZone: string = Intl.DateTimeFormat().resolvedOptions().timeZone): CloakIdentity {
  const tzRaw = (env["CLOAK_TIMEZONE"] ?? "").trim();
  const locRaw = (env["CLOAK_LOCALE"] ?? "").trim();
  const platRaw = (env["CLOAK_PLATFORM"] ?? "").trim();
  const timezone = tzRaw === "off" ? null : validCloakTimezone(tzRaw) ? tzRaw : validCloakTimezone(systemZone) && !UTC_ZONE_RE.test(systemZone) ? systemZone : null;
  return { timezone, locale: validCloakLocale(locRaw) ? locRaw : null, platform: validCloakPlatform(platRaw) ? platRaw : null };
}
let identity: CloakIdentity | null = null;
export function cloakIdentity(): CloakIdentity {
  return (identity ??= resolveCloakIdentity());
}
/** `/json/version` 上跟在 fingerprint 后面的那几个参数（以 `&` 开头；什么都不送 ⇒ 空串）。 */
export function cloakIdentityQuery(id: CloakIdentity = cloakIdentity()): string {
  let q = "";
  if (id.timezone) q += `&timezone=${encodeURIComponent(id.timezone)}`;
  if (id.locale) q += `&locale=${encodeURIComponent(id.locale)}`;
  if (id.platform) q += `&platform=${id.platform}`;
  return q;
}
/** 席位 env 里的同一份身份：席位里的 CLI 不再自己看本机时区（拆分形态下席位在另一台机器上），送的就是 Studio 送的。 */
export function cloakIdentitySeatEnv(id: CloakIdentity = cloakIdentity()): Record<string, string> {
  return {
    CLOAK_TIMEZONE: id.timezone ?? "off",
    ...(id.locale ? { CLOAK_LOCALE: id.locale } : {}),
    ...(id.platform ? { CLOAK_PLATFORM: id.platform } : {}),
  };
}

/**
 * cloak 镜像的 Chrome 146 缺省把 `navigator.storage.estimate().quota` 报成约 0.45 GB，比 `performance.memory.jsHeapSizeLimit` 还小；
 * 常见的无痕窗口检测把「quota < 堆上限」当成无痕。`--fingerprint-storage-quota` 的单位是 MB。这里给的是真机上 Chrome 会报的数：
 * 256 GB / 512 GB / 1 TB 系统盘的 60 %，再少 0–3 %（恢复分区各不相同），按 seed 固定，同一个站点每次看到的是同一块盘。
 * 与 skills/cloak-browser/cdp.mjs `storageQuotaMb`、client/agent/src/cloak-gateway.ts `storageQuotaMb` 必须逐字节同算法。
 */
const QUOTA_VOLUMES_GIB = [237, 475, 475, 930] as const;
export function cloakStorageQuotaMb(seed: string): number {
  const h = createHash("sha256").update(seed).digest();
  const volume = QUOTA_VOLUMES_GIB[h[0]! % QUOTA_VOLUMES_GIB.length]!;
  const trim = 1 - (h.readUInt16BE(1) % 3000) / 100000;
  return Math.floor(volume * 1024 * 0.6 * trim);
}

/**
 * 这个指纹的浏览器的 CDP 路径（`GET /json/version?fingerprint=`：容器按指纹复用或新起一只 Chrome；起的话带上 `cloakIdentityQuery` 与 `storage-quota`）。只取路径 —— 容器回的主机名是它自己的视角。
 */
export async function cloakBrowserPath(upstream: CloakUpstream, fingerprint: string, timeoutMs = 30_000): Promise<string> {
  const r = await cloakGet(upstream, `/json/version?fingerprint=${encodeURIComponent(fingerprint)}${cloakIdentityQuery()}&storage-quota=${cloakStorageQuotaMb(fingerprint)}`, timeoutMs);
  if (r.status < 200 || r.status >= 300) throw new Error(`cloak /json/version ${r.status}`);
  const info = JSON.parse(r.text) as { webSocketDebuggerUrl?: unknown };
  if (typeof info.webSocketDebuggerUrl !== "string" || !info.webSocketDebuggerUrl) throw new Error("no webSocketDebuggerUrl from cloak backend");
  return new URL(info.webSocketDebuggerUrl).pathname;
}

/** 等一条 CDP WebSocket 开起来（开不成 / 超时 ⇒ 关掉并 reject）。 */
export function cloakWsOpen(ws: WebSocket, timeoutMs = 15_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error(`cloak CDP handshake did not finish within ${timeoutMs}ms`));
    }, timeoutMs);
    ws.once("open", () => {
      clearTimeout(timer);
      resolve();
    });
    ws.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}
