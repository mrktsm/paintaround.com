/**
 * A place's two big files, packed for the way over: a third of the size, and exactly the same numbers
 * once unpacked. Each value is kept as its difference from its neighbours (nearly always small), and
 * all the values' first bytes come together, then all their second ones: gzip does well on that.
 *
 * Which file it is goes by its size: `distance.f32` (32 bits a pixel) or `surface-….f16` (3 x 16 bits).
 * Pure: scripts/pack-layers.ts packs, unpackWorker.ts unpacks.
 */
const W = 2048, H = 1024, N = W * H;
const DEPTH = N * 4, LIGHT = N * 6;

/** Can this file be packed? */
export const packable = (bytes: number): boolean => bytes === DEPTH || bytes === LIGHT;
/** Its name once packed. */
export const packedName = (file: string): string => `${file}.pack`;

/** The bytes to gzip. */
export function pack(file: ArrayBuffer): Uint8Array {
  if (!packable(file.byteLength)) throw new Error(`not a depth or light file: ${file.byteLength} bytes`);
  const out = new Uint8Array(file.byteLength);
  if (file.byteLength === DEPTH) {
    const a = new Int32Array(file);
    for (let r = 0, p = 0; r < H; r++) for (let c = 0; c < W; c++, p++) {
      const here = a[p] - (c ? a[p - 1] : 0), above = r ? a[p - W] - (c ? a[p - W - 1] : 0) : 0;
      const d = (here - above) | 0, z = (d << 1) ^ (d >> 31);
      for (let k = 0; k < 4; k++) out[k * N + p] = z >>> (8 * k);
    }
    return out;
  }
  // red and blue as their difference from green
  const a = new Uint16Array(file), at = (p: number, k: number) => a[p * 3 + k] - (k === 1 ? 0 : a[p * 3 + 1]);
  for (let k = 0; k < 3; k++) for (let p = 0; p < N; p++) {
    const d = ((at(p, k) - (p % W ? at(p - 1, k) : 0)) << 16) >> 16, z = (d << 1) ^ (d >> 15);
    out[k * N + p] = z;
    out[(k + 3) * N + p] = z >>> 8;
  }
  return out;
}

/** The file again, from the bytes gzip gives back. */
export function unpack(bytes: Uint8Array): ArrayBuffer {
  if (!packable(bytes.length)) throw new Error(`not a packed file: ${bytes.length} bytes`);
  if (bytes.length === DEPTH) {
    const a = new Int32Array(N), b1 = bytes.subarray(N), b2 = bytes.subarray(2 * N), b3 = bytes.subarray(3 * N);
    const along = new Int32Array(W); // each column's step from the one before, as the row above had it
    for (let r = 0, p = 0; r < H; r++) for (let c = 0, v = 0; c < W; c++, p++) {
      const z = bytes[p] | (b1[p] << 8) | (b2[p] << 16) | (b3[p] << 24);
      a[p] = v = (v + (along[c] = (along[c] + ((z >>> 1) ^ -(z & 1))) | 0)) | 0;
    }
    return a.buffer;
  }
  const a = new Uint16Array(N * 3);
  for (const k of [1, 0, 2]) {
    const low = bytes.subarray(k * N), high = bytes.subarray((k + 3) * N), green = k === 1 ? 0 : 1;
    for (let p = 0, v = 0; p < N; p++) {
      const z = low[p] | (high[p] << 8);
      v = (p % W ? v : 0) + ((z >>> 1) ^ -(z & 1));
      a[p * 3 + k] = v + green * a[p * 3 + 1];
    }
  }
  return a.buffer;
}
