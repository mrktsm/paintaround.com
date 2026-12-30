/**
 * A place's maps on the GPU, for painting live strokes (WebGLDrawingRenderer.drawDeepStroke): its light
 * (deep/paintLight). 80 MB as it was, put up at once, the first line in a place waited a quarter of a second. So they go up a slice at a time beforehand (`ahead`), and a line
 * started sooner than that puts up what's left.
 */
import { clearOnGpu } from '../pool/photoStrips';
import { SURFACE_H, SURFACE_W, type LightMap } from '../deep/paintSurface';
import type { Sheet as Picture } from '../deep/paintLight';

interface Sheet { key: object; w: number; h: number; data: Uint8Array | Uint16Array | Float32Array; channels: 1 | 3 | 4 }
interface Made { tex: WebGLTexture; rows: number }

const ROWS = 64;

export class PlaceTextures {
  private made = new WeakMap<object, Made>();
  private readonly gl: WebGL2RenderingContext;

  constructor(gl: WebGL2RenderingContext) { this.gl = gl; }

  /** The whole map, on the unit that's active. */
  use(sheet: Sheet): void {
    const made = this.begin(sheet);
    if (made.rows < sheet.h) this.put(sheet, made, sheet.h);
  }

  /** Put up some of these for about `ms`; true once they're all up. */
  ahead(sheets: Sheet[], ms: number): boolean {
    const until = performance.now() + ms;
    this.gl.activeTexture(this.gl.TEXTURE0);
    for (const sheet of sheets) {
      const made = this.begin(sheet);
      while (made.rows < sheet.h) {
        this.put(sheet, made, Math.min(sheet.h, made.rows + ROWS));
        if (performance.now() > until) return false;
      }
    }
    return true;
  }

  private begin(sheet: Sheet): Made {
    const gl = this.gl;
    let made = this.made.get(sheet.key);
    if (made) { gl.bindTexture(gl.TEXTURE_2D, made.tex); return made; }
    made = { tex: gl.createTexture()!, rows: 0 };
    this.made.set(sheet.key, made);
    gl.bindTexture(gl.TEXTURE_2D, made.tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    // (RGB16F is filterable in core WebGL2, 32F needs an extension; the light stays below 2.5)
    gl.texStorage2D(gl.TEXTURE_2D, 1, sheet.channels === 3 ? gl.RGB16F : sheet.channels === 4 ? gl.RGBA8 : gl.R8, sheet.w, sheet.h);
    if (sheet.channels !== 3 && sheet.h > ROWS) clearOnGpu(gl, made.tex); // (half floats can't be drawn into)
    return made;
  }

  private put({ w, data, channels }: Sheet, made: Made, to: number): void {
    const gl = this.gl;
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    const format = channels === 3 ? gl.RGB : channels === 4 ? gl.RGBA : gl.RED;
    const type = data instanceof Uint16Array ? gl.HALF_FLOAT : data instanceof Float32Array ? gl.FLOAT : gl.UNSIGNED_BYTE;
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, made.rows, w, to - made.rows, format, type, data, made.rows * w * channels);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    made.rows = to;
  }
}

export const lightSheet = (light: LightMap): Sheet => ({ key: light, w: SURFACE_W, h: SURFACE_H, data: light, channels: 3 });
export const patternSheet = (p: Picture): Sheet => ({ key: p, ...p, channels: 1 });
export const tintSheet = (t: Picture): Sheet => ({ key: t, ...t, channels: 4 });
/** Without one: nothing to take out; no colour. */
export const NO_PATTERN: Sheet = { key: {}, w: 1, h: 1, data: new Uint8Array([128]), channels: 1 };
export const NO_TINT: Sheet = { key: {}, w: 1, h: 1, data: new Uint8Array([128, 128, 128, 255]), channels: 4 };
