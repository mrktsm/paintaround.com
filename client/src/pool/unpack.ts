/** A picture's bytes as they are: no colour management, nothing premultiplied. */
const AS_DATA = { premultiplyAlpha: 'none', colorSpaceConversion: 'none' } as const;

/** Firefox unpacks createImageBitmap's pictures on the page's thread, even when it's a worker that asks: 50 ms
 * for one of 4096 x 2048, and a place opens with eight. Its ImageDecoder does it off it, to the same pixels. */
export const FIREFOX = /firefox/i.test(navigator.userAgent);

/** Unpacks a picture, off the page's thread if called in a worker. `width`: resized to it (a 2:1 panorama). */
export async function unpack(file: Blob, { asData = false, width = 0 } = {}): Promise<ImageBitmap> {
  if (FIREFOX && typeof ImageDecoder !== 'undefined' && !width) {
    try {
      const decoder = new ImageDecoder({ data: await file.arrayBuffer(), type: file.type || 'image/jpeg', ...(asData ? { colorSpaceConversion: 'none' as const } : {}) });
      const { image } = await decoder.decode();
      try { return await createImageBitmap(image); } finally { image.close(); decoder.close(); }
    } catch { /* the usual way */ }
  }
  return createImageBitmap(file, { ...(asData ? AS_DATA : {}), ...(width ? { resizeWidth: width, resizeHeight: width / 2, resizeQuality: 'high' as const } : {}) });
}
