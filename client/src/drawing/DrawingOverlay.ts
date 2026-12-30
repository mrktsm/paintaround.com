import type { Viewer } from "mapillary-js";
import type { LookingAt } from "../../../shared/shareView";
import type { ToolType } from "../deep/decalTools";
import { reliefSoon, SMALL_DEVICE, type LightMap, type Relief } from "../deep/paintSurface";
import { loadDeepData, readyToPaint, type DeepData } from "../deep/surfaceDecal";
import type { PreviewView } from "../pool/localPreview";
import { followCamera, screenProjection, type PhotoTransform, type RenderCamera, type Subscription } from "../viewer/mapillaryInternals";
import { BrushCursor } from "./BrushCursor";
import { EarlyStrokes } from "./EarlyStrokes";
import { Eraser } from "./eraser";
import { FlatPen } from "./FlatPen";
import { LiveRoom } from "./LiveRoom";
import { PieceBaker } from "./PieceBaker";
import { track } from "../telemetry";
import type { ProjectionContext, Scene } from "./scene";
import { StrokeRenderer } from "./StrokeRenderer";
import { Strokes } from "./strokes";
import { SurfacePen } from "./SurfacePen";
import { isSky } from "./surfaceStrokes";
import { WebGLDrawingRenderer } from "./WebGLDrawingRenderer";

/** Strokes from before the 3D data was in are painted this many times as fast as they were drawn. */
const EARLY_FRAMES = 5;

/** Everything drawn over a place's photo, by you and by everyone else in it. */
export class DrawingOverlay {
  private viewer: Viewer | null = null;
  private imageId: string | null = null;
  private deep: DeepData | null = null;
  /** The same place with its surfaces worked out properly, waiting for the stroke being drawn to end. */
  private better: DeepData | null = null;
  private penDown = false;
  private onShow = false;
  /** The place's 3D data is in and worked out (or it has none): strokes can be painted. Until then they're kept. */
  private ready = false;
  private readonly early = new EarlyStrokes();
  private fov = 90;
  private camera: RenderCamera | null = null;
  private transform: PhotoTransform | null = null;
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly gpu: WebGLDrawingRenderer | null;
  /** Both canvases: drawing in progress, and everything drawn. */
  private readonly layers: HTMLCanvasElement[];

  private readonly scene: Scene;
  private readonly strokes: Strokes;
  private readonly room: LiveRoom;
  private readonly cursor: BrushCursor;
  private readonly eraser: Eraser;
  private readonly surface: SurfacePen;
  private readonly flat: FlatPen;
  private readonly renderer: StrokeRenderer;

  /** The stroke in progress: its number, where the pointer is, and whether it went anywhere. */
  private stroke = 0;
  private last: [number, number] = [0, 0];
  private moved = false;
  private strokeTool: ToolType | null = null;
  private disposed = false;
  private historyChanged: (() => void) | null = null;
  private frameId: number | null = null;
  private subscriptions: Subscription[] = [];
  private cleanUp: (() => void)[] = [];

  constructor(container: HTMLElement) {
    this.canvas = document.createElement("canvas");
    this.canvas.style.cssText = "position:absolute;top:0;left:0;width:100%;height:100%;pointer-events:none;z-index:11;opacity:0";
    container.appendChild(this.canvas);
    this.ctx = this.canvas.getContext("2d")!;
    this.gpu = this.createGpu(container);
    this.layers = this.gpu ? [this.canvas, this.gpu.getCanvas()] : [this.canvas];
    for (const c of this.layers) c.style.opacity = "0";

    this.scene = this.createScene(container);
    this.strokes = new Strokes(this.scene);
    const baker = new PieceBaker(this.scene);
    this.room = new LiveRoom(this.scene, this.strokes, baker);
    this.cursor = new BrushCursor(this.scene);
    this.eraser = new Eraser(this.scene, this.strokes, this.room.history, this.room);
    this.surface = new SurfacePen(this.scene, this.strokes, this.room, baker);
    this.flat = new FlatPen(this.scene, this.ctx, this.strokes, this.room, () => this.viewer);
    this.flat.onActive = () => this.startFrames();
    this.renderer = new StrokeRenderer(this.scene, this.ctx, this.strokes, this.surface, this.room, () => this.viewer);

    const resize = () => this.resize();
    resize();
    window.addEventListener("resize", resize);
    this.cleanUp.push(() => window.removeEventListener("resize", resize));
  }

  private createGpu(container: HTMLElement): WebGLDrawingRenderer | null {
    try {
      return new WebGLDrawingRenderer(container);
    } catch {
      return null; // no WebGL: the 2D canvas does it
    }
  }

  private createScene(container: HTMLElement): Scene {
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- read live by the getters below
    const overlay = this;
    const toPanorama = (x: number, y: number): [number, number] | null => {
      const ctx = this.projection();
      try {
        const b = ctx?.proj.canvasToBasic([x, y], ctx.container, ctx.renderCamera, ctx.transform);
        return b ? [b[0], b[1]] : null;
      } catch {
        return null;
      }
    };
    return {
      container,
      renderer: this.gpu,
      get deep() { return overlay.deep; },
      get fov() { return overlay.fov; },
      get radPerPx() { return ((overlay.fov * Math.PI) / 180) / Math.max(1, overlay.canvas.height); },
      get height() { return overlay.canvas.height; },
      projection: () => this.projection(),
      toPanorama,
      isSky: (u, v) => isSky(this.deep, u, v),
      isSkyAt: (x, y) => {
        const b = this.deep && toPanorama(x, y);
        return !!b && isSky(this.deep, b[0], b[1]);
      },
      redraw: () => void this.renderer.redraw(),
    };
  }

  private projection(): ProjectionContext | null {
    if (!this.viewer || !this.camera || !this.transform) return null;
    const p = screenProjection(this.viewer);
    return p && { proj: p.projection, container: p.container, renderCamera: this.camera, transform: this.transform };
  }

  private resize(): void {
    const rect = this.canvas.parentElement?.getBoundingClientRect();
    if (!rect) return;
    this.canvas.width = rect.width;
    this.canvas.height = rect.height;
  }

  /** The point of the panorama (basic coordinates) under a spot on the screen, as last rendered. */
  toPanorama(x: number, y: number): [number, number] | null {
    return this.scene.toPanorama(x, y);
  }

  /** Where you're looking (null: it isn't on show yet). */
  lookingAt(): LookingAt | null {
    const at = this.onShow && this.toPanorama(this.canvas.width / 2, this.canvas.height / 2);
    return at ? { u: at[0], v: at[1], zoom: -Math.log2(Math.tan((this.fov * Math.PI) / 360)) } : null;
  }

  setViewer(viewer: Viewer): void {
    this.viewer = viewer;
    const readFov = async () => { this.fov = await viewer.getFieldOfView(); };
    const moved = () => {
      this.room.peers.reproject();
      this.cursor.follow();
      this.renderer.cameraMoved();
    };
    void readFov();
    viewer.on("fov", readFov);
    // every rendered frame; pov and bearing are for when that can't be followed
    try {
      this.subscriptions = followCamera(viewer, (camera) => { this.camera = camera; moved(); }, (transform) => { this.transform = transform; });
    } catch (e) {
      console.warn("[drawing] could not follow the viewer's camera:", e);
    }
    viewer.on("pov", moved);
    viewer.on("bearing", moved);
    this.cleanUp.push(() => viewer.off("fov", readFov), () => viewer.off("pov", moved), () => viewer.off("bearing", moved));
  }

  setImageId(imageId: string): void {
    this.imageId = imageId;
    track("place_opened", { place: imageId });
    this.deep = this.better = null;
    this.ready = false;
    void loadDeepData(imageId, (data) => {
      if (this.imageId !== imageId) return;
      this.better = data;
      if (!this.penDown) this.takeBetter();
      void reliefSoon(imageId).then((relief) => { if (relief && this.imageId === imageId) this.putUpMaps(data.surface, relief); });
    }).then((data) => {
      if (this.imageId !== imageId) return;
      this.deep ??= data;
      void readyToPaint(imageId).then(() => { if (this.imageId === imageId) this.ready = true; });
      if (data) this.putUpMaps(data.surface, null);
      console.info(`[deep] ${imageId}: ${data ? "3D surface painting ON (depth + shading loaded)" : "no deep data for this panorama — strokes stay flat"}`);
    });
    this.scene.redraw();
  }

  /** The place's maps onto the GPU, a few ms a frame, before a line needs them (a phone waits until one
   * does: many who look around a place never draw, and it's 80 MB). */
  private putUpMaps(light: LightMap, relief: Relief | null): void {
    if (SMALL_DEVICE || !this.gpu) return;
    const image = this.imageId, gpu = this.gpu;
    const step = () => { if (!this.disposed && this.imageId === image && !gpu.prepare(light, relief, 3)) requestAnimationFrame(step); };
    requestAnimationFrame(step);
  }

  /** Use the place's surfaces as worked out properly: between strokes, so none changes halfway. */
  private takeBetter(): void {
    this.deep = this.better ?? this.deep;
    this.better = null;
  }

  // ── Drawing ──

  /** `size`: how much bigger than usual. */
  startStroke(x: number, y: number, color: string, lineWidth: number, toolType: ToolType, size = 1): void {
    if (!this.viewer) return;
    if (this.ready && !this.early.busy) return this.begin(x, y, color, lineWidth, toolType, size);
    const at = this.scene.toPanorama(x, y);
    if (!at) return;
    this.last = [x, y];
    for (const c of this.layers) c.style.opacity = "1";
    this.early.start(at, { color, lineWidth, toolType, size, fov: this.fov });
    this.historyChanged?.();
    this.startFrames();
  }

  private begin(x: number, y: number, color: string, lineWidth: number, toolType: ToolType, size: number, ms = performance.now()): void {
    this.takeBetter();
    this.penDown = true;
    this.strokeTool = toolType;
    this.last = [x, y];
    this.moved = false;
    this.surface.active = null;
    if (this.scene.isSkyAt(x, y)) return; // not a surface
    this.stroke++;
    for (const c of this.layers) c.style.opacity = "1";
    if (color === "rainbow" || !this.surface.start(x, y, { color, lineWidth, toolType, size }, this.stroke, ms)) {
      this.flat.start(x, y, color, lineWidth * size, toolType, this.stroke);
    } else {
      this.startFrames();
    }
  }

  addPoint(x: number, y: number): void {
    if (!this.viewer) return;
    if (Math.hypot(x - this.last[0], y - this.last[1]) < (this.surface.active || this.early.open ? 1 : 2)) return;
    this.last = [x, y];
    if (!this.early.open) return this.follow(x, y);
    const at = this.scene.toPanorama(x, y);
    if (at) this.early.point(at);
  }

  private follow(x: number, y: number, ms = performance.now()): void {
    this.moved = true;
    if (this.surface.active) this.surface.point(x, y, ms);
    else this.flat.point(x, y);
  }

  endStroke(): void {
    if (this.early.open) this.early.end();
    else this.finish();
  }

  private finish(): void {
    if (this.moved && this.imageId) track("stroke_drawn", { place: this.imageId, tool: this.strokeTool ?? "unknown", on_3d: !!this.surface.active });
    if (this.surface.active) this.surface.end(this.moved);
    else this.flat.end();
    this.penDown = false;
    this.takeBetter();
  }

  /** The stroke being drawn wasn't meant. */
  cancelStroke(): void {
    const early = this.early.open;
    if (early) {
      this.early.remove(early);
      this.historyChanged?.();
      if (!early.begun) return;
    }
    if (this.surface.active) this.room.history.cancel(() => this.surface.end(this.moved));
    else this.flat.cancel();
    this.penDown = false;
    this.takeBetter();
  }

  /** Nor was the eraser gesture. */
  cancelErase(): void {
    this.room.history.cancel(() => this.eraser.finish());
  }

  /** Paint some more of the first stroke drawn before the 3D data was in. */
  private paintEarly(): void {
    const s = this.early.first;
    if (!s) return;
    // several of its frames in one of ours, each with what was drawn in it: brushes go by how far a frame takes them
    let frame = s.points[s.painted]?.ms;
    for (let n = 0, frames = 0; ; n++) {
      if (this.flat.drawing && (n || this.flat.starting)) return; // (a flat stroke takes a point a frame)
      const next = s.points[s.painted];
      if (!next) {
        this.early.remove(s); // not let go yet: it has caught up with the pointer, which paints from here on
        if (s.ended && s.begun) this.finish();
        this.historyChanged?.();
        return;
      }
      if (next.ms - frame > 1000 / 60) {
        if (++frames === EARLY_FRAMES) return;
        this.surface.advance();
        frame = next.ms;
      }
      s.painted++;
      const at = this.toScreen(next.at);
      if (!at) continue; // turned away from there meanwhile
      if (s.begun) this.follow(...at, next.ms);
      else this.begin(...at, s.color, s.lineWidth, s.toolType, s.size, next.ms);
      s.begun = true;
    }
  }

  private toScreen(at: [number, number]): [number, number] | null {
    const ctx = this.projection();
    try {
      const p = ctx?.proj.basicToCanvas(at, ctx.container, ctx.renderCamera, ctx.transform);
      return p ? [p[0], p[1]] : null;
    } catch {
      return null;
    }
  }

  /** Draw every frame until there's nothing left that changes. */
  private startFrames(): void {
    // claimed before the first frame runs: frames await, and a second loop started meanwhile would
    // draw the same brush at the same time and garble the stroke
    this.frameId ??= requestAnimationFrame(this.frame);
  }

  private readonly frame = async (): Promise<void> => {
    try {
      if (!this.surface.active && !this.flat.busy && !this.early.busy) {
        this.frameId = null;
        return await this.renderer.redraw();
      }
      this.flat.join();
      if (this.ready) this.paintEarly();
      const before = this.surface.active;
      this.surface.advance(); // paint this frame's path first, so it's on screen this frame
      const active = this.surface.active;
      if (active && active !== before) this.cursor.followStroke(active);
      await this.renderer.redraw();
      await this.flat.draw();
      this.early.draw(this.ctx, this.fov, (at) => this.toScreen(at));
    } catch (err) {
      console.error("[drawing] frame failed:", err);
    }
    this.frameId = requestAnimationFrame(this.frame);
  };

  // ── The live room, undo, eraser and cursor ──

  /** Join this panorama's live room: others' cursors and strokes appear, ours are shared. */
  subscribeToRealtime(imageId: string): void {
    this.room.join(imageId);
  }

  /** Resolves once the drawings that were already here are on screen. */
  drawingsLoaded(): Promise<void> {
    return this.room.loaded;
  }

  leaveRealtime(): void {
    this.room.leave();
  }

  /** Did we draw, undo or erase here since the last time this was asked? */
  takeOwnChanges(): boolean {
    return this.room.takeOwnChanges();
  }

  /** Called when undo or redo became available or not. */
  set onHistoryChange(f: (() => void) | null) {
    this.historyChanged = this.room.history.onChange = f;
  }

  canUndo(): boolean {
    return this.early.busy || this.room.history.canUndo();
  }

  canRedo(): boolean {
    return this.room.history.canRedo();
  }

  undo(): void {
    const early = this.early.last;
    if (!early) return this.room.history.undo();
    if (early.begun) return; // being painted right now
    this.early.remove(early);
    this.historyChanged?.();
  }

  redo(): void {
    this.room.history.redo();
  }

  eraseAt(x: number, y: number, radius: number): void {
    if (this.viewer) this.eraser.at(x, y, radius);
  }

  /** End of an eraser gesture. */
  finalizeEraser(): void {
    this.eraser.finish();
  }

  /** Show the brush outline at a screen point, and to everyone else (see BrushCursor.show). */
  updateBrushCursor(x: number, y: number, radius: number, size: number, fillColor: string | null = null): void {
    this.shareCursor(x, y, radius * size, fillColor);
    this.cursor.show(x, y, radius * size, fillColor, this.surface.active);
  }

  hideBrushCursor(): void {
    this.room.hideCursor();
    this.cursor.hide();
  }

  /**
   * Phones have no hover: while a finger draws, share the ring at the stroke's tip so others see
   * where you're painting (and how big your brush is). Your own screen shows nothing extra.
   */
  shareTouchCursor(x: number, y: number, radius: number, force = false): void {
    this.shareCursor(x, y, radius, null, force);
  }

  shareCursorHide(): void {
    this.room.hideCursor();
  }

  private shareCursor(x: number, y: number, radius: number, paint: string | null, force = false): void {
    const b = this.scene.toPanorama(x, y);
    if (!b) return;
    if (this.scene.isSkyAt(x, y)) this.room.hideCursor();
    else this.room.shareCursor(b, radius, paint, force);
  }

  /** Everything painted here as seen from this view (transparent background; ss = supersampling). */
  renderPreview(view: PreviewView, ss: number): HTMLCanvasElement | null {
    return this.renderer.preview(view, ss);
  }

  /** Show the drawings (all at once: fading them in or out broke the feeling of being there). */
  show(): void {
    this.onShow = true;
    for (const c of this.layers) c.style.opacity = "1";
    this.scene.redraw();
  }

  dispose(): void {
    this.disposed = true;
    if (this.frameId !== null) cancelAnimationFrame(this.frameId);
    this.surface.dispose();
    this.flat.dispose();
    this.renderer.dispose();
    this.cursor.dispose();
    this.room.leave();
    this.room.peers.dispose();
    for (const sub of this.subscriptions) sub.unsubscribe();
    for (const f of this.cleanUp) f();
    this.strokes.dispose();
    this.room.history.clear();
    this.gpu?.dispose();
    this.canvas.remove();
  }
}
