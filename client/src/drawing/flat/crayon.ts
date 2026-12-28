import { CRAYON_WIDTH, mulberry32, WaxCrayon } from "../../deep/brushParts";
import type { Unprojector } from "./types";

/**
 * The crayon where a place has no 3D data: solid wax (deep/brushParts: WaxCrayon), the same as on 3D
 * surfaces. Drawn onto an offscreen canvas as points arrive, blitted every frame.
 */
export class CrayonPen {
  basicX: number = 0;
  basicY: number = 0;
  screenX: number = 0;
  screenY: number = 0;
  prevScreenX: number = 0;
  prevScreenY: number = 0;
  color: string = "#000";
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

  private _offscreen: HTMLCanvasElement;
  private _offCtx: CanvasRenderingContext2D;
  private _wax: WaxCrayon | null = null;
  /** where the wax has got to */
  private _at: [number, number] | null = null;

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
    canvasHeight?: number,
  ) {
    this.screenX = screenX;
    this.screenY = screenY;
    this.prevScreenX = screenX;
    this.prevScreenY = screenY;
    this._unprojector = unprojector;
    if (color !== undefined) this.color = color;
    if (size !== undefined) this.size = size;
    if (referenceFov !== undefined) this.referenceFov = referenceFov;

    this._offscreen = document.createElement("canvas");
    this._offscreen.width = canvasWidth || 1920;
    this._offscreen.height = canvasHeight || 1080;
    this._offCtx = this._offscreen.getContext("2d", { willReadFrequently: true })!; // (the wax is written into its pixels)

    this._updateBounds(screenX, screenY);
  }

  async initialize(): Promise<void> {
    const basic = await this._unprojector([this.screenX, this.screenY]);
    if (basic) {
      this.basicX = basic[0];
      this.basicY = basic[1];
      this._history.push({
        basicX: basic[0],
        basicY: basic[1],
        width: this.size,
      });
    }
    this._initialized = true;
  }

  private _updateBounds(x: number, y: number): void {
    const pad = this.size * CRAYON_WIDTH;
    this.minX = Math.min(this.minX, x - pad);
    this.minY = Math.min(this.minY, y - pad);
    this.maxX = Math.max(this.maxX, x + pad);
    this.maxY = Math.max(this.maxY, y + pad);
  }

  getBounds(): { minX: number; minY: number; maxX: number; maxY: number } {
    return {
      minX: this.minX,
      minY: this.minY,
      maxX: this.maxX,
      maxY: this.maxY,
    };
  }

  isStroke(): boolean {
    return Boolean(this._strokeId);
  }

  startStroke(id: string): void {
    this._strokeId = id;
  }

  private _rgb(): [number, number, number] {
    this._offCtx.fillStyle = this.color;
    const hex = String(this._offCtx.fillStyle);
    return hex.startsWith("#") ? [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as [number, number, number] : [0, 0, 0];
  }

  /** Draw on to this point. */
  private _draw(x: number, y: number, width: number): void {
    const [px, py] = this._at ?? [x, y], pad = width * 0.6 + 2, { width: W, height: H } = this._offscreen;
    const x0 = Math.max(0, Math.floor(Math.min(px, x) - pad)), y0 = Math.max(0, Math.floor(Math.min(py, y) - pad));
    const x1 = Math.min(W, Math.ceil(Math.max(px, x) + pad)), y1 = Math.min(H, Math.ceil(Math.max(py, y) + pad));
    this._at = [x, y];
    if (x1 <= x0 || y1 <= y0) return;
    this._wax ??= new WaxCrayon(this._rand, this._rgb(), width);
    const img = this._offCtx.getImageData(x0, y0, x1 - x0, y1 - y0);
    this._wax.draw(img, x0, y0, [[px, py], [x, y]], [width, width]);
    this._offCtx.putImageData(img, x0, y0);
  }

  async render(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    currentFov: number,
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
      if (newBasic && distance > 1.5) {
        this.basicX = newBasic[0];
        this.basicY = newBasic[1];
        this._history.push({
          basicX: newBasic[0],
          basicY: newBasic[1],
          width: this.size,
        });
        if (this._history.length > 500) this._history.shift();
      }
    }

    if (!this._at || Math.hypot(x - this._at[0], y - this._at[1]) > 2) this._draw(x, y, this.size * CRAYON_WIDTH * fovScale);

    ctx.drawImage(this._offscreen, 0, 0);
  }

  dispose(): void {
    this._history.length = 0;
  }

  updateColor(newColor: string): void {
    this.color = newColor;
    if (this._wax) this._wax.rgb = this._rgb();
  }
}
