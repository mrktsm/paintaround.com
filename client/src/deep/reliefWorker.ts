/** Works out a place's paint relief (deep/relief) off the main thread: a few seconds of number
 * crunching on a phone that would otherwise freeze painting. */
import { computeRelief, type Material } from './relief';

// (the worker's own scope; the webworker lib can't be referenced without retyping the whole client)
const scope = self as unknown as { postMessage(message: unknown, transfer?: Transferable[]): void; onmessage: ((e: MessageEvent) => void) | null };

async function pixels(url: string, asData: boolean): Promise<{ w: number; h: number; px: Uint8ClampedArray } | null> {
  const r = await fetch(url);
  if (!r.ok) return null;
  const type = r.headers.get('content-type') ?? '';
  if (!type.startsWith('image/')) return null; // (the dev server answers a missing file with the page)
  // data (material.png): its bytes as they are, no colour management
  const bmp = await createImageBitmap(await r.blob(), asData ? { premultiplyAlpha: 'none', colorSpaceConversion: 'none' } : {});
  const c = new OffscreenCanvas(bmp.width, bmp.height);
  const ctx = c.getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(bmp, 0, 0);
  return { w: bmp.width, h: bmp.height, px: ctx.getImageData(0, 0, bmp.width, bmp.height).data };
}

scope.onmessage = async (e: MessageEvent<{ id: number; photoUrl: string; materialUrl: string }>) => {
  const { id, photoUrl, materialUrl } = e.data;
  try {
    const [photo, mat] = await Promise.all([pixels(photoUrl, false), pixels(materialUrl, true).catch(() => null)]);
    if (!photo) { scope.postMessage({ id, relief: null }); return; }
    const relief = computeRelief(photo.px, photo.w, photo.h, mat as Material | null);
    scope.postMessage({ id, relief }, [relief.data.buffer]);
  } catch {
    scope.postMessage({ id, relief: null });
  }
};
