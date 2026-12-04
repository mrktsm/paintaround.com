/**
 * Prototype: dive from the satellite map into a place, GTA style. The place's photo is pushed out
 * by its depth into a 3D shell drawn inside the map (a custom layer, same camera), so the map can
 * fly down into it; at eye level, from the spot the photo was taken, the shell is the photo.
 *
 * /dive.html            the shell as a mesh (triangles across depth jumps dropped)
 * /dive.html?mode=points the shell as soft splats (one per pixel, nothing joined)
 * [ and ]                turn the shell to line it up with the satellite (photos don't say where north is)
 */
import maplibregl, { MercatorCoordinate, type CustomLayerInterface } from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import { MAP_STYLE } from '../explore/mapStyles';
import pool from '../../../shared/panorama-pool.json';

const params = new URLSearchParams(location.search);
const ID = params.get('place') ?? 'ph-quattro_canti';
const POINTS = params.get('mode') === 'points';
const place = pool.items.find(p => p.id === ID)!;
const CENTER: [number, number] = [place.longitude!, place.latitude!];
/** how high the camera was (tripod), metres: the depth is scaled so the ground below is this far */
const EYE = 1.7;
/** measured: the shell's ground lands on the satellite's streets best at this heading */
const DEFAULT_HEADING: Record<string, number> = { 'ph-quattro_canti': 190 };
let heading = Number(params.get('heading') ?? localStorage.getItem(`dive-heading-${ID}`) ?? DEFAULT_HEADING[ID] ?? 0); // degrees: compass bearing of the photo's middle
/** the view you land in: the place's own starting view */
const START_U = (place as { thumbnailView?: { u: number } }).thumbnailView?.u ?? 0.75;

// ── the shell ──

const DW = 2048, DH = 1024;
const GW = POINTS ? 1024 : 512, GH = GW / 2;
const SKY_M = 1500;
/** ?soften=0 turns off softening stretched parts, to compare */
const SOFTEN = Number(params.get('soften') ?? 1);
/** nothing here is taller than this, metres */
const ROOF_M = 32;

/** index: surfaces first, then `curtains` (triangles across depth jumps: only drawn near the ground,
 * where they hide what the photo couldn't see, and from where the photo was taken they're invisible) */
/** the photo's depth, kept to tell whether a point is in the open space the photo saw */
let depth: { dist: Float32Array; k: number } | null = null;
/** metres of open space left around this point (negative: inside or behind a wall the photo saw) */
function clearance(lng: number, lat: number, alt: number): number {
  if (!depth) return Infinity;
  const e = (lng - CENTER[0]) * 111_320 * Math.cos(CENTER[1] * Math.PI / 180), n = (lat - CENTER[1]) * 111_320, z = alt - EYE;
  const h = heading * Math.PI / 180;
  const x = e * Math.cos(h) - n * Math.sin(h), y = e * Math.sin(h) + n * Math.cos(h); // ENU -> shell
  const r = Math.hypot(x, y, z);
  if (r < 0.01) return Infinity;
  const lon = Math.atan2(x, y), el = Math.asin(z / r);
  const u = (lon + Math.PI) / (2 * Math.PI), v = 0.5 - el / Math.PI;
  const d = depth.dist[Math.min(DH - 1, Math.floor(v * DH)) * DW + (Math.floor(u * DW) % DW)];
  return d > 0 ? d * depth.k - r : Infinity; // sky: open
}
interface Shell { pos: Float32Array; uv: Float32Array; size: Float32Array; seen: Float32Array; index: Uint32Array | null; count: number; curtains: number }

async function buildShell(): Promise<Shell> {
  const dist = new Float32Array(await (await fetch(`/deep-layers/${ID}/distance.f32`)).arrayBuffer());
  const at = (u: number, v: number) => dist[Math.min(DH - 1, Math.floor(v * DH)) * DW + (Math.floor(u * DW) % DW)];
  // scale: the ground straight below is EYE away
  const below: number[] = [];
  for (let y = Math.floor(DH * 0.97); y < DH; y++) for (let x = 0; x < DW; x += 8) if (dist[y * DW + x] > 0) below.push(dist[y * DW + x]);
  below.sort((a, b) => a - b);
  const k = EYE / below[below.length >> 1];
  depth = { dist, k };
  const n = (GW + 1) * (GH + 1);
  const pos = new Float32Array(n * 3), uv = new Float32Array(n * 2), size = new Float32Array(n), r = new Float32Array(n);
  for (let j = 0; j <= GH; j++) for (let i = 0; i <= GW; i++) {
    const p = j * (GW + 1) + i, u = i / GW, v = j / GH;
    const d0 = at(u, Math.min(v, 0.9999));
    const lon = u * 2 * Math.PI - Math.PI, lat = Math.PI / 2 - v * Math.PI, c = Math.cos(lat);
    // far above any roof here (depth noise where buildings meet the sky): part of the sky
    const d = d0 > 0 && Math.sin(lat) * d0 * k + EYE > ROOF_M ? 0 : d0;
    const range = d > 0 ? d * k : SKY_M;
    pos.set([c * Math.sin(lon) * range, c * Math.cos(lon) * range, Math.sin(lat) * range + EYE], p * 3);
    uv.set([u, v], p * 2);
    r[p] = d > 0 ? range : -1;
    size[p] = range * Math.max((2 * Math.PI / GW) * Math.max(c, 0.05), Math.PI / GH); // world size of one grid cell there
  }
  // how squarely the photo saw each point (1: face on, 0: edge on), from the surface's slope: edge-on
  // bits are a few pixels stretched over metres, fine from the photo's spot, spikes from anywhere else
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
  if (POINTS) return { pos, uv, size, seen, index: null, count: n, curtains: 0 };
  const idx: number[] = [], jumps: number[] = [];
  const ok = (a: number, b: number, c2: number) => {
    const s = [r[a], r[b], r[c2]];
    if (s.every(x => x < 0)) return true; // sky
    if (s.some(x => x < 0)) return false; // sky against something: a jump
    return Math.max(...s) / Math.min(...s) < 1.25; // depth jump: a curtain, not a surface
  };
  for (let j = 0; j < GH; j++) for (let i = 0; i < GW; i++) {
    const a = j * (GW + 1) + i, b = a + 1, c2 = a + GW + 1, d = c2 + 1;
    (ok(a, c2, b) ? idx : jumps).push(a, c2, b);
    (ok(b, c2, d) ? idx : jumps).push(b, c2, d);
  }
  return { pos, uv, size, seen, index: new Uint32Array([...idx, ...jumps]), count: idx.length, curtains: jumps.length };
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
function invert(m: ArrayLike<number>): M4 {
  const [a00, a01, a02, a03, a10, a11, a12, a13, a20, a21, a22, a23, a30, a31, a32, a33] = Array.from(m);
  const b00 = a00 * a11 - a01 * a10, b01 = a00 * a12 - a02 * a10, b02 = a00 * a13 - a03 * a10, b03 = a01 * a12 - a02 * a11;
  const b04 = a01 * a13 - a03 * a11, b05 = a02 * a13 - a03 * a12, b06 = a20 * a31 - a21 * a30, b07 = a20 * a32 - a22 * a30;
  const b08 = a20 * a33 - a23 * a30, b09 = a21 * a32 - a22 * a31, b10 = a21 * a33 - a23 * a31, b11 = a22 * a33 - a23 * a32;
  const det = 1 / (b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06);
  return new Float64Array([
    (a11 * b11 - a12 * b10 + a13 * b09) * det, (a02 * b10 - a01 * b11 - a03 * b09) * det, (a31 * b05 - a32 * b04 + a33 * b03) * det, (a22 * b04 - a21 * b05 - a23 * b03) * det,
    (a12 * b08 - a10 * b11 - a13 * b07) * det, (a00 * b11 - a02 * b08 + a03 * b07) * det, (a32 * b02 - a30 * b05 - a33 * b01) * det, (a20 * b05 - a22 * b02 + a23 * b01) * det,
    (a10 * b10 - a11 * b08 + a13 * b06) * det, (a01 * b08 - a00 * b10 - a03 * b06) * det, (a30 * b04 - a31 * b02 + a33 * b00) * det, (a21 * b02 - a20 * b04 - a23 * b00) * det,
    (a11 * b07 - a10 * b09 - a12 * b06) * det, (a00 * b09 - a01 * b07 + a02 * b06) * det, (a31 * b01 - a30 * b03 - a32 * b00) * det, (a20 * b03 - a21 * b01 + a22 * b00) * det,
  ]);
}
/** shell metres (x east-ish, y north-ish, z up, turned by heading) -> mercator */
function model(): M4 {
  const c = MercatorCoordinate.fromLngLat(CENTER, 0), s = c.meterInMercatorCoordinateUnits();
  const h = heading * Math.PI / 180, ch = Math.cos(h), sh = Math.sin(h);
  // east = x cos h + y sin h, north = y cos h - x sin h; mercator y points south
  return new Float64Array([ch * s, sh * s, 0, 0, sh * s, -ch * s, 0, 0, 0, 0, s, 0, c.x, c.y, 0, 1]);
}

/** Our own camera (MapLibre can't look past ~84° that low: it lifts the camera instead): the same
 * pose as a view-projection from shell metres. */
function ownMatrix(p: Pose, fov: number, aspect: number): M4 {
  const s = MercatorCoordinate.fromLngLat(CENTER, 0).meterInMercatorCoordinateUnits();
  const c0 = MercatorCoordinate.fromLngLat(CENTER, 0), c1 = MercatorCoordinate.fromLngLat([p.lng, p.lat], 0);
  const E = [(c1.x - c0.x) / s, -(c1.y - c0.y) / s, p.alt]; // ENU metres from the place
  const b = p.bearing * Math.PI / 180, t = p.pitch * Math.PI / 180;
  const f = [Math.sin(b) * Math.sin(t), Math.cos(b) * Math.sin(t), -Math.cos(t)];
  const u = [Math.sin(b) * Math.cos(t), Math.cos(b) * Math.cos(t), Math.sin(t)];
  const r = [f[1] * u[2] - f[2] * u[1], f[2] * u[0] - f[0] * u[2], f[0] * u[1] - f[1] * u[0]];
  const dot = (a: number[], v: number[]) => a[0] * v[0] + a[1] * v[1] + a[2] * v[2];
  const view = new Float64Array([r[0], u[0], -f[0], 0, r[1], u[1], -f[1], 0, r[2], u[2], -f[2], 0, -dot(r, E), -dot(u, E), dot(f, E), 1]);
  const n = 0.05, fa = 6000, k = 1 / Math.tan(fov / 2);
  const proj = new Float64Array([k / aspect, 0, 0, 0, 0, k, 0, 0, 0, 0, (fa + n) / (n - fa), -1, 0, 0, (2 * fa * n) / (n - fa), 0]);
  const h = heading * Math.PI / 180, ch = Math.cos(h), sh = Math.sin(h);
  const enu = new Float64Array([ch, -sh, 0, 0, sh, ch, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]); // shell -> ENU
  return mul(proj, mul(view, enu));
}

// ── drawing it in the map ──

const VS = `#version 300 es
in vec3 a_pos; in vec2 a_uv; in float a_size; in float a_seen;
uniform mat4 u_mvp; uniform vec3 u_eye; uniform float u_pxPerRad;
out vec2 v_uv; out float v_far; out float v_sky; out float v_keep; out vec3 v_pos;
uniform float u_offspot;
void main() {
  v_pos = a_pos;
  // away from the photo's spot, what it saw edge-on fades out
  v_keep = mix(1.0, smoothstep(0.12, 0.35, a_seen), u_offspot);
  gl_Position = u_mvp * vec4(a_pos, 1.0);
  v_uv = a_uv;
  v_sky = length(a_pos) > ${SKY_M * 0.9}.0 ? 1.0 : 0.0;
  // the sky at the very back: never cut off by the map's far plane (short, that close to the ground)
  if (v_sky > 0.5) gl_Position.z = 0.9999 * gl_Position.w;
  v_far = length(a_pos.xy);
  gl_PointSize = clamp(1.6 * a_size / max(distance(a_pos, u_eye), 0.01) * u_pxPerRad, 1.0, 48.0);
}`;
const FS = `#version 300 es
precision highp float;
in vec2 v_uv; in float v_far; in float v_sky; in float v_keep; in vec3 v_pos;
uniform float u_satMix; uniform vec3 u_eyeF; uniform float u_curtain; uniform float u_soften;
uniform sampler2D u_photo; uniform vec3 u_gain; uniform float u_match; uniform float u_opacity; uniform float u_skyOpacity; uniform float u_points; uniform vec2 u_fade;
out vec4 color;
void main() {
  if (u_points > 0.5) { vec2 q = gl_PointCoord * 2.0 - 1.0; if (dot(q, q) > 1.0) discard; }
  float a = v_sky > 0.5 ? u_skyOpacity : u_opacity * v_keep * (1.0 - smoothstep(u_fade.x, u_fade.y, v_far));
  if (a < 0.01) discard;
  // how far this view is from the photo's own line of sight to this point (1: the same): the
  // further, the more a few pixels get spread over it; those parts are drawn softer (blurrier
  // version of the photo) instead of as streaks, and the fill-in behind things fades out
  float same = v_sky > 0.5 ? 1.0 : dot(normalize(v_pos - vec3(0.0, 0.0, ${EYE})), normalize(v_pos - u_eyeF));
  float stretch = 1.0 - smoothstep(0.55, 0.93, same);
  if (a < 0.003) discard;
  vec3 c = texture(u_photo, v_uv, u_soften * 2.0 * stretch * stretch).rgb * u_gain;
  // the fill-in (what's behind things, which the photo never saw) is mostly in shadow in real life:
  // where it's stretched it's drawn as a soft, dark blur, neither a hole nor a streak
  if (u_curtain > 0.5) {
    float hidden = 1.0 - smoothstep(0.85, 0.99, same);
    c = mix(c, texture(u_photo, v_uv, 6.0).rgb * u_gain * 0.6, hidden);
  }
  // hazier and less saturated while it's part of the satellite map, like the map is
  c = mix(c, vec3(dot(c, vec3(0.3, 0.59, 0.11))), 0.3 * u_match);
  // high up the square's floor is see-through: what shows is the live satellite map itself, so floor
  // and map are one picture (a copy of it never quite matched); it turns into the photo coming down
  if (v_sky < 0.5) a *= 1.0 - u_satMix * (1.0 - smoothstep(0.4, 2.5, v_pos.z));
  if (a < 0.003) discard;
  color = vec4(clamp(c, 0.0, 1.0) * a, a);
}`;

const state: { opacity: number; skyOpacity: number; fade: number; curtains: number; offspot: number; match: number; satMix: number; alt: number; ends: number; own: Pose | null } = { ends: 1, opacity: 0, skyOpacity: 0, fade: 35, curtains: 0, offspot: 0, match: 1, satMix: 1, alt: 1e4, own: null };

/** average colour of the photo's ground near the spot (looking down), and of the satellite under the place */
let photoGround: number[] | null = null, satGround: number[] | null = null;
function groundColour(img: HTMLImageElement): number[] {
  const c = document.createElement('canvas'); c.width = 256; c.height = 128;
  const g = c.getContext('2d')!; g.drawImage(img, 0, 0, 256, 128);
  const d = g.getImageData(0, 64, 256, 64).data; // everything below the horizon
  const sum = [0, 0, 0];
  for (let i = 0; i < d.length; i += 4) for (let k = 0; k < 3; k++) sum[k] += d[i + k];
  return sum.map(v => v / (d.length / 4));
}
function readMapColour(g: WebGL2RenderingContext, m: maplibregl.Map): number[] | null {
  // the neighbourhood around the place (not just the spot: the crossroads itself is in shadow)
  const p = m.project(CENTER), dpr = g.drawingBufferWidth / m.getCanvas().clientWidth, R = Math.round(Math.min(g.drawingBufferWidth, g.drawingBufferHeight) * 0.3);
  const x = Math.round(p.x * dpr) - R, y = Math.round(g.drawingBufferHeight - p.y * dpr) - R;
  if (x < 0 || y < 0 || x + 2 * R > g.drawingBufferWidth || y + 2 * R > g.drawingBufferHeight) return null;
  const px = new Uint8Array(4 * R * R * 4);
  g.readPixels(x, y, 2 * R, 2 * R, g.RGBA, g.UNSIGNED_BYTE, px);
  const sum = [0, 0, 0];
  for (let i = 0; i < px.length; i += 4) for (let k = 0; k < 3; k++) sum[k] += px[i + k];
  return sum.map(v => v / (px.length / 4));
}

function shellLayer(shell: Shell): CustomLayerInterface {
  let prog: WebGLProgram, vao: WebGLVertexArrayObject, tex: WebGLTexture;
  const loc: Record<string, WebGLUniformLocation | null> = {};
  return {
    id: 'shell', type: 'custom', renderingMode: '3d',
    onAdd(map, gl) {
      const g = gl as WebGL2RenderingContext;
      const sh = (type: number, src: string) => { const s = g.createShader(type)!; g.shaderSource(s, src); g.compileShader(s); if (!g.getShaderParameter(s, g.COMPILE_STATUS)) throw new Error(g.getShaderInfoLog(s)!); return s; };
      prog = g.createProgram()!;
      g.attachShader(prog, sh(g.VERTEX_SHADER, VS)); g.attachShader(prog, sh(g.FRAGMENT_SHADER, FS)); g.linkProgram(prog);
      for (const n of ['u_mvp', 'u_eye', 'u_pxPerRad', 'u_photo', 'u_opacity', 'u_skyOpacity', 'u_points', 'u_fade', 'u_offspot', 'u_gain', 'u_match', 'u_satMix', 'u_eyeF', 'u_curtain', 'u_soften']) loc[n] = g.getUniformLocation(prog, n);
      vao = g.createVertexArray()!; g.bindVertexArray(vao);
      const attr = (name: string, data: Float32Array, n: number) => {
        const b = g.createBuffer(); g.bindBuffer(g.ARRAY_BUFFER, b); g.bufferData(g.ARRAY_BUFFER, data, g.STATIC_DRAW);
        const l = g.getAttribLocation(prog, name); g.enableVertexAttribArray(l); g.vertexAttribPointer(l, n, g.FLOAT, false, 0, 0);
      };
      attr('a_pos', shell.pos, 3); attr('a_uv', shell.uv, 2); attr('a_size', shell.size, 1); attr('a_seen', shell.seen, 1);
      if (shell.index) { const b = g.createBuffer(); g.bindBuffer(g.ELEMENT_ARRAY_BUFFER, b); g.bufferData(g.ELEMENT_ARRAY_BUFFER, shell.index, g.STATIC_DRAW); }
      g.bindVertexArray(null);
      tex = g.createTexture()!;
      const img = new Image();
      img.onload = () => {
        photoGround = groundColour(img);
        g.bindTexture(g.TEXTURE_2D, tex);
        g.texImage2D(g.TEXTURE_2D, 0, g.RGBA, g.RGBA, g.UNSIGNED_BYTE, img);
        g.generateMipmap(g.TEXTURE_2D);
        g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MIN_FILTER, g.LINEAR_MIPMAP_LINEAR);
        g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_S, g.REPEAT);
        map.triggerRepaint();
      };
      img.src = place.imageUrl;
    },
    render(gl, args) {
      const g = gl as WebGL2RenderingContext;
      if (state.opacity < 0.01 && state.skyOpacity < 0.01) return;
      const mvp = state.own ? ownMatrix(state.own, args.fov, g.drawingBufferWidth / g.drawingBufferHeight) : mul(args.defaultProjectionData.mainMatrix, model());
      const inv = invert(mvp), e = [0, 0, 0, 0];
      for (let r = 0; r < 4; r++) e[r] = inv[8 + r] * -1; // the eye: clip (0,0,-1,0) back in shell metres
      g.useProgram(prog);
      g.uniformMatrix4fv(loc.u_mvp, false, new Float32Array(mvp));
      g.uniform3f(loc.u_eye, e[0] / e[3], e[1] / e[3], e[2] / e[3]);
      g.uniform1f(loc.u_pxPerRad, g.drawingBufferHeight / 2 / Math.tan(args.fov / 2));
      g.uniform1f(loc.u_opacity, state.opacity); g.uniform1f(loc.u_skyOpacity, state.skyOpacity); g.uniform1f(loc.u_points, POINTS ? 1 : 0);
      g.uniform2f(loc.u_fade, state.fade, state.fade * 2);
      g.uniform1f(loc.u_offspot, state.offspot);
      // the satellite under the place, measured once from what the map just drew there
      if (!satGround && state.opacity > 0.01) satGround = readMapColour(g, map);
      const k = state.match, gain = satGround && photoGround ? satGround.map((c, i) => Math.min(1.15, Math.max(0.87, Math.sqrt(c / Math.max(1, photoGround![i]))))) : [1, 1, 1];
      g.uniform1f(loc.u_match, k);
      g.uniform1f(loc.u_satMix, state.satMix);
      g.uniform3f(loc.u_eyeF, e[0] / e[3], e[1] / e[3], e[2] / e[3]);
      g.uniform1f(loc.u_soften, SOFTEN); g.uniform1f(loc.u_curtain, 0);
      g.uniform3f(loc.u_gain, mix(1, gain[0], k), mix(1, gain[1], k), mix(1, gain[2], k));
      g.activeTexture(g.TEXTURE0); g.bindTexture(g.TEXTURE_2D, tex); g.uniform1i(loc.u_photo, 0);
      g.enable(g.DEPTH_TEST); g.depthFunc(g.LESS); g.depthMask(true); g.clear(g.DEPTH_BUFFER_BIT);
      g.enable(g.BLEND); g.blendFunc(g.ONE, g.ONE_MINUS_SRC_ALPHA);
      g.disable(g.CULL_FACE);
      g.bindVertexArray(vao);
      if (shell.index) {
        g.drawElements(g.TRIANGLES, shell.count, g.UNSIGNED_INT, 0);
        if (state.curtains > 0.01) {
          g.uniform1f(loc.u_opacity, state.opacity * state.curtains); g.uniform1f(loc.u_curtain, 1);
          g.drawElements(g.TRIANGLES, shell.curtains, g.UNSIGNED_INT, shell.count * 4);
        }
      }
      else g.drawArrays(g.POINTS, 0, shell.count);
      g.bindVertexArray(null);
    },
  };
}

// ── the camera ──

interface Pose { lng: number; lat: number; alt: number; bearing: number; pitch: number }
const map = new maplibregl.Map({
  container: 'map', style: MAP_STYLE as maplibregl.StyleSpecification, center: CENTER, zoom: 15.5,
  maxZoom: 24, maxPitch: 85, attributionControl: false, fadeDuration: 0,
});
(window as unknown as { __map: maplibregl.Map }).__map = map;
const finalBearing = () => heading + (START_U * 360 - 180);
/** a point `m` metres from the place along `bearing` */
function offset(bearing: number, m: number): [number, number] {
  const b = bearing * Math.PI / 180, dLat = (m * Math.cos(b)) / 111_320, dLng = (m * Math.sin(b)) / (111_320 * Math.cos(CENTER[1] * Math.PI / 180));
  return [CENTER[0] + dLng, CENTER[1] + dLat];
}
/** map camera options for a camera here (MapLibre's own, minus `elevation`: jumpTo crashes on it without terrain) */
function camera(p: Pose): maplibregl.CameraOptions {
  const { elevation, ...rest } = map.calculateCameraOptionsFromCameraLngLatAltRotation([p.lng, p.lat], p.alt, p.bearing, p.pitch);
  void elevation;
  return { ...rest, roll: 0 };
}
/** past this, at least near the ground, the map can't follow: we draw with our own camera */
const MAP_PITCH = 84;
function place3(p: Pose): void {
  state.own = p.pitch > MAP_PITCH ? p : null;
  map.jumpTo(camera({ ...p, pitch: Math.min(p.pitch, MAP_PITCH) }));
  // close to the ground the shell reaches all the way out (the map behind it no longer lines up)
  state.fade = mix(35, 1200, 1 - smoothstep(3, 12, p.alt));
  // fill what the photo couldn't see (behind the fountain): from above the spot it's a soft smear, far
  // better than a hole; only from far off (where it'd be a spike) it isn't drawn
  const away = Math.hypot(distanceTo(p), p.alt - EYE);
  state.curtains = 1 - smoothstep(25, 45, away);
  fadeBuildings(p.alt);
  // matched to the satellite's colours while it's part of the map; the photo's own by street level
  // normalised to the map's look most of the way down, easing into the photo's own colours slowly
  // (evenly in height as a ratio, like the fall) and only finishing as you land
  const t = Math.min(1, Math.max(0, Math.log(p.alt / EYE) / Math.log(150 / EYE)));
  state.match = Math.sqrt(t * t * t * (t * (t * 6 - 15) + 10)); // smootherstep, held up longer
  state.alt = p.alt;
  // the ground: the satellite picture high up, the photo by street level, evenly in height as a ratio
  const g = Math.min(1, Math.max(0, Math.log(p.alt / 4) / Math.log(120 / 4)));
  state.satMix = g * g * (3 - 2 * g);
  // only from well above: up close it punched see-through spots into the fountain
  state.offspot = smoothstep(12, 30, Math.hypot(distanceTo(p), p.alt - EYE));
  // the shell comes in as the camera comes down; the sky only near the ground (from above it'd be a dome)
  state.opacity = (1 - smoothstep(120, 260, p.alt)) * state.ends;
  state.skyOpacity = 1 - smoothstep(4, 30, p.alt);
  info();
}
const smoothstep = (a: number, b: number, x: number) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
const ease = (t: number) => t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2;
const mix = (a: number, b: number, t: number) => a + (b - a) * t;

/** the fall swings this far around the place (degrees), so near and far things slide past each other */
const SWING = Number(params.get('swing') ?? 70);
const APPROACH_M = 160;
function above(): Pose {
  const b = finalBearing() + SWING, [lng, lat] = offset(b + 180, APPROACH_M);
  return { lng, lat, alt: 190, bearing: b, pitch: 50 };
}
function ground(): Pose { return { lng: CENTER[0], lat: CENTER[1], alt: EYE, bearing: finalBearing(), pitch: 90 }; }

/** how far a pose is from the place, metres */
function distanceTo(p: Pose): number {
  const dx = (p.lng - CENTER[0]) * 111_320 * Math.cos(CENTER[1] * Math.PI / 180), dy = (p.lat - CENTER[1]) * 111_320;
  return Math.hypot(dx, dy);
}
let anim = 0;

let landed = false;

/**
 * The whole dive as one move, from wherever the map's camera is down to eye level (what the research
 * says: one continuous motion, never stopping in between; height falling at a steady rate, as a
 * ratio; any turning done high up; levelling out only at the end, after the drop). One eased
 * progress drives everything, so speeds hand over smoothly instead of stop-and-go.
 */
interface Path { at(s: number): Pose }
function swoopFrom(start: Pose): Path {
  // lands facing whichever way the map faces (no turning on the way down); ?face=start for the
  // place's starting view instead
  const fb = params.get('face') === 'start' ? finalBearing() : start.bearing;
  const d0 = distanceTo(start);
  // the camera's direction as seen from the place, unwrapped so it turns the short way
  const from = d0 > 5 ? Math.atan2((start.lng - CENTER[0]) * Math.cos(CENTER[1] * Math.PI / 180), start.lat - CENTER[1]) * 180 / Math.PI : fb + 180 + SWING;
  let to = fb + 180;
  while (to - from > 180) to -= 360;
  while (to - from < -180) to += 360;
  const lnA = Math.log(start.alt), lnB = Math.log(EYE);
  return {
    at(s) {
      // straight down onto the spot, looking down, at a steady rate (height as a ratio); tilting up to
      // the starting view only at the very end
      const alt = Math.exp(mix(lnA, lnB, s));
      const r = d0 * (1 - ease(Math.min(1, s / 0.25))); // only if the map wasn't over it: centred first
      const [lng, lat] = offset(from, r);
      const tilt = smoothstep(TILT_AT, 1, s);
      // turned (gently, while high) to face the starting view, so the tilt up lands on it
      return { lng, lat, alt, bearing: mix(start.bearing, unwrap(fb, start.bearing), ease(Math.min(1, s / 0.6))), pitch: 90 * tilt };
    },
  };
}
const TILT_AT = Number(params.get('tilt') ?? 0.6);
/** this angle, turned by whole turns to be nearest `near` (so it never spins the long way) */
const unwrap = (a: number, near: number) => a + Math.round((near - a) / 360) * 360;
function currentPose(): Pose {
  const t = (map as unknown as { transform: { getCameraLngLat(): maplibregl.LngLat; getCameraAltitude(): number } }).transform;
  const c = t.getCameraLngLat();
  return { lng: c.lng, lat: c.lat, alt: t.getCameraAltitude(), bearing: map.getBearing(), pitch: map.getPitch() };
}
const DIVE_MS = Number(params.get('ms') ?? 3800);
let path: Path | null = null;
function run(path: Path, from: number, to: number, ms: number, done?: () => void): void {
  cancelAnimationFrame(anim);
  const t0 = performance.now();
  const step = (now: number) => {
    const t = Math.min(1, (now - t0) / ms);
    const at = mix(from, to, ease(t));
    state.ends = smoothstep(0, 0.25, at); // the 3D comes and goes with the move, never switched off in one frame
    place3(path.at(at));
    if (t < 1) anim = requestAnimationFrame(step); else done?.();
  };
  anim = requestAnimationFrame(step);
}
function dive(): void {
  landed = false;
  path = swoopFrom(currentPose());
  // where it landed (its heading as the dive left it: ground() says 280° where the dive ended at -80°,
  // and backing out turned the long way between them, a full circle)
  run(path, 0, 1, DIVE_MS, () => { landed = true; look = path!.at(1); });
}
function back(): void {
  landed = false;
  // straight up from wherever you're looking: the same heading all the way (no turning back to how
  // you landed), tilting down to the map as it rises, to the height the dive started from
  const here = look ?? path?.at(1) ?? ground();
  const top = path?.at(0) ?? { ...ground(), alt: 1200, pitch: 0 };
  const up = swoopFrom({ lng: top.lng, lat: top.lat, alt: top.alt, bearing: here.bearing, pitch: 0 });
  // where you were looking (it can be up or down after dragging) eases into the path's own tilt
  const fromHere: Path = { at: (s) => { const q = up.at(s), k = smoothstep(0.75, 1, s); return { ...q, pitch: mix(q.pitch, here.pitch, k) }; } };
  run(fromHere, 1, 0, DIVE_MS * 0.85);
}

// landed: drag to look around from where the photo was taken
let look: Pose | null = null, dragFrom: { x: number; y: number; b: number; p: number } | null = null;
map.getCanvas().addEventListener('pointerdown', e => { if (landed && look) dragFrom = { x: e.clientX, y: e.clientY, b: look.bearing, p: look.pitch }; });
addEventListener('pointerup', () => { dragFrom = null; });
addEventListener('pointermove', e => {
  if (!dragFrom || !look) return;
  const degPerPx = 60 / innerHeight;
  look = { ...look, bearing: dragFrom.b - (e.clientX - dragFrom.x) * degPerPx, pitch: Math.min(175, Math.max(5, dragFrom.p - (e.clientY - dragFrom.y) * degPerPx)) };
  place3(look);
});
map.dragPan.disable(); map.dragRotate.disable(); map.scrollZoom.disable();

function info(): void {
  const alt = (map as unknown as { transform: { getCameraAltitude(): number } }).transform.getCameraAltitude();
  document.getElementById('info')!.textContent = `${POINTS ? 'splats' : 'mesh'} · heading ${heading.toFixed(0)}° ([ ]) · camera ${alt.toFixed(1)} m`;
}
addEventListener('keydown', e => {
  if (e.key !== '[' && e.key !== ']') return;
  heading = (heading + (e.key === ']' ? 2 : -2) + 360) % 360;
  localStorage.setItem(`dive-heading-${ID}`, String(heading));
  info(); map.triggerRepaint();
});
document.getElementById('dive')!.onclick = dive;
document.getElementById('out')!.onclick = back;
(window as unknown as { __dive: unknown }).__dive = { dive, back, place3, above, ground, state, clearance, colours: () => ({ photoGround, satGround }), swoop: () => swoopFrom(currentPose()), setHeading: (h: number) => { heading = h; map.triggerRepaint(); } };

/** the city's buildings in 3D for the flight (OpenStreetMap heights), gone by the time the photo takes over */
function addBuildings(): void {
  if (params.get('buildings') !== 'on') return;
  map.addSource('ofm', { type: 'vector', url: 'https://tiles.openfreemap.org/planet' });
  map.addLayer({
    id: 'buildings', type: 'fill-extrusion', source: 'ofm', 'source-layer': 'building', minzoom: 14,
    paint: {
      'fill-extrusion-color': ['interpolate', ['linear'], ['coalesce', ['get', 'render_height'], 10], 0, '#c9b49a', 30, '#e2d3bd'],
      'fill-extrusion-height': ['coalesce', ['get', 'render_height'], 10],
      'fill-extrusion-base': ['coalesce', ['get', 'render_min_height'], 0],
      'fill-extrusion-opacity': 1,
      'fill-extrusion-vertical-gradient': true,
    },
  });
}
let buildingsOpacity = 1;
function fadeBuildings(alt: number): void {
  const o = Math.round(smoothstep(30, 90, alt) * 50) / 50;
  if (o === buildingsOpacity || !map.getLayer('buildings')) return;
  buildingsOpacity = o;
  map.setPaintProperty('buildings', 'fill-extrusion-opacity', o);
}

void buildShell().then(shell => {
  const add = () => { addBuildings(); map.addLayer(shellLayer(shell)); info(); };
  if (map.isStyleLoaded()) add(); else map.once('load', add);
});
