/**
 * Reading a place's two big files, its depth and its light: packed (deep/packed) where they have been,
 * else as they are. Can be sent for ahead of time: while you dive to a place, they come with you.
 */
import materialData from '../data/paint-materials.json';
import { packedName, unpack } from './packed';

/** Each place's light: the name of its file (versioned), where it has one of its own. */
export const materials: Record<string, { surface: string } | undefined> = materialData;
const inFolder = (imageId: string, file: string) => `/deep-layers/${encodeURIComponent(imageId)}/${file}`;

/** Packed files sent for ahead of time, by the file's address: only their bytes, unpacked when they're wanted. */
const coming = new Map<string, Promise<ArrayBuffer | null>>();
const KEEP = 4; // two places' worth
const sentFor = new Set<string>();

const canUnpack = typeof DecompressionStream !== 'undefined';

/** The bytes, or null where there's no such file (the dev server answers a missing one with the page). */
async function bytes(url: string, priority: RequestPriority = 'auto'): Promise<ArrayBuffer | null> {
  try {
    const r = await fetch(url, { priority });
    return r.ok && !r.headers.get('content-type')?.includes('html') ? await r.arrayBuffer() : null;
  } catch { return null; }
}

/** What the paint's relief is made from (reliefWork.ts), once the depth and light are in. */
const FOR_RELIEF = ['opaque-clay2.png', 'opaque-clay2-tint.png', 'material.png', 'albedo.jpg'];

/** Send for a place's files, behind whatever else is loading. */
export function sendForPlaceFiles(imageId: string): void {
  if (!canUnpack || sentFor.has(imageId)) return;
  sentFor.add(imageId);
  for (const file of ['distance.f32', materials[imageId]?.surface ?? 'surface.f32']) {
    const url = inFolder(imageId, file);
    if (!coming.has(url)) coming.set(url, bytes(packedName(url), 'low'));
  }
  while (coming.size > KEEP) coming.delete(coming.keys().next().value!);
  // (small ones: just so the browser has them)
  for (const file of FOR_RELIEF) void bytes(inFolder(imageId, file), 'low');
}

/** One of a place's files, unpacked. `here`: on this thread (when it's a worker's already). */
export async function readPlaceFile(url: string, here = false): Promise<ArrayBuffer | null> {
  if (canUnpack) {
    const packed = await (coming.get(url) ?? bytes(packedName(url)));
    coming.delete(url);
    sentFor.delete(url.split('/').at(-2)!);
    const file = packed && await (here ? gunzip(packed).catch(() => null) : inWorker(packed));
    if (file) return file;
  }
  return bytes(url);
}

export async function gunzip(packed: ArrayBuffer): Promise<ArrayBuffer> {
  const stream = new Blob([packed]).stream().pipeThrough(new DecompressionStream('gzip'));
  return unpack(new Uint8Array(await new Response(stream).arrayBuffer()));
}

function inWorker(packed: ArrayBuffer): Promise<ArrayBuffer | null> {
  return new Promise((resolve) => {
    const worker = new Worker(new URL('./unpackWorker.ts', import.meta.url), { type: 'module' });
    const done = (file: ArrayBuffer | null) => { worker.terminate(); resolve(file); };
    worker.onmessage = (e: MessageEvent<ArrayBuffer | null>) => done(e.data);
    worker.onerror = () => done(null);
    worker.postMessage(packed); // (copied: a small one, and it's needed again if the worker can't start)
  });
}
