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

/** How much each tool skips the grooves (0: fills them), and how much it pools in them (darker). */
export const TOOL_RELIEF: Record<string, { dry: number; pool: number }> = {
  crayon: { dry: 0.95, pool: 0 },
  pencil: { dry: 0.75, pool: 0 },
  marker: { dry: 0.35, pool: 0 },
  fountainPen: { dry: 0.3, pool: 0 },
  watercolor: { dry: 0.1, pool: 0.35 },
};
export function toolRelief(tool: string | undefined): { dry: number; pool: number } {
  return PAINT_RELIEF ? TOOL_RELIEF[tool ?? 'marker'] ?? { dry: 0, pool: 0 } : { dry: 0, pool: 0 };
}

/** Each point's brightness against the average around it (below 1: a groove, a crack, a joint). */
const reliefs = new WeakMap<Float32Array, Float32Array>();
const RELIEF_R = 4;
export function reliefOf(surface: Float32Array): Float32Array {
  let rel = reliefs.get(surface);
  if (rel) return rel;
  const W = SURFACE_W, H = SURFACE_H, L = new Float32Array(W * H);
  for (let p = 0; p < W * H; p++) L[p] = (surface[p * 3] + surface[p * 3 + 1] + surface[p * 3 + 2]) / 3;
  // box blur: rows (wrapping), then columns (clamped)
  const tmp = new Float32Array(W * H), n = 2 * RELIEF_R + 1;
  for (let y = 0; y < H; y++) {
    let acc = 0;
    for (let k = -RELIEF_R; k <= RELIEF_R; k++) acc += L[y * W + ((k + W) % W)];
    for (let x = 0; x < W; x++) {
      tmp[y * W + x] = acc / n;
      acc += L[y * W + ((x + RELIEF_R + 1) % W)] - L[y * W + ((x - RELIEF_R + W) % W)];
    }
  }
  rel = new Float32Array(W * H);
  for (let x = 0; x < W; x++) {
    let acc = 0;
    for (let k = -RELIEF_R; k <= RELIEF_R; k++) acc += tmp[Math.min(H - 1, Math.max(0, k)) * W + x];
    for (let y = 0; y < H; y++) {
      rel[y * W + x] = Math.min(2, L[y * W + x] / Math.max(1e-4, acc / n));
      acc += tmp[Math.min(H - 1, y + RELIEF_R + 1) * W + x] - tmp[Math.max(0, y - RELIEF_R) * W + x];
    }
  }
  reliefs.set(surface, rel);
  return rel;
}

/** Bilinear sample of the relief map (as sampleSurface; the GPU's LINEAR filtering). */
export function sampleRelief(rel: Float32Array, u: number, v: number): number {
  const x = u * SURFACE_W - 0.5;
  const y = Math.min(SURFACE_H - 1, Math.max(0, v * SURFACE_H - 0.5));
  const xf = Math.floor(x), yf = Math.floor(y);
  const fx = x - xf, fy = y - yf;
  const x0 = ((xf % SURFACE_W) + SURFACE_W) % SURFACE_W, x1 = (x0 + 1) % SURFACE_W;
  const y0 = yf, y1 = Math.min(SURFACE_H - 1, yf + 1);
  return rel[y0 * SURFACE_W + x0] * (1 - fx) * (1 - fy) + rel[y0 * SURFACE_W + x1] * fx * (1 - fy)
    + rel[y1 * SURFACE_W + x0] * (1 - fx) * fy + rel[y1 * SURFACE_W + x1] * fx * fy;
}

/** How deep a groove this is, 0 (flat or raised) to 1. The GPU does the same (see the deep shader). */
export const grooveOf = (relief: number): number => Math.min(1, Math.max(0, (1 - relief) * 4));
/** How much of the paint stays here: thin paint (the stroke's soft edge) skips grooves more. */
export const reliefCoverage = (groove: number, alpha: number, dry: number): number =>
  Math.min(1, Math.max(0, 1 - dry * groove ** 0.8 * (1.4 - 0.6 * alpha)));
