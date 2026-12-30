/**
 * A place's depth (distance.f32), packed for the way over: a seventh of the size. Each value is rounded to
 * 1 part in 130,000 (a tenth of a millimetre on a wall 10 m away) and kept as its difference from its
 * neighbours (nearly always small), and all the values' first bytes come together, then all their second
 * ones: gzip does well on that.
 *
 * Pure: scripts/pack-layers.ts packs, unpackWorker.ts unpacks.
 */
const W = 2048, H = 1024, N = W * H;
/** Bits of a 32-bit float's 23 that are rounded off. */
const OFF = 7;

/** Its name once packed. */
export const packedName = (file: string): string => `${file}.pack`;

/** What unpacking gives back. */
export function rounded(file: ArrayBuffer): ArrayBuffer {
  return Int32Array.from(new Int32Array(file), (v) => ((v + (1 << (OFF - 1))) >> OFF) << OFF).buffer;
}

/** The bytes to gzip. */
export function pack(file: ArrayBuffer): Uint8Array {
  if (file.byteLength !== N * 4) throw new Error(`not a depth file: ${file.byteLength} bytes`);
  const out = new Uint8Array(file.byteLength), a = new Int32Array(rounded(file));
  for (let r = 0, p = 0; r < H; r++) for (let c = 0; c < W; c++, p++) {
    const here = a[p] - (c ? a[p - 1] : 0), above = r ? a[p - W] - (c ? a[p - W - 1] : 0) : 0;
    const d = (here - above) | 0, z = (d << 1) ^ (d >> 31);
    for (let k = 0; k < 4; k++) out[k * N + p] = z >>> (8 * k);
  }
  return out;
}

/** The file again, from the bytes gzip gives back. */
export function unpack(bytes: Uint8Array): ArrayBuffer {
  if (bytes.length !== N * 4) throw new Error(`not a packed file: ${bytes.length} bytes`);
  const a = new Int32Array(N), b1 = bytes.subarray(N), b2 = bytes.subarray(2 * N), b3 = bytes.subarray(3 * N);
  const along = new Int32Array(W); // each column's step from the one before, as the row above had it
  for (let r = 0, p = 0; r < H; r++) for (let c = 0, v = 0; c < W; c++, p++) {
    const z = bytes[p] | (b1[p] << 8) | (b2[p] << 16) | (b3[p] << 24);
    a[p] = v = (v + (along[c] = (along[c] + ((z >>> 1) ^ -(z & 1))) | 0)) | 0;
  }
  return a.buffer;
}
