/**
 * The parts of mapillary-js that aren't in its public API but that drawing in sync with the photo
 * needs: turning the camera freely, and the camera the current frame is rendered with. Everything
 * reaches them through here, so an update of mapillary-js has one place to check.
 */
import type { Viewer } from 'mapillary-js';

interface Matrix {
  elements: number[];
  clone(): Matrix & { invert(): Matrix };
}

/** The camera the photo is being rendered with. */
export interface RenderCamera {
  perspective?: { projectionMatrix?: Matrix; matrixWorldInverse?: Matrix };
}

/** How the photo is placed in the world. */
export interface PhotoTransform {
  rt?: Matrix;
  cameraType?: string;
  focal: number;
  width: number;
  height: number;
  ck1?: number;
  ck2?: number;
  orientation?: number;
}

export interface Subscription { unsubscribe(): void }
interface Observable<T> { subscribe(next: (value: T) => void): Subscription }

export interface Projection {
  basicToCanvas(basic: number[], container: HTMLElement, camera: RenderCamera, transform: PhotoTransform): [number, number] | null;
  canvasToBasic(canvas: number[], container: HTMLElement, camera: RenderCamera, transform: PhotoTransform): [number, number] | null;
}

interface StateService {
  currentTransform$?: Observable<PhotoTransform>;
  currentState$?: Observable<{ state?: { alpha?: number } }>;
  /** how fast transitions run, 0..10 (here only the first photo's fade-in: nothing else uses it) */
  setSpeed?(speed: number): void;
  rotateBasicWithoutInertia(delta: [number, number]): void;
  setZoom(zoom: number): void;
}

interface Internals {
  _container?: { renderService?: { renderCameraFrame$?: Observable<RenderCamera> }; _container?: HTMLElement; container?: HTMLElement; element?: HTMLElement;
    glRenderer?: { webGLRenderer$?: Observable<{ getContext(): WebGL2RenderingContext }>; opaqueRender$?: Observable<void> } };
  _navigator: { stateService: StateService };
  _observer?: { _projection?: Projection };
}

const internals = (viewer: Viewer) => viewer as unknown as Internals;

/**
 * Resolves once the first photo has finished fading in. Mapillary fades it in from black over about
 * 0.7 s even with transitions off (nothing to blend from; no option for it), and revealing the viewer
 * before then dimmed whatever was under it, the loading picture, and flashed back. Sped up to its
 * fastest (about 4 frames), so waiting for it costs next to nothing.
 */
export function photoFadedIn(viewer: Viewer, timeoutMs = 1500): Promise<void> {
  return new Promise(resolve => {
    const service = internals(viewer)._navigator.stateService;
    service.setSpeed?.(10);
    const state$ = service.currentState$;
    if (!state$) return resolve();
    let done = false;
    const holder: { sub?: Subscription } = {};
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      queueMicrotask(() => holder.sub?.unsubscribe()); // (it can fire while subscribing)
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    holder.sub = state$.subscribe(frame => { if ((frame.state?.alpha ?? 1) >= 1) finish(); });
    if (done) holder.sub.unsubscribe();
  });
}

/** Gives the viewer's WebGL context as it's made, before it has drawn anything. False: it can't be reached. */
export function onViewerContext(viewer: Viewer, use: (gl: WebGL2RenderingContext) => void): boolean {
  const renderer$ = internals(viewer)._container?.glRenderer?.webGLRenderer$;
  renderer$?.subscribe((renderer) => use(renderer.getContext()));
  return !!renderer$;
}

/** The viewer only draws when something changed. A phone may take its WebGL context away in the background: back
 * from there, the photo stayed black until you moved (Dec 2026). Call before it draws anything. */
export function redrawOnRestore(viewer: Viewer): void {
  onViewerContext(viewer, (gl) => {
    gl.canvas.addEventListener('webglcontextrestored', () => setTimeout(() => viewer.triggerRerender()));
  });
}

/** Draws the photo again; resolves once it has (it takes a frame or two to get to it). */
export function drawnAgain(viewer: Viewer): Promise<void> {
  return new Promise((resolve) => {
    const drawn = internals(viewer)._container?.glRenderer?.opaqueRender$?.subscribe(() => finish());
    const finish = () => { clearTimeout(timer); drawn?.unsubscribe(); resolve(); };
    const timer = setTimeout(finish, 250);
    viewer.triggerRerender();
  });
}

/**
 * Turn the camera by exactly this much of the panorama. (Its other ways of turning add momentum of their
 * own on every frame, so how far they turn depends on the screen's frame rate.)
 */
/**
 * How far up and down you can look: Mapillary stops panoramas at 0.05..0.95 of their height (±81°),
 * which felt like a wall. This goes to ±89.6°, just short of the exact poles, where the camera's
 * roll is undefined and the view would flip.
 */
const POLE_MARGIN = 0.002;

type V3 = number[];
interface RotationState {
  _currentImage: { cameraType: string };
  _previousImage: { cameraType: string } | null;
  currentImage: { cameraType: string };
  previousImage: { cameraType: string };
  _currentCamera: { lookat: { toArray(): V3; fromArray(a: V3): void } };
  _previousCamera: { lookat: { toArray(): V3; fromArray(a: V3): void } };
  currentTransform: PhotoBasicTransform;
  previousTransform: PhotoBasicTransform | null;
  _lookatDepth: number;
  _spatial: { clamp(v: number, lo: number, hi: number): number; wrap(v: number, lo: number, hi: number): number };
}
interface PhotoBasicTransform { projectBasic(p: V3): number[]; unprojectBasic(b: number[], depth: number): V3 }
let poleLimitWidened = false;

/** Swap Mapillary's turning step for the same one with POLE_MARGIN as the up/down limit (once, for every viewer). */
function widenPoleLimit(viewer: Viewer): void {
  if (poleLimitWidened) return;
  const service = internals(viewer)._navigator.stateService as unknown as { _invokeContextOperation?(f: (context: { _state?: object }) => void): void };
  service._invokeContextOperation?.((context) => {
    let proto = context._state ? Object.getPrototypeOf(context._state) as Record<string, unknown> | null : null;
    while (proto && !Object.prototype.hasOwnProperty.call(proto, '_applyRotationBasic')) proto = Object.getPrototypeOf(proto) as Record<string, unknown> | null;
    if (!proto || poleLimitWidened) return;
    poleLimitWidened = true;
    // mapillary-js 4.x StateBase._applyRotationBasic, with its 0.05..0.95 clamp widened
    proto._applyRotationBasic = function (this: RotationState, rotation: number[]) {
      const turn = (image: { cameraType: string }, camera: RotationState['_currentCamera'], transform: PhotoBasicTransform) => {
        const basic = transform.projectBasic(camera.lookat.toArray());
        if (image.cameraType === 'spherical') {
          basic[0] = this._spatial.wrap(basic[0] + rotation[0], 0, 1);
          basic[1] = this._spatial.clamp(basic[1] + rotation[1], POLE_MARGIN, 1 - POLE_MARGIN);
        } else {
          basic[0] = this._spatial.clamp(basic[0] + rotation[0], 0, 1);
          basic[1] = this._spatial.clamp(basic[1] + rotation[1], 0, 1);
        }
        camera.lookat.fromArray(transform.unprojectBasic(basic, this._lookatDepth));
      };
      turn(this._currentImage, this._currentCamera, this.currentTransform);
      turn(this._previousImage != null ? this.previousImage : this.currentImage, this._previousCamera, this.previousTransform ?? this.currentTransform);
    };
  });
}

export function rotateBy(viewer: Viewer, dx: number, dy: number): void {
  widenPoleLimit(viewer);
  // it limits each step, to 0.05 at zoom 0 and half of that per zoom step
  const steps = Math.ceil(Math.max(Math.abs(dx), Math.abs(dy)) / 0.006);
  for (let k = 0; k < steps; k++) internals(viewer)._navigator.stateService.rotateBasicWithoutInertia([dx / steps, dy / steps]);
}

/** Zoom without the public API's animation. */
export function zoomTo(viewer: Viewer, zoom: number): void {
  internals(viewer)._navigator.stateService.setZoom(zoom);
}

/** Follow the camera of every rendered frame, and the photo's placement. */
export function followCamera(viewer: Viewer, onCamera: (camera: RenderCamera) => void, onTransform: (transform: PhotoTransform) => void): Subscription[] {
  const v = internals(viewer), subs: Subscription[] = [];
  const camera$ = v._container?.renderService?.renderCameraFrame$, transform$ = v._navigator?.stateService?.currentTransform$;
  if (camera$) subs.push(camera$.subscribe(onCamera));
  if (transform$) subs.push(transform$.subscribe(onTransform));
  return subs;
}

/** What projects panorama coordinates to the screen right now (null if it can't be reached). */
export function screenProjection(viewer: Viewer): { projection: Projection; container: HTMLElement } | null {
  const v = internals(viewer);
  const projection = v._observer?._projection;
  const container = v._container?._container ?? v._container?.container ?? v._container?.element;
  return projection && container ? { projection, container } : null;
}
