import { DEPTH_VARIANT } from './depthVariant';
import type { PaintLight, Sheet } from './paintLight';
import type { LightJob, PlaceLight } from './paintLightWork';
import { lightPack, materials } from './placeFiles';
import { halfTable, SURFACE_H, SURFACE_W, type LightMap } from './lightMap';

export { SURFACE_H, SURFACE_W, type LightMap } from './lightMap';
export type { PaintLight } from './paintLight';

const cache = new Map<string, Promise<LightMap | null>>();

/** A place's surface map: one shared multiplier for live painting and finished strokes. The rest of its light
 * (paintLightFor) comes with it. `width`: its photo's. */
export function loadPaintSurface(imageId: string, width: number): Promise<LightMap | null> {
  let pending = cache.get(imageId);
  if (!pending) cache.set(imageId, pending = (async () => {
    const w = SMALL_DEVICE ? SURFACE_W : width, own = materials[imageId]?.surface;
    const rest: Omit<LightJob, 'packed'> = {
      w, h: w / 2, small: SMALL_DEVICE,
      files: new URL(`/deep-layers/${encodeURIComponent(imageId)}`, location.href).href,
      surfaces: [...(own ? [own] : []), 'surface.f32'],
      opaque: [`opaque-${OPAQUE_LIGHT}`, ...(DEPTH_VARIANT ? [`opaque-${DEPTH_VARIANT}`] : []), 'opaque'],
    };
    const job = (USUAL_LIGHT && !DEPTH_VARIANT ? lightPack(imageId) : Promise.resolve(null)).then((packed): LightJob => ({ packed, ...rest }));
    const found = await inWorker(job) ?? await import('./paintLightWork').then(async (work) => work.readPlaceLight(await job)).catch(() => null);
    if (found) lights.set(found.surface, found.light);
    return found?.surface ?? null;
  })());
  return pending;
}
/** (A worker of its own each time: what it used is only given back when it ends. It gets going while the file is still on its way.) */
function inWorker(job: Promise<LightJob>): Promise<PlaceLight | null> {
  return new Promise((resolve) => {
    const worker = new Worker(new URL('./paintLightWorker.ts', import.meta.url), { type: 'module' });
    const done = (found: PlaceLight | null) => { worker.terminate(); resolve(found); };
    worker.onmessage = (e: MessageEvent<PlaceLight | null>) => done(e.data);
    worker.onerror = () => done(null);
    void job.then((work) => worker.postMessage(work)); // (copied: a small file, and it's needed again if the worker can't start)
  });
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

/** A place's light for opaque paint (deep/paintLight), kept by its surface map. */
const lights = new WeakMap<LightMap, PaintLight>();
export const paintLightFor = (surface: LightMap): PaintLight | null => lights.get(surface) ?? null;
/** Phones and tablets: maps at half their size, and one thing after the other. All at once, at full size, they
 * came to hundreds of MB right as a place opened, next to the viewer and the paint, and the browser reloaded the page. */
export const SMALL_DEVICE = typeof matchMedia !== 'undefined' && matchMedia('(pointer: coarse)').matches;
/** Let go of a place's surface map (its paint light goes with it); it's read again if it's opened again. */
export function forgetPaintSurface(imageId: string): void {
  cache.delete(imageId);
}
/** Which light opaque paint is in: opaque-<name>.png, or opaque.png where a place doesn't have it. Usually
 * clay2, the light of a clay render of the photo as strong as the photo's own (bake_clay_strength.py).
 * ?light=<another name> to compare (?light=old: opaque.png), remembered; ?light=0 back to the usual. */
const LIGHT_KEY = 'paintaround-opaque-light';
const lightFlag = typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('light');
if (lightFlag !== null) { try { if (lightFlag === '0') localStorage.removeItem(LIGHT_KEY); else localStorage.setItem(LIGHT_KEY, lightFlag); } catch { /* private mode */ } }
const OPAQUE_LIGHT = (() => { try { return localStorage.getItem(LIGHT_KEY) ?? 'clay2'; } catch { return 'clay2'; } })();
/** (what a light.pack has in it) */
const USUAL_LIGHT = OPAQUE_LIGHT === 'clay2';

/** Paint's light in the light's own colour (PaintLight.tint) instead of the surface map's: s, linear RGB, in
 * place. Bilinear, as the GPU samples it. */
export function tintLight({ tint }: PaintLight, u: number, v: number, s: Float32Array | number[]): void {
  if (!tint) return;
  const mean = (s[0] + s[1] + s[2]) / 3;
  for (let c = 0; c < 3; c++) s[c] = mean * (1 + (sampleSheet(tint, u, v, 4, c) - 128) / 256);
}

/** A sheet at basic coords, bilinear (u wraps around the seam, v clamps), as the GPU's LINEAR filtering. */
function sampleSheet({ w, h, data }: Sheet, u: number, v: number, channels = 1, channel = 0): number {
  const x = u * w - 0.5, y = Math.min(h - 1, Math.max(0, v * h - 0.5));
  const xf = Math.floor(x), yf = Math.floor(y), fx = x - xf, fy = y - yf;
  const x0 = ((xf % w) + w) % w, x1 = (x0 + 1) % w, y1 = Math.min(h - 1, yf + 1);
  const at = (row: number, column: number) => data[(row * w + column) * channels + channel];
  return (at(yf, x0) * (1 - fx) + at(yf, x1) * fx) * (1 - fy) + (at(y1, x0) * (1 - fx) + at(y1, x1) * fx) * fy;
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

/** How much darker or lighter than its light the surface's own pattern makes this point (a factor on
 * the surface map): 1 where there's none. */
export const patternAt = ({ pattern }: PaintLight, u: number, v: number): number => (pattern ? Math.exp((sampleSheet(pattern, u, v) / 255 - 0.5) * 4) : 1);

/** Paint as a layer of its own: from the tool drawing's coverage BODY_R decal px
 * above (up), below (down), left and right of a point, a film whose rim stands slightly proud and
 * catches the light from above: the top edge brighter, the bottom edge darker, the rim a little
 * darker overall (ink gathers there). A factor on the paint's light; the shader does the same. */
export const BODY_R = 2;
/** The film's rim is a fixed size on the surface, so it shows less the farther away the surface is:
 * full up to this many metres, then falling off as 1 / distance (bodyFade). */
export const BODY_NEAR_M = 4;
export const bodyFade = (metres: number): number => Math.min(1, BODY_NEAR_M / Math.max(0.1, metres));
export function paintBody(up: number, down: number, left: number, right: number, body = 1): number {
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
