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
import maplibregl, { MercatorCoordinate, type CustomLayerInterface } from 'maplibre-gl';
import { START_ZOOM } from '../../../shared/startView';
import { PAINT_LAYER } from '../../../shared/realtime';
import { drawingsVersion, ownPaint } from '../pool/drawnPreviews';
import type { LookingAt } from '../../../shared/shareView';
import { DEPTH_VARIANT } from '../deep/depthVariant';
import { track } from '../telemetry';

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

/** compass bearing of each photo's middle, degrees. Seven Palermo places lined up by eye; the rest from
 * research/deep-brush/dive-headings/final.py (Dec 2026): the streets' direction in the satellite picture
 * against the photo's ground seen from above (to a half turn), the side picked by the sun where the
 * photo's light shows it (its time and place give the sun's bearing), else by the ground's match;
 * indoors only the walls' direction matters (the building hides the room). */
const HEADINGS: Record<string, number> = {
  'commons-40024840': 92,
  'commons-40026727': 86,
  'commons-40051341': 120,
  'commons-40204019': 106,
  'commons-brompton': 156,
  'commons-marche-butte': 196,
  'ph-abandoned_bakery': 136,
  'ph-abandoned_games_room_01': 0,
  'ph-abandoned_games_room_02': 28,
  'ph-abandoned_garage': 76,
  'ph-abandoned_hall_01': 12,
  'ph-abandoned_workshop': 146,
  'ph-adams_place_bridge': 142,
  'ph-afrikaans_church_interior': 88,
  'ph-bell_tower': 0,
  'ph-bellapais_abbey_ruins': 158,
  'ph-birbeck_street_underpass': 126,
  'ph-blaubeuren_church_square': 290,
  'ph-bloem_olive_house': 32,
  'ph-braustuble_alley': 222,
  'ph-bush_restaurant': 150,
  'ph-castle_zavelstein_cellar': 106,
  'ph-chapel_day': 156,
  'ph-church_meeting_room': 0,
  'ph-church_museum': 0,
  'ph-church_stairway': 0,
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
  'ph-graaff_reinet_groote_kerk': 0,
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
  'ph-thatch_chapel': 118,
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
  'ph-white_chapel': 64,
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
export function placeArrived(): void { setMapKept(false); }
let backFrom: { id: string; at: LookingAt } | null = null;
/** the place opening from a dive: where it landed looking, and that last frame (shown until the photo's up) */
export function takeHandover(id: string | undefined): { at: LookingAt; landed: Promise<void> } | null {
  const h = handover?.id === id ? handover : null;
  handover = null;
  return h;
}
/** leaving a place: where you were looking, so rising out starts there */
/** leaving a place you dived into: the map comes back under it (drawn at where you're looking) and
 * starts rising at once, while the place's controls are still on show (they go a moment later) */
export function leavePlace(id: string, at: LookingAt | null): void {
  if (at) backFrom = { id, at };
  setMapKept(true);
  riseListeners.forEach(l => l(id));
}
const riseListeners = new Set<(id: string) => void>();
export function onLeavePlace(listener: (id: string) => void): () => void { riseListeners.add(listener); return () => riseListeners.delete(listener); }
function takeBackFrom(id: string): LookingAt | null {
  const b = backFrom?.id === id ? backFrom.at : null;
  backFrom = null;
  return b;
}

// ── the shell ──

/** how high the camera was (tripod), metres: the depth is scaled so the ground below is this far */
const EYE = 1.7;
const DW = 2048, DH = 1024;
const GW = 512, GH = GW / 2;
const SKY_M = 1500;
/** nothing here is taller than this, metres */
const ROOF_M = 32;
/** indoors, nothing above this is drawn on the way down, metres */
const CUTAWAY_M = 4;
/** metres up where tilting up to eye level starts */
const TILT_M = 12;
const DIVE_MS = 2800;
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
/** the viewer's field of view (top to bottom) at a zoom: 90° at 0, each step halves tan(fov / 2) */
const viewerFov = (zoom: number) => 2 * Math.atan(1 / 2 ** zoom) * 180 / Math.PI;

interface Shell { pos: Float32Array; uv: Float32Array; seen: Float32Array; index: Uint32Array; count: number; curtains: number; ceiling: number; ceilingM: number; roofM: number }

async function buildShell(id: string): Promise<Shell> {
  // the small file made for dives (scripts/dive-depth.mjs, 0.5 MB), else the full depth (8 MB)
  let at: (i: number, j: number) => number, down: number;
  const fetchSmall = async () => {
    if (DEPTH_VARIANT) {
      const r = await fetch(`/deep-layers/${id}/dive-${DEPTH_VARIANT}.f32`);
      if (r.ok && r.headers.get('content-type')?.includes('html') !== true) return r;
    }
    return fetch(`/deep-layers/${id}/dive.f32`);
  };
  const small = await fetchSmall();
  if (small.ok && small.headers.get('content-type')?.includes('html') !== true) {
    const d = new Float32Array(await small.arrayBuffer());
    if (d.length !== 1 + (GW + 1) * (GH + 1)) throw new Error(`bad dive depth for ${id}`);
    down = d[0];
    at = (i, j) => d[1 + j * (GW + 1) + i];
  } else {
    const res = await fetch(`/deep-layers/${id}/distance.f32`);
    if (!res.ok) throw new Error(`no depth for ${id}`);
    const dist = new Float32Array(await res.arrayBuffer());
    const below: number[] = [];
    for (let y = Math.floor(DH * 0.97); y < DH; y++) for (let x = 0; x < DW; x += 8) if (dist[y * DW + x] > 0) below.push(dist[y * DW + x]);
    below.sort((a, b) => a - b);
    down = below[below.length >> 1];
    at = (i, j) => dist[Math.min(DH - 1, Math.floor(Math.min(j / GH, 0.9999) * DH)) * DW + (Math.floor((i / GW) * DW) % DW)];
  }
  // scale: the ground straight below is EYE away
  const k = EYE / down;
  const n = (GW + 1) * (GH + 1);
  const pos = new Float32Array(n * 3), uv = new Float32Array(n * 2), r = new Float32Array(n);
  for (let j = 0; j <= GH; j++) for (let i = 0; i <= GW; i++) {
    const p = j * (GW + 1) + i, u = i / GW, v = j / GH;
    const d0 = at(i, j);
    const lon = u * 2 * Math.PI - Math.PI, lat = Math.PI / 2 - v * Math.PI, c = Math.cos(lat);
    // far above any roof here (depth noise where buildings meet the sky): part of the sky
    const d = d0 > 0 && Math.sin(lat) * d0 * k + EYE > ROOF_M ? 0 : d0;
    const range = d > 0 ? d * k : SKY_M;
    pos[p * 3] = c * Math.sin(lon) * range; pos[p * 3 + 1] = c * Math.cos(lon) * range; pos[p * 3 + 2] = Math.sin(lat) * range + EYE;
    uv[p * 2] = u; uv[p * 2 + 1] = v;
    r[p] = d > 0 ? range : -1;
  }
  // how squarely the photo saw each point (1: face on, 0: edge on): edge-on bits are a few pixels
  // stretched over metres, fine from the photo's spot, spikes from anywhere else
  const seen = new Float32Array(n).fill(1);
  const P = (q: number) => [pos[q * 3], pos[q * 3 + 1], pos[q * 3 + 2] - EYE];
  for (let j = 1; j < GH; j++) for (let i = 0; i <= GW; i++) {
    const q = j * (GW + 1) + i;
    if (r[q] < 0) continue;
    const a = P(q), e1 = P(j * (GW + 1) + ((i + 1) % (GW + 1))), e2 = P((j + 1) * (GW + 1) + i);
    const ux = e1[0] - a[0], uy = e1[1] - a[1], uz = e1[2] - a[2], vx = e2[0] - a[0], vy = e2[1] - a[1], vz = e2[2] - a[2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const nl = Math.hypot(nx, ny, nz), al = Math.hypot(a[0], a[1], a[2]);
    if (nl > 0 && al > 0) seen[q] = Math.abs(nx * a[0] + ny * a[1] + nz * a[2]) / (nl * al);
  }
  // surfaces first, then curtains (triangles across depth jumps: they fill what the photo couldn't
  // see, only drawn near the spot; from the spot itself they're invisible)
  const surf = new Uint32Array(GW * GH * 6), jumps = new Uint32Array(GW * GH * 6);
  let ns = 0, nj = 0;
  const ok = (a: number, b: number, c2: number) => {
    const ra = r[a], rb = r[b], rc = r[c2];
    if (ra < 0 && rb < 0 && rc < 0) return true; // sky
    if (ra < 0 || rb < 0 || rc < 0) return false; // sky against something: a jump
    return Math.max(ra, rb, rc) / Math.min(ra, rb, rc) < 1.25;
  };
  // indoors (next to no sky above eye level), the ceiling seen from above is the photo's ceiling inside
  // out: what's higher than CUTAWAY_M is drawn apart, only once the camera is under the ceiling (so the
  // dive comes down into the room like a dollhouse, and from inside the room is whole)
  let skyUp = 0, up = 0;
  for (let j = 0; j < GH / 2; j++) for (let i = 0; i < GW; i++) { up++; if (r[j * (GW + 1) + i] < 0) skyUp++; }
  const indoor = skyUp < up * 0.02;
  // the ceiling's lowest part straight-ish up (the camera is under it below this)
  const zs: number[] = [];
  for (let j = 0; j < GH / 4; j++) for (let i = 0; i < GW; i += 4) { const q = j * (GW + 1) + i; if (r[q] > 0) zs.push(pos[q * 3 + 2]); }
  zs.sort((x, y) => x - y);
  const ceilingM = zs.length ? zs[Math.floor(zs.length * 0.1)] : CUTAWAY_M;
  // the roof straight overhead: the dive comes down through it, and the room is whole once it's under it
  // (from the lowest ceiling seen anywhere, walls near the camera, it came back metres too late and
  // looking up at landing the top was missing: Dec 2026)
  const zz: number[] = [];
  for (let j = 0; j < GH / 12; j++) for (let i = 0; i < GW; i += 2) { const q = j * (GW + 1) + i; if (r[q] > 0) zz.push(pos[q * 3 + 2]); }
  zz.sort((x, y) => x - y);
  const roofM = Math.max(ceilingM, zz.length ? zz[Math.floor(zz.length / 2)] : ceilingM);
  // cut under a low ceiling too (a subway's, 3 m up)
  const cut = Math.min(CUTAWAY_M, ceilingM - 0.4);
  const high = (q: number) => indoor && pos[q * 3 + 2] > cut;
  const ceil = new Uint32Array(GW * GH * 6);
  let nc = 0;
  const tri = (a: number, b: number, c2: number) => {
    if (high(a) || high(b) || high(c2)) {
      ceil[nc++] = a; ceil[nc++] = b; ceil[nc++] = c2;
      return;
    }
    if (ok(a, b, c2)) { surf[ns++] = a; surf[ns++] = b; surf[ns++] = c2; } else { jumps[nj++] = a; jumps[nj++] = b; jumps[nj++] = c2; }
  };
  for (let j = 0; j < GH; j++) for (let i = 0; i < GW; i++) {
    const a = j * (GW + 1) + i, b = a + 1, c2 = a + GW + 1, d = c2 + 1;
    tri(a, c2, b); tri(b, c2, d);
  }
  const index = new Uint32Array(ns + nj + nc);
  index.set(surf.subarray(0, ns)); index.set(jumps.subarray(0, nj), ns); index.set(ceil.subarray(0, nc), ns + nj);
  return { pos, uv, seen, index, count: ns, curtains: nj, ceiling: indoor ? nc : 0, ceilingM, roofM };
}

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
const VS = `#version 300 es
in vec3 a_pos; in vec2 a_uv; in float a_seen;
uniform mat4 u_mvp; uniform float u_offspot; uniform float u_round;
out vec2 v_uv; out float v_far; out float v_sky; out float v_keep; out vec3 v_pos;
void main() {
  v_pos = a_pos;
  // away from the photo's spot, what it saw edge-on fades out
  v_keep = mix(1.0, smoothstep(0.12, 0.35, a_seen), u_offspot);
  // at the photo's spot it's drawn as a plain sphere around it, as the viewer draws the photo: from
  // there the depth can't be seen anyway, and a triangle across a depth jump (a lamp post close by
  // against the square behind) bends the photo inside it, a jump at the handover
  vec3 eye = vec3(0.0, 0.0, ${EYE}), ray = a_pos - eye;
  // (the sky too: a triangle from a rooftop to the sky far behind bends it the same way)
  vec3 p = eye + mix(ray, normalize(ray) * 30.0, u_round);
  gl_Position = u_mvp * vec4(p, 1.0);
  v_uv = a_uv;
  v_sky = length(a_pos) > ${SKY_M * 0.9}.0 ? 1.0 : 0.0;
  // the sky at the very back: never cut off by the map's far plane (short, that close to the ground)
  if (v_sky > 0.5) gl_Position.z = 0.9999 * gl_Position.w;
  v_far = length(a_pos.xy);
}`;
const FS = `#version 300 es
precision highp float;
in vec2 v_uv; in float v_far; in float v_sky; in float v_keep; in vec3 v_pos;
uniform sampler2D u_photo; uniform vec3 u_gain; uniform float u_match; uniform float u_opacity; uniform float u_skyOpacity; uniform vec2 u_fade; uniform float u_satMix;
out vec4 color;
void main() {
  float a = v_sky > 0.5 ? u_skyOpacity : u_opacity * v_keep * (1.0 - smoothstep(u_fade.x, u_fade.y, v_far));
  if (a < 0.01) discard;
  vec3 c = texture(u_photo, v_uv).rgb * u_gain;
  // hazier and less saturated while it's part of the satellite map, like the map is
  c = mix(c, vec3(dot(c, vec3(0.3, 0.59, 0.11))), 0.3 * u_match);
  // high up the square's floor is see-through: what shows is the live satellite map itself
  if (v_sky < 0.5) a *= 1.0 - u_satMix * (1.0 - smoothstep(0.4, 2.5, v_pos.z));
  if (a < 0.003) discard;
  color = vec4(clamp(c, 0.0, 1.0) * a, a);
}`;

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
/** a paint tile of the layer, or (x -1) all of it at once: your own, from leaving the place */
type PaintTile = { x: number; y: number; bitmap: CanvasImageSource };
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
      return { x, y, bitmap: await createImageBitmap(await res.blob()) };
    } catch { return null; }
  }));
  return [...tiles.filter(t => t !== null), ...mine];
}

/** the photo with its paint on, as the place shows it */
function withPaint(photo: HTMLImageElement, paint: PaintTile[]): TexImageSource {
  if (!paint.length) return photo;
  const c = document.createElement('canvas');
  c.width = photo.naturalWidth; c.height = photo.naturalHeight;
  const ctx = c.getContext('2d')!;
  ctx.drawImage(photo, 0, 0);
  const { width: LW, height: LH, tile: T } = PAINT_LAYER;
  const sx = c.width / LW, sy = c.height / LH;
  for (const { x, y, bitmap } of paint) {
    if (x < 0) ctx.drawImage(bitmap, 0, 0, c.width, c.height);
    else ctx.drawImage(bitmap, x * T * sx, y * T * sy, T * sx, T * sy);
  }
  return c;
}

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`no photo ${url}`));
    img.src = url;
  });
}

/** average colour of the photo below the horizon */
function groundColour(img: HTMLImageElement): number[] {
  const c = document.createElement('canvas'); c.width = 256; c.height = 128;
  const g = c.getContext('2d')!; g.drawImage(img, 0, 0, 256, 128);
  const d = g.getImageData(0, 64, 256, 64).data;
  const sum = [0, 0, 0];
  for (let i = 0; i < d.length; i += 4) for (let k = 0; k < 3; k++) sum[k] += d[i + k];
  return sum.map(v => v / (d.length / 4));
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
  let img: TexImageSource | null = null, imgFull = false, texDirty = false;
  /** the photo on show, and the paint on it (once in) */
  let base: HTMLImageElement | null = null, paint: Awaited<ReturnType<typeof loadPaint>> = [];
  const show = (photo: HTMLImageElement) => { base = photo; img = withPaint(photo, paint); texDirty = true; map.triggerRepaint(); };
  const painted = loadPaint(place.id).then(p => { paint = p; if (base && p.length) show(base); }, () => {});
  /**
   * Landed: the place has its own full photo now. The 3D keeps a half-size one for rising out (a
   * phone counts every big texture against the page; two full photos at once, with the map kept
   * under the place, got Safari to reload it: Dec 2026).
   */
  const shrink = () => {
    const src = img as (TexImageSource & { width: number; height: number }) | null;
    if (!src || src.width <= 2048) return;
    const c = document.createElement('canvas');
    c.width = 2048; c.height = Math.round(2048 * src.height / src.width);
    c.getContext('2d')!.drawImage(src as CanvasImageSource, 0, 0, c.width, c.height);
    base = null; img = c; texDirty = true;
    map.triggerRepaint();
  };
  let photoGround = [128, 128, 128];
  let satGround: number[] | null = null;
  const fullPhoto = loadImage(place.imageUrl).then(full => { imgFull = true; show(full); }, () => {});
  void Promise.all([buildShell(place.id), loadImage(place.previewUrl ?? place.imageUrl)]).then(([s, small]) => {
    if (!img) show(small);
    photoGround = groundColour(small);
    shell = s;
    map.addLayer(layer);
    readyAt = performance.now();
  }, (e) => { console.warn('dive', e); failed = true; });

  const state = { opacity: 0, skyOpacity: 0, fade: 35, curtains: 0, ceiling: 0, offspot: 0, round: 0, match: 1, satMix: 1, ends: 1, fov: 0, own: null as Pose | null };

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

  const readMapColour = (g: WebGL2RenderingContext): number[] | null => {
    // the neighbourhood around the place (not just the spot: a crossroads can be in shadow)
    const p = map.project(CENTER), dpr = g.drawingBufferWidth / map.getCanvas().clientWidth, R = Math.round(Math.min(g.drawingBufferWidth, g.drawingBufferHeight) * 0.3);
    const x = Math.round(p.x * dpr) - R, y = Math.round(g.drawingBufferHeight - p.y * dpr) - R;
    if (x < 0 || y < 0 || x + 2 * R > g.drawingBufferWidth || y + 2 * R > g.drawingBufferHeight) return null;
    const px = new Uint8Array(4 * R * R * 4);
    g.readPixels(x, y, 2 * R, 2 * R, g.RGBA, g.UNSIGNED_BYTE, px);
    const sum = [0, 0, 0];
    for (let i = 0; i < px.length; i += 4) for (let k = 0; k < 3; k++) sum[k] += px[i + k];
    return sum.map(v => v / (px.length / 4));
  };

  const LAYER = 'dive-shell';
  let prog: WebGLProgram, vao: WebGLVertexArrayObject, tex: WebGLTexture;
  const bufs: WebGLBuffer[] = [];
  const loc: Record<string, WebGLUniformLocation | null> = {};
  const layer: CustomLayerInterface = {
    id: LAYER, type: 'custom', renderingMode: '3d',
    onAdd(_m, gl) {
      const g = gl as WebGL2RenderingContext;
      const compile = (type: number, src: string) => { const s = g.createShader(type)!; g.shaderSource(s, src); g.compileShader(s); if (!g.getShaderParameter(s, g.COMPILE_STATUS)) throw new Error(g.getShaderInfoLog(s)!); return s; };
      prog = g.createProgram()!;
      g.attachShader(prog, compile(g.VERTEX_SHADER, VS)); g.attachShader(prog, compile(g.FRAGMENT_SHADER, FS)); g.linkProgram(prog);
      for (const n of ['u_mvp', 'u_photo', 'u_opacity', 'u_skyOpacity', 'u_fade', 'u_offspot', 'u_round', 'u_gain', 'u_match', 'u_satMix']) loc[n] = g.getUniformLocation(prog, n);
      vao = g.createVertexArray()!; g.bindVertexArray(vao);
      const attr = (name: string, data: Float32Array, n: number) => {
        const b = g.createBuffer()!; bufs.push(b); g.bindBuffer(g.ARRAY_BUFFER, b); g.bufferData(g.ARRAY_BUFFER, data, g.STATIC_DRAW);
        const l = g.getAttribLocation(prog, name); g.enableVertexAttribArray(l); g.vertexAttribPointer(l, n, g.FLOAT, false, 0, 0);
      };
      const sh0 = shell!;
      attr('a_pos', sh0.pos, 3); attr('a_uv', sh0.uv, 2); attr('a_seen', sh0.seen, 1);
      const ib = g.createBuffer()!; bufs.push(ib); g.bindBuffer(g.ELEMENT_ARRAY_BUFFER, ib); g.bufferData(g.ELEMENT_ARRAY_BUFFER, sh0.index, g.STATIC_DRAW);
      g.bindVertexArray(null);
      tex = g.createTexture()!;
      g.bindTexture(g.TEXTURE_2D, tex);
      g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MIN_FILTER, g.LINEAR_MIPMAP_LINEAR);
      g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_S, g.REPEAT);
    },
    onRemove(_m, gl) {
      const g = gl as WebGL2RenderingContext;
      g.deleteProgram(prog); g.deleteVertexArray(vao); g.deleteTexture(tex);
      for (const b of bufs) g.deleteBuffer(b);
    },
    render(gl, args) {
      const g = gl as WebGL2RenderingContext;
      const sh0 = shell;
      if (!sh0 || !img) return;
      if (texDirty) {
        texDirty = false;
        g.bindTexture(g.TEXTURE_2D, tex);
        g.texImage2D(g.TEXTURE_2D, 0, g.RGBA, g.RGBA, g.UNSIGNED_BYTE, img);
        g.generateMipmap(g.TEXTURE_2D);
      }
      // arriving late, it comes in gently instead of all at once
      const arrive = smoothstep(0, 300, performance.now() - readyAt);
      if (arrive < 1) map.triggerRepaint();
      const opacity = state.opacity * arrive, skyOpacity = state.skyOpacity * arrive;
      if (opacity < 0.01 && skyOpacity < 0.01) return;
      const mvp = state.own ? ownMatrix(state.own, state.fov * Math.PI / 180, g.drawingBufferWidth / g.drawingBufferHeight) : mul(args.defaultProjectionData.mainMatrix, model);
      g.useProgram(prog);
      g.uniformMatrix4fv(loc.u_mvp, false, new Float32Array(mvp));
      g.uniform1f(loc.u_opacity, opacity); g.uniform1f(loc.u_skyOpacity, skyOpacity);
      g.uniform2f(loc.u_fade, state.fade, state.fade * 2);
      g.uniform1f(loc.u_offspot, state.offspot); g.uniform1f(loc.u_round, state.round);
      // the satellite under the place, measured once from what the map just drew there
      if (!satGround && opacity > 0.01) satGround = readMapColour(g);
      const k = state.match, gain = satGround ? satGround.map((c, i) => Math.min(1.15, Math.max(0.87, Math.sqrt(c / Math.max(1, photoGround[i]))))) : [1, 1, 1];
      g.uniform1f(loc.u_match, k);
      g.uniform1f(loc.u_satMix, state.satMix);
      g.uniform3f(loc.u_gain, mix(1, gain[0], k), mix(1, gain[1], k), mix(1, gain[2], k));
      g.activeTexture(g.TEXTURE0); g.bindTexture(g.TEXTURE_2D, tex); g.uniform1i(loc.u_photo, 0);
      g.enable(g.DEPTH_TEST); g.depthFunc(g.LESS); g.depthMask(true); g.clear(g.DEPTH_BUFFER_BIT);
      g.enable(g.BLEND); g.blendFunc(g.ONE, g.ONE_MINUS_SRC_ALPHA);
      g.disable(g.CULL_FACE);
      g.bindVertexArray(vao);
      g.drawElements(g.TRIANGLES, sh0.count, g.UNSIGNED_INT, 0);
      if (state.curtains > 0.01) {
        g.uniform1f(loc.u_opacity, opacity * state.curtains);
        g.drawElements(g.TRIANGLES, sh0.curtains, g.UNSIGNED_INT, sh0.count * 4);
      }
      if (sh0.ceiling > 0 && state.ceiling > 0.01) {
        g.uniform1f(loc.u_opacity, opacity * state.ceiling);
        g.drawElements(g.TRIANGLES, sh0.ceiling, g.UNSIGNED_INT, (sh0.count + sh0.curtains) * 4);
      }
      g.bindVertexArray(null);
    },
  };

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
  const overlays = (map.getStyle().layers ?? []).filter(l => l.type !== 'raster' && l.type !== 'background' && map.getLayoutProperty(l.id, 'visibility') !== 'none').map(l => l.id);
  let overlaysShown = true;
  const showOverlays = (on: boolean) => {
    if (on === overlaysShown) return;
    overlaysShown = on;
    for (const id of overlays) if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', on ? 'visible' : 'none');
  };

  /** the field of view goes from the map's to the place's as the camera tilts up to eye level */
  let landFov = viewerFov(START_ZOOM);
  const place3 = (p: Pose) => {
    const fov = mix(before.fov, landFov, Math.min(1, Math.max(0, p.pitch / 90)));
    state.fov = fov;
    map.setVerticalFieldOfView(fov);
    state.own = p.pitch > MAP_PITCH ? p : null;
    const { elevation, ...cam } = map.calculateCameraOptionsFromCameraLngLatAltRotation([p.lng, p.lat], p.alt, p.bearing, Math.min(p.pitch, MAP_PITCH));
    void elevation; // jumpTo crashes on it without terrain
    map.jumpTo({ ...cam, roll: 0 });
    // close to the ground the shell reaches all the way out (the map behind it no longer lines up)
    state.fade = mix(35, 1200, 1 - smoothstep(3, 12, p.alt));
    const away = Math.hypot(distanceTo(p), p.alt - EYE);
    // fill what the photo couldn't see (behind things) near the spot; from far off it'd be spikes
    // and only near eye level: from above, curtains (out to far walls, or to the sky 1.5 km off) are a fan
    // of streaks (Dec 2026)
    state.curtains = (1 - smoothstep(25, 45, away)) * (1 - smoothstep(1.5, 5, p.alt - EYE));
    // normalised to the map's colours most of the way down, the photo's own only as you land
    const t = Math.min(1, Math.max(0, Math.log(p.alt / EYE) / Math.log(150 / EYE)));
    state.match = Math.sqrt(t * t * t * (t * (t * 6 - 15) + 10));
    const g = Math.min(1, Math.max(0, Math.log(p.alt / 4) / Math.log(120 / 4)));
    state.satMix = g * g * (3 - 2 * g);
    state.offspot = smoothstep(3, 12, away);
    // indoors: the ceiling the moment the camera is under the roof
    state.ceiling = shell ? 1 - smoothstep(shell.roofM - 0.6, shell.roofM + 0.2, p.alt) : 0;
    state.round = 1 - smoothstep(0.2, 4, away); // (the last few metres: it barely moves by then)
    state.opacity = (1 - smoothstep(120, 260, p.alt)) * state.ends;
    state.skyOpacity = 1 - smoothstep(4, 30, p.alt);
    showOverlays(p.alt > 400);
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
  const swoopFrom = (start: Pose, streetBearing = start.bearing): Path & { flightMs: number; fly: boolean } => {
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
      at(s) {
        let alt: number, away: number;
        if (s < share) {
          const [u, w] = at((s / share) * S);
          alt = w; away = d0 - u;
        } else {
          const q = share < 1 ? (s - share) / (1 - share) : 1;
          alt = Math.exp(mix(Math.log(top), lnB, q));
          // the place comes to the middle of the screen over the first part of the way down, then it's
          // straight down into it (along the line of sight it stayed off to the side until the last
          // metres, and on a narrow phone screen off it: Dec 2026)
          away = alt * (dTop / top) * (1 - smoothstep(0, CENTRE_SHARE, q));
        }
        const [lng, lat] = offset(from, away);
        const tq = Math.min(1, Math.max(0, Math.log(TILT_M / alt) / Math.log(TILT_M / EYE)));
        const turn = sStreet > 0 ? smoothstep(0, sStreet, s) : 1;
        return { lng, lat, alt, bearing: mix(start.bearing, toward, turn), pitch: 90 * tq * tq * (3 - 2 * tq) };
      },
    };
  };

  let anim = 0;
  /** false: stopped (the 3D couldn't be had) */
  const run = (path: Path, from: number, to: number, ms: number, onStep?: (at: number, left: number) => void, easing = ease) => new Promise<boolean>(resolve => {
    cancelAnimationFrame(anim);
    let t = 0, last = performance.now();
    const step = (now: number) => {
      const dt = Math.min(now - last, 50); // a long frame doesn't jump ahead
      last = now;
      if (failed) { resolve(false); return; }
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

  let path: Path | null = null;
  let landed: Pose | null = null;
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
        if (p0.at(at).alt < STREET_M) tell();
        if (left < PLACE_MS) open();
      }, flight.fly ? glide : ease);
      if (!ok) return false;
      tell();
      landed = path.at(1);
      // the landing is the place's first frame: with the full photo (the place waits for it anyway)
      if (!imgFull) await Promise.race([fullPhoto, new Promise(r => setTimeout(r, 4000))]);
      await Promise.race([painted, new Promise(r => setTimeout(r, 1000))]); // (its paint too, if it's coming)
      open();
      landedNow();
      shrink();
      return true;
    },
    async rise(onMap) {
      const at = takeBackFrom(place.id);
      // up to above the place, still looking at it (not back to wherever the dive started, Dec 2026)
      const was = path?.at(0);
      const top = { lng: CENTER[0], lat: CENTER[1], alt: Math.min(was?.alt ?? HANDOVER_M, HANDOVER_M), bearing: was?.bearing ?? 0, pitch: 0 };
      const here = at ? fromAt(at, landed?.bearing ?? 0) : landed ?? { lng: CENTER[0], lat: CENTER[1], alt: EYE, bearing: 0, pitch: 90 };
      landFov = at ? viewerFov(at.zoom) : viewerFov(START_ZOOM);
      // the same heading out of the street (no turning back to how you landed), tilting down to the
      // map; once it's the map again it turns back to how the map faced before the dive (north, usually)
      const up = swoopFrom({ lng: top.lng, lat: top.lat, alt: top.alt, bearing: top.bearing, pitch: 0 }, here.bearing);
      const fromHere: Path = { at: (s) => { const q = up.at(s), k = smoothstep(0.75, 1, s); return { ...q, pitch: mix(q.pitch, here.pitch, k) }; } };
      state.ends = 1;
      place3(fromHere.at(1));
      map.redraw(); // that first frame before the map shows, not the one it was hidden with
      let map0 = false;
      const tell = () => { if (!map0) { map0 = true; onMap?.(); } };
      // off promptly (it's what you asked for), settling as it reaches the map: with the dive's slow
      // start it barely moved for most of a second
      await run(fromHere, 1, 0, RISE_MS, at => { if (fromHere.at(at).alt > STREET_M) tell(); }, riseEase);
      tell();
    },
    remove() {
      cancelAnimationFrame(anim);
      setMapKept(false); // (left before the place's photo was up)
      if (map.getLayer(LAYER)) map.removeLayer(LAYER);
      showOverlays(true);
      map.setVerticalFieldOfView(before.fov);
      map.setMaxPitch(before.maxPitch);
      if (map.getPitch() > before.maxPitch) map.jumpTo({ pitch: 0 });
      map.setMaxZoom(before.maxZoom);
      handlers.forEach((hd, i) => { if (wasOn[i]) hd.enable(); });
    },
  };
}
