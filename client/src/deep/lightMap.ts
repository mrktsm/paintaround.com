import { readPlaceFile } from './placeFiles';

/**
 * A place's light for paint: linear RGB, SURFACE_W x SURFACE_H x 3. Half floats, as the batch-built
 * files have them (unpacked, it was the biggest thing a place kept in memory), or the older exports' floats.
 */
export type LightMap = Uint16Array | Float32Array;
export const SURFACE_W = 2048;
export const SURFACE_H = 1024;
const PIXELS = SURFACE_W * SURFACE_H;

/** half-float -> float lookup (all 65536 bit patterns) for .f16 paint materials */
let HALF: Float32Array | null = null;
export function halfTable(): Float32Array {
  if (HALF) return HALF;
  HALF = new Float32Array(65536);
  for (let h = 0; h < 65536; h++) {
    const sign = h & 0x8000 ? -1 : 1, exp = (h >> 10) & 0x1f, frac = h & 0x3ff;
    HALF[h] = exp === 0 ? sign * 2 ** -14 * (frac / 1024)
      : exp === 31 ? (frac ? NaN : sign * Infinity)
      : sign * 2 ** (exp - 15) * (1 + frac / 1024);
  }
  return HALF;
}

/** A light map's values as floats, for what can't take half floats. */
export function unpacked(map: LightMap): Float32Array {
  if (map instanceof Float32Array) return map;
  const table = halfTable(), out = new Float32Array(map.length);
  for (let i = 0; i < map.length; i++) out[i] = table[map[i]];
  return out;
}

/** Files may be grey float32 (one value per pixel, the older exports), RGB float32,
 * or RGB float16 (the batch-built materials, half the download); grey ones become RGB.
 * `here`: unpacked on this thread (see readPlaceFile). */
export async function readLight(url: string, here = false): Promise<LightMap | null> {
  try {
    const buffer = await readPlaceFile(url, here);
    if (!buffer) return null;
    if (buffer.byteLength === PIXELS * 6) {
      const half = new Uint16Array(buffer);
      // not finite, or below 0: not a light map (looking at every value held the page up for 25 ms)
      for (let i = 0; i < half.length; i += 61) if ((half[i] & 0x7c00) === 0x7c00 || half[i] > 0x8000) return null;
      return half;
    }
    if (buffer.byteLength !== PIXELS * 4 && buffer.byteLength !== PIXELS * 12) return null;
    const values = new Float32Array(buffer);
    if (values.some(value => !Number.isFinite(value) || value < 0)) return null;
    if (values.length === PIXELS * 3) return values;
    const rgb = new Float32Array(PIXELS * 3);
    for (let p = 0; p < PIXELS; p++) rgb[p * 3] = rgb[p * 3 + 1] = rgb[p * 3 + 2] = values[p];
    return rgb;
  } catch { return null; }
}
