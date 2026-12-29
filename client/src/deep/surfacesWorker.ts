/**
 * Works out a place's surfaces (deep/surfaces) off the main thread: a second of number crunching,
 * several on a phone. The rough ones from the depth alone, and those evened out right after; the proper
 * ones with the photo and the rules.
 */
import { unpack } from '../pool/unpack';
import { evenSurfaces, roughSurfaces, workOutSurfaces, type SurfaceRules, type Surfaces } from './surfaces';

/** `even`: the rough ones evened out, in a second message. `proper`: with the photo at this url, at its own size (`width` 0) or resized; `snap`: depth edges snapped to it. */
export type SurfaceWork = { dist: Float32Array; even?: boolean; proper?: { photo: string | null; width: number; snap: boolean; rules: SurfaceRules } };
export interface Photo { w: number; h: number; rgb: Uint8Array }
/** The surfaces, and the photo's pixels they were worked out with. `more`: there's another message to come. */
export type FoundSurfaces = Surfaces & { photo?: Photo; more?: boolean };

const W = 2048, H = 1024;
// (the worker's own scope; the webworker lib can't be referenced without retyping the whole client)
const scope = self as unknown as { postMessage(message: FoundSurfaces, transfer?: Transferable[]): void; onmessage: ((e: MessageEvent<SurfaceWork>) => void) | null };

scope.onmessage = async ({ data: { dist, even, proper } }) => {
  if (even) {
    const rough = roughSurfaces(dist);
    scope.postMessage({ ...rough, more: true }); // (copied: it's needed here still)
    const s = evenSurfaces(rough);
    scope.postMessage(s, [s.dist, s.normals, s.sheetNormals!, s.steps!].map((a) => a.buffer));
    return;
  }
  const photo = (proper?.photo && await photoPixels(proper.photo, proper.width)) || undefined;
  const s: FoundSurfaces = proper ? { ...workOutSurfaces(dist, photo && proper.snap ? halve(photo) : null, proper.rules), photo } : roughSurfaces(dist);
  const all = [s.dist, s.original, s.normals, s.sheetNormals, s.steps, s.detailed?.normals, s.detailed?.sheetNormals, s.detailed?.steps, s.busy, s.photo?.rgb];
  scope.postMessage(s, all.filter((a) => a !== undefined).map((a) => a.buffer));
};

/** The photo's RGB bytes (null if it can't be read). */
async function photoPixels(url: string, width: number): Promise<Photo | null> {
  try {
    const blob = await (await fetch(url)).blob();
    const bmp = await unpack(blob, { width });
    const w = bmp.width, h = bmp.height;
    const canvas = new OffscreenCanvas(w, h), ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(bmp, 0, 0);
    bmp.close();
    const rgba = ctx.getImageData(0, 0, w, h).data, rgb = new Uint8Array(w * h * 3);
    canvas.width = canvas.height = 0; // its memory goes now, not whenever the browser tidies up
    for (let p = 0, q = 0; p < rgba.length; p += 4, q += 3) { rgb[q] = rgba[p]; rgb[q + 1] = rgba[p + 1]; rgb[q + 2] = rgba[p + 2]; }
    return { w, h, rgb };
  } catch {
    return null;
  }
}

/** The photo at the depth's size (W x H), averaging blocks (or as it is, if already that size). */
function halve(f: Photo): Uint8Array | null {
  if (f.w === W && f.h === H) return f.rgb;
  const k = f.w / W;
  if (!Number.isInteger(k) || f.h !== H * k) return null;
  const out = new Uint8Array(W * H * 3);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) for (let c = 0; c < 3; c++) {
    let acc = 0;
    for (let dy = 0; dy < k; dy++) for (let dx = 0; dx < k; dx++) acc += f.rgb[((y * k + dy) * f.w + x * k + dx) * 3 + c];
    out[(y * W + x) * 3 + c] = Math.round(acc / (k * k));
  }
  return out;
}
