/**
 * Live View 帧接收端（web 侧共用件，2026-08-29；2026-10-17 改）：JPEG → canvas，只画最新一帧。
 *  - 二进制帧（`?fmt=bin`，服务端 `[u32 BE 头长][头 JSON][JPEG 字节]`）：`createImageBitmap` 在主线程外解码；没有它的浏览器退回 blob URL + Image。
 *  - 文本帧（base64，老服务端）：data URI + Image。
 *  - 流控的 ack 不在这里：调用方**收到即 ack**（解码时间不再进 ack 往返，服务端的流控器量到的就是网络），
 *    解码慢时覆盖暂存、只画最新 —— 画面永远是最新的。
 */
export interface FrameSink {
  /** 收到一帧（二进制 JPEG 字节 / base64 文本）。在途时覆盖暂存，画完自动续画最新一帧。 */
  push(data: ArrayBuffer | string): void;
}

export function createFrameSink(getCanvas: () => HTMLCanvasElement | null, onDrawn?: () => void): FrameSink {
  let pending: ArrayBuffer | string | null = null;
  let drawing = false;
  const canBitmap = typeof createImageBitmap === "function" && typeof Blob !== "undefined";

  const paint = (w: number, h: number, draw: (ctx: CanvasRenderingContext2D) => void): void => {
    const canvas = getCanvas();
    if (!canvas) return;
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    const ctx = canvas.getContext("2d");
    if (ctx) draw(ctx);
  };
  const done = (): void => {
    drawing = false;
    onDrawn?.();
    drawNext();
  };

  const drawNext = (): void => {
    if (drawing || pending === null) return;
    drawing = true;
    const data = pending;
    pending = null;
    if (typeof data !== "string" && canBitmap) {
      createImageBitmap(new Blob([data], { type: "image/jpeg" })).then(
        (bmp) => {
          paint(bmp.width, bmp.height, (ctx) => ctx.drawImage(bmp, 0, 0));
          bmp.close();
          done();
        },
        () => done(),
      );
      return;
    }
    const img = new Image();
    const url = typeof data === "string" ? "data:image/jpeg;base64," + data : URL.createObjectURL(new Blob([data], { type: "image/jpeg" }));
    const revoke = (): void => {
      if (typeof data !== "string") URL.revokeObjectURL(url);
    };
    img.onload = () => {
      paint(img.naturalWidth, img.naturalHeight, (ctx) => ctx.drawImage(img, 0, 0));
      revoke();
      done();
    };
    img.onerror = () => {
      revoke();
      done();
    };
    img.src = url;
  };

  return {
    push(data) {
      pending = data;
      drawNext();
    },
  };
}

/** 二进制帧的拆法（与服务端 `deliverFrame` 对拍）：`[u32 BE 头长][头 JSON][JPEG 字节]` ⇒ { header, jpeg }；形状不对 ⇒ null。 */
export function parseBinaryFrame(buf: ArrayBuffer): { header: { t: string; w?: number; h?: number; dropped?: number }; jpeg: ArrayBuffer } | null {
  if (buf.byteLength < 4) return null;
  const len = new DataView(buf).getUint32(0);
  if (len > buf.byteLength - 4) return null;
  try {
    const header = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 4, len))) as { t: string; w?: number; h?: number; dropped?: number };
    return { header, jpeg: buf.slice(4 + len) };
  } catch {
    return null;
  }
}
