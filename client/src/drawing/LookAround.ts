/**
 * Experiment (?parallax=1, remembered; ?parallax=0 off): turning shifts your eye a little, as turning
 * your head does (your eyes are in front of its pivot), so near things slide against far ones. A 360
 * photo turned in place has none of that: everything slides together, the photo and its paint alike,
 * and it all reads as a picture in front of you.
 *
 * While you turn, the place is drawn from the shifted eye on its 3D (the shell dives use: the photo,
 * with the paint layer on it, pushed out by its depth) over the viewer; when you stop, the eye eases
 * back to where the photo was taken and the viewer (and the live drawing) takes over again.
 *
 * The shift: R x (where you look - where you looked a moment ago, smoothed), so it's there only while
 * turning, in the direction you turn, and grows with how fast.
 */
import { PANORAMA_BY_ID } from '../pool/catalog';
import { buildShell, EYE, loadImage, loadPaint, withPaint, type Shell } from '../explore/dive';
import { drawingsVersion } from '../pool/drawnPreviews';

const KEY = 'paintaround-parallax';
const flag = typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('parallax');
if (flag !== null) { try { if (flag === '0') localStorage.removeItem(KEY); else localStorage.setItem(KEY, flag); } catch { /* private mode */ } }
/** the pivot behind the eye, metres; the flag's number scales it (1: as set here) */
export const PARALLAX = (() => { try { const v = Number(localStorage.getItem(KEY)); return Number.isFinite(v) && v > 0 ? v : 0; } catch { return 0; } })();
const PIVOT = 0.9 * PARALLAX;
/** how long the look lags (s): the shift is about PIVOT x turn rate x this */
const LAG = 0.28;
const MAX_SHIFT = 0.45;
/** below this shift (m) the viewer is shown instead */
const SHOWN = 0.004;

const VS = `#version 300 es
in vec3 a_pos; in vec2 a_uv;
uniform mat4 u_mvp; uniform float u_round;
out vec2 v_uv;
void main() {
  // nearly at the photo's spot: a plain sphere, as the viewer draws the photo (no seams at handover)
  vec3 eye = vec3(0.0, 0.0, ${EYE}), ray = a_pos - eye;
  gl_Position = u_mvp * vec4(eye + mix(ray, normalize(ray) * 30.0, u_round), 1.0);
  if (length(ray) > 1000.0) gl_Position.z = 0.9999 * gl_Position.w; // the sky, at the back
  v_uv = a_uv;
}`;
const FS = `#version 300 es
precision highp float;
in vec2 v_uv; uniform sampler2D u_photo; out vec4 color;
void main() { color = vec4(texture(u_photo, v_uv).rgb, 1.0); }`;

type V3 = [number, number, number];
const norm = (a: V3): V3 => { const l = Math.hypot(...a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
/** a point of the photo (basic coordinates) -> direction, in the shell's frame (z up) */
const dir = (u: number, v: number): V3 => {
  const lon = u * 2 * Math.PI - Math.PI, lat = Math.PI / 2 - v * Math.PI, c = Math.cos(lat);
  return [c * Math.sin(lon), c * Math.cos(lon), Math.sin(lat)];
};

export class LookAround {
  private readonly canvas: HTMLCanvasElement;
  private readonly gl: WebGL2RenderingContext;
  private prog!: WebGLProgram;
  private id: string | null = null;
  private ready: { count: number; tex: WebGLTexture; vao: WebGLVertexArrayObject; version: unknown } | null = null;
  private smooth: V3 | null = null;
  private lastT = 0;
  private frame: number | null = null;
  private shown = false;

  /** `look`: the photo's points (basic coordinates) at the screen's middle and its top middle, as the
   * viewer last drew it. `onShown`: the 3D view took over (true) or handed back (false). */
  private readonly look: () => { mid: [number, number]; top: [number, number] } | null;
  private readonly onShown: (on: boolean) => void;

  constructor(container: HTMLElement, look: () => { mid: [number, number]; top: [number, number] } | null, onShown: (on: boolean) => void) {
    this.look = look;
    this.onShown = onShown;
    this.canvas = document.createElement('canvas');
    this.canvas.style.cssText = 'position:absolute;top:0;left:0;width:100%;height:100%;pointer-events:none;z-index:10;visibility:hidden';
    container.appendChild(this.canvas);
    const gl = this.canvas.getContext('webgl2', { antialias: true, alpha: false });
    if (!gl) throw new Error('no WebGL2');
    this.gl = gl;
    const sh = (type: number, src: string) => { const s = gl.createShader(type)!; gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) ?? ''); return s; };
    this.prog = gl.createProgram()!;
    gl.attachShader(this.prog, sh(gl.VERTEX_SHADER, VS)); gl.attachShader(this.prog, sh(gl.FRAGMENT_SHADER, FS));
    gl.bindAttribLocation(this.prog, 0, 'a_pos'); gl.bindAttribLocation(this.prog, 1, 'a_uv');
    gl.linkProgram(this.prog);
  }

  setImageId(id: string): void {
    this.id = id;
    this.ready = null;
    this.smooth = null;
    this.hide();
    if (!PARALLAX) return;
    void this.load(id).catch((e) => console.info(`[parallax] ${id}: no 3D (${e instanceof Error ? e.message : e})`));
  }

  private async load(id: string): Promise<void> {
    const url = PANORAMA_BY_ID.get(id)?.imageUrl;
    if (!url) throw new Error('no photo');
    const version = drawingsVersion(id);
    const [shell, photo, paint] = await Promise.all([buildShell(id), loadImage(url), loadPaint(id)]);
    if (this.id !== id) return;
    this.ready = this.upload(shell, withPaint(photo, paint), photo, version);
    console.info(`[parallax] ${id}: ready`);
  }

  private upload(shell: Shell, src: TexImageSource, photo: HTMLImageElement, version: unknown) {
    const gl = this.gl;
    const vao = gl.createVertexArray()!;
    gl.bindVertexArray(vao);
    const buf = (data: Float32Array, loc: number, n: number) => {
      gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer()); gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, n, gl.FLOAT, false, 0, 0);
    };
    buf(shell.pos, 0, 3); buf(shell.uv, 1, 2);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer()); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, shell.index, gl.STATIC_DRAW);
    gl.bindVertexArray(null);
    // no bigger than the GPU takes
    const max = Math.min(gl.getParameter(gl.MAX_TEXTURE_SIZE) as number, 8192);
    const w0 = photo.naturalWidth, s = Math.min(1, max / w0);
    const c = document.createElement('canvas'); c.width = Math.round(w0 * s); c.height = Math.round(photo.naturalHeight * s);
    c.getContext('2d')!.drawImage(src as CanvasImageSource, 0, 0, c.width, c.height);
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, c);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return { count: shell.index.length, tex, vao, version };
  }

  /** The viewer drew a frame. */
  cameraMoved(): void {
    if (this.ready && this.frame === null) this.frame = requestAnimationFrame(this.tick);
  }

  /** Drawing started: the viewer's view, right now. */
  stop(): void {
    this.smooth = null;
    this.hide();
  }

  private readonly tick = (t: number): void => {
    this.frame = null;
    const r = this.ready, at = this.look();
    if (!r || !at) return;
    const f = dir(...at.mid);
    const dt = Math.min(0.1, this.lastT ? (t - this.lastT) / 1000 : 0.016);
    this.lastT = t;
    if (!this.smooth) this.smooth = f;
    const k = 1 - Math.exp(-dt / LAG);
    this.smooth = norm([this.smooth[0] + (f[0] - this.smooth[0]) * k, this.smooth[1] + (f[1] - this.smooth[1]) * k, this.smooth[2] + (f[2] - this.smooth[2]) * k]);
    let off: V3 = [(f[0] - this.smooth[0]) * PIVOT, (f[1] - this.smooth[1]) * PIVOT, (f[2] - this.smooth[2]) * PIVOT * 0.5];
    const len = Math.hypot(...off);
    if (len > MAX_SHIFT) off = [off[0] * MAX_SHIFT / len, off[1] * MAX_SHIFT / len, off[2] * MAX_SHIFT / len];
    if (len < SHOWN) { this.hide(); this.smooth = f; this.lastT = 0; return; }
    this.draw(f, dir(...at.top), off, len);
    this.frame = requestAnimationFrame(this.tick); // keep going while the shift eases back
  };

  private draw(f: V3, top: V3, off: V3, len: number): void {
    const gl = this.gl, c = this.canvas;
    const dpr = Math.min(2, devicePixelRatio || 1);
    const w = Math.round(c.clientWidth * dpr), h = Math.round(c.clientHeight * dpr);
    if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
    const right = norm(cross(f, [0, 0, 1])), up = cross(right, f);
    const half = Math.acos(Math.min(1, Math.max(-1, dot(f, top))));
    const ty = Math.tan(half), tx = ty * w / h, near = 0.05, far = 5000;
    const e: V3 = [off[0], off[1], EYE + off[2]];
    // view (rows right, up, -forward) then projection, column-major
    const V = [right[0], up[0], -f[0], 0, right[1], up[1], -f[1], 0, right[2], up[2], -f[2], 0, -dot(right, e), -dot(up, e), dot(f, e), 1];
    const P = [1 / tx, 0, 0, 0, 0, 1 / ty, 0, 0, 0, 0, -(far + near) / (far - near), -1, 0, 0, -2 * far * near / (far - near), 0];
    const M = new Float32Array(16);
    for (let col = 0; col < 4; col++) for (let row = 0; row < 4; row++) { let s = 0; for (let k = 0; k < 4; k++) s += P[k * 4 + row] * V[col * 4 + k]; M[col * 4 + row] = s; }
    gl.viewport(0, 0, w, h);
    gl.enable(gl.DEPTH_TEST);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.useProgram(this.prog);
    gl.uniformMatrix4fv(gl.getUniformLocation(this.prog, 'u_mvp'), false, M);
    gl.uniform1f(gl.getUniformLocation(this.prog, 'u_round'), 1 - Math.min(1, len / 0.03));
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.ready!.tex);
    gl.uniform1i(gl.getUniformLocation(this.prog, 'u_photo'), 0);
    gl.bindVertexArray(this.ready!.vao);
    gl.drawElements(gl.TRIANGLES, this.ready!.count, gl.UNSIGNED_INT, 0);
    gl.bindVertexArray(null);
    if (!this.shown) { this.shown = true; this.canvas.style.visibility = 'visible'; this.onShown(true); }
  }

  private hide(): void {
    if (!this.shown) return;
    this.shown = false;
    this.canvas.style.visibility = 'hidden';
    this.onShown(false);
    // new paint since it was loaded: next time it's on
    if (this.id && this.ready && drawingsVersion(this.id) !== this.ready.version) void this.load(this.id).catch(() => {});
  }

  dispose(): void {
    if (this.frame !== null) cancelAnimationFrame(this.frame);
    this.canvas.remove();
  }
}
