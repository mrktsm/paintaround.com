import materialData from '../data/paint-materials.json';

const materials: Record<string, { surface: string }> = materialData;
/**
 * A place's light for paint: linear RGB, SURFACE_W x SURFACE_H x 3. Half floats, as the batch-built
 * files have them (unpacked, it was the biggest thing a place kept in memory), or the older exports' floats.
 */
export type LightMap = Uint16Array | Float32Array;
const cache = new Map<string, Promise<LightMap | null>>();
export const SURFACE_W = 2048;
export const SURFACE_H = 1024;
const PIXELS = SURFACE_W * SURFACE_H;

/** half-float -> float lookup (all 65536 bit patterns) for .f16 paint materials */
let HALF: Float32Array | null = null;
function halfTable(): Float32Array {
  if (HALF) return HALF;
  HALF = new Float32Array(65536);
  for (let h = 0; h < 65536; h++) {
    const sign = h & 0x8000 ? -1 : 1, exp = (h >> 10) & 0x1f, frac = h & 0x3ff;
    HALF[h] = exp === 0 ? sign * 2 ** -14 * (frac / 1024)
      : exp === 31 ? (frac ? NaN : sign * Infinity)
      : sign * 2 ** (exp - 15) * (1 + frac / 1024);
  }
  return HALF;
}

/** A light map's values as floats, for what can't take half floats. */
function unpacked(map: LightMap): Float32Array {
  if (map instanceof Float32Array) return map;
  const table = halfTable(), out = new Float32Array(map.length);
  for (let i = 0; i < map.length; i++) out[i] = table[map[i]];
  return out;
}

/** Files may be grey float32 (one value per pixel, the older exports), RGB float32,
 * or RGB float16 (the batch-built materials, half the download); grey ones become RGB. */
async function readSurface(imageId: string, filename: string): Promise<LightMap | null> {
  try {
    const response = await fetch(`/deep-layers/${encodeURIComponent(imageId)}/${filename}`);
    if (!response.ok) return null;
    const buffer = await response.arrayBuffer();
    if (buffer.byteLength === PIXELS * 6) {
      const half = new Uint16Array(buffer);
      for (let i = 0; i < half.length; i++) if ((half[i] & 0x7c00) === 0x7c00 || half[i] > 0x8000) return null; // not finite, or below 0
      return half;
    }
    if (buffer.byteLength !== PIXELS * 4 && buffer.byteLength !== PIXELS * 12) return null;
    const values = new Float32Array(buffer);
    if (values.some(value => !Number.isFinite(value) || value < 0)) return null;
    if (values.length === PIXELS * 3) return values;
    const rgb = new Float32Array(PIXELS * 3);
    for (let p = 0; p < PIXELS; p++) rgb[p * 3] = rgb[p * 3 + 1] = rgb[p * 3 + 2] = values[p];
    return rgb;
  } catch { return null; }
}

/** One shared multiplier for live GPU painting, CPU preview, and finished strokes.
 * Refined lighting is already baked into the versioned file; no model or image
 * processing runs while painting. Unprocessed panoramas retain their old map. */
export function loadPaintSurface(imageId: string, photoUrl?: string): Promise<LightMap | null> {
  let pending = cache.get(imageId);
  if (!pending) {
    const upgraded = materials[imageId]?.surface;
    pending = (async () => {
      let surface: LightMap | null = null;
      if (upgraded) {
        surface = await readSurface(imageId, upgraded);
        if (!surface) console.warn(`[deep] ${imageId}: refined paint material unavailable; using the previous surface map.`);
      }
      surface ??= await readSurface(imageId, 'surface.f32');
      if (PAINT_SPLIT && photoUrl && surface) return (await splitSurface(imageId, photoUrl, surface)) ?? surface;
      return surface;
    })();
    cache.set(imageId, pending);
  }
  return pending;
}

/**
 * How much light paint of this colour reflects (linear), from its 8-bit sRGB value. Real paint
 * never reflects nothing: even black paint returns a few percent, so the photo's light, shadows
 * and texture still show through it. Pure black multiplied by the lighting stayed pure black
 * everywhere, flat and unreal.
 */
export const PAINT_FLOOR = 0.02;
export function paintReflectance(srgb8: number): number {
  const c = srgb8 / 255;
  const lin = c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  return PAINT_FLOOR + lin * (1 - PAINT_FLOOR);
}

/**
 * Bilinear RGB sample at basic coords (u wraps around the seam, v clamps), the
 * same filtering the GPU path gets from a LINEAR texture. Nearest sampling made
 * shadow edges visibly blocky when zoomed in. Writes into `out`, returns it.
 */
export function sampleSurface(surface: LightMap, u: number, v: number, out: Float32Array): Float32Array {
  const x = u * SURFACE_W - 0.5;
  const y = Math.min(SURFACE_H - 1, Math.max(0, v * SURFACE_H - 0.5));
  const xf = Math.floor(x), yf = Math.floor(y);
  const fx = x - xf, fy = y - yf;
  const x0 = ((xf % SURFACE_W) + SURFACE_W) % SURFACE_W, x1 = (x0 + 1) % SURFACE_W;
  const y0 = yf, y1 = Math.min(SURFACE_H - 1, yf + 1);
  const a = (y0 * SURFACE_W + x0) * 3, b = (y0 * SURFACE_W + x1) * 3;
  const c = (y1 * SURFACE_W + x0) * 3, d = (y1 * SURFACE_W + x1) * 3;
  const w00 = (1 - fx) * (1 - fy), w01 = fx * (1 - fy), w10 = (1 - fx) * fy, w11 = fx * fy;
  if (surface instanceof Uint16Array) {
    const T = halfTable();
    for (let k = 0; k < 3; k++) out[k] = T[surface[a + k]] * w00 + T[surface[b + k]] * w01 + T[surface[c + k]] * w10 + T[surface[d + k]] * w11;
  } else for (let k = 0; k < 3; k++) out[k] = surface[a + k] * w00 + surface[b + k] * w01 + surface[c + k] * w10 + surface[d + k] * w11;
  return out;
}

/**
 * On by default (?relief=0 turns it off, remembered; ?relief=1 back on): paint sits in the wall. A tool
 * can skip the grooves (only the fountain pen still does, a little: pencil and crayon did, and the wall
 * showed through them) or pool in them. Where the grooves are comes from the surface map itself (its
 * texture: each point against its surroundings).
 */
const RELIEF_KEY = 'paintaround-paint-relief';
const reliefFlag = typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('relief');
if (reliefFlag !== null) { try { localStorage.setItem(RELIEF_KEY, reliefFlag === '0' ? '0' : '1'); } catch { /* private mode */ } }
export const PAINT_RELIEF = (() => { try { return localStorage.getItem(RELIEF_KEY) !== '0'; } catch { return true; } })();

/** How each tool meets the surface: `dry` skips grooves and cracks, `pool` collects (darker) in them,
 * `tooth` is a dry medium that, lifting off at a stroke's edge, only catches the raised grain. */
export interface ToolRelief { dry: number; pool: number; tooth: number; sheen: number; texture: number; body: number; reflect: number }
const NONE: ToolRelief = { dry: 0, pool: 0, tooth: 0, sheen: 0, texture: 1, body: 0, reflect: 1 };
// sheen: how glossy the dried paint is (wax, graphite and marker ink shine a little; watercolour is matte)
// texture: how much of the surface's own pattern (stains, joints, colour patches) still shows in the
// paint. Opaque paint hides it and keeps only the light; under a marker that kept it all, the wall's
// markings showed through and the paint read as see-through ink.
export const TOOL_RELIEF: Record<string, ToolRelief> = {
// body: how much the paint is a layer of its own, with a raised rim lit from above (paintBody). A
// paint marker lays down a film you can see the edge of (IMPaSTo, Hertzmann 2002: paint as a height
// field, lit); its liquid fills grooves rather than skipping them (dry 0: skipping drew the wall's
// lines through it).
// reflect: how much a shiny surface's reflection (glass, metal, car paint) still dims the paint and
// shows its gloss. An opaque coat covers it: with it, paint on cars and lamp posts came out pale.
// Every tool covers like the marker (Dec 2026: the marker looked best, the others see-through): no
// photo pattern through the paint (texture 0), no reflections through it (reflect 0), and a lit edge
// as thick as the tool's paint. What's left of each tool is how it skips (dry, tooth) and pools; the
// skipping follows the wall's real grooves (reliefGpu divides out the surface's colour).
  crayon: { dry: 0, pool: 0, tooth: 0, sheen: 0.45, texture: 0, body: 1, reflect: 0 }, // (skipping grooves drew the bricks through its line, and the pencil's)
  pencil: { dry: 0, pool: 0, tooth: 0, sheen: 0.45, texture: 0, body: 1, reflect: 0 },
  marker: { dry: 0, pool: 0, tooth: 0, sheen: 0.5, texture: 0, body: 1, reflect: 0 },
  fountainPen: { dry: 0.15, pool: 0, tooth: 0, sheen: 0.45, texture: 0, body: 1, reflect: 0 },
  watercolor: { dry: 0, pool: 0, tooth: 0, sheen: 0.5, texture: 0, body: 1, reflect: 0 }, // the paint brush: wet, glossy, thick
};

export { SURFACES, SUBSTRATE, type Substrate } from './relief';
/** Experiment (?body=0, remembered; ?body=1 back): no raised film edges on any tool. */
const BODY_KEY = 'paintaround-paint-body';
const bodyFlag = typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('body');
if (bodyFlag !== null) { try { if (bodyFlag === '0') localStorage.setItem(BODY_KEY, '0'); else localStorage.removeItem(BODY_KEY); } catch { /* private mode */ } }
const NO_BODY = (() => { try { return localStorage.getItem(BODY_KEY) === '0'; } catch { return false; } })();
export function toolRelief(tool: string | undefined): ToolRelief {
  const t = PAINT_RELIEF ? TOOL_RELIEF[tool ?? 'marker'] ?? NONE : NONE;
  return NO_BODY && t.body ? { ...t, body: 0 } : t;
}

/**
 * How paint meets this place's surfaces, at the photo's own resolution, four bytes a pixel. What
 * each surface is (material.png, when the place has one) is already folded in, so every value can
 * be filtered and edges between surfaces blend:
 *   groove      0..255: how deep a thin dark line it sits in, darker than the stone on both sides
 *               (a black top-hat, which ignores the edge of a shadow), x how porous the surface is
 *   grain       128 +/- 127: brighter or darker than right around it; on smooth surfaces (glass,
 *               metal) pushed to +1, "all raised": a dry tool covers it evenly
 *   reflection  0..255: the share of its light that is reflection, on shiny surfaces only
 *   stick       0..255: how much paint stays. 0 on people (paint goes behind them, the edge snapped
 *               to the photo), patchy on leaves, 255 elsewhere
 */
import type { Material, Relief } from './relief';
import { computeReliefGpu } from './reliefGpu';
import { DEPTH_VARIANT } from './depthVariant';
export type { Relief } from './relief';
const reliefs = new WeakMap<LightMap, Relief>();
const reliefJobs = new Map<string, Promise<Relief | null>>();
/** The relief for this place's surface map, once worked out (strokes before then go without). */
export const reliefFor = (surface: LightMap): Relief | null => reliefs.get(surface) ?? null;
/** Work out a place's relief from its photo, once: on the GPU (well under a second), or where it
 * can't, in a worker (seconds on a phone; painting goes on meanwhile, without it). */
let worker: Worker | null = null;
let nextJob = 0;
const waiting = new Map<number, (r: Relief | null) => void>();
function inWorker(photoUrl: string, materialUrl: string): Promise<Relief | null> {
  if (!worker) {
    worker = new Worker(new URL('./reliefWorker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = (e: MessageEvent<{ id: number; relief: Relief | null }>) => { waiting.get(e.data.id)?.(e.data.relief); waiting.delete(e.data.id); };
  }
  const id = nextJob++;
  const abs = (u: string) => new URL(u, location.href).href;
  worker.postMessage({ id, photoUrl: abs(photoUrl), materialUrl: abs(materialUrl) });
  return new Promise((resolve) => waiting.set(id, resolve));
}
/** Phones and tablets: the relief is worked out from the photo at half its size. At full size its GPU
 * buffers came to hundreds of MB right as a place opened, next to the viewer and the paint, and the
 * browser reloaded the page. A phone's screen doesn't show the difference in the grooves. */
export const SMALL_DEVICE = typeof matchMedia !== 'undefined' && matchMedia('(pointer: coarse)').matches;
async function onGpu(photoUrl: string, materialUrl: string, surface: LightMap | null): Promise<Relief | null> {
  // decoded off the page (createImageBitmap), so handing it to the GPU doesn't decode it there
  const photo = fetch(photoUrl).then((r) => (r.ok ? r.blob() : Promise.reject(new Error(String(r.status)))))
    .then((b) => inTurn(() => createImageBitmap(b, SMALL_DEVICE ? { resizeWidth: 2048, resizeQuality: 'high' } : undefined)));
  // the surface's own colour, where the place has it: grooves from light and shade, not paint marks
  const albedo = fetch(materialUrl.replace(/material\.png$/, 'albedo.jpg')).then((r) => (r.ok ? r.blob() : null)).then((b) => (b ? inTurn(() => createImageBitmap(b)) : null)).catch(() => null);
  const [bmp, mat, alb] = await Promise.all([photo, readMaterial(materialUrl), albedo]);
  try { return await computeReliefGpu(bmp, bmp.width, bmp.height, mat, surface && { w: SURFACE_W, h: SURFACE_H, rgb: unpacked(surface) }, alb); } finally { bmp.close(); alb?.close(); }
}
let turn: Promise<unknown> = Promise.resolve();
/** Phones and tablets unpack one picture at a time: a few 4096x2048 ones at once were 100 MB more, right as a place opened. */
export function inTurn<T>(job: () => Promise<T>): Promise<T> {
  if (!SMALL_DEVICE) return job();
  const mine = turn.then(job);
  turn = mine.catch(() => {});
  return mine;
}
/** Let go of a place's maps; it reads them again if it's opened again. */
export function forgetPaintSurface(imageId: string): void {
  cache.delete(imageId);
  reliefJobs.delete(imageId); // (its relief goes with the surface map it's kept by)
}
export function loadRelief(imageId: string, photoUrl: string, surface: LightMap): Promise<Relief | null> | null {
  if (!PAINT_RELIEF || reliefs.has(surface) || reliefJobs.has(imageId)) return reliefJobs.get(imageId) ?? null;
  const started = performance.now(), materialUrl = `/deep-layers/${imageId}/material.png`;
  let where = 'GPU';
  // the light for opaque paint re-explained by the scene's shape (bake_opaque_light.py), when baked:
  // read first, so the GPU doesn't work out the surface's pattern too (its float buffers) only to drop it
  const baked = readOpaque(`/deep-layers/${imageId}/opaque-${OPAQUE_LIGHT}.png`)
    .then((o) => o ?? (DEPTH_VARIANT ? readOpaque(`/deep-layers/${imageId}/opaque-${DEPTH_VARIANT}.png`) : null))
    .then((o) => o ?? readOpaque(`/deep-layers/${imageId}/opaque.png`));
  const job = baked.then((opaque) => onGpu(photoUrl, materialUrl, opaque ? null : surface).catch(() => null)
    .then((r) => r ?? (where = 'CPU', inWorker(photoUrl, materialUrl)))
    .then(async (r) => {
      if (r && opaque) r.detail = opaque;
      if (r) {
        const [hz, hc] = await Promise.all([readOpaque(`/deep-layers/${imageId}/haze.png`),
          fetch(`/deep-layers/${imageId}/haze.json`).then((x) => (x.ok ? x.json() as Promise<{ color: [number, number, number] }> : null)).catch(() => null)]);
        if (hz && hc?.color) r.haze = { ...hz, color: hc.color };
      }
      if (r) reliefs.set(surface, r);
      console.info(`[deep] ${imageId}: paint relief ${r ? 'ready' : 'unavailable'} in ${Math.round(performance.now() - started)} ms (${where})`);
      return r;
    }));
  reliefJobs.set(imageId, job);
  return job;
}

/** Which light opaque paint is in: opaque-<name>.png, or opaque.png where a place doesn't have it. Usually
 * clay2, the light of a clay render of the photo as strong as the photo's own (bake_clay_strength.py).
 * ?light=<another name> to compare (?light=old: opaque.png), remembered; ?light=0 back to the usual. */
const LIGHT_KEY = 'paintaround-opaque-light';
const lightFlag = typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('light');
if (lightFlag !== null) { try { if (lightFlag === '0') localStorage.removeItem(LIGHT_KEY); else localStorage.setItem(LIGHT_KEY, lightFlag); } catch { /* private mode */ } }
const OPAQUE_LIGHT = (() => { try { return localStorage.getItem(LIGHT_KEY) ?? 'clay2'; } catch { return 'clay2'; } })();

/** The place's opaque.png (research/deep-brush/bake_opaque_light.py): the surface map's pattern as
 * Relief.detail, worked out from the scene's shape. Grey, so no alpha to premultiply. */
async function readOpaque(url: string): Promise<Relief['detail'] | null> {
  const width = SMALL_DEVICE && url.includes('/opaque-') ? SURFACE_W : 0; // clay2 is twice the surface map's size: 40 MB more than a phone needs
  const m = await readMaterial(url, width);
  if (!m) return null;
  const data = new Uint8Array(m.w * m.h);
  for (let i = 0; i < data.length; i++) data[i] = m.px[i * 4];
  const t = url.includes('/opaque-') ? await readMaterial(url.replace(/\.png$/, '-tint.png'), width) : null;
  if (!t || t.w !== m.w || t.h !== m.h) return { w: m.w, h: m.h, data };
  const tint = new Uint8Array(m.w * m.h * 3);
  for (let i = 0; i < m.w * m.h; i++) { tint[i * 3] = t.px[i * 4]; tint[i * 3 + 1] = t.px[i * 4 + 1]; tint[i * 3 + 2] = t.px[i * 4 + 2]; }
  return { w: m.w, h: m.h, data, tint };
}

/** Opaque paint's light in the light's own colour (Relief.detail.tint) instead of the surface map's,
 * by `amount` (1 - ToolRelief.texture): s, linear RGB, in place. Bilinear, as the GPU samples it. */
export function tintLight(r: Relief, u: number, v: number, s: Float32Array | number[], amount: number): void {
  const d = r.detail;
  if (!d?.tint || amount <= 0) return;
  const x = u * d.w - 0.5, y = Math.min(d.h - 1, Math.max(0, v * d.h - 0.5));
  const xf = Math.floor(x), yf = Math.floor(y), fx = x - xf, fy = y - yf;
  const x0 = ((xf % d.w) + d.w) % d.w, x1 = (x0 + 1) % d.w, y0 = Math.max(0, yf), y1 = Math.min(d.h - 1, yf + 1);
  const mean = (s[0] + s[1] + s[2]) / 3;
  for (let c = 0; c < 3; c++) {
    const t = d.tint;
    const b = (t[(y0 * d.w + x0) * 3 + c] * (1 - fx) + t[(y0 * d.w + x1) * 3 + c] * fx) * (1 - fy) + (t[(y1 * d.w + x0) * 3 + c] * (1 - fx) + t[(y1 * d.w + x1) * 3 + c] * fx) * fy;
    s[c] = s[c] * (1 - amount) + mean * (1 + (b - 128) / 256) * amount;
  }
}

/** The place's material.png (R reflection, G surface; no alpha, which browsers would premultiply). */
async function readMaterial(url: string, width = 0): Promise<Material | null> {
  try {
    const r = await fetch(url);
    if (!r.ok || !(r.headers.get('content-type') ?? '').startsWith('image/')) return null;
    const file = await r.blob();
    return await inTurn(async () => {
      const bmp = await createImageBitmap(file, { premultiplyAlpha: 'none', colorSpaceConversion: 'none', ...(width ? { resizeWidth: width, resizeHeight: width / 2, resizeQuality: 'high' as const } : {}) });
      const c = new OffscreenCanvas(bmp.width, bmp.height);
      const ctx = c.getContext('2d', { willReadFrequently: true })!;
      ctx.drawImage(bmp, 0, 0);
      bmp.close();
      const { width: w, height: h } = c, px = ctx.getImageData(0, 0, w, h).data;
      c.width = c.height = 0; // its memory goes now, not whenever the browser tidies up
      return { w, h, px };
    });
  } catch { return null; }
}

/** Bilinear sample, as the GPU's LINEAR filtering: groove 0..1, grain -1..1, reflection 0..1, stick 0..1. */
export function sampleRelief(r: Relief, u: number, v: number, out: Float32Array): Float32Array {
  const x = u * r.w - 0.5, y = Math.min(r.h - 1, Math.max(0, v * r.h - 0.5));
  const xf = Math.floor(x), yf = Math.floor(y), fx = x - xf, fy = y - yf;
  const x0 = ((xf % r.w) + r.w) % r.w, x1 = (x0 + 1) % r.w, y1 = Math.min(r.h - 1, yf + 1);
  const a = (yf * r.w + x0) * 4, b = (yf * r.w + x1) * 4, c = (y1 * r.w + x0) * 4, d = (y1 * r.w + x1) * 4;
  const w00 = (1 - fx) * (1 - fy), w01 = fx * (1 - fy), w10 = (1 - fx) * fy, w11 = fx * fy;
  const at = (o: number) => (r.data[a + o] * w00 + r.data[b + o] * w01 + r.data[c + o] * w10 + r.data[d + o] * w11) / 255;
  out[0] = at(0);
  out[1] = (at(1) * 255 - 128) / 127;
  out[2] = at(2);
  out[3] = at(3);
  return out;
}

/** A fixed grain per photo pixel, -1..1-ish (the same integer hash as the deep shader's). */
export function pixelNoise(x: number, y: number): number {
  let hsh = (Math.imul(x, 374761393) + Math.imul(y, 668265263)) >>> 0;
  hsh = Math.imul(hsh ^ (hsh >>> 13), 1274126177) >>> 0;
  hsh = (hsh ^ (hsh >>> 16)) >>> 0;
  return ((hsh & 65535) / 65535 - 0.5) * 3.46;
}
/** How strong the camera's grain is on paint (relative), so it looks taken by the same camera. */
export const PAINT_GRAIN = 0.02;

/**
 * Paint meeting the surface (the GPU does the same, see the deep shader): how much of it stays
 * (coverage) and how much darker it is (pooling), from the groove, the grain, the tool's own alpha
 * there (its pressure: solid in a stroke's middle, lifting at its edge), and the tool.
 */
export const SHEEN_ALBEDO = 0.5; // the photo's highlight ~ reflection x lighting x a typical surface colour
export function paintMeetsSurface(groove: number, grain: number, reflection: number, stick: number, alpha: number, t: ToolRelief): { cover: number; k: number; sheen: number } {
  let cover = Math.min(1, Math.max(0, 1 - t.dry * groove ** 0.8 * (1.4 - 0.6 * alpha)));
  if (t.tooth) {
    const height = 0.5 + 0.35 * grain, thresh = (1 - Math.min(1, alpha * 1.4)) ** 1.5 * t.tooth;
    cover *= Math.min(1, Math.max(0, (height - thresh + 0.08) / 0.16));
  }
  cover *= stick;
  // paint covers what was reflected in the surface (k), and shines a little itself (sheen, added light)
  const r = reflection * t.reflect;
  return { cover, k: (1 - t.pool * groove) * (1 - r), sheen: t.sheen * r * SHEEN_ALBEDO };
}

/**
 * Experiment (?split=1, remembered; ?split=0 to stop): the light on the surface as photo / the
 * surface's own colour (its albedo.jpg, from research/deep-brush/batch_materials.py), the way Deep
 * Brush splits a picture into physical layers. Paint the wall's own colour and you get the photo
 * back exactly; any other colour gets the same light, shadow and texture. The older map is the
 * lighting model's light x a detail layer, which mixes some of the wall's own pattern into the light.
 */
const SPLIT_KEY = 'paintaround-paint-split';
const splitFlag = typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('split');
if (splitFlag !== null) { try { if (splitFlag === '0') localStorage.removeItem(SPLIT_KEY); else localStorage.setItem(SPLIT_KEY, '1'); } catch { /* private mode */ } }
export const PAINT_SPLIT = (() => { try { return localStorage.getItem(SPLIT_KEY) === '1'; } catch { return false; } })();

const SPLIT_MAX = 2.5; // as the lighting maps are capped
async function splitSurface(imageId: string, photoUrl: string, map: LightMap): Promise<Float32Array | null> {
  const read = async (url: string) => {
    const r = await fetch(url);
    if (!r.ok || !(r.headers.get('content-type') ?? '').includes('image')) return null;
    const bmp = await createImageBitmap(await r.blob(), { resizeWidth: SURFACE_W, resizeHeight: SURFACE_H, resizeQuality: 'high' });
    const c = new OffscreenCanvas(SURFACE_W, SURFACE_H);
    const ctx = c.getContext('2d', { willReadFrequently: true })!;
    ctx.drawImage(bmp, 0, 0);
    return ctx.getImageData(0, 0, SURFACE_W, SURFACE_H).data;
  };
  try {
    const albedo = await read(`/deep-layers/${encodeURIComponent(imageId)}/albedo.jpg`);
    if (!albedo) return null;
    const photo = await read(photoUrl);
    if (!photo) return null;
    const lut = Float32Array.from({ length: 256 }, (_, i) => { const v = i / 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; });
    const out = new Float32Array(PIXELS * 3), previous = unpacked(map);
    for (let p = 0; p < PIXELS; p++) {
      // straight overhead no camera saw (albedo black there): keep the previous map, faded in
      const seen = Math.min(1, (albedo[p * 4] + albedo[p * 4 + 1] + albedo[p * 4 + 2]) / 30);
      // brightness only: per channel, a saturated surface (a red car: green ~ 0) blows up. The light's
      // colour (warm sun, cool shade) stays the previous map's.
      const lum = (px: Uint8ClampedArray) => 0.2126 * lut[px[p * 4]] + 0.7152 * lut[px[p * 4 + 1]] + 0.0722 * lut[px[p * 4 + 2]];
      const light = Math.min(SPLIT_MAX, lum(photo) / Math.max(0.02, lum(albedo)));
      const pr = previous[p * 3], pg = previous[p * 3 + 1], pb = previous[p * 3 + 2], mean = Math.max(1e-4, (pr + pg + pb) / 3);
      out[p * 3] = seen * light * (pr / mean) + (1 - seen) * pr;
      out[p * 3 + 1] = seen * light * (pg / mean) + (1 - seen) * pg;
      out[p * 3 + 2] = seen * light * (pb / mean) + (1 - seen) * pb;
    }
    return out;
  } catch { return null; }
}

/** How much darker or lighter than its light the surface's own pattern makes this point (a factor on
 * the surface map): 1 where there's no detail map. Bilinear, as the GPU samples it. */
export function patternAt(r: Relief, u: number, v: number): number {
  const d = r.detail;
  if (!d) return 1;
  const x = u * d.w - 0.5, y = Math.min(d.h - 1, Math.max(0, v * d.h - 0.5));
  const xf = Math.floor(x), yf = Math.floor(y), fx = x - xf, fy = y - yf;
  const x0 = ((xf % d.w) + d.w) % d.w, x1 = (x0 + 1) % d.w, y1 = Math.min(d.h - 1, yf + 1);
  const val = (d.data[yf * d.w + x0] * (1 - fx) + d.data[yf * d.w + x1] * fx) * (1 - fy) + (d.data[y1 * d.w + x0] * (1 - fx) + d.data[y1 * d.w + x1] * fx) * fy;
  return Math.exp(((val / 255) - 0.5) * 4);
}

/** How much air is between the camera and this point (Relief.haze), 0 without a haze map. Bilinear. */
export function hazeAt(r: Relief, u: number, v: number): number {
  const d = r.haze;
  if (!d) return 0;
  const x = u * d.w - 0.5, y = Math.min(d.h - 1, Math.max(0, v * d.h - 0.5));
  const xf = Math.floor(x), yf = Math.floor(y), fx = x - xf, fy = y - yf;
  const x0 = ((xf % d.w) + d.w) % d.w, x1 = (x0 + 1) % d.w, y1 = Math.min(d.h - 1, yf + 1);
  return ((d.data[yf * d.w + x0] * (1 - fx) + d.data[yf * d.w + x1] * fx) * (1 - fy) + (d.data[y1 * d.w + x0] * (1 - fx) + d.data[y1 * d.w + x1] * fx) * fy) / 255;
}

/** Paint as a layer of its own (ToolRelief.body): from the tool drawing's coverage BODY_R decal px
 * above (up), below (down), left and right of a point, a film whose rim stands slightly proud and
 * catches the light from above: the top edge brighter, the bottom edge darker, the rim a little
 * darker overall (ink gathers there). A factor on the paint's light; the shader does the same. */
export const BODY_R = 2;
/** The film's rim is a fixed size on the surface, so it shows less the farther away the surface is:
 * full up to this many metres, then falling off as 1 / distance (bodyFade). */
export const BODY_NEAR_M = 4;
export const bodyFade = (metres: number): number => Math.min(1, BODY_NEAR_M / Math.max(0.1, metres));
export function paintBody(up: number, down: number, left: number, right: number, body: number): number {
  const slope = down - up; // > 0: the film rises going down, so this face looks up (decal y runs down a wall)
  const edge = Math.min(1, Math.abs(down - up) + Math.abs(right - left));
  return 1 + body * (0.22 * slope - 0.07 * edge);
}


/**
 * Where a stroke stops at an object's outline (a ledge, an arch, a pole), its edge came from the
 * 2x2 nearest cells of the depth grid: it followed that grid, in pixel steps, and was cut far sharper
 * than the photo around it, which reads as pasted on. Now coverage is a smooth (gaussian) average of
 * the cells around, EDGE_SIGMA px wide, and the paint fades out between EDGE_LO and EDGE_HI of it:
 * the outline rounds off the grid's steps and is about as soft as the photo, in panorama px, so it
 * softens with the photo when zoomed in. ?edge=0 (remembered; ?edge=1 back): the old edge, to compare.
 */
const EDGE_KEY = 'paintaround-paint-edge';
const edgeFlag = typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('edge');
if (edgeFlag !== null) { try { if (edgeFlag === '0') localStorage.setItem(EDGE_KEY, '0'); else localStorage.removeItem(EDGE_KEY); } catch { /* private mode */ } }
export const SMOOTH_EDGE = (() => { try { return localStorage.getItem(EDGE_KEY) !== '0'; } catch { return true; } })();
export const EDGE_SIGMA = 0.9, EDGE_LO = 0.3, EDGE_HI = 0.7;

/**
 * Where a stroke stops at an outline, the photo decides its edge (photo-guided, as joint bilateral /
 * guided upsampling: Kopf et al. 2007, He et al. 2013): the depth grid is 2048 px round, the photo
 * twice that, and the grid's steps showed as notches. Along the edge each paint pixel compares its
 * colour in the full photo with the painted cells' and the other cells' around, and takes the side
 * it is like, as softly as the photo changes there. Where the photo can't tell the sides apart
 * (closer than PHOTO_EDGE_MIN), the smooth edge stays. ?pedge=0 (remembered; ?pedge=1 back) to compare.
 */
const PEDGE_KEY = 'paintaround-photo-edge';
const pedgeFlag = typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('pedge');
if (pedgeFlag !== null) { try { if (pedgeFlag === '0') localStorage.setItem(PEDGE_KEY, '0'); else localStorage.removeItem(PEDGE_KEY); } catch { /* private mode */ } }
export const PHOTO_EDGE = (() => { try { return localStorage.getItem(PEDGE_KEY) !== '0'; } catch { return true; } })();
export const PHOTO_EDGE_MIN = 24, PHOTO_EDGE_FULL = 50; // RGB distance between the sides: ignored .. trusted fully

/**
 * Far paint as soft as the photo. The camera blurs what it sees by about half a photo pixel; up
 * close a brush mark is far bigger than that, but on a wall 20 m away it's what decides how crisp
 * things look, and paint drawn at the screen's sharpness lay on top of the picture like a sticker.
 * The brush's drawing (its colour and its outline) is averaged over PHOTO_SOFT depth px, measured in
 * the panorama, from nothing at SOFT_NEAR_M to all of it at SOFT_FAR_M. ?soft=0 .. 2 to compare.
 */
export const SOFT_NEAR_M = 4, SOFT_FAR_M = 10;
const softFlag = typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('soft');
export const PHOTO_SOFT = 0.28 * (softFlag !== null && Number.isFinite(Number(softFlag)) ? Number(softFlag) : 1);
/** 0 near .. 1 far. */
export const farness = (metres: number): number => { const t = Math.max(0, Math.min(1, (metres - SOFT_NEAR_M) / (SOFT_FAR_M - SOFT_NEAR_M))); return t * t * (3 - 2 * t); };
/** Where the drawing is sampled: 16 points spread like a gaussian of sigma 1. */
export const SOFT_TAPS: [number, number][] = (() => {
  const N = 16, out = Array.from({ length: N }, (_, k) => { const r = Math.sqrt(-2 * Math.log(1 - (k + 0.5) / N)), a = k * 2.399963; return [r * Math.cos(a), r * Math.sin(a)] as [number, number]; });
  const m = [0, 1].map((c) => out.reduce((t, p) => t + p[c], 0) / N), v = Math.sqrt(out.reduce((t, p) => t + (p[0] - m[0]) ** 2 + (p[1] - m[1]) ** 2, 0) / N / 2);
  return out.map((p) => [(p[0] - m[0]) / v, (p[1] - m[1]) / v] as [number, number]);
})();
