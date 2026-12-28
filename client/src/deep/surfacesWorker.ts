/**
 * Works out a place's surfaces (deep/surfaces) off the main thread: a second of number crunching,
 * several on a phone. The rough ones from the depth alone; the proper ones with the photo and the rules.
 */
import { roughSurfaces, workOutSurfaces, type SurfaceRules } from './surfaces';

export type SurfaceWork = { dist: Float32Array; proper?: { rgb: Uint8Array | null; rules: SurfaceRules } };

// (the worker's own scope; the webworker lib can't be referenced without retyping the whole client)
const scope = self as unknown as { postMessage(message: unknown, transfer?: Transferable[]): void; onmessage: ((e: MessageEvent) => void) | null };

scope.onmessage = ({ data: { dist, proper } }: MessageEvent<SurfaceWork>) => {
  const s = proper ? workOutSurfaces(dist, proper.rgb, proper.rules) : roughSurfaces(dist);
  const all = [s.dist, s.original, s.normals, s.sheetNormals, s.steps, s.detailed?.normals, s.detailed?.sheetNormals, s.detailed?.steps, s.busy];
  scope.postMessage(s, all.filter((a) => a !== undefined).map((a) => a.buffer));
};
