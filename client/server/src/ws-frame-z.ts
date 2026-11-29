/**
 * 大帧压缩：Hub 自己压，客户端自己解。纯函数，供 Hub 调用，供冒烟直跑。
 *
 * 契约（常量在 shared `protocol.ts`）：
 *   - 客户端在 WS 地址上带 `z=deflate`，表示它解得了。没带的连接只收文本帧。
 *   - 对带了的连接，JSON 文本达到 `WS_Z_MIN_CHARS` 的帧发成**一条二进制消息**：
 *     第 0 字节是 `WS_Z_FRAME_DEFLATE`，后面是这段 UTF-8 文本的 raw DEFLATE（RFC 1951，没有 zlib / gzip 头）。
 *   - 更小的帧照旧是文本消息。压了不变小的帧也发文本。
 *
 * 为什么不用 WebSocket 自带的压缩（permessage-deflate）：那要 relay 替每条连接解压进来的帧。
 * 一个几 KB 的压缩帧能让共享的 relay 解出 16 MiB，谁都能拿它放大攻击。
 * 在这里压，relay 只转发不认识的字节，花的是这台 Studio 自己的 CPU。
 *
 * 压缩在 Hub 的线程上同步做（帧的次序因此不变）。3 级：1.67 MB 的快照 17 ms 压到 45%，6 级 35 ms 压到 43%。
 */
import { deflateRawSync } from "node:zlib";
import { WS_Z_DEFLATE, WS_Z_FRAME_DEFLATE, WS_Z_MIN_CHARS, WS_Z_QUERY } from "@genkiai-studio/shared/protocol";

export const WS_Z_LEVEL = 3;

/** 这条连接解不解得了压缩帧。URL 取不到或解析失败 ⇒ 不压。 */
export function parseFrameZ(rawUrl: string | undefined): boolean {
  try {
    return new URL(rawUrl ?? "/", "http://x").searchParams.get(WS_Z_QUERY) === WS_Z_DEFLATE;
  } catch {
    return false;
  }
}

/** 把一帧的 JSON 文本压成二进制消息。`null` = 这一帧发文本（太小，或压了不变小）。 */
export function packFrame(text: string): Buffer | null {
  if (text.length < WS_Z_MIN_CHARS) return null;
  const raw = Buffer.from(text, "utf-8");
  const body = deflateRawSync(raw, { level: WS_Z_LEVEL });
  if (body.length + 1 >= raw.length) return null;
  return Buffer.concat([Buffer.from([WS_Z_FRAME_DEFLATE]), body]);
}

/**
 * 一帧的两种线上编码：文本，和（按需算一次的）压缩后的二进制。
 * 广播时同一帧发给很多连接：要压缩的连接共用同一份压缩结果，一个都没有就不压。
 */
export class WireFrame {
  private packed: Buffer | null | undefined;

  constructor(readonly text: string) {}

  /** 给一条连接的那一份：`z` 为真且这一帧值得压 ⇒ 二进制，否则文本。 */
  for(z: boolean): string | Buffer {
    if (!z) return this.text;
    if (this.packed === undefined) this.packed = packFrame(this.text);
    return this.packed ?? this.text;
  }
}
