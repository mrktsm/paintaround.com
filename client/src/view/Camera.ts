import type { Viewer } from 'mapillary-js';
import { rotateBy, zoomTo } from '../viewer/mapillaryInternals';

interface Point { x: number; y: number }
interface Move { dx: number; dy: number; time: number }

/** A drag (one point) or pinch (the middle of two). */
interface Gesture {
  last: Point;
  moves: Move[];
  touch: boolean;
  /** (only used before the photo is shown, when the spot under the finger can't be read yet) */
  fov: number | null;
  /** The distance between the two fingers of a pinch. */
  pinch: number | null;
  /**
   * Two fingers either look around or zoom, decided once they've moved a little (like Freeform):
   * looking around, fingers drifting apart never zoom; zooming follows the fingers exactly.
   * Null until decided (nothing moves meanwhile; it catches up once decided).
   */
  mode: 'pan' | 'zoom' | null;
  /** where the two fingers started (the middle, and how far apart), or the spread when it locked to pan */
  from: { at: Point; pinch: number };
}

/**
 * Deciding between looking around and zooming (tldraw's numbers): fingers spreading or closing by
 * ZOOM_PX zoom (checked first), the middle moving PAN_PX looks around, and while looking around,
 * spreading by SWITCH_PX from the start still turns it into zooming. Zooming stays zooming.
 */
const DECIDE = { ZOOM_PX: 24, PAN_PX: 16, SWITCH_PX: 64 };

/** How much of its speed the view keeps per millisecond after letting go: fingers flick it far, like scrolling. */
const GLIDE = { touch: 0.9972, mouse: 0.993 };
const MAX_ZOOM = 3;
/** past this far from the horizon (in the photo's height, 0.5 = straight up/down: here 63°) a drag turns by screen distance */
const POLE_V = 0.35;

const middle = ([a, b]: Point[]): Point => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
const distance = ([a, b]: Point[]): number => Math.hypot(b.x - a.x, b.y - a.y);

/** Looking around: dragging, pinching, the wheel or trackpad, keys, and gliding on after letting go. */
export class Camera {
  private gesture: Gesture | null = null;
  private glideFrame: number | null = null;
  /** Null until asked for. */
  private zoom: number | null = null;
  private fov = 90;
  private held = { x: 0, y: 0, zoom: 0 };
  private keyFrame: number | null = null;
  /**
   * One decision per gesture: a fast two-finger flick sends big whole-number steps that look like a
   * mouse wheel, so judging every event alone made fast swipes zoom mid-pan. Once a gesture looks
   * like a trackpad it stays a pan until the wheel events pause.
   */
  private wheelKind: 'trackpad' | 'wheel' | null = null;
  private lastWheel = 0;
  /** the last field of view the viewer reported, so a gesture can start moving right away */
  private knownFov: number | null = null;
  private readonly container: HTMLElement;
  private readonly viewer: () => Viewer | null;
  /** the point of the panorama under a spot on the screen (null when it can't be told yet) */
  private readonly toPanorama: (x: number, y: number) => [number, number] | null;

  constructor(container: HTMLElement, viewer: () => Viewer | null, toPanorama: (x: number, y: number) => [number, number] | null = () => null) {
    this.container = container;
    this.viewer = viewer;
    this.toPanorama = toPanorama;
  }

  get dragging(): boolean {
    return !!this.gesture && this.gesture.pinch === null;
  }

  get pinching(): boolean {
    return this.gesture ? this.gesture.pinch !== null : false;
  }

  /** Start turning with one point (a drag) or two (which also zoom). */
  start(points: Point[], touch = points.length > 1): void {
    const viewer = this.viewer();
    if (!viewer) return;
    this.stop();
    const two = points.length > 1;
    const at = two ? middle(points) : points[0], pinch = two ? distance(points) : null;
    const g: Gesture = { last: at, moves: [], touch, fov: this.knownFov, pinch, mode: two ? null : 'pan', from: { at, pinch: pinch ?? 0 } };
    this.gesture = g;
    void Promise.all([viewer.getFieldOfView(), viewer.getZoom()]).then(([fov, zoom]) => {
      this.zoom = zoom;
      this.knownFov = g.fov = fov;
    });
  }

  move(points: Point[]): void {
    const g = this.gesture, viewer = this.viewer();
    if (!g || !viewer) return;
    if (g.pinch !== null && points.length < 2) return;
    const at = g.pinch === null ? points[0] : middle(points);
    const dist = g.pinch === null ? 0 : distance(points);
    if (g.mode === null) {
      const travel = Math.hypot(at.x - g.from.at.x, at.y - g.from.at.y), spread = Math.abs(dist - g.from.pinch);
      if (spread > DECIDE.ZOOM_PX) g.mode = 'zoom';
      else if (travel > DECIDE.PAN_PX) g.mode = 'pan';
      else return; // (it catches up once decided)
    } else if (g.mode === 'pan' && g.pinch !== null && Math.abs(dist - g.from.pinch) > DECIDE.SWITCH_PX) {
      g.mode = 'zoom'; // clearly pinching after all
      g.pinch = dist;
    }
    const { dx, dy } = this.grab(g.last, at, g.fov ?? 90);
    rotateBy(viewer, dx, dy);
    g.moves.push({ dx, dy, time: performance.now() });
    if (g.moves.length > 20) g.moves.shift();
    g.last = at;
    if (g.pinch === null) return;
    // zoom is in powers of two: the photo between the fingers stays between them
    if (g.mode === 'zoom' && this.zoom !== null) this.zoomTo(viewer, this.zoom + Math.log2(dist / Math.max(1, g.pinch)));
    g.pinch = dist;
  }

  /** Let go: the view glides on. */
  end(): void {
    const g = this.gesture, now = performance.now();
    this.gesture = null;
    const moves = g?.moves.filter(m => now - m.time <= 80) ?? [];
    if (!g || moves.length < 2 || now - moves[moves.length - 1].time > 50) return; // held still before letting go
    const time = Math.max(16, now - moves[0].time);
    let vx = moves.slice(1).reduce((sum, m) => sum + m.dx, 0) / time, vy = moves.slice(1).reduce((sum, m) => sum + m.dy, 0) / time;
    const keep = g.touch ? GLIDE.touch : GLIDE.mouse;
    let last = now;
    const glide = (t: number) => {
      const viewer = this.viewer(), dt = Math.min(50, Math.max(0, t - last));
      last = t;
      this.glideFrame = null;
      if (!viewer || Math.hypot(vx, vy) < 1e-6) return;
      rotateBy(viewer, vx * dt, vy * dt);
      vx *= keep ** dt;
      vy *= keep ** dt;
      this.glideFrame = requestAnimationFrame(glide);
    };
    this.glideFrame = requestAnimationFrame(glide);
  }

  /** Let go without gliding. */
  cancel(): void {
    this.gesture = null;
  }

  /** Turn and zoom for as long as keys are held: -1, 0 or 1 each. */
  hold(x: number, y: number, zoom: number): void {
    this.held = { x, y, zoom };
    if (this.keyFrame !== null || (!x && !y && !zoom)) return;
    this.stop();
    let last = performance.now();
    const now = { x: 0, y: 0, zoom: 0 }; // eased, so it starts and stops softly
    const frame = (t: number) => {
      const viewer = this.viewer(), dt = Math.min(50, Math.max(0, t - last)), ease = 1 - 0.988 ** dt;
      last = t;
      for (const k of ['x', 'y', 'zoom'] as const) now[k] += (this.held[k] - now[k]) * ease;
      const idle = !this.held.x && !this.held.y && !this.held.zoom && Math.hypot(now.x, now.y, now.zoom) < 0.01;
      this.keyFrame = null;
      if (!viewer || idle) return;
      void viewer.getFieldOfView().then(f => { this.fov = f; });
      const degrees = (this.fov * 0.9 * dt) / 1000;
      if (now.x || now.y) rotateBy(viewer, (now.x * degrees) / 360, (now.y * degrees) / 180);
      if (Math.abs(now.zoom) > 0.01) {
        if (this.zoom === null) this.askZoom(viewer);
        else this.zoomTo(viewer, this.zoom + (now.zoom * 1.3 * dt) / 1000);
      }
      this.keyFrame = requestAnimationFrame(frame);
    };
    this.keyFrame = requestAnimationFrame(frame);
  }

  /** Stop gliding. */
  stop(): void {
    if (this.glideFrame !== null) cancelAnimationFrame(this.glideFrame);
    this.glideFrame = null;
  }

  /** Two-finger swipe on a trackpad looks around, pinching zooms, a mouse wheel zooms. */
  wheel(e: WheelEvent): void {
    const viewer = this.viewer();
    if (!viewer) return;
    e.preventDefault();
    if (!e.ctrlKey && this.isTrackpad(e)) {
      this.stop();
      void viewer.getFieldOfView().then(f => { this.fov = f; });
      // same feel as dragging: fingers move left -> scene follows -> camera turns right
      const { dx, dy } = this.turn(e.deltaX, e.deltaY, this.fov);
      rotateBy(viewer, dx, dy);
      return;
    }
    if (this.zoom === null) {
      this.askZoom(viewer);
      return;
    }
    // pinch (a wheel event with ctrl) sends small deltas: scaled up so zooming feels natural
    this.zoomTo(viewer, this.zoom - e.deltaY * (e.ctrlKey ? 0.01 : 0.002));
  }

  private askZoom(viewer: Viewer): void {
    void viewer.getZoom().then(z => { this.zoom ??= z; });
  }

  private zoomTo(viewer: Viewer, zoom: number): void {
    this.zoom = Math.max(0, Math.min(MAX_ZOOM, zoom));
    zoomTo(viewer, this.zoom);
  }

  /**
   * Trackpad scrolls are in pixels, with small or fractional steps or a horizontal part; Chrome and
   * Safari also report them with wheelDelta exactly -3 times delta (a mouse notch is ±120). Mouse
   * wheels send larger whole-number vertical steps.
   */
  private isTrackpad(e: WheelEvent): boolean {
    const now = performance.now();
    if (now - this.lastWheel > 220) this.wheelKind = null;
    this.lastWheel = now;
    const { wheelDeltaY } = e as WheelEvent & { wheelDeltaY?: number };
    const looksLike = e.deltaMode === 0 && (
      e.deltaX !== 0 || !Number.isInteger(e.deltaY) || Math.abs(e.deltaY) < 40 ||
      (!!wheelDeltaY && wheelDeltaY === -3 * e.deltaY));
    if (looksLike) this.wheelKind = 'trackpad'; // a wheel never sends these
    else this.wheelKind ??= 'wheel';
    return this.wheelKind === 'trackpad';
  }

  /**
   * How far to turn so the photo under `from` ends up under `to`: the spot that was grabbed stays
   * under the finger, also looking up or down and near the screen's edges. Both points are read with
   * the same (last rendered) camera, so a turn that hasn't been drawn yet doesn't throw it off.
   */
  private grab(from: Point, to: Point, fov: number): { dx: number; dy: number } {
    const a = this.toPanorama(from.x, from.y), b = a && this.toPanorama(to.x, to.y);
    // near straight up or down every direction meets in one point: there a finger's few pixels are
    // half a turn of the photo, and keeping that spot under the finger spun the view about (Dec 2026).
    // Turning by the screen distance instead behaves the same everywhere.
    const nearPole = (p: [number, number]) => Math.abs(p[1] - 0.5) > POLE_V;
    if (a && b && !nearPole(a) && !nearPole(b)) {
      const du = a[0] - b[0];
      return { dx: du - Math.round(du), dy: a[1] - b[1] }; // (the short way across the seam)
    }
    const { dx, dy } = this.turn(to.x - from.x, to.y - from.y, fov); // before the photo is shown
    return { dx: -dx, dy: -dy };
  }

  /** Screen px -> how much of the panorama that is (it spans 360° × 180°), in the middle of the screen. */
  private turn(x: number, y: number, fov: number): { dx: number; dy: number } {
    const radiansPerPx = (2 * Math.tan((fov * Math.PI) / 360)) / this.size().height;
    return { dx: (x * radiansPerPx) / (2 * Math.PI), dy: (y * radiansPerPx) / Math.PI };
  }

  private size(): { width: number; height: number } {
    return { width: this.container.clientWidth || window.innerWidth, height: this.container.clientHeight || window.innerHeight };
  }
}
