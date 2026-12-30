/**
 * Photos for the GPU, a strip at a time. Handing a texture a whole 4096 x 2048 photo unpacks it on the
 * page's thread and copies 32 MB there: a frame of 50 to 300 ms. Instead a worker unpacks it and cuts it
 * into strips (`cut`), and they go up a few ms a frame. In workers only: no DOM.
 */

/** `y`: where in the picture this strip goes, rows down (or, `flipped`, rows up: as WebGL's flipped textures have them). */
export interface Strip { bitmap: ImageBitmap; y: number; width: number; height: number }

const ROWS = 256;

export async function cut(whole: ImageBitmap, flipped: boolean, each: (strip: Strip) => void): Promise<void> {
  const { width, height } = whole;
  for (let y = 0; y < height; y += ROWS) {
    const rows = Math.min(ROWS, height - y);
    let bitmap = await createImageBitmap(whole, 0, y, width, rows);
    if (flipped) {
      // (in a step of its own: asked for both at once, Safari turns the whole photo over first and then cuts,
      // so every strip came from the wrong end of it)
      const cutOut = bitmap;
      bitmap = await createImageBitmap(cutOut, { imageOrientation: 'flipY' });
      cutOut.close();
    }
    each({ bitmap, y: flipped ? height - y - rows : y, width, height });
  }
}

/** Empties a new texture (bound to TEXTURE_2D) on the GPU, before strips go into it. Firefox otherwise makes
 * 32 MB of zeros on the page's thread and sends those, on the first strip. */
export function clearOnGpu(g: WebGL2RenderingContext, texture: WebGLTexture): void {
  const was = g.getParameter(g.DRAW_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null, fb = g.createFramebuffer();
  g.bindFramebuffer(g.DRAW_FRAMEBUFFER, fb);
  g.framebufferTexture2D(g.DRAW_FRAMEBUFFER, g.COLOR_ATTACHMENT0, g.TEXTURE_2D, texture, 0);
  if (g.checkFramebufferStatus(g.DRAW_FRAMEBUFFER) === g.FRAMEBUFFER_COMPLETE) g.clearBufferfv(g.COLOR, 0, [0, 0, 0, 0]);
  g.bindFramebuffer(g.DRAW_FRAMEBUFFER, was);
  g.deleteFramebuffer(fb);
}
