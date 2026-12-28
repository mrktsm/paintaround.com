/** Unpacks a photo for the viewer off the page's thread, in strips (photoUpload.ts). */
import { cut, type Strip } from '../pool/photoStrips';
import { unpack } from '../pool/unpack';

/** null: that was the last; false: it couldn't be done. */
export type PhotoPart = Strip | null | false;

// (the worker's own scope; the webworker lib can't be referenced without retyping the whole client)
const scope = self as unknown as { postMessage(message: PhotoPart, transfer?: Transferable[]): void; onmessage: ((e: MessageEvent<Blob>) => void) | null };

scope.onmessage = async ({ data }) => {
  try {
    const whole = await unpack(data);
    await cut(whole, true, (strip) => scope.postMessage(strip, [strip.bitmap]));
    whole.close();
    scope.postMessage(null);
  } catch {
    scope.postMessage(false);
  }
};
