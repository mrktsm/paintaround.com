/** Works out a place's paint relief off the page's thread (reliefWork.ts). */
import type { Relief } from './relief';
import { workOutRelief, type ReliefJob } from './reliefWork';

// (the worker's own scope; the webworker lib can't be referenced without retyping the whole client)
const scope = self as unknown as { postMessage(message: Relief | null, transfer?: Transferable[]): void; onmessage: ((e: MessageEvent<{ job: ReliefJob; on: 'gpu' | 'cpu' }>) => void) | null };

scope.onmessage = async ({ data: { job, on } }) => {
  const r = await workOutRelief(job, on).catch(() => null);
  scope.postMessage(r, r ? [r.data, r.detail?.data, r.haze?.data].filter((a) => a !== undefined).map((a) => a.buffer) : []);
};
