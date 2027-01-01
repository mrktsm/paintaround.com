/**
 * Depth edges snapped to the photo's edges.
 *
 * The depth model blurs the outline of every object: along the edge of a car or a pole there is a
 * pixel or two of in-between depth (5.6 on the car, 7.5, then 9.3 on the wall behind) that belongs
 * to neither, and its edge sits a pixel or few beside the edge in the photo. Paint stopped short of
 * the car's edge (a bare band nothing could fill), and the cursor fell onto the background there.
 *
 * Near a depth jump (within R px), each pixel's neighbours split into a near side and a far side.
 * The pixel takes the side whose colour in the photo it is closest to, and that side's depth
 * there (a joint bilateral "two-side vote"). Where the two sides look alike, the photo can't tell,
 * and the depth stays as it was. Slopes (a road getting farther) have no jump between neighbours
 * and are not touched. Neither is the sky (0).
 *
 * Pure (no DOM), returns how many px changed. `rgb` is the photo at the depth's size, 3 bytes a px.
 * `skip`: pixels left alone (clutter: leaves, railings, whose many little edges the photo can't sort).
 */
import { giveBack, lend, lentSoFar } from './workMemory.ts';

const W = 2048, H = 1024;
/** A step between neighbours is a jump past this ratio (as the paint's flood, geodesicMap). */
const JUMP = 0.12;
/** How far from a jump (px) pixels are reconsidered. */
export const SNAP_R = 4;
/** Two sides closer in colour than this (0..255 RGB distance) can't be told apart by the photo. */
const MIN_CONTRAST = 18;
/** A pixel moves to the other side only when it's clearly more like it: this much closer in colour. */
const DECISIVE = 0.6;
/** Only pixels this close to a jump move (the sides' colours come from R around). */
const REACH = 2;

const jumps = (a: number, b: number) => a > 0 && b > 0 && Math.abs(a - b) / Math.min(a, b) > JUMP;

export function snapEdges(dist: Float32Array, rgb: Uint8Array | Uint8ClampedArray, w = W, h = H, R = SNAP_R, skip?: Uint8Array): number {
  // pixels next to a jump, grown by R (a separable max)
  const lent = lentSoFar(), edge = lend('Uint8Array', w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const p = y * w + x, d = dist[p];
    const xr = x + 1 < w ? p + 1 : y * w; // wraps around (360°)
    if (jumps(d, dist[xr])) { edge[p] = 1; edge[xr] = 1; }
    if (y + 1 < h && jumps(d, dist[p + w])) { edge[p] = 1; edge[p + w] = 1; }
  }
  const tmp = lend('Uint8Array', w * h), near = lend('Uint8Array', w * h);
  for (let y = 0; y < h; y++) {
    let last = -1e9;
    for (let x = -REACH; x < w + REACH; x++) {
      const xx = ((x % w) + w) % w;
      if (edge[y * w + xx]) last = x;
      const c = x - REACH;
      if (c >= 0 && c < w && x - last <= 2 * REACH) tmp[y * w + c] = 1;
    }
  }
  for (let x = 0; x < w; x++) {
    let last = -1e9;
    for (let y = 0; y < h + REACH; y++) {
      if (y < h && tmp[y * w + x]) last = y;
      const r = y - REACH;
      if (r >= 0 && y - last <= 2 * REACH) near[r * w + x] = 1;
    }
  }

  const src = lend('Float32Array', dist);
  const SS = 2 * (R * 0.75) ** 2;
  const moved: number[] = [];
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const p = y * w + x;
    if (!near[p] || !(src[p] > 0) || skip?.[p]) continue; // leaves and railings: the clutter pass's
    // the two sides around: split at the middle (geometric) of the nearest and farthest depth
    let lo = Infinity, hi = 0;
    for (let dy = -R; dy <= R; dy++) {
      const yy = y + dy;
      if (yy < 0 || yy >= h) continue;
      for (let dx = -R; dx <= R; dx++) {
        const d = src[yy * w + (((x + dx) % w) + w) % w];
        if (d > 0) { if (d < lo) lo = d; if (d > hi) hi = d; }
      }
    }
    if (!(hi / lo > 1 + JUMP)) continue;
    const mid = Math.sqrt(lo * hi);
    // each side's colour and depth, nearer pixels counting more
    const acc = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0]; // per side: r g b depth weight
    for (let dy = -R; dy <= R; dy++) {
      const yy = y + dy;
      if (yy < 0 || yy >= h) continue;
      for (let dx = -R; dx <= R; dx++) {
        if (!dx && !dy) continue;
        const q = yy * w + (((x + dx) % w) + w) % w, d = src[q];
        if (!(d > 0)) continue;
        // clearly one side or the other (in-between pixels would pull a side's depth towards the other)
        const s = d <= lo * (1 + JUMP) ? 0 : d >= hi / (1 + JUMP) ? 5 : -1;
        if (s < 0) continue;
        const wt = Math.exp(-(dx * dx + dy * dy) / SS);
        acc[s] += rgb[q * 3] * wt; acc[s + 1] += rgb[q * 3 + 1] * wt; acc[s + 2] += rgb[q * 3 + 2] * wt;
        acc[s + 3] += d * wt; acc[s + 4] += wt;
      }
    }
    if (acc[4] < 0.5 || acc[9] < 0.5) continue; // one side only (this pixel alone is the other)
    const cn = [acc[0] / acc[4], acc[1] / acc[4], acc[2] / acc[4]], cf = [acc[5] / acc[9], acc[6] / acc[9], acc[7] / acc[9]];
    const dn = acc[3] / acc[4], df = acc[8] / acc[9], d = src[p];
    // in between the two sides (the blur of the edge): it belongs to one of them, it's not a surface
    const between = d / dn > 1 + JUMP / 2 && df / d > 1 + JUMP / 2;
    const r = rgb[p * 3], g = rgb[p * 3 + 1], b = rgb[p * 3 + 2];
    const toNear = Math.hypot(r - cn[0], g - cn[1], b - cn[2]), toFar = Math.hypot(r - cf[0], g - cf[1], b - cf[2]);
    const contrast = Math.hypot(cn[0] - cf[0], cn[1] - cf[1], cn[2] - cf[2]) >= MIN_CONTRAST;
    let side: number;
    if (contrast && toNear < toFar * DECISIVE) side = 0;
    else if (contrast && toFar < toNear * DECISIVE) side = 5;
    else if (between) side = Math.log(d / dn) <= Math.log(df / d) ? 0 : 5; // the photo can't tell: the nearer in depth
    else continue; // keep it as it is
    const mine = between ? -1 : d < mid ? 0 : 5;
    if (side === mine) continue; // on its side already
    dist[p] = acc[side + 3] / acc[side + 4];
    moved.push(p);
  }
  // specks: a pixel moved to a side that none of its neighbours is on goes back (a dark brick
  // beside a black pole is the pole's colour, not the pole). An in-between pixel keeps its side.
  let changed = 0;
  const undo: number[] = [];
  for (const p of moved) {
    const x = p % w, y = (p / w) | 0, d = dist[p];
    let agree = 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      if ((!dx && !dy) || y + dy < 0 || y + dy >= h) continue;
      const q = (y + dy) * w + (((x + dx) % w) + w) % w, e = dist[q];
      if (e > 0 && Math.max(d, e) / Math.min(d, e) <= 1 + JUMP) agree++;
    }
    const wasBetween = !(Math.max(src[p], d) / Math.min(src[p], d) <= 1 + JUMP) && agree === 0;
    if (agree < 2 && !wasBetween) undo.push(p); else changed++;
  }
  for (const p of undo) dist[p] = src[p];
  giveBack(lent);
  return changed;
}
