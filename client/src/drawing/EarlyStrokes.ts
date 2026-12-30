import type { ToolType } from "../deep/decalTools";
import { BRUSH_RADIUS } from "../view/tools";
import { resolveRainbowColor } from "./rainbow";

type Point = [number, number];

export interface EarlyStroke {
  color: string;
  lineWidth: number;
  toolType: ToolType;
  size: number;
  /** Field of view it was begun at. */
  fov: number;
  /** Where the pointer went (panorama coords), and when. */
  points: { at: Point; ms: number }[];
  /** How many of them have been painted, and whether that got anywhere yet. */
  painted: number;
  begun: boolean;
  /** The pointer was let go. */
  ended: boolean;
}

/**
 * What's drawn before a place's 3D data is in (that can take seconds on a slow line). It shows under
 * the pointer straight away as a plain line, and is painted onto the surfaces once they're there,
 * stroke by stroke, just as if it was drawn then. Without this the first strokes in a place did nothing.
 */
export class EarlyStrokes {
  private list: EarlyStroke[] = [];

  get busy(): boolean {
    return this.list.length > 0;
  }

  /** The one to paint next. */
  get first(): EarlyStroke | undefined {
    return this.list[0];
  }

  get last(): EarlyStroke | undefined {
    return this.list.at(-1);
  }

  /** The one the pointer is still drawing. */
  get open(): EarlyStroke | null {
    const { last } = this;
    return last && !last.ended ? last : null;
  }

  start(at: Point, stroke: Pick<EarlyStroke, "color" | "lineWidth" | "toolType" | "size" | "fov">): void {
    this.list.push({ ...stroke, points: [{ at, ms: performance.now() }], painted: 0, begun: false, ended: false });
  }

  point(at: Point): void {
    this.open?.points.push({ at, ms: performance.now() });
  }

  end(): void {
    if (this.open) this.open.ended = true;
  }

  remove(stroke: EarlyStroke): void {
    this.list = this.list.filter((s) => s !== stroke);
  }

  /** What isn't painted yet, as plain lines. `project`: panorama coords -> screen px. */
  draw(ctx: CanvasRenderingContext2D, fov: number, project: (at: Point) => Point | null): void {
    ctx.save();
    ctx.lineCap = ctx.lineJoin = "round";
    for (const s of this.list) {
      ctx.strokeStyle = s.color === "rainbow" ? resolveRainbowColor() : s.color;
      ctx.lineWidth = (2 * BRUSH_RADIUS[s.toolType] * s.size * s.fov) / fov;
      ctx.beginPath();
      let on = false;
      for (const { at } of s.points.slice(Math.max(0, s.painted - 1))) {
        const p = project(at);
        if (p && on) ctx.lineTo(...p);
        else if (p) { ctx.moveTo(...p); ctx.lineTo(...p); }
        on = !!p;
      }
      ctx.stroke();
    }
    ctx.restore();
  }
}
