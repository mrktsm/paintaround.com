/**
 * A place's surfaces (deep/surfaces), off the page's thread: unpacked (deep/surfacesPack), or worked out from
 * the depth and the photo where they haven't been yet. And the photo's pixels.
 */
import { unpack } from '../pool/unpack';
import { gunzipped } from './placeFiles';
import { photoForEdges, workOutSurfaces, type SurfaceRules, type Surfaces } from './surfaces';
import { unpackSurfaces } from './surfacesPack';
import { workMemory } from './workMemory';

/** `snap`: depth edges snapped to the photo. `width`: the photo resized to this (0: as it is). */
export type SurfaceWork =
  | { kind: 'unpack'; file: ArrayBuffer }
  | { kind: 'work out'; dist: Float32Array; photo: string | null; snap: boolean; rules: SurfaceRules }
  | { kind: 'photo'; photo: string; width: number };
export interface Photo { w: number; h: number; rgb: Uint8Array }

// (the worker's own scope; the webworker lib can't be referenced without retyping the whole client)
const scope = self as unknown as { postMessage(message: Surfaces | Photo | null, transfer?: Transferable[]): void; onmessage: ((e: MessageEvent<SurfaceWork>) => void) | null };

scope.onmessage = ({ data }) => {
  const sent = (found: Surfaces | Photo | null) => {
    const all = !found ? [] : 'rgb' in found ? [found.rgb] : [found, found.detailed ?? {}].flatMap((s) => Object.values(s)).filter((a) => ArrayBuffer.isView(a));
    scope.postMessage(found, [...new Set(all.map((a) => a.buffer as ArrayBuffer))]);
  };
  work(data).then(sent, (e: unknown) => { console.warn('[deep]', e); scope.postMessage(null); });
};

async function work(job: SurfaceWork): Promise<Surfaces | Photo | null> {
  if (job.kind === 'photo') return photoPixels(job.photo, job.width);
  if (job.kind === 'unpack') {
    const bytes = await gunzipped(job.file);
    return workMemory(8 * 2 ** 20, () => unpackSurfaces(bytes));
  }
  const photo = job.photo && job.snap ? await photoPixels(job.photo, 0).catch(() => null) : null;
  return workOutSurfaces(job.dist, photo && photoForEdges(photo.rgb, photo.w, photo.h), job.rules);
}

/** The photo's RGB bytes. */
async function photoPixels(url: string, width: number): Promise<Photo | null> {
  const bmp = await unpack(await (await fetch(url)).blob(), { width }), { width: w, height: h } = bmp;
  const canvas = new OffscreenCanvas(w, h), ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  ctx.drawImage(bmp, 0, 0);
  bmp.close();
  const rgba = ctx.getImageData(0, 0, w, h).data, rgb = new Uint8Array(w * h * 3);
  canvas.width = canvas.height = 0; // its memory goes now, not whenever the browser tidies up
  for (let p = 0, q = 0; p < rgba.length; p += 4, q += 3) { rgb[q] = rgba[p]; rgb[q + 1] = rgba[p + 1]; rgb[q + 2] = rgba[p + 2]; }
  return { w, h, rgb };
}
