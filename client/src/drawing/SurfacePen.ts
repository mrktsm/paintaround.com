import { simplify, type ToolType } from "../deep/decalTools";
import { mergePieces, type BakedPiece } from "../deep/geodesicMap";
import { CLEAN_OBJECTS, isDepthOccluder, noteBehind, noteWay, STROKE_DEPTH_JUMP, TRUE_SIZE } from "../deep/surfaceDecal";
import { realtime } from "../realtime/client";
import type { LiveRoom } from "./LiveRoom";
import { OneEuro } from "./oneEuro";
import type { PieceBaker } from "./PieceBaker";
import type { Scene } from "./scene";
import type { MarkerTexture, Strokes } from "./strokes";
import { canPaintSurfaces, continues, MID_SAMPLE, onItsPlane, paintFrame, pieceTexture, startPiece, type DecalState } from "./surfaceStrokes";

interface Params {
  color: string;
  lineWidth: number;
  toolType: ToolType;
  /** 1 = the usual size. It's the stroke's scale, which others get with it. */
  size: number;
}

type BoundarySample = { screen: [number, number]; basic: [number, number] };

/**
 * Drawing on 3D surfaces. The path is followed along the surface under the pointer; where it crosses
 * onto another surface the stroke continues there as a new piece. At the end the pieces become one
 * bitmap.
 */
export class SurfacePen {
  /** The piece being painted (null: not drawing on a surface). */
  active: DecalState | null = null;
  private params: Params | null = null;
  private group = 0;
  /** Screen points not walked yet, and where the walk is. */
  private path: [number, number][] = [];
  private pos: [number, number] = [0, 0];
  /** Steadies the pointer (slow = smoothed, fast = as is); the stroke still ends where it was let go. */
  private smooth = new OneEuro();
  private raw: [number, number] | null = null;
  /** Pointer samples beyond the selected silhouette, waiting for a deliberate handoff. */
  private crossing: BoundarySample[] = [];
  /** True while a depth-only handoff to a farther surface is still unconfirmed. */
  private waitingForDepthHandoff = false;
  /** Finished pieces of the stroke in progress (merged into one bitmap when it ends), with their picture once it's there. */
  private pieces: { st: DecalState; baked: { piece: BakedPiece; tex: MarkerTexture } | null }[] = [];
  /** When recent pieces started: many in a row = a ragged area, so be less eager to split there. */
  private chainTimes: number[] = [];
  /** Brush samples (u, v, decal x, y) not yet sent. */
  private samples: number[] = [];
  private lastSend = 0;
  private readonly scene: Scene;
  private readonly strokes: Strokes;
  private readonly room: LiveRoom;
  private readonly baker: PieceBaker;

  constructor(scene: Scene, strokes: Strokes, room: LiveRoom, baker: PieceBaker) {
    this.scene = scene;
    this.strokes = strokes;
    this.room = room;
    this.baker = baker;
  }

  /** Start a stroke at this screen point. False: there's no surface to draw on here. */
  /** `ms`: when the pointer was there. */
  start(x: number, y: number, params: Params, group: number, ms = performance.now()): boolean {
    this.params = params;
    this.group = group;
    const b = this.scene.toPanorama(x, y);
    const st = b && this.newPiece(b);
    if (!st) return false;
    st.prev.screen = [x, y];
    this.dropPieces();
    this.path = [];
    this.pos = [x, y];
    this.smooth = new OneEuro();
    this.smooth.filter(x, y, ms);
    this.raw = null;
    this.chainTimes = [];
    this.begin(st);
    return true;
  }

  point(x: number, y: number, ms = performance.now()): void {
    this.raw = [x, y];
    this.path.push(this.smooth.filter(x, y, ms));
  }

  /** Pieces of the stroke in progress that are done. */
  finishedPieces(): MarkerTexture[] {
    return this.pieces.flatMap((p) => p.baked?.tex ?? []);
  }

  /** ... and those that have no picture yet. */
  waitingPieces(): DecalState[] {
    return this.pieces.flatMap((p) => (p.baked || !p.st.hasPaint ? [] : p.st));
  }

  /**
   * Walk the stroke along the surface through every pointer position since the last frame, in small
   * steps, then let the brush paint that bit. Fast moves are followed exactly like slow ones.
   */
  advance(): void {
    const path = this.path;
    if (!path.length) return;
    this.path = [];
    // steps of about one depth-map pixel (bigger ones could skip over a depth edge)
    const pxPerCell = Math.max(1, this.scene.height) / ((this.scene.fov / 180) * 1024);
    const step = Math.min(5, Math.max(2, pxPerCell));
    for (const [x, y] of path) {
      const [fx, fy] = this.pos;
      const n = Math.max(1, Math.ceil(Math.hypot(x - fx, y - fy) / step));
      for (let k = 1; k <= n; k++) this.step(fx + ((x - fx) * k) / n, fy + ((y - fy) * k) / n);
      this.pos = [x, y];
    }
    if (this.active) this.paintTrack(this.active);
  }

  /** The stroke is over: its pieces become one bitmap, on screen, undoable and shared right away. */
  end(moved: boolean): void {
    // finish the line: the smoothed path trails the pointer a little, so it ends where it was let go
    if (this.raw) this.path.push(this.raw);
    this.raw = null;
    this.advance();
    const st0 = this.active;
    if (st0 && st0.off.length > 1 && moved && !this.waitingForDepthHandoff) this.leaveSurface();
    const st = this.active;
    if (!st) return;
    this.endPiece(st);
    for (const p of [...this.pieces]) this.baker.finish(p.st);
    const pieces = this.pieces.flatMap((p) => p.baked ?? []);
    this.pieces = [];
    if (!pieces.length) { this.scene.redraw(); return; }
    let tex = pieces[0].tex;
    if (pieces.length > 1) {
      tex = pieceTexture(mergePieces(pieces.map((p) => p.piece)), st);
      for (const p of pieces) this.strokes.forget(p.tex);
    }
    tex.isLocal = true;
    this.strokes.add(tex);
    this.room.history.add(tex);
    void this.room.share(tex);
    this.scene.redraw();
  }

  /** A piece of our stroke starts here: everyone else rebuilds the same decal and brush. */
  private begin(st: DecalState): void {
    this.active = st;
    this.samples = [];
    this.crossing = [];
    this.waitingForDepthHandoff = false;
    realtime.send({
      t: "stroke_start", color: st.params.color, lineWidth: st.params.lineWidth, toolType: st.toolType,
      u: st.start[0], v: st.start[1], fov: st.fov, group: st.group, seed: st.seed, wpp: st.geo.s, scale: st.scale,
    });
  }

  /** One small step of the stroke's path on screen. */
  private step(x: number, y: number): void {
    const st = this.active;
    const hit = st && this.scene.toPanorama(x, y);
    if (!st || !hit) return;
    const b = st.geo.hasObjectMask ? this.followObjectBoundary(st, hit, x, y) : hit;
    if (!b) return;
    if (!st.geo.isSurface(b[0], b[1])) {
      // over the sky: the pen is up until the path is back on something
      st.gap = true;
      st.off = [];
      this.waitingForDepthHandoff = false;
      return;
    }
    if (!st.geo.hasObjectMask && isDepthOccluder(st.deep, st.prev.basic, b, st.way)) {
      // Wait at the last visible point on the receiving surface. A foreground
      // object under the pointer must not start a new piece of the stroke.
      st.off = [];
      noteBehind(st.deep, st.way, st.prev.basic, b);
      this.waitingForDepthHandoff = false;
      return;
    }
    if (st.way.behind) {
      // Out from behind something: on a piece of its own. On the same one the brush took the way across
      // for a fast flick and threw drops onto the thing, and the sheet came round it bent.
      st.way.behind = null;
      if (CLEAN_OBJECTS && Math.hypot(x - st.prev.screen[0], y - st.prev.screen[1]) > 24 && this.chain(x, y, b, this.sizeAt(st, b))) return;
    }
    // how far the path may be off this surface before the stroke continues on the other one
    // (thin things like railings are skipped; ragged areas like trees split less eagerly)
    const now = performance.now();
    this.chainTimes = this.chainTimes.filter((t) => now - t < 400);
    const hop = Math.min(48, 6 + 4 * this.chainTimes.length);
    const d = st.geo.reach(b[0], b[1]);
    if (d && continues(st, b, d)) {
      if (!st.gap || Math.hypot(x - st.prev.screen[0], y - st.prev.screen[1]) <= hop) {
        st.gap = false;
        st.off = [];
        this.waitingForDepthHandoff = false;
        st.prev = { basic: b, decal: d, screen: [x, y] };
        st.track.push(st.prev);
        noteWay(st.deep, st.way, b);
        if (Math.hypot(d[0] - st.marked[0], d[1] - st.marked[1]) > st.nearRadius * 0.4) {
          st.geo.markNear(b[0], b[1], st.nearRadius * st.geo.s);
          st.marked = d;
        }
        return;
      }
      this.chain(x, y, b, this.sizeAt(st, b));
      return;
    }
    const own = st.geo.distanceAt(st.prev.basic[0], st.prev.basic[1]), there = st.geo.distanceAt(b[0], b[1]);
    const behind = !st.geo.hasObjectMask && there > own * STROKE_DEPTH_JUMP && !(TRUE_SIZE && onItsPlane(st, b));
    if (behind !== this.waitingForDepthHandoff) st.off = [];
    this.waitingForDepthHandoff = behind;
    st.off.push([x, y]);
    const [ox, oy] = st.off[0];
    const travel = Math.hypot(x - ox, y - oy);
    if (behind) {
      // (then from the object's edge on, so the line has no gap there)
      if (travel >= Math.max(16, Math.min(36, st.nearRadius))) { if (CLEAN_OBJECTS) this.leaveSurface(); else this.chain(x, y, b); }
    } else if (travel >= hop) {
      this.leaveSurface();
    }
  }

  private followObjectBoundary(st: DecalState, hit: [number, number], x: number, y: number): [number, number] | null {
    const g = st.geo;
    const target = g.objectAt(...hit);
    const onCurrentSurface = g.objectId ? g.objectPoint(...hit) : target === 0 ? hit : null;
    if (onCurrentSurface) {
      this.crossing = [];
      return onCurrentSurface;
    }
    st.off = [];
    if (!g.isSurface(...hit)) {
      this.crossing = [];
      return null;
    }
    const previous = this.crossing.at(-1);
    if (previous && (g.objectAt(...previous.basic) !== target || g.step(previous.basic, hit).depth > 1.12)) {
      this.crossing = [];
    }
    this.crossing.push({ screen: [x, y], basic: hit });
    const first = this.crossing[0];
    const touching = g.step(st.prev.basic, first.basic).depth <= 1.12;
    if (!g.objectId && !touching) {
      // An object at a distinct depth interrupts the view of the background. At a contact
      // edge we can hand off in either direction, including from a wall back onto its fixture.
      this.crossing = [];
      return null;
    }
    // A short move suffices at a contact edge. A depth jump needs a wider move before we
    // start painting the background. Scale the tolerance with the brush, with limits for touch.
    const distance = touching ? Math.max(5, Math.min(12, st.nearRadius * 0.25))
      : Math.max(16, Math.min(36, st.nearRadius));
    if (Math.hypot(x - first.screen[0], y - first.screen[1]) < distance) return null;

    const samples = this.crossing;
    this.crossing = [];
    if (touching) {
      const scale = g.worldPerPxAt(...st.prev.basic) ?? undefined;
      if (this.chain(...first.screen, first.basic, scale)) {
        for (const sample of samples.slice(1)) this.step(...sample.screen);
      }
    } else {
      this.chain(x, y, hit);
    }
    return null;
  }
  /** The path is off this piece's surface for good: continue the stroke from where it left. */
  private leaveSurface(): void {
    const st = this.active;
    if (!st || !st.off.length) return;
    const off = st.off;
    st.off = [];
    const hit = this.scene.toPanorama(off[0][0], off[0][1]);
    const b = hit && (st.geo.objectId ? st.geo.objectPoint(hit[0], hit[1]) : hit);
    if (!b) return;
    // still the same surface (the unwrap just ended here): join on at the last painted point
    const near = st.geo.step(st.prev.basic, b);
    const moved = st.hasPaint || st.track.length > 0; // a piece that got nowhere isn't joined onto again
    const joined = moved && !st.gap && near.depth < 1.15 && Math.hypot(off[0][0] - st.prev.screen[0], off[0][1] - st.prev.screen[1]) < 8;
    const ok = joined
      ? this.chain(st.prev.screen[0], st.prev.screen[1], st.prev.basic, this.sizeAt(st, st.prev.basic) ?? st.geo.worldPerPxAt(...st.prev.basic) ?? undefined)
      : this.chain(off[0][0], off[0][1], b, this.sizeAt(st, b));
    if (!ok) { st.gap = true; return; }
    for (const [x, y] of joined ? off : off.slice(1)) this.step(x, y);
  }

  /** The brush's size at b where a stroke goes on over the same surface: a line down a road goes on as
   * thin as it got there (it jumped back to a fresh brush's size). Undefined: something else, start afresh. */
  private sizeAt(st: DecalState, b: [number, number]): number | undefined {
    if (!TRUE_SIZE || st.geo.step(st.prev.basic, b).depth > 1.3) return undefined;
    return st.geo.worldPerPxAt(...b) ?? undefined;
  }

  /** Finish the current piece and continue the same stroke on a new one starting at this point. */
  private chain(x: number, y: number, b: [number, number], worldPerPx?: number): boolean {
    const st = this.active;
    if (!st) return false;
    const next = this.newPiece(b, worldPerPx, CLEAN_OBJECTS ? st.seed : undefined); // (the same tip all along)
    if (!next) { st.gap = true; return false; }
    next.prev.screen = [x, y];
    this.endPiece(st);
    next.tool.resume(st.tool);
    next.way.been = st.way.been.concat(next.way.been).slice(-100);
    this.chainTimes.push(performance.now());
    this.begin(next);
    return true;
  }

  /** Hand the path walked so far to the brush (and to everyone watching). */
  private paintTrack(st: DecalState): void {
    const track = st.track;
    if (!track.length) return;
    let dist = 0, p = st.painted;
    for (const t of track) { dist += Math.hypot(t.decal[0] - p[0], t.decal[1] - p[1]); p = t.decal; }
    if (dist < 1) return; // too little yet: paint it with the next frame
    st.track = [];
    const round = (v: number) => Math.round(v * 100) / 100;
    const pts = track.map((t) => [round(t.decal[0]), round(t.decal[1])] as [number, number]);
    const keep = simplify(st.painted, pts, 0.6);
    const kept = keep.map((i) => pts[i]);
    keep.forEach((i, k) => {
      const mid = k < keep.length - 1;
      this.samples.push(+track[i].basic[0].toFixed(6), +track[i].basic[1].toFixed(6), pts[i][0] + (mid ? MID_SAMPLE : 0), pts[i][1]);
    });
    this.sendSamples();
    paintFrame(st, kept, track[track.length - 1].basic);
  }

  /** End a piece: it becomes a picture over the next frames, while the stroke goes on. */
  private endPiece(st: DecalState): void {
    this.paintTrack(st);
    this.sendSamples(true);
    realtime.send({ t: "stroke_end" });
    const done: SurfacePen["pieces"][number] = { st, baked: null };
    this.pieces.push(done);
    this.baker.add(st, (piece) => {
      if (piece) done.baked = { piece, tex: pieceTexture(piece, st) };
      else this.pieces = this.pieces.filter((p) => p !== done);
    });
    if (this.active === st) this.active = null;
  }

  private dropPieces(): void {
    for (const { st, baked } of this.pieces) {
      if (baked) this.strokes.forget(baked.tex);
      else this.baker.drop(st);
    }
    this.pieces = [];
  }

  dispose(): void {
    this.active = null;
    this.dropPieces();
  }

  /** Send the brush samples gathered so far (~20 times a second; force = now, e.g. stroke end). */
  private sendSamples(force = false): void {
    const pts = this.samples;
    if (!pts.length) return;
    const now = performance.now();
    if (!force && now - this.lastSend < 50 && pts.length < 4 * 120) return;
    this.lastSend = now;
    this.samples = [];
    for (let i = 0; i < pts.length; i += 4 * 120) {
      const part = pts.slice(i, i + 4 * 120);
      realtime.send({ t: "stroke_point", u: part[part.length - 4], v: part[part.length - 3], pts: part });
    }
  }

  private newPiece(b: [number, number], worldPerPx?: number, seed = Math.floor(Math.random() * 2 ** 31)): DecalState | null {
    const s = this.scene;
    if (!canPaintSurfaces(s) || !this.params) return null;
    return startPiece(s.deep, b, s.radPerPx, worldPerPx, TRUE_SIZE && worldPerPx !== undefined, this.params, seed, this.group, s.fov, this.params.size);
  }
}
