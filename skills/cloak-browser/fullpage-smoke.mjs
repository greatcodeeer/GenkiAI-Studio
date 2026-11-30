#!/usr/bin/env node
// Full-page screenshot smoke: strips + PNG join (png.mjs, captureScreenshot in cdp.mjs). A fake CDP object only; no
// browser, no network. The fake backend drops any screenshot message over 4 MiB, the way the real cloak backend does
// (2026-11-30: a 390x8968 CSS px page at mobile DPR 3 ended in session_gone).
//   node skills/cloak-browser/fullpage-smoke.mjs
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { deflateSync } from "node:zlib";
import { CloakError, captureScreenshot, FULL_PAGE_MAX_PIXELS, STRIP_MAX_PIXELS } from "./cdp.mjs";
import { decodePng, encodePng, joinPngStrips, pngSize, toRgba } from "./png.mjs";

const results = [];
const check = (name, ok, detail = "") => {
  results.push([name, ok]);
  console.log(`${ok ? "✅" : "❌"} ${name}${detail ? ` — ${detail}` : ""}`);
};
const dir = mkdtempSync(join(tmpdir(), "fullpage-smoke-"));

// ── helpers: a synthetic image and an independent PNG writer that uses every filter type ──
function synth(width, height, channels, seed = 1) {
  const px = Buffer.alloc(width * height * channels);
  let s = seed;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      s = (s * 1103515245 + 12345) >>> 0;
      const i = (y * width + x) * channels;
      // flat bands, gradients and noise, so every filter has real work
      px[i] = (x * 7 + y) & 0xff;
      px[i + 1] = y % 40 < 20 ? 200 : (s >>> 16) & 0xff;
      px[i + 2] = (x ^ y) & 0xff;
      if (channels === 4) px[i + 3] = x % 9 === 0 ? 128 : 255;
    }
  }
  return { width, height, channels, pixels: px };
}
const paeth = (a, b, c) => {
  const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
};
const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc = (b) => {
  let c = 0xffffffff;
  for (const v of b) c = crcTable[(c ^ v) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type, data) => {
  const h = Buffer.alloc(8);
  h.writeUInt32BE(data.length, 0);
  h.write(type, 4, "latin1");
  const c = Buffer.alloc(4);
  c.writeUInt32BE(crc(Buffer.concat([h.subarray(4), data])), 0);
  return Buffer.concat([h, data, c]);
};
/** row y uses filter (y + shift) % 5 — Chrome mixes filters per row too */
function pngAllFilters({ width, height, channels, pixels }, { shift = 0, depth = 8, interlace = 0 } = {}) {
  const stride = width * channels;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const f = (y + shift) % 5;
    raw[y * (stride + 1)] = f;
    for (let x = 0; x < stride; x++) {
      const v = pixels[y * stride + x];
      const a = x >= channels ? pixels[y * stride + x - channels] : 0;
      const b = y > 0 ? pixels[(y - 1) * stride + x] : 0;
      const c = y > 0 && x >= channels ? pixels[(y - 1) * stride + x - channels] : 0;
      const pred = [0, a, b, (a + b) >> 1, paeth(a, b, c)][f];
      raw[y * (stride + 1) + 1 + x] = (v - pred) & 0xff;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = depth;
  ihdr[9] = channels === 4 ? 6 : 2;
  ihdr[12] = interlace;
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const z = deflateSync(raw);
  // two IDAT chunks: a decoder must join them
  return Buffer.concat([sig, chunk("IHDR", ihdr), chunk("IDAT", z.subarray(0, z.length >> 1)), chunk("IDAT", z.subarray(z.length >> 1)), chunk("IEND", Buffer.alloc(0))]);
}
const rows = (img, y0, y1) => ({ ...img, height: y1 - y0, pixels: img.pixels.subarray(y0 * img.width * img.channels, y1 * img.width * img.channels) });
const cols = (img, x0, x1) => {
  if (x0 === 0 && x1 >= img.width) return img;
  const w = x1 - x0, out = Buffer.alloc(w * img.height * img.channels);
  for (let y = 0; y < img.height; y++) img.pixels.copy(out, y * w * img.channels, (y * img.width + x0) * img.channels, (y * img.width + x1) * img.channels);
  return { ...img, width: w, pixels: out };
};
const same = (a, b) => a.width === b.width && a.height === b.height && a.channels === b.channels && a.pixels.equals(b.pixels);

// ── P · png.mjs ────────────────────────────────────────────────────────────────
for (const channels of [3, 4]) {
  const img = synth(37, 23, channels);
  check(`P1 · decode undoes all five filters (${channels} channels, two IDAT chunks)`, same(decodePng(pngAllFilters(img)), img));
  check(`P2 · encode → decode round trip (${channels} channels)`, same(decodePng(encodePng(img)), img));
}
{
  const img = synth(41, 30, 3, 7);
  const strips = [pngAllFilters(rows(img, 0, 11)), pngAllFilters(rows(img, 11, 22), { shift: 2 }), pngAllFilters(rows(img, 22, 30), { shift: 4 })];
  check("P3 · three strips join into the original image (as RGBA)", same(decodePng(await joinPngStrips(strips)), toRgba(img)));
  const rgba = synth(41, 10, 4, 9);
  const mixed = decodePng(await joinPngStrips([pngAllFilters(rows(img, 0, 5)), pngAllFilters(rgba)]));
  const alphaOk = mixed.channels === 4 && mixed.height === 15 && mixed.pixels[3] === 255 && mixed.pixels.subarray(5 * 41 * 4).equals(rgba.pixels);
  check("P4 · an RGB strip and an RGBA strip join as RGBA (opaque alpha for the RGB rows)", alphaOk);
  let wide = null;
  try { await joinPngStrips([pngAllFilters(synth(41, 4, 3)), pngAllFilters(synth(40, 4, 3))]); } catch (e) { wide = e; }
  check("P5 · strips of different widths are refused", /strip 1 is 40 px wide/.test(wide?.message ?? ""), wide?.message);
  let odd = null;
  try { decodePng(pngAllFilters(synth(8, 8, 3), { interlace: 1 })); } catch (e) { odd = e; }
  check("P6 · an interlaced PNG is refused, not decoded wrong", /unsupported format/.test(odd?.message ?? ""), odd?.message);
}

// ── S · captureScreenshot against a fake CDP that drops oversized messages ─────────────
const MSG_LIMIT = 4 * 1024 * 1024;
/** page: CSS size; dpr; the "real" rendered page is a synthetic device-pixel image (noise = incompressible) */
function fakeSession({ cssW, cssH, dpr, noise = false }) {
  const w = Math.round(cssW * dpr), h = Math.round(Math.ceil(cssH) * dpr);
  const page = noise ? { width: w, height: h, channels: 4, pixels: randomBytes(w * h * 4) } : synth(w, h, 3, 3);
  const calls = [];
  const cdp = {
    async send(method, params = {}) {
      calls.push({ method, params });
      switch (method) {
        case "Page.getLayoutMetrics":
          return { cssContentSize: { width: cssW, height: cssH } };
        case "Runtime.evaluate":
          return { result: { value: dpr } };
        case "Page.captureScreenshot": {
          const clip = params.clip;
          // Chrome rounds a clip to device-pixel rows
          const img = clip
            ? cols(rows(page, Math.round(clip.y * dpr), Math.min(page.height, Math.round((clip.y + clip.height) * dpr))), Math.round(clip.x * dpr), Math.min(page.width, Math.round((clip.x + clip.width) * dpr)))
            : rows(page, 0, Math.min(page.height, 844 * dpr));
          const data = pngAllFilters(img, { shift: Math.round(clip?.y ?? 0) }).toString("base64");
          calls.at(-1).bytes = data.length;
          if (data.length > MSG_LIMIT) throw new CloakError("session_gone", "CDP connection closed");
          return { data };
        }
        default:
          throw new Error(`fake CDP: unexpected ${method}`);
      }
    },
  };
  return { ctx: { cdp, sessionId: "s1" }, calls, page };
}
const shotsOf = (calls) => calls.filter((c) => c.method === "Page.captureScreenshot");

{
  // the shape of the real failure: 390 x 8968 CSS px at DPR 3 (1170 x 26904 px)
  const { ctx, calls, page } = fakeSession({ cssW: 390, cssH: 8968, dpr: 3 });
  const out = join(dir, "mobile.png");
  let err = null, r = null;
  try { r = await captureScreenshot(ctx, { fullPage: true, path: out }); } catch (e) { err = e; }
  check("S1 · a 1170x26904 px mobile page completes (it ended in session_gone before)", !err && r?.strips > 1, err ? `${err.code} ${err.message}` : `strips=${r?.strips}`);
  const img = err ? null : decodePng(readFileSync(out));
  check("S2 · the joined PNG equals the page pixel for pixel", !!img && same(img, toRgba(page)), img ? `${img.width}x${img.height}` : "no image");
  const shots = shotsOf(calls);
  check("S3 · every strip is at most STRIP_MAX_PIXELS", shots.every((c) => c.params.clip.width * 9 * c.params.clip.height <= STRIP_MAX_PIXELS), `strips=${shots.length}`);
  check(
    "S4 · each strip is its own beyond-viewport capture and the view is never resized (a 100vh section keeps its height)",
    shots.every((c) => c.params.captureBeyondViewport === true) && !calls.some((c) => c.method.startsWith("Emulation.")),
    [...new Set(calls.map((c) => c.method))].join(",")
  );
}
{
  // review #1 [0]: a high-detail page. Every strip of incompressible RGBA must still fit one message.
  const { ctx, calls } = fakeSession({ cssW: 390, cssH: 1200, dpr: 3, noise: true });
  let err = null, r = null;
  try { r = await captureScreenshot(ctx, { fullPage: true, path: join(dir, "noise.png") }); } catch (e) { err = e; }
  const biggest = Math.max(...shotsOf(calls).map((c) => c.bytes ?? 0));
  check("S5 · incompressible content: every strip stays under the 4 MiB message limit", !err && biggest <= MSG_LIMIT, err ? `${err.code} ${err.message}` : `strips=${r.strips}, biggest=${(biggest / 1048576).toFixed(2)} MiB`);
}
{
  // review #2 [2]: a fractional scale (2.625, an Android phone) must not double or drop a row at a seam
  const { ctx, page } = fakeSession({ cssW: 400, cssH: 2000, dpr: 2.625 });
  const out = join(dir, "frac.png");
  const r = await captureScreenshot(ctx, { fullPage: true, path: out });
  const img = decodePng(readFileSync(out));
  check("S11 · a fractional device scale (2.625) joins without a doubled or missing row", same(img, toRgba(page)), `${img.width}x${img.height} vs ${page.width}x${page.height}, strips=${r.strips}`);
}
{
  // review #2 [1]: devicePixelRatio says 1, but the capture surface renders 3 device px per CSS px (page zoom)
  const { ctx, calls } = fakeSession({ cssW: 390, cssH: 6000, dpr: 3 });
  const send = ctx.cdp.send;
  ctx.cdp.send = async (m, p) => (m === "Runtime.evaluate" ? { result: { value: 1 } } : send(m, p));
  let err = null;
  try { await captureScreenshot(ctx, { fullPage: true, path: join(dir, "zoom.png") }); } catch (e) { err = e; }
  check("S12 · strips follow the measured scale, not devicePixelRatio: every strip stays within STRIP_MAX_PIXELS", !err && shotsOf(calls).every((c) => c.params.clip.width * 3 * Math.round(c.params.clip.height * 3) <= STRIP_MAX_PIXELS + 1170), err ? `${err.code} ${err.message}` : `strips=${shotsOf(calls).length}`);
}
{
  // review #3 [1]: scale 1.1 (35.2 px for a 32-row probe rounds to 35). The scale comes from the width, and no row the
  // browser returned is dropped
  const { ctx, page } = fakeSession({ cssW: 400, cssH: 2000, dpr: 1.1 });
  const out = join(dir, "zoom11.png");
  const r = await captureScreenshot(ctx, { fullPage: true, path: out });
  const img = decodePng(readFileSync(out));
  check("S13 · scale 1.1: measured from the width, every row kept, the image equals the page", same(img, toRgba(page)), `${img.width}x${img.height} vs ${page.width}x${page.height}, strips=${r.strips}`);
}
{
  // review #3 [0]: a very wide page. The probe and every strip stay within STRIP_MAX_PIXELS
  const { ctx, calls } = fakeSession({ cssW: 30000, cssH: 300, dpr: 1 });
  let err = null;
  try { await captureScreenshot(ctx, { fullPage: true, path: join(dir, "wide.png") }); } catch (e) { err = e; }
  const sizes = shotsOf(calls).map((c) => c.params.clip.width * c.params.clip.height);
  check("S14 · a 30000 CSS px wide page: the probe and every strip stay within STRIP_MAX_PIXELS", !err && sizes.length > 1 && sizes.every((n) => n <= STRIP_MAX_PIXELS), err ? `${err.code} ${err.message}` : `captures=${sizes.length}, biggest=${Math.max(...sizes)}`);
}
{
  // review #4 [0]: devicePixelRatio says 1, the surface renders 5 device px per CSS px. At the reported ratio this short
  // page would be one capture (390x400 = 156,000 px); at the real one it is 1950x2000 = 3.9 Mpx. No capture may exceed a strip
  const { ctx, calls } = fakeSession({ cssW: 390, cssH: 400, dpr: 5 });
  const send = ctx.cdp.send;
  ctx.cdp.send = async (m, p) => (m === "Runtime.evaluate" ? { result: { value: 1 } } : send(m, p));
  let err = null;
  try { await captureScreenshot(ctx, { fullPage: true, path: join(dir, "x5.png") }); } catch (e) { err = e; }
  const px = shotsOf(calls).map((c) => Math.round(c.params.clip.width * 5) * Math.round(c.params.clip.height * 5));
  check("S15 · scale 5 against a reported 1: every capture, the first included, stays within STRIP_MAX_PIXELS", !err && px.every((n) => n <= STRIP_MAX_PIXELS), err ? `${err.code} ${err.message}` : `captures=${px.length}, biggest=${Math.max(...px)}`);
}
{
  // review #4 [1]: scale 65/64 needs q = 64; on a 20032 CSS px wide page 64 rows are over the budget, so whole CSS rows are used
  const s = 65 / 64;
  const { ctx, calls } = fakeSession({ cssW: 20032, cssH: 400, dpr: s }); // a multiple of 64: the measured scale is exactly 65/64
  let err = null;
  try { await captureScreenshot(ctx, { fullPage: true, path: join(dir, "q64.png") }); } catch (e) { err = e; }
  const px = shotsOf(calls).map((c) => Math.round(c.params.clip.width * s) * Math.round(c.params.clip.height * s));
  check("S16 · a row grid too tall for the budget falls back to whole CSS rows: every capture within STRIP_MAX_PIXELS", !err && px.every((n) => n <= STRIP_MAX_PIXELS), err ? `${err.code} ${err.message}` : `captures=${px.length}, biggest=${Math.max(...px)}`);
}
{
  // review #5 [0]: devicePixelRatio says 2 (120 Mpx, over the limit) but the surface renders 1 (30 Mpx): not refused
  const { ctx, page } = fakeSession({ cssW: 1000, cssH: 30000, dpr: 1 });
  const send = ctx.cdp.send;
  ctx.cdp.send = async (m, p) => (m === "Runtime.evaluate" ? { result: { value: 2 } } : send(m, p));
  let err = null, r = null;
  try { r = await captureScreenshot(ctx, { fullPage: true, path: join(dir, "over.png") }); } catch (e) { err = e; }
  check("S17 · an over-reported ratio does not refuse a page that is within the limit at its measured scale", !err && r?.strips > 1 && pngSize(readFileSync(join(dir, "over.png"))).height === page.height, err ? `${err.code} ${err.message}` : `strips=${r?.strips}`);
}
{
  const { ctx } = fakeSession({ cssW: 1265, cssH: 6961.4, dpr: 1 });
  const out = join(dir, "desktop.png");
  const r = await captureScreenshot(ctx, { fullPage: true, path: out });
  const img = decodePng(readFileSync(out));
  check("S6 · desktop: the height rounds up to whole rows (6961.4 ⇒ 6962 px), no gap between strips", img.width === 1265 && img.height === 6962 && r.strips > 1, `${img.width}x${img.height}, strips=${r.strips}`);
}
{
  const { ctx, calls } = fakeSession({ cssW: 390, cssH: 800, dpr: 3 });
  const r = await captureScreenshot(ctx, { path: join(dir, "viewport.png") });
  const shot = shotsOf(calls)[0];
  check("S7 · a first-screen shot is still one plain capture", r.strips === 1 && shotsOf(calls).length === 1 && !shot.params.clip && !shot.params.captureBeyondViewport);
}
{
  const { ctx, calls } = fakeSession({ cssW: 390, cssH: 40, dpr: 3 }); // fits one strip even at four times the pixels
  const r = await captureScreenshot(ctx, { fullPage: true, path: join(dir, "short.png") });
  check("S8 · a page that fits one strip is one capture after the tiny probe, written as the browser returned it", r.strips === 1 && shotsOf(calls).length === 2 && readFileSync(join(dir, "short.png")).equals(Buffer.from((await ctx.cdp.send("Page.captureScreenshot", { clip: { x: 0, y: 0, width: 390, height: 40, scale: 1 }, captureBeyondViewport: true })).data, "base64")));
}
{
  const cssH = Math.ceil(FULL_PAGE_MAX_PIXELS / 1280) + 10; // 1280 CSS px wide at DPR 1: just over the limit
  const { ctx, calls } = fakeSession({ cssW: 1280, cssH: 10, dpr: 1 });
  ctx.cdp.send = ((orig) => async (m, p) => (m === "Page.getLayoutMetrics" ? { cssContentSize: { width: 1280, height: cssH } } : orig(m, p)))(ctx.cdp.send);
  let err = null;
  try { await captureScreenshot(ctx, { fullPage: true, path: join(dir, "huge.png") }); } catch (e) { err = e; }
  const tinyOnly = shotsOf(calls).every((c) => c.params.clip.width <= 32 && c.params.clip.height <= 32);
  check("S9 · a page over the pixel limit is refused with a clear message, after only the 32x32 probe", err?.code === "failed" && /full-page screenshot refused/.test(err.message) && shotsOf(calls).length === 1 && tinyOnly, err?.message);
}
{
  const { ctx } = fakeSession({ cssW: 390, cssH: 3000, dpr: 3 });
  const send = ctx.cdp.send;
  let n = 0;
  ctx.cdp.send = async (m, p) => {
    if (m === "Page.captureScreenshot" && ++n === 2) throw new CloakError("session_gone", "CDP connection closed");
    return send(m, p);
  };
  let err = null;
  const out = join(dir, "boom.png");
  try { await captureScreenshot(ctx, { fullPage: true, path: out }); } catch (e) { err = e; }
  let written = true;
  try { readFileSync(out); } catch { written = false; }
  check("S10 · a failed strip fails the call with its own code and writes no file", err?.code === "session_gone" && !written, `${err?.code} written=${written}`);
}

rmSync(dir, { recursive: true, force: true });
const failed = results.filter(([, ok]) => !ok);
console.log(`\n${failed.length === 0 ? "✅" : "❌"} fullpage-smoke: ${results.length - failed.length}/${results.length} PASS`);
process.exit(failed.length === 0 ? 0 : 1);
