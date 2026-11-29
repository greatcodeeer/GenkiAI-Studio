import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { request } from "node:http";
import { request as httpsRequest } from "node:https";
import { join } from "node:path";
import { createLayerLogger } from "../shared/logger.js";

const log = createLayerLogger("boot-notice");

/**
 * T125 / T236 · 记忆服务的启动/重启回执 —— 投给 **Studio 创作者**（`/internal/owner-notify` 平台端点；地址见 `studioTarget`）。
 *
 * 两类回执（Ethan 2026-08-20 裁定：两态都推、文案区分）：
 *  - **协调重启完成**：`data/restart-after-boot.marker` 在场 —— Studio 的 Restart services（独立控制页 ops.rsi.am 经母舰 `/api/ops/restart-services` 触发）在退出前写它；
 *  - **普通启动**：marker 缺席（手动 `pm2 restart` / 崩溃自愈 / 开机）。
 *
 * T236 起不再有 QA 子进程要顺带重启（genkiai-qa-* 随外部平台接入一起退役），这里只剩回执一件事。
 * 收件人**不在这里解析**：谁是创作者由 `client/server/src/owner-notify.ts` 按 space 既有 owner 概念说了算。
 */

/** Studio 的 Restart services（ops.rsi.am 控制页触发的协调重启）在退出前写的标记：在场 = 本次启动是一次**协调重启**。 */
export const RESTART_MARKER = join(process.cwd(), "data", "restart-after-boot.marker");

export type OwnerNoteKind = "service_restart" | "service_boot";

export interface OwnerNotePoster {
  (note: { kind: OwnerNoteKind; body: string }): Promise<boolean>;
}

/** Studio 服务端的回环端口。与 `client/server/src/config.ts` 同一口径（STUDIO_PORT，默认 9800）。 */
function studioPort(env: NodeJS.ProcessEnv): number {
  const raw = env["STUDIO_PORT"] ?? env["GENKIAI_STUDIO_PORT"];
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : 9800;
}

export interface StudioTarget {
  protocol: "http:" | "https:";
  host: string;
  port: number;
  /** 根路径（不带尾斜杠；通常空串），拼在 `/internal/owner-notify` 前。 */
  basePath: string;
}

/**
 * 2026-10-30 自节点 · 回执投到哪个 Studio：env `GENKIAI_STUDIO_URL`（docker 里 `http://studio:9800`；记忆与 Studio 不同容器，
 * 回环够不着）优先；没设 / 不是 http(s) URL ⇒ 原来的 `127.0.0.1:<STUDIO_PORT>`（同机形态、现网口径不变）。
 */
export function studioTarget(env: NodeJS.ProcessEnv = process.env): StudioTarget {
  const raw = env["GENKIAI_STUDIO_URL"]?.trim();
  if (raw) {
    try {
      const u = new URL(raw);
      if (u.protocol === "http:" || u.protocol === "https:") {
        return {
          protocol: u.protocol,
          host: u.hostname.replace(/^\[(.*)\]$/, "$1"),
          port: u.port ? Number(u.port) : u.protocol === "https:" ? 443 : 80,
          basePath: u.pathname.replace(/\/+$/, ""),
        };
      }
    } catch {
      /* 落到下面的回环缺省 */
    }
    log.warn({ value: raw }, "GENKIAI_STUDIO_URL is not an http(s) URL — falling back to loopback");
  }
  return { protocol: "http:", host: "127.0.0.1", port: studioPort(env), basePath: "" };
}

/**
 * 5-2 · Studio 的平台调用方 key（`<Studio 数据目录>/platform-caller.key`，0600，与 Studio 同一用户可读）：owner-notify 只认它（回环不是身份 ——
 * client/server/src/platform-caller.ts）。数据目录与 Studio 同一口径：`STUDIO_DATA_DIR`，缺省 `<仓根>/client/server/data`。读不到 ⇒ 不带，
 * Studio 回 401 ⇒ 下面按「Studio 明确答了」落 WARN。docker 形态：记忆容器设 `STUDIO_DATA_DIR` 为 Studio 数据卷的只读挂载点（如 `/studio-data`）。
 */
function platformToken(): string | null {
  const dataDir = process.env["STUDIO_DATA_DIR"]?.trim() || join(process.cwd(), "client", "server", "data");
  try {
    return readFileSync(join(dataDir, "platform-caller.key"), "utf8").trim() || null;
  } catch {
    return null;
  }
}

/** 等待。**刻意不 unref**：unref 的定时器不保活事件循环，进程只要没有别的 ref 句柄就会在等待期间直接走完，
 *  于是「重试」可能静默不发生。等待有界（≤2.5s×5），ref 住它对 pm2 的 5s kill_timeout 也仍在预算内。 */
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** 单次投递尝试。`transportFailed` 区分「Studio 没应答」（值得重试）与「Studio 明确答了」
 *  （4xx / ok:false —— 那是定论，重试只是刷日志）。 */
function attemptPost(note: { kind: OwnerNoteKind; body: string }): Promise<{ delivered: boolean; transportFailed: boolean }> {
  return new Promise((resolve) => {
    const payload = JSON.stringify({ kind: note.kind, body: note.body, tab: "control" });
    const token = platformToken();
    const target = studioTarget();
    const req = (target.protocol === "https:" ? httpsRequest : request)(
      {
        host: target.host,
        port: target.port,
        path: `${target.basePath}/internal/owner-notify`,
        method: "POST",
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(payload), ...(token ? { "x-genkiai-platform-token": token } : {}) },
        timeout: 10_000,
      },
      (res) => {
        let buf = "";
        res.on("data", (d) => (buf += d));
        res.on("end", () => {
          const status = res.statusCode ?? 0;
          if (status < 200 || status >= 300) {
            log.warn({ status, body: buf.slice(0, 200), kind: note.kind }, "owner note rejected by Studio");
            resolve({ delivered: false, transportFailed: false });
            return;
          }
          let parsed: { ok?: unknown; recipients?: unknown; reason?: unknown } = {};
          try {
            parsed = JSON.parse(buf) as typeof parsed;
          } catch {
            /* 非 JSON body 按已投递处理，下面只影响日志 */
          }
          if (parsed.ok === false) {
            // 没解析出创作者：如实说，不猜人、不广播、没有兜底渠道。
            log.warn({ kind: note.kind, reason: parsed.reason }, "owner note not delivered — Studio resolved no creator");
            resolve({ delivered: false, transportFailed: false });
            return;
          }
          log.info({ kind: note.kind, recipients: parsed.recipients }, "owner note pushed to Studio creator");
          resolve({ delivered: true, transportFailed: false });
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", (err) => {
      log.warn({ err: err instanceof Error ? err.message : String(err), kind: note.kind }, "owner note could not reach Studio");
      resolve({ delivered: false, transportFailed: true });
    });
    req.write(payload);
    req.end();
  });
}

/** 回执投递（带**有界重试**）。
 *
 *  协调重启流水的顺序是 `pm2 restart genkiai-memory` → 立刻给 Studio 自己发 SIGINT。于是记忆服务启动跑到这一步时，
 *  Studio 很可能**正在重启途中**，回环连接被拒 ⇒ 一条 fire-and-forget 的回执当场丢掉 —— 丢的偏偏是最该送到的
 *  那条「服务重启完成」。只对**没拿到应答**的传输失败重试；Studio 明确答了 4xx / `ok:false` 是定论。
 *  上限 6 次 × 2.5s ≈ 15s 后放弃并如实落 WARN，没有兜底渠道（by design）。 */
export const postOwnerNote = (
  note: { kind: OwnerNoteKind; body: string },
  opts: { attempts?: number; delayMs?: number } = {},
): Promise<boolean> => {
  const attempts = Math.max(1, opts.attempts ?? 6);
  const delayMs = opts.delayMs ?? 2500;
  return (async () => {
    for (let i = 0; i < attempts; i++) {
      const r = await attemptPost(note);
      if (!r.transportFailed) return r.delivered;
      if (i < attempts - 1) await sleep(delayMs);
    }
    log.warn({ kind: note.kind, attempts }, "owner note gave up — Studio unreachable (no fallback channel by design)");
    return false;
  })();
};

export interface BootNoticeDeps {
  /** 回执投递缝（冒烟注入捕获器）。 */
  post?: OwnerNotePoster;
  /** marker 路径缝（冒烟用临时目录，绝不碰生产 data/）。 */
  markerPath?: string;
  pid?: number;
}

/**
 * 启动尾部点火：推一条启动回执（协调重启 / 普通启动**文案不同**），协调重启的 marker 读后即删。
 */
export async function runBootNotice(deps: BootNoticeDeps = {}): Promise<void> {
  const post = deps.post ?? postOwnerNote;
  const markerPath = deps.markerPath ?? RESTART_MARKER;
  const pid = deps.pid ?? process.pid;

  const coordinated = existsSync(markerPath);
  if (coordinated) {
    try {
      unlinkSync(markerPath);
    } catch {
      /* 陈旧 marker 竞争：删不掉不影响本轮 */
    }
  }
  await post({
    kind: coordinated ? "service_restart" : "service_boot",
    body: coordinated
      ? `✅ 服务重启完成：GenkiAI 记忆服务已按新 build 回到线上（pid ${pid}）`
      : `✅ GenkiAI 记忆服务已启动（pid ${pid}）`,
  });
}
