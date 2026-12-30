/**
 * Surface decals: make any drawing tool paint *on* the 3D surface of the panorama.
 *
 * When a stroke starts we look up the surface under the cursor in the precomputed depth map, fit
 * its orientation (normal), and build a tangent plane through that point. Each stroke gets a
 * "decal canvas" that represents that plane: one decal pixel is a fixed real-world size on the
 * surface. Tools draw into the decal canvas with their normal code — we only hand them
 * projector/unprojector functions for decal space instead of screen space.
 *
 * The decal is then mapped back onto the panorama in perspective (decal pixel -> point on plane ->
 * view ray -> basic coords), so strokes foreshorten on walls/ground, and marker drips run *down*
 * the wall. Decal pixels where the plane doesn't match the real depth (past a wall's edge, onto a
 * car in front) are masked out so strokes stay on the surface they started on. Finally the
 * panorama's surface map (shadows + texture) is multiplied in.
 *
 * Coordinates: basic (u,v) in [0,1]^2 = equirect image coords. 3D frame: y up,
 * lon = u*2π - π (0 = image centre = +z), lat = π/2 - v*π.
 */

import { forgetPaintSurface, loadPaintSurface, loadRelief, sampleSurface, paintReflectance, SMALL_DEVICE, type LightMap } from './paintSurface';
import { PANORAMA_BY_ID } from '../pool/catalog';
import { DEPTH_VARIANT } from './depthVariant';
import { logReal, metresPerUnit, roughSurfaces, type Ruler } from './surfaces';
import type { FoundSurfaces, SurfaceWork } from './surfacesWorker';
import { readPlaceFile, sendForPlaceFiles } from './placeFiles';

const W = 2048;
const H = 1024;
const TWO_PI = Math.PI * 2;

export type DeepData = {
  dist: Float32Array;
  /** Original depth for cursor silhouettes when there is no reviewed object map. */
  cursorDepth?: Float32Array;
  surface: LightMap;
  /** smoothed unit normals (camera-facing), half resolution NW x NH x 3 — computed on load */
  normals: Float32Array;
  /** surface directions for unfolding a stroke's sheet (sheetNormals); absent: `normals` */
  sheetNormals?: Float32Array;
  /** where surfaces end (depthSteps) */
  steps?: Uint8Array;
  /** depth units -> metres */
  metres?: number;
  /** how far things really are (groundRuler) */
  ruler?: Ruler;
  /** the same place with its depth as it is (this one has leaves and railings smoothed), for strokes
   * that don't start on those (`busy`): see paintDepth */
  detailed?: DeepData;
  busy?: Uint8Array;
  objects?: Uint8Array;
  /** the photo at full size, RGB bytes: where a stroke stops at an outline, its edge follows this (photoEdge) */
  photo?: { w: number; h: number; rgb: Uint8Array };
};
const NW = W / 2;
const NH = H / 2;

/** Places whose data is kept, so going back to one is quick (100 MB and more each): a phone only keeps the one on show. */
const KEEP = SMALL_DEVICE ? 1 : 3;
const cache = new Map<string, Loading>();

/**
 * A place's surfaces, worked out off the page's thread (a second or so for the proper ones here,
 * several on a phone). In a worker of its own each time: what it used is only given back when it ends.
 */
function surfacesOf(work: SurfaceWork, first?: (found: FoundSurfaces) => void): Promise<FoundSurfaces> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./surfacesWorker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = (e: MessageEvent<FoundSurfaces>) => { if (e.data.more) return first?.(e.data); worker.terminate(); resolve(e.data); };
    worker.onerror = (e) => { worker.terminate(); reject(new Error(e.message || 'the worker failed')); };
    worker.postMessage(work); // (copied, not handed over: the page has the depth still if the worker can't start)
  });
}

/** A place's 3D data: `soon` to open with, `even` a moment later, `full` with its surfaces worked out properly
 * (as the one before if that fails). `relief`: how its paint is raised is worked out, or can't be. */
type Loading = { soon: Promise<DeepData | null>; even: Promise<DeepData | null>; full: Promise<DeepData | null>; relief: Promise<unknown> };
/** A stroke that has to wait for the 3D data waits for its relief too, but no longer than this after the rest is in. */
const WAIT_FOR_RELIEF_MS = 2500;

/**
 * Load depth + surface maps for a panorama (null if none precomputed). Cached per id. Ready to draw
 * with about as soon as it's read; `better` gets the same place with better surfaces, up to twice.
 */
export function loadDeepData(imageId: string, better?: (data: DeepData) => void): Promise<DeepData | null> {
  let place = cache.get(imageId);
  if (!place) {
    cache.set(imageId, place = load(imageId));
    for (const old of cache.keys()) {
      if (cache.size <= KEEP) break;
      cache.delete(old);
      forgetPaintSurface(old);
    }
  }
  const { soon, even, full } = place;
  if (better) {
    let done = false;
    const use = (data: DeepData | null, rough: DeepData | null) => { if (data && data !== rough) better(data); };
    void Promise.all([soon, even]).then(([rough, data]) => { if (!done) use(data, rough); });
    void Promise.all([soon, even, full]).then(([rough, evened, data]) => { done = true; if (data !== evened) use(data, rough); });
  }
  return soon;
}

/** A place's strokes would come out as well as they're going to right after it opens: even surfaces, raised paint. */
export async function readyToPaint(imageId: string): Promise<void> {
  const place = cache.get(imageId);
  if (await place?.even) await Promise.race([place!.relief, new Promise((r) => setTimeout(r, WAIT_FOR_RELIEF_MS))]);
}

function load(imageId: string): Loading {
  sendForPlaceFiles(imageId);
  const get = (name: string) =>
    readPlaceFile(`/deep-layers/${imageId}/${name}.f32`)
      .then((b) => (b && b.byteLength === W * H * 4 ? new Float32Array(b) : null));
  const photo = PANORAMA_BY_ID.get(imageId)?.imageUrl;
  const depth = DEPTH_VARIANT ? get(`distance-${DEPTH_VARIANT}`).then((d) => d ?? get('distance')) : get('distance');
  const read = Promise.all([depth, loadPaintSurface(imageId, photo)]);
  // the rough surfaces, and evened out a moment later (null: not, or it failed)
  let evened: Promise<FoundSurfaces | null> = Promise.resolve(null);
  const quick = depth.then((dist) => dist && new Promise<FoundSurfaces>((resolve) => {
    let got = false;
    const first = (rough: FoundSurfaces) => { got = true; resolve(rough); }, failed = () => { if (!got) resolve(roughSurfaces(dist)); return null; };
    if (SMOOTH_SHEET) evened = surfacesOf({ dist, even: true }, first).catch(failed);
    else surfacesOf({ dist }).then(first, failed);
  }));

  const soon = Promise.all([read, quick]).then(([[, surface], rough]): DeepData | null =>
    rough && surface && { dist: rough.dist, surface, normals: rough.normals, metres: metresPerUnit(rough.dist), ruler: rough.ruler });
  const even = soon.then(async (rough) => { const s = rough && await evened; return s ? { ...rough, normals: s.normals, sheetNormals: s.sheetNormals, steps: s.steps } : rough; });
  let reliefKnown: (relief: unknown) => void = () => {};
  const relief = new Promise((r) => { reliefKnown = r; });
  const properly = async (): Promise<DeepData | null> => {
    // (a phone does one after the other: each needs a lot of memory for a moment)
    const rough = await (SMALL_DEVICE ? even : soon), [dist, surface] = await read;
    if (!rough || !dist || !surface) return null;
    const left = () => cache.get(imageId) !== loading;
    if (left()) return rough;
    // paint sitting in the wall: its relief, from the photo, worked out once. A phone does it first and
    // the surfaces after: each needs a lot of memory for a moment, and what one used isn't back at once
    const relief = photo ? loadRelief(imageId, photo, surface)?.catch(() => null) : null;
    reliefKnown(relief);
    if (SMALL_DEVICE) await Promise.race([relief, new Promise((done) => setTimeout(done, 5000))]);
    if (left()) return rough;
    const proper = { photo: photo ? new URL(photo, location.href).href : null, width: SMALL_DEVICE ? W : 0, snap: SNAP, rules: { clean: CLEAN_OBJECTS, sheet: SMOOTH_SHEET } };
    const found = await surfacesOf({ dist, proper }), metres = metresPerUnit(found.dist);
    console.info(`[deep] ${imageId}: surfaces worked out in ${found.ms} ms (${found.snapped} depth px snapped to the photo's edges)`);
    const detailed: DeepData | undefined = found.detailed && { dist: found.original!, surface, ...found.detailed, metres, ruler: found.ruler, photo: found.photo };
    return { dist: found.dist, cursorDepth: found.original, surface, normals: found.normals, sheetNormals: found.sheetNormals, steps: found.steps, metres, ruler: found.ruler, detailed, busy: found.busy, photo: found.photo };
  };
  const loading: Loading = { soon, even, full: even, relief };
  loading.full = properly().catch((e: unknown) => { console.warn(`[deep] ${imageId}: only rough surfaces:`, e); return even; });
  void loading.full.then(() => { reliefKnown(null); loading.soon = loading.even = loading.full; }); // (the rough ones aren't needed again)
  return loading;
}

/** The depth a stroke starting here paints on (see DeepData.detailed). */
export function paintDepth(data: DeepData, u: number, v: number): DeepData {
  const p = pixelIndex(u, v);
  return data.detailed && !data.busy?.[p] && data.detailed.dist[p] > 0 ? data.detailed : data;
}

/** Depth edges snapped to the photo (edgeSnap); ?snap=0 to compare without. */
const SNAP = typeof location === 'undefined' || new URLSearchParams(location.search).get('snap') !== '0';

type V3 = [number, number, number];
const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a: V3): V3 => {
  const l = Math.hypot(a[0], a[1], a[2]) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};

export function dirFromBasic(u: number, v: number): V3 {
  const lon = u * TWO_PI - Math.PI;
  const lat = Math.PI / 2 - v * Math.PI;
  const c = Math.cos(lat);
  return [c * Math.sin(lon), Math.sin(lat), c * Math.cos(lon)];
}
export function basicFromDir(d: V3): [number, number] {
  const r = Math.hypot(d[0], d[1], d[2]) || 1;
  const lon = Math.atan2(d[0], d[2]);
  const lat = Math.asin(Math.max(-1, Math.min(1, d[1] / r)));
  return [(lon + Math.PI) / TWO_PI, (Math.PI / 2 - lat) / Math.PI];
}

function pixelIndex(u: number, v: number) {
  const x = ((Math.floor((u - Math.floor(u)) * W) % W) + W) % W;
  const y = Math.min(H - 1, Math.max(0, Math.floor(v * H)));
  return y * W + x;
}

export function objectLabelAt(data: DeepData, u: number, v: number): number {
  return data.objects?.[pixelIndex(u, v)] ?? 0;
}

export function surfaceDepthAt(data: DeepData, u: number, v: number): number {
  return data.dist[pixelIndex(u, v)];
}

/** Depth interpolated between pixels, right across edges (an edge is then a line, not a staircase).
 * `sky`: what the sky (0) counts as. */
export function blendedDepthAt(data: DeepData, u: number, v: number, sky: number): number {
  const x = (u - Math.floor(u)) * W - 0.5, y = Math.min(H - 1.001, Math.max(0, v * H - 0.5));
  const j0 = Math.floor(x), i0 = Math.floor(y), fx = x - j0, fy = y - i0, i1 = i0 + 1;
  const ja = (j0 + W) % W, jb = (j0 + 1) % W, D = data.dist;
  const at = (k: number) => (D[k] > 0 ? D[k] : sky);
  return (at(i0 * W + ja) * (1 - fx) + at(i0 * W + jb) * fx) * (1 - fy) + (at(i1 * W + ja) * (1 - fx) + at(i1 * W + jb) * fx) * fy;
}

/** Estimate the cursor's normal from the visible surface on its side of a depth or mask edge. */
export function cursorSurfaceNormal(data: DeepData, u: number, v: number): V3 | undefined {
  const objects = data.objects;
  const origin = pixelIndex(u, v);
  const id = objects?.[origin];
  const row = Math.floor(origin / W), col = origin % W;
  const depth = data.dist[origin];
  if (!(depth > 0) || row < 10 || row >= H - 10) return;
  const index = (x: number, y: number) => (row + y) * W + ((col + x + W) % W);
  const onSurface = (p: number) => {
    const d = data.dist[p];
    return objects?.[p] === id && d > 0 && Math.max(depth, d) / Math.min(depth, d) <= 1.12;
  };
  const edgeOffsets = [-10, -5, 0, 5, 10];
  if (!edgeOffsets.some(y => edgeOffsets.some(x => !onSurface(index(x, y))))) return;

  const point = (dx: number, dy: number): V3 | undefined => {
    const p = index(dx, dy);
    if (!onSurface(p)) return;
    const d = data.dist[p];
    const ray = dirFromBasic((col + dx + 0.5) / W, (row + dy + 0.5) / H);
    return [ray[0] * d, ray[1] * d, ray[2] * d];
  };
  const center = point(0, 0);
  if (!center) return;
  const axis = (dx: number, dy: number): V3 | undefined => {
    const before = point(-dx, -dy), after = point(dx, dy);
    if (before && after) return sub(after, before);
    // Use two samples on the open side where possible. The depth right at the mask
    // boundary can still include a little of the object from the depth model.
    if (before) {
      const farther = point(-2 * dx, -2 * dy);
      return farther ? sub(before, farther) : sub(center, before);
    }
    if (after) {
      const farther = point(2 * dx, 2 * dy);
      return farther ? sub(farther, after) : sub(after, center);
    }
  };
  const horizontal = axis(5, 0) ?? axis(3, 0) ?? axis(1, 0);
  const vertical = axis(0, 5) ?? axis(0, 3) ?? axis(0, 1);
  if (!horizontal || !vertical) return;
  const normal = cross(horizontal, vertical);
  if (Math.hypot(...normal) < 1e-8) return;
  return norm(dot(normal, dirFromBasic(u, v)) > 0 ? [-normal[0], -normal[1], -normal[2]] : normal);
}

export const STROKE_DEPTH_JUMP = 1.18;

function interruptsSurface(data: DeepData, from: [number, number], hit: [number, number]): boolean {
  const nearest = surfaceDepthAt(data, ...hit);
  const previous = surfaceDepthAt(data, ...from);
  if (!(nearest > 0 && nearest * STROKE_DEPTH_JUMP < previous)) return false;

  // A sloping floor gets closer while remaining the same surface. Compare
  // the hit to that surface's predicted depth along the new ray as well.
  const normal = cursorSurfaceNormal(data, ...from);
  const decal = SurfaceDecal.create(data, ...from, 1, undefined, false, normal);
  const expected = decal?.pointOnPlane(...hit, decal.basis.nSurf);
  return !expected || nearest * STROKE_DEPTH_JUMP < Math.hypot(...expected);
}

/** Standing on the ground: this much nearer than the ground's plane, facing another way. */
const FRONT = 0.018, FACING = 0.6;
/** Standing before a wall: at least this far (m) off it, where it begins and where it ends. */
const OFF_WALL_M = 0.35;
/** The widest (m) it may be before the surface is seen again: a pole, a trunk or a person, not a wall. */
const STAND_M = 0.9;
/**
 * Something standing in front of the stroke's surface, however little nearer it is there: a bollard's
 * foot is only a few % nearer than the ground behind it, so paint used to climb it. The surface must
 * be flat where the stroke comes from and go on past the thing, in the stroke's direction. A kerb, a
 * window frame, a pilaster or a half column belongs to its surface: paint goes over it.
 */
/** (Returns how many px it goes on for, 0: nothing there.) */
function standsInFront(data: DeepData, from: [number, number], hit: [number, number]): number {
  if (!data.steps) return 0;
  let dx = hit[0] - from[0], dy = (hit[1] - from[1]) * H;
  dx = (dx - Math.round(dx)) * W;
  const len = Math.hypot(dx, dy), near = surfaceDepthAt(data, ...hit);
  if (len < 0.2 || !(near > 0)) return 0;
  dx /= len; dy /= len;
  const N = data.normals, at = (u: number, v: number): V3 => { const k = normalIndex(u, v); return [N[k], N[k + 1], N[k + 2]]; };
  // the surface a little before the stroke's last point on it (right at an edge the depth is blurred)
  const back = (k: number): [number, number] => [from[0] - (dx * k) / W, from[1] - (dy * k) / H];
  const ref = back(6);
  if (ref[1] <= 0 || ref[1] >= 1) return 0;
  const n = at(...ref), level = surfaceDepthAt(data, ...ref) * dot(n, dirFromBasic(...ref));
  /** How far away the surface's plane is along a ray (0: never). */
  const plane = (d: V3) => { const den = dot(n, d); return den < -0.05 ? level / den : 0; };
  const on = (u: number, v: number, tol: number) => {
    if (v <= 0 || v >= 1) return false;
    const d = surfaceDepthAt(data, u, v), t = plane(dirFromBasic(u, v));
    return d > 0 && t > 0 && Math.abs(d - t) / t < tol && dot(n, at(u, v)) > 0.8;
  };
  // (drawn along an object's outline, the way back may lie on what's behind it)
  const here = plane(dirFromBasic(...from));
  if (!here || Math.abs(surfaceDepthAt(data, ...from) - here) / here > 0.05 || !on(...back(12), 0.03)) return 0;
  const expected = plane(dirFromBasic(...hit)), metres = data.metres ?? 1;
  // the ground: faces up, and well below us (a car's roof isn't)
  const ground = n[1] > 0.8 && surfaceDepthAt(data, ...ref) * dirFromBasic(...ref)[1] * metres < -1;
  if (!expected || near > expected * (1 - FRONT)) return 0;
  if (ground ? dot(n, at(...hit)) > FACING : (expected - near) * metres < OFF_WALL_M) return 0;
  // the surface goes on past it
  const reach = Math.min(200, (STAND_M / (near * metres) / Math.max(0.2, Math.sin(hit[1] * Math.PI))) * (W / TWO_PI));
  const gaps = [expected - near];
  let most = gaps[0];
  for (let k = 1; len + k <= reach; k++) {
    const u = hit[0] + (dx * k) / W, v = hit[1] + (dy * k) / H;
    // (a ledge that stands 4% off a far wall isn't the wall again)
    if (on(u, v, Math.min(0.05, Math.max(0.012, (0.4 * most) / expected)))) return ground || Math.max(...gaps.slice(-14)) * metres >= OFF_WALL_M ? k : 0;
    gaps.push(plane(dirFromBasic(u, v)) - surfaceDepthAt(data, u, v));
    most = Math.max(most, gaps[gaps.length - 1]);
  }
  return 0;
}

/**
 * Is the stroke coming back to a surface it was on (`been`: points of it so far)? Drawn across a row of
 * arches it runs from the wall into an opening, and seen from in there the next pier stands in front:
 * the line went missing on every other bit of the wall it was started on. `hit` is on the wall's plane,
 * or on a side that leads up to it without a break (the inside of an arch).
 */
function comesBack(data: DeepData, from: [number, number], hit: [number, number], been: [number, number][]): boolean {
  let dx = hit[0] - from[0], dy = (hit[1] - from[1]) * H;
  dx = (dx - Math.round(dx)) * W;
  const len = Math.hypot(dx, dy) || 1, N = data.sheetNormals ?? data.normals;
  dx /= len; dy /= len;
  for (let b = been.length - 1; b >= 0; b--) {
    const k0 = normalIndex(...been[b]), n: V3 = [N[k0], N[k0 + 1], N[k0 + 2]];
    const level = surfaceDepthAt(data, ...been[b]) * dot(n, dirFromBasic(...been[b])), away = dot(n, dirFromBasic(...from));
    if (away < -0.05 && surfaceDepthAt(data, ...from) < (level / away) * 1.04) continue; // it never left this one
    for (let k = 0, last = 0; k <= 60; k++) {
      const u = hit[0] + (dx * k) / W, v = hit[1] + (dy * k) / H;
      if (v <= 0 || v >= 1) break;
      const ray = dirFromBasic(u, v), den = dot(n, ray), d = surfaceDepthAt(data, u, v), t = den < -0.05 ? level / den : 0;
      if (!(t > 0) || !(d > 0) || d < t * 0.97 || (last && Math.abs(d - last) > 0.06 * Math.min(d, last))) break;
      const q = normalIndex(u, v);
      if (d < t * 1.03 && n[0] * N[q] + n[1] * N[q + 1] + n[2] * N[q + 2] > 0.6) return true;
      last = d;
    }
  }
  return false;
}

/**
 * Still the thing the stroke went behind (`way.behind`)? Going behind takes a clear case; from there on
 * it's the same thing until its outline, until the path is back on the surface (in front of a bollard's
 * foot), or for as far as it was found to go on. A lamp post was only half in the way.
 */
function stillBehind(data: DeepData, from: [number, number], way: Way, hit: [number, number]): boolean {
  const behind = way.behind!.at;
  let du = hit[0] - behind[0];
  du -= Math.round(du);
  const dv = hit[1] - behind[1], px = Math.hypot(du * W, dv * H), n = Math.ceil(px);
  if (px > way.behind!.left) return false;
  let d = surfaceDepthAt(data, ...behind);
  for (let k = 1; k <= n; k++) {
    const next = surfaceDepthAt(data, behind[0] + (du * k) / n, behind[1] + (dv * k) / n);
    if (!(next > 0) || Math.abs(next - d) > 0.04 * Math.min(next, d)) return false;
    d = next;
  }
  const N = data.normals, k = normalIndex(...from), q = normalIndex(...hit), den = dot([N[k], N[k + 1], N[k + 2]], dirFromBasic(...hit));
  const t = den < -0.05 ? (surfaceDepthAt(data, ...from) * dot([N[k], N[k + 1], N[k + 2]], dirFromBasic(...from))) / den : 0;
  return !(t > 0 && Math.abs(d - t) < 0.02 * t && N[k] * N[q] + N[k + 1] * N[q + 1] + N[k + 2] * N[q + 2] > 0.8);
}

/** What a stroke knows about its way so far: the walls it was on (a point every few px, see comesBack),
 * and what it's behind: the last point of it under the pointer, and how many px it may go on (see stillBehind). */
export type Way = { been: [number, number][]; behind: { at: [number, number]; left: number } | null };

/** The stroke is behind something at `hit`. */
export function noteBehind(data: DeepData, way: Way, from: [number, number], hit: [number, number]): void {
  const last = way.behind, px = last ? Math.hypot((hit[0] - last.at[0] - Math.round(hit[0] - last.at[0])) * W, (hit[1] - last.at[1]) * H) : 0;
  way.behind = { at: hit, left: last ? last.left - px : standsInFront(data, from, hit) * 1.25 + 2 };
}

/** The stroke is at `b`: note the wall it's on, if it is one (upright and as wide as it's high: not a kerb, a twig or the ground). */
export function noteWay(data: DeepData, way: Way, b: [number, number]): void {
  way.behind = null;
  const last = way.been[way.been.length - 1];
  if (last && Math.hypot((b[0] - last[0] - Math.round(b[0] - last[0])) * W, (b[1] - last[1]) * H) < 8) return;
  const N = data.sheetNormals ?? data.normals, k = normalIndex(...b), n: V3 = [N[k], N[k + 1], N[k + 2]];
  if (Math.abs(n[1]) > 0.6 || b[1] < 0.02 || b[1] > 0.98) return;
  const level = surfaceDepthAt(data, ...b) * dot(n, dirFromBasic(...b));
  let on = 0;
  for (const [x, y] of [[10, 0], [-10, 0], [0, 10], [0, -10]]) {
    const u = b[0] + x / W, v = b[1] + y / H, den = dot(n, dirFromBasic(u, v)), q = normalIndex(u, v);
    if (den < -0.05 && Math.abs(surfaceDepthAt(data, u, v) - level / den) < (0.03 * level) / den && n[0] * N[q] + n[1] * N[q + 1] + n[2] * N[q + 2] > 0.7) on++;
  }
  if (on < 3) return;
  way.been.push([b[0], b[1]]);
  if (way.been.length > 100) way.been.shift();
}

/** The ground we stand on: level, and about as far below as the eye is high (a car's bonnet isn't). */
function onGround(data: DeepData, at: [number, number]): boolean {
  const d = surfaceDepthAt(data, ...at);
  if (!(d > 0) || data.normals[normalIndex(...at) + 1] < 0.85) return false;
  const below = (Math.exp(logReal(data.ruler, d * metresPerUnit(data.dist))) * Math.sin((at[1] - 0.5) * Math.PI)) / 1.7;
  return below > 0.7 && below < 1.5;
}

/** Is there something in front of the stroke's surface at `hit`? By the brush's depth and by the cursor's. */
export function isDepthOccluder(data: DeepData, from: [number, number], hit: [number, number], way?: Way): boolean {
  // The ground leads up to things, it doesn't stand in front of them: a line pulled from the far end of
  // a road waited behind the road for good, and nothing was painted.
  if (TRUE_SIZE && onGround(data, hit)) return false;
  if (!interruptsSurface(data, from, hit) && !standsInFront(data, from, hit)
    && !(data.cursorDepth && interruptsSurface({ ...data, dist: data.cursorDepth }, from, hit))
    && !(CLEAN_OBJECTS && way?.behind && stillBehind(data, from, way, hit))) return false;
  return !(CLEAN_OBJECTS && way?.been.length && comesBack(data, from, hit, way.been));
}

/** Experiments, to compare: ?objects2=0 (the old rules beside objects). */
export const CLEAN_OBJECTS = typeof location === 'undefined' || new URLSearchParams(location.search).get('objects2') !== '0';

/** Experiments, to compare: ?sheet=0 (strokes unfold over every bump, as before). */
export const SMOOTH_SHEET = CLEAN_OBJECTS && (typeof location === 'undefined' || new URLSearchParams(location.search).get('sheet') !== '0');
export { cleanRims, computeNormals, depthSteps, groundRuler, metresPerUnit, sheetNormals } from './surfaces';
/** Experiments, to compare: ?size2=0 (a stroke keeps half its on-screen size with distance, as before). */
export const TRUE_SIZE = typeof location === 'undefined' || new URLSearchParams(location.search).get('size2') !== '0';
/** How much smaller the brush starts on things farther away than SHRINK_M, as they are smaller there (at
 * 0.4 about half as wide at 30 m). ?shrink=0: the same width on screen everywhere, as before. */
const SHRINK_M = 5, SHRINK = (() => {
  const v = typeof location === 'undefined' ? NaN : parseFloat(new URLSearchParams(location.search).get('shrink') ?? '');
  return Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0.4;
})();
/** A fresh brush's size at distance d (world units per brush px). */
export const freshSize = (data: DeepData, d: number, radPerPx: number): number =>
  d * radPerPx * (SHRINK ? Math.exp(-SHRINK * Math.max(0, logReal(data.ruler, d * metresPerUnit(data.dist)) - Math.log(SHRINK_M))) : 1);
export function normalIndex(u: number, v: number) {
  const x = ((Math.floor((u - Math.floor(u)) * NW) % NW) + NW) % NW;
  const y = Math.min(NH - 1, Math.max(0, Math.floor(v * NH)));
  return (y * NW + x) * 3;
}

export class SurfaceDecal {
  /** decal canvas size in pixels (square) */
  static SIZE = 2048;
  readonly size = SurfaceDecal.SIZE;
  readonly cx = SurfaceDecal.SIZE / 2;
  readonly cy = SurfaceDecal.SIZE / 2;
  private P0: V3;
  private n: V3; // plane normal (may be tilted towards the camera for edge-on surfaces)
  private nSurf: V3; // real surface normal — used to tell surfaces apart
  private t1: V3;
  private t2: V3;
  private s: number; // world units per decal pixel
  /** Seed point + tangent frame + scale (used to start a geodesic surface unwrap). */
  get basis() {
    return { P0: this.P0, n: this.n, nSurf: this.nSurf, t1: this.t1, t2: this.t2, s: this.s };
  }

  /** World units per decal pixel (brush scale); passed on when a stroke chains onto a new surface. */
  get worldPerPx() {
    return this.s;
  }
  private data: DeepData;

  private constructor(data: DeepData, P0: V3, n: V3, nSurf: V3, t1: V3, t2: V3, s: number) {
    this.data = data;
    this.P0 = P0;
    this.n = n;
    this.nSurf = nSurf;
    this.t1 = t1;
    this.t2 = t2;
    this.s = s;
  }

  /**
   * Build a decal for a stroke starting at basic coords (u,v).
   * radPerScreenPx = view angle covered by one screen pixel, so decal pixels match screen pixels
   * at the start point (each tool keeps its usual on-screen size where you start drawing).
   * Returns null where the surface is unusable (sky, too steep / grazing angle).
   */
  static create(data: DeepData, u: number, v: number, radPerScreenPx: number, worldPerPx?: number, exact = false, surfaceNormal?: V3): SurfaceDecal | null {
    if (v < 0.04 || v > 0.98) return null;
    // the exact point under the pointer (depth blended between pixels): snapped to the nearest depth
    // pixel, the brush ring stuck in place, then hopped a pixel (on the ground, back and forth)
    const r0 = sampleDist(data, u, v), dir0 = dirFromBasic(u, v);
    const P0: V3 = [dir0[0] * r0, dir0[1] * r0, dir0[2] * r0];
    const d0 = Math.hypot(P0[0], P0[1], P0[2]);
    if (!(d0 > 0)) return null;
    // surface normal from the smoothed normal map (same source used for chaining/masking)
    const ni = normalIndex(u, v);
    let n: V3 = surfaceNormal ?? [data.normals[ni], data.normals[ni + 1], data.normals[ni + 2]];
    const nSurf: V3 = [n[0], n[1], n[2]];
    const view = norm(P0);
    // Surfaces seen almost edge-on make the plane math explode; instead of giving up (flat
    // stroke), tilt the plane towards the camera just enough to stay usable.
    for (let k = 0; k < 8 && -dot(n, view) < 0.3; k++) n = norm([n[0] - view[0] * 0.25, n[1] - view[1] * 0.25, n[2] - view[2] * 0.25]);
    const up: V3 = [0, 1, 0];
    let t1 = cross(n, up);
    if (Math.hypot(t1[0], t1[1], t1[2]) < 0.35) t1 = cross(n, view); // ground / ceiling
    t1 = norm(t1); // decal +x ~ screen right
    const t2 = norm(cross(n, t1)); // decal +y ~ screen down (and "down the wall")
    // one decal px = the width of one screen px at the start point, measured on the surface —
    // unless continuing a stroke, where we keep the previous segment's real-world scale
    // (clamped to 1.5x of a fresh stroke's size, so a stroke going from a far wall onto the
    // nearby ground doesn't balloon into a blob, and vice versa)
    const fresh = freshSize(data, d0, radPerScreenPx);
    // exact: replaying someone else's stroke, use their scale as is
    const s = worldPerPx && exact ? worldPerPx : worldPerPx ? Math.min(fresh * 1.5, Math.max(fresh / 1.5, worldPerPx)) : fresh;
    return new SurfaceDecal(data, P0, n, nSurf, t1, t2, s);
  }

  /** decal px -> basic coords (always valid). */
  basicFromDecal(x: number, y: number): [number, number] {
    const a = (x - this.cx) * this.s, b = (y - this.cy) * this.s;
    const X: V3 = [
      this.P0[0] + a * this.t1[0] + b * this.t2[0],
      this.P0[1] + a * this.t1[1] + b * this.t2[1],
      this.P0[2] + a * this.t1[2] + b * this.t2[2],
    ];
    return basicFromDir(X);
  }

  /** Where the view ray hits the decal's plane in 3D, even if the real surface is occluded. */
  pointOnPlane(u: number, v: number, normal = this.n): V3 | null {
    const d = dirFromBasic(u, v);
    const den = dot(normal, d);
    if (Math.abs(den) < 1e-6) return null;
    const t = dot(normal, this.P0) / den;
    return t > 0 ? [d[0] * t, d[1] * t, d[2] * t] : null;
  }

  /** basic coords -> decal px, via the view ray hitting the stroke's plane (null if it misses). */
  decalFromBasic(u: number, v: number): [number, number] | null {
    const hit = this.pointOnPlane(u, v);
    if (!hit) return null;
    const rel = sub(hit, this.P0);
    const x = dot(rel, this.t1) / this.s + this.cx;
    const y = dot(rel, this.t2) / this.s + this.cy;
    // keep a margin so tools never draw past the decal canvas
    const m = 64;
    if (x < m || y < m || x > this.size - m || y > this.size - m) return null;
    return [x, y];
  }

  /**
   * Is the real surface at basic (u,v) still (close to) this stroke's plane? False when the view ray
   * misses the plane, leaves the decal canvas, or the depth there differs — i.e. the stroke has moved
   * onto another surface (corner, curve, object in front) and should continue on a new decal.
   */
  matches(u: number, v: number, tol = 0.15): boolean {
    if (!this.decalFromBasic(u, v)) return false;
    // different facing direction = different surface (wall vs floor ~ 90° apart)
    const ni = normalIndex(u, v), N = this.data.normals;
    const ns = this.nSurf;
    if (N[ni] * ns[0] + N[ni + 1] * ns[1] + N[ni + 2] * ns[2] < 0.7) return false; // > ~45° apart
    const d = dirFromBasic(u, v);
    const t = dot(this.n, this.P0) / dot(this.n, d);
    const real = this.data.dist[pixelIndex(u, v)];
    return Math.abs(real - t) / t < tol;
  }

  /** Grid of basic coords spanning a decal rectangle corner to corner (for MarkerTexture.gridBasic). */
  grid(x0: number, y0: number, w: number, h: number, rows: number, cols: number): [number, number][][] {
    const g: [number, number][][] = [];
    for (let r = 0; r <= rows; r++) {
      const row: [number, number][] = [];
      for (let c = 0; c <= cols; c++) row.push(this.basicFromDecal(x0 + (c / cols) * w, y0 + (r / rows) * h));
      g.push(row);
    }
    // unwrap u so a grid crossing the panorama seam stays continuous (renderer interpolates)
    const u0 = g[0][0][0];
    for (const row of g) for (const p of row) {
      if (p[0] - u0 > 0.5) p[0] -= 1;
      else if (u0 - p[0] > 0.5) p[0] += 1;
    }
    return g;
  }

  /**
   * Copy the decal rectangle (x0,y0,w,h) of src into dst (resized to w x h), masking pixels where
   * the plane doesn't match the real surface depth, and multiplying in shadows/texture.
   */
  process(src: CanvasRenderingContext2D, x0: number, y0: number, w: number, h: number, dst: HTMLCanvasElement): void {
    x0 = Math.floor(x0); y0 = Math.floor(y0); w = Math.floor(w); h = Math.floor(h);
    if (dst.width !== w || dst.height !== h) {
      dst.width = w;
      dst.height = h;
    }
    const dctx = dst.getContext('2d', { willReadFrequently: true })!;
    if (w <= 0 || h <= 0) return;
    const img = src.getImageData(x0, y0, w, h);
    const p = img.data;
    const { dist, surface, normals } = this.data;
    const n0 = this.nSurf[0], n1 = this.nSurf[1], n2 = this.nSurf[2];
    const s = this.s, t1 = this.t1, t2 = this.t2, P0 = this.P0;
    const sh = new Float32Array(3);
    for (let py = 0; py < h; py++) {
      const b = (y0 + py + 0.5 - this.cy) * s;
      const rx = P0[0] + b * t2[0], ry = P0[1] + b * t2[1], rz = P0[2] + b * t2[2];
      for (let px = 0; px < w; px++) {
        const q = (py * w + px) * 4;
        if (p[q + 3] === 0) continue;
        const a = (x0 + px + 0.5 - this.cx) * s;
        const X0 = rx + a * t1[0], X1 = ry + a * t1[1], X2 = rz + a * t1[2];
        const r = Math.hypot(X0, X1, X2);
        const u = (Math.atan2(X0, X2) + Math.PI) / TWO_PI;
        const v = (Math.PI / 2 - Math.asin(Math.max(-1, Math.min(1, X1 / r)))) / Math.PI;
        const idx = pixelIndex(u, v);
        // occlusion / off-surface mask: plane distance vs. real surface distance along this ray
        const rel = Math.abs(dist[idx] - r) / r;
        const ni = normalIndex(u, v);
        const facing = normals[ni] * n0 + normals[ni + 1] * n1 + normals[ni + 2] * n2;
        const keepDepth = rel < 0.1 ? 1 : rel > 0.18 ? 0 : (0.18 - rel) / 0.08;
        const keepFacing = facing > 0.75 ? 1 : facing < 0.6 ? 0 : (facing - 0.6) / 0.15;
        const keep = Math.min(keepDepth, keepFacing);
        if (keep === 0) {
          p[q + 3] = 0;
          continue;
        }
        if (keep < 1) p[q + 3] = p[q + 3] * keep;
        sampleSurface(surface, u, v, sh);
        p[q] = toSrgb8(TO_LIN[p[q]] * sh[0]);
        p[q + 1] = toSrgb8(TO_LIN[p[q + 1]] * sh[1]);
        p[q + 2] = toSrgb8(TO_LIN[p[q + 2]] * sh[2]);
      }
    }
    dctx.putImageData(img, 0, 0);
  }
}

// sRGB <-> linear lookups
// paint colour -> the light it reflects (linear; black paint isn't a perfect black, see paintReflectance)
const TO_LIN = Float32Array.from({ length: 256 }, (_, i) => paintReflectance(i));
const LUT = 4096;
const TO_SRGB = new Uint8ClampedArray(LUT + 1);
for (let i = 0; i <= LUT; i++) {
  const c = i / LUT;
  TO_SRGB[i] = (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055) * 255 + 0.5;
}
const toSrgb8 = (c: number) => TO_SRGB[c >= 1 ? LUT : c <= 0 ? 0 : (c * LUT) | 0];

/** Depth at basic (u,v), bilinear — except across a depth edge or the sky, where it's nearest. */
function sampleDist(data: DeepData, u: number, v: number): number {
  const x = (u - Math.floor(u)) * W - 0.5, y = Math.min(H - 1, Math.max(0, v * H - 0.5));
  const j0 = Math.floor(x), i0 = Math.floor(y), fx = x - j0, fy = y - i0;
  const i1 = Math.min(H - 1, i0 + 1);
  const ja = (j0 + W) % W, jb = (j0 + 1) % W;
  const a = data.dist[i0 * W + ja], b = data.dist[i0 * W + jb], c = data.dist[i1 * W + ja], d = data.dist[i1 * W + jb];
  const lo = Math.min(a, b, c, d), hi = Math.max(a, b, c, d);
  if (!(lo > 0) || (hi - lo) / lo > 0.12) {
    return fx < 0.5 ? (fy < 0.5 ? a : c) : fy < 0.5 ? b : d;
  }
  return (a * (1 - fx) + b * fx) * (1 - fy) + (c * (1 - fx) + d * fx) * fy;
}

/**
 * A circle drawn *on* the surface (for the brush cursor): from the centre, walk outwards in N
 * directions along the actual depth surface — so the ring rides over bumps, kerbs and corners
 * like paint does — until `radius` (world units, measured along the surface) is covered.
 * The paint footprint stops at depth jumps and sky. For a cursor outline, pass a surface
 * predicate to keep walking along the last tangent wherever the selected surface is hidden.
 * That keeps the ring visible through objects without bending it onto the occluder.
 */
export function surfaceRing(
  data: DeepData,
  basis: { P0: V3; nSurf: V3; t1: V3; t2: V3 },
  radius: number,
  N = 64,
  steps = 20,
  visibleSurface?: (u: number, v: number) => boolean,
  occluded?: boolean[],
): [number, number][] {
  const { P0, nSurf } = basis;
  const h = radius / steps;
  const ring: [number, number][] = [];
  const cut: boolean[] = [];
  for (let k = 0; k < N; k++) {
    const ang = (k / N) * TWO_PI;
    // start direction in the real surface's tangent plane
    let t: V3 = [
      Math.cos(ang) * basis.t1[0] + Math.sin(ang) * basis.t2[0],
      Math.cos(ang) * basis.t1[1] + Math.sin(ang) * basis.t2[1],
      Math.cos(ang) * basis.t1[2] + Math.sin(ang) * basis.t2[2],
    ];
    const dn = dot(t, nSurf);
    t = norm([t[0] - dn * nSurf[0], t[1] - dn * nSurf[1], t[2] - dn * nSurf[2]]);
    const t0 = t;
    let P: V3 = P0;
    let left = radius;
    let hidden = false, clipped = false;
    for (let s = 0; s < steps * 3 && left > 1e-9; s++) {
      const step = Math.min(h, left);
      const G: V3 = [P[0] + t[0] * step, P[1] + t[1] * step, P[2] + t[2] * step];
      const gl = Math.hypot(G[0], G[1], G[2]);
      if (!(gl > 0)) break;
      const [u, v] = basicFromDir(G);
      if (v < 0.01 || v > 0.99) break;
      const masked = !!visibleSurface && !visibleSurface(u, v);
      const d = masked ? 0 : sampleDist(data, u, v);
      const matchesDepth = d > 0 && Math.abs(d - gl) / Math.min(d, gl) <= 0.12;
      if (!matchesDepth) {
        // Something in front (a pole while painting the ground behind it): the outline carries on
        // along this surface's plane, behind it. Past this surface's own edge (what's there is
        // farther, or sky): the outline stops at the edge, wrapped round the object.
        if (visibleSurface && (masked || (d > 0 && d < gl))) hidden = true;
        else clipped = true;
        break;
      }
      const Q: V3 = matchesDepth ? [(G[0] / gl) * d, (G[1] / gl) * d, (G[2] / gl) * d] : G;
      const moved = sub(Q, P);
      const len = Math.hypot(moved[0], moved[1], moved[2]);
      if (!(len > 1e-9)) break;
      // wrapping round a pole's side (each ray ends up bunched at its outline, steps turned ~60° or more
    // from the surface's plane): past the surface too. A gentler curve still bends the ring.
      if (visibleSurface) {
        const rise = dot(moved, nSurf) / len; // + towards the camera (the normals face it), - away
        if (rise > 0.85) { hidden = true; break; } // up the side of something in front of the surface
        if (rise < -0.85) { clipped = true; break; } // round this object's own side, away from view: its outline
      }
      // keep heading "straight" along the surface: new direction = the step actually taken,
      // blended with the old one so depth noise doesn't make the walk wander
      t = norm([moved[0] / len + t[0], moved[1] / len + t[1], moved[2] / len + t[2]]);
      P = Q;
      left -= len;
    }
    // behind something: out along the surface's plane, in the ray's own direction (carrying on from
    // where it went behind, each ray took its own tilt from the noisy depth there: a jagged outline)
    if (hidden) P = [P0[0] + t0[0] * radius, P0[1] + t0[1] * radius, P0[2] + t0[2] * radius];
    const point = basicFromDir(P);
    ring.push(point);
    cut.push(clipped);
    if (occluded) {
      const sceneDepth = sampleDist(data, ...point);
      occluded[k] = sceneDepth > 0 && sceneDepth < Math.hypot(...P) * 0.96;
    }
  }
  // along an object's outline each ray stopped on its own depth pixel (a zigzag): smooth those points
  if (cut.some(Boolean)) {
    const src = ring.map((p) => [p[0], p[1]] as [number, number]);
    for (let k = 0; k < N; k++) {
      if (!cut[k]) continue;
      const a = (k + N - 1) % N, b = (k + 1) % N;
      if (!cut[a] || !cut[b] || Math.abs(src[a][0] - src[b][0]) > 0.5) continue; // (not across the seam)
      ring[k] = [(src[a][0] + 2 * src[k][0] + src[b][0]) / 4, (src[a][1] + 2 * src[k][1] + src[b][1]) / 4];
    }
  }
  ring.push(ring[0]);
  if (occluded) {
    // a lone hidden / visible point between two of the other kind is the edge's noise
    const o = occluded.slice(0, N);
    for (let k = 0; k < N; k++) {
      const a = o[(k + N - 1) % N], b = o[(k + 1) % N];
      if (a === b) occluded[k] = a;
    }
    occluded[N] = occluded[0];
  }
  return ring;
}
