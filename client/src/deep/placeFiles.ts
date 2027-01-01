/**
 * Reading a place's 3D files: its surfaces (deep/surfacesPack) and its light for paint (deep/lightPack), 2 MB in
 * all. They can be sent for ahead of time: while you dive to a place, they come with you.
 */
import materialData from '../data/paint-materials.json';
import { LIGHT_PACK } from './lightPack';
import { SURFACES_PACK } from './surfacesPack';

/** Each place's light: the name of its file (versioned), where it has one of its own. */
export const materials: Record<string, { surface: string } | undefined> = materialData;
export const inFolder = (imageId: string, file: string): string => `/deep-layers/${encodeURIComponent(imageId)}/${file}`;

/** Files sent for ahead of time, by their address: only their bytes, unpacked when they're wanted. */
const coming = new Map<string, Promise<ArrayBuffer | null>>();
const KEEP = 4; // two places' worth

const canUnpack = typeof DecompressionStream !== 'undefined';

/** The bytes, or null where there's no such file (the dev server answers a missing one with the page). */
export async function bytes(url: string, priority: RequestPriority = 'auto'): Promise<ArrayBuffer | null> {
  try {
    const r = await fetch(url, { priority });
    return r.ok && !r.headers.get('content-type')?.includes('html') ? await r.arrayBuffer() : null;
  } catch { return null; }
}

/** Send for a place's files, behind whatever else is loading. The surfaces first: a line can't do without them,
 * and there's some work on them once they're here, which the light can come during. */
export function sendForPlaceFiles(imageId: string): void {
  const surfaces = inFolder(imageId, SURFACES_PACK), light = inFolder(imageId, LIGHT_PACK);
  if (!canUnpack || coming.has(surfaces) || coming.has(light)) return;
  const first = bytes(surfaces, 'low');
  coming.set(surfaces, first);
  coming.set(light, first.then(() => bytes(light, 'low')));
  while (coming.size > KEEP) coming.delete(coming.keys().next().value!);
}

/** A packed file's bytes, sent for already or not (null: there's none, or this browser can't unpack it). */
async function packedFile(url: string): Promise<ArrayBuffer | null> {
  if (!canUnpack) return null;
  const file = await (coming.get(url) ?? bytes(url));
  coming.delete(url);
  return file;
}
export const surfacesPack = (imageId: string): Promise<ArrayBuffer | null> => packedFile(inFolder(imageId, SURFACES_PACK));
export const lightPack = (imageId: string): Promise<ArrayBuffer | null> => packedFile(inFolder(imageId, LIGHT_PACK));

export async function gunzipped(file: ArrayBuffer | Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([file as BlobPart]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
