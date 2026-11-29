/**
 * `cb.request` 的去重（PROTOCOL §4.3）：接入端断线期间攒住没回的回调，重连后在**新链路**上重发 —— 请求 `id` 按链路编号，
 * 认不出是同一个；认的是接入端给每个 HTTP 请求的稳定 `key`。同一台机器上同一个 key：
 *   - 处理过 ⇒ 回放上次的响应，不再跑处理者（询问卡答过一次就不会因为重发再落一张）；
 *   - 还在处理（长轮询挂着时断了线）⇒ 挂到同一个结果上，好了一起回。
 *
 * 表是**按机器**的、跨链路存活：重发落在新的 AgentLinkHost 上，所以 AgentServer 每台机器一份，交给这台机器的每条链路。
 * key 撞了但请求内容不一样（方法 / 路径 / 头 / 正文）⇒ 不回放：别的请求的响应不能因为一个 key 就交出去（控制面不信任工作机的字节，S3）。
 * `cancel(key)`：接入端报席位先断了（`cb.cancel`）⇒ 掐掉还在跑的那次处理（处理者拿到的 signal 触发）；处理完了的 / 不认识的 key 什么也不做。
 */
import { createHash } from "node:crypto";
import { linkGraceMs } from "@genkiai-studio/shared/agent-protocol";

export const CB_DEDUPE_MAX_ENTRIES = 2_000;
/** 响应正文按字节再封一道顶：key 由接入端给，一台机器不能拿去把大响应攒满 Studio 的内存（S18）。 */
export const CB_DEDUPE_MAX_BYTES = 64 * 1024 * 1024;

export interface CbResult {
  status: number;
  headers: Record<string, string>;
  /** base64，与帧上同形。 */
  body: string | null;
}

export interface CbDedupeLimits {
  ttlMs: number;
  maxEntries: number;
  maxBytes: number;
}

/**
 * 缺省上限。窗口 = `linkGraceMs`（D16 窗口 + 余量，从处理完算）：接入端在它自己的窗口内补发的同一个 key 必须还认得 —— 窗口与余量都只在
 * shared/agent-protocol.ts（Studio 读自己的环境：冒烟压短窗口时两端一起压）。
 */
export function cbDedupeLimits(env: Readonly<Record<string, string | undefined>> = process.env): CbDedupeLimits {
  return { ttlMs: linkGraceMs(env), maxEntries: CB_DEDUPE_MAX_ENTRIES, maxBytes: CB_DEDUPE_MAX_BYTES };
}

interface Done {
  fp: string;
  result: CbResult;
  at: number;
  bytes: number;
}

/** 同一个请求的指纹：接入端重发的是同一份载荷，逐字相同。 */
export function cbFingerprint(frame: Record<string, unknown>): string {
  return createHash("sha256").update(JSON.stringify([frame["method"], frame["path"], frame["headers"], frame["body"]])).digest("hex");
}

export class CbDedupe {
  /** Map 的插入序即新旧序：命中时挪到队尾，淘汰从队头来。 */
  private readonly done = new Map<string, Done>();
  private readonly inflight = new Map<string, { fp: string; result: Promise<CbResult>; abort: AbortController }>();
  private bytes = 0;

  constructor(
    private readonly limits: CbDedupeLimits = cbDedupeLimits(),
    private readonly now: () => number = Date.now,
  ) {}

  get size(): number {
    return this.done.size;
  }

  /**
   * 这一帧是不是一次**重放**：同一个 key、同一份内容，处理过（窗口内）或还在处理 —— `run` 会回放 / 挂上同一个结果、不再跑处理者。
   * cb 桥据此让重放免于限速（放大不了负载，link-host.ts）。认不得的 key 不算指纹。
   */
  isReplay(key: string, frame: Record<string, unknown>): boolean {
    const hit = this.done.get(key);
    const fp = hit && this.now() - hit.at < this.limits.ttlMs ? hit.fp : this.inflight.get(key)?.fp;
    return fp !== undefined && fp === cbFingerprint(frame);
  }

  /**
   * 按 key 跑一次 `handle`（它不许拒 —— 处理者的异常由调用方先收成 500）。`signal` 在 `cancel(key)` 时触发。
   * 返回 `replayed` = 这次没跑处理者；null = key 撞了别的请求。
   */
  run(key: string, fp: string, handle: (signal: AbortSignal) => Promise<CbResult>): Promise<{ result: CbResult; replayed: boolean } | null> {
    const hit = this.done.get(key);
    if (hit && this.now() - hit.at >= this.limits.ttlMs) this.forget(key, hit);
    else if (hit) {
      if (hit.fp !== fp) return Promise.resolve(null);
      this.done.delete(key);
      this.done.set(key, hit);
      return Promise.resolve({ result: hit.result, replayed: true });
    }
    const pending = this.inflight.get(key);
    if (pending) return pending.fp === fp ? pending.result.then((result) => ({ result, replayed: true })) : Promise.resolve(null);
    const abort = new AbortController();
    const result = handle(abort.signal)
      .then((r) => {
        this.remember(key, fp, r);
        return r;
      })
      .finally(() => this.inflight.delete(key));
    this.inflight.set(key, { fp, result, abort });
    return result.then((r) => ({ result: r, replayed: false }));
  }

  /** 席位先断了（接入端的 `cb.cancel`）：还在跑 ⇒ 触发处理者的 signal、返回 true；否则 false。 */
  cancel(key: string): boolean {
    const pending = this.inflight.get(key);
    if (!pending || pending.abort.signal.aborted) return false;
    pending.abort.abort();
    return true;
  }

  private remember(key: string, fp: string, result: CbResult): void {
    const bytes = (result.body?.length ?? 0) + 256;
    if (bytes > this.limits.maxBytes) return; // 单个就超顶：不记（重发会再跑一次，好过撑爆内存）
    this.done.set(key, { fp, result, at: this.now(), bytes });
    this.bytes += bytes;
    const now = this.now();
    for (const [k, e] of this.done) {
      if (this.done.size <= this.limits.maxEntries && this.bytes <= this.limits.maxBytes && now - e.at < this.limits.ttlMs) break;
      this.forget(k, e);
    }
  }

  private forget(key: string, e: Done): void {
    if (this.done.get(key) !== e) return;
    this.done.delete(key);
    this.bytes -= e.bytes;
  }
}
