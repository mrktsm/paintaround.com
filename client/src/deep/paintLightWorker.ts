/** Reads a place's light for paint off the page's thread (paintLightWork.ts). */
import { readPlaceLight, type LightJob, type PlaceLight } from './paintLightWork';

// (the worker's own scope; the webworker lib can't be referenced without retyping the whole client)
const scope = self as unknown as { postMessage(message: PlaceLight | null, transfer?: Transferable[]): void; onmessage: ((e: MessageEvent<LightJob>) => void) | null };

scope.onmessage = async ({ data: job }) => {
  const found = await readPlaceLight(job).catch(() => null);
  scope.postMessage(found, found ? [found.surface, found.light.pattern?.data, found.light.tint?.data].filter((a) => a !== undefined).map((a) => a.buffer) : []);
};
