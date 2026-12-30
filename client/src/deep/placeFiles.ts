/**
 * Reading a place's 3D files: its depth (deep/packed) and its light for paint (deep/lightPack), 2 MB in all.
 * They can be sent for ahead of time: while you dive to a place, they come with you.
 */
import materialData from '../data/paint-materials.json';
import { LIGHT_PACK } from './lightPack';
import { packedName, unpack } from './packed';

/** Each place's light: the name of its file (versioned), where it has one of its own. */
export const materials: Record<string, { surface: string } | undefined> = materialData;
const inFolder = (imageId: string, file: string) => `/deep-layers/${encodeURIComponent(imageId)}/${file}`;

/** Files sent for ahead of time, by their address: only their bytes, unpacked when they're wanted. */
const coming = new Map<string, Promise<ArrayBuffer | null>>();
const KEEP = 4; // two places' worth
const sentFor = new Set<string>();

const canUnpack = typeof DecompressionStream !== 'undefined';

/** The bytes, or null where there's no such file (the dev server answers a missing one with the page). */
export async function bytes(url: string, priority: RequestPriority = 'auto'): Promise<ArrayBuffer | null> {
  try {
    const r = await fetch(url, { priority });
    return r.ok && !r.headers.get('content-type')?.includes('html') ? await r.arrayBuffer() : null;
  } catch { return null; }
}

/** Send for a place's files, behind whatever else is loading. The depth first: there's a second of work on it
 * once it's here, which the light can come during. */
export function sendForPlaceFiles(imageId: string): void {
  if (!canUnpack || sentFor.has(imageId)) return;
  sentFor.add(imageId);
  const depth = inFolder(imageId, packedName('distance.f32')), light = inFolder(imageId, LIGHT_PACK);
  const first = coming.get(depth) ?? bytes(depth, 'low');
  coming.set(depth, first);
  if (!coming.has(light)) coming.set(light, first.then(() => bytes(light, 'low')));
  while (coming.size > KEEP) coming.delete(coming.keys().next().value!);
}

/** A packed file's bytes, sent for already or not (null: there's none, or this browser can't unpack it). */
async function packedFile(url: string): Promise<ArrayBuffer | null> {
  if (!canUnpack) return null;
  const file = await (coming.get(url) ?? bytes(url));
  coming.delete(url);
  sentFor.delete(url.split('/').at(-2)!);
  return file;
}
/** A place's light.pack (deep/lightPack). */
export const lightPack = (imageId: string): Promise<ArrayBuffer | null> => packedFile(inFolder(imageId, LIGHT_PACK));

/** A depth file, unpacked, or as it is where it hasn't been packed. */
export async function readDepth(imageId: string, name: string): Promise<ArrayBuffer | null> {
  const url = inFolder(imageId, name), packed = await packedFile(packedName(url));
  return (packed && await inWorker(packed)) ?? bytes(url);
}

export async function gunzipped(file: ArrayBuffer | Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([file as BlobPart]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
export const gunzip = async (packed: ArrayBuffer): Promise<ArrayBuffer> => unpack(await gunzipped(packed));

function inWorker(packed: ArrayBuffer): Promise<ArrayBuffer | null> {
  return new Promise((resolve) => {
    const worker = new Worker(new URL('./unpackWorker.ts', import.meta.url), { type: 'module' });
    const done = (file: ArrayBuffer | null) => { worker.terminate(); resolve(file); };
    worker.onmessage = (e: MessageEvent<ArrayBuffer | null>) => done(e.data);
    worker.onerror = () => done(null);
    worker.postMessage(packed); // (copied: a small one, and it's needed again if the worker can't start)
  });
}
