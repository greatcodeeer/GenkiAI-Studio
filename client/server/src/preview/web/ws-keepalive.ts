/**
 * Server-side keepalive for a proxied WebSocket (web-preview-proxy `handleUpgrade`: the vite HMR socket of a previewed app).
 *
 * Why (Ethan 2026-10-24, OKEnglish: "every time I switch back to the browser the preview reloads"): the browser's HMR client
 * pings on a JS timer (vite: every 30 s). A background tab throttles that timer (Chrome: once a minute at best, Safari: far
 * less, iOS: the page is suspended), and Cloudflare in front of the mothership closes a WebSocket after ~100 s without
 * traffic. Vite answers a lost socket with `location.reload()` as soon as the tab is visible again. A ping that the proxy
 * itself writes to the browser is answered by the browser's network stack (pong) with no JS involved, so the socket stays
 * busy while the tab sleeps. It cannot help once the OS suspends the page (iOS Safari in the background).
 *
 * The proxy pipes raw bytes, so a ping (RFC 6455 control frame 0x89 0x00) may only go out between frames of the upstream →
 * browser stream, never inside one (a control frame may interleave between the fragments of a message, not split a frame).
 * This Transform tracks the frame boundaries of what passes through and writes the ping at the next boundary. While the
 * stream is idle (the case that matters) the boundary is "now" and the ping goes out at once. Smoke: smoke:ws-keepalive.
 */
import { Transform, type TransformCallback } from "node:stream";

/** Ping period. Well under Cloudflare's ~100 s idle limit, same period as the Studio WS (ws-liveness `WS_PING_MS`). */
export const WS_KEEPALIVE_MS = 30_000;
/** FIN + opcode 9 (ping), unmasked, empty payload. */
export const WS_PING_FRAME = Buffer.from([0x89, 0x00]);

export class WsKeepaliveTransform extends Transform {
  /** Payload bytes of the current frame still to pass through. */
  private remaining = 0;
  /** Header bytes of the frame being read; complete when `headerLength(header)` bytes are in. */
  private header: number[] = [];
  private pingWanted = false;
  /** Pings written so far (smoke evidence). */
  pings = 0;

  /** Ask for a ping: written now at a frame boundary, otherwise right after the current frame. */
  ping(): void {
    if (this.atBoundary()) this.writePing();
    else this.pingWanted = true;
  }

  private atBoundary(): boolean {
    return this.remaining === 0 && this.header.length === 0;
  }

  private writePing(): void {
    this.pingWanted = false;
    this.pings += 1;
    this.push(WS_PING_FRAME);
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
    let start = 0;
    let off = 0;
    while (off < chunk.length) {
      if (this.remaining > 0) {
        const n = Math.min(this.remaining, chunk.length - off);
        this.remaining -= n;
        off += n;
      } else {
        this.header.push(chunk[off]!);
        off += 1;
        const need = headerLength(this.header);
        if (need === null || this.header.length < need) continue;
        this.remaining = payloadLength(this.header);
        this.header = [];
      }
      if (this.pingWanted && this.atBoundary()) {
        // A frame ends inside this chunk: pass what came before it, then the ping, then go on.
        this.push(chunk.subarray(start, off));
        start = off;
        this.writePing();
      }
    }
    if (start < chunk.length) this.push(chunk.subarray(start));
    callback();
  }
}

/** Total header length once the first two bytes are in; null before that. */
function headerLength(header: number[]): number | null {
  if (header.length < 2) return null;
  const b1 = header[1]!;
  const len7 = b1 & 0x7f;
  return 2 + (len7 === 126 ? 2 : len7 === 127 ? 8 : 0) + (b1 & 0x80 ? 4 : 0);
}

function payloadLength(header: number[]): number {
  const len7 = header[1]! & 0x7f;
  if (len7 < 126) return len7;
  const bytes = Buffer.from(header);
  return len7 === 126 ? bytes.readUInt16BE(2) : Number(bytes.readBigUInt64BE(2));
}
