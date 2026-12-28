/**
 * Leaves and railings as one surface for paint. Paint spreads along a surface and stops where the
 * depth jumps (another object), which is right for a pole in front of a wall, but a tree's leaves,
 * the sky between them and a railing's bars are each "another object" a few pixels wide: a stroke
 * over them came out full of holes, or striped. Where the depth jumps back and forth many times
 * within a short line (CROSSINGS or more jumps along WINDOW px, across or down), it's clutter, and
 * the depth there becomes a near percentile of what's around it (NEAR): the leaves rather than the gaps
 * between them, the fence's bars rather than the park behind: one surface to paint on. One
 * pole or the edge of a wall jumps twice at most along a line, so paint still stops there.
 *
 * Pure (no DOM), in place, once per place when its depth loads.
 */
import { giveBack, lend, lentSoFar } from './workMemory.ts';

const W = 2048, H = 1024;
/** A step between neighbours is a jump past this ratio (as the paint's flood, geodesicMap). */
const JUMP = 0.12;
const WINDOW = 21, CROSSINGS = 4;
/** How far around (px) the depth is taken from, sampled every 2 px. */
const MEDIAN_R = 6;
/** Which of those depths: a near one (0 = the nearest), so thin bars and leaves win over the gaps. */
const NEAR = 0.15;
/** Clutter takes a depth only with this much surface around it, and a gap of sky only when it's
 * enclosed (SKY_ENCLOSED): a gap between leaves, not the sky along a roof's edge or through an arch. */
const MIN_SURFACE = 0.4, SKY_ENCLOSED = 0.7;

const jump = (a: number, b: number) => (a > 0) !== (b > 0) || (a > 0 && Math.abs(a - b) / Math.min(a, b) > JUMP);

/** The clutter mask: 1 where the depth jumps CROSSINGS or more times along WINDOW px. */
export function clutterMask(dist: Float32Array, w = W, h = H): Uint8Array {
  // jumps between each pixel and its right / lower neighbour, as running sums along rows / columns
  const lent = lentSoFar(), across = lend('Uint16Array', (w + 1) * h), down = lend('Uint16Array', w * (h + 1));
  for (let y = 0; y < h; y++) {
    const o = y * w;
    for (let x = 0; x < w; x++) across[y * (w + 1) + x + 1] = across[y * (w + 1) + x] + (jump(dist[o + x], dist[o + (x + 1) % w]) ? 1 : 0);
  }
  for (let y = 0; y < h; y++) for (let p = y * w, end = p + w; p < end; p++) down[p + w] = down[p] + (y + 1 < h && jump(dist[p], dist[p + w]) ? 1 : 0);
  const half = WINDOW >> 1, out = lend('Uint8Array', w * h);
  // jumps along the row through each pixel, and along its column (clamped at the ends; rows wrap
  // in a panorama but the few px at the seam don't matter here)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const x0 = Math.max(0, x - half), x1 = Math.min(w, x + half);
    const y0 = Math.max(0, y - half), y1 = Math.min(h, y + half);
    const a = across[y * (w + 1) + x1] - across[y * (w + 1) + x0];
    const d = down[y1 * w + x] - down[y0 * w + x];
    if (a >= CROSSINGS || d >= CROSSINGS) out[y * w + x] = 1;
  }
  // a line through clutter can pass between two jumps: grow the mask a little so it holds together
  const mask = grow(out, w, h, 4);
  giveBack(lent);
  return mask;
}

function grow(m: Uint8Array, w: number, h: number, r: number): Uint8Array {
  const lent = lentSoFar(), t = lend('Uint8Array', m.length), o = new Uint8Array(m.length);
  // how many there are within r, kept up to date from one pixel to the next: along each row (it goes round) ...
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let n = 0;
    for (let k = -r; k <= r; k++) n += m[row + (k + w) % w];
    for (let x = 0; x < w; x++) {
      if (n) t[row + x] = 1;
      n += m[row + (x + r + 1) % w] - m[row + (x - r + w) % w];
    }
  }
  // ... then down all columns at once
  const n = new Uint8Array(w);
  for (let y = 0; y < Math.min(r, h); y++) for (let x = 0; x < w; x++) n[x] += t[y * w + x];
  for (let y = 0; y < h; y++) {
    const into = y + r < h ? (y + r) * w : -1, out = y - r - 1 >= 0 ? (y - r - 1) * w : -1;
    for (let x = 0; x < w; x++) {
      if (into >= 0) n[x] += t[into + x];
      if (out >= 0) n[x] -= t[out + x];
      if (n[x]) o[y * w + x] = 1;
    }
  }
  giveBack(lent);
  return o;
}

/** Make clutter one surface (see the top), in place. Returns how many px changed. */
export function smoothClutter(dist: Float32Array, w = W, h = H, src = dist.slice()): number {
  const mask = clutterMask(dist, w, h);
  const vals = new Float32Array((2 * MEDIAN_R + 1) ** 2);
  let changed = 0;
  // one value per 2x2 block (it's a smooth stand-in for the canopy: full resolution isn't needed, and
  // this runs on a phone as the place opens)
  for (let y = 0; y < h; y += 2) for (let x = 0; x < w; x += 2) {
    const p = y * w + x, q = p + 1, r = p + w, s = r + 1, bottom = y + 1 < h;
    if (!(mask[p] || mask[q] || (bottom && (mask[r] || mask[s])))) continue;
    let n = 0, all = 0;
    for (let dy = -MEDIAN_R; dy <= MEDIAN_R; dy += 2) {
      const yy = y + dy;
      if (yy < 0 || yy >= h) continue;
      for (let dx = -MEDIAN_R; dx <= MEDIAN_R; dx += 2) {
        all++;
        const v = src[yy * w + (x + dx + w) % w];
        if (v > 0) vals[n++] = v;
      }
    }
    if (n < all * MIN_SURFACE) continue; // mostly sky: leave it (a canopy's edge against open sky)
    const m = vals.subarray(0, n).sort()[Math.floor(n * NEAR)];
    for (const k of bottom ? [p, q, r, s] : [p, q]) {
      if (!mask[k] || dist[k] === m || (!(src[k] > 0) && n < all * SKY_ENCLOSED)) continue;
      dist[k] = m;
      changed++;
    }
  }
  return changed;
}

/** Busy: this share or more of the px around (BUSY_R) sit beside a jump. */
const BUSY = 0.22, BUSY_R = 20;
/**
 * Where it's leaves or railings through and through, not a lamp post with a sign beside it: only a
 * stroke that starts there paints on the smoothed surface (smoothClutter). Any other stroke gets the
 * depth as it is, where a post is as thin as it is in the photo and the wall goes on behind it.
 */
export function busyMask(dist: Float32Array, w = W, h = H): Uint8Array {
  const lent = lentSoFar(), sum = lend('Float32Array', (w + 1) * (h + 1)), out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    let row = 0;
    for (let x = 0; x < w; x++) {
      const p = y * w + x, d = dist[p];
      if (jump(d, dist[y * w + (x + 1) % w]) || (y + 1 < h && jump(d, dist[p + w]))) row++;
      sum[(y + 1) * (w + 1) + x + 1] = sum[y * (w + 1) + x + 1] + row;
    }
  }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const x0 = Math.max(0, x - BUSY_R), x1 = Math.min(w, x + BUSY_R + 1), y0 = Math.max(0, y - BUSY_R), y1 = Math.min(h, y + BUSY_R + 1);
    const n = sum[y1 * (w + 1) + x1] - sum[y0 * (w + 1) + x1] - sum[y1 * (w + 1) + x0] + sum[y0 * (w + 1) + x0];
    if (n >= BUSY * (x1 - x0) * (y1 - y0)) out[y * w + x] = 1;
  }
  giveBack(lent);
  return out;
}
