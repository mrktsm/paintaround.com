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
  const across = new Uint16Array((w + 1) * h), down = new Uint16Array(w * (h + 1));
  for (let y = 0; y < h; y++) {
    const o = y * w;
    for (let x = 0; x < w; x++) across[y * (w + 1) + x + 1] = across[y * (w + 1) + x] + (jump(dist[o + x], dist[o + (x + 1) % w]) ? 1 : 0);
  }
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) down[(y + 1) * w + x] = down[y * w + x] + (y + 1 < h && jump(dist[y * w + x], dist[(y + 1) * w + x]) ? 1 : 0);
  }
  const half = WINDOW >> 1, out = new Uint8Array(w * h);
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
  return grow(out, w, h, 4);
}

function grow(m: Uint8Array, w: number, h: number, r: number): Uint8Array {
  const t = new Uint8Array(m.length), o = new Uint8Array(m.length);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let v = 0;
    for (let k = -r; k <= r && !v; k++) v = m[y * w + (x + k + w) % w];
    t[y * w + x] = v;
  }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let v = 0;
    for (let k = -r; k <= r && !v; k++) { const yy = y + k; if (yy >= 0 && yy < h) v = t[yy * w + x]; }
    o[y * w + x] = v;
  }
  return o;
}

/** Make clutter one surface (see the top), in place. Returns how many px changed. */
export function smoothClutter(dist: Float32Array, w = W, h = H): number {
  const mask = clutterMask(dist, w, h);
  const src = dist.slice();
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
