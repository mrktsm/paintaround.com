/** Unpacks one of a place's big files (deep/packed), off the page's thread. */
import { gunzip } from './placeFiles';

// (the worker's own scope; the webworker lib can't be referenced without retyping the whole client)
const scope = self as unknown as { postMessage(message: ArrayBuffer | null, transfer?: Transferable[]): void; onmessage: ((e: MessageEvent<ArrayBuffer>) => void) | null };

scope.onmessage = ({ data }) => {
  gunzip(data).then((file) => scope.postMessage(file, [file]), () => scope.postMessage(null));
};
