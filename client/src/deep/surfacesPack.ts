/**
 * A place's surfaces (deep/surfaces), worked out beforehand and packed into one small file, surfaces.pack: about
 * 1 MB, where the depth alone is 8. Working them out as a place opened took a second or two on a laptop, several
 * on a phone, and until then a line hung in the air.
 *  - depth: as it is (`original`), rounded to 1 part in 8,000 (a millimetre at 10 m), as its difference from its
 *    neighbours; then, where leaves and railings are one surface (`dist`), what it is there
 *  - flags: where surfaces end (steps), for each of the two, and where it's `busy`
 *  - sheets: how the directions for unfolding a stroke (sheetNormals) differ from the plain ones. Those are worked
 *    out again here: it's quick, and they'd be a third of the file.
 *
 * Pure: scripts/pack-layers.ts packs, surfacesWorker.ts unpacks. The bytes are gzipped, which does well on numbers
 * that are nearly all small, their first bytes together, then their second ones.
 */
import { computeNormals, groundRuler, type Surfaces } from './surfaces.ts';

export const SURFACES_PACK = 'surfaces.pack';

const W = 2048, H = 1024, N = W * H, NW = W / 2, M = N / 4;
/** Bits of a 32-bit float's 23 that are rounded off. */
const OFF = 10;
/** How finely a direction's difference from the plain one is kept: a degree off at most, a third as a rule. */
const STEPS = 128;
const HEAD = 8, VERSION = 1, CHANGED = 128, BUSY = 64;

const ints = (values: Float32Array): Int32Array => Int32Array.from(new Int32Array(values.buffer, values.byteOffset, values.length), (v) => (v + (1 << (OFF - 1))) >> OFF);
const floats = (rounded: Int32Array): Float32Array => { for (let p = 0; p < rounded.length; p++) rounded[p] <<= OFF; return new Float32Array(rounded.buffer); };
/** Small ones of either sign as small ones without. */
const zigzag = (v: number): number => (v << 1) ^ (v >> 31), zagzig = (z: number): number => (z >>> 1) ^ -(z & 1);
/** A difference of two rounded depths fits in 3 bytes, if it goes round. */
const in24 = (v: number): number => (v << 8) >> 8;

/** What `dist` is predicted to be where it differs: as the one above or before, if that does too, else the last one. */
const nearby = (p: number, flags: Uint8Array, a: Int32Array, last: number): number => (p >= W && flags[p - W] & CHANGED ? a[p - W] : p && flags[p - 1] & CHANGED ? a[p - 1] : last);

/** What a half-size map is at p, going by its neighbours before it: on a plane with them, but no farther than they are. */
function expected(f: Int16Array, p: number): number {
  const left = p % NW ? f[p - 1] : 0, above = p >= NW ? f[p - NW] : 0, corner = p % NW && p >= NW ? f[p - NW - 1] : 0;
  return corner >= Math.max(left, above) ? Math.min(left, above) : corner <= Math.min(left, above) ? Math.max(left, above) : left + above - corner;
}

/** Where on a square (-1 .. 1 each way) a direction is, folded out like an octahedron. Into `at`. */
function toSquare(n: Float32Array, q: number, at: Float64Array): void {
  const s = Math.abs(n[q]) + Math.abs(n[q + 1]) + Math.abs(n[q + 2]) || 1, x = n[q] / s, z = n[q + 2] / s, under = n[q + 1] < 0;
  at[0] = under ? (1 - Math.abs(z)) * (x < 0 ? -1 : 1) : x;
  at[1] = under ? (1 - Math.abs(x)) * (z < 0 ? -1 : 1) : z;
}
function fromSquare(u: number, v: number, n: Float32Array, q: number): void {
  const y = 1 - Math.abs(u) - Math.abs(v), x = y < 0 ? (1 - Math.abs(v)) * (u < 0 ? -1 : 1) : u, z = y < 0 ? (1 - Math.abs(u)) * (v < 0 ? -1 : 1) : v, l = Math.sqrt(x * x + y * y + z * z);
  n[q] = x / l; n[q + 1] = y / l; n[q + 2] = z / l;
}

/** The file's bytes, to gzip. */
export function packSurfaces(s: Surfaces): Uint8Array {
  const { detailed } = s, a = ints(s.original ?? s.dist), b = ints(s.dist), flags = new Uint8Array(N), steps = detailed?.steps ?? s.steps;
  if (a.length !== N || !steps || !s.steps || !s.sheetNormals || (detailed && !detailed.sheetNormals)) throw new Error('not all of a place\'s surfaces');
  let changed = 0;
  for (let p = 0; p < N; p++) {
    flags[p] = (steps[p] & 7) | ((s.steps[p] & 7) << 3) | (s.busy?.[p] ? BUSY : 0);
    if (a[p] !== b[p]) { flags[p] |= CHANGED; changed++; }
  }
  const out = new Uint8Array(HEAD + N * 4 + changed * 3 + M * 6), head = new DataView(out.buffer);
  head.setUint8(0, VERSION); head.setUint8(1, detailed ? 1 : 0); head.setUint32(4, changed, true);
  let at = HEAD;
  const put = (k: number, n: number, z: number) => { out[at + k] = z; out[at + n + k] = z >>> 8; out[at + 2 * n + k] = z >>> 16; };
  out.set(flags, at); at += N;
  for (let p = 0; p < N; p++) {
    const first = p % W === 0;
    put(p, N, zigzag(in24(a[p] - (first ? 0 : a[p - 1]) - (p < W ? 0 : a[p - W] - (first ? 0 : a[p - W - 1])))) & 0xffffff);
  }
  at += N * 3;
  for (let p = 0, k = 0, last = 0; p < N; p++) if (flags[p] & CHANGED) { put(k++, changed, zigzag(in24(b[p] - nearby(p, flags, b, last))) & 0xffffff); last = b[p]; }
  at += changed * 3;
  // (the plain ones from the rounded depth, as they will be here)
  const off = (depth: Int32Array, of: Uint8Array, sheet: Float32Array): [Int16Array, Int16Array] => {
    const plain = computeNormals(floats(depth.slice()), of), x = new Int16Array(M), y = new Int16Array(M), from = new Float64Array(2), to = new Float64Array(2);
    for (let p = 0; p < M; p++) { toSquare(plain, p * 3, from); toSquare(sheet, p * 3, to); x[p] = Math.round((to[0] - from[0]) * STEPS); y[p] = Math.round((to[1] - from[1]) * STEPS); }
    return [x, y];
  };
  const one = off(a, steps, (detailed ?? s).sheetNormals!), two = detailed ? off(b, s.steps, s.sheetNormals).map((v, k) => v.map((d, p) => d - one[k][p])) : [new Int16Array(M), new Int16Array(M)];
  for (const [x, y] of [one, two]) {
    for (let p = 0; p < M; p++) {
      const i = zigzag(x[p] - expected(x, p)), j = zigzag(y[p] - expected(y, p));
      out[at + p] = i; out[at + M + p] = j; out[at + 2 * M + p] = (i >>> 8) | ((j >>> 8) << 4);
    }
    at += M * 3;
  }
  return out;
}

/** The surfaces again, from the bytes gzip gives back. */
export function unpackSurfaces(bytes: Uint8Array): Surfaces {
  const started = performance.now(), head = new DataView(bytes.buffer, bytes.byteOffset), changed = bytes.length > HEAD ? head.getUint32(4, true) : 0;
  if (head.getUint8(0) !== VERSION || bytes.length !== HEAD + N * 4 + changed * 3 + M * 6) throw new Error('not a surfaces.pack');
  let at = HEAD;
  const part = (n: number): Uint8Array => bytes.subarray(at, (at += n));
  const flags = part(N), d0 = part(N), d1 = part(N), d2 = part(N), c0 = part(changed), c1 = part(changed), c2 = part(changed);
  const a = new Int32Array(N), along = new Int32Array(W); // (each column's step from the one before, as the row above had it)
  for (let r = 0, p = 0; r < H; r++) for (let c = 0, v = 0; c < W; c++, p++) a[p] = v = in24(v + (along[c] = in24(along[c] + zagzig(d0[p] | (d1[p] << 8) | (d2[p] << 16)))));
  const steps = new Uint8Array(N), own = new Uint8Array(N), busy = new Uint8Array(N), b = a.slice();
  for (let p = 0, k = 0, last = 0; p < N; p++) {
    const f = flags[p];
    steps[p] = f & 7; own[p] = (f >> 3) & 7; busy[p] = (f & BUSY) >> 6;
    if (f & CHANGED) { b[p] = last = in24(nearby(p, flags, b, last) + zagzig(c0[k] | (c1[k] << 8) | (c2[k] << 16))); k++; }
  }
  const sums = [new Int16Array(M), new Int16Array(M)];
  const directions = (depth: Float32Array, of: Uint8Array) => {
    const low = [part(M), part(M)], high = part(M), normals = computeNormals(depth, of), sheetNormals = normals.slice();
    for (const k of [0, 1]) {
      const f = new Int16Array(M), z = low[k], sum = sums[k];
      for (let p = 0; p < M; p++) { f[p] = expected(f, p) + zagzig(z[p] | (((high[p] >> (4 * k)) & 15) << 8)); sum[p] += f[p]; }
    }
    const [x, y] = sums, at = new Float64Array(2);
    for (let p = 0; p < M; p++) if (x[p] || y[p]) { toSquare(normals, p * 3, at); fromSquare(at[0] + x[p] / STEPS, at[1] + y[p] / STEPS, sheetNormals, p * 3); }
    return { normals, sheetNormals, steps: of };
  };
  const original = floats(a), first = directions(original, steps), rest = { snapped: 0, ruler: groundRuler(original, first.normals) };
  if (!head.getUint8(1)) return { dist: original, ...first, ...rest, ms: Math.round(performance.now() - started) };
  const dist = floats(b);
  return { dist, original, ...directions(dist, own), detailed: first, busy, ...rest, ms: Math.round(performance.now() - started) };
}
