import { pencilWidth } from "../deep/brushParts";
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
  /** Where the pointer went (panorama coords; on screen, px, until the place is on show), and when. */
  points: { at: Point; ms: number }[];
  /** How many of them have been painted, and whether that got anywhere yet. */
  painted: number;
  begun: boolean;
  /** The pointer was let go. */
  ended: boolean;
}

/**
 * What's drawn before a place's photo and 3D data are in. It shows under the pointer straight away as a plain
 * line, and is painted onto the surfaces once they're there, stroke by stroke, just as if it was drawn then.
 * Without this the first strokes in a place did nothing.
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

  /** The place is on show, as its loading picture was: what was drawn over that is in the place now. */
  settle(fov: number, toPanorama: (x: number, y: number) => Point | null): void {
    for (const s of this.list) {
      s.fov = fov;
      s.points = s.points.flatMap(({ at, ms }) => { const b = toPanorama(...at); return b ? [{ at: b, ms }] : []; });
    }
  }

  remove(stroke: EarlyStroke): void {
    this.list = this.list.filter((s) => s !== stroke);
  }

  /** What isn't painted yet, as plain lines. `project`: where a point is on screen now. */
  draw(ctx: CanvasRenderingContext2D, fov: number, project: (at: Point) => Point | null): void {
    ctx.save();
    ctx.lineCap = ctx.lineJoin = "round";
    for (const s of this.list) {
      ctx.strokeStyle = s.color === "rainbow" ? resolveRainbowColor() : s.color;
      const scale = (s.size * s.fov) / fov, width = 2 * BRUSH_RADIUS[s.toolType] * scale;
      let last: Point | null = null, frame = s.points[0]?.ms, moved = 0, wide = pencilWidth(30);
      s.points.forEach(({ at, ms }, i) => {
        const p = project(at);
        if (ms - frame > 1000 / 60) { wide = pencilWidth(moved / scale); moved = 0; frame = ms; }
        if (p && last) moved += Math.hypot(p[0] - last[0], p[1] - last[1]);
        if (p && i >= s.painted - 1) {
          ctx.lineWidth = s.toolType === "pencil" ? width * wide : width;
          ctx.beginPath();
          ctx.moveTo(...(last && i >= s.painted ? last : p));
          ctx.lineTo(...p);
          ctx.stroke();
        }
        last = p;
      });
    }
    ctx.restore();
  }
}
