/**
 * The photo on a dive's 3D, on the GPU (dive.ts). It comes from the worker in strips and goes up a strip a
 * frame, next to the one on show, which it replaces once it's whole; the place's paint is drawn into it
 * there. All of it happens before a frame's own drawing (`work`).
 */
import type { DiveStrip, PhotoSize } from './diveWorker';
import type { DiveStage } from './diveStage';
import { clearOnGpu } from '../pool/photoStrips';
import { PAINT_LAYER } from '../../../shared/realtime';

type Painter = DiveStage['painter'];

/** A paint tile of the place's layer, or (x -1) all of it at once: your own, from leaving the place. */
export type PaintTile = { x: number; y: number; bitmap: ImageBitmap | HTMLCanvasElement };

interface Photo { tex: WebGLTexture; which: PhotoSize; width: number; height: number; rows: number; painted: number }

/** paint tiles (512 x 512) drawn in per frame */
const TILES_A_FRAME = 4;

export class DivePhoto {
  private shown: Photo | null = null;
  private coming: Photo | null = null;
  private strips: DiveStrip[] = [];
  private paint: PaintTile[] = [];
  private quad: { vao: WebGLVertexArrayObject; buffer: WebGLBuffer } | null = null;
  private half = false;
  private fullIn: () => void = () => {};
  /** the full photo is on show */
  readonly full = new Promise<void>(r => { this.fullIn = r; });

  get texture(): WebGLTexture | null { return this.shown?.tex ?? null; }
  /** Is there more to do? */
  get busy(): boolean { return this.strips.length > 0 || this.whole || this.halve || !!this.shown && this.shown.painted < this.paint.length; }
  /** all of the next one is up */
  private get whole(): boolean { return !!this.coming && this.coming.rows >= this.coming.height; }
  private get halve(): boolean { return this.half && !!this.shown && this.shown.width > 2048; }

  add(strip: DiveStrip): void { this.strips.push(strip); }
  setPaint(tiles: PaintTile[]): void { this.paint = tiles; }
  /** Keep only a half-size one from here on. */
  shrink(): void { this.half = true; }

  /** A frame's worth of work. */
  work(g: WebGL2RenderingContext, painter: Painter): void {
    const strip = this.strips.shift();
    if (strip) this.put(g, strip, painter);
    else if (this.coming && this.whole) this.finish(g, this.coming, painter);
    else if (this.shown && this.shown.painted < this.paint.length) { // (its paint came after it)
      if (this.paintInto(g, this.shown, painter)) this.mipmaps(g, this.shown);
    } else if (this.halve) this.toHalf(g);
  }

  private make(g: WebGL2RenderingContext, width: number, height: number): WebGLTexture {
    const tex = g.createTexture()!;
    g.bindTexture(g.TEXTURE_2D, tex);
    g.texStorage2D(g.TEXTURE_2D, Math.floor(Math.log2(Math.max(width, height))) + 1, g.RGBA8, width, height);
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MIN_FILTER, g.LINEAR_MIPMAP_LINEAR);
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_S, g.REPEAT);
    clearOnGpu(g, tex);
    return tex;
  }

  private put(g: WebGL2RenderingContext, { which, bitmap, y, width, height }: DiveStrip, painter: Painter): void {
    if (this.coming?.which !== which) {
      if (which === 'small' && (this.coming || this.shown)) { bitmap.close(); return; } // (the full one was quicker)
      if (this.coming) g.deleteTexture(this.coming.tex);
      this.coming = { tex: this.make(g, width, height), which, width, height, rows: 0, painted: 0 };
    }
    const c = this.coming;
    g.bindTexture(g.TEXTURE_2D, c.tex);
    g.texSubImage2D(g.TEXTURE_2D, 0, 0, y, g.RGBA, g.UNSIGNED_BYTE, bitmap);
    c.rows += bitmap.height;
    bitmap.close();
    if (c.rows >= height && which === 'small') this.finish(g, c, painter); // (small enough to do at once)
  }

  private finish(g: WebGL2RenderingContext, c: Photo, painter: Painter): void {
    if (!this.paintInto(g, c, painter)) return;
    this.mipmaps(g, c);
    if (this.shown) g.deleteTexture(this.shown.tex);
    this.shown = c;
    this.coming = null;
    if (c.which === 'full') this.fullIn();
  }

  private mipmaps(g: WebGL2RenderingContext, p: Photo): void {
    g.bindTexture(g.TEXTURE_2D, p.tex);
    g.generateMipmap(g.TEXTURE_2D);
  }

  /** Draws the next few paint tiles into it; true once they're all in. */
  private paintInto(g: WebGL2RenderingContext, p: Photo, { program, at }: Painter): boolean {
    if (p.painted >= this.paint.length) return true;
    const { vao } = this.quad ??= makeQuad(g);
    const fb = g.createFramebuffer();
    g.bindFramebuffer(g.FRAMEBUFFER, fb);
    g.framebufferTexture2D(g.FRAMEBUFFER, g.COLOR_ATTACHMENT0, g.TEXTURE_2D, p.tex, 0);
    g.viewport(0, 0, p.width, p.height);
    for (const off of [g.DEPTH_TEST, g.STENCIL_TEST, g.SCISSOR_TEST, g.CULL_FACE]) g.disable(off);
    g.colorMask(true, true, true, true);
    g.enable(g.BLEND); g.blendEquation(g.FUNC_ADD); g.blendFunc(g.ONE, g.ONE_MINUS_SRC_ALPHA);
    g.useProgram(program);
    g.bindVertexArray(vao);
    g.activeTexture(g.TEXTURE0);
    g.pixelStorei(g.UNPACK_FLIP_Y_WEBGL, false);
    g.pixelStorei(g.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true); // (a canvas; a bitmap already is)
    const { width: LW, height: LH, tile: T } = PAINT_LAYER;
    for (const { x, y, bitmap } of this.paint.slice(p.painted, p.painted + TILES_A_FRAME)) {
      const t = g.createTexture();
      g.bindTexture(g.TEXTURE_2D, t);
      for (const k of [g.TEXTURE_WRAP_S, g.TEXTURE_WRAP_T]) g.texParameteri(g.TEXTURE_2D, k, g.CLAMP_TO_EDGE);
      for (const k of [g.TEXTURE_MIN_FILTER, g.TEXTURE_MAG_FILTER]) g.texParameteri(g.TEXTURE_2D, k, g.LINEAR);
      g.texImage2D(g.TEXTURE_2D, 0, g.RGBA, g.RGBA, g.UNSIGNED_BYTE, bitmap);
      if (x < 0) g.uniform4f(at.u_rect, 0, 0, 1, 1); else g.uniform4f(at.u_rect, x * T / LW, y * T / LH, T / LW, T / LH);
      g.drawArrays(g.TRIANGLE_STRIP, 0, 4);
      g.deleteTexture(t);
    }
    p.painted = Math.min(this.paint.length, p.painted + TILES_A_FRAME);
    g.pixelStorei(g.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    g.bindVertexArray(null);
    g.bindFramebuffer(g.FRAMEBUFFER, null);
    g.deleteFramebuffer(fb);
    return p.painted >= this.paint.length;
  }

  /** The half-size one is in the full one already (its first mipmap): copied out on the GPU. */
  private toHalf(g: WebGL2RenderingContext): void {
    const was = this.shown;
    if (!was) return;
    const width = was.width >> 1, height = was.height >> 1;
    const now: Photo = { ...was, tex: this.make(g, width, height), width, height };
    const from = g.createFramebuffer(), to = g.createFramebuffer();
    g.disable(g.SCISSOR_TEST);
    g.bindFramebuffer(g.READ_FRAMEBUFFER, from);
    g.framebufferTexture2D(g.READ_FRAMEBUFFER, g.COLOR_ATTACHMENT0, g.TEXTURE_2D, was.tex, 1);
    g.bindFramebuffer(g.DRAW_FRAMEBUFFER, to);
    g.framebufferTexture2D(g.DRAW_FRAMEBUFFER, g.COLOR_ATTACHMENT0, g.TEXTURE_2D, now.tex, 0);
    g.blitFramebuffer(0, 0, width, height, 0, 0, width, height, g.COLOR_BUFFER_BIT, g.NEAREST);
    g.bindFramebuffer(g.FRAMEBUFFER, null);
    g.deleteFramebuffer(from); g.deleteFramebuffer(to);
    this.mipmaps(g, now);
    g.deleteTexture(was.tex);
    this.shown = now;
  }

  dispose(g: WebGL2RenderingContext): void {
    for (const p of [this.shown, this.coming]) if (p) g.deleteTexture(p.tex);
    for (const s of this.strips) s.bitmap.close();
    if (this.quad) { g.deleteVertexArray(this.quad.vao); g.deleteBuffer(this.quad.buffer); }
    this.shown = this.coming = this.quad = null;
    this.strips = [];
  }
}

function makeQuad(g: WebGL2RenderingContext) {
  const vao = g.createVertexArray()!, buffer = g.createBuffer()!;
  g.bindVertexArray(vao);
  g.bindBuffer(g.ARRAY_BUFFER, buffer);
  g.bufferData(g.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), g.STATIC_DRAW);
  g.enableVertexAttribArray(0);
  g.vertexAttribPointer(0, 2, g.FLOAT, false, 0, 0);
  g.bindVertexArray(null);
  return { vao, buffer };
}
