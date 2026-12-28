/**
 * The brushes that paint on a 3D surface. They draw into the stroke's flat sheet (decal space, see
 * geodesicMap) and only ever draw what's new: each frame adds the latest bit of path to a layer
 * that keeps everything before it, so a long stroke costs no more per frame than a short one.
 * Everything is synchronous and seeded, so someone watching live who feeds the same frames to the
 * same brush gets exactly the drawer's pixels.
 */
import getStroke from 'perfect-freehand';
import { BristleBrush, CRAYON_WIDTH, mulberry32, PENCIL_WIDTH, PencilLead, WaxCrayon, type Stick } from './brushParts';

export type ToolType = 'pencil' | 'marker' | 'crayon' | 'fountainPen' | 'watercolor';
export type Rect = { x0: number; y0: number; x1: number; y1: number };
type Pt = [number, number];

const SIZE = 2048; // decal canvas size (GeodesicMap.size)

/** The painted part of a stroke's sheet: a canvas that grows with the stroke. */
export class DecalLayer {
  canvas = document.createElement('canvas');
  /** kept in main memory: small draws are cheap and reading it back never waits for the GPU */
  ctx: CanvasRenderingContext2D;
  x0 = 0;
  y0 = 0;
  w = 0;
  h = 0;
  /** bumped when the canvas was reallocated (upload all of it) */
  gen = 0;
  /** decal px changed since the last upload */
  dirty: Rect | null = null;

  constructor() {
    this.ctx = this.canvas.getContext('2d', { willReadFrequently: true })!;
  }

  /** Make room for this rectangle and note it as changed. Returns it clipped to whole pixels. */
  touch(ax0: number, ay0: number, ax1: number, ay1: number): Rect {
    const x0 = Math.max(0, Math.floor(ax0)), y0 = Math.max(0, Math.floor(ay0));
    const x1 = Math.max(x0, Math.min(SIZE, Math.ceil(ax1))), y1 = Math.max(y0, Math.min(SIZE, Math.ceil(ay1)));
    if (x1 > x0 && y1 > y0) {
      if (!this.w || x0 < this.x0 || y0 < this.y0 || x1 > this.x0 + this.w || y1 > this.y0 + this.h) this.grow(x0, y0, x1, y1);
      const d = this.dirty;
      this.dirty = d ? { x0: Math.min(d.x0, x0), y0: Math.min(d.y0, y0), x1: Math.max(d.x1, x1), y1: Math.max(d.y1, y1) } : { x0, y0, x1, y1 };
    }
    return { x0, y0, x1, y1 };
  }

  private grow(x0: number, y0: number, x1: number, y1: number) {
    const empty = !this.w;
    const pad = Math.max(96, (Math.max(this.w, this.h) * 0.35) | 0);
    const snap = (v: number, up: boolean) => Math.max(0, Math.min(SIZE, (up ? Math.ceil(v / 64) : Math.floor(v / 64)) * 64));
    // grow generously, but only on the sides that ran out
    const nx0 = empty ? snap(x0 - pad, false) : x0 < this.x0 ? snap(x0 - pad, false) : this.x0;
    const ny0 = empty ? snap(y0 - pad, false) : y0 < this.y0 ? snap(y0 - pad, false) : this.y0;
    const nx1 = empty ? snap(x1 + pad, true) : x1 > this.x0 + this.w ? snap(x1 + pad, true) : this.x0 + this.w;
    const ny1 = empty ? snap(y1 + pad, true) : y1 > this.y0 + this.h ? snap(y1 + pad, true) : this.y0 + this.h;
    const next = document.createElement('canvas');
    next.width = nx1 - nx0;
    next.height = ny1 - ny0;
    const ctx = next.getContext('2d', { willReadFrequently: true })!;
    if (!empty) ctx.drawImage(this.canvas, this.x0 - nx0, this.y0 - ny0);
    ctx.setTransform(1, 0, 0, 1, -nx0, -ny0); // tools draw in decal coordinates
    this.canvas = next;
    this.ctx = ctx;
    this.x0 = nx0; this.y0 = ny0; this.w = next.width; this.h = next.height;
    this.gen++;
  }
}

export abstract class DecalTool {
  protected last: Pt = [0, 0];
  protected layer: DecalLayer;
  protected color: string;
  protected size: number;
  /** brush size (1 = usual): sizes in decal px are this much bigger; speeds are judged per brush width */
  protected scale: number;
  protected rand: () => number;
  /** spots away from the path that got paint (splatters): the surface must be opened up there */
  spots: { x: number; y: number; radius: number }[] = [];
  constructor(layer: DecalLayer, color: string, size: number, seed: number, scale = 1) {
    this.layer = layer;
    this.color = color;
    this.size = size * scale;
    this.scale = scale;
    this.rand = mulberry32(seed);
  }
  begin(x: number, y: number): void {
    this.last = [x, y];
  }
  /** This piece carries on a stroke from another surface: keep the pen's state instead of starting anew. */
  resume(prev: DecalTool): void { void prev; }
  /** One frame's worth of path: the points since the last call, in order. `seen`: how far that is as it
   * looks from here (brush px), which is what the hand's speed is judged by. `shown`: how big a brush px
   * looks there (1 = a px on screen; less far away). */
  frame(pts: Pt[], seen = Infinity, shown = 1): void {
    let dist = 0, p = this.last;
    for (const q of pts) { dist += Math.hypot(q[0] - p[0], q[1] - p[1]); p = q; }
    if (dist < 1) return;
    this.paint(pts, dist, Math.min(dist, seen), shown);
    this.last = pts[pts.length - 1];
  }
  protected abstract paint(pts: Pt[], dist: number, seen: number, shown: number): void;
}

function bounds(pts: Pt[], pad: number): [number, number, number, number] {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [x, y] of pts) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
  return [x0 - pad, y0 - pad, x1 + pad, y1 + pad];
}

/** A paint colour as numbers. */
function rgbOf(color: string): [number, number, number] {
  const c = document.createElement('canvas').getContext('2d')!;
  c.fillStyle = color;
  const hex = String(c.fillStyle);
  return hex.startsWith('#') ? [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as [number, number, number] : [0, 0, 0];
}

/** Pencil and crayon (deep/brushParts: Stick). */
abstract class StickTool extends DecalTool {
  private stick: Stick | null = null;
  private width = 0;
  protected abstract make(): Stick;
  /** how wide the line is now, `seen` as in frame() */
  protected abstract wide(seen: number): number;
  resume(prev: DecalTool): void {
    if (prev instanceof StickTool) { this.width = prev.width; this.stick = prev.stick; }
  }
  protected paint(pts: Pt[], _dist: number, seen: number, shown: number): void {
    this.stick ??= this.make();
    const to = this.wide(seen), from = this.width || this.wide(30 * this.scale);
    this.width = to;
    const r = this.layer.touch(...bounds([this.last, ...pts], Math.max(from, to) * 0.6 + 2)), w = r.x1 - r.x0, h = r.y1 - r.y0;
    if (w <= 0 || h <= 0) return;
    const ctx = this.layer.ctx, img = ctx.getImageData(r.x0 - this.layer.x0, r.y0 - this.layer.y0, w, h);
    const path = [this.last, ...pts];
    this.stick.draw(img, r.x0, r.y0, path, path.map((_, i) => from + ((to - from) * i) / pts.length), shown);
    ctx.putImageData(img, r.x0 - this.layer.x0, r.y0 - this.layer.y0);
  }
}

/** Pencil: fuller where the hand is slow. */
class PencilTool extends StickTool {
  protected make(): Stick {
    return new PencilLead(this.rand, this.color === '#000000' || this.color === 'black' ? [51, 51, 51] : rgbOf(this.color));
  }
  protected wide(seen: number): number {
    return this.size * PENCIL_WIDTH * (1.2 - 0.4 * Math.min(seen / (60 * this.scale), 1));
  }
}

/** Crayon: as wide as its wax. */
class CrayonTool extends StickTool {
  protected make(): Stick {
    return new WaxCrayon(this.rand, rgbOf(this.color), this.wide());
  }
  protected wide(): number {
    return this.size * CRAYON_WIDTH;
  }
}

/** Marker streaks: hairs come in this many shades, the darkest STREAK_DEPTH darker than the colour. */
const STREAK_SHADES = 4, STREAK_DEPTH = 0.06;

/** Fat marker: a tip of many hairs dragged along the path; fast moves throw splatters. */
class MarkerTool extends DecalTool {
  private hairs: Pt[] = [];
  /** each hair's shade (index into shades): a marker lays paint down in faint streaks along the stroke */
  private hairShade: number[] = [];
  private shades: string[] = [];
  private readonly ink: number;
  constructor(layer: DecalLayer, color: string, size: number, seed: number, scale = 1) {
    super(layer, color, size * 4, seed, scale);
    this.ink = size * scale;
    const rad = this.size * 0.5, a1 = Math.PI * 2 * this.rand();
    const n = Math.max(1, ((rad * rad * Math.PI) / this.ink) | 0);
    for (let i = 0; i < n; i++) {
      const x0 = rad * this.rand(), y0 = x0 * 0.5, a0 = Math.PI * 2 * this.rand();
      const x1 = x0 * Math.sin(a0), y1 = y0 * Math.cos(a0), c = Math.cos(a1), s = Math.sin(a1);
      this.hairs.push([x1 * c - y1 * s, x1 * s + y1 * c]);
      this.hairShade.push(Math.floor(this.rand() * STREAK_SHADES));
    }
    // a few percent darker per shade; drawn lightest first, so the streaks are the darker hairs
    const probe = document.createElement('canvas').getContext('2d')!;
    probe.fillStyle = color;
    const hex = String(probe.fillStyle);
    const rgb = hex.startsWith('#') ? [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) : null;
    for (let k = 0; k < STREAK_SHADES; k++) {
      const f = 1 - STREAK_DEPTH * k / (STREAK_SHADES - 1);
      this.shades.push(rgb ? `rgb(${rgb.map((v) => Math.round(v * f)).join(',')})` : color);
    }
  }
  protected paint(pts: Pt[], _dist: number, seen: number): void {
    const path = [this.last, ...pts];
    this.layer.touch(...bounds(path, this.size * 0.5 + this.ink));
    const ctx = this.layer.ctx;
    ctx.strokeStyle = ctx.fillStyle = this.color;
    ctx.lineCap = ctx.lineJoin = 'round';
    ctx.lineWidth = this.ink;
    for (let k = 0; k < STREAK_SHADES; k++) {
      ctx.strokeStyle = this.shades[k];
      ctx.beginPath();
      this.hairs.forEach(([hx, hy], i) => {
        if (this.hairShade[i] !== k) return;
        ctx.moveTo(path[0][0] + hx, path[0][1] + hy);
        for (let j = 1; j < path.length; j++) ctx.lineTo(path[j][0] + hx, path[j][1] + hy);
      });
      ctx.stroke();
    }
    const k = this.scale, fast = seen / k; // as at the usual size
    if (fast > 75) {
      const n = ((((fast - 75) * 0.5) | 0) * this.rand()) | 0;
      const [ex, ey] = path[path.length - 1];
      const reach = Math.min(fast - 1, 140);
      for (let i = 0; i < n; i++) {
        const r = (reach * this.rand() + 1) * k, a = Math.PI * 2 * this.rand(), radius = 5 * this.rand() * k;
        if (i >= 60) continue; // very fast flicks: enough is enough
        const x = ex + r * Math.sin(a), y = ey + r * Math.cos(a);
        this.layer.touch(x - radius - 1, y - radius - 1, x + radius + 1, y + radius + 1);
        const c = this.layer.ctx; // touch may have reallocated it
        c.fillStyle = this.color;
        c.beginPath();
        c.arc(x, y, radius, 0, Math.PI * 2);
        c.fill();
        this.spots.push({ x, y, radius });
      }
    }
  }
}

/** Fountain pen: thick when slow, thin when fast (perfect-freehand outline). */
class FountainTool extends DecalTool {
  private input: [number, number, number][] = [];
  private pressure = 0.5;
  private resumed = false;
  resume(prev: DecalTool): void {
    if (!(prev instanceof FountainTool)) return;
    this.pressure = prev.pressure;
    this.resumed = true;
    this.input.push([this.last[0], this.last[1], this.pressure]);
  }
  protected paint(pts: Pt[], _dist: number, seen: number): void {
    const size = this.size * 6;
    // perfect-freehand's own speed -> pressure curve, fed with the whole frame's movement (so a
    // frame with many points on a curve isn't taken for a slow one)
    const sp = Math.min(1, seen / size), rp = Math.min(1, 1 - sp);
    const from = this.pressure;
    this.pressure = Math.min(1, from + (rp - from) * (sp * 0.275));
    let p = this.last, changedFrom = this.input.length;
    pts.forEach((q, i) => {
      if (Math.hypot(q[0] - p[0], q[1] - p[1]) < 1) return;
      this.input.push([q[0], q[1], from + ((this.pressure - from) * (i + 1)) / pts.length]);
      p = q;
    });
    if (this.input.length < 2) return;
    // only the tail's outline changes (end taper, smoothing), so only that part is redrawn
    changedFrom = this.input.length < 24 ? 0 : Math.max(0, changedFrom - 16);
    const r = this.layer.touch(...bounds(this.input.slice(changedFrom).map((q) => [q[0], q[1]] as Pt), size * 1.2 + 2));
    const ctx = this.layer.ctx;
    const outline = getStroke(this.input, {
      size, thinning: 0.9, smoothing: 0.5, streamline: 0.5, simulatePressure: false,
      start: { taper: this.resumed ? 0 : size * 2, cap: true }, end: { taper: size * 0.5, cap: false },
    });
    if (outline.length < 2) return;
    ctx.save();
    ctx.beginPath();
    ctx.rect(r.x0, r.y0, r.x1 - r.x0, r.y1 - r.y0);
    ctx.clip();
    ctx.clearRect(r.x0, r.y0, r.x1 - r.x0, r.y1 - r.y0);
    ctx.fillStyle = this.color;
    ctx.beginPath();
    ctx.moveTo(outline[0][0], outline[0][1]);
    for (let i = 1; i < outline.length; i++) {
      const a = outline[i - 1], b = outline[i];
      ctx.quadraticCurveTo(a[0], a[1], (a[0] + b[0]) / 2, (a[1] + b[1]) / 2);
    }
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }
}

/** Paint brush: a loaded brush of bristles (deep/brushParts: BristleBrush). The tool is still called
 * 'watercolor' in saved strokes; it was one until Dec 2026. */
class BrushTool extends DecalTool {
  brush: BristleBrush | null = null;
  resume(prev: DecalTool): void {
    if (prev instanceof BrushTool && prev.brush) { this.brush = prev.brush; this.brush.moveOn(); }
  }
  protected paint(pts: Pt[], dist: number): void {
    void dist;
    this.brush ??= new BristleBrush(this.rand, rgbOf(this.color), this.size * BRUSH_WIDTH);
    const path = [this.last, ...pts];
    this.layer.touch(...bounds(path, this.brush.width * 0.75 + 4));
    this.brush.paint(this.layer.ctx, path.map(([x, y]) => ({ x, y })));
  }
}
/** the brush's width: this many times the tool's size (decal px) */
export const BRUSH_WIDTH = 12;

export function makeDecalTool(type: ToolType, layer: DecalLayer, color: string, size: number, seed: number, scale = 1): DecalTool {
  switch (type) {
    case 'marker': return new MarkerTool(layer, color, size, seed, scale);
    case 'crayon': return new CrayonTool(layer, color, size, seed, scale);
    case 'fountainPen': return new FountainTool(layer, color, size, seed, scale);
    case 'watercolor': return new BrushTool(layer, color, size, seed, scale);
    default: return new PencilTool(layer, color, size, seed, scale);
  }
}

/**
 * Drop points that lie (almost) on the line between their neighbours. Keeps the last one.
 * (On flat surfaces a whole frame becomes one straight step, like a plain mouse sample.)
 */
export function simplify(from: Pt, pts: Pt[], tol: number): number[] {
  const keep: number[] = [];
  let a = from, start = 0;
  for (let end = 1; end < pts.length; end++) {
    const b = pts[end], dx = b[0] - a[0], dy = b[1] - a[1], len = Math.hypot(dx, dy);
    let off = false;
    for (let k = start; k < end && !off; k++) {
      const px = pts[k][0] - a[0], py = pts[k][1] - a[1];
      const d = len < 1e-6 ? Math.hypot(px, py) : Math.abs(px * dy - py * dx) / len;
      const along = len < 1e-6 ? 0 : (px * dx + py * dy) / len;
      if (d > tol || along < -tol || along > len + tol) off = true;
    }
    if (off) {
      keep.push(end - 1);
      a = pts[end - 1];
      start = end;
    }
  }
  if (pts.length) keep.push(pts.length - 1);
  return keep;
}
