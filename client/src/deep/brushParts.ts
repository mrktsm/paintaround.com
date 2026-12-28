/** Pieces shared by the on-screen brushes (DrawingOverlay) and the surface brushes (decalTools). */

/** Small seeded PRNG (mulberry32): same seed -> same sequence on every device. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface Vec2 {
  x: number;
  y: number;
}

function vecSub(a: Vec2, b: Vec2): Vec2 {
  return { x: a.x - b.x, y: a.y - b.y };
}
function vecAdd(a: Vec2, b: Vec2): Vec2 {
  return { x: a.x + b.x, y: a.y + b.y };
}
function vecMult(v: Vec2, s: number): Vec2 {
  return { x: v.x * s, y: v.y * s };
}
function vecMag(v: Vec2): number {
  return Math.sqrt(v.x * v.x + v.y * v.y);
}
function vecSetMag(v: Vec2, m: number): Vec2 {
  const mag = vecMag(v);
  if (mag === 0) return { x: 0, y: 0 };
  return { x: (v.x / mag) * m, y: (v.y / mag) * m };
}
function vecRotate(v: Vec2, angle: number): Vec2 {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  return { x: v.x * c - v.y * s, y: v.x * s + v.y * c };
}

/** Cubic distribution biased toward center — makes edge deformation organic. */
function wcDistribute(x: number): number {
  const t = (x - 0.5) * 1.58740105;
  return t * t * t + 0.5;
}
function wcRand(rand: () => number): number {
  return wcDistribute(rand());
}

export class WCPoly {
  vertices: Vec2[];
  modifiers: number[];
  readonly rand: () => number;

  constructor(vertices: Vec2[], modifiers?: number[], rand: () => number = Math.random) {
    this.vertices = vertices;
    this.rand = rand;
    if (modifiers) {
      this.modifiers = modifiers;
    } else {
      this.modifiers = vertices.map(() => 0.1 + this.rand() * 0.7);
    }
  }

  grow(): WCPoly {
    const grownVerts: Vec2[] = [];
    const grownMods: number[] = [];
    for (let i = 0; i < this.vertices.length; i++) {
      const j = (i + 1) % this.vertices.length;
      const v1 = this.vertices[i];
      const v2 = this.vertices[j];
      const mod = this.modifiers[i];

      const chmod = (m: number) => m + (wcRand(this.rand) - 0.5) * 0.1;

      grownVerts.push(v1);
      grownMods.push(chmod(mod));

      const segment = vecSub(v2, v1);
      const len = vecMag(segment);
      const scaled = vecMult(segment, wcRand(this.rand));
      const v = vecAdd(scaled, v1);

      const rotated = vecRotate(segment, -Math.PI / 2 + (wcRand(this.rand) - 0.5) * Math.PI / 4);
      const displaced = vecSetMag(rotated, wcRand(this.rand) * len / 2 * mod);
      v.x += displaced.x;
      v.y += displaced.y;

      grownVerts.push(v);
      grownMods.push(chmod(mod));
    }
    return new WCPoly(grownVerts, grownMods, this.rand);
  }

  draw(ctx: CanvasRenderingContext2D): void {
    if (this.vertices.length < 3) return;
    ctx.beginPath();
    ctx.moveTo(this.vertices[0].x, this.vertices[0].y);
    for (let i = 1; i < this.vertices.length; i++) {
      ctx.lineTo(this.vertices[i].x, this.vertices[i].y);
    }
    ctx.closePath();
    ctx.fill();
  }
}

/**
 * Build a closed polygon outlining a stroke path with given width.
 * Returns vertices tracing the left side forward, then right side backward.
 */
export function strokeToPolygon(points: Vec2[], width: number): Vec2[] {
  if (points.length < 2) return [];

  const left: Vec2[] = [];
  const right: Vec2[] = [];
  const halfW = width / 2;

  for (let i = 0; i < points.length; i++) {
    let dx: number, dy: number;

    if (i === 0) {
      dx = points[1].x - points[0].x;
      dy = points[1].y - points[0].y;
    } else if (i === points.length - 1) {
      dx = points[i].x - points[i - 1].x;
      dy = points[i].y - points[i - 1].y;
    } else {
      dx = points[i + 1].x - points[i - 1].x;
      dy = points[i + 1].y - points[i - 1].y;
    }

    const mag = Math.sqrt(dx * dx + dy * dy);
    if (mag === 0) {
      left.push(points[i]);
      right.push(points[i]);
      continue;
    }

    const nx = -dy / mag * halfW;
    const ny = dx / mag * halfW;

    left.push({ x: points[i].x + nx, y: points[i].y + ny });
    right.push({ x: points[i].x - nx, y: points[i].y - ny });
  }

  return [...left, ...right.reverse()];
}

/** Smooth noise, -1..1: the same for everyone with the same seed. */
const hash = (seed: number, i: number, k: number): number => {
  let h = seed ^ Math.imul(i, 374761393) ^ Math.imul(k, 668265263);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 2147483648 - 1;
};
const ease = (t: number): number => t * t * (3 - 2 * t);
function noise(seed: number, x: number, y: number): number {
  const i = Math.floor(x), k = Math.floor(y), fx = ease(x - i), fy = ease(y - k);
  const a = hash(seed, i, k) * (1 - fx) + hash(seed, i + 1, k) * fx;
  return a + (hash(seed, i, k + 1) * (1 - fx) + hash(seed, i + 1, k + 1) * fx - a) * fy;
}

const unit = (v: number): number => Math.max(0, Math.min(1, v));

/** Light falls on the paint from above and a little from the left (as on its rim: paintBody). */
const LIGHT = { x: 0.5, y: 0.87 };

/** Where a stick misses the wall. `middle`, `side`: how easily, in the line's middle and at its sides
 * (0 never, 0.5 half of it). `small`, `big`: the sizes of the patches it misses (px). `streaks`: how much
 * they're drawn out along the line instead (0..1), in streaks `thin` px wide and `long` px long. */
interface Gaps { middle: number; side: number; small: number; big: number; streaks: number; thin: number; long: number }

/**
 * A stick that leaves a line in one colour: a pencil's lead, a crayon's wax. It misses the wall in places
 * (`gaps`), with a clean edge around each: where there's paint, it covers fully. Pencil and crayon were
 * see-through once (paper grain, loose dots, half-covered pixels), and read as something on the screen,
 * not on the wall; without any gaps they read as icing. What else tells them apart is how their edge
 * crumbles (`short`) and what the light and the hand do to the colour (`tone`). Seeded, and drawn only
 * from the points given (see BristleBrush).
 */
export abstract class Stick {
  /** path drawn so far */
  private s = 0;
  /** its colour, which may change along the way (rainbow) */
  rgb: [number, number, number];
  protected readonly seed: number;
  constructor(rand: () => number, rgb: [number, number, number]) {
    this.rgb = rgb;
    this.seed = Math.floor(rand() * 2 ** 31);
  }
  /** how far the crumbling edge reaches in, and how far it may stick out (of the line's width) */
  protected abstract readonly dry: number;
  protected abstract readonly bulge: number;
  /** how much what the light makes brighter shines, whatever the colour (0..255) */
  protected abstract readonly gloss: number;
  protected abstract readonly gaps: Gaps;
  /** patches and crumbs are this much finer than at the usual size (1 = as they are) */
  protected fine = 1;
  /** How much of `dry` is missing at x, y (0..1; below 0 it sticks out), `on` px along the path. */
  protected abstract short(x: number, y: number, on: number): number;
  /** The colour at x, y (1 = as it is), `across` px off the line's middle and `on` px along it. */
  protected abstract tone(x: number, y: number, across: number, on: number): number;

  /** How well the wall is covered at x, y (1 or more: fully, 0 or less: missed), `deep` from the line's side
   * (0) to its middle (1). The patches drift along the path, so going over a spot again fills most of them.
   * The stick is pressed on harder where it's put down, so a dot is a dot. `shown` as in draw(). */
  private cover(x: number, y: number, deep: number, across: number, on: number, shown: number): number {
    const { seed, fine, gaps: g } = this, X = x * fine, Y = y * fine, k = on / 300;
    // (each turned its own way: noise has a grid, and big gaps showed it)
    const patches = 0.55 * noise(seed + 7, (0.8 * X + 0.6 * Y) / g.small + k, (0.8 * Y - 0.6 * X) / g.small)
      + 0.55 * noise(seed + 8, (0.88 * X - 0.47 * Y) / g.big + k, (0.88 * Y + 0.47 * X) / g.big);
    const streaks = noise(seed + 9, across * fine / g.thin, on / g.long);
    const miss = g.side + (g.middle - g.side) * ease(deep) - 0.3 * unit(1.5 - Math.abs(on) * fine / 10) - 0.4 * unit((0.55 - shown) / 0.4);
    return 0.5 + 2.2 * g.small * (0.5 + 0.5 * (patches + (streaks - patches) * g.streaks) - miss);
  }

  /** Draw on along these points, as wide as given at each. The image's corner is at (ox, oy). `shown`: how
   * big one of its px looks there (1 = a px on screen). Far away the gaps close: smaller than a px, they'd
   * only make the paint look see-through. */
  draw(img: ImageData, ox: number, oy: number, pts: [number, number][], wide: number[], shown = 1): void {
    const { width: W, height: H, data } = img, { dry, bulge, gloss, rgb } = this;
    if (inside.length < W * H) { inside = new Float32Array(W * H); bit = new Uint16Array(W * H); }
    inside.fill(-Infinity, 0, W * H);
    // which straight bit of the line is each pixel deepest inside?
    // Coloured once, by that one: the bits overlap many times over
    const done: number[] = [this.s, this.s];
    for (let i = 1; i < pts.length; i++) {
      const [ax, ay] = pts[i - 1], vx = pts[i][0] - ax, vy = pts[i][1] - ay, len2 = vx * vx + vy * vy || 1e-12;
      const wa = wide[i - 1], dw = wide[i] - wa, R = Math.max(wa, wa + dw) * (0.5 + bulge) + 1;
      const x0 = Math.max(0, Math.floor(ax + Math.min(0, vx) - R - ox)), x1 = Math.min(W - 1, Math.ceil(ax + Math.max(0, vx) + R - ox));
      const y0 = Math.max(0, Math.floor(ay + Math.min(0, vy) - R - oy)), y1 = Math.min(H - 1, Math.ceil(ay + Math.max(0, vy) + R - oy));
      for (let y = y0; y <= y1; y++) for (let x = x0, q = y * W + x0; x <= x1; x++, q++) {
        const px = x + ox + 0.5 - ax, py = y + oy + 0.5 - ay, t = unit((px * vx + py * vy) / len2), w = wa + dw * t;
        const dx = px - vx * t, dy = py - vy * t, cov = w / 2 + 0.5 - Math.sqrt(dx * dx + dy * dy);
        if (cov <= -bulge * w || cov < inside[q]) continue;
        inside[q] = cov;
        bit[q] = i;
      }
      done.push(done[i] + Math.sqrt(len2));
    }
    this.s = done[pts.length];
    for (let y = 0, q = 0; y < H; y++) for (let x = 0; x < W; x++, q++) {
      let cov = inside[q];
      if (cov === -Infinity) continue;
      const i = bit[q], [ax, ay] = pts[i - 1], vx = pts[i][0] - ax, vy = pts[i][1] - ay, len = Math.hypot(vx, vy) || 1e-6;
      const X = x + ox + 0.5, Y = y + oy + 0.5, along = ((X - ax) * vx + (Y - ay) * vy) / len, t = unit(along / len), w = wide[i - 1] + (wide[i] - wide[i - 1]) * t, edge = dry * w;
      const across = ((X - ax) * -vy + (Y - ay) * vx) / len, deep = unit(cov / (w / 2));
      if (cov < edge + 1) cov -= edge * this.short(X, Y, done[i] + t * len);
      // (`along` even past this bit's ends: the next bit gets the same gaps there, however slow the hand)
      if (cov > 0) cov = Math.min(cov, this.cover(X, Y, deep, across, done[i] + along, shown));
      const alpha = Math.round(255 * unit(cov)), k = q * 4;
      if (cov <= 0 || alpha < data[k + 3]) continue;
      const shade = this.tone(X, Y, across, done[i] + along), shine = gloss * Math.max(0, shade - 1);
      data[k] = rgb[0] * shade + shine; // (clamped)
      data[k + 1] = rgb[1] * shade + shine;
      data[k + 2] = rgb[2] * shade + shine;
      data[k + 3] = alpha;
    }
  }
}
/** Stick.draw's notes, per pixel: how far inside the line, and on which bit of it. */
let inside = new Float32Array(0), bit = new Uint16Array(0);

/** The pencil's width: this many times the tool's size (decal px). */
export const PENCIL_WIDTH = 4.5;
/** How much the pencil's streaks change its colour (1 = fully). */
const STREAK = 0.05;

/**
 * A chunky pencil. It was 3 px wide: a line needs some width for the light on the wall and its own raised
 * edge to show. It's a little dry: mostly at its sides it misses the wall in thin streaks.
 */
export class PencilLead extends Stick {
  protected readonly dry = 0.1;
  protected readonly bulge = 0;
  protected readonly gloss = 0;
  protected readonly gaps = { middle: 0.2, side: 0.48, small: 2.4, big: 7, streaks: 0.5, thin: 1.8, long: 20 };
  protected short(x: number, y: number): number {
    return 0.5 + 0.35 * noise(this.seed, x / 2.4, y / 2.4) + 0.15 * noise(this.seed + 1, x / 7, y / 7);
  }
  protected tone(_x: number, _y: number, across: number, on: number): number {
    return 1 + STREAK * noise(this.seed + 2, across / 1.6, on / 70);
  }
}

/** The crayon's width: this many times the tool's size (decal px). */
export const CRAYON_WIDTH = 9.5;
/** How much the light on the wax's lumps changes its colour, and its streaks do (1 = fully). */
const LUMPS = 0.05, WAX_STREAK = 0.03;

/**
 * A wax crayon: it catches the wall in patches, its edge crumbles, and the wax lies in soft lumps that
 * catch the light from above. All change along the way, so going over a spot again covers more of it.
 */
export class WaxCrayon extends Stick {
  protected readonly dry: number;
  protected readonly bulge = 0.09;
  protected readonly gloss = 60;
  protected readonly gaps = { middle: 0.27, side: 0.5, small: 3.2, big: 13, streaks: 0.4, thin: 2.2, long: 14 };
  constructor(rand: () => number, rgb: [number, number, number], width: number) {
    super(rand, rgb);
    // a bigger crayon crumbles in bigger bits, if not as much bigger (just scaled up, its edge was furry)
    this.fine = Math.min(1, Math.sqrt(28 / width));
    this.dry = 0.24 * this.fine;
  }
  protected short(x: number, y: number, on: number): number {
    const { seed } = this, X = x * this.fine, Y = y * this.fine, k = on / 60;
    return 0.31 + 0.24 * noise(seed, X / 2.2 + k, Y / 2.2) + 0.28 * noise(seed + 1, X / 5.5 + k, Y / 5.5) + 0.17 * noise(seed + 2, X / 13 + k, Y / 13);
  }
  private height(X: number, Y: number, k: number): number {
    return 0.6 * noise(this.seed + 5, X / 3.4 + k, Y / 3.4) + noise(this.seed + 6, X / 10 + k, Y / 10);
  }
  protected tone(x: number, y: number, across: number, on: number): number {
    const X = x * this.fine, Y = y * this.fine, k = on / 60;
    const lit = this.height(X + LIGHT.x, Y + LIGHT.y, k) - this.height(X - LIGHT.x, Y - LIGHT.y, k);
    return 1 + LUMPS * lit + WAX_STREAK * noise(this.seed + 3, across / 2, on / 60);
  }
}

/** How much the ridges change the paint's colour (1 = fully), and how much they shine (0..255). */
const RIDGE = 0.05, SHINE = 7;

/**
 * A loaded paint brush: thick, even paint in one colour. What shows the brush is the paint's shape, not
 * lines in another colour (each hair in its own shade read as a cartoon): the hairs leave soft ridges
 * along the stroke, and light from above makes their upper sides a little brighter and their lower
 * sides a little darker, so they turn with the stroke as real ones do. The tip is an oval of hairs of
 * uneven length, which shapes both ends of a stroke, and its edge is a little rough, as paint on a wall
 * is. It never runs dry: gaps between the hairs looked see-through, and paint must cover.
 * Seeded and drawn only from the points given, so someone watching live gets the drawer's pixels.
 */
export class BristleBrush {
  /** path painted so far */
  s = 0;
  readonly width: number;
  private readonly rgb: [number, number, number];
  private readonly seed: number;
  /** the tip is pressed down this often along the path (px) */
  private readonly step: number;
  /** the hairs, two samples per px across the brush: how the paint slopes there, its shade, and how far
   * they reach ahead of the tip's middle and behind it */
  private readonly n: number;
  private readonly slope: Float32Array;
  private readonly shade: Float32Array;
  private readonly front: Float32Array;
  private readonly back: Float32Array;
  /** where on the stroke that was worked out */
  private combed = -1;
  private prev: Vec2 | null = null;
  /** the way the brush has been going, as a doubled angle: going back the way it came doesn't turn it */
  private way: Vec2 = { x: 0, y: 0 };
  /** across the brush */
  private nrm: Vec2 | null = null;
  constructor(rand: () => number, rgb: [number, number, number], width: number) {
    this.width = width;
    this.rgb = rgb;
    this.seed = Math.floor(rand() * 2 ** 31);
    this.step = Math.max(2, width / 14);
    this.n = Math.ceil(width * 2) + 8;
    this.slope = new Float32Array(this.n);
    this.shade = new Float32Array(this.n);
    this.front = new Float32Array(this.n);
    this.back = new Float32Array(this.n);
  }
  /** carry on from another surface: same paint left on the brush, new coordinates */
  moveOn(): void { this.prev = null; this.nrm = null; this.way = { x: 0, y: 0 }; }

  private comb(): void {
    const { width: W, n, seed, s } = this, R = W / 2, thin = this.step / 2 + 0.1; // (thinner than a step, a hair would leave dots)
    // ridges: a few broad ones and finer ones between them, each running a long way down the stroke. A
    // bigger brush has more hairs, only a little thicker ones (scaled up, it looked like ribbed cloth)
    const hair = Math.max(1.8, 0.3 * Math.sqrt(W));
    const ridges = [[Math.max(3, W / 2.6), W * 7, 0.4], [hair * 3, W * 6, 0.55], [hair * 1.55, W * 5, 0.8], [hair, W * 4, 0.7]];
    for (let j = 0; j < n; j++) {
      const a = (j - (n - 1) / 2) / 2;
      let slope = 0;
      for (let k = 0; k < ridges.length; k++) {
        const [across, along, much] = ridges[k];
        slope += much * across * (noise(seed + k, (a + 0.5) / across, s / along) - noise(seed + k, (a - 0.5) / across, s / along));
      }
      // in places the paint has run smooth again
      this.slope[j] = slope * (0.35 + 0.85 * ease(0.5 + 0.5 * noise(seed + 11, a / (W / 2.5), s / (W * 1.6))));
      this.shade[j] = 1 + 0.012 * noise(seed + 9, a / (W / 3), s / (W * 5));
      const tip = thin + R * 0.36 * Math.sqrt(Math.max(0, 1 - (a / R) ** 2));
      const uneven = (k: number) => W * (0.045 * noise(seed + k, a / (hair * 5.3), 0) + 0.03 * noise(seed + k + 1, a / (hair * 1.9), 0) + 0.03 * noise(seed + k + 2, a / (hair * 0.8), 0));
      if (this.combed < 0) this.front[j] = Math.max(thin, tip + uneven(30));
      this.back[j] = s < R ? Math.max(thin, tip + 0.7 * uneven(33)) : tip;
    }
    this.combed = s;
  }

  /** Paint up to each point in turn. */
  paint(ctx: CanvasRenderingContext2D, pts: Vec2[]): void {
    const W = this.width, from = this.prev ?? pts[0];
    if (!from) return;
    // work on the pixels themselves: this frame's rectangle, read once and put back once
    let x0 = from.x, y0 = from.y, x1 = from.x, y1 = from.y;
    for (const q of pts) { x0 = Math.min(x0, q.x); y0 = Math.min(y0, q.y); x1 = Math.max(x1, q.x); y1 = Math.max(y1, q.y); }
    const m = ctx.getTransform(), reach = W * 0.7 + 3;
    x0 = Math.max(0, Math.floor(x0 - reach + m.e)); y0 = Math.max(0, Math.floor(y0 - reach + m.f));
    x1 = Math.min(ctx.canvas.width, Math.ceil(x1 + reach + m.e)); y1 = Math.min(ctx.canvas.height, Math.ceil(y1 + reach + m.f));
    if (x1 <= x0 || y1 <= y0) return;
    const img = ctx.getImageData(x0, y0, x1 - x0, y1 - y0);
    const ox = m.e - x0, oy = m.f - y0;
    for (const q of pts) {
      if (!this.prev) { this.prev = q; continue; }
      const dx = q.x - this.prev.x, dy = q.y - this.prev.y, len = Math.hypot(dx, dy);
      // a slow hand's steps of a pixel say nothing about where it's going, least of all the first ones:
      // until then a small round spot, which the stroke covers
      if (len < (this.nrm ? 2 : Math.max(3, W * 0.12))) {
        if (!this.nrm && !this.s) this.dab(img, q.x + ox, q.y + oy);
        continue;
      }
      const steps = Math.ceil(len / this.step), ux = dx / len, uy = dy / len;
      for (let i = 1; i <= steps; i++) {
        const keep = this.nrm ? Math.exp(-len / steps / (W * 0.16 + 1)) : 0;
        this.way = { x: this.way.x * keep + (ux * ux - uy * uy) * (1 - keep), y: this.way.y * keep + 2 * ux * uy * (1 - keep) };
        const t = Math.atan2(this.way.y, this.way.x) / 2;
        let nx = -Math.sin(t), ny = Math.cos(t);
        // the same hairs stay on the same side
        if (this.nrm ? nx * this.nrm.x + ny * this.nrm.y < 0 : nx * -uy + ny * ux < 0) { nx = -nx; ny = -ny; }
        this.nrm = { x: nx, y: ny };
        this.s += len / steps;
        if (this.combed < 0 || this.s - this.combed > W / 9) this.comb();
        this.press(img, this.prev.x + (dx * i) / steps + ox, this.prev.y + (dy * i) / steps + oy, ux, uy);
      }
      this.prev = q;
    }
    ctx.putImageData(img, x0, y0);
  }

  /** The tip's paint at one spot of the image. */
  private press(img: ImageData, cx: number, cy: number, ux: number, uy: number): void {
    const { n, slope, shade, front, back, seed, s, width: W } = this, { x: nx, y: ny } = this.nrm!, R = W / 2;
    // forward: square to the brush, the way it's going
    const side = ux * ny - uy * nx > 0 ? 1 : -1, fx = ny * side, fy = -nx * side;
    const facing = nx * LIGHT.x + ny * LIGHT.y, thick = R * 0.36 + W * 0.11 + this.step / 2 + 1; // no hair reaches farther
    const rough = (k: number) => R * (0.96 + 0.035 * noise(seed + 71 + k, s / W, 0)) + 0.7 * noise(seed + 73 + k, s / 7, 0) + 0.5;
    const left = rough(0), right = rough(1);
    const Y0 = Math.max(0, Math.floor(cy - R - 2)), Y1 = Math.min(img.height - 1, Math.ceil(cy + R + 2));
    for (let y = Y0; y <= Y1; y++) {
      const py = y + 0.5 - cy;
      // of this row, the part under the tip
      let a0 = -R - 2, a1 = R + 2;
      if (Math.abs(fx) > 0.05) {
        const p = (-thick - py * fy) / fx, q = (thick - py * fy) / fx;
        a0 = Math.max(a0, Math.min(p, q)); a1 = Math.min(a1, Math.max(p, q));
      } else if (Math.abs(py * fy) > thick + 0.05 * R) continue;
      const X0 = Math.max(0, Math.floor(cx + a0)), X1 = Math.min(img.width - 1, Math.ceil(cx + a1));
      for (let x = X0; x <= X1; x++) {
        const px = x + 0.5 - cx, a = px * nx + py * ny, j = a * 2 + (n - 1) / 2;
        if (j < 0 || j > n - 1.001) continue;
        const t = px * fx + py * fy, k = j | 0, f = j - k;
        const c = Math.min(front[k] + (front[k + 1] - front[k]) * f - t + 0.5, back[k] + (back[k + 1] - back[k]) * f + t + 0.5, 1) * unit(a + left) * unit(right - a);
        if (c <= 0.004) continue;
        const lit = (slope[k] + (slope[k + 1] - slope[k]) * f) * facing;
        this.put(img, (y * img.width + x) * 4, c, shade[k] + (shade[k + 1] - shade[k]) * f + RIDGE * lit, SHINE * Math.max(0, lit - 0.5));
      }
    }
  }

  private dab(img: ImageData, cx: number, cy: number): void {
    const r = this.width * 0.3;
    for (let y = Math.max(0, Math.floor(cy - r - 2)); y < Math.min(img.height, cy + r + 2); y++)
      for (let x = Math.max(0, Math.floor(cx - r - 2)); x < Math.min(img.width, cx + r + 2); x++) {
        const px = x + 0.5 - cx, py = y + 0.5 - cy, c = unit(r - Math.hypot(px, py) + noise(this.seed + 40, px / 4, py / 4));
        if (c > 0) this.put(img, (y * img.width + x) * 4, c, 1, 0);
      }
  }

  /** Paint covering c (0..1) of a pixel. */
  private put(img: ImageData, i: number, c: number, light: number, shine: number): void {
    const d = img.data, had = d[i + 3] / 255, mix = c >= had ? 1 : c / had, rgb = this.rgb;
    d[i] += (rgb[0] * light + shine - d[i]) * mix;
    d[i + 1] += (rgb[1] * light + shine - d[i + 1]) * mix;
    d[i + 2] += (rgb[2] * light + shine - d[i + 2]) * mix;
    if (c > had) d[i + 3] = c * 255;
  }
}
