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
export function loadPaintSurface(imageId: string, photoUrl?: string): Promise<Float32Array | null> {
  let pending = cache.get(imageId);
  if (!pending) {
    const upgraded = materials[imageId]?.surface;
    pending = (async () => {
      let surface: Float32Array | null = null;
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
export interface ToolRelief { dry: number; pool: number; tooth: number; sheen: number }
const NONE: ToolRelief = { dry: 0, pool: 0, tooth: 0, sheen: 0 };
// sheen: how glossy the dried paint is (wax, graphite and marker ink shine a little; watercolour is matte)
export const TOOL_RELIEF: Record<string, ToolRelief> = {
  crayon: { dry: 0.95, pool: 0, tooth: 0.6, sheen: 0.35 },
  pencil: { dry: 0.75, pool: 0, tooth: 0.45, sheen: 0.4 },
  marker: { dry: 0.35, pool: 0, tooth: 0, sheen: 0.5 },
  fountainPen: { dry: 0.3, pool: 0, tooth: 0, sheen: 0.3 },
  watercolor: { dry: 0.1, pool: 0.35, tooth: 0, sheen: 0.1 },
};

/**
 * What the surface is (research/deep-brush/batch_materials.py, its order), and how paint behaves on it:
 *   porous  how much its grooves and grain show in the paint (stone 1; glass and metal are smooth: crisp)
 *   stick   how much paint stays at all (people walking by don't get painted)
 *   patchy  leaves: paint lands on the leaves, not the gaps between them
 *   mirror  how far to trust the reflection map here. Only shiny things: the lighting model's
 *           "residual" also takes in plain sunlight on plaster, which isn't a reflection at all
 */
export const SURFACES = ['other', 'stone', 'ground', 'glass', 'metal', 'plant', 'person', 'sky', 'water', 'fabric', 'wood', 'sign'] as const;
export interface Substrate { porous: number; stick: number; patchy: number; mirror: number }
export const SUBSTRATE: Substrate[] = [
  { porous: 1, stick: 1, patchy: 0, mirror: 0 }, // other: as stone
  { porous: 1, stick: 1, patchy: 0, mirror: 0 }, // stone, plaster, brick
  { porous: 1, stick: 1, patchy: 0, mirror: 0 }, // ground: paving, asphalt
  { porous: 0, stick: 1, patchy: 0, mirror: 1 }, // glass
  { porous: 0.15, stick: 1, patchy: 0, mirror: 1 }, // metal: cars, poles, railings
  { porous: 0.6, stick: 1, patchy: 1, mirror: 0 }, // plants
  { porous: 0, stick: 0, patchy: 0, mirror: 0 }, // people: paint goes behind them
  { porous: 0, stick: 1, patchy: 0, mirror: 0 }, // sky
  { porous: 0, stick: 1, patchy: 0, mirror: 1 }, // water
  { porous: 1.2, stick: 1, patchy: 0, mirror: 0 }, // fabric: awnings soak it up
  { porous: 0.7, stick: 1, patchy: 0, mirror: 0 }, // wood: doors, benches
  { porous: 0.2, stick: 1, patchy: 0, mirror: 0.5 }, // signs: painted, smooth
];
export function toolRelief(tool: string | undefined): ToolRelief {
  return PAINT_RELIEF ? TOOL_RELIEF[tool ?? 'marker'] ?? NONE : NONE;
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
export interface Relief { w: number; h: number; data: Uint8Array }
const reliefs = new WeakMap<Float32Array, Relief>();
const reliefJobs = new Map<string, Promise<Relief | null>>();
/** The relief for this place's surface map, once worked out (strokes before then go without). */
export const reliefFor = (surface: Float32Array): Relief | null => reliefs.get(surface) ?? null;
/** Work out a place's relief from its photo (once; ~half a second, the first time you paint there). */
export function loadRelief(imageId: string, photoUrl: string, surface: Float32Array): void {
  if (!PAINT_RELIEF || reliefs.has(surface) || reliefJobs.has(imageId)) return;
  const job = computeRelief(photoUrl, `/deep-layers/${imageId}/material.png`).then(r => { if (r) reliefs.set(surface, r); return r; }, () => null);
  reliefJobs.set(imageId, job);
}

const GROOVE_SCALE = 0.6, GRAIN_SCALE = 0.15, R = 3;
async function computeRelief(url: string, materialUrl: string): Promise<Relief | null> {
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
  const mat = await readMaterial(materialUrl);
  const data = new Uint8Array(n * 4);
  const stick = new Float32Array(n), person = new Uint8Array(n);
  let people = false;
  for (let y = 0, p = 0; y < h; y++) for (let x = 0; x < w; x++, p++) {
    let sub = SUBSTRATE[0], reflection = 0;
    if (mat) {
      const mx = Math.min(mat.w - 1, Math.floor(x * mat.w / w)), my = Math.min(mat.h - 1, Math.floor(y * mat.h / h));
      const q = (my * mat.w + mx) * 4;
      sub = SUBSTRATE[mat.px[q + 3]] ?? SUBSTRATE[0];
      reflection = mat.px[q + 2] / 255;
    }
    const groove = Math.min(1, Math.max(0, (closed[p] - L[p]) / GROOVE_SCALE)) * sub.porous;
    const grain = Math.min(1, Math.max(-1, (L[p] - blur[p]) / GRAIN_SCALE));
    const smooth = Math.min(1, sub.porous);
    // leaves: paint lands on the (lighter) leaves, not the gaps between them
    const patch = 1 - sub.patchy * (1 - Math.min(1, Math.max(0, (grain + 0.25) / 0.3)));
    stick[p] = sub.stick * patch;
    if (sub.stick < 1) { people = true; person[p] = 1; }
    data[p * 4] = Math.round(Math.min(1, groove) * 255);
    data[p * 4 + 1] = Math.round(128 + (smooth * grain + (1 - smooth)) * 127);
    data[p * 4 + 2] = Math.round(reflection * sub.mirror * 255);
  }
  if (people) snapToPhoto(stick, person, L, w, h);
  for (let p = 0; p < n; p++) data[p * 4 + 3] = Math.round(Math.min(1, Math.max(0, stick[p])) * 255);
  return { w, h, data };
}

/**
 * The people mask comes at half the photo's resolution, blocky: snap its edges to the photo with a
 * guided filter (He et al. 2010), so paint stops at a person's real outline. Only near people.
 */
function snapToPhoto(mask: Float32Array, person: Uint8Array, L: Float32Array, w: number, h: number): void {
  const T = 64, r = 6, eps = 0.002;
  for (let ty = 0; ty < h; ty += T) for (let tx = 0; tx < w; tx += T) {
    let any = false;
    for (let y = ty; y < Math.min(h, ty + T) && !any; y++) for (let x = tx; x < Math.min(w, tx + T); x++) if (person[y * w + x]) { any = true; break; }
    if (!any) continue;
    // the tile plus a margin: filter there, write back the tile
    const x0 = Math.max(0, tx - 2 * r), y0 = Math.max(0, ty - 2 * r), x1 = Math.min(w, tx + T + 2 * r), y1 = Math.min(h, ty + T + 2 * r);
    const bw = x1 - x0, bh = y1 - y0, m = bw * bh;
    const I = new Float32Array(m), P = new Float32Array(m);
    for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) { I[y * bw + x] = L[(y0 + y) * w + x0 + x] / 4; P[y * bw + x] = mask[(y0 + y) * w + x0 + x]; }
    const mean = (a: Float32Array) => boxMean(a, bw, bh, r);
    const mI = mean(I), mP = mean(P);
    const II = I.map((v) => v * v), IP = I.map((v, i) => v * P[i]);
    const mII = mean(II), mIP = mean(IP);
    const A = new Float32Array(m), B = new Float32Array(m);
    for (let i = 0; i < m; i++) { const varI = mII[i] - mI[i] * mI[i]; A[i] = (mIP[i] - mI[i] * mP[i]) / (varI + eps); B[i] = mP[i] - A[i] * mI[i]; }
    const mA = mean(A), mB = mean(B);
    for (let y = ty; y < Math.min(h, ty + T); y++) for (let x = tx; x < Math.min(w, tx + T); x++) {
      const i = (y - y0) * bw + (x - x0);
      // sharpened back: the filter finds where the edge is, it shouldn't leave it see-through
      const f = Math.min(1, Math.max(0, (mA[i] * I[i] + mB[i] - 0.3) / 0.4));
      mask[y * w + x] = f * f * (3 - 2 * f);
    }
  }
}

function boxMean(a: Float32Array, w: number, h: number, r: number): Float32Array {
  const t = new Float32Array(w * h), out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    let acc = 0, cnt = 0;
    for (let x = -r; x < w + r; x++) {
      if (x + r < w && x + r >= 0) { acc += a[y * w + x + r]; cnt++; }
      if (x - r - 1 >= 0 && x - r - 1 < w) { acc -= a[y * w + x - r - 1]; cnt--; }
      if (x >= 0 && x < w) t[y * w + x] = acc / cnt;
    }
  }
  for (let x = 0; x < w; x++) {
    let acc = 0, cnt = 0;
    for (let y = -r; y < h + r; y++) {
      if (y + r < h && y + r >= 0) { acc += t[(y + r) * w + x]; cnt++; }
      if (y - r - 1 >= 0 && y - r - 1 < h) { acc -= t[(y - r - 1) * w + x]; cnt--; }
      if (y >= 0 && y < h) out[y * w + x] = acc / cnt;
    }
  }
  return out;
}

/** The place's material.png (2048 x 1024 RGBA: roughness, metal, reflection, surface), unfiltered. */
async function readMaterial(url: string): Promise<{ w: number; h: number; px: Uint8Array } | null> {
  try {
    const r = await fetch(url);
    if (!r.ok || !(r.headers.get('content-type') ?? '').includes('png')) return null;
    // createImageBitmap without colour or alpha changes: the bytes are data, not a picture
    const bmp = await createImageBitmap(await r.blob(), { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
    const c = new OffscreenCanvas(bmp.width, bmp.height);
    const ctx = c.getContext('2d', { willReadFrequently: true })!;
    ctx.drawImage(bmp, 0, 0);
    const px = new Uint8Array(ctx.getImageData(0, 0, bmp.width, bmp.height).data.buffer);
    return { w: bmp.width, h: bmp.height, px };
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
  return { cover, k: (1 - t.pool * groove) * (1 - reflection), sheen: t.sheen * reflection * SHEEN_ALBEDO };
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
async function splitSurface(imageId: string, photoUrl: string, previous: Float32Array): Promise<Float32Array | null> {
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
    const out = new Float32Array(PIXELS * 3);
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
