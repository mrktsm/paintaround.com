/**
 * What a place's depth says about its surfaces: where each one ends (depthSteps), which way it faces
 * (computeNormals), and that again with what's too small for a brush evened out (sheetNormals).
 *
 * Pure (no DOM). A second or two per place, so it's done beforehand (scripts/pack-layers.ts, deep/surfacesPack);
 * in a worker as a place opens where that's missing (surfacesWorker.ts).
 */
import { busyMask, clutterMask, smoothClutter } from './clutter.ts';
import { snapEdges } from './edgeSnap.ts';
import { giveBack, lend, lentSoFar, workMemory } from './workMemory.ts';

const W = 2048, H = 1024, NW = W / 2, NH = H / 2, TWO_PI = Math.PI * 2;

/** clean: the rules for objects standing in front (off: ?objects2=0); sheet: sheetNormals (off: ?sheet=0). */
export type SurfaceRules = { clean: boolean; sheet: boolean };
type Directions = { normals: Float32Array; sheetNormals?: Float32Array; steps?: Uint8Array };
/** `dist` with leaves and railings as one surface; `original` (when that changed it) and `detailed`: as it is. */
export type Surfaces = Directions & { dist: Float32Array; original?: Float32Array; detailed?: Directions; busy?: Uint8Array; ruler?: Ruler; snapped: number; ms: number };

/** The most work memory a step needs at once (sheetNormals: 46 bytes for each of its half million points). */
const WORK = 24 * 2 ** 20;
export function workOutSurfaces(dist: Float32Array, rgb: Uint8Array | null, rules: SurfaceRules): Surfaces {
  return workMemory(WORK, () => surfaces(dist, rgb, rules));
}
function surfaces(dist: Float32Array, rgb: Uint8Array | null, rules: SurfaceRules): Surfaces {
  const started = performance.now();
  const directions = (d: Float32Array, steps?: Uint8Array): Directions => {
    const normals = computeNormals(d, steps);
    return { normals, steps, sheetNormals: rules.sheet && steps ? sheetNormals(normals, steps) : undefined };
  };
  // object outlines where the photo has them (the depth blurs them: paint stopped short of a car's edge)
  const snapped = rgb ? snapEdges(dist, rgb, W, H, undefined, clutterMask(dist)) : 0;
  // leaves, the sky between them and railings: one surface for paint (no holes, no stripes)
  const before = dist.slice();
  const original = smoothClutter(dist, W, H, before) ? before : undefined;
  let detailed: Directions | undefined;
  if (rules.clean && original) {
    cleanRims(original, depthSteps(original));
    detailed = directions(original, depthSteps(original));
  }
  const own = directions(dist, rules.clean ? depthSteps(dist, clutterMask(dist)) : undefined);
  return { dist, original, ...own, detailed, busy: detailed && busyMask(original!), ruler: groundRuler(original ?? dist, (detailed ?? own).normals), snapped, ms: Math.round(performance.now() - started) };
}

/** The photo (RGB bytes) at the depth's size, averaging blocks (null: it's no multiple of that). */
export function photoForEdges(rgb: Uint8Array, w: number, h: number): Uint8Array | null {
  const k = w / W;
  if (!Number.isInteger(k) || h !== H * k) return null;
  const out = new Uint8Array(W * H * 3);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) for (let c = 0; c < 3; c++) {
    let sum = 0;
    for (let dy = 0; dy < k; dy++) for (let dx = 0; dx < k; dx++) sum += rgb[((y * k + dy) * w + x * k + dx) * 3 + c];
    out[(y * W + x) * 3 + c] = Math.round(sum / (k * k));
  }
  return out;
}

/** A step between neighbours that neither side's own slope explains, past this ratio, is where one
 * surface ends and another begins; a faint one (STEP) only where it runs into a clear one (CLEAR). */
const STEP = 0.025, CLEAR = 0.06;
/**
 * Where surfaces end: bit 1 = between a pixel and its right neighbour, bit 2 = and the one below
 * (4 = `skip`: leaves and railings, not looked at).
 * Measured on 1/depth, where a flat surface is a straight line however steeply it's seen, so a road
 * running away has no steps, and the foot of a bollard (5% nearer than the ground behind it) has.
 * On its own a faint step is found in one pixel and missed in the next, which is worse than none.
 */
export function depthSteps(dist: Float32Array, skip?: Uint8Array): Uint8Array {
  const lent = lentSoFar();
  const out = new Uint8Array(W * H), w = lend('Float32Array', W * H), todo: number[] = [];
  for (let p = 0; p < w.length; p++) w[p] = dist[p] > 0 ? 1 / dist[p] : 0;
  /** How big the step between b and c is (a ratio), a and d being the pixels before and after. */
  const step = (a: number, b: number, c: number, d: number): number => {
    if (!(b > 0) || !(c > 0)) return b !== c ? 1 : 0;
    const t = Math.min(Math.abs(b - c), a > 0 ? Math.abs(c - (2 * b - a)) : Infinity, d > 0 ? Math.abs(b - (2 * c - d)) : Infinity);
    return t / Math.min(b, c);
  };
  for (let i = 0; i < H; i++) {
    const o = i * W;
    for (let j = 0; j < W; j++) {
      const p = o + j;
      if (skip?.[p]) { out[p] = 4; continue; }
      const x = step(w[o + ((j - 1) & (W - 1))], w[p], w[o + ((j + 1) & (W - 1))], w[o + ((j + 2) & (W - 1))]);
      const y = i + 1 < H ? step(i ? w[p - W] : 0, w[p], w[p + W], i + 2 < H ? w[p + 2 * W] : 0) : 0;
      if (x > STEP) out[p] |= 1;
      if (y > STEP) out[p] |= 2;
      if (x > CLEAR || y > CLEAR) { out[p] |= 8; todo.push(p); }
    }
  }
  // from the clear steps along the faint ones (8: kept)
  while (todo.length) {
    const p = todo.pop()!, i = (p / W) | 0, j = p - i * W;
    for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) {
      if (i + di < 0 || i + di >= H) continue;
      const q = (i + di) * W + ((j + dj) & (W - 1));
      if ((out[q] & 3) && !(out[q] & 8)) { out[q] |= 8; todo.push(q); }
    }
  }
  for (let p = 0; p < out.length; p++) if (!(out[p] & 4)) out[p] = out[p] & 8 ? out[p] & 3 : 0;
  giveBack(lent);
  return out;
}

/**
 * The pixel right beside a step is a little of both sides (the depth is blurred by a pixel): it takes
 * the depth its own side leads to. Left as it was, paint there followed a sliver of slope between the
 * two and came out as a small hook along the edge. In place; `steps` from the same depth.
 */
export function cleanRims(dist: Float32Array, steps: Uint8Array): void {
  const lent = lentSoFar();
  const src = lend('Float32Array', dist), inv = (p: number) => (src[p] > 0 ? 1 / src[p] : 0);
  for (let i = 2; i < H - 2; i++) for (let j = 0; j < W; j++) {
    const p = i * W + j, o = i * W;
    if (!(src[p] > 0)) continue;
    const right = steps[p] & 1, left = steps[o + ((j - 1) & (W - 1))] & 1, below = steps[p] & 2, above = steps[p - W] & 2;
    if (!right && !left && !below && !above) continue;
    const w = inv(p);
    let best = 0, err = Infinity;
    const lead = (a: number, b: number) => { // straight on from two px of one side
      const wa = inv(a), wb = inv(b);
      if (!wa || !wb || Math.abs(wa - wb) > STEP * wa) return;
      const t = 2 * wa - wb, e = Math.abs(t - w);
      if (e < err) { err = e; best = t; }
    };
    if (right || left) { lead(o + ((j - 1) & (W - 1)), o + ((j - 2) & (W - 1))); lead(o + ((j + 1) & (W - 1)), o + ((j + 2) & (W - 1))); }
    if (below || above) { lead(p - W, p - 2 * W); lead(p + W, p + 2 * W); }
    if (best > 0 && err < 0.12 * w) dist[p] = 1 / best;
  }
  giveBack(lent);
}

/**
 * Per-pixel surface normals from the depth map (half resolution), smoothed so that big surfaces
 * (walls, ground, a bus side) get one consistent direction while corners stay sharp-ish.
 * Used to decide when a stroke has moved onto a different surface, and to stop paint bleeding
 * across a corner (e.g. from a wall onto the floor).
 *
 * With `steps`, nothing is measured or averaged across the end of a surface: the pavement beside a
 * pole kept leaning towards the pole for 10 px around it, and strokes bent and swelled there.
 */
export function computeNormals(dist: Float32Array, steps?: Uint8Array): Float32Array {
  const n = new Float32Array(NW * NH * 3);
  const sinLat = new Float64Array(H), cosLat = new Float64Array(H), sinLon = new Float64Array(W), cosLon = new Float64Array(W);
  for (let i = 0; i < H; i++) { const lat = Math.PI / 2 - ((i + 0.5) / H) * Math.PI; sinLat[i] = Math.sin(lat); cosLat[i] = Math.cos(lat); }
  for (let j = 0; j < W; j++) { const lon = ((j + 0.5) / W) * TWO_PI - Math.PI; sinLon[j] = Math.sin(lon); cosLon[j] = Math.cos(lon); }
  const K = 4, row = W - 1;
  for (let y = 0; y < NH; y++) {
    const i = y * 2 + 1, o = i * W, slat = sinLat[i], clat = cosLat[i];
    for (let x = 0; x < NW; x++) {
      const j = x * 2 + 1, q = (y * NW + x) * 3;
      let right = K, left = K, down = K, up = K;
      if (steps) {
        // how far this surface goes each way
        for (right = 0; right < K && !(steps[o + ((j + right) & row)] & 1); right++);
        for (left = 0; left < K && !(steps[o + ((j - left - 1) & row)] & 1); left++);
        for (down = 0; down < K && i + down + 1 < H && !(steps[o + down * W + j] & 2); down++);
        for (up = 0; up < K && i - up - 1 >= 0 && !(steps[o - (up + 1) * W + j] & 2); up++);
        // both ways alike where there's room (a round thing's middle), else the open side
        const h = Math.min(right, left), v = Math.min(down, up);
        if (h >= 2) right = left = h;
        if (v >= 2) down = up = v;
      }
      const d = dist[o + j], ox = clat * sinLon[j] * d, oy = slat * d, oz = clat * cosLon[j] * d;
      if (right + left < 2 || down + up < 2) { // a sliver: facing us
        const l = Math.sqrt(ox * ox + oy * oy + oz * oz) || 1;
        n[q] = -ox / l; n[q + 1] = -oy / l; n[q + 2] = -oz / l;
        continue;
      }
      const ja = (j + right) & row, jb = (j - left) & row, ic = Math.min(H - 1, i + down), id = Math.max(0, i - up);
      const da = dist[o + ja], db = dist[o + jb], dc = dist[ic * W + j] * cosLat[ic], dd = dist[id * W + j] * cosLat[id];
      const ux = clat * (sinLon[ja] * da - sinLon[jb] * db), uy = slat * (da - db), uz = clat * (cosLon[ja] * da - cosLon[jb] * db);
      const vx = sinLon[j] * (dc - dd), vy = sinLat[ic] * dist[ic * W + j] - sinLat[id] * dist[id * W + j], vz = cosLon[j] * (dc - dd);
      let nx = vy * uz - vz * uy, ny = vz * ux - vx * uz, nz = vx * uy - vy * ux;
      if (nx * ox + ny * oy + nz * oz > 0) { nx = -nx; ny = -ny; nz = -nz; }
      const l = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
      n[q] = nx / l; n[q + 1] = ny / l; n[q + 2] = nz / l;
    }
  }
  // separable box blur (radius 3) then renormalise; with `steps`, only over the same surface
  const lent = lentSoFar(), R = 3;
  const tmp = lend('Float32Array', n.length), [cutX, cutY] = cuts(steps);
  for (let y = 0; y < NH; y++) for (let x = 0, o = y * NW; x < NW; x++) {
    const q0 = (o + x) * 3;
    let sx = n[q0], sy = n[q0 + 1], sz = n[q0 + 2];
    for (let k = x, e = x + R; k < e && !cutX[o + (k & (NW - 1))]; k++) { const q = (o + ((k + 1) & (NW - 1))) * 3; sx += n[q]; sy += n[q + 1]; sz += n[q + 2]; }
    for (let k = x - 1, e = x - R; k >= e && !cutX[o + (k & (NW - 1))]; k--) { const q = (o + (k & (NW - 1))) * 3; sx += n[q]; sy += n[q + 1]; sz += n[q + 2]; }
    tmp[q0] = sx; tmp[q0 + 1] = sy; tmp[q0 + 2] = sz;
  }
  for (let y = 0; y < NH; y++) for (let x = 0; x < NW; x++) {
    const p = y * NW + x, q0 = p * 3;
    let sx = tmp[q0], sy = tmp[q0 + 1], sz = tmp[q0 + 2];
    for (let k = p, e = p + R * NW; k < e && !cutY[k]; k += NW) { const q = (k + NW) * 3; sx += tmp[q]; sy += tmp[q + 1]; sz += tmp[q + 2]; }
    for (let k = p - NW, e = p - R * NW; k >= e && k >= 0 && !cutY[k]; k -= NW) { const q = k * 3; sx += tmp[q]; sy += tmp[q + 1]; sz += tmp[q + 2]; }
    const l = Math.sqrt(sx * sx + sy * sy + sz * sz) || 1;
    n[q0] = sx / l; n[q0 + 1] = sy / l; n[q0 + 2] = sz / l;
  }
  giveBack(lent);
  return n;
}

/** Where a surface ends between a half-res pixel and the next one along x / y (or the picture does, at the bottom). Lent. */
function cuts(steps?: Uint8Array): [Uint8Array, Uint8Array] {
  const M = NW * NH, x1 = lend('Uint8Array', M), y1 = lend('Uint8Array', M);
  if (steps) for (let y = 0, k = 0; y < NH; y++) for (let x = 0, o = (y * 2 + 1) * W; x < NW; x++, k++) {
    const p = o + x * 2 + 1;
    x1[k] = (steps[p] | steps[o + ((x * 2 + 2) & (W - 1))]) & 1;
    if (y + 1 < NH) y1[k] = (steps[p] | steps[p + W]) & 2;
  }
  y1.fill(1, M - NW);
  return [x1, y1];
}

/** How far (half-res px) surface directions are averaged where a surface is crumpled. */
const SHEET_R = 10;
/** Crumpled: turning to and fro this much (radians, about) within SHEET_R each way, on top of any
 * plain bend; or bending both ways at once (the two bends' area on the sphere of directions: what a
 * frame carried around there comes back turned by). */
const TO_AND_FRO = [0.4, 0.9], BOTH_WAYS = [0.15, 0.45];

/**
 * Surface directions for unfolding a stroke's sheet (GeodesicMap): `normals`, but averaged over about
 * a brush's width where the surface is crumpled. Where a wall, the side of an arch and its underside
 * meet, nothing can be laid out flat: the sheet creased there, and a straight line across a row of
 * arches came out up to 5x too wide, or in blobs. A brush doesn't follow what's smaller than itself.
 * A plain bend (a column, a car, a wall meeting the ground) does unfold, and is left alone.
 */
export function sheetNormals(normals: Float32Array, steps: Uint8Array): Float32Array {
  const M = NW * NH, R = SHEET_R;
  // where a surface ends between this half-res pixel and the next one along x / y
  const lent = lentSoFar();
  const cut = [lend('Uint8Array', M), lend('Uint8Array', M)];
  for (let y = 0; y < NH; y++) for (let x = 0; x < NW; x++) {
    const p = (y * 2 + 1) * W + x * 2 + 1, right = (y * 2 + 1) * W + ((x * 2 + 2) & (W - 1));
    cut[0][y * NW + x] = (steps[p] | steps[right]) & 1;
    cut[1][y * NW + x] = y + 1 < NH ? (steps[p] | steps[p + W]) & 2 : 1;
  }
  const n = lend('Float32Array', normals), out = new Float32Array(n.length), crumpled = lend('Float32Array', M);
  /** Each row (axis 0; the panorama goes round) or column, cut into its surfaces. */
  const runs = (axis: number, each: (at: (k: number) => number, len: number) => void) => {
    const lines = axis ? NW : NH, long = axis ? NH : NW;
    for (let l = 0; l < lines; l++) {
      const idx = (k: number) => (axis ? k * NW + l : l * NW + (k & (NW - 1)));
      let first = 0;
      if (!axis) { while (first < long && !cut[0][idx(first)]) first++; first = first < long ? first + 1 : 0; }
      for (let a = first, end = first + long; a < end;) {
        let b = a;
        while (b < end - 1 && !cut[axis][idx(b)]) b++;
        const start = a;
        each((k) => idx(start + k), b - a + 1);
        a = b + 1;
      }
    }
  };
  const turn = new Float64Array(NW + 1), bend = [lend('Float32Array', M * 3), lend('Float32Array', M * 3)];
  for (const axis of [0, 1]) runs(axis, (at, len) => {
    const d = bend[axis];
    for (let k = 1; k < len; k++) {
      const p = at(k - 1) * 3, q = at(k) * 3, x = n[p] - n[q], y = n[p + 1] - n[q + 1], z = n[p + 2] - n[q + 2];
      turn[k] = turn[k - 1] + Math.sqrt(x * x + y * y + z * z);
    }
    for (let k = 0; k < len; k++) {
      const a = Math.max(0, k - R), b = Math.min(len - 1, k + R), p = at(k), q = p * 3, i = at(a) * 3, j = at(b) * 3;
      const x = n[j] - n[i], y = n[j + 1] - n[i + 1], z = n[j + 2] - n[i + 2];
      d[q] = x; d[q + 1] = y; d[q + 2] = z;
      const t = (turn[b] - turn[a] - Math.sqrt(x * x + y * y + z * z) - TO_AND_FRO[0]) / (TO_AND_FRO[1] - TO_AND_FRO[0]);
      if (t > crumpled[p]) crumpled[p] = t;
    }
  });
  for (let p = 0, q = 0; p < M; p++, q += 3) {
    const [a, b] = bend, x = a[q + 1] * b[q + 2] - a[q + 2] * b[q + 1], y = a[q + 2] * b[q] - a[q] * b[q + 2], z = a[q] * b[q + 1] - a[q + 1] * b[q];
    const t = (Math.sqrt(x * x + y * y + z * z) - BOTH_WAYS[0]) / (BOTH_WAYS[1] - BOTH_WAYS[0]);
    if (t > crumpled[p]) crumpled[p] = t;
  }
  const sum = new Float64Array((NW + 1) * 3), row = new Float64Array(NW + 1), w = lend('Float32Array', M);
  for (let p = 0; p < M; p++) { const t = Math.min(1, crumpled[p]); w[p] = t * t * (3 - 2 * t); }
  for (const axis of [0, 1]) runs(axis, (at, len) => { // no sudden change from one to the other
    for (let k = 0; k < len; k++) row[k + 1] = row[k] + w[at(k)];
    for (let k = 0; k < len; k++) { const a = Math.max(0, k - 5), b = Math.min(len - 1, k + 5) + 1; w[at(k)] = (row[b] - row[a]) / (b - a); }
  });
  // only what a crumpled place draws on (4 blurs of R each way, in tiles of 32 px) has to be evened out
  const TW = NW >> 5, TH = NH >> 5, crumpledTile = new Uint8Array(TW * TH), tile = new Uint8Array(TW * TH);
  for (let p = 0; p < M; p++) if (w[p] > 0) crumpledTile[((p / NW) >> 5) * TW + ((p % NW) >> 5)] = 1;
  for (let y = 0; y < TH; y++) for (let x = 0; x < TW; x++) if (crumpledTile[y * TW + x])
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) if (y + dy >= 0 && y + dy < TH) tile[(y + dy) * TW + ((x + dx + TW) % TW)] = 1;
  const wanted = (at: (k: number) => number, len: number) => {
    for (let k = 0; ; k = Math.min(len - 1, k + 32)) { const p = at(k); if (tile[((p / NW) >> 5) * TW + ((p % NW) >> 5)]) return true; if (k === len - 1) return false; }
  };
  const spread = (v: Float32Array) => { // a box blur, twice, along each surface
    for (let pass = 0; pass < 2; pass++) for (const axis of [0, 1]) runs(axis, (at, len) => {
      if (!wanted(at, len)) return;
      for (let k = 0; k < len; k++) { const q = at(k) * 3, s = k * 3; sum[s + 3] = sum[s] + v[q]; sum[s + 4] = sum[s + 1] + v[q + 1]; sum[s + 5] = sum[s + 2] + v[q + 2]; }
      for (let k = 0; k < len; k++) {
        const a = Math.max(0, k - R) * 3, b = (Math.min(len - 1, k + R) + 1) * 3, q = at(k) * 3, c = 3 / (b - a);
        v[q] = (sum[b] - sum[a]) * c; v[q + 1] = (sum[b + 1] - sum[a + 1]) * c; v[q + 2] = (sum[b + 2] - sum[a + 2]) * c;
      }
    });
    return v;
  };
  // the direction most of the surface has here, not the mean of all: what differs from its surroundings
  // hardly counts the second time (the ground around a bollard's foot doesn't lean towards it)
  bend[0].set(n); bend[1].set(n); // (both free again)
  const mean = spread(bend[0]), wide = bend[1];
  for (let q = 0; q < wide.length; q += 3) {
    const l = Math.hypot(mean[q], mean[q + 1], mean[q + 2]) || 1, d = (n[q] * mean[q] + n[q + 1] * mean[q + 1] + n[q + 2] * mean[q + 2]) / l;
    const t = Math.max(0, Math.min(1, (d - 0.5) / 0.4)), k = 0.02 + t * t * (3 - 2 * t);
    wide[q] *= k; wide[q + 1] *= k; wide[q + 2] *= k;
  }
  spread(wide);
  for (let p = 0; p < M; p++) {
    const q = p * 3, lw = Math.hypot(wide[q], wide[q + 1], wide[q + 2]) || 1, t = Math.min(1, w[p] * 1.5);
    const x = n[q] * (1 - t) + (wide[q] / lw) * t, y = n[q + 1] * (1 - t) + (wide[q + 1] / lw) * t, z = n[q + 2] * (1 - t) + (wide[q + 2] / lw) * t, l = Math.hypot(x, y, z) || 1;
    out[q] = x / l; out[q + 1] = y / l; out[q + 2] = z / l;
  }
  giveBack(lent);
  return out;
}

const metresCache = new WeakMap<Float32Array, number>();
/** A place's depth units -> metres: the ground straight below the camera is 1.7 m down. */
export function metresPerUnit(dist: Float32Array): number {
  let m = metresCache.get(dist);
  if (m === undefined) {
    const below: number[] = [];
    for (let i = Math.floor(H * 0.85); i < H; i += 2) {
      const s = -Math.sin(Math.PI / 2 - ((i + 0.5) / H) * Math.PI);
      for (let j = 0; j < W; j += 16) { const d = dist[i * W + j]; if (d > 0) below.push(d * s); }
    }
    below.sort((a, b) => a - b);
    m = below.length ? 1.7 / below[below.length >> 1] : 1;
    metresCache.set(dist, m);
  }
  return m;
}

/** log(real metres) at evenly spaced log(metres as the depth has them); see groundRuler. */
export type Ruler = { from: number; step: number; log: Float32Array };
const CAMERA = 1.7, SECTORS = 12, FLOOR = 0.85;
const RULER_DEG = [38, 36, 34, 32, 30, 28, 26, 24, 22, 20, 19, 18, 17, 16, 15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4.5, 4, 3.5, 3];
const median = (v: number[]) => v.sort((a, b) => a - b)[v.length >> 1];
/**
 * How far things really are. The depth squashes what's far: ground 10 m away reads 1.5x too near in a
 * typical place, over 2x in some, so a line painted down a road hardly got thinner. Flat ground is the
 * ruler: seen A degrees down from CAMERA up, it is CAMERA / sin A away. Read all around (a slope
 * cancels out, a parked car is one direction of 12), outwards for as long as it gets farther.
 * Only sizes go by it (GeodesicMap.k); the shapes stay as the depth has them.
 */
export function groundRuler(dist: Float32Array, normals: Float32Array): Ruler | undefined {
  const metres = metresPerUnit(dist), app: number[] = [], more: number[] = []; // log distance; log(real / that)
  let far = 0;
  for (const deg of RULER_DEG) {
    const y = Math.round(((90 + deg) / 180) * NH), around: number[] = [];
    for (let s = 0; s < SECTORS; s++) {
      const x0 = Math.floor((s * NW) / SECTORS), x1 = Math.floor(((s + 1) * NW) / SECTORS), v: number[] = [];
      for (let x = x0; x < x1; x++) { const d = dist[(y * 2 + 1) * W + x * 2 + 1]; if (d > 0 && normals[(y * NW + x) * 3 + 1] > FLOOR) v.push(d); }
      if (v.length > 0.3 * (x1 - x0)) around.push(median(v));
    }
    if (around.length < 4) continue;
    const d = median(around) * metres, real = CAMERA / Math.sin(((deg - 90 / NH) * Math.PI) / 180);
    if (d < 0.9 * far) break; // cars, a kerb
    if (d < 1.01 * far) continue;
    far = d; app.push(Math.log(d)); more.push(Math.log(real / d));
  }
  if (app.length < 6) return undefined;
  const even = more.map((_, i) => { const a = more.slice(Math.max(0, i - 2), i + 3); return a.reduce((p, q) => p + q) / a.length; });
  // past the last ground: on as over its farther half, for 3x the distance
  const last = app.length - 1, mid = last >> 1, on = Math.min(0.7, Math.max(0, (even[last] - even[mid]) / (app[last] - app[mid])));
  const from = Math.log(0.3), step = 0.06, log = new Float32Array(120);
  for (let k = 0, i = 0; k < log.length; k++) {
    const g = from + k * step;
    while (i < last && app[i + 1] < g) i++;
    const e = g <= app[0] ? even[0] : g >= app[last] ? even[last] + on * Math.min(1.1, g - app[last]) : even[i] + ((even[i + 1] - even[i]) * (g - app[i])) / (app[i + 1] - app[i]);
    log[k] = k ? Math.max(log[k - 1] + 0.7 * step, g + e) : g + e; // (farther stays farther)
  }
  return { from, step, log };
}
/** log(real metres) for a distance in metres as the depth has it. */
export function logReal(r: Ruler | undefined, metres: number): number {
  const g = Math.log(metres);
  if (!r) return g;
  const x = Math.max(0, Math.min(r.log.length - 1.001, (g - r.from) / r.step)), k = x | 0;
  return r.log[k] + (r.log[k + 1] - r.log[k]) * (x - k);
}
