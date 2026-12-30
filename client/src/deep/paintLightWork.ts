/**
 * Reads a place's light for paint: its light.pack (deep/lightPack), or where there's none the maps that's made
 * from. In a worker (paintLightWorker.ts): unpacking pictures of 4096 x 2048 and reading them through held
 * the page up, right as you arrived.
 */
import { unpack } from '../pool/unpack';
import { readLight, SURFACE_W, type LightMap } from './lightMap';
import { baseMap, splitLight } from './lightPack';
import type { PaintLight, Sheet } from './paintLight';
import { gunzipped } from './placeFiles';

export interface LightJob {
  /** its light.pack, if it has one */
  packed: ArrayBuffer | null;
  /** its photo's size */
  w: number; h: number;
  /** a phone or tablet: the pattern at half the size (40 MB less) */
  small: boolean;
  /** else: the place's folder, its surface maps (the first of these it has), and what takes their pattern out (as well) */
  files: string; surfaces: string[]; opaque: string[];
}
export interface PlaceLight { surface: LightMap; light: PaintLight }

/** The tint is this wide: colour changes slowly from place to place. */
const TINT_W = 1024;

export async function readPlaceLight(job: LightJob): Promise<PlaceLight | null> {
  const { packed, w, h } = job, patternWidth = job.small ? SURFACE_W : 0;
  if (packed) try {
    const { base, low, high, pattern, tint } = splitLight(packed);
    const picture = (bytes: Uint8Array) => new Blob([bytes as BlobPart], { type: 'image/jpeg' });
    const [flat, colour, bytes] = await Promise.all([pixels(picture(pattern), patternWidth), pixels(picture(tint)), gunzipped(base)]);
    return { surface: baseMap(bytes, low, high), light: { w, h, pattern: firstOfFour(flat), tint: colour } };
  } catch (e) { console.warn('[deep] light.pack:', e); }

  const file = (name: string) => `${job.files}/${name}`;
  let surface: LightMap | null = null;
  for (const name of job.surfaces) if ((surface = await readLight(file(name)))) break;
  if (!surface) return null;
  const light: PaintLight = { w, h };
  for (const name of job.opaque) {
    const pattern = await download(file(`${name}.png`));
    if (!pattern) continue;
    light.pattern = firstOfFour(await pixels(pattern, patternWidth));
    const tint = await download(file(`${name}-tint.png`));
    if (tint) light.tint = await pixels(tint, TINT_W);
    break;
  }
  return { surface, light };
}

/** A picture (null: there's none; the dev server answers a missing file with the page). */
async function download(url: string): Promise<Blob | null> {
  try {
    const r = await fetch(url);
    return r.ok && r.headers.get('content-type')?.startsWith('image/') ? await r.blob() : null;
  } catch { return null; }
}

/** A picture's pixels as data: its bytes as they are, no colour management (no alpha, which browsers would premultiply). */
async function pixels(file: Blob, width = 0): Promise<Sheet> {
  const bmp = await unpack(file, { asData: true, width });
  const c = new OffscreenCanvas(bmp.width, bmp.height), ctx = c.getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(bmp, 0, 0);
  bmp.close();
  const { width: w, height: h } = c, { buffer } = ctx.getImageData(0, 0, w, h).data;
  c.width = c.height = 0; // its memory goes now, not whenever the browser tidies up
  return { w, h, data: new Uint8Array(buffer) };
}

function firstOfFour({ w, h, data }: Sheet): Sheet {
  const out = new Uint8Array(w * h);
  for (let i = 0; i < out.length; i++) out[i] = data[i * 4];
  return { w, h, data: out };
}
