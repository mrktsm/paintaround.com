/**
 * The paint relief (deep/relief: computeRelief) on the GPU: the same filters as shader passes over
 * the photo, well under a second even on a phone, where the same arithmetic in JavaScript takes
 * seconds (8 million pixels, a dozen passes). Read back once, so the live stroke and the baked one
 * keep sampling the very same bytes. Null where the GPU can't do it (no float render targets): the
 * worker does it then.
 */
import { SUBSTRATE, type Material, type Relief } from './relief';

const VS = `#version 300 es
in vec2 a_pos;
void main() { gl_Position = vec4(a_pos, 0.0, 1.0); }`;

// every pass reads texel (x, y) of its inputs at its own pixel: row 0 is the photo's top row
const HEAD = `#version 300 es
precision highp float;
precision highp int;
uniform ivec2 u_size;
out vec4 o;
ivec2 px() { return ivec2(gl_FragCoord.xy); }
`;

// The photo's brightness; divided by the surface's own colour (albedo.jpg) where the place has it, so
// what's left is light and shade: a groove is dark because it's in shadow, and a line drawn or painted
// on the wall (graffiti) isn't one (Dec 2026: crayon skipped along graffiti, redrawing it flat).
const LUM = HEAD + `
uniform sampler2D u_photo, u_albedo;
uniform int u_hasAlbedo;
float lin(float c) { return c <= 0.04045 ? c / 12.92 : pow((c + 0.055) / 1.055, 2.4); }
float lum(vec3 c) { return 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b); }
void main() {
  float l = log(max(1e-3, lum(texelFetch(u_photo, px(), 0).rgb)));
  if (u_hasAlbedo == 1) l -= log(max(0.02, lum(texture(u_albedo, (vec2(px()) + 0.5) / vec2(u_size)).rgb)));
  o = vec4(l, 0.0, 0.0, 1.0);
}`;

// max or min over 7 neighbours; along rows it wraps around (a 360 panorama), along columns it clamps
const EXTREME = HEAD + `
uniform sampler2D u_src;
uniform int u_rows, u_max;
void main() {
  ivec2 p = px();
  float m = texelFetch(u_src, p, 0).r;
  for (int k = -3; k <= 3; k++) {
    ivec2 q = u_rows == 1 ? ivec2((p.x + k + u_size.x) % u_size.x, p.y) : ivec2(p.x, clamp(p.y + k, 0, u_size.y - 1));
    float v = texelFetch(u_src, q, 0).r;
    m = u_max == 1 ? max(m, v) : min(m, v);
  }
  o = vec4(m, 0.0, 0.0, 1.0);
}`;

// three 3-tap box passes in one: weights 1 3 6 7 6 3 1 / 27 (rows wrap, columns clamp, as each box did)
const BLUR = HEAD + `
uniform sampler2D u_src;
uniform int u_rows;
const float W[7] = float[](1.0, 3.0, 6.0, 7.0, 6.0, 3.0, 1.0);
void main() {
  ivec2 p = px();
  float acc = 0.0;
  for (int k = -3; k <= 3; k++) {
    ivec2 q = u_rows == 1 ? ivec2((p.x + k + u_size.x) % u_size.x, p.y) : ivec2(p.x, clamp(p.y + k, 0, u_size.y - 1));
    acc += W[k + 3] * texelFetch(u_src, q, 0).r;
  }
  o = vec4(acc / 27.0, 0.0, 0.0, 1.0);
}`;

// A real groove is the wall's own colour, only darker, on a surface whose own colour is even; a drawn line
// (graffiti's outlines, which the soft half-size albedo map can't divide out) changes the colour or sits
// on an edge of the surface colour. There, dark lines and grain aren't relief.
const COMBINE = HEAD + `
uniform sampler2D u_lum, u_closed, u_blur, u_mat, u_photo, u_albedo;
uniform int u_hasMat, u_hasAlbedo;
uniform ivec2 u_matSize;
uniform vec4 u_sub[${SUBSTRATE.length}]; // porous, stick, patchy, mirror
void main() {
  ivec2 p = px();
  int s = 0;
  float reflection = 0.0;
  if (u_hasMat == 1) {
    vec4 m = texelFetch(u_mat, ivec2(min(u_matSize.x - 1, p.x * u_matSize.x / u_size.x), min(u_matSize.y - 1, p.y * u_matSize.y / u_size.y)), 0);
    s = int(m.g * 255.0 + 0.5);
    if (s >= ${SUBSTRATE.length}) s = 0;
    reflection = m.r;
  }
  vec4 sub = u_sub[s];
  float L = texelFetch(u_lum, p, 0).r;
  float drawn = 0.0;
  if (u_hasAlbedo == 1) {
    vec2 uv = (vec2(p) + 0.5) / vec2(u_size), d = 3.0 / vec2(u_size);
    vec3 c = texelFetch(u_photo, p, 0).rgb + 0.03, a = texture(u_albedo, uv).rgb + 0.03;
    drawn = smoothstep(0.04, 0.1, length(c / (c.r + c.g + c.b) - a / (a.r + a.g + a.b)));
    // the surface colour's own edges: a plain wall's albedo is smooth (its grooves' shadows are light,
    // not colour); a drawing's is not
    float e = 0.0, la = log(dot(a, vec3(0.3, 0.59, 0.11)));
    for (int k = 0; k < 8; k++) {
      vec2 o = vec2(cos(float(k) * 0.785), sin(float(k) * 0.785)) * d;
      e = max(e, abs(log(dot(texture(u_albedo, uv + o).rgb + 0.03, vec3(0.3, 0.59, 0.11))) - la));
    }
    drawn = max(drawn, smoothstep(0.05, 0.15, e));
  }
  float groove = (1.0 - drawn) * clamp((texelFetch(u_closed, p, 0).r - L) / ${(0.6).toFixed(3)} * sub.x, 0.0, 1.0);
  float grain = (1.0 - drawn) * clamp((L - texelFetch(u_blur, p, 0).r) / ${(0.15).toFixed(3)}, -1.0, 1.0);
  float smooth_ = min(1.0, sub.x);
  float leaf = clamp((grain + 0.25) / 0.3, 0.0, 1.0);
  float stick = sub.y * (1.0 - sub.z * (1.0 - leaf));
  o = vec4(groove, (128.0 + (smooth_ * grain + (1.0 - smooth_)) * 127.0) / 255.0, reflection * sub.w, stick);
}`;

// People's edges, snapped to the photo: a guided filter (He et al. 2010) of the stick mask with the
// photo's brightness as the guide, the same as relief.ts snapToPhoto does on the CPU.
const GF_R = 6, GF_EPS = 0.002;
const GF_PACK = HEAD + `
uniform sampler2D u_lum, u_out;
void main() {
  ivec2 p = px();
  float I = texelFetch(u_lum, p, 0).r / 4.0, P = texelFetch(u_out, p, 0).a;
  o = vec4(I, P, I * I, I * P);
}`;
const GF_BOX = HEAD + `
uniform sampler2D u_src;
uniform int u_rows;
void main() {
  ivec2 p = px();
  vec4 acc = vec4(0.0);
  for (int k = -${GF_R}; k <= ${GF_R}; k++) {
    ivec2 q = u_rows == 1 ? ivec2((p.x + k + u_size.x) % u_size.x, p.y) : ivec2(p.x, clamp(p.y + k, 0, u_size.y - 1));
    acc += texelFetch(u_src, q, 0);
  }
  o = acc / ${(2 * GF_R + 1).toFixed(1)};
}`;
const GF_AB = HEAD + `
uniform sampler2D u_mean;
void main() {
  vec4 m = texelFetch(u_mean, px(), 0); // mean I, P, II, IP
  float a = (m.w - m.x * m.y) / (m.z - m.x * m.x + ${GF_EPS.toFixed(4)});
  o = vec4(a, m.y - a * m.x, 0.0, 0.0);
}`;
const GF_FINAL = HEAD + `
uniform sampler2D u_lum, u_out, u_ab, u_mat;
uniform ivec2 u_matSize;
uniform int u_person;
void main() {
  ivec2 p = px();
  vec4 base = texelFetch(u_out, p, 0);
  // only near people (within a few px, in the half-size material map): elsewhere as it was
  ivec2 m = ivec2(p.x * u_matSize.x / u_size.x, p.y * u_matSize.y / u_size.y);
  bool near = false;
  for (int dy = -3; dy <= 3; dy++) for (int dx = -3; dx <= 3; dx++) {
    ivec2 q = ivec2((m.x + dx + u_matSize.x) % u_matSize.x, clamp(m.y + dy, 0, u_matSize.y - 1));
    if (int(texelFetch(u_mat, q, 0).g * 255.0 + 0.5) == u_person) near = true;
  }
  if (near) {
    vec2 ab = texelFetch(u_ab, p, 0).rg;
    // sharpened back: the filter finds where the edge is, it shouldn't leave it see-through
    float f = clamp((ab.x * texelFetch(u_lum, p, 0).r / 4.0 + ab.y - 0.3) / 0.4, 0.0, 1.0);
    base.a = f * f * (3.0 - 2.0 * f);
  }
  o = base;
}`;

// The surface map's own pattern (stains, joints, colour patches), apart from its light: log of the
// map against an edge-preserving smoothing of it (a guided filter guided by itself), which keeps the
// sharp edge of a shadow as light and takes the fine pattern out. Opaque paint hides the pattern.
const DT_R = 8, DT_EPS = 1000; // a plain blur: an edge-keeping one kept windows and carvings as light
const DT_LOG = HEAD + `
uniform sampler2D u_surface;
void main() {
  vec3 c = texelFetch(u_surface, px(), 0).rgb;
  float I = log(max(1e-3, (c.r + c.g + c.b) / 3.0));
  o = vec4(I, I * I, 0.0, 0.0);
}`;
const DT_BOX = HEAD + `
uniform sampler2D u_src;
uniform int u_rows;
void main() {
  ivec2 p = px();
  vec4 acc = vec4(0.0);
  for (int k = -${DT_R}; k <= ${DT_R}; k++) {
    ivec2 q = u_rows == 1 ? ivec2((p.x + k + u_size.x) % u_size.x, p.y) : ivec2(p.x, clamp(p.y + k, 0, u_size.y - 1));
    acc += texelFetch(u_src, q, 0);
  }
  o = acc / ${(2 * DT_R + 1).toFixed(1)};
}`;
const DT_AB = HEAD + `
uniform sampler2D u_mean;
void main() {
  vec4 m = texelFetch(u_mean, px(), 0); // mean I, II
  float v = max(0.0, m.y - m.x * m.x), a = v / (v + ${DT_EPS.toFixed(1)});
  o = vec4(a, m.x * (1.0 - a), 0.0, 0.0);
}`;
const DT_OUT = HEAD + `
uniform sampler2D u_log, u_ab;
void main() {
  ivec2 p = px();
  float I = texelFetch(u_log, p, 0).r;
  vec2 ab = texelFetch(u_ab, p, 0).rg;
  // log units, +-2 in 8 bits (as opaque.png)
  o = vec4(clamp(0.5 + (I - (ab.x * I + ab.y)) * 0.25, 0.0, 1.0), 0.0, 0.0, 1.0);
}`;

export async function computeReliefGpu(photo: TexImageSource, w: number, h: number, mat: Material | null, surface: { w: number; h: number; rgb: Float32Array } | null = null, albedo: TexImageSource | null = null): Promise<Relief | null> {
  const canvas = typeof document === 'undefined' ? new OffscreenCanvas(1, 1) : Object.assign(document.createElement('canvas'), { width: 1, height: 1 });
  const gl = canvas.getContext('webgl2', { antialias: false, depth: false, premultipliedAlpha: false }) as WebGL2RenderingContext | null;
  if (!gl) return null;
  try {
    if (!gl.getExtension('EXT_color_buffer_float') || gl.getParameter(gl.MAX_TEXTURE_SIZE) < Math.max(w, h)) return null;
    const program = (fs: string) => {
      const p = gl.createProgram()!;
      for (const [type, src] of [[gl.VERTEX_SHADER, VS], [gl.FRAGMENT_SHADER, fs]] as const) {
        const sh = gl.createShader(type)!;
        gl.shaderSource(sh, src); gl.compileShader(sh);
        if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(sh) ?? 'shader');
        gl.attachShader(p, sh);
      }
      gl.bindAttribLocation(p, 0, 'a_pos');
      gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) ?? 'link');
      return p;
    };
    const quad = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    const texture = (fmt: number, iw: number, ih: number, data?: TexImageSource | null) => {
      const t = gl.createTexture()!;
      gl.bindTexture(gl.TEXTURE_2D, t);
      for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.NEAREST], [gl.TEXTURE_MAG_FILTER, gl.NEAREST], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
      if (fmt === gl.R32F || fmt === gl.RGBA32F) gl.texStorage2D(gl.TEXTURE_2D, 1, fmt, iw, ih);
      else if (data) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, data);
      else gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, iw, ih);
      return t;
    };
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.BROWSER_DEFAULT_WEBGL);
    const photoTex = texture(gl.RGBA8, w, h, photo);
    let matTex: WebGLTexture | null = null;
    if (mat) {
      // data, not a picture: its bytes as they are
      matTex = gl.createTexture()!;
      gl.bindTexture(gl.TEXTURE_2D, matTex);
      for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.NEAREST], [gl.TEXTURE_MAG_FILTER, gl.NEAREST], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, mat.w, mat.h, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(mat.px.buffer, mat.px.byteOffset, mat.px.byteLength));
    }
    const lum = texture(gl.R32F, w, h), a = texture(gl.R32F, w, h), b = texture(gl.R32F, w, h), blur = texture(gl.R32F, w, h);
    const out = texture(gl.RGBA8, w, h);
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.viewport(0, 0, w, h);
    let [vw, vh] = [w, h];
    const run = (p: WebGLProgram, target: WebGLTexture, inputs: Record<string, WebGLTexture | null>, ints: Record<string, number> = {}) => {
      gl.useProgram(p);
      gl.viewport(0, 0, vw, vh);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, target, 0);
      let unit = 0;
      for (const [name, t] of Object.entries(inputs)) {
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(gl.TEXTURE_2D, t);
        gl.uniform1i(gl.getUniformLocation(p, name), unit++);
      }
      gl.uniform2i(gl.getUniformLocation(p, 'u_size'), vw, vh);
      for (const [name, v] of Object.entries(ints)) gl.uniform1i(gl.getUniformLocation(p, name), v);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    };
    let albedoTex: WebGLTexture | null = null;
    if (albedo) {
      albedoTex = gl.createTexture()!;
      gl.bindTexture(gl.TEXTURE_2D, albedoTex);
      for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.REPEAT], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, albedo);
    }
    run(program(LUM), lum, { u_photo: photoTex, u_albedo: albedoTex }, { u_hasAlbedo: albedo ? 1 : 0 });
    const extreme = program(EXTREME);
    run(extreme, a, { u_src: lum }, { u_rows: 1, u_max: 1 });
    run(extreme, b, { u_src: a }, { u_rows: 0, u_max: 1 });
    run(extreme, a, { u_src: b }, { u_rows: 1, u_max: 0 });
    run(extreme, b, { u_src: a }, { u_rows: 0, u_max: 0 }); // b: closed
    const blurP = program(BLUR);
    run(blurP, a, { u_src: lum }, { u_rows: 1 });
    run(blurP, blur, { u_src: a }, { u_rows: 0 });
    const combine = program(COMBINE);
    gl.useProgram(combine);
    gl.uniform4fv(gl.getUniformLocation(combine, 'u_sub'), SUBSTRATE.flatMap((t) => [t.porous, t.stick, t.patchy, t.mirror]));
    gl.uniform2i(gl.getUniformLocation(combine, 'u_matSize'), mat?.w ?? 1, mat?.h ?? 1);
    run(combine, out, { u_lum: lum, u_closed: b, u_blur: blur, u_mat: matTex, u_photo: photoTex, u_albedo: albedoTex }, { u_hasMat: mat ? 1 : 0, u_hasAlbedo: albedo ? 1 : 0 });
    // done with these: let them go before the people's float buffers (on a phone the peak is what counts)
    for (const t of [a, b, blur, photoTex, albedoTex]) if (t) gl.deleteTexture(t);
    // people: snap the mask's edges to the photo
    const personClass = SUBSTRATE.findIndex((t) => t.stick < 1);
    let result = out;
    if (mat && personClass >= 0 && hasClass(mat, personClass)) {
      const g1 = texture(gl.RGBA32F, w, h), g2 = texture(gl.RGBA32F, w, h), out2 = texture(gl.RGBA8, w, h);
      const box = program(GF_BOX);
      run(program(GF_PACK), g1, { u_lum: lum, u_out: out });
      run(box, g2, { u_src: g1 }, { u_rows: 1 });
      run(box, g1, { u_src: g2 }, { u_rows: 0 });
      run(program(GF_AB), g2, { u_mean: g1 });
      run(box, g1, { u_src: g2 }, { u_rows: 1 });
      run(box, g2, { u_src: g1 }, { u_rows: 0 });
      const fin = program(GF_FINAL);
      gl.useProgram(fin);
      gl.uniform2i(gl.getUniformLocation(fin, 'u_matSize'), mat.w, mat.h);
      run(fin, out2, { u_lum: lum, u_out: out, u_ab: g2, u_mat: matTex }, { u_person: personClass });
      result = out2;
    }
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, result, 0);
    // read back without stalling the page: into a buffer, collected once the GPU is done
    const data = new Uint8Array(w * h * 4);
    const pbo = gl.createBuffer();
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pbo);
    gl.bufferData(gl.PIXEL_PACK_BUFFER, data.byteLength, gl.STREAM_READ);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, 0);
    // the surface map's pattern (see DT_LOG), at its own size
    let detail: Relief['detail'] = undefined, dpbo: WebGLBuffer | null = null;
    if (surface) {
      [vw, vh] = [surface.w, surface.h];
      const src = gl.createTexture()!;
      gl.bindTexture(gl.TEXTURE_2D, src);
      for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.NEAREST], [gl.TEXTURE_MAG_FILTER, gl.NEAREST]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB32F, vw, vh, 0, gl.RGB, gl.FLOAT, surface.rgb);
      const lg = texture(gl.RGBA32F, vw, vh), t1 = texture(gl.RGBA32F, vw, vh), t2 = texture(gl.RGBA32F, vw, vh), dout = texture(gl.RGBA8, vw, vh);
      const box = program(DT_BOX);
      run(program(DT_LOG), lg, { u_surface: src });
      run(box, t1, { u_src: lg }, { u_rows: 1 });
      run(box, t2, { u_src: t1 }, { u_rows: 0 });
      run(program(DT_AB), t1, { u_mean: t2 });
      run(box, t2, { u_src: t1 }, { u_rows: 1 });
      run(box, t1, { u_src: t2 }, { u_rows: 0 });
      run(program(DT_OUT), dout, { u_log: lg, u_ab: t1 });
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, dout, 0);
      detail = { w: vw, h: vh, data: new Uint8Array(vw * vh) };
      dpbo = gl.createBuffer();
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, dpbo);
      gl.bufferData(gl.PIXEL_PACK_BUFFER, vw * vh * 4, gl.STREAM_READ);
      gl.readPixels(0, 0, vw, vh, gl.RGBA, gl.UNSIGNED_BYTE, 0);
    }
    const fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0)!;
    gl.flush();
    for (let i = 0; i < 600; i++) {
      const state = gl.clientWaitSync(fence, 0, 0);
      if (state === gl.ALREADY_SIGNALED || state === gl.CONDITION_SATISFIED) break;
      if (state === gl.WAIT_FAILED) throw new Error('GPU wait failed');
      await new Promise((r) => setTimeout(r, 8));
    }
    gl.deleteSync(fence);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pbo);
    gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, data);
    if (detail && dpbo) {
      const rgba = new Uint8Array(detail.w * detail.h * 4);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, dpbo);
      gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, rgba);
      for (let i = 0; i < detail.data.length; i++) detail.data[i] = rgba[i * 4];
    }
    return { w, h, data, detail };
  } catch (e) {
    console.warn('[deep] paint relief on the GPU failed; working it out on the CPU', e);
    return null;
  } finally {
    gl.getExtension('WEBGL_lose_context')?.loseContext();
  }
}

function hasClass(mat: Material, c: number): boolean {
  for (let q = 1; q < mat.px.length; q += 4) if (mat.px[q] === c) return true;
  return false;
}
