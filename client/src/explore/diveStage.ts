/**
 * Where dives are drawn (dive.ts): a layer of the map's own, on top, there from the start with its shaders
 * compiled. Added as a dive set off, it had the map go through its whole style again and the page wait for
 * the shaders, in the dive's first frames.
 */
import type { CustomLayerInterface, CustomRenderMethodInput, Map } from 'maplibre-gl';
import { EYE, SKY_M } from './diveShell';

/** The shell's points: where, where on the photo, how squarely the photo saw them. */
const ATTRIBUTES = ['a_pos', 'a_uv', 'a_seen'];
const SHELL_VS = `#version 300 es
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
const SHELL_FS = `#version 300 es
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
/** draws a paint tile into the photo (divePhoto.ts) */
const TILE_VS = `#version 300 es
in vec2 a_pos; uniform vec4 u_rect; out vec2 v_uv;
void main() { v_uv = a_pos; gl_Position = vec4((u_rect.xy + a_pos * u_rect.zw) * 2.0 - 1.0, 0.0, 1.0); }`;
const TILE_FS = `#version 300 es
precision highp float;
in vec2 v_uv; uniform sampler2D u_tile; out vec4 color;
void main() { color = texture(u_tile, v_uv); }`;

/** What's drawn there: a dive, from its start until you're back up on the map. */
export interface DiveView {
  /** before the map draws a frame */
  before(g: WebGL2RenderingContext): void;
  /** on top of the map's frame; `matrix`: mercator to the screen */
  draw(g: WebGL2RenderingContext, matrix: ArrayLike<number>): void;
  end(g: WebGL2RenderingContext): void;
}

/** A program and where its uniforms are. Compiled by the driver in its own time; asking anything of it waits. */
class Shaders {
  readonly program: WebGLProgram;
  private readonly g: WebGL2RenderingContext;
  private readonly found: Record<string, WebGLUniformLocation | null> = {};
  readonly at: Record<string, WebGLUniformLocation | null>;
  constructor(g: WebGL2RenderingContext, vertex: string, fragment: string, attributes: string[]) {
    this.g = g;
    this.program = g.createProgram()!;
    for (const [type, source] of [[g.VERTEX_SHADER, vertex], [g.FRAGMENT_SHADER, fragment]] as const) {
      const s = g.createShader(type)!;
      g.shaderSource(s, source); g.compileShader(s); g.attachShader(this.program, s);
    }
    attributes.forEach((name, k) => g.bindAttribLocation(this.program, k, name));
    g.linkProgram(this.program);
    this.at = new Proxy(this.found, { get: (found, name: string) => (name in found ? found[name] : (found[name] = this.g.getUniformLocation(this.program, name))) });
  }
}

const LAYER = 'dive-shell';

export class DiveStage implements CustomLayerInterface {
  readonly id = LAYER;
  readonly type = 'custom';
  readonly renderingMode = '3d';
  shell!: Shaders;
  painter!: Shaders;
  private g!: WebGL2RenderingContext;
  private view: DiveView | null = null;

  onAdd(_map: Map, gl: WebGLRenderingContext | WebGL2RenderingContext): void {
    this.g = gl as WebGL2RenderingContext;
    this.shell = new Shaders(this.g, SHELL_VS, SHELL_FS, ATTRIBUTES);
    this.painter = new Shaders(this.g, TILE_VS, TILE_FS, ['a_pos']);
  }
  onRemove(): void {
    this.show(null);
    for (const { program } of [this.shell, this.painter]) this.g.deleteProgram(program);
  }
  show(view: DiveView | null): void {
    this.view?.end(this.g);
    this.view = view;
  }
  prerender(): void { this.view?.before(this.g); }
  render(_gl: WebGLRenderingContext | WebGL2RenderingContext, input: CustomRenderMethodInput): void { this.view?.draw(this.g, input.defaultProjectionData.mainMatrix); }
}

const stages = new WeakMap<Map, DiveStage>();
/** The map's stage, on top of everything on it. (Added again where a new style, or a lost WebGL context, took it away.) */
export function diveStage(map: Map): DiveStage {
  let stage = stages.get(map);
  if (!stage || !map.getLayer(LAYER)) {
    stages.set(map, stage = new DiveStage());
    map.addLayer(stage);
  } else if (map.getLayersOrder().at(-1) !== LAYER) map.moveLayer(LAYER);
  return stage;
}
