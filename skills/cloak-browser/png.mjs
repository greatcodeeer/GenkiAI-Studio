// PNG strips → one PNG, with Node's zlib only (the skill has no npm dependencies).
//
// Why (2026-11-30): the cloak backend drops a CDP connection when one message is larger than about 4 MiB
// (WebSocket close 1006). `Page.captureScreenshot` returns the whole image in one message, so a full-page PNG of a
// long page at mobile DPR 3 broke the session (`session_gone`). `captureScreenshot` in cdp.mjs now takes a full page
// in horizontal strips and joins them here (PngStripJoiner).
//
// Scope: what Chrome's PNG encoder writes — 8-bit RGB (colour type 2) or RGBA (6), not interlaced. Anything else is
// refused with a clear error instead of a wrong image.
import { once } from "node:events";
import { createDeflate, deflateSync, inflateSync } from "node:zlib";

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CHANNELS = { 2: 3, 6: 4 };

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crcUpdate(c, buf) {
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return c;
}

/** one chunk as [length+type, data, crc]: the data is not copied (the caller concatenates everything once) */
function chunkParts(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE((crcUpdate(crcUpdate(0xffffffff, head.subarray(4)), data) ^ 0xffffffff) >>> 0, 0);
  return [head, data, crc];
}

function chunk(type, data) {
  return Buffer.concat(chunkParts(type, data));
}

/** width and height from the IHDR, without decoding the image */
export function pngSize(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 24 || !buf.subarray(0, 8).equals(SIGNATURE)) throw new Error("png: not a PNG");
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/** One PNG → { width, height, channels, pixels } with the filters undone (pixels = height rows of width*channels bytes). */
export function decodePng(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 8 || !buf.subarray(0, 8).equals(SIGNATURE)) throw new Error("png: not a PNG");
  let off = 8;
  let ihdr = null;
  const idat = [];
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString("latin1", off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (data.length !== len) throw new Error("png: truncated chunk");
    if (type === "IHDR") ihdr = data;
    else if (type === "IDAT") idat.push(data);
    else if (type === "IEND") break;
    off += 12 + len;
  }
  if (!ihdr) throw new Error("png: no IHDR");
  const width = ihdr.readUInt32BE(0), height = ihdr.readUInt32BE(4);
  const depth = ihdr[8], colour = ihdr[9], interlace = ihdr[12];
  const channels = CHANNELS[colour];
  if (depth !== 8 || !channels || interlace !== 0) {
    throw new Error(`png: unsupported format (bit depth ${depth}, colour type ${colour}, interlace ${interlace})`);
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  if (raw.length < height * (stride + 1)) throw new Error("png: image data too short");
  const pixels = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const row = y * stride;
    const prev = row - stride;
    for (let x = 0; x < stride; x++) {
      const v = raw[src + x];
      const a = x >= channels ? pixels[row + x - channels] : 0;
      const b = y > 0 ? pixels[prev + x] : 0;
      const c = y > 0 && x >= channels ? pixels[prev + x - channels] : 0;
      let out;
      switch (filter) {
        case 0: out = v; break;
        case 1: out = v + a; break;
        case 2: out = v + b; break;
        case 3: out = v + ((a + b) >> 1); break;
        case 4: out = v + paeth(a, b, c); break;
        default: throw new Error(`png: bad filter ${filter} in row ${y}`);
      }
      pixels[row + x] = out & 0xff;
    }
  }
  return { width, height, channels, pixels };
}

export function toRgba(img) {
  if (img.channels === 4) return img;
  const n = img.width * img.height;
  const out = Buffer.alloc(n * 4);
  for (let i = 0; i < n; i++) {
    out[i * 4] = img.pixels[i * 3];
    out[i * 4 + 1] = img.pixels[i * 3 + 1];
    out[i * 4 + 2] = img.pixels[i * 3 + 2];
    out[i * 4 + 3] = 255;
  }
  return { ...img, channels: 4, pixels: out };
}

/** Raw pixels → PNG. Every row uses the Up filter (the first row Sub): screenshots repeat a lot from row to row. */
export function encodePng({ width, height, channels, pixels }) {
  const colour = channels === 4 ? 6 : channels === 3 ? 2 : null;
  if (colour === null) throw new Error(`png: cannot encode ${channels} channels`);
  const stride = width * channels;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const dst = y * (stride + 1);
    const row = y * stride;
    if (y === 0) {
      raw[dst] = 1;
      for (let x = 0; x < stride; x++) raw[dst + 1 + x] = (pixels[row + x] - (x >= channels ? pixels[row + x - channels] : 0)) & 0xff;
    } else {
      raw[dst] = 2;
      for (let x = 0; x < stride; x++) raw[dst + 1 + x] = (pixels[row + x] - pixels[row - stride + x]) & 0xff;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = colour;
  return Buffer.concat([SIGNATURE, chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

/**
 * PNG strips of one page, top to bottom → one RGBA PNG, built while the strips arrive. Only one decoded strip and the
 * previous row stay in memory; the compressed output grows. (Holding every decoded strip, then the whole raw image,
 * then its filtered copy needed about three times the raw size: 2.4 GB at 200 Mpx.) The output is always RGBA, so an
 * RGB strip after an RGBA one needs no second pass; an opaque alpha channel costs almost nothing after the Up filter.
 */
export class PngStripJoiner {
  constructor() {
    this.width = null;
    this.height = 0;
    this.count = 0;
    this.prev = null;
    this.chunks = [];
    this.deflate = createDeflate();
    this.deflate.on("data", (c) => this.chunks.push(c));
    this.done = new Promise((resolve, reject) => {
      this.deflate.on("end", resolve);
      this.deflate.on("error", reject);
    });
  }

  async push(png) {
    const img = toRgba(decodePng(png));
    if (this.width === null) this.width = img.width;
    else if (img.width !== this.width) throw new Error(`png: strip ${this.count} is ${img.width} px wide, strip 0 is ${this.width} px`);
    const stride = img.width * 4;
    const out = Buffer.alloc(img.height * (stride + 1));
    for (let y = 0; y < img.height; y++) {
      const row = img.pixels.subarray(y * stride, (y + 1) * stride);
      const dst = y * (stride + 1);
      if (!this.prev) {
        out[dst] = 1;
        for (let x = 0; x < stride; x++) out[dst + 1 + x] = (row[x] - (x >= 4 ? row[x - 4] : 0)) & 0xff;
      } else {
        out[dst] = 2;
        for (let x = 0; x < stride; x++) out[dst + 1 + x] = (row[x] - this.prev[x]) & 0xff;
      }
      this.prev = row;
    }
    this.prev = Buffer.from(this.prev); // the strip's pixels can go; keep a copy of its last row
    this.height += img.height;
    this.count += 1;
    if (!this.deflate.write(out)) await once(this.deflate, "drain");
  }

  async finish() {
    if (this.width === null) throw new Error("png: no strips");
    this.deflate.end();
    await this.done;
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(this.width, 0);
    ihdr.writeUInt32BE(this.height, 4);
    ihdr[8] = 8;
    ihdr[9] = 6;
    // one IDAT chunk per deflate output chunk (PNG allows any number): the compressed data is copied once, into the file
    return Buffer.concat([SIGNATURE, chunk("IHDR", ihdr), ...this.chunks.flatMap((c) => chunkParts("IDAT", c)), chunk("IEND", Buffer.alloc(0))]);
  }
}

/** All strips at once (tests and small inputs): the same joiner. */
export async function joinPngStrips(strips) {
  const joiner = new PngStripJoiner();
  for (const png of strips) await joiner.push(png);
  return joiner.finish();
}
