/**
 * A place's light for paint in one small file, light.pack: under 1 MB, where the maps it's made from come to
 * 15 (packed one by one, 7). Those have the surfaces' own pattern in the light, in full, and in another map
 * what takes it out again. What's left once it's out is smooth, and small:
 *  - base: how bright the light is, coarsely: BASE_W x BASE_H, log, 12 bits
 *  - pattern: what's finer than that, a grey picture (PaintLight.pattern)
 *  - tint: the light's colour, a picture (PaintLight.tint)
 * Within about 1% of the maps, less than the camera's grain on paint.
 *
 * Pure: scripts/pack-layers.ts makes them, paintLightWork.ts reads them.
 */
import { SURFACE_H, SURFACE_W } from './surfaceSize.ts';

export const LIGHT_PACK = 'light.pack';
export const BASE_W = 512, BASE_H = 256;
const LEVELS = 4095, HEAD = 5 * 4;

/** The file. `base`: log light; the rest as they are (`gzip`ped here: the base's differences only). */
export function joinLight(base: Float32Array, pattern: Uint8Array, tint: Uint8Array, gzip: (bytes: Uint8Array) => Uint8Array): Uint8Array {
  let low = Infinity, high = -Infinity;
  for (const v of base) { low = Math.min(low, v); high = Math.max(high, v); }
  const n = base.length, bytes = new Uint8Array(n * 2);
  for (let p = 0, was = 0; p < n; p++) {
    const now = Math.round(((base[p] - low) / (high - low || 1)) * LEVELS), d = now - was, z = (d << 1) ^ (d >> 31);
    bytes[p] = z; bytes[p + n] = z >> 8;
    was = now;
  }
  const packed = gzip(bytes), out = new Uint8Array(HEAD + packed.length + pattern.length + tint.length), head = new DataView(out.buffer);
  [packed.length, pattern.length, tint.length].forEach((length, k) => head.setUint32(k * 4, length, true));
  head.setFloat32(12, low, true); head.setFloat32(16, high, true);
  out.set(packed, HEAD); out.set(pattern, HEAD + packed.length); out.set(tint, HEAD + packed.length + pattern.length);
  return out;
}

/** Its parts again: `base` as joinLight has it once `gunzip`ped (openBase), and the two pictures. */
export function splitLight(file: ArrayBuffer): { base: Uint8Array; low: number; high: number; pattern: Uint8Array; tint: Uint8Array } {
  const head = new DataView(file), at = [0, 1, 2].map((k) => head.getUint32(k * 4, true));
  if (HEAD + at[0] + at[1] + at[2] !== file.byteLength) throw new Error('not a light.pack');
  const part = (from: number, length: number) => new Uint8Array(file, HEAD + from, length);
  return { base: part(0, at[0]), low: head.getFloat32(12, true), high: head.getFloat32(16, true), pattern: part(at[0], at[1]), tint: part(at[0] + at[1], at[2]) };
}

/** The base as a surface map (deep/lightMap): grey, in between its points as even as the light is. */
export function baseMap(bytes: Uint8Array, low: number, high: number): Uint16Array {
  const n = BASE_W * BASE_H, log = new Float32Array(n), out = new Uint16Array(SURFACE_W * SURFACE_H * 3);
  if (bytes.length !== n * 2) throw new Error('not a light.pack');
  for (let p = 0, v = 0; p < n; p++) {
    const z = bytes[p] | (bytes[p + n] << 8);
    log[p] = low + ((v += (z >>> 1) ^ -(z & 1)) / LEVELS) * (high - low);
  }
  const float = new Float32Array(1), bits = new Uint32Array(float.buffer), row = new Float32Array(BASE_W);
  for (let y = 0, o = 0; y < SURFACE_H; y++) {
    const by = Math.min(BASE_H - 1, Math.max(0, ((y + 0.5) * BASE_H) / SURFACE_H - 0.5)), y0 = Math.floor(by), y1 = Math.min(BASE_H - 1, y0 + 1), fy = by - y0;
    for (let x = 0; x < BASE_W; x++) row[x] = log[y0 * BASE_W + x] * (1 - fy) + log[y1 * BASE_W + x] * fy;
    for (let x = 0; x < SURFACE_W; x++, o += 3) {
      const bx = ((x + 0.5) * BASE_W) / SURFACE_W - 0.5, x0 = Math.floor(bx), fx = bx - x0;
      float[0] = Math.exp(row[(x0 + BASE_W) % BASE_W] * (1 - fx) + row[(x0 + 1) % BASE_W] * fx);
      // (as a half float: these are all between 0.0001 and 4)
      out[o] = out[o + 1] = out[o + 2] = (bits[0] + 0x1000 - 0x38000000) >>> 13;
    }
  }
  return out;
}
