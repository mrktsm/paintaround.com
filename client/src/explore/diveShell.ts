/**
 * The 3D shell a dive falls into (dive.ts): the place's photo pushed out by its depth, as triangles.
 * Worked out in a worker (diveWorker.ts): on the page it took a frame of 80 ms, right as the dive set off.
 * Pure: no DOM.
 */

/** how high the camera was (tripod), metres: the depth is scaled so the ground below is this far */
export const EYE = 1.7;
export const SKY_M = 1500;
const DW = 2048, DH = 1024;
const GW = 512, GH = GW / 2;
/** nothing here is taller than this, metres */
const ROOF_M = 32;
/** where there's a roof, what's higher than this is drawn apart (see Shell.ceiling), metres */
const CUTAWAY_M = 4;

export interface Shell {
  pos: Float32Array; uv: Float32Array; seen: Float32Array;
  /** triangles: `count` indices of surfaces, then `curtains`, then `ceiling`, then `beams` */
  index: Uint32Array; count: number; curtains: number;
  /** what's overhead, walls up there too: drawn only from the side the photo saw it from. Seen from above,
   * a roof is the photo's ceiling inside out, over everything; without it you look down into the room, and
   * once you're under it it's there. */
  ceiling: number;
  /** curtains up in a closed roof (from a beam to the ceiling behind it): drawn once you're under it. From
   * above they're a fan of streaks over everything. */
  beams: number;
  /** how high the roof straight overhead is, metres (null: the sky is) */
  roofM: number | null;
}

/** The small file made for dives (scripts/dive-depth.mjs, 0.5 MB): the ground's distance, then one per corner. */
export const SMALL_LENGTH = 1 + (GW + 1) * (GH + 1);

/** `depth`: the small file, or the full one (2048 x 1024). */
export function buildShell(depth: Float32Array): Shell {
  let at: (i: number, j: number) => number, down: number;
  if (depth.length === SMALL_LENGTH) {
    down = depth[0];
    at = (i, j) => depth[1 + j * (GW + 1) + i];
  } else {
    if (depth.length !== DW * DH) throw new Error('bad depth');
    const below: number[] = [];
    for (let y = Math.floor(DH * 0.97); y < DH; y++) for (let x = 0; x < DW; x += 8) if (depth[y * DW + x] > 0) below.push(depth[y * DW + x]);
    down = median(below) ?? EYE;
    at = (i, j) => depth[Math.min(DH - 1, Math.floor(Math.min(j / GH, 0.9999) * DH)) * DW + (Math.floor((i / GW) * DW) % DW)];
  }
  // scale: the ground straight below is EYE away
  const k = EYE / down;
  const n = (GW + 1) * (GH + 1);
  const pos = new Float32Array(n * 3), uv = new Float32Array(n * 2), r = new Float32Array(n);
  for (let j = 0; j <= GH; j++) for (let i = 0; i <= GW; i++) {
    const p = j * (GW + 1) + i, u = i / GW, v = j / GH;
    const d0 = at(i, j);
    const lon = u * 2 * Math.PI - Math.PI, lat = Math.PI / 2 - v * Math.PI, c = Math.cos(lat);
    // far above any roof here (depth noise where buildings meet the sky): part of the sky
    const d = d0 > 0 && Math.sin(lat) * d0 * k + EYE > ROOF_M ? 0 : d0;
    const range = d > 0 ? d * k : SKY_M;
    pos[p * 3] = c * Math.sin(lon) * range; pos[p * 3 + 1] = c * Math.cos(lon) * range; pos[p * 3 + 2] = Math.sin(lat) * range + EYE;
    uv[p * 2] = u; uv[p * 2 + 1] = v;
    r[p] = d > 0 ? range : -1;
  }
  // how squarely the photo saw each point (1: face on, 0: edge on): edge-on bits are a few pixels
  // stretched over metres, fine from the photo's spot, spikes from anywhere else
  const seen = new Float32Array(n).fill(1);
  for (let j = 1; j < GH; j++) for (let i = 0; i <= GW; i++) {
    const q = j * (GW + 1) + i;
    if (r[q] < 0) continue;
    const a = q * 3, b = (j * (GW + 1) + ((i + 1) % (GW + 1))) * 3, c = ((j + 1) * (GW + 1) + i) * 3;
    const ax = pos[a], ay = pos[a + 1], az = pos[a + 2] - EYE;
    const ux = pos[b] - ax, uy = pos[b + 1] - ay, uz = pos[b + 2] - EYE - az, vx = pos[c] - ax, vy = pos[c + 1] - ay, vz = pos[c + 2] - EYE - az;
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const nl = Math.hypot(nx, ny, nz), al = Math.hypot(ax, ay, az);
    if (nl > 0 && al > 0) seen[q] = Math.abs(nx * ax + ny * ay + nz * az) / (nl * al);
  }

  // what's overhead: `cover` the share of the upper half's top 45 degrees that isn't sky, `above` straight up
  const overhead: number[] = [], above: number[] = [];
  let looked = 0, lookedUp = 0;
  for (let j = 0; j < GH / 4; j++) for (let i = 0; i < GW; i += 2) {
    const q = j * (GW + 1) + i, top = j < GH / 12;
    looked++; if (top) lookedUp++;
    if (r[q] < 0) continue;
    overhead.push(pos[q * 3 + 2]);
    if (top) above.push(pos[q * 3 + 2]);
  }
  const closed = overhead.length > looked * 0.9, roofed = closed || above.length > lookedUp * 0.5;
  // the ceiling's lowest part, and the roof straight up (the dive comes down through that)
  overhead.sort((x, y) => x - y);
  const lowest = overhead[Math.floor(overhead.length * 0.1)] ?? CUTAWAY_M;
  const roofM = roofed ? Math.max(lowest, median(above) ?? lowest) : null;
  // cut under a low ceiling too (a subway's, 3 m up)
  const cut = roofed ? Math.min(CUTAWAY_M, lowest - 0.4) : Infinity;

  // surfaces first, then curtains (triangles across depth jumps: they fill what the photo couldn't
  // see, only drawn near the spot; from the spot itself they're invisible), then what's overhead
  const surf = new Uint32Array(GW * GH * 6), jumps = new Uint32Array(GW * GH * 6), ceil = new Uint32Array(GW * GH * 6), across = new Uint32Array(GW * GH * 6);
  let ns = 0, nj = 0, nc = 0, nb = 0;
  const ok = (a: number, b: number, c: number) => {
    const ra = r[a], rb = r[b], rc = r[c];
    if (ra < 0 && rb < 0 && rc < 0) return true; // sky
    if (ra < 0 || rb < 0 || rc < 0) return false; // sky against something: a jump
    return Math.max(ra, rb, rc) / Math.min(ra, rb, rc) < 1.25;
  };
  const high = (q: number) => r[q] > 0 && pos[q * 3 + 2] > cut;
  // (every triangle runs counterclockwise as the photo saw it: that's its front)
  const tri = (a: number, b: number, c: number) => {
    const whole = ok(a, b, c), up = high(a) || high(b) || high(c);
    if (up && whole) { ceil[nc++] = a; ceil[nc++] = b; ceil[nc++] = c; }
    // (under trees or an arch, with sky around it, what's across a jump waits like any other curtain:
    // from a leaf to the sky 1.5 km behind it was a fan of streaks all the way down, Dec 2026)
    else if (up && closed) { across[nb++] = a; across[nb++] = b; across[nb++] = c; }
    else if (whole) { surf[ns++] = a; surf[ns++] = b; surf[ns++] = c; }
    else { jumps[nj++] = a; jumps[nj++] = b; jumps[nj++] = c; }
  };
  for (let j = 0; j < GH; j++) for (let i = 0; i < GW; i++) {
    const a = j * (GW + 1) + i, b = a + 1, c = a + GW + 1, d = c + 1;
    tri(a, c, b); tri(b, c, d);
  }
  const index = new Uint32Array(ns + nj + nc + nb);
  index.set(surf.subarray(0, ns)); index.set(jumps.subarray(0, nj), ns); index.set(ceil.subarray(0, nc), ns + nj); index.set(across.subarray(0, nb), ns + nj + nc);
  return { pos, uv, seen, index, count: ns, curtains: nj, ceiling: nc, beams: nb, roofM };
}

function median(of: number[]): number | undefined {
  of.sort((a, b) => a - b);
  return of[of.length >> 1];
}
