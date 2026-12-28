/**
 * What a dive needs, made off the page's thread (dive.ts), so the fall doesn't stutter: the place's 3D
 * shell, and its photos unpacked and cut into strips, which go to the GPU one a frame (a whole photo at
 * once was a frame of 50 to 100 ms, two or three times on the way down).
 */
import { cut, type Strip } from '../pool/photoStrips';
import { unpack } from '../pool/unpack';
import { buildShell, SMALL_LENGTH, type Shell } from './diveShell';

export type DiveJob =
  | { kind: 'shell'; urls: { small: string[]; full: string } }
  | { kind: 'photo'; which: PhotoSize; photo: Blob | string };
export type PhotoSize = 'small' | 'full';
export type DiveStrip = Strip & { kind: 'strip'; which: PhotoSize };
export type DiveResult =
  | { kind: 'shell'; shell: Shell }
  | DiveStrip
  /** the photo's average colour below the horizon */
  | { kind: 'ground'; colour: number[] }
  | { kind: 'failed'; what: 'shell' | PhotoSize; why: string };

// (the worker's own scope; the webworker lib can't be referenced without retyping the whole client)
const scope = self as unknown as { postMessage(message: DiveResult, transfer?: Transferable[]): void; onmessage: ((e: MessageEvent<DiveJob>) => void) | null };

/** The file, or null where there's none (the dev server answers a missing one with the page). */
async function depthFile(url: string): Promise<Float32Array | null> {
  const r = await fetch(url);
  if (!r.ok || r.headers.get('content-type')?.includes('html')) return null;
  return new Float32Array(await r.arrayBuffer());
}

async function shell({ small, full }: { small: string[]; full: string }): Promise<void> {
  let depth: Float32Array | null = null;
  for (const url of small) if ((depth = await depthFile(url))) break;
  if (depth && depth.length !== SMALL_LENGTH) throw new Error('bad dive depth');
  depth ??= await depthFile(full);
  if (!depth) throw new Error('no depth');
  const s = buildShell(depth);
  scope.postMessage({ kind: 'shell', shell: s }, [s.pos.buffer, s.uv.buffer, s.seen.buffer, s.index.buffer]);
}

/** The photo's average colour below the horizon. */
function ground(photo: ImageBitmap): number[] {
  const c = new OffscreenCanvas(256, 128), g = c.getContext('2d', { willReadFrequently: true })!;
  g.drawImage(photo, 0, 0, 256, 128);
  const d = g.getImageData(0, 64, 256, 64).data, sum = [0, 0, 0];
  for (let i = 0; i < d.length; i += 4) for (let k = 0; k < 3; k++) sum[k] += d[i + k];
  return sum.map(v => v / (d.length / 4));
}

async function photo(which: PhotoSize, from: Blob | string): Promise<void> {
  const blob = typeof from === 'string' ? await fetch(from).then(r => { if (!r.ok) throw new Error(`no photo ${from}`); return r.blob(); }) : from;
  const whole = await unpack(blob);
  if (which === 'small') scope.postMessage({ kind: 'ground', colour: ground(whole) });
  await cut(whole, false, (strip) => scope.postMessage({ kind: 'strip', which, ...strip }, [strip.bitmap]));
  whole.close();
}

scope.onmessage = ({ data: job }) => {
  const what = job.kind === 'shell' ? 'shell' : job.which;
  (job.kind === 'shell' ? shell(job.urls) : photo(job.which, job.photo))
    .catch((e: unknown) => scope.postMessage({ kind: 'failed', what, why: String(e) }));
};
