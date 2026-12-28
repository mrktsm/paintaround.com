import type { CursorState } from "../../../shared/realtime";
import { SurfaceDecal, surfaceRing } from "../deep/surfaceDecal";
import { cursorPaths, OCCLUDED_CURSOR_DASH, surfaceCursorOutline, type BasicPoint } from "./cursorSurface";
import type { Scene } from "./scene";
import type { DecalState } from "./surfaceStrokes";

/** Other people's rings fade in/out over this long instead of popping. */
const FADE_MS = 250;

/**
 * Cursors arrive ~20 times a second, unevenly (the network bunches them), which looks like 10 fps.
 * So each ring is shown a little in the past and moved in straight lines between the positions that
 * really arrived, every frame: the real path at the screen's rate, no easing added and nothing
 * guessed ahead (games show other players the same way). The delay follows how often their
 * updates actually come, within these bounds (ms).
 */
const DELAY_MIN = 60, DELAY_MAX = 160;
/** A ring asked to hide waits this long first (ms): a phone hides it at every finger lift and over the
 * sky, so someone drawing fast in short strokes had their ring fading out and in all the time. */
const HIDE_GRACE_MS = 600;
/** A gap longer than this is a pause, not a slow move: the ring jumps (ms). */
const PAUSE_MS = 300;
/** Positions kept per person. */
const KEEP = 8;

interface Sample { t: number; u: number; v: number; radius: number }

/** Someone's cursor: an outline the size of their brush, wrapped onto the surface. */
interface Ring {
  samples: Sample[];
  /** where it's drawn now (u, v, radius), to skip rebuilding when nothing moved */
  shown: [number, number, number] | null;
  pts: [number, number][];
  occluded?: boolean[];
  paint: string | null;
  path: SVGPathElement;
  halo: SVGPathElement;
  dashed: SVGPathElement;
  timer: ReturnType<typeof setTimeout>;
  /** set while fading out; cleared if the cursor comes back before it's gone */
  fadeOut: ReturnType<typeof setTimeout> | null;
  /** set while waiting to hide (see HIDE_GRACE_MS) */
  hiding: ReturnType<typeof setTimeout> | null;
}

/** Other people's cursors, drawn over the photo. */
export class PeerCursors {
  /** Everyone's cursor colour, by id. */
  readonly colors = new Map<string, string>();
  /** Everyone's brush radius (radians), from their cursor. */
  readonly brush = new Map<string, number>();
  private readonly rings = new Map<string, Ring>();
  private svg: SVGSVGElement | null = null;
  private readonly scene: Scene;
  private readonly activeStroke: (id: string) => DecalState | undefined;
  private frame = 0;

  constructor(scene: Scene, activeStroke: (id: string) => DecalState | undefined) {
    this.scene = scene;
    this.activeStroke = activeStroke;
  }

  private layer(): SVGSVGElement {
    if (!this.svg) {
      const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg") as SVGSVGElement;
      svg.style.cssText = "position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:11;overflow:visible";
      this.scene.container.appendChild(svg);
      this.svg = svg;
    }
    return this.svg;
  }

  set(id: string, c: CursorState): void {
    const svg = this.layer();
    this.brush.set(id, c.radius);
    if (this.scene.isSky(c.u, c.v)) return this.hide(id); // nothing to paint up there
    let rc = this.rings.get(id);
    if (!rc) {
      const NS = "http://www.w3.org/2000/svg";
      const halo = document.createElementNS(NS, "path") as SVGPathElement;
      halo.setAttribute("fill", "none");
      // same weights as our own brush ring (3px halo under a 1.5px line), just in their colour
      halo.setAttribute("stroke", "rgba(0,0,0,0.45)");
      halo.setAttribute("stroke-width", "3");
      halo.setAttribute("stroke-linejoin", "round");
      const path = document.createElementNS(NS, "path") as SVGPathElement;
      path.setAttribute("stroke-width", "1.5");
      path.setAttribute("stroke-linejoin", "round");
      const dashed = path.cloneNode() as SVGPathElement;
      dashed.setAttribute("fill", "none");
      dashed.setAttribute("stroke-dasharray", OCCLUDED_CURSOR_DASH);
      dashed.setAttribute("stroke-opacity", "0.65");
      dashed.dataset.peerOccluded = id;
      // fade in: start transparent, ease to visible next frame
      for (const el of [halo, path, dashed]) {
        el.style.transition = `opacity ${FADE_MS}ms ease`;
        el.style.opacity = "0";
      }
      svg.append(dashed, halo, path);
      requestAnimationFrame(() => { halo.style.opacity = "1"; path.style.opacity = "1"; dashed.style.opacity = "1"; });
      rc = { samples: [], shown: null, pts: [], paint: null, path, halo, dashed, timer: setTimeout(() => {}, 0), fadeOut: null, hiding: null };
      this.rings.set(id, rc);
    } else if (rc.hiding) {
      clearTimeout(rc.hiding);
      rc.hiding = null;
    }
    if (rc.fadeOut) {
      // came back while fading out: cancel and fade back in
      clearTimeout(rc.fadeOut);
      rc.fadeOut = null;
      rc.halo.style.opacity = "1";
      rc.path.style.opacity = "1";
      rc.dashed.style.opacity = "1";
    }
    rc.paint = c.paint;
    // Ring = this person's colour only, never their paint (like tldraw/Figma: identity on the
    // cursor, content colour only in the stroke itself). Their paint shows once they draw.
    const color = this.colors.get(id) ?? "#ffffff";
    rc.path.setAttribute("stroke", color);
    rc.dashed.setAttribute("stroke", color);
    rc.path.setAttribute("fill", "none");
    rc.path.dataset.peer = id;
    clearTimeout(rc.timer);
    rc.timer = setTimeout(() => this.remove(id), 5000); // idle -> fade away
    const now = performance.now();
    // back after a pause (or the first time): start from here instead of sliding over from where they stopped
    if (rc.samples.length && now - rc.samples[rc.samples.length - 1].t > PAUSE_MS) rc.samples = [];
    const fresh = !rc.samples.length;
    rc.samples.push({ t: now, u: c.u, v: c.v, radius: c.radius });
    if (rc.samples.length > KEEP) rc.samples.shift();
    if (fresh) this.shape(id, rc, c.u, c.v, c.radius); // first sighting: right where they are
    this.frame ||= requestAnimationFrame(this.tick);
  }

  /** Every frame while someone's ring is still catching up: move it along their real path. */
  private readonly tick = (): void => {
    this.frame = 0;
    const now = performance.now();
    let moving = false;
    for (const [id, rc] of this.rings) {
      const s = rc.samples;
      if (!s.length) continue;
      // a little behind their latest position: about one and a half of their usual gaps
      const gaps = s.slice(1).map((x, i) => x.t - s[i].t).sort((a, b) => a - b);
      const gap = gaps.length ? gaps[gaps.length >> 1] : 50;
      const at = now - Math.min(DELAY_MAX, Math.max(DELAY_MIN, gap * 1.5));
      const last = s[s.length - 1];
      let u = last.u, v = last.v, radius = last.radius;
      if (s.length > 1 && at < last.t) { // one position so far: just show it
        moving = true;
        let i = s.length - 2;
        while (i > 0 && s[i].t > at) i--;
        const a = s[i], b = s[i + 1];
        const k = Math.min(1, Math.max(0, (at - a.t) / Math.max(1, b.t - a.t)));
        let du = b.u - a.u;
        if (du > 0.5) du -= 1; else if (du < -0.5) du += 1; // the short way across the panorama's seam
        u = (((a.u + du * k) % 1) + 1) % 1;
        v = a.v + (b.v - a.v) * k;
        radius = a.radius + (b.radius - a.radius) * k;
      }
      const shown = rc.shown;
      if (!shown || shown[0] !== u || shown[1] !== v || shown[2] !== radius) this.shape(id, rc, u, v, radius);
    }
    if (moving) this.frame = requestAnimationFrame(this.tick);
  };

  /** Build their ring at (u, v) on the surface and draw it. */
  private shape(id: string, rc: Ring, u: number, v: number, radius: number): void {
    rc.shown = [u, v, radius];
    // ring in panorama coords on the surface, sized from their brush angle at our zoom
    const { radPerPx, deep } = this.scene;
    const radiusPx = Math.max(2, radius / radPerPx);
    const active = this.activeStroke(id);
    const outline = deep && (active || rc.paint) ? surfaceCursorOutline(deep, [u, v], radiusPx, radPerPx, active) : null;
    let pts = outline?.points ?? [];
    if (!pts.length && deep) {
      const decal = SurfaceDecal.create(deep, u, v, radPerPx);
      if (decal) pts = surfaceRing(deep, decal.basis, radiusPx * decal.basis.s, 64);
    }
    if (!pts.length) {
      // no depth here: a small ring in panorama space around the point
      const r = radius / (2 * Math.PI);
      for (let k = 0; k <= 64; k++) {
        const a = (k / 64) * Math.PI * 2;
        pts.push([u + Math.cos(a) * r, v + Math.sin(a) * r * 2]);
      }
    }
    rc.pts = pts;
    rc.occluded = outline?.occluded;
    this.place(rc);
  }

  private place(rc: Ring): void {
    const sync = this.scene.projection();
    if (!sync) return;
    const projected = rc.pts.map((p): BasicPoint | null => {
      try {
        const sp = sync.proj.basicToCanvas(p, sync.container, sync.renderCamera, sync.transform);
        return sp ? [sp[0], sp[1]] : null;
      } catch {
        return null;
      }
    });
    const { solid, dashed } = cursorPaths(projected, rc.occluded);
    rc.path.setAttribute("d", solid);
    rc.halo.setAttribute("d", solid);
    rc.dashed.setAttribute("d", dashed);
  }

  /** The camera moved (or zoomed: the ring's size depends on it): keep every ring on its spot in the scene. */
  reproject(): void {
    for (const [id, rc] of this.rings) if (rc.shown) this.shape(id, rc, ...rc.shown);
  }

  /** They hid their ring (finger lifted, over the sky): it goes unless it's back within HIDE_GRACE_MS. */
  hide(id: string): void {
    const rc = this.rings.get(id);
    if (!rc || rc.hiding || rc.fadeOut) return;
    rc.hiding = setTimeout(() => { rc.hiding = null; this.remove(id); }, HIDE_GRACE_MS);
  }

  /** Fade their ring out (idle, left); instant when switching rooms. */
  remove(id: string, instant = false): void {
    const rc = this.rings.get(id);
    if (!rc) return;
    clearTimeout(rc.timer);
    if (rc.hiding) { clearTimeout(rc.hiding); rc.hiding = null; }
    const drop = () => {
      if (rc.fadeOut) clearTimeout(rc.fadeOut);
      rc.path.remove();
      rc.halo.remove();
      rc.dashed.remove();
      if (this.rings.get(id) === rc) this.rings.delete(id);
    };
    if (instant) return drop();
    if (rc.fadeOut) return; // already fading
    rc.halo.style.opacity = "0";
    rc.path.style.opacity = "0";
    rc.dashed.style.opacity = "0";
    rc.fadeOut = setTimeout(drop, FADE_MS);
  }

  clear(): void {
    for (const id of [...this.rings.keys()]) this.remove(id, true);
  }

  dispose(): void {
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.clear();
    this.svg?.remove();
    this.svg = null;
  }
}
