import materialData from '../data/paint-materials.json';

const materials: Record<string, { surface: string }> = materialData;
const cache = new Map<string, Promise<Float32Array | null>>();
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

/** A paint surface is always interleaved linear RGB, SURFACE_W x SURFACE_H x 3.
 * Files may be grey float32 (one value per pixel, the older exports), RGB float32,
 * or RGB float16 (the batch-built materials, half the download); all become float32 RGB. */
async function readSurface(imageId: string, filename: string): Promise<Float32Array | null> {
  try {
    const response = await fetch(`/deep-layers/${encodeURIComponent(imageId)}/${filename}`);
    if (!response.ok) return null;
    const buffer = await response.arrayBuffer();
    let values: Float32Array;
    if (buffer.byteLength === PIXELS * 6) {
      const half = new Uint16Array(buffer), table = halfTable();
      values = new Float32Array(half.length);
      for (let i = 0; i < half.length; i++) values[i] = table[half[i]];
    } else if (buffer.byteLength === PIXELS * 4 || buffer.byteLength === PIXELS * 12) {
      values = new Float32Array(buffer);
    } else return null;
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
export function loadPaintSurface(imageId: string): Promise<Float32Array | null> {
  let pending = cache.get(imageId);
  if (!pending) {
    const upgraded = materials[imageId]?.surface;
    pending = (async () => {
      if (upgraded) {
        const surface = await readSurface(imageId, upgraded);
        if (surface) return surface;
        console.warn(`[deep] ${imageId}: refined paint material unavailable; using the previous surface map.`);
      }
      return readSurface(imageId, 'surface.f32');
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
export function sampleSurface(surface: Float32Array, u: number, v: number, out: Float32Array): Float32Array {
  const x = u * SURFACE_W - 0.5;
  const y = Math.min(SURFACE_H - 1, Math.max(0, v * SURFACE_H - 0.5));
  const xf = Math.floor(x), yf = Math.floor(y);
  const fx = x - xf, fy = y - yf;
  const x0 = ((xf % SURFACE_W) + SURFACE_W) % SURFACE_W, x1 = (x0 + 1) % SURFACE_W;
  const y0 = yf, y1 = Math.min(SURFACE_H - 1, yf + 1);
  const a = (y0 * SURFACE_W + x0) * 3, b = (y0 * SURFACE_W + x1) * 3;
  const c = (y1 * SURFACE_W + x0) * 3, d = (y1 * SURFACE_W + x1) * 3;
  const w00 = (1 - fx) * (1 - fy), w01 = fx * (1 - fy), w10 = (1 - fx) * fy, w11 = fx * fy;
  for (let k = 0; k < 3; k++) out[k] = surface[a + k] * w00 + surface[b + k] * w01 + surface[c + k] * w10 + surface[d + k] * w11;
  return out;
}

/**
 * Experiment (?relief=1, remembered; ?relief=0 to stop): paint sits in the wall. Real paint doesn't
 * reach into every groove: a crayon or a pencil only catches the raised parts of stone and paving,
 * a marker skips the deepest cracks, watercolour runs into them and dries darker there. Where the
 * grooves are comes from the surface map itself (its texture: each point against its surroundings).
 */
const RELIEF_KEY = 'paintaround-paint-relief';
const reliefFlag = typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('relief');
if (reliefFlag !== null) { try { if (reliefFlag === '0') localStorage.removeItem(RELIEF_KEY); else localStorage.setItem(RELIEF_KEY, '1'); } catch { /* private mode */ } }
export const PAINT_RELIEF = (() => { try { return localStorage.getItem(RELIEF_KEY) === '1'; } catch { return false; } })();

/** How each tool meets the surface: `dry` skips grooves and cracks, `pool` collects (darker) in them,
 * `tooth` is a dry medium that, lifting off at a stroke's edge, only catches the raised grain. */
export interface ToolRelief { dry: number; pool: number; tooth: number }
const NONE: ToolRelief = { dry: 0, pool: 0, tooth: 0 };
export const TOOL_RELIEF: Record<string, ToolRelief> = {
  crayon: { dry: 0.95, pool: 0, tooth: 0.6 },
  pencil: { dry: 0.75, pool: 0, tooth: 0.45 },
  marker: { dry: 0.35, pool: 0, tooth: 0 },
  fountainPen: { dry: 0.3, pool: 0, tooth: 0 },
  watercolor: { dry: 0.1, pool: 0.35, tooth: 0 },
};
export function toolRelief(tool: string | undefined): ToolRelief {
  return PAINT_RELIEF ? TOOL_RELIEF[tool ?? 'marker'] ?? NONE : NONE;
}

/**
 * The surface's relief, at the photo's own resolution: per pixel two bytes, groove (0..255: how deep a
 * thin dark line it sits in, darker than the stone on both sides: a black top-hat, which ignores the
 * edge of a shadow) and grain (128 +/- 127: brighter or darker than right around it).
 */
export interface Relief { w: number; h: number; data: Uint8Array }
const reliefs = new WeakMap<Float32Array, Relief>();
const reliefJobs = new Map<string, Promise<Relief | null>>();
/** The relief for this place's surface map, once worked out (strokes before then go without). */
export const reliefFor = (surface: Float32Array): Relief | null => reliefs.get(surface) ?? null;
/** Work out a place's relief from its photo (once; ~half a second, the first time you paint there). */
export function loadRelief(imageId: string, photoUrl: string, surface: Float32Array): void {
  if (!PAINT_RELIEF || reliefs.has(surface) || reliefJobs.has(imageId)) return;
  const job = computeRelief(photoUrl).then(r => { if (r) reliefs.set(surface, r); return r; }, () => null);
  reliefJobs.set(imageId, job);
}

const GROOVE_SCALE = 0.6, GRAIN_SCALE = 0.15, R = 3;
async function computeRelief(url: string): Promise<Relief | null> {
  const img = new Image();
  img.src = url;
  await img.decode();
  const w = img.naturalWidth, h = img.naturalHeight, n = w * h;
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const ctx = c.getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(img, 0, 0);
  const px = ctx.getImageData(0, 0, w, h).data;
  const lut = Float32Array.from({ length: 256 }, (_, i) => { const v = i / 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; });
  const L = new Float32Array(n);
  for (let p = 0; p < n; p++) L[p] = Math.log(Math.max(1e-3, 0.2126 * lut[px[p * 4]] + 0.7152 * lut[px[p * 4 + 1]] + 0.0722 * lut[px[p * 4 + 2]]));
  // closing (max then min over a 7x7 square, separable; wraps around in x)
  const pass = (src: Float32Array, horizontal: boolean, max: boolean): Float32Array => {
    const out = new Float32Array(n);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let m = src[y * w + x];
      for (let k = -R; k <= R; k++) {
        const v = horizontal ? src[y * w + ((x + k + w) % w)] : src[Math.min(h - 1, Math.max(0, y + k)) * w + x];
        if (max ? v > m : v < m) m = v;
      }
      out[y * w + x] = m;
    }
    return out;
  };
  const closed = pass(pass(pass(pass(L, true, true), false, true), true, false), false, false);
  // a small blur (three 3x3 box passes, about a 1.4 px gaussian) for the grain
  const box = (src: Float32Array): Float32Array => {
    const t = new Float32Array(n), out = new Float32Array(n);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) t[y * w + x] = (src[y * w + ((x - 1 + w) % w)] + src[y * w + x] + src[y * w + ((x + 1) % w)]) / 3;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) out[y * w + x] = (t[Math.max(0, y - 1) * w + x] + t[y * w + x] + t[Math.min(h - 1, y + 1) * w + x]) / 3;
    return out;
  };
  const blur = box(box(box(L)));
  const data = new Uint8Array(n * 2);
  for (let p = 0; p < n; p++) {
    data[p * 2] = Math.round(Math.min(1, Math.max(0, (closed[p] - L[p]) / GROOVE_SCALE)) * 255);
    data[p * 2 + 1] = Math.round(128 + Math.min(1, Math.max(-1, (L[p] - blur[p]) / GRAIN_SCALE)) * 127);
  }
  return { w, h, data };
}

/** Bilinear sample of the relief (the GPU's LINEAR filtering): groove 0..1, grain -1..1. */
export function sampleRelief(r: Relief, u: number, v: number, out: Float32Array): Float32Array {
  const x = u * r.w - 0.5, y = Math.min(r.h - 1, Math.max(0, v * r.h - 0.5));
  const xf = Math.floor(x), yf = Math.floor(y), fx = x - xf, fy = y - yf;
  const x0 = ((xf % r.w) + r.w) % r.w, x1 = (x0 + 1) % r.w, y1 = Math.min(r.h - 1, yf + 1);
  const a = (yf * r.w + x0) * 2, b = (yf * r.w + x1) * 2, c = (y1 * r.w + x0) * 2, d = (y1 * r.w + x1) * 2;
  const w00 = (1 - fx) * (1 - fy), w01 = fx * (1 - fy), w10 = (1 - fx) * fy, w11 = fx * fy;
  out[0] = (r.data[a] * w00 + r.data[b] * w01 + r.data[c] * w10 + r.data[d] * w11) / 255;
  out[1] = ((r.data[a + 1] * w00 + r.data[b + 1] * w01 + r.data[c + 1] * w10 + r.data[d + 1] * w11) / 255 * 255 - 128) / 127;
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
export function paintMeetsSurface(groove: number, grain: number, alpha: number, t: ToolRelief): { cover: number; k: number } {
  let cover = Math.min(1, Math.max(0, 1 - t.dry * groove ** 0.8 * (1.4 - 0.6 * alpha)));
  if (t.tooth) {
    const height = 0.5 + 0.35 * grain, thresh = (1 - Math.min(1, alpha * 1.4)) ** 1.5 * t.tooth;
    cover *= Math.min(1, Math.max(0, (height - thresh + 0.08) / 0.16));
  }
  return { cover, k: 1 - t.pool * groove };
}
