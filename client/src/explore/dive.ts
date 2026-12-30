/**
 * Experiment: opening a place dives into it from the map. The place's photo is pushed out by its
 * depth into a 3D shell drawn inside the map (a custom layer, same camera), so the map can fall
 * straight down into it; at eye level, from where the photo was taken, the shell is the photo, and
 * the place opens on that exact view. Leaving rises back out the same way.
 *
 * On by default (?dive=0 turns it off, remembered; ?dive=1 back on). Only places with 3D data whose
 * heading is known (photos don't say where north is; measured by lining the ground up with the
 * satellite's streets).
 */
import maplibregl, { MercatorCoordinate } from 'maplibre-gl';
import { START_ZOOM } from '../../../shared/startView';
import { PAINT_LAYER } from '../../../shared/realtime';
import { getPanoramaImageBuffer } from '../pool/panoramaImages';
import { drawingsVersion, ownPaint } from '../pool/drawnPreviews';
import type { LookingAt } from '../../../shared/shareView';
import { DEPTH_VARIANT } from '../deep/depthVariant';
import { getPlaceReady } from '../deep/surfaceDecal';
import { track } from '../telemetry';
import { DivePhoto, type PaintTile } from './divePhoto';
import { diveStage } from './diveStage';
import { EYE, type Shell } from './diveShell';
import type { DiveJob, DiveResult } from './diveWorker';

const KEY = 'paintaround-dive';
const flag = new URLSearchParams(location.search).get('dive');
if (flag !== null) { try { localStorage.setItem(KEY, flag === '0' ? '0' : '1'); } catch { /* private mode */ } }
const ON = (() => { try { return localStorage.getItem(KEY) !== '0'; } catch { return true; } })();
/** ?face=start: the dive turns (while it's still the map) to land on the place's starting view, the
 * one its card shows; ?face=map (the default): it lands facing the way the map faces. Remembered. */
const FACE_KEY = 'paintaround-dive-face';
const face = new URLSearchParams(location.search).get('face');
if (face === 'start' || face === 'map') { try { localStorage.setItem(FACE_KEY, face); } catch { /* private mode */ } }
const FACE_START = (() => { try { return localStorage.getItem(FACE_KEY) === 'start'; } catch { return false; } })();

/** compass bearing of each photo's middle, degrees. Seven Palermo places lined up by eye; the rest
 * worked out (Dec 2026) from the streets' direction in the satellite picture
 * against the photo's ground seen from above (to a half turn), the side picked by the sun where the
 * photo's light shows it (its time and place give the sun's bearing), else by the ground's match;
 * indoors only the walls' direction matters (the building hides the room). */
const HEADINGS: Record<string, number> = {
  'commons-40204019': 106,
  'commons-marche-butte': 196,
  'ph-abandoned_bakery': 136,
  'ph-abandoned_games_room_01': 0,
  'ph-abandoned_games_room_02': 28,
  'ph-abandoned_garage': 76,
  'ph-abandoned_hall_01': 12,
  'ph-abandoned_workshop': 146,
  'ph-adams_place_bridge': 142,
  'ph-bellapais_abbey_ruins': 158,
  'ph-birbeck_street_underpass': 126,
  'ph-blaubeuren_church_square': 290,
  'ph-bloem_olive_house': 32,
  'ph-braustuble_alley': 222,
  'ph-bush_restaurant': 150,
  'ph-castle_zavelstein_cellar': 106,
  'ph-church_museum': 0,
  'ph-cobblestone_parish_road': 102,
  'ph-cobblestone_street_night': 222,
  'ph-colosseum': 128,
  'ph-concrete_tunnel': 64,
  'ph-concrete_tunnel_02': 70,
  'ph-debris_basement_corridor': 158,
  'ph-drachenfels_cellar': 46,
  'ph-dresden_station_night': 96,
  'ph-evening_museum_courtyard': 204,
  'ph-floral_tent': 86,
  'ph-georgentor': 150,
  'ph-glass_passage': 206,
  'ph-graffiti_shelter': 84,
  'ph-hamburg_hbf': 72,
  'ph-historic_cloister_passage': 122,
  'ph-industrial_wooden_attic': 64,
  'ph-large_corridor': 62,
  'ph-leadenhall_market': 12,
  'ph-little_paris_under_tower': 226,
  'ph-medieval_cafe': 216,
  'ph-metro_noord': 48,
  'ph-metro_vijzelgracht': 168,
  'ph-mirrored_hall': 34,
  'ph-missile_launch_facility_01': 46,
  'ph-modern_buildings_2': 326,
  'ph-monkstown_castle': 304,
  'ph-moon_lab': 102,
  'ph-mosaic_tunnel': 126,
  'ph-mutianyu': 52,
  'ph-old_apartments_walkway': 12,
  'ph-old_depot': 70,
  'ph-old_hall': 98,
  'ph-old_room': 42,
  'ph-outdoor_chapel': 98,
  'ph-palermo_sidewalk': 325,
  'ph-palermo_square': 95,
  'ph-paul_lobe_haus': 114,
  'ph-penguin_museum': 20,
  'ph-pergola_walkway': 296,
  'ph-phone_shop': 154,
  'ph-piazza_bologni': 5,
  'ph-pillars': 56,
  'ph-portland_landing_pad': 91,
  'ph-pretville_cinema': 172,
  'ph-quadrangle_cloudy': 110,
  'ph-quadrangle_sunny': 130,
  'ph-quattro_canti': 190,
  'ph-qwantani_patio': 6,
  'ph-red_wall': 44,
  'ph-reinforced_concrete_01': 144,
  'ph-reinforced_concrete_02': 154,
  'ph-roofless_ruins': 274,
  'ph-rostock_laage_airport': 40,
  'ph-san_giuseppe_bridge': 142,
  'ph-schadowplatz': 0,
  'ph-sepulchral_chapel_basement': 150,
  'ph-sepulchral_chapel_rotunda': 156,
  'ph-short_tunnel': 30,
  'ph-smelting_tower_interior': 62,
  'ph-solitude_interior': 90,
  'ph-st_fagans_interior': 142,
  'ph-stone_alley': 228,
  'ph-stone_alley_02': 145,
  'ph-stone_alley_03': 200,
  'ph-subway_entrance': 74,
  'ph-teufelsberg_ground_1': 262,
  'ph-teufelsberg_inner': 76,
  'ph-teufelsberg_lookout': 356,
  'ph-teutonic_castle_moat': 138,
  'ph-trekker_monument': 0,
  'ph-urban_alley_01': 345,
  'ph-urban_street_01': 234,
  'ph-ushaka_sea_world_aquarium': 92,
  'ph-vatican_road': 218,
  'ph-venetian_crossroads': 146,
  'ph-vestibule': 50,
  'ph-vignaioli': 284,
  'ph-voortrekker_interior': 56,
  'ph-warm_restaurant_night': 0,
  'ph-winter_evening': 130,
  'ph-wooden_lounge': 36,
  'ph-zavelstein': 328,
  'ph-zwartkops_pit': 90,
};

export const canDive = (id: string): boolean => ON && id in HEADINGS;

export interface DivePlace { id: string; lng: number; lat: number; imageUrl: string; previewUrl?: string; thumbnailView?: { u: number } }

// ── handing over between the map and the place ──

/** the place opens just before the dive lands (its controls come in as it does): where it'll be
 * looking, and when it has landed (the place's photo only shows then, over the landing) */
let handover: { id: string; at: LookingAt; landed: Promise<void> } | null = null;
/** the map stays on show, under the place, until its photo is up */
let mapKept = false;
const keptListeners = new Set<() => void>();
const setMapKept = (on: boolean) => { if (on !== mapKept) { mapKept = on; keptListeners.forEach(l => l()); } };
export const mapKeptUnderPlace = (): boolean => mapKept;
export function onMapKeptChange(listener: () => void): () => void { keptListeners.add(listener); return () => keptListeners.delete(listener); }
/** the place's photo is up: the map can go */
export function placeArrived(): void { leaving = undefined; setMapKept(false); }
/** the place you're leaving right now (the map may only be made now, if you came by a link: it opens there) */
export const leavingPlace = (): string | undefined => leaving;
let leaving: string | undefined;
/** Resolves once the map has been drawn: opened by a link, a place has none under it yet. */
let mapDrawn: () => void = () => {};
const drawn = new Promise<void>(r => { mapDrawn = r; });
export const onceMapDrawn = (): Promise<void> => drawn;
export const mapIsDrawn = (): void => mapDrawn();
/** Have the map there, under the place, for when you leave it (it's made then, if you came by a link). */
export function getMapReady(id: string): void { leaving = id; setMapKept(true); }
let backFrom: { id: string; at: LookingAt } | null = null;
/** the place opening from a dive: where it landed looking, and that last frame (shown until the photo's up) */
export function takeHandover(id: string | undefined): { at: LookingAt; landed: Promise<void> } | null {
  const h = handover?.id === id ? handover : null;
  handover = null;
  return h;
}
/** leaving a place you dived into: the map comes back under it (drawn at where you're looking) and
 * starts rising at once, while the place's controls are still on show (they go a moment later) */
export function leavePlace(id: string, at: LookingAt | null): void {
  lookedAt(id, at);
  getMapReady(id);
  riseListeners.forEach(l => l());
}
/** where you were looking in a place as you left it (null: its photo wasn't up yet) */
export function lookedAt(id: string, at: LookingAt | null): void { backFrom = at && { id, at }; }
const riseListeners = new Set<() => void>();
export function onLeavePlace(listener: () => void): () => void { riseListeners.add(listener); return () => riseListeners.delete(listener); }
function takeBackFrom(id: string): LookingAt | null {
  const b = backFrom?.id === id ? backFrom.at : null;
  backFrom = null;
  return b;
}

// ── the dive's measures ──

/** metres up where tilting up to eye level starts */
const TILT_M = 12;
const DIVE_MS = 2800;
/** the full photo is unpacked this long into it: the small one does until it's down in the street, ms */
const FULL_AFTER_MS = 700;
/** tilted this far up (half way, 45 degrees), the camera is under a room's roof: from any higher up the view would reach out over its walls */
const UNDER_ROOF_TILT = 0.5;
/** metres up where the satellite's colour is measured, just before the 3D starts to show */
const MEASURE_M = 290;
/** a dive to a place far off for how high you are climbs first: this share of the move, travelling
 * this share of the way across while it does, taking up to this much longer */
/** metres up where the flight hands over to the descent into the place */
const HANDOVER_M = 1500;
/** the longest a flight across the map takes, ms (then the descent) */
const FLIGHT_MAX_MS = 5500;
/** how much of the way down the place takes to come to the middle of the screen */
const CENTRE_SHARE = 0.4;
/** the place (its controls) opens this long before landing, ms */
const PLACE_MS = 750; // (the easing barely moves in its last third of a second: it has to be while it visibly lands)
const RISE_MS = 2300;
/** past this, at least near the ground, the map can't follow: we draw with our own camera */
const MAP_PITCH = 84;
/** from here down the 3D covers the whole screen: the map behind it stays as it is. Tilted along to eye
 * level it asked for a hundred tiles out to the horizon, none of them ever seen, which pushed out the ones
 * it needs to rise again (Dec 2026), metres */
const COVERED_M = 4;
/** how long slow frames may hold a move up, in all, ms (see run) */
const SLACK_MS = 250;
/** rising, the map's roads and labels come back this long before it's there: it barely moves by then, and
 * they take a slow frame or two */
const LABELS_MS = 600;
/** the viewer's field of view (top to bottom) at a zoom: 90° at 0, each step halves tan(fov / 2) */
const viewerFov = (zoom: number) => 2 * Math.atan(1 / 2 ** zoom) * 180 / Math.PI;

// ── matrices (doubles, so metres stay exact at Earth scale) ──

type M4 = Float64Array;
function mul(a: ArrayLike<number>, b: ArrayLike<number>): M4 {
  const o = new Float64Array(16);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
    let s = 0;
    for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k];
    o[c * 4 + r] = s;
  }
  return o;
}
interface Pose { lng: number; lat: number; alt: number; bearing: number; pitch: number }
interface Path { at(s: number): Pose }

const smoothstep = (a: number, b: number, x: number) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
/** quick to start, slow to settle */
const riseEase = (t: number) => 1 - (1 - t) ** 2.4;
const ease = (t: number) => t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2;
/** the dive's pace: speeding up over the first GLIDE_END, steady, slowing over the last (the flight's
 * own path keeps the ground's pace steady; an ease-in-out on top ran its middle at three times that) */
const GLIDE_END = 0.18;
const glide = (t: number) => {
  const a = GLIDE_END, v = 1 / (1 - a);
  if (t < a) return (v / (2 * a)) * t * t;
  if (t > 1 - a) return 1 - (v / (2 * a)) * (1 - t) ** 2;
  return v * (t - a / 2);
};
const mix = (a: number, b: number, t: number) => a + (b - a) * t;
/** this angle, turned by whole turns to be nearest `near` (so it never spins the long way) */
const unwrap = (a: number, near: number) => a + Math.round((near - a) / 360) * 360;

/** The place's paint layer (older strokes, flattened by the server into tiles over the whole photo):
 * the tiles it has, where they go. None if it has no drawings. */
async function loadPaint(id: string): Promise<PaintTile[]> {
  const v = drawingsVersion(id);
  // what you drew yourself shows on the way in, even before the server has it (Dec 2026)
  const own = ownPaint(id);
  const mine: PaintTile[] = own ? [{ x: -1, y: -1, bitmap: own }] : [];
  if (!v) return mine;
  const { width: LW, height: LH, tile: T } = PAINT_LAYER;
  const keys: [number, number][] = [];
  for (let y = 0; y < LH / T; y++) for (let x = 0; x < LW / T; x++) keys.push([x, y]);
  const tiles = await Promise.all(keys.map(async ([x, y]) => {
    try {
      const res = await fetch(`/api/layer/${encodeURIComponent(id)}/${x}_${y}?v=${v}`);
      if (!res.ok || !res.headers.get('content-type')?.startsWith('image/')) return null; // (no paint there)
      return { x, y, bitmap: await createImageBitmap(await res.blob(), { premultiplyAlpha: 'premultiply' }) };
    } catch { return null; }
  }));
  return [...tiles.filter(t => t !== null), ...mine];
}

/** below this it's the 3D street, not the map any more, metres */
const STREET_M = 220;

export interface Dive {
  readonly id: string;
  /** falls into the place; resolves on landing with where it's looking and that frame as a picture
   * (false: its photo or depth couldn't be had). `onStreet`: once the 3D street takes over from the map
   * (the map's pins and controls go with the map). `onPlace`: time to open the place, just before
   * it lands (the map stays on show under it until its photo is up) */
  dive(onStreet?: () => void, onPlace?: () => void): Promise<boolean>;
  /** rises back out from where you were looking in the place (else as it landed); `onMap` once it's
   * the map again */
  rise(onMap?: () => void): Promise<void>;
  /** the map as it was (interaction, limits); the shell gone */
  remove(): void;
}

/**
 * A dive into this place, its camera taking over the map. Its depth (0.5 MB) and a small photo load
 * while it falls (the 3D only shows from 260 m down; if they're not in by then it waits up there),
 * the full photo for the landing.
 */
export function startDive(map: maplibregl.Map, place: DivePlace): Dive {
  track('dive_started', { place: place.id });
  const heading = HEADINGS[place.id];
  const CENTER: [number, number] = [place.lng, place.lat];
  let shell: Shell | null = null, failed = false, readyAt = 0;
  /** the photo on the 3D: the small one first, the full one once it's in */
  const photo = new DivePhoto();
  let gotShell: () => void = () => {};
  const shellIn = new Promise<void>(r => { gotShell = r; });
  let photoGround = [128, 128, 128];
  let satGround: number[] | null = null;
  // (a worker of its own: what it used is given back when it ends)
  const worker = new Worker(new URL('./diveWorker.ts', import.meta.url), { type: 'module' });
  const ask = (job: DiveJob) => worker.postMessage(job);
  const abs = (url: string) => new URL(url, location.href).href;
  const give = (what: string, why: unknown) => { if (what !== 'full' && !shell) { console.warn('dive', what, why); failed = true; } };
  worker.onmessage = ({ data }: MessageEvent<DiveResult>) => {
    if (data.kind === 'failed') { give(data.what, data.why); return; }
    if (data.kind === 'ground') { photoGround = data.colour; return; }
    if (data.kind === 'strip') photo.add(data);
    else { shell = data.shell; readyAt = performance.now(); gotShell(); }
    map.triggerRepaint();
  };
  worker.onerror = (e) => give('worker', e.message);
  const files = `/deep-layers/${place.id}`;
  ask({ kind: 'shell', urls: { small: [...(DEPTH_VARIANT ? [`${files}/dive-${DEPTH_VARIANT}.f32`] : []), `${files}/dive.f32`].map(abs), full: abs(`${files}/distance.f32`) } });
  ask({ kind: 'photo', which: 'small', photo: abs(place.previewUrl ?? place.imageUrl) });
  // (the same download the place opens with; unpacked a little into the dive, not on top of its first frames)
  const later = new Promise(r => setTimeout(r, FULL_AFTER_MS));
  void Promise.all([getPanoramaImageBuffer(place.imageUrl), later]).then(([b]) => ask({ kind: 'photo', which: 'full', photo: new Blob([b]) }), () => {});
  const painted = loadPaint(place.id).then(p => { if (p.length) { photo.setPaint(p); map.triggerRepaint(); } }, () => {});
  // once the dive has all it needs (on a slow line it started seconds later, sharing it): what it takes to
  // draw there, so paint is ready when you are. Only seen to on landing, it took seconds more
  void Promise.all([getPanoramaImageBuffer(place.imageUrl), shellIn, painted]).then(() => getPlaceReady(place.id), () => {});

  const state = { opacity: 0, skyOpacity: 0, fade: 35, curtains: 0, offspot: 0, round: 0, match: 1, satMix: 1, ends: 1, fov: 0, own: null as Pose | null, alt: Infinity };

  const mercator = MercatorCoordinate.fromLngLat(CENTER, 0), metre = mercator.meterInMercatorCoordinateUnits();
  const h = heading * Math.PI / 180, ch = Math.cos(h), sh = Math.sin(h);
  /** shell metres (turned by heading) -> mercator */
  const model = new Float64Array([ch * metre, sh * metre, 0, 0, sh * metre, -ch * metre, 0, 0, 0, 0, metre, 0, mercator.x, mercator.y, 0, 1]);
  /** Our own camera (MapLibre can't look past ~84° that low: it lifts the camera instead). */
  const ownMatrix = (p: Pose, fov: number, aspect: number): M4 => {
    const c1 = MercatorCoordinate.fromLngLat([p.lng, p.lat], 0);
    const E = [(c1.x - mercator.x) / metre, -(c1.y - mercator.y) / metre, p.alt];
    const b = p.bearing * Math.PI / 180, t = p.pitch * Math.PI / 180;
    const f = [Math.sin(b) * Math.sin(t), Math.cos(b) * Math.sin(t), -Math.cos(t)];
    const u = [Math.sin(b) * Math.cos(t), Math.cos(b) * Math.cos(t), Math.sin(t)];
    const r = [f[1] * u[2] - f[2] * u[1], f[2] * u[0] - f[0] * u[2], f[0] * u[1] - f[1] * u[0]];
    const dot = (a: number[], v: number[]) => a[0] * v[0] + a[1] * v[1] + a[2] * v[2];
    const view = new Float64Array([r[0], u[0], -f[0], 0, r[1], u[1], -f[1], 0, r[2], u[2], -f[2], 0, -dot(r, E), -dot(u, E), dot(f, E), 1]);
    const n = 0.05, fa = 6000, k = 1 / Math.tan(fov / 2);
    const proj = new Float64Array([k / aspect, 0, 0, 0, 0, k, 0, 0, 0, 0, (fa + n) / (n - fa), -1, 0, 0, (2 * fa * n) / (n - fa), 0]);
    const enu = new Float64Array([ch, -sh, 0, 0, sh, ch, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]); // shell -> ENU
    return mul(proj, mul(view, enu));
  };

  /** The satellite's average colour in the neighbourhood around the place (not just the spot: a crossroads
   * can be in shadow), from what the map just drew there. Asked for, and picked up a frame or two later:
   * waiting for it held the page up. */
  let asked: { buffer: WebGLBuffer; done: WebGLSync; bytes: number } | null = null;
  const measureMap = (g: WebGL2RenderingContext): void => {
    if (!asked) {
      const p = map.project(CENTER), dpr = g.drawingBufferWidth / map.getCanvas().clientWidth, R = Math.round(Math.min(g.drawingBufferWidth, g.drawingBufferHeight) * 0.3);
      const x = Math.round(p.x * dpr) - R, y = Math.round(g.drawingBufferHeight - p.y * dpr) - R;
      if (x < 0 || y < 0 || x + 2 * R > g.drawingBufferWidth || y + 2 * R > g.drawingBufferHeight) return;
      const buffer = g.createBuffer()!, bytes = 4 * R * R * 4;
      g.bindBuffer(g.PIXEL_PACK_BUFFER, buffer);
      g.bufferData(g.PIXEL_PACK_BUFFER, bytes, g.STREAM_READ);
      g.readPixels(x, y, 2 * R, 2 * R, g.RGBA, g.UNSIGNED_BYTE, 0);
      asked = { buffer, bytes, done: g.fenceSync(g.SYNC_GPU_COMMANDS_COMPLETE, 0)! };
    } else {
      const s = g.clientWaitSync(asked.done, 0, 0);
      if (s !== g.ALREADY_SIGNALED && s !== g.CONDITION_SATISFIED) return;
      const px = new Uint8Array(asked.bytes), sum = [0, 0, 0];
      g.bindBuffer(g.PIXEL_PACK_BUFFER, asked.buffer);
      g.getBufferSubData(g.PIXEL_PACK_BUFFER, 0, px);
      g.deleteSync(asked.done); g.deleteBuffer(asked.buffer);
      asked = null;
      let n = 0;
      for (let i = 0; i < px.length; i += 28, n++) for (let k = 0; k < 3; k++) sum[k] += px[i + k]; // (every 7th is plenty)
      satGround = sum.map(v => v / n);
    }
    g.bindBuffer(g.PIXEL_PACK_BUFFER, null);
  };

  const stage = diveStage(map);
  let vao: WebGLVertexArrayObject | null = null;
  const bufs: WebGLBuffer[] = [];
  /** The shell, on the GPU. */
  const putUp = (g: WebGL2RenderingContext, sh0: Shell): WebGLVertexArrayObject => {
    const made = g.createVertexArray()!;
    g.bindVertexArray(made);
    ([[sh0.pos, 3], [sh0.uv, 2], [sh0.seen, 1]] as const).forEach(([data, n], at) => { // (in the order of ATTRIBUTES)
      const b = g.createBuffer()!; bufs.push(b); g.bindBuffer(g.ARRAY_BUFFER, b); g.bufferData(g.ARRAY_BUFFER, data, g.STATIC_DRAW);
      g.enableVertexAttribArray(at); g.vertexAttribPointer(at, n, g.FLOAT, false, 0, 0);
    });
    const ib = g.createBuffer()!; bufs.push(ib); g.bindBuffer(g.ELEMENT_ARRAY_BUFFER, ib); g.bufferData(g.ELEMENT_ARRAY_BUFFER, sh0.index, g.STATIC_DRAW);
    g.bindVertexArray(null);
    return made;
  };
  stage.show({
    end(g) {
      g.deleteVertexArray(vao);
      photo.dispose(g);
      for (const b of bufs) g.deleteBuffer(b);
    },
    before(g) {
      if (shell) vao ??= putUp(g, shell);
      photo.work(g, stage.painter);
      if (photo.busy) map.triggerRepaint();
    },
    draw(g, matrix) {
      const sh0 = shell;
      if (!satGround && state.alt < MEASURE_M) measureMap(g);
      if (!sh0 || !vao || !photo.texture) return;
      // arriving late, it comes in gently instead of all at once
      const arrive = smoothstep(0, 300, performance.now() - readyAt);
      if (arrive < 1) map.triggerRepaint();
      const opacity = state.opacity * arrive, skyOpacity = state.skyOpacity * arrive;
      if (opacity < 0.01 && skyOpacity < 0.01) return;
      const mvp = state.own ? ownMatrix(state.own, state.fov * Math.PI / 180, g.drawingBufferWidth / g.drawingBufferHeight) : mul(matrix, model);
      const { program, at: loc } = stage.shell;
      g.useProgram(program);
      g.uniformMatrix4fv(loc.u_mvp, false, new Float32Array(mvp));
      g.uniform1f(loc.u_opacity, opacity); g.uniform1f(loc.u_skyOpacity, skyOpacity);
      g.uniform2f(loc.u_fade, state.fade, state.fade * 2);
      g.uniform1f(loc.u_offspot, state.offspot); g.uniform1f(loc.u_round, state.round);
      const k = state.match, gain = satGround ? satGround.map((c, i) => Math.min(1.15, Math.max(0.87, Math.sqrt(c / Math.max(1, photoGround[i]))))) : [1, 1, 1];
      g.uniform1f(loc.u_match, k);
      g.uniform1f(loc.u_satMix, state.satMix);
      g.uniform3f(loc.u_gain, mix(1, gain[0], k), mix(1, gain[1], k), mix(1, gain[2], k));
      g.activeTexture(g.TEXTURE0); g.bindTexture(g.TEXTURE_2D, photo.texture); g.uniform1i(loc.u_photo, 0);
      g.enable(g.DEPTH_TEST); g.depthFunc(g.LESS); g.depthMask(true); g.clear(g.DEPTH_BUFFER_BIT);
      g.enable(g.BLEND); g.blendFunc(g.ONE, g.ONE_MINUS_SRC_ALPHA);
      g.disable(g.CULL_FACE);
      g.bindVertexArray(vao);
      g.drawElements(g.TRIANGLES, sh0.count, g.UNSIGNED_INT, 0);
      if (state.curtains > 0.01) {
        g.uniform1f(loc.u_opacity, opacity * state.curtains);
        g.drawElements(g.TRIANGLES, sh0.curtains, g.UNSIGNED_INT, sh0.count * 4);
      }
      if (sh0.ceiling > 0) { // (see Shell.ceiling)
        g.enable(g.CULL_FACE); g.cullFace(g.BACK); g.frontFace(g.CCW);
        g.uniform1f(loc.u_opacity, opacity);
        g.drawElements(g.TRIANGLES, sh0.ceiling, g.UNSIGNED_INT, (sh0.count + sh0.curtains) * 4);
        g.disable(g.CULL_FACE);
      }
      const under = sh0.roofM === null ? 0 : 1 - smoothstep(sh0.roofM - 0.6, sh0.roofM + 0.2, state.alt); // (under the roof yet?)
      if (sh0.beams > 0 && under > 0.01) {
        g.uniform1f(loc.u_opacity, opacity * under);
        g.drawElements(g.TRIANGLES, sh0.beams, g.UNSIGNED_INT, (sh0.count + sh0.curtains + sh0.ceiling) * 4);
      }
      g.bindVertexArray(null);
    },
  });

  // ── the camera ──

  const transform = (map as unknown as { transform: { getCameraLngLat(): maplibregl.LngLat; getCameraAltitude(): number } }).transform;
  const currentPose = (): Pose => {
    const c = transform.getCameraLngLat();
    return { lng: c.lng, lat: c.lat, alt: transform.getCameraAltitude(), bearing: map.getBearing(), pitch: map.getPitch() };
  };
  const mPerLng = 111_320 * Math.cos(CENTER[1] * Math.PI / 180);
  const offset = (bearing: number, m: number): [number, number] => {
    const b = bearing * Math.PI / 180;
    return [CENTER[0] + (m * Math.sin(b)) / mPerLng, CENTER[1] + (m * Math.cos(b)) / 111_320];
  };
  const distanceTo = (p: Pose) => Math.hypot((p.lng - CENTER[0]) * mPerLng, (p.lat - CENTER[1]) * 111_320);

  // how the map was, put back afterwards
  const before = { fov: map.getVerticalFieldOfView(), maxPitch: map.getMaxPitch(), maxZoom: map.getMaxZoom() };
  const handlers = [map.dragPan, map.scrollZoom, map.boxZoom, map.dragRotate, map.keyboard, map.doubleClickZoom, map.touchZoomRotate, map.touchPitch];
  const wasOn = handlers.map(hd => hd.isEnabled());
  for (const hd of handlers) hd.disable();
  map.setMaxPitch(85); map.setMaxZoom(24);
  // the map's own lines and labels (roads drawn over the satellite) step aside once low enough for
  // the 3D to take over: they float over it as bands across the street
  // (as if out of their zoom range: switching their visibility had the map load all its tiles again)
  const overlays = map.getLayersOrder().map(id => map.getLayer(id)!).filter(l => l.type !== 'raster' && l.type !== 'background' && l.type !== 'custom').map(layer => ({ layer, minzoom: layer.minzoom }));
  let overlaysShown = true;
  /** they wait (rising) */
  let holdOverlays = false;
  const showOverlays = (on: boolean) => {
    if (on === overlaysShown) return;
    overlaysShown = on;
    for (const { layer, minzoom } of overlays) layer.minzoom = on ? minzoom : 99;
    map.triggerRepaint();
  };

  /** the field of view goes from the map's to the place's as the camera tilts up to eye level */
  let landFov = viewerFov(START_ZOOM);
  const place3 = (p: Pose) => {
    const fov = mix(before.fov, landFov, Math.min(1, Math.max(0, p.pitch / 90)));
    state.fov = fov; state.alt = p.alt;
    const covered = p.alt < COVERED_M;
    state.own = covered || p.pitch > MAP_PITCH ? p : null;
    if (covered) map.triggerRepaint();
    else {
      map.setVerticalFieldOfView(fov);
      const { elevation, ...cam } = map.calculateCameraOptionsFromCameraLngLatAltRotation([p.lng, p.lat], p.alt, p.bearing, Math.min(p.pitch, MAP_PITCH));
      void elevation; // jumpTo crashes on it without terrain
      map.jumpTo({ ...cam, roll: 0 });
    }
    // close to the ground the shell reaches all the way out (the map behind it no longer lines up)
    state.fade = mix(35, 1200, 1 - smoothstep(3, 12, p.alt));
    const away = Math.hypot(distanceTo(p), p.alt - EYE);
    // normalised to the map's colours most of the way down, the photo's own only as you land
    const t = Math.min(1, Math.max(0, Math.log(p.alt / EYE) / Math.log(150 / EYE)));
    state.match = Math.sqrt(t * t * t * (t * (t * 6 - 15) + 10));
    const g = Math.min(1, Math.max(0, Math.log(p.alt / 4) / Math.log(120 / 4)));
    state.satMix = g * g * (3 - 2 * g);
    state.offspot = smoothstep(3, 12, away);
    state.round = 1 - smoothstep(0.2, 4, away); // (the last few metres: it barely moves by then)
    // fill what the photo couldn't see (behind things) once it's nearly the photo again: any sooner, the
    // fill (out to far walls, or to the sky 1.5 km off) is a fan of streaks (Dec 2026)
    state.curtains = smoothstep(0.55, 0.9, state.round);
    state.opacity = (1 - smoothstep(120, 260, p.alt)) * state.ends;
    state.skyOpacity = 1 - smoothstep(4, 30, p.alt);
    showOverlays(p.alt > 400 && !holdOverlays);
  };

  /**
   * How much sooner than at a steady rate the way down loses height (1: steady). A room is looked into from
   * above, through its roof, then looked around in from under it. At a steady rate a camera tilting from
   * TILT_M down was looking out over a low ceiling before it was under it: an empty top half, which the
   * ceiling then faded into (Dec 2026). So it's down there by the time it looks up, and settles more gently.
   */
  let hurry = 1;
  const hurryFor = (top: number): number => {
    const roof = shell?.roofM;
    if (!roof || top <= TILT_M) return 1;
    const whole = Math.log(top / EYE), under = Math.log(Math.max(1.1, (roof - 0.2) / EYE)) / whole;
    const left = (Math.log(TILT_M / EYE) * (1 - UNDER_ROOF_TILT)) / whole; // of the way, when it's tilted that far
    return Math.min(3, Math.max(1, Math.log(under) / Math.log(left)));
  };
  /** down onto the spot in a straight line at a steady rate (height as a ratio), tilting up to eye
   * level only from TILT_M down. Facing `streetBearing` in the street; any turn from the start's
   * bearing to it happens while it's still the map (above STREET_M), never in the 3D */
  /** how high a dive from `alt` metres up and `d` metres away climbs first (no climb when it's near) */
  /**
   * The flight to a place, then down into it. Far off for how high you are, it flies van Wijk & Nuij's
   * path ("Smooth and efficient zooming and panning", 2003; what map flyTo does): the camera goes as high
   * as it must for the ground to never rush past faster than a steady pace on screen, crosses up there
   * and comes down near the place (Dec 2026: it skimmed the map a few hundred metres up, faster than the
   * map could load). It hands over HANDOVER_M above the place, a little back along the way it came, to
   * the descent: one straight line to the spot, so what you clicked stays put on screen and grows.
   * Returns the path and how long its flight part should take (ms).
   */
  /** Is the place on screen right now? */
  const seen = () => {
    const pt = map.project(CENTER), c = map.getCanvas();
    return pt.x >= 0 && pt.y >= 0 && pt.x <= c.clientWidth && pt.y <= c.clientHeight;
  };
  const swoopFrom = (start: Pose, streetBearing = start.bearing): Path & { flightMs: number; fly: boolean; top: number } => {
    const d0 = distanceTo(start);
    const toward = unwrap(streetBearing, start.bearing);
    const from = d0 > 5 ? Math.atan2((start.lng - CENTER[0]) * mPerLng, (start.lat - CENTER[1]) * 111_320) * 180 / Math.PI : 0;
    const alt0 = Math.max(start.alt, EYE * 2), lnB = Math.log(EYE);
    // the place on screen already: straight down the line of sight to it from where you are, so it
    // stays put and grows (a flight first panned and zoomed out, then came back in: Dec 2026)
    const onScreen = d0 < 5 || seen(); // (rising starts above the place: d0 0)
    // else the flight ends right above it, as high as you were if that's lower
    const top = onScreen ? alt0 : Math.min(alt0, HANDOVER_M), dTop = onScreen ? d0 : 0;
    const u1 = d0 - dTop; // ground to cross before that
    const fly = !onScreen && (u1 > top * 0.1 || alt0 > top * 1.01);
    // van Wijk & Nuij in (u, w): u across the ground, w the width on view (here: the height)
    const R = 1.42, w0 = alt0, w1 = top;
    let S = 0, at: (s: number) => [number, number];
    if (!fly) at = () => [0, w0];
    else if (u1 < 1) {
      const k = w1 < w0 ? -1 : 1;
      S = Math.abs(Math.log(w1 / w0)) / R;
      at = (s) => [0, w0 * Math.exp(k * R * s)];
    } else {
      const b = (wi: number, sgn: number) => (w1 * w1 - w0 * w0 + sgn * R ** 4 * u1 * u1) / (2 * wi * R * R * u1);
      const r = (bi: number) => -Math.asinh(bi); // ln(-b + sqrt(b² + 1)), without cancelling out
      const r0 = r(b(w0, 1)), r1 = r(b(w1, -1));
      S = (r1 - r0) / R;
      at = (s) => {
        const u = (w0 / (R * R)) * Math.cosh(r0) * Math.tanh(R * s + r0) - (w0 / (R * R)) * Math.sinh(r0);
        return [u, (w0 * Math.cosh(r0)) / Math.cosh(R * s + r0)];
      };
    }
    // a steady pace: ~1.3 widths of view a second, but not so long a flight drags
    // (from high up, straight down takes a little longer)
    const flightMs = fly ? Math.min(FLIGHT_MAX_MS, Math.max(900, (S / 1.3) * 1000)) : onScreen ? 500 * Math.max(0, Math.log10(alt0 / HANDOVER_M)) : 0;
    const share = fly ? flightMs / (flightMs + DIVE_MS) : 0;
    const sStreet = share + (1 - share) * Math.max(0, Math.log(top / STREET_M) / Math.log(top / EYE)); // where it stops being the map
    return {
      flightMs,
      fly,
      top,
      at(s) {
        let alt: number, away: number, steady = Infinity;
        if (s < share) {
          const [u, w] = at((s / share) * S);
          alt = w; away = d0 - u;
        } else {
          const q = share < 1 ? (s - share) / (1 - share) : 1;
          alt = Math.exp(mix(Math.log(top), lnB, 1 - (1 - q) ** hurry));
          steady = Math.exp(mix(Math.log(top), lnB, q));
          // the place comes to the middle of the screen over the first part of the way down, then it's
          // straight down into it (along the line of sight it stayed off to the side until the last
          // metres, and on a narrow phone screen off it: Dec 2026)
          away = alt * (dTop / top) * (1 - smoothstep(0, CENTRE_SHARE, q));
        }
        const [lng, lat] = offset(from, away);
        const tq = Math.min(1, Math.max(0, Math.log(TILT_M / steady) / Math.log(TILT_M / EYE)));
        const turn = sStreet > 0 ? smoothstep(0, sStreet, s) : 1;
        return { lng, lat, alt, bearing: mix(start.bearing, toward, turn), pitch: 90 * tq * tq * (3 - 2 * tq) };
      },
    };
  };

  let anim = 0;
  /** false: stopped (the 3D couldn't be had) */
  const run = (path: Path & { top: number }, from: number, to: number, ms: number, onStep?: (at: number, left: number) => void, easing = ease) => new Promise<boolean>(resolve => {
    cancelAnimationFrame(anim);
    let t = 0, last = performance.now(), slack = SLACK_MS;
    const step = (now: number) => {
      // a long frame doesn't jump ahead, up to a point: after that it keeps time. (Never catching up, a
      // busy computer played it in slow motion: leaving a place took 15 seconds, stuck, Dec 2026)
      const late = Math.min(slack, Math.max(0, now - last - 50)), dt = Math.max(0, now - last - late);
      slack -= late;
      last = now;
      if (failed) { resolve(false); return; }
      hurry += (hurryFor(path.top) - hurry) * (1 - Math.exp(-dt / 150)); // (known once the shell is in, up high)
      // not in yet: it waits up high rather than show an empty square (on a slow line, at worst)
      const next = Math.min(1, t + dt / ms);
      if (shell || path.at(mix(from, to, easing(next))).alt > 300) t = next;
      // the last of the easing is too slow to see: it looked landed a fifth of a second before it was
      if (1 - easing(t) < 0.002) t = 1;
      const at = mix(from, to, easing(t));
      state.ends = smoothstep(0, 0.25, at); // the 3D comes and goes with the move
      place3(path.at(at));
      onStep?.(at, (1 - t) * ms);
      if (t < 1) anim = requestAnimationFrame(step); else resolve(true);
    };
    anim = requestAnimationFrame(step);
  });

  let path: (Path & { top: number }) | null = null;
  let landed: Pose | null = null;
  /** where the way down has got to; and you're on the way out again (before it was all the way down, maybe) */
  let falling: Pose | null = null, rising = false;
  // the viewer's direction for a pose and back: u across the photo from its heading, v from the tilt
  const toAt = (p: Pose, zoom: number): LookingAt => ({ u: ((((p.bearing - heading + 180) / 360) % 1) + 1) % 1, v: Math.min(1, Math.max(0, 0.5 - (p.pitch - 90) / 180)), zoom });
  const fromAt = (at: LookingAt, near: number): Pose => ({ lng: CENTER[0], lat: CENTER[1], alt: EYE, bearing: unwrap(heading + at.u * 360 - 180, near), pitch: 90 - (at.v - 0.5) * 180 });


  return {
    id: place.id,
    async dive(onStreet, onPlace) {
      const start = currentPose();
      const startView = heading + (place.thumbnailView?.u ?? 0.5) * 360 - 180;
      const flight = swoopFrom(start, FACE_START ? startView : start.bearing);
      path = flight;
      landFov = viewerFov(START_ZOOM);
      // from higher up it takes a little longer
      let street = false;
      const tell = () => { if (!street) { street = true; onStreet?.(); } };
      const p0 = path;
      let landedNow: () => void = () => {};
      const landedP = new Promise<void>(r => { landedNow = r; });
      let opened = false;
      const open = () => {
        if (opened) return;
        opened = true;
        handover = { id: place.id, at: toAt(p0.at(1), START_ZOOM), landed: landedP };
        setMapKept(true);
        onPlace?.();
      };
      const ok = await run(p0, 0, 1, DIVE_MS + flight.flightMs, (at, left) => {
        falling = p0.at(at);
        if (falling.alt < STREET_M) tell();
        if (left < PLACE_MS) open();
      }, flight.fly ? glide : ease);
      if (!ok) return false;
      tell();
      landed = path.at(1);
      // the landing is the place's first frame: with the full photo (the place waits for it anyway)
      await Promise.race([photo.full, new Promise(r => setTimeout(r, 4000))]);
      await Promise.race([painted, new Promise(r => setTimeout(r, 1000))]); // (its paint too, if it's coming)
      open();
      if (rising) return true; // (left already: no need for the place's viewer)
      landedNow();
      // the place has its own full photo now. The 3D keeps a half-size one for rising out (a phone counts
      // every big texture against the page; two full photos at once, with the map kept under the place, got
      // Safari to reload it: Dec 2026)
      photo.shrink();
      map.triggerRepaint();
      worker.terminate();
      return true;
    },
    async rise(onMap) {
      rising = true;
      const at = takeBackFrom(place.id);
      // up to above the place, still looking at it (not back to wherever the dive started, Dec 2026)
      const was = path?.at(0);
      const top = { lng: CENTER[0], lat: CENTER[1], alt: Math.min(was?.alt ?? HANDOVER_M, HANDOVER_M), bearing: was?.bearing ?? 0, pitch: 0 };
      const here = at ? fromAt(at, landed?.bearing ?? 0) : landed ?? falling ?? { lng: CENTER[0], lat: CENTER[1], alt: EYE, bearing: 0, pitch: 90 };
      landFov = at ? viewerFov(at.zoom) : viewerFov(START_ZOOM);
      // the same heading out of the street (no turning back to how you landed), tilting down to the
      // map; once it's the map again it turns back to how the map faced before the dive (north, usually)
      const up = swoopFrom({ lng: top.lng, lat: top.lat, alt: top.alt, bearing: top.bearing, pitch: 0 }, here.bearing);
      const fromHere = { top: up.top, at: (s: number) => { const q = up.at(s), k = smoothstep(0.75, 1, s); return { ...q, pitch: mix(q.pitch, here.pitch, k) }; } };
      state.ends = 1;
      holdOverlays = true;
      hurry = hurryFor(up.top);
      // from as high as you are: left while still landing, it turns around there
      let start = 1;
      if (here.alt > EYE * 1.01) for (let lo = 0, k = 0; k < 24; k++) { const s = (lo + start) / 2; if (fromHere.at(s).alt < here.alt) start = s; else lo = s; }
      place3(fromHere.at(start));
      map.redraw(); // that first frame before the map shows, not the one it was hidden with
      let map0 = false;
      const tell = () => { if (!map0) { map0 = true; onMap?.(); } };
      // off promptly (it's what you asked for), settling as it reaches the map: with the dive's slow
      // start it barely moved for most of a second
      await run(fromHere, start, 0, RISE_MS, (at, left) => {
        if (fromHere.at(at).alt > STREET_M) tell();
        if (left < LABELS_MS) holdOverlays = false;
      }, riseEase);
      tell();
    },
    remove() {
      cancelAnimationFrame(anim);
      worker.terminate();
      setMapKept(false); // (left before the place's photo was up)
      stage.show(null);
      showOverlays(true);
      map.setVerticalFieldOfView(before.fov);
      map.setMaxPitch(before.maxPitch);
      if (map.getPitch() > before.maxPitch) map.jumpTo({ pitch: 0 });
      map.setMaxZoom(before.maxZoom);
      handlers.forEach((hd, i) => { if (wasOn[i]) hd.enable(); });
    },
  };
}
