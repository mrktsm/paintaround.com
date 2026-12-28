import { BristleBrush, mulberry32, type Vec2 } from "../../deep/brushParts";
import { BRUSH_WIDTH } from "../../deep/decalTools";
import type { Unprojector } from "./types";

/**
 * The paint brush where a place has no 3D data: a loaded brush of bristles (deep/brushParts:
 * BristleBrush), the same as on 3D surfaces. Painted onto an offscreen canvas as points arrive,
 * blitted every frame. (Called watercolor in saved strokes: it was one until Dec 2026.)
 */
export class WatercolorBrush {
  basicX: number = 0;
  basicY: number = 0;
  screenX: number = 0;
  screenY: number = 0;
  prevScreenX: number = 0;
  prevScreenY: number = 0;
  color: string = '#000';
  size: number = 240;
  referenceFov: number = 90;

  private _strokeId: string | null = null;
  private _unprojector: Unprojector;
  private _initialized: boolean = false;
  /** Per-stroke random source: seeded the same for the drawer and everyone watching, so a
   *  live replay of the stroke draws exactly what the drawer gets. */
  private _rand: () => number = Math.random;
  setSeed(seed: number): void {
    this._rand = mulberry32(seed);
  }
  private _history: { basicX: number; basicY: number; width: number }[] = [];
  private _screenPoints: Vec2[] = [];
  private _brush: BristleBrush | null = null;
  /** screen points already painted */
  private _painted = 0;

  private _offscreen: HTMLCanvasElement;
  private _offCtx: CanvasRenderingContext2D;
  private _dirty: boolean = false;
  private _cachedRGB: [number, number, number] | null = null;

  minX: number = Infinity;
  minY: number = Infinity;
  maxX: number = -Infinity;
  maxY: number = -Infinity;

  constructor(
    screenX: number,
    screenY: number,
    color: string,
    unprojector: Unprojector,
    size?: number,
    referenceFov?: number,
    canvasWidth?: number,
    canvasHeight?: number
  ) {
    this.screenX = screenX;
    this.screenY = screenY;
    this.prevScreenX = screenX;
    this.prevScreenY = screenY;
    this._unprojector = unprojector;
    if (color !== undefined) this.color = color;
    if (size !== undefined) this.size = size;
    if (referenceFov !== undefined) this.referenceFov = referenceFov;

    this._offscreen = document.createElement('canvas');
    this._offscreen.width = canvasWidth || 1920;
    this._offscreen.height = canvasHeight || 1080;
    this._offCtx = this._offscreen.getContext('2d', { willReadFrequently: true })!; // (the brush works on its pixels)

    this._updateBounds(screenX, screenY);
  }

  async initialize(): Promise<void> {
    const basic = await this._unprojector([this.screenX, this.screenY]);
    if (basic) {
      this.basicX = basic[0];
      this.basicY = basic[1];
      this._history.push({ basicX: basic[0], basicY: basic[1], width: this.size });
    }
    this._screenPoints.push({ x: this.screenX, y: this.screenY });
    this._initialized = true;
  }

  private _updateBounds(x: number, y: number): void {
    const pad = this.size * 8;
    this.minX = Math.min(this.minX, x - pad);
    this.minY = Math.min(this.minY, y - pad);
    this.maxX = Math.max(this.maxX, x + pad);
    this.maxY = Math.max(this.maxY, y + pad);
  }

  getBounds(): { minX: number; minY: number; maxX: number; maxY: number } {
    return { minX: this.minX, minY: this.minY, maxX: this.maxX, maxY: this.maxY };
  }

  isStroke(): boolean {
    return Boolean(this._strokeId);
  }

  startStroke(id: string): void {
    this._strokeId = id;
  }

  private _getRGB(): [number, number, number] {
    if (!this._cachedRGB) {
      const tmp = document.createElement('canvas').getContext('2d')!;
      tmp.fillStyle = this.color;
      const hex = tmp.fillStyle;
      this._cachedRGB = [
        parseInt(hex.slice(1, 3), 16),
        parseInt(hex.slice(3, 5), 16),
        parseInt(hex.slice(5, 7), 16),
      ];
    }
    return this._cachedRGB;
  }

  /** Paint the points that arrived since the last frame onto the offscreen canvas. */
  private _renderSegment(fovScale: number): void {
    this._brush ??= new BristleBrush(this._rand, this._getRGB(), this.size * BRUSH_WIDTH * fovScale);
    this._brush.paint(this._offCtx, this._screenPoints.slice(this._painted));
    this._painted = this._screenPoints.length;
    this._dirty = false;
  }

  async render(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    currentFov: number
  ): Promise<void> {
    if (!this._initialized) return;

    const isStroke = this.isStroke();
    const fovScale = this.referenceFov / currentFov;

    const dx = x - this.screenX;
    const dy = y - this.screenY;
    const distance = Math.sqrt(dx * dx + dy * dy);

    this.prevScreenX = this.screenX;
    this.prevScreenY = this.screenY;
    this.screenX = x;
    this.screenY = y;
    this._updateBounds(x, y);

    if (isStroke) {
      const newBasic = await this._unprojector([x, y]);
      if (newBasic && distance > 3) {
        this.basicX = newBasic[0];
        this.basicY = newBasic[1];
        this._history.push({
          basicX: newBasic[0],
          basicY: newBasic[1],
          width: this.size,
        });
        if (this._history.length > 500) this._history.shift();
        this._screenPoints.push({ x, y });
        this._dirty = true;
      }
    }

    if (this._dirty) {
      this._renderSegment(fovScale);
    }

    ctx.drawImage(this._offscreen, 0, 0);
  }

  dispose(): void {
    this._history.length = 0;
    this._screenPoints.length = 0;
  }

  updateColor(newColor: string): void {
    this.color = newColor;
    this._cachedRGB = null;
  }
}
