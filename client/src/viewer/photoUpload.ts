import type { Viewer } from 'mapillary-js';
import { drawnAgain, onViewerContext } from './mapillaryInternals';
import { clearOnGpu, type Strip } from '../pool/photoStrips';
import type { PhotoPart } from './photoWorker';

/** How long a frame may go on putting strips up, ms. */
const BUDGET_MS = 4;

/**
 * The viewer gives its photo to the GPU in one go, unpacking it on the page's thread as it does: 90 ms in
 * Chrome, 300 in Safari, right as you arrive. So when it's about to, it gets an empty texture instead, and
 * the photo, unpacked in a worker meanwhile, goes into that a strip at a time. Resolves once it's all in and drawn
 * (or at once, where that can't be done: the viewer then does it its own way).
 */
export function uploadInStrips(viewer: Viewer, photo: Promise<ArrayBuffer>, width: number): { done: Promise<void>; dispose(): void } {
  let worker: Worker | null = null, disposed = false, finished: () => void = () => {};
  const done = new Promise<void>((resolve) => { finished = resolve; });
  const dispose = () => { disposed = true; worker?.terminate(); worker = null; finished(); for (const s of strips.splice(0)) s.bitmap.close(); };
  /** unpacked and waiting; `last`: no more will come */
  const strips: Strip[] = [];
  let last = false, failed = false, wake: () => void = () => {};
  try {
    worker = new Worker(new URL('./photoWorker.ts', import.meta.url), { type: 'module' });
  } catch { dispose(); return { done, dispose }; }
  worker.onmessage = ({ data }: MessageEvent<PhotoPart>) => {
    if (data) strips.push(data);
    else { last = true; failed = data === false; worker?.terminate(); worker = null; }
    wake();
  };
  worker.onerror = () => { last = failed = true; wake(); };
  void photo.then((buffer) => worker?.postMessage(new Blob([buffer])), dispose);

  const reachable = onViewerContext(viewer, (gl) => {
    const upload = gl.texImage2D.bind(gl) as (...args: unknown[]) => void;
    let taken = false;
    gl.texImage2D = ((...args: unknown[]) => {
      const image = args[5];
      if (taken || disposed || failed || args.length !== 6 || !(image instanceof HTMLImageElement) || image.naturalWidth !== width) { upload(...args); return; }
      taken = true;
      const [target, level, internal, format, type] = args as number[], height = image.naturalHeight;
      upload(target, level, internal, width, height, 0, format, type, null);
      const texture = gl.getParameter(gl.TEXTURE_BINDING_2D) as WebGLTexture;
      if (gl instanceof WebGL2RenderingContext) clearOnGpu(gl, texture);
      /** with that texture bound, and the viewer's own state as it was afterwards (it keeps track of it) */
      const onIt = (work: () => void) => {
        const unit = gl.getParameter(gl.ACTIVE_TEXTURE) as number;
        gl.activeTexture(gl.TEXTURE0);
        const was = gl.getParameter(gl.TEXTURE_BINDING_2D) as WebGLTexture | null;
        gl.bindTexture(gl.TEXTURE_2D, texture);
        work();
        gl.bindTexture(gl.TEXTURE_2D, was);
        gl.activeTexture(unit);
      };
      const frame = () => {
        if (disposed) return;
        const until = performance.now() + BUDGET_MS;
        if (failed) {
          for (const s of strips.splice(0)) s.bitmap.close();
          onIt(() => { gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true); upload(...args); });
        } else if (strips.length) onIt(() => {
          gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false); // (they're flipped already; the viewer sets it before each upload)
          gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
          for (let s = strips.shift(); s; s = performance.now() < until ? strips.shift() : undefined) {
            gl.texSubImage2D(target, 0, 0, s.y, format, type, s.bitmap);
            s.bitmap.close();
          }
        });
        if (strips.length || !last) wake = () => { wake = () => {}; requestAnimationFrame(frame); };
        if (strips.length) wake();
        else if (last) void drawnAgain(viewer).then(finished);
      };
      requestAnimationFrame(frame);
    }) as typeof gl.texImage2D;
  });
  if (!reachable) dispose();
  return { done, dispose };
}
