/**
 * Geodesic surface unwrap ("discrete exponential map") for one stroke.
 *
 * Starting at the stroke's first point, we flood outwards over the panorama's pixels in order of
 * distance measured *along the surface* (Dijkstra on the depth map), and give every reached pixel
 * a 2D coordinate on one continuous, unfolded sheet — the "decal" space the drawing tools paint
 * in. Each pixel's coordinate comes from its already-placed neighbours via their tangent planes,
 * with the tangent frame carried along (parallel transport), so the sheet bends smoothly around
 * corners (wall -> floor) and curves (a bus roof) instead of being a flat patch.
 *
 * Only a corridor around the drawn path is unwrapped (openTo): the work grows with the stroke's
 * length, not with the area of a disc around its start, so long fast strokes stay cheap.
 *
 * The flood does not cross depth jumps (a pole in front of a wall, the edge of a car) or the sky
 * (distance 0 in the data), so paint stays on the surface it was started on.
 *
 * Output per reached pixel: decal (x, y) — packed into an RGBA32F texture for the GPU shader that
 * draws the live stroke, and used on the CPU to bake the finished stroke into an equirect bitmap.
 */
import { TRUE_SIZE, type DeepData } from './surfaceDecal';
import { logReal, metresPerUnit } from './surfaces';
import { BODY_R, bodyFade, farness, PHOTO_SOFT, SOFT_TAPS, hazeAt, paintBody, paintMeetsSurface, patternAt, pixelNoise, PAINT_GRAIN, SMOOTH_EDGE, EDGE_SIGMA, EDGE_LO, EDGE_HI, PHOTO_EDGE, PHOTO_EDGE_MIN, PHOTO_EDGE_FULL, sampleRelief, sampleSurface, paintReflectance, tintLight, type Relief, type ToolRelief, type LightMap } from './paintSurface';

const W = 2048;
/** Quadrants around a pixel (bits: 1 up-left, 2 down-left, 4 up-right, 8 down-right); on an axis, both beside it. */
const quadrant = (dr: number, dc: number) => (dr <= 0 ? (dc <= 0 ? 1 : 0) | (dc >= 0 ? 4 : 0) : 0) | (dr >= 0 ? (dc <= 0 ? 2 : 0) | (dc >= 0 ? 8 : 0) : 0);

/**
 * How many painted cells there are in any box of a region, in four lookups (each cell knows how many
 * there are above and left of it). Most bare cells around a stroke have no paint near them: asking this
 * first skips looking at all their neighbours (at 120 each, drawing kept pausing in Safari).
 */
class PaintCount {
  private readonly sums: Int32Array;
  private readonly w: number;
  private readonly r0: number;
  private readonly c0: number;
  private readonly rows: number;
  private readonly cols: number;
  constructor(tex: Float32Array, RW: number, RH: number, box: { r0: number; c0: number; r1: number; c1: number }, margin: number) {
    const r0 = Math.max(0, box.r0 - margin), c0 = Math.max(0, box.c0 - margin);
    const rows = Math.min(RH - 1, box.r1 + margin) - r0 + 1, cols = Math.min(RW - 1, box.c1 + margin) - c0 + 1, w = cols + 1;
    const sums = new Int32Array((rows + 1) * w);
    for (let r = 0; r < rows; r++) {
      let run = 0;
      for (let c = 0, k = ((r0 + r) * RW + c0) * 4 + 2, q = (r + 1) * w + 1; c < cols; c++, k += 4, q++) {
        if (tex[k] >= 0.5) run++;
        sums[q] = sums[q - w] + run;
      }
    }
    this.sums = sums; this.w = w; this.r0 = r0; this.c0 = c0; this.rows = rows; this.cols = cols;
  }
  /** Painted cells in rows ra..rb and columns ca..cb (both ends included; outside the box counts as bare). */
  in(ra: number, ca: number, rb: number, cb: number): number {
    const a = Math.max(0, ra - this.r0) * this.w, b = Math.min(this.rows, rb - this.r0 + 1) * this.w;
    const l = Math.max(0, ca - this.c0), r = Math.min(this.cols, cb - this.c0 + 1);
    return this.sums[b + r] - this.sums[a + r] - this.sums[b + l] + this.sums[a + l];
  }
}
const H = 1024;
const TWO_PI = Math.PI * 2;
const TAPS = SOFT_TAPS.flat();

type V3 = [number, number, number];
export type Basis = { P0: V3; n: V3; nSurf: V3; t1: V3; t2: V3; s: number };

type Buffers = { geo: Float32Array; state: Uint8Array; allowed: Uint8Array; nearDist: Float32Array; frame: Float32Array; tex: Float32Array; cellNext: Int32Array };
const pool: Buffers[] = [];
/** half-width (panorama px) of the unwrapped corridor around the path */
const CORRIDOR = 40;
/** the brush's own half width, as a share of its paintable radius (surfaceStrokes DEEP_NEAR_RADIUS) */
const UNDER_BRUSH = 0.7;
/** decal -> panorama lookups: placed nodes bucketed by 16 decal px, as linked lists */
const CELL = 16, CELLS = 2048 / CELL;

type Box = { r0: number; c0: number; r1: number; c1: number };
/** Looking for bare spots to paint (fillSeams, fillHoles): the next row, up to r1, and what was found so far. */
interface Fill { row: number; r1: number; c0: number; c1: number; found: number[]; paint: PaintCount }
/** A finished piece becoming a picture (startBake, bakeSome). */
interface Baking {
  src: ImageData;
  rect: { x0: number; y0: number; w: number; h: number };
  surface: LightMap | null;
  relief: { map: Relief; tool: ToolRelief } | null;
  ss: number;
  fill: Fill | null;
  holes: boolean; // the seams are done, this is the holes' turn
  img: ImageData | null; // the picture so far, up to row
  row: number;
  r0: number; c0: number; pw: number; ph: number; // what it covers, in region px
  paint: PaintCount | null;
  shade: Float32Array;
  rs: Float32Array;
}

export class GeodesicMap {
  /** region of panorama pixels this stroke may cover (origin col j0 is unwrapped, may be < 0) */
  static RW = 768;
  static RH = 576;
  readonly RW = GeodesicMap.RW;
  readonly RH = GeodesicMap.RH;
  readonly i0: number;
  readonly j0: number;
  /** decal canvas size + centre (seed point) */
  readonly size = 2048;
  readonly cx = 1024;
  readonly cy = 1024;
  readonly s: number; // world units per decal px
  readonly objectId: number; // 0 = the unlabelled surface
  readonly hasObjectMask: boolean;

  private data: DeepData;
  private geo: Float32Array; // geodesic distance (Infinity = not reached)
  private state: Uint8Array; // 0 untouched, 1 queued, 2 placed
  private allowed: Uint8Array; // inside the opened corridor
  private nearDist: Float32Array; // surface distance to the nearest drawn path point (paint mask)
  private cosLat!: Float32Array;
  private sinLat!: Float32Array;
  private cosLon!: Float32Array;
  private sinLon!: Float32Array;
  private frame: Float32Array; // t1 (3) + t2 (3) per node
  /** RGBA32F: decal x, decal y, paintable (near the drawn path) 1/0, 0 — uploaded to the GPU */
  readonly tex: Float32Array;
  get objectLabels(): Uint8Array | undefined { return this.data.objects; }
  private seedR: number;
  private seedC: number;
  private maxGeo: number;
  /**
   * Depth scaling: the sheet is stretched by k = dSeed / depth (clamped), so one decal px covers
   * about one *screen* px everywhere — not a fixed real-world size. Without it a stroke started
   * far away balloons as it's pulled towards the camera (and shrinks going away), no longer
   * matching the brush cursor. Distances (`geo`, radii, limits) are in "seed world units"
   * (= decal px * s) under this scaled metric.
   */
  private dSeed: number;
  /** this place's depth units -> metres (the ground straight below is 1.7 m down) */
  private metres: number;
  static KMAX = 8;
  /** Sheet steps from the surface's plane rather than the raw depth (see settle). */
  static PLANE_STEP = true;
  /**
   * How much the brush keeps its on-screen size with depth: 0 = fixed real-world size (full
   * perspective, strokes balloon up close), 1 = fixed screen size (flat look), between = blend.
   * Live-tunable in dev via `window.__brushPerspective = 0.5`.
   */
  static SCREEN_LOCK = (() => {
    // experiment: ?lock=0 (real-world size, full perspective) .. ?lock=1; remembered, ?lock=default back
    const KEY = 'paintaround-brush-lock';
    const q = typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('lock');
    try {
      if (q === 'default') localStorage.removeItem(KEY); else if (q !== null && Number.isFinite(Number(q))) localStorage.setItem(KEY, q);
      const v = Number(localStorage.getItem(KEY) ?? NaN);
      return Number.isFinite(v) ? v : TRUE_SIZE ? 0.6 : 0.5; // (0.6 of the real distances' growth is about 0.5 of the squashed ones')
    } catch { return 0.5; }
  })();
  private alpha: number;
  /** ... and going farther than where it started: none, as paint on the road (nearer, that would balloon) */
  private alphaFar: number;
  /** log of how far away the start really is */
  private real0: number;
  // binary heap (key = geodesic distance, lazy deletion)
  private hk: number[] = [];
  private hv: number[] = [];
  private cellHead = new Int32Array(CELLS * CELLS).fill(-1);
  private cellNext: Int32Array;
  /** rows of the buffers in use (only these are cleared when they're reused) */
  private usedR0 = Infinity;
  private usedR1 = -Infinity;
  /** last corridor disc (region px) */
  private openX = Infinity;
  private openY = Infinity;
  private released = false;
  /** bounding box of placed nodes (region coords) and of not-yet-uploaded changes */
  bbox = { r0: Infinity, c0: Infinity, r1: -Infinity, c1: -Infinity };
  dirty: { r0: number; c0: number; r1: number; c1: number } | null = null;
  /** bounding box of paintable nodes */
  paintBox = { r0: Infinity, c0: Infinity, r1: -Infinity, c1: -Infinity };

  constructor(data: DeepData, u: number, v: number, basis: Basis) {
    this.data = data;
    this.s = basis.s;
    const RW = this.RW, RH = this.RH;
    const si = Math.min(H - 1, Math.floor(v * H));
    const sj = Math.floor(u * W);
    this.hasObjectMask = !!data.objects;
    this.objectId = this.objectAt(u, v);
    this.i0 = Math.max(0, Math.min(H - RH, si - (RH >> 1)));
    this.j0 = sj - (RW >> 1);
    this.seedR = si - this.i0;
    this.seedC = sj - this.j0;
    this.dSeed = Math.hypot(basis.P0[0], basis.P0[1], basis.P0[2]) || 1;
    this.metres = metresPerUnit(data.dist);
    const tune = (globalThis as { __brushPerspective?: number }).__brushPerspective;
    this.alpha = Math.max(0, Math.min(1, typeof tune === 'number' ? tune : GeodesicMap.SCREEN_LOCK));
    this.alphaFar = TRUE_SIZE ? 0 : this.alpha;
    this.real0 = this.logReal(this.dSeed);
    // reuse buffers from finished strokes (avoids ~40MB of allocation + GC per stroke)
    const buf = pool.pop() ?? {
      geo: new Float32Array(RW * RH).fill(Infinity),
      state: new Uint8Array(RW * RH),
      allowed: new Uint8Array(RW * RH),
      nearDist: new Float32Array(RW * RH).fill(Infinity),
      frame: new Float32Array(RW * RH * 6),
      tex: new Float32Array(RW * RH * 4),
      cellNext: new Int32Array(RW * RH),
    };
    this.geo = buf.geo;
    this.state = buf.state;
    this.allowed = buf.allowed;
    this.nearDist = buf.nearDist;
    this.cellNext = buf.cellNext;
    this.frame = buf.frame; // only read for placed nodes, no reset needed
    this.tex = buf.tex;
    // trig tables for this region (3D positions become a few multiplications)
    this.cosLat = new Float32Array(RH); this.sinLat = new Float32Array(RH);
    this.cosLon = new Float32Array(RW); this.sinLon = new Float32Array(RW);
    for (let r = 0; r < RH; r++) {
      const lat = Math.PI / 2 - ((this.i0 + r + 0.5) / H) * Math.PI;
      this.cosLat[r] = Math.cos(lat); this.sinLat[r] = Math.sin(lat);
    }
    for (let c = 0; c < RW; c++) {
      const lon = ((this.j0 + c + 0.5) / W) * TWO_PI - Math.PI;
      this.cosLon[c] = Math.cos(lon); this.sinLon[c] = Math.sin(lon);
    }
    this.maxGeo = (this.size / 2 - 80) * this.s;
    const n0 = this.seedR * RW + this.seedC;
    this.frame.set(basis.t1, n0 * 6);
    this.frame.set(basis.t2, n0 * 6 + 3);
    this.allowed[n0] = 1;
    this.usedR0 = this.usedR1 = this.seedR;
    this.geo[n0] = 0;
    this.push(n0, 0);
    this.state[n0] = 1;
  }

  objectAt(u: number, v: number): number {
    return this.data.objects?.[this.panoramaIndex(u, v)] ?? 0;
  }

  /** Allow a one-pixel pointer wobble while keeping paint inside the actual object silhouette. */
  objectPoint(u: number, v: number): [number, number] | null {
    const objects = this.data.objects;
    if (!objects || !this.objectId) return [u, v];
    const x = u * W, y = v * H;
    const j = Math.floor(x), i = Math.min(H - 1, Math.floor(y));
    const label = this.objectAt(u, v);
    if (label === this.objectId) return [u, v];
    if (label) return null;
    let point: [number, number] | null = null;
    let closest = Infinity;
    for (let r = Math.max(0, i - 1); r <= Math.min(H - 1, i + 1); r++) {
      for (let c = j - 1; c <= j + 1; c++) {
        if (objects[r * W + (c & (W - 1))] !== this.objectId) continue;
        if (!(this.data.dist[r * W + (c & (W - 1))] > 0)) continue;
        const distance = (c + 0.5 - x) ** 2 + (r + 0.5 - y) ** 2;
        if (distance >= closest) continue;
        closest = distance;
        point = [((c & (W - 1)) + 0.5) / W, (r + 0.5) / H];
      }
    }
    return point;
  }

  private matchesObject(r: number, c: number): boolean {
    // The unlabelled surface is a mask too, so brush coverage cannot spill onto an occluder.
    return !this.hasObjectMask || this.data.objects?.[(this.i0 + r) * W + ((this.j0 + c) & (W - 1))] === this.objectId;
  }

  private panoramaIndex(u: number, v: number): number {
    const r = Math.min(H - 1, Math.max(0, Math.floor(v * H)));
    return r * W + (Math.floor(u * W) & (W - 1));
  }

  // ---------- coordinates ----------
  private point(n: number, out: number[]) {
    const r = (n / this.RW) | 0, c = n - r * this.RW;
    const j = this.j0 + c;
    const d = this.data.dist[(this.i0 + r) * W + (j >= 0 ? (j < W ? j : j - W) : j + W)];
    const cl = this.cosLat[r] * d;
    out[0] = cl * this.sinLon[c];
    out[1] = this.sinLat[r] * d;
    out[2] = cl * this.cosLon[c];
    return d;
  }

  /** Decal px per depth px (across) where the stroke started. */
  get sheet(): number { return (this.dSeed * Math.PI) / H / this.s; }

  /** Sheet scale at a point at distance d from the camera (see dSeed). */
  private k(d: number): number {
    const k = (this.dSeed / d) * Math.exp((1 - (d > this.dSeed ? this.alphaFar : this.alpha)) * (this.logReal(d) - this.real0));
    return k > GeodesicMap.KMAX ? GeodesicMap.KMAX : k < 1 / GeodesicMap.KMAX ? 1 / GeodesicMap.KMAX : k;
  }

  private logReal(d: number): number {
    return logReal(TRUE_SIZE ? this.data.ruler : undefined, d * this.metres);
  }

  /** -d log k / d log d (alpha, where the depth's distances are the real ones). */
  private bend(d: number): number {
    return 1 - (1 - (d > this.dSeed ? this.alphaFar : this.alpha)) * (this.logReal(d * 1.05) - this.logReal(d / 1.05)) / (2 * Math.log(1.05));
  }

  /** World units per decal px at a basic point (the brush's real size there), or null over the sky. */
  worldPerPxAt(u: number, v: number): number | null {
    const d = this.distanceAt(u, v);
    return d > 0 ? this.s / this.k(d) : null;
  }

  /** How far away a point of the panorama is (0: sky). */
  distanceAt(u: number, v: number): number {
    return this.data.dist[this.panoramaIndex(u, v)];
  }

    /** Return this stroke's buffers to the pool (call once the stroke is finished). */
  release(): void {
    if (this.released) return; // pooling the same buffers twice would garble two later strokes
    this.released = true;
    if (pool.length >= 3) return;
    if (this.usedR1 >= this.usedR0) {
      const a = this.usedR0 * this.RW, b = (this.usedR1 + 1) * this.RW;
      this.geo.fill(Infinity, a, b);
      this.state.fill(0, a, b);
      this.allowed.fill(0, a, b);
      this.nearDist.fill(Infinity, a, b);
      this.tex.fill(0, a * 4, b * 4);
    }
    pool.push({ geo: this.geo, state: this.state, allowed: this.allowed, nearDist: this.nearDist, frame: this.frame, tex: this.tex, cellNext: this.cellNext });
  }
  /** Which way the surface faces at a node (`from`: as is, or smoothed for the sheet). */
  private normal(n: number, out: number[], from = this.data.sheetNormals ?? this.data.normals) {
    const r = (n / this.RW) | 0, c = n - r * this.RW;
    const ni = (((this.i0 + r) >> 1) * 1024 + (((this.j0 + c) >> 1) & 1023)) * 3; // half resolution
    out[0] = from[ni];
    out[1] = from[ni + 1];
    out[2] = from[ni + 2];
  }
  /**
   * Does one thing end between these two neighbours (r, c) and (r + dr, c + dc), and another, facing
   * another way, begin (DeepData.steps)? The sheet stops there however small the step is: it used to
   * climb over a bollard's foot to the ground beyond, which came out garbled. The stroke goes on there
   * on a sheet of its own.
   */
  private parted(r: number, c: number, dr: number, dc: number): boolean {
    const st = this.data.steps;
    if (!st) return false;
    const i = this.i0 + r, j = this.j0 + c;
    const acrossAt = (row: number) => st[row * W + ((dc > 0 ? j : j - 1) & (W - 1))] & 1, downAt = (col: number) => st[(dr > 0 ? i : i - 1) * W + (col & (W - 1))] & 2;
    const cut = !dr ? acrossAt(i) : !dc ? downAt(j) : (acrossAt(i) || downAt(j + dc)) && (downAt(j) || acrossAt(i + dr));
    if (!cut) return false;
    const N = this.data.normals, p = ((i >> 1) * 1024 + ((j >> 1) & 1023)) * 3, q = (((i + dr) >> 1) * 1024 + (((j + dc) >> 1) & 1023)) * 3;
    return N[p] * N[q] + N[p + 1] * N[q + 1] + N[p + 2] * N[q + 2] < 0.77;
  }
  /** region (fractional) coords of a basic point, u unwrapped towards this region */
  private regionCoords(u: number, v: number): [number, number] {
    let x = u * W - 0.5 - this.j0;
    const mid = this.RW / 2;
    while (x - mid > W / 2) x -= W;
    while (mid - x > W / 2) x += W;
    return [x, v * H - 0.5 - this.i0];
  }

  // ---------- heap ----------
  private push(n: number, k: number) {
    const hk = this.hk, hv = this.hv;
    let i = hk.length;
    hk.push(k);
    hv.push(n);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (hk[p] <= k) break;
      hk[i] = hk[p]; hv[i] = hv[p];
      i = p;
    }
    hk[i] = k; hv[i] = n;
  }
  private pop(): number {
    const hk = this.hk, hv = this.hv;
    const top = hv[0];
    const lk = hk.pop()!, lv = hv.pop()!;
    const len = hk.length;
    if (len > 0) {
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i, mk = lk;
        if (l < len && hk[l] < mk) { m = l; mk = hk[l]; }
        if (r < len && hk[r] < mk) { m = r; mk = hk[r]; }
        if (m === i) break;
        hk[i] = hk[m]; hv[i] = hv[m];
        i = m;
      }
      hk[i] = lk; hv[i] = lv;
    }
    return top;
  }

  // ---------- flood ----------
  private P = [0, 0, 0];
  private Q = [0, 0, 0];
  private N = [0, 0, 0];
  private NK = [0, 0, 0];
  private BQ = [0, 0, 0];

  /** Place the cheapest queued node: compute its decal coordinate + tangent frame. */
  private settle(n: number) {
    const RW = this.RW, RH = this.RH;
    const r = (n / RW) | 0, c = n - r * RW;
    const P = this.P, Q = this.Q, N = this.N, NK = this.NK;
    const dq = this.point(n, P), kq = this.k(dq);
    this.normal(n, N);
    let x = this.cx, y = this.cy;
    if (!(r === this.seedR && c === this.seedC)) {
      // average the predictions of all placed neighbours (upwind), weighted by 1/edge length
      let sx = 0, sy = 0, sw = 0, best = -1, bestG = Infinity;
      const bQ = this.BQ;
      for (let dr = -1; dr <= 1; dr++) {
        const rr = r + dr;
        if (rr < 0 || rr >= RH) continue;
        for (let dc = -1; dc <= 1; dc++) {
          if (!dr && !dc) continue;
          const cc = c + dc;
          if (cc < 0 || cc >= RW) continue;
          const k = rr * RW + cc;
          if (this.state[k] !== 2 || this.parted(r, c, dr, dc)) continue;
          const dk = this.point(k, Q);
          this.normal(k, NK);
          const ke = 0.5 * (kq + this.k(dk));
          let ex = P[0] - Q[0], ey = P[1] - Q[1], ez = P[2] - Q[2];
          let len = Math.hypot(ex, ey, ez);
          if (!(len > 0)) continue;
          if (GeodesicMap.PLANE_STEP) {
            // The step as the neighbour's plane predicts it: where this pixel's view ray meets that
            // plane. Depth noise from pixel to pixel (leaves, railings, brick) made the measured step
            // several times longer than the surface really is there, and the sheet bulged and twisted
            // (a straight stroke came out in blobs and drips). Seen nearly edge-on, the measured one.
            const dl = Math.hypot(P[0], P[1], P[2]) || 1;
            const cosv = (P[0] * NK[0] + P[1] * NK[1] + P[2] * NK[2]) / dl;
            if (Math.abs(cosv) > 0.15) {
              const t = (Q[0] * NK[0] + Q[1] * NK[1] + Q[2] * NK[2]) / cosv;
              if (t > 0) {
                const px = (P[0] / dl) * t - Q[0], py = (P[1] / dl) * t - Q[1], pz = (P[2] / dl) * t - Q[2];
                const pl0 = Math.hypot(px, py, pz);
                if (pl0 > 0 && pl0 < len * 4) { ex = px; ey = py; ez = pz; len = pl0; }
              }
            }
          }
          // project the step onto the neighbour's tangent plane, keep its length
          const dn = ex * NK[0] + ey * NK[1] + ez * NK[2];
          ex -= dn * NK[0]; ey -= dn * NK[1]; ez -= dn * NK[2];
          const pl = Math.hypot(ex, ey, ez) || 1;
          ex *= (len * ke) / pl; ey *= (len * ke) / pl; ez *= (len * ke) / pl;
          const f = k * 6, fr = this.frame;
          const a = (ex * fr[f] + ey * fr[f + 1] + ez * fr[f + 2]) / this.s;
          const b = (ex * fr[f + 3] + ey * fr[f + 4] + ez * fr[f + 5]) / this.s;
          const w = 1 / len;
          sx += (this.tex[k * 4] + a) * w;
          sy += (this.tex[k * 4 + 1] + b) * w;
          sw += w;
          const g = this.geo[k] + len * ke;
          if (g < bestG) { bestG = g; best = k; bQ[0] = Q[0]; bQ[1] = Q[1]; bQ[2] = Q[2]; }
        }
      }
      if (sw === 0 || best < 0) return; // isolated — leave unplaced
      x = sx / sw;
      y = sy / sw;
      // transport the best parent's frame onto this node's tangent plane
      const f = best * 6, fr = this.frame;
      let t1x = fr[f], t1y = fr[f + 1], t1z = fr[f + 2];
      const d1 = t1x * N[0] + t1y * N[1] + t1z * N[2];
      t1x -= d1 * N[0]; t1y -= d1 * N[1]; t1z -= d1 * N[2];
      const l1 = Math.hypot(t1x, t1y, t1z) || 1;
      t1x /= l1; t1y /= l1; t1z /= l1;
      // The depth scaling bends "straight" on the sheet: carrying the frame under the scaled
      // metric rotates it about the normal by n . (step x grad log k), grad log k = -X_tan/|X|^2.
      // (Without this, neighbours disagree and the sheet's sideways scale drifts.)
      if (kq < GeodesicMap.KMAX && kq > 1 / GeodesicMap.KMAX) {
        const inv = this.bend(dq) / (dq * dq);
        const pn = P[0] * N[0] + P[1] * N[1] + P[2] * N[2];
        const gx = -(P[0] - pn * N[0]) * inv, gy = -(P[1] - pn * N[1]) * inv, gz = -(P[2] - pn * N[2]) * inv;
        const sx2 = P[0] - bQ[0], sy2 = P[1] - bQ[1], sz2 = P[2] - bQ[2];
        const th = (N[0] * (sy2 * gz - sz2 * gy) + N[1] * (sz2 * gx - sx2 * gz) + N[2] * (sx2 * gy - sy2 * gx));
        if (th) {
          const c = Math.cos(th), sn = Math.sin(th);
          const ux = N[1] * t1z - N[2] * t1y, uy = N[2] * t1x - N[0] * t1z, uz = N[0] * t1y - N[1] * t1x;
          t1x = t1x * c + ux * sn; t1y = t1y * c + uy * sn; t1z = t1z * c + uz * sn;
        }
      }
      // t2 = n x t1 (same handedness as the seed frame: +y = "down the surface")
      const t2x = N[1] * t1z - N[2] * t1y, t2y = N[2] * t1x - N[0] * t1z, t2z = N[0] * t1y - N[1] * t1x;
      const fo = n * 6;
      fr[fo] = t1x; fr[fo + 1] = t1y; fr[fo + 2] = t1z; fr[fo + 3] = t2x; fr[fo + 4] = t2y; fr[fo + 5] = t2z;
    }
    if (x < 1 || y < 1 || x > this.size - 2 || y > this.size - 2) return; // ran off the decal canvas
    this.state[n] = 2;
    const t = n * 4;
    this.tex[t] = x;
    this.tex[t + 1] = y;
    this.tex[t + 2] = 0; // paintable only once near the drawn path (markNear)
    { const j = this.j0 + c0n(n, this.RW); this.tex[t + 3] = this.data.dist[(this.i0 + ((n / this.RW) | 0)) * W + (j >= 0 ? (j < W ? j : j - W) : j + W)] * this.metres; } // metres away
    const cell = ((y / CELL) | 0) * CELLS + ((x / CELL) | 0);
    this.cellNext[n] = this.cellHead[cell];
    this.cellHead[cell] = n;
    const bb = this.bbox;
    if (r < bb.r0) bb.r0 = r; if (r > bb.r1) bb.r1 = r;
    if (c < bb.c0) bb.c0 = c; if (c > bb.c1) bb.c1 = c;
    const d = this.dirty;
    if (!d) this.dirty = { r0: r, c0: c, r1: r, c1: c };
    else {
      if (r < d.r0) d.r0 = r; if (r > d.r1) d.r1 = r;
      if (c < d.c0) d.c0 = c; if (c > d.c1) d.c1 = c;
    }

    // relax neighbours (don't cross depth jumps or the sky)
    for (let dr = -1; dr <= 1; dr++) {
      const rr = r + dr;
      if (rr < 0 || rr >= RH) continue;
      for (let dc = -1; dc <= 1; dc++) {
        if (!dr && !dc) continue;
        const cc = c + dc;
        if (cc < 0 || cc >= RW) continue;
        const m = rr * RW + cc;
        if (this.state[m] === 2 || !this.allowed[m]) continue;
        const dm = this.point(m, Q);
        if (!(dm > 0)) continue; // sky / no surface
        if (Math.abs(dm - dq) / Math.min(dm, dq) > 0.12) continue; // depth jump = another object
        if (this.parted(r, c, dr, dc)) continue;
        const g = this.geo[n] + Math.hypot(Q[0] - P[0], Q[1] - P[1], Q[2] - P[2]) * 0.5 * (kq + this.k(dm));
        if (g < this.geo[m] && g <= this.maxGeo) {
          this.geo[m] = g;
          this.state[m] = 1;
          this.push(m, g);
        }
      }
    }
  }

  /** Unwrap what the corridor allows (bounded work per call; the rest continues next call). */
  private expand(budget: number): void {
    while (this.hk.length && budget > 0) {
      const n = this.pop();
      if (this.state[n] === 2) continue;
      this.settle(n);
      budget--;
    }
  }

  /** Open the corridor around a basic point and unwrap it. radius in panorama px. */
  openTo(u: number, v: number, radius = CORRIDOR, force = false): void {
    const [x, y] = this.regionCoords(u, v);
    if (!force && Math.hypot(x - this.openX, y - this.openY) < radius * 0.35) {
      if (this.hk.length) this.expand(20000);
      return;
    }
    if (!force) { this.openX = x; this.openY = y; }
    const RW = this.RW, RH = this.RH, P = [0, 0, 0], Q = [0, 0, 0];
    const rc = Math.max(0, Math.min(RH - 1, Math.round(y)));
    const rx = radius * Math.min(4, 1 / Math.max(0.05, this.cosLat[rc]));
    const r0 = Math.max(0, Math.ceil(y - radius)), r1 = Math.min(RH - 1, Math.floor(y + radius));
    if (r1 >= r0) { this.usedR0 = Math.min(this.usedR0, r0); this.usedR1 = Math.max(this.usedR1, r1); }
    for (let r = r0; r <= r1; r++) {
      const t = (r - y) / radius, half = rx * Math.sqrt(Math.max(0, 1 - t * t));
      const c0 = Math.max(0, Math.ceil(x - half)), c1 = Math.min(RW - 1, Math.floor(x + half));
      for (let c = c0; c <= c1; c++) {
        const m = r * RW + c;
        if (this.allowed[m] || !this.matchesObject(r, c)) continue;
        this.allowed[m] = 1;
        // touching what's already unwrapped: the flood continues from there
        let dm = -1;
        for (let dr = -1; dr <= 1; dr++) {
          const rr = r + dr;
          if (rr < 0 || rr >= RH) continue;
          for (let dc = -1; dc <= 1; dc++) {
            const cc = c + dc;
            if (cc < 0 || cc >= RW) continue;
            const k = rr * RW + cc;
            if (this.state[k] !== 2) continue;
            if (dm < 0) dm = this.point(m, Q);
            if (!(dm > 0)) continue;
            const dk = this.point(k, P);
            if (Math.abs(dm - dk) / Math.min(dm, dk) > 0.12) continue;
            if (this.parted(r, c, dr, dc)) continue;
            const g = this.geo[k] + Math.hypot(Q[0] - P[0], Q[1] - P[1], Q[2] - P[2]) * 0.5 * (this.k(dk) + this.k(dm));
            if (g < this.geo[m] && g <= this.maxGeo) {
              this.geo[m] = g;
              this.state[m] = 1;
              this.push(m, g);
            }
          }
        }
      }
    }
    this.expand(60000);
  }

  private nodeAt(u: number, v: number): number {
    const [x, y] = this.regionCoords(u, v);
    const c = Math.round(x), r = Math.round(y);
    if (r < 0 || r >= this.RH || c < 0 || c >= this.RW) return -1;
    return r * this.RW + c;
  }

  /** Is this basic point on a surface at all (not sky)? */
  isSurface(u: number, v: number): boolean {
    return this.distanceAt(u, v) > 0;
  }

  /**
   * Decal coordinate of a basic point, unwrapping the corridor there if needed.
   * null = not reachable along the surface (other object / sky / past the decal's edge).
   */
  reach(u: number, v: number): [number, number] | null {
    const n = this.nodeAt(u, v);
    if (n < 0) return null;
    this.openTo(u, v);
    return this.state[n] === 2 && !this.atEnd(u, v, n) ? this.decalAt(u, v) : null;
  }

  /** Is unplaced node n bare only because the sheet ends there (k: a placed one near it)? */
  private pastEnd(n: number, k: number): boolean {
    const P = this.E, Q = this.F, dn = this.point(n, P), dk = this.point(k, Q);
    return dn > 0 && this.geo[k] + Math.hypot(P[0] - Q[0], P[1] - Q[1], P[2] - Q[2]) * 0.5 * (this.k(dn) + this.k(dk)) > this.maxGeo;
  }
  private E = [0, 0, 0];
  private F = [0, 0, 0];

  /** Between the sheet's last nodes and none: a place worked out from one side only is off by some px. */
  private atEnd(u: number, v: number, n: number): boolean {
    const [x, y] = this.regionCoords(u, v), c0 = Math.floor(x), r0 = Math.floor(y);
    for (let r = r0; r < r0 + 2; r++) for (let c = c0; c < c0 + 2; c++) {
      if (r < 0 || r >= this.RH || c < 0 || c >= this.RW) continue;
      const k = r * this.RW + c;
      if (this.state[k] !== 2 && this.pastEnd(k, n)) return true;
    }
    return false;
  }

  /**
   * A short step between two basic points: its straight 3D length in decal px, and how much the
   * depth changes (1 = none). Tells a step along one surface from a jump to another.
   */
  step(a: [number, number], b: [number, number]): { px: number; depth: number } {
    const at = (p: [number, number]) => {
      const i = Math.min(H - 1, Math.max(0, Math.floor(p[1] * H)));
      const j = (((Math.floor(p[0] * W)) % W) + W) % W;
      const d = this.data.dist[i * W + j], lon = p[0] * TWO_PI, lat = Math.PI / 2 - p[1] * Math.PI, c = Math.cos(lat) * d;
      return [c * Math.sin(lon), Math.sin(lat) * d, c * Math.cos(lon), d];
    };
    const A = at(a), B = at(b), lo = Math.min(A[3], B[3]), hi = Math.max(A[3], B[3]);
    if (!(lo > 0)) return { px: Infinity, depth: Infinity };
    return { px: (Math.hypot(A[0] - B[0], A[1] - B[1], A[2] - B[2]) * this.k(lo)) / this.s, depth: hi / lo };
  }

  /** Bilinear decal coordinate at a basic point from placed nodes only (no growth). */
  decalAt(u: number, v: number): [number, number] | null {
    const [x, y] = this.regionCoords(u, v);
    const c0 = Math.floor(x), r0 = Math.floor(y);
    const fx = x - c0, fy = y - r0;
    let sx = 0, sy = 0, sw = 0;
    for (let dr = 0; dr < 2; dr++) {
      const r = r0 + dr;
      if (r < 0 || r >= this.RH) continue;
      for (let dc = 0; dc < 2; dc++) {
        const c = c0 + dc;
        if (c < 0 || c >= this.RW) continue;
        const k = r * this.RW + c;
        if (this.state[k] !== 2) continue;
        const w = (dc ? fx : 1 - fx) * (dr ? fy : 1 - fy);
        sx += this.tex[k * 4] * w;
        sy += this.tex[k * 4 + 1] * w;
        sw += w;
      }
    }
    if (sw < 1e-4) return null;
    return [sx / sw, sy / sw];
  }

  /**
   * Mark the surface within `radius` (world units, measured along the surface) of a drawn point as
   * paintable. Only paintable pixels show paint — so if the unwrap ever "folds" (two separate
   * patches getting overlapping sheet coordinates), no ghost copy of the stroke appears.
   * So is every depth pixel the brush may touch, however big: on ground going away one covers more of it
   * than the brush does, and the strip ended before the paint (a wave's crests were cut off straight).
   */
  markNear(u: number, v: number, radius: number): void {
    const start = this.nodeAt(u, v);
    if (start < 0 || this.state[start] !== 2 || this.nearDist[start] <= 0) return;
    const RW = this.RW, RH = this.RH, near = this.nearDist;
    const P = [0, 0, 0], Q = [0, 0, 0];
    // relaxing distances already in nearDist: nodes another path point is closer to stop the flood,
    // so marking along a path costs little more than its area
    const queue: number[] = [start];
    // What stands in front of the surface here (its plane), facing another way, stays bare until the
    // stroke itself goes onto it: paint on the ground beside a bollard doesn't climb its foot.
    const steps = this.data.steps, N0 = [0, 0, 0], NM = [0, 0, 0], P0 = [0, 0, 0];
    let level = 0;
    if (steps) { this.normal(start, N0, this.data.normals); this.point(start, P0); level = P0[0] * N0[0] + P0[1] * N0[1] + P0[2] * N0[2]; }
    const inFront = (m: number, X: number[], d: number): boolean => {
      const den = (X[0] * N0[0] + X[1] * N0[1] + X[2] * N0[2]) / d;
      if (!(den < -0.05) || d > (level / den) * 0.985) return false;
      this.normal(m, NM, this.data.normals);
      if (NM[0] * N0[0] + NM[1] * N0[1] + NM[2] * N0[2] > 0.77) return false;
      const r = (m / RW) | 0, c = m - r * RW;
      return !(steps![(this.i0 + r) * W + ((this.j0 + c) & (W - 1))] & 4);
    };
    // how much surface a depth pixel covers here, down and across (world units), if it goes on that way
    const rs = (start / RW) | 0, cs = start - rs * RW;
    const covers = (m: number, inside: boolean): number => {
      if (!inside || this.state[m] !== 2) return Infinity;
      const dP = this.point(start, P), dQ = this.point(m, Q);
      return Math.hypot(Q[0] - P[0], Q[1] - P[1], Q[2] - P[2]) * 0.5 * (this.k(dP) + this.k(dQ));
    };
    const down = Math.min(covers(start - RW, rs > 0), covers(start + RW, rs < RH - 1));
    const across = Math.min(covers(start - 1, cs > 0), covers(start + 1, cs < RW - 1));
    near[start] = 0;
    this.mark(start);
    for (let qi = 0; qi < queue.length; qi++) {
      const n = queue[qi], d = near[n];
      const r = (n / RW) | 0, c = n - r * RW;
      const kP = this.k(this.point(n, P));
      for (let dr = -1; dr <= 1; dr++) {
        const rr = r + dr;
        if (rr < 0 || rr >= RH) continue;
        for (let dc = -1; dc <= 1; dc++) {
          if (!dr && !dc) continue;
          const cc = c + dc;
          if (cc < 0 || cc >= RW) continue;
          const m = rr * RW + cc;
          if (this.state[m] !== 2) continue; // only over the placed (connected) surface
          const dQ = this.point(m, Q);
          const hop = Math.hypot(Q[0] - P[0], Q[1] - P[1], Q[2] - P[2]) * 0.5 * (kP + this.k(dQ)), nd = d + hop;
          if (nd >= near[m]) continue;
          if (nd > radius) {
            // farther by its middle: does its near side come under the brush, from anywhere in the path's pixel?
            const gap = Math.hypot(Math.max(0, Math.abs(rr - rs) - 1) * down, Math.max(0, Math.abs(cc - cs) - 1) * across);
            if (!(gap <= radius * UNDER_BRUSH) || hop > 2 * Math.hypot(dr * down, dc * across)) continue;
          }
          if (steps && inFront(m, Q, dQ)) continue;
          near[m] = nd;
          this.mark(m);
          queue.push(m);
        }
      }
    }
  }

  /**
   * Seams between surfaces: paint spreads along one surface and stops at a jump in depth, so where
   * two painted surfaces meet (a column and the wall behind it), the pixel or two at the seam belong
   * to neither and stay bare, a thin line that's hard to reach. A bare surface pixel with paint on
   * both sides of it, at most SEAM px away on each (across, down or either diagonal), is painted with
   * the two sides' decal coordinates averaged. Paint on one side only (an object nobody painted)
   * doesn't spread. Over `box` (default: what changed since the renderer last took it).
   */
  fillSeams(box: Box | null = this.dirty): void {
    if (!box) return;
    const f = this.startFill(box, GeodesicMap.SEAM);
    for (; f.row <= f.r1; f.row++) this.seamRow(f, f.row);
    this.writeFill(f);
  }

  private startFill(box: Box, margin: number): Fill {
    const r0 = Math.max(0, box.r0 - margin), r1 = Math.min(this.RH - 1, box.r1 + margin);
    const c0 = Math.max(0, box.c0 - margin), c1 = Math.min(this.RW - 1, box.c1 + margin);
    return { row: r0, r1, c0, c1, found: [], paint: new PaintCount(this.tex, this.RW, this.RH, { r0, c0, r1, c1 }, margin) };
  }

  /** (Written after the scan, so a fill doesn't feed the next one: paint creeping along or across a thin object.) */
  private writeFill(f: Fill): void {
    const tex = this.tex, found = f.found;
    for (let i = 0; i < found.length; i += 4) {
      const n = found[i];
      tex[n * 4] = found[i + 1]; tex[n * 4 + 1] = found[i + 2]; tex[n * 4 + 3] = found[i + 3] * this.metres;
      this.mark(n);
    }
  }

  private seamRow(f: Fill, r: number): void {
    const RW = this.RW, RH = this.RH, tex = this.tex, S = GeodesicMap.SEAM;
    const { c0, c1, found: fill, paint } = f;
    const painted = (r: number, c: number) => r >= 0 && r < RH && c >= 0 && c < RW && tex[(r * RW + c) * 4 + 2] > 0.5;
    const DIRS = [[0, 1], [1, 0], [1, 1], [1, -1]];
    const J = GeodesicMap.SEAM_DEPTH;
    const near = (d: number, k: number) => { const dk = tex[k * 4 + 3] / this.metres; return dk > 0 && Math.max(d, dk) / Math.min(d, dk) <= J; };
    for (let c = c0; c <= c1; c++) {
      const n = r * RW + c;
      if (tex[n * 4 + 2] > 0.5 || paint.in(r - S, c - S, r + S, c + S) < 2 || !this.matchesObject(r, c)) continue;
      const j = this.j0 + c;
      const d = this.data.dist[(this.i0 + r) * W + (j >= 0 ? (j < W ? j : j - W) : j + W)];
      if (!(d > 0)) continue; // sky stays bare
      for (const [dr, dc] of DIRS) {
        let a = -1, b = -1;
        let sa = 0, sb = 0;
        for (let s = 1; s <= S && a < 0; s++) if (painted(r - dr * s, c - dc * s)) { a = (r - dr * s) * RW + (c - dc * s); sa = s; }
        for (let s = 1; s <= S && b < 0; s++) if (painted(r + dr * s, c + dc * s)) { b = (r + dr * s) * RW + (c + dc * s); sb = s; }
        if (a < 0 || b < 0) continue;
        // A real seam pixel is the rim of one of the two surfaces, so it sits at about the depth of one
        // side. A pole, a bike's tube or a branch in front of a painted wall is nearer than both sides:
        // it is an object of its own, and stays bare.
        if (!near(d, a) && !near(d, b)) continue;
        if (this.state[n] === 2) { fill.push(n, tex[n * 4], tex[n * 4 + 1], d); break; } // unwrapped already: its own place on the sheet
        // between the two sides, by how far each is (a plain average put it a pixel off: a hole in the paint)
        const wa = sb / (sa + sb), wb = sa / (sa + sb);
        fill.push(n, tex[a * 4] * wa + tex[b * 4] * wb, tex[a * 4 + 1] * wa + tex[b * 4 + 1] * wb, d);
        break;
      }
    }
  }
  static SEAM = 2;
  /** How close in depth (ratio) a seam pixel must be to one of its two painted sides. */
  static SEAM_DEPTH = 1.08;

  /**
   * Holes: the flood stops at every depth jump, so leaves, a fence's bars or a rough wall break into
   * islands it never reaches, and a stroke over them came out full of holes (3D paint tools test each
   * pixel under the brush instead of what's connected). A bare surface pixel with paint around it in
   * three of four quadrants or more (within HOLE px) at about its depth (HOLE_DEPTH) is painted
   * with the decal coordinates around it. A stroke's straight edge (paint on one side) doesn't grow, paint
   * beside a pole (two sides) doesn't spread onto it, nor paint on a fence onto the far park between its bars.
   */
  fillHoles(box: Box | null = this.dirty): void {
    if (!box) return;
    const f = this.startFill(box, GeodesicMap.HOLE);
    for (; f.row <= f.r1; f.row++) this.holeRow(f, f.row);
    this.writeFill(f);
  }

  private holeRow(f: Fill, r: number): void {
    const RW = this.RW, RH = this.RH, tex = this.tex, S = GeodesicMap.HOLE, J = GeodesicMap.HOLE_DEPTH;
    const { c0, c1, found: fill, paint } = f;
    for (let c = c0; c <= c1; c++) {
      const n = r * RW + c;
      if (tex[n * 4 + 2] > 0.5 || !paint.in(r - S, c - S, r + S, c + S)) continue;
      const sides = Math.sign(paint.in(r - S, c - S, r, c)) + Math.sign(paint.in(r - S, c, r, c + S)) + Math.sign(paint.in(r, c - S, r + S, c)) + Math.sign(paint.in(r, c, r + S, c + S));
      if (sides < 3 || !this.matchesObject(r, c)) continue; // (at whatever depth: counted properly below)
      const j = this.j0 + c;
      const d = this.data.dist[(this.i0 + r) * W + (j >= 0 ? (j < W ? j : j - W) : j + W)];
      if (!(d > 0)) continue; // sky stays bare
      let sx = 0, sy = 0, sw = 0, quads = 0, beside = -1, most = 0;
      for (let dr = -S; dr <= S; dr++) {
        const rr = r + dr;
        if (rr < 0 || rr >= RH) continue;
        for (let dc = -S; dc <= S; dc++) {
          const cc = c + dc;
          if ((!dr && !dc) || cc < 0 || cc >= RW) continue;
          const k = rr * RW + cc;
          if (tex[k * 4 + 2] < 0.5) continue;
          const dk = tex[k * 4 + 3] / this.metres;
          if (!(dk > 0) || Math.max(d, dk) / Math.min(d, dk) > J) continue;
          const w = 1 / (dr * dr + dc * dc);
          sx += tex[k * 4] * w; sy += tex[k * 4 + 1] * w; sw += w;
          if (w > most && this.state[k] === 2) { most = w; beside = k; }
          quads |= quadrant(dr, dc);
        }
      }
      // a hole: paint on three sides or all round (a stroke's edge has it on one side, a pole beside it two)
      if ((quads & 1) + ((quads >> 1) & 1) + ((quads >> 2) & 1) + ((quads >> 3) & 1) < 3) continue;
      // unwrapped already (the brush's mark just didn't reach it): keep its own place on the sheet; an
      // average of the paint around it was up to a pixel off, and read the brush where it hadn't painted
      if (this.state[n] === 2) fill.push(n, tex[n * 4], tex[n * 4 + 1], d);
      // (where the sheet ends there's no hole: the stroke goes on there on the next one. Filled, it was a blob)
      else if (beside < 0 || !this.pastEnd(n, beside)) fill.push(n, sx / sw, sy / sw, d);
    }
  }
  static HOLE = 5;
  static HOLE_DEPTH = 1.15;

  private mark(n: number): void {
    const t = n * 4 + 2;
    if (this.tex[t] !== 0) return;
    this.tex[t] = 1;
    const r = (n / this.RW) | 0, c = n - r * this.RW;
    const pb = this.paintBox;
    if (r < pb.r0) pb.r0 = r; if (r > pb.r1) pb.r1 = r;
    if (c < pb.c0) pb.c0 = c; if (c > pb.c1) pb.c1 = c;
    const d = this.dirty;
    if (!d) this.dirty = { r0: r, c0: c, r1: r, c1: c };
    else {
      if (r < d.r0) d.r0 = r; if (r > d.r1) d.r1 = r;
      if (c < d.c0) d.c0 = c; if (c > d.c1) d.c1 = c;
    }
  }

  /** Decal -> basic (inverse): the nearest placed node. */
  basicAt(x: number, y: number): [number, number] | null {
    const bx = Math.floor(x / CELL), by = Math.floor(y / CELL);
    let best = -1, bd = Infinity;
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
      const cx = bx + dx, cy = by + dy;
      if (cx < 0 || cy < 0 || cx >= CELLS || cy >= CELLS) continue;
      for (let k = this.cellHead[cy * CELLS + cx]; k >= 0; k = this.cellNext[k]) {
        const ddx = this.tex[k * 4] - x, ddy = this.tex[k * 4 + 1] - y;
        const d = ddx * ddx + ddy * ddy;
        if (d < bd) { bd = d; best = k; }
      }
    }
    if (best < 0) return null;
    const r = (best / this.RW) | 0, c = best - r * this.RW;
    return [(this.j0 + c + 0.5) / W, (this.i0 + r + 0.5) / H];
  }

  private pin = [0, 0, 0];
  private pout = [0, 0, 0];
  private c3 = [0, 0, 0];
  /** Edge coverage decided by the full photo (PHOTO_EDGE): this point's colour against the painted
   * and the other cells' around (4 x 4 from rb, cb), projected between the two; `fallback` where the
   * photo can't tell them apart. rx, ry: the point in region px. */
  private photoEdge(photo: { w: number; h: number; rgb: Uint8Array }, rb: number, cb: number, rx: number, ry: number, fallback: number): number {
    const k = photo.w / W, pin = this.pin, pout = this.pout, c3 = this.c3;
    pin[0] = pin[1] = pin[2] = pout[0] = pout[1] = pout[2] = 0;
    let nin = 0, nout = 0;
    for (let dr = -1; dr < 3; dr++) {
      const r = rb + dr;
      if (r < 0 || r >= this.RH) continue;
      for (let dc = -1; dc < 3; dc++) {
        const c = cb + dc;
        if (c < 0 || c >= this.RW) continue;
        photoAt(photo, (this.j0 + c + 0.5) * k - 0.5, (this.i0 + r + 0.5) * k - 0.5, c3);
        const kk = r * this.RW + c;
        if (this.tex[kk * 4 + 2] >= 0.5 && this.matchesObject(r, c)) { pin[0] += c3[0]; pin[1] += c3[1]; pin[2] += c3[2]; nin++; }
        else { pout[0] += c3[0]; pout[1] += c3[1]; pout[2] += c3[2]; nout++; }
      }
    }
    if (!nin || !nout) return fallback;
    const d0 = pin[0] / nin - pout[0] / nout, d1 = pin[1] / nin - pout[1] / nout, d2 = pin[2] / nin - pout[2] / nout;
    const contrast = Math.hypot(d0, d1, d2);
    if (contrast < PHOTO_EDGE_MIN) return fallback;
    // this point's colour, over a photo px or so (the stone's grain alone shouldn't move the edge)
    const px = (this.j0 + rx + 0.5) * k - 0.5, py = (this.i0 + ry + 0.5) * k - 0.5;
    let a0 = 0, a1 = 0, a2 = 0;
    for (let q = 0; q < 4; q++) { photoAt(photo, px + (q & 1 ? 0.7 : -0.7), py + (q & 2 ? 0.7 : -0.7), c3); a0 += c3[0] / 4; a1 += c3[1] / 4; a2 += c3[2] / 4; }
    const t = ((a0 - pout[0] / nout) * d0 + (a1 - pout[1] / nout) * d1 + (a2 - pout[2] / nout) * d2) / (contrast * contrast);
    const w = Math.min(1, (contrast - PHOTO_EDGE_MIN) / (PHOTO_EDGE_FULL - PHOTO_EDGE_MIN));
    return fallback * (1 - w) + Math.max(0, Math.min(1, t)) * w;
  }

  /**
   * Bake the finished stroke: sample the tool's decal-space drawing at every reached pixel inside
   * `rect` (decal px) and write an equirect bitmap (supersampled), shaded by the surface map.
   */
  bake(
    src: ImageData, // the tool drawing for `rect` only (top-left = rect.x0, rect.y0)
    rect: { x0: number; y0: number; w: number; h: number },
    surface: LightMap | null,
    /** paint sitting in the wall (see paintSurface): the surface's relief, and the tool's */
    relief: { map: Relief; tool: ToolRelief } | null = null,
    ss = 2,
  ): BakedPiece | null {
    this.startBake(src, rect, surface, relief, ss);
    this.bakeSome();
    return this.baked;
  }

  private baking: Baking | null = null;
  /** The finished stroke's picture (null: nothing to see). */
  baked: BakedPiece | null = null;

  /** Bake it bit by bit instead: call bakeSome until it's done. Nothing may be painted on it any more. */
  startBake(src: ImageData, rect: Baking['rect'], surface: LightMap | null, relief: Baking['relief'] = null, ss = 2): void {
    this.baked = null;
    this.baking = {
      src, rect, surface, relief, ss, fill: this.startFill(this.paintBox, GeodesicMap.SEAM), holes: false,
      img: null, row: 0, r0: 0, c0: 0, pw: 0, ph: 0, paint: null, shade: new Float32Array(3), rs: new Float32Array(4),
    };
  }

  /** Go on baking for about this many ms. True: done. */
  bakeSome(ms = Infinity): boolean {
    const b = this.baking, until = ms === Infinity ? ms : performance.now() + ms;
    if (!b) return true;
    while (b.fill) {
      const f = b.fill;
      while (f.row <= f.r1) {
        if (b.holes) this.holeRow(f, f.row++); else this.seamRow(f, f.row++);
        if (performance.now() >= until) return false;
      }
      this.writeFill(f);
      b.fill = b.holes ? null : this.startFill(this.paintBox, GeodesicMap.HOLE);
      b.holes = true;
    }
    if (!b.img && !this.startPicture(b)) { this.baking = null; return true; }
    const img = b.img!;
    while (b.row < img.height) {
      this.bakeRow(b, img, b.row++);
      if (performance.now() >= until) return false;
    }
    const out = document.createElement('canvas');
    out.width = img.width;
    out.height = img.height;
    out.getContext('2d')!.putImageData(img, 0, 0);
    this.baked = { canvas: out, col: this.j0 + b.c0, row: this.i0 + b.r0, cols: b.pw, rows: b.ph, ss: b.ss };
    this.baking = null;
    return true;
  }

  /** Which region pixels map into the tool's drawn rectangle? False: none. */
  private startPicture(b: Baking): boolean {
    const { x0, y0, w, h } = b.rect;
    let r0 = Infinity, r1 = -Infinity, c0 = Infinity, c1 = -Infinity;
    const bb = this.paintBox;
    for (let r = bb.r0; r <= bb.r1; r++) for (let c = bb.c0; c <= bb.c1; c++) {
      const k = r * this.RW + c;
      if (this.tex[k * 4 + 2] < 0.5) continue;
      const x = this.tex[k * 4], y = this.tex[k * 4 + 1];
      if (x < x0 - 2 || y < y0 - 2 || x > x0 + w + 2 || y > y0 + h + 2) continue;
      if (r < r0) r0 = r; if (r > r1) r1 = r;
      if (c < c0) c0 = c; if (c > c1) c1 = c;
    }
    if (!isFinite(r0)) return false;
    r0 = Math.max(0, r0 - 1); c0 = Math.max(0, c0 - 1);
    r1 = Math.min(this.RH - 1, r1 + 1); c1 = Math.min(this.RW - 1, c1 + 1);
    b.r0 = r0; b.c0 = c0; b.pw = c1 - c0 + 1; b.ph = r1 - r0 + 1;
    b.img = new ImageData(b.pw * b.ss, b.ph * b.ss);
    b.paint = new PaintCount(this.tex, this.RW, this.RH, { r0, c0, r1, c1 }, 3);
    return true;
  }

  /** One row of the picture. */
  private bakeRow(b: Baking, img: ImageData, oy: number): void {
    const { src, surface, relief, ss, r0, c0, shade, rs } = b, { x0, y0 } = b.rect, paint = b.paint!;
    const ow = img.width, o = img.data, sd = src.data, SW = src.width, SH = src.height;
    const ry = r0 + (oy + 0.5) / ss - 0.5;
    const rb = Math.floor(ry), fy = ry - rb;
    for (let ox = 0; ox < ow; ox++) {
      const rx = c0 + (ox + 0.5) / ss - 0.5;
      const cb = Math.floor(rx), fx = rx - cb;
      const cells = paint.in(rb - 1, cb - 1, rb + 2, cb + 2); // of the 16 its edge is worked out from
      if (!cells || !this.matchesObject(Math.floor(ry + 0.5), Math.floor(rx + 0.5))) continue;
      // bilinear decal coord from placed nodes
      let sx = 0, sy = 0, sw = 0, sm = 0, surfaceWeight = 0;
      for (let dr = 0; dr < 2; dr++) {
        const r = rb + dr;
        if (r < 0 || r >= this.RH) continue;
        for (let dc = 0; dc < 2; dc++) {
          const c = cb + dc;
          if (c < 0 || c >= this.RW) continue;
          if (!this.matchesObject(r, c)) continue;
          const wt = (dc ? fx : 1 - fx) * (dr ? fy : 1 - fy);
          surfaceWeight += wt;
          const k = r * this.RW + c;
          if (this.tex[k * 4 + 2] < 0.5) continue;
          sx += this.tex[k * 4] * wt; sy += this.tex[k * 4 + 1] * wt; sm += this.tex[k * 4 + 3] * wt; sw += wt;
        }
      }
      // Fade for missing paint on this surface. The other side of an object boundary
      // contributes zero weight, otherwise both pieces pull back and leave a hairline.
      let coverage = sw / (this.hasObjectMask ? surfaceWeight : 1);
      let px = sx / sw, py = sy / sw, away = sm / sw, edgeLo = 0.5, edgeHi = 1;
      if (SMOOTH_EDGE && cells === 16 && !this.hasObjectMask) {
        coverage = 1; edgeLo = EDGE_LO; edgeHi = EDGE_HI; // paint all round
      } else if (SMOOTH_EDGE) {
        // as the deep shader: coverage from a gaussian over the cells around (SMOOTH_EDGE)
        let gs = 0, gc = 0, gx = 0, gy = 0, ga = 0;
        for (let dr = -1; dr < 3; dr++) {
          const r = rb + dr;
          if (r < 0 || r >= this.RH) continue;
          for (let dc = -1; dc < 3; dc++) {
            const c = cb + dc;
            if (c < 0 || c >= this.RW || !this.matchesObject(r, c)) continue;
            const ox_ = dc - fx, oy_ = dr - fy, g = Math.exp(-(ox_ * ox_ + oy_ * oy_) / (2 * EDGE_SIGMA * EDGE_SIGMA));
            gs += g;
            const k = r * this.RW + c;
            if (this.tex[k * 4 + 2] < 0.5) continue;
            gc += g; gx += this.tex[k * 4] * g; gy += this.tex[k * 4 + 1] * g; ga += this.tex[k * 4 + 3] * g;
          }
        }
        coverage = gs > 0 ? gc / gs : 0;
        const photo = this.data.photo;
        if (PHOTO_EDGE && photo && coverage > 0.02 && coverage < 0.98) coverage = this.photoEdge(photo, rb, cb, rx, ry, coverage);
        if (!(sw > 0) && gc > 0) { px = gx / gc; py = gy / gc; away = ga / gc; }
        edgeLo = EDGE_LO; edgeHi = EDGE_HI;
      }
      if (!(coverage >= edgeLo)) continue;
      const dx = px - 0.5 - x0, dy = py - 0.5 - y0;
      // bilinear sample of the tool drawing (premultiply for correct filtering)
      const ix = Math.floor(dx), iy = Math.floor(dy);
      if (ix < 0 || iy < 0 || ix + 1 >= SW || iy + 1 >= SH) continue;
      const ax = dx - ix, ay = dy - iy;
      let cr = 0, cg = 0, cbb = 0, ca = 0;
      const far = farness(away), soft = PHOTO_SOFT * far;
      if (soft > 0.02) {
        // as soft as the photo (PHOTO_SOFT), as the deep shader
        let xx = 0, xy = 0, xw = 0, yx = 0, yy = 0, yw = 0;
        const T = this.tex, n00 = this.paintedCell(rb, cb), n01 = this.paintedCell(rb, cb + 1), n10 = this.paintedCell(rb + 1, cb), n11 = this.paintedCell(rb + 1, cb + 1);
        if (n00 >= 0 && n01 >= 0) { const w_ = 1.001 - fy; xx += (T[n01] - T[n00]) * w_; xy += (T[n01 + 1] - T[n00 + 1]) * w_; xw += w_; }
        if (n10 >= 0 && n11 >= 0) { const w_ = 0.001 + fy; xx += (T[n11] - T[n10]) * w_; xy += (T[n11 + 1] - T[n10 + 1]) * w_; xw += w_; }
        if (n00 >= 0 && n10 >= 0) { const w_ = 1.001 - fx; yx += (T[n10] - T[n00]) * w_; yy += (T[n10 + 1] - T[n00 + 1]) * w_; yw += w_; }
        if (n01 >= 0 && n11 >= 0) { const w_ = 0.001 + fx; yx += (T[n11] - T[n01]) * w_; yy += (T[n11 + 1] - T[n01 + 1]) * w_; yw += w_; }
        const S = this.sheet;
        if (xw) { xx /= xw; xy /= xw; } else { xx = S; xy = 0; }
        if (yw) { yx /= yw; yy /= yw; } else { yx = -xy; yy = xx; }
        const lx = Math.min(1, (4 * S) / Math.max(0.001, Math.hypot(xx, xy))) * soft, ly = Math.min(1, (4 * S) / Math.max(0.001, Math.hypot(yx, yy))) * soft;
        for (let t = 0; t < TAPS.length; t += 2) {
          const tx = TAPS[t], ty = TAPS[t + 1];
          const qx = dx + xx * lx * tx + yx * ly * ty, qy = dy + xy * lx * tx + yy * ly * ty, jx = Math.floor(qx), jy = Math.floor(qy), bx = qx - jx, by = qy - jy;
          if (jx < 0 || jy < 0 || jx + 1 >= SW || jy + 1 >= SH) continue;
          for (let k = 0; k < 4; k++) {
            const q = ((jy + (k >> 1)) * SW + jx + (k & 1)) * 4, a = sd[q + 3] * ((k & 1) ? bx : 1 - bx) * ((k >> 1) ? by : 1 - by) / 16;
            cr += sd[q] * a; cg += sd[q + 1] * a; cbb += sd[q + 2] * a; ca += a;
          }
        }
      } else for (let k = 0; k < 4; k++) {
        const px = ix + (k & 1), py = iy + (k >> 1);
        const wt = ((k & 1) ? ax : 1 - ax) * ((k >> 1) ? ay : 1 - ay);
        const q = (py * SW + px) * 4;
        const a = sd[q + 3] * wt;
        cr += sd[q] * a; cg += sd[q + 1] * a; cbb += sd[q + 2] * a; ca += a;
      }
      if (ca < 0.5) continue;
      let R = cr / ca, G = cg / ca, B = cbb / ca;
      let cover = 1;
      if (surface) {
        // region px (rx, ry) has its centre at panorama px (j0 + rx + 0.5, i0 + ry + 0.5)
        const u = (this.j0 + rx + 0.5) / W, v = (this.i0 + ry + 0.5) / H;
        sampleSurface(surface, u, v, shade);
        let k = 1, sheen = 0;
        if (relief) {
          sampleRelief(relief.map, u, v, rs);
          const m = paintMeetsSurface(rs[0], rs[1], rs[2], rs[3], ca / 255, relief.tool);
          cover = m.cover;
          sheen = m.sheen;
          // opaque paint hides the surface's own pattern, keeping its light (ToolRelief.texture)
          const hide = patternAt(relief.map, u, v) ** (relief.tool.texture - 1);
          shade[0] *= hide; shade[1] *= hide; shade[2] *= hide;
          tintLight(relief.map, u, v, shade, 1 - relief.tool.texture);
          k = m.k * (1 + PAINT_GRAIN * pixelNoise(Math.floor(u * relief.map.w) % relief.map.w, Math.min(relief.map.h - 1, Math.floor(v * relief.map.h))));
          if (relief.tool.body > 0) {
            k *= paintBody(coverageAt(sd, SW, SH, dx, dy - BODY_R), coverageAt(sd, SW, SH, dx, dy + BODY_R), coverageAt(sd, SW, SH, dx - BODY_R, dy), coverageAt(sd, SW, SH, dx + BODY_R, dy), relief.tool.body * bodyFade(away) * (1 - far));
          }
        }
        let lr = (lin8(R) * k + sheen) * shade[0], lg = (lin8(G) * k + sheen) * shade[1], lb = (lin8(B) * k + sheen) * shade[2];
        if (relief?.map.haze) {
          // the air between: far paint fades towards the sky's colour at the horizon (the shader does the same)
          const h = hazeAt(relief.map, u, v), c = relief.map.haze.color;
          lr = lr * (1 - h) + c[0] * h; lg = lg * (1 - h) + c[1] * h; lb = lb * (1 - h) + c[2] * h;
        }
        R = srgb8(lr); G = srgb8(lg); B = srgb8(lb);
      }
      // Match the live shader's edge coverage.
      const e = Math.max(0, Math.min(1, (coverage - edgeLo) / (edgeHi - edgeLo))), edge = e * e * (3 - 2 * e);
      const q = (oy * ow + ox) * 4;
      o[q] = R; o[q + 1] = G; o[q + 2] = B; o[q + 3] = ca * edge * cover;
    }
  }

  /** Where a painted cell's place on the sheet is in `tex` (-1: bare, or another object). */
  private paintedCell(r: number, c: number): number {
    if (r < 0 || r >= this.RH || c < 0 || c >= this.RW || !this.matchesObject(r, c)) return -1;
    const k = (r * this.RW + c) * 4;
    return this.tex[k + 2] >= 0.5 ? k : -1;
  }
}

/** The tool drawing's coverage (0..1) at a point of it, bilinear like the GPU's. */
function coverageAt(sd: Uint8ClampedArray, SW: number, SH: number, x: number, y: number): number {
  const jx = Math.floor(x), jy = Math.floor(y), bx = x - jx, by = y - jy;
  let acc = 0;
  for (let n = 0; n < 4; n++) {
    const px = jx + (n & 1), py = jy + (n >> 1);
    if (px < 0 || py < 0 || px >= SW || py >= SH) continue;
    acc += sd[(py * SW + px) * 4 + 3] * ((n & 1) ? bx : 1 - bx) * ((n >> 1) ? by : 1 - by);
  }
  return acc / 255;
}

/** The photo's colour at a point (photo px), bilinear. */
function photoAt(photo: { w: number; h: number; rgb: Uint8Array }, x: number, y: number, out: number[]): void {
  const pw = photo.w, ph = photo.h, rgb = photo.rgb, xf = Math.floor(x), yf = Math.floor(y), fx = x - xf, fy = y - yf;
  const x0 = ((xf % pw) + pw) % pw, x1 = (x0 + 1) % pw, y0 = Math.max(0, Math.min(ph - 1, yf)), y1 = Math.max(0, Math.min(ph - 1, yf + 1));
  for (let c = 0; c < 3; c++) out[c] = (rgb[(y0 * pw + x0) * 3 + c] * (1 - fx) + rgb[(y0 * pw + x1) * 3 + c] * fx) * (1 - fy) + (rgb[(y1 * pw + x0) * 3 + c] * (1 - fx) + rgb[(y1 * pw + x1) * 3 + c] * fx) * fy;
}

/** A finished piece: its bitmap covers panorama px [col, col + cols) x [row, row + rows), ss times finer. */
/**
 * Bitmap px per panorama px for a finished stroke drawn at this field of view: about one per screen
 * px (2 at the widest view, finer zoomed in), so lifting the pen doesn't blur what was just drawn.
 */
export function bakeScale(fov: number): number {
  return Math.max(2, Math.min(4, Math.round((2 * 90) / Math.max(1, fov))));
}

export interface BakedPiece { canvas: HTMLCanvasElement; col: number; row: number; cols: number; rows: number; ss: number }

/** The grid of basic coords spanning a baked rectangle corner to corner (u unwrapped). */
export function pieceGrid(p: { col: number; row: number; cols: number; rows: number }): { gridBasic: [number, number][][]; rows: number; cols: number } {
  const rows = Math.max(1, Math.min(16, Math.ceil(p.rows / 24)));
  const cols = Math.max(1, Math.min(16, Math.ceil(p.cols / 24)));
  const gridBasic: [number, number][][] = [];
  for (let gr = 0; gr <= rows; gr++) {
    const row: [number, number][] = [];
    for (let gc = 0; gc <= cols; gc++) row.push([(p.col + (gc / cols) * p.cols) / W, (p.row + (gr / rows) * p.rows) / H]);
    gridBasic.push(row);
  }
  return { gridBasic, rows, cols };
}

/** Pieces of one stroke (it crossed surfaces) as one bitmap, oldest first. */
export function mergePieces(pieces: BakedPiece[]): BakedPiece {
  if (pieces.length === 1) return pieces[0];
  const ss = Math.max(...pieces.map((p) => p.ss));
  // u is unwrapped per piece: bring every piece next to the first one
  const mid = pieces[0].col + pieces[0].cols / 2;
  const placed = pieces.map((p) => ({ p, col: p.col - Math.round((p.col + p.cols / 2 - mid) / W) * W }));
  let col = Math.min(...placed.map((q) => q.col));
  const row = Math.min(...pieces.map((p) => p.row));
  const right = Math.max(...placed.map((q) => q.col + q.p.cols)), bottom = Math.max(...pieces.map((p) => p.row + p.rows));
  // all the way around: one full turn, wrapped
  const full = right - col > W;
  if (full) col = 0;
  const cols = full ? W : right - col, rows = bottom - row;
  const canvas = document.createElement('canvas');
  canvas.width = cols * ss;
  canvas.height = rows * ss;
  const ctx = canvas.getContext('2d')!;
  for (const q of placed) {
    for (const shift of full ? [-2 * W, -W, 0, W, 2 * W] : [0]) ctx.drawImage(q.p.canvas, (q.col + shift - col) * ss, (q.p.row - row) * ss, q.p.cols * ss, q.p.rows * ss);
  }
  return { canvas, col, row, cols, rows, ss };
}

// paint colour -> the light it reflects (linear; black paint isn't a perfect black, see paintReflectance)
const LIN = Float32Array.from({ length: 256 }, (_, i) => paintReflectance(i));
const lin8 = (v: number) => LIN[Math.max(0, Math.min(255, v | 0))];
const srgb8 = (c: number) => {
  c = c <= 0 ? 0 : c >= 1 ? 1 : c;
  return (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055) * 255;
};

const c0n = (n: number, rw: number): number => n - ((n / rw) | 0) * rw;
