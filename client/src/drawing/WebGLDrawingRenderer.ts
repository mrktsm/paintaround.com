import { BODY_NEAR_M, BODY_R, EDGE_HI, EDGE_LO, EDGE_SIGMA, PAINT_FLOOR, PAINT_GRAIN, SHEEN_ALBEDO, SMOOTH_EDGE, PHOTO_SOFT, SOFT_FAR_M, SOFT_NEAR_M, SOFT_TAPS, type Relief, type ToolRelief, type LightMap } from '../deep/paintSurface';
import type { DecalLayer } from '../deep/decalTools';
import type { PreviewView } from '../pool/localPreview';
import { RECORD_CANVAS } from '../telemetry';
export interface LineSegment {
    x0: number;
    y0: number;
    x1: number;
    y1: number;
    width: number;
    r: number;
    g: number;
    b: number;
    alpha: number;
}

export interface Circle {
    x: number;
    y: number;
    radius: number;
    r: number;
    g: number;
    b: number;
    alpha: number;
}

export interface TexturedQuad {
    texture: WebGLTexture;
    srcX: number;
    srcY: number;
    srcW: number;
    srcH: number;
    dstX0: number;
    dstY0: number;
    dstX1: number;
    dstY1: number;
    dstX2: number;
    dstY2: number;
}

const LINE_VERTEX_SHADER = `#version 300 es
precision highp float;

in vec2 a_position;
in vec2 a_p0;
in vec2 a_p1;
in float a_width;
in vec4 a_color;

out vec2 v_localPos;
out float v_width;
out float v_halfLen;
out vec4 v_color;

uniform vec2 u_resolution;

void main() {
    vec2 dir = a_p1 - a_p0;
    float len = length(dir);
    vec2 unitDir = len > 0.0 ? dir / len : vec2(1.0, 0.0);
    vec2 unitNorm = vec2(-unitDir.y, unitDir.x);
    
    float halfWidth = a_width * 0.5;
    float halfLen = len * 0.5;
    
    vec2 center = (a_p0 + a_p1) * 0.5;
    vec2 localPos = a_position * vec2(halfLen + halfWidth, halfWidth);
    vec2 worldPos = center + localPos.x * unitDir + localPos.y * unitNorm;
    
    vec2 clipPos = (worldPos / u_resolution) * 2.0 - 1.0;
    clipPos.y = -clipPos.y;
    
    gl_Position = vec4(clipPos, 0.0, 1.0);
    v_localPos = localPos;
    v_width = a_width;
    v_halfLen = halfLen;
    v_color = a_color;
}
`;

const LINE_FRAGMENT_SHADER = `#version 300 es
precision highp float;

in vec2 v_localPos;
in float v_width;
in float v_halfLen;
in vec4 v_color;

out vec4 fragColor;

void main() {
    float halfWidth = v_width * 0.5;
    float x = abs(v_localPos.x);
    float y = abs(v_localPos.y);
    
    float dist;
    if (x <= v_halfLen) {
        dist = y;
    } else {
        float dx = x - v_halfLen;
        dist = sqrt(dx * dx + y * y);
    }
    
    float edge = halfWidth - 0.5;
    float alpha = 1.0 - smoothstep(edge, halfWidth, dist);
    
    if (alpha < 0.01) discard;
    fragColor = vec4(v_color.rgb, v_color.a * alpha);
}
`;

const CIRCLE_VERTEX_SHADER = `#version 300 es
precision highp float;

in vec2 a_position;
in vec2 a_center;
in float a_radius;
in vec4 a_color;

out vec2 v_localPos;
out float v_radius;
out vec4 v_color;

uniform vec2 u_resolution;

void main() {
    vec2 worldPos = a_center + a_position * a_radius;
    vec2 clipPos = (worldPos / u_resolution) * 2.0 - 1.0;
    clipPos.y = -clipPos.y;
    
    gl_Position = vec4(clipPos, 0.0, 1.0);
    v_localPos = a_position * a_radius;
    v_radius = a_radius;
    v_color = a_color;
}
`;

const CIRCLE_FRAGMENT_SHADER = `#version 300 es
precision highp float;

in vec2 v_localPos;
in float v_radius;
in vec4 v_color;

out vec4 fragColor;

void main() {
    float dist = length(v_localPos);
    float edge = v_radius - 0.5;
    float alpha = 1.0 - smoothstep(edge, v_radius, dist);
    
    if (alpha < 0.01) discard;
    fragColor = vec4(v_color.rgb, v_color.a * alpha);
}
`;

const TEXTURE_VERTEX_SHADER = `#version 300 es
precision highp float;

in vec2 a_position;
in vec2 a_texCoord;

out vec2 v_texCoord;

uniform vec2 u_resolution;

void main() {
    vec2 clipPos = (a_position / u_resolution) * 2.0 - 1.0;
    clipPos.y = -clipPos.y;
    gl_Position = vec4(clipPos, 0.0, 1.0);
    v_texCoord = a_texCoord;
}
`;

// GPU-projected texture vertex shader: basic coords → clip space on GPU
const GPU_PROJECTED_VERTEX_SHADER = `#version 300 es
precision highp float;

in vec2 a_basic;      // basic coords [0,1]x[0,1]
in vec2 a_texCoord;   // texture UV

out vec2 v_texCoord;

// Image geometry (from mapillary Transform)
uniform mat4 u_cameraToWorld;
uniform float u_focal;
uniform float u_imageWidth;
uniform float u_imageHeight;
uniform float u_ck1;
uniform float u_ck2;
uniform int u_orientation;
uniform int u_cameraType;   // 0=perspective, 1=spherical, 2=fisheye

// Camera matrices (from mapillary RenderCamera)
uniform mat4 u_projMatrix;
uniform mat4 u_viewMatrix;

const float PI = 3.14159265359;

void main() {
    // Step 1: Basic → SfM (apply EXIF orientation)
    vec2 rotated = a_basic;
    if (u_orientation == 3) {
        rotated = vec2(1.0 - a_basic.x, 1.0 - a_basic.y);
    } else if (u_orientation == 6) {
        rotated = vec2(a_basic.y, 1.0 - a_basic.x);
    } else if (u_orientation == 8) {
        rotated = vec2(1.0 - a_basic.y, a_basic.x);
    }

    float s = max(u_imageWidth, u_imageHeight);
    vec2 sfm = vec2(
        rotated.x * u_imageWidth / s - u_imageWidth / (s * 2.0),
        rotated.y * u_imageHeight / s - u_imageHeight / (s * 2.0)
    );

    // Step 2: SfM → bearing (3D unit direction)
    vec3 bearing;
    if (u_cameraType == 1) {
        // Spherical (equirectangular)
        float lng = sfm.x * 2.0 * PI;
        float lat = -sfm.y * 2.0 * PI;
        bearing = vec3(
            cos(lat) * sin(lng),
            -sin(lat),
            cos(lat) * cos(lng)
        );
    } else {
        // Perspective with radial distortion
        vec2 dxn = sfm / u_focal;
        float dr = length(dxn);
        float d = 1.0;
        for (int i = 0; i < 10; i++) {
            float r = dr / d;
            d = 1.0 + u_ck1 * r * r + u_ck2 * r * r * r * r;
        }
        bearing = normalize(vec3(dxn / d, 1.0));
    }

    // Step 3: Bearing → 3D world point
    vec4 worldPoint = u_cameraToWorld * vec4(200.0 * bearing, 1.0);

    // Step 4: 3D world → clip space
    gl_Position = u_projMatrix * u_viewMatrix * worldPoint;
    v_texCoord = a_texCoord;
}
`;

const TEXTURE_FRAGMENT_SHADER = `#version 300 es
precision highp float;

in vec2 v_texCoord;
out vec4 fragColor;

uniform sampler2D u_texture;
uniform float u_opacity;
uniform int u_highlight; // 0=normal, 1=white outline pass
uniform float u_hueShift; // 0.0 = no shift, otherwise 0..1 maps to 0..360 degrees

// RGB -> HSL conversion
vec3 rgb2hsl(vec3 c) {
    float maxC = max(c.r, max(c.g, c.b));
    float minC = min(c.r, min(c.g, c.b));
    float l = (maxC + minC) * 0.5;
    if (maxC == minC) return vec3(0.0, 0.0, l);
    float d = maxC - minC;
    float s = l > 0.5 ? d / (2.0 - maxC - minC) : d / (maxC + minC);
    float h;
    if (maxC == c.r) h = (c.g - c.b) / d + (c.g < c.b ? 6.0 : 0.0);
    else if (maxC == c.g) h = (c.b - c.r) / d + 2.0;
    else h = (c.r - c.g) / d + 4.0;
    h /= 6.0;
    return vec3(h, s, l);
}

float hue2rgb(float p, float q, float t) {
    if (t < 0.0) t += 1.0;
    if (t > 1.0) t -= 1.0;
    if (t < 1.0/6.0) return p + (q - p) * 6.0 * t;
    if (t < 1.0/2.0) return q;
    if (t < 2.0/3.0) return p + (q - p) * (2.0/3.0 - t) * 6.0;
    return p;
}

vec3 hsl2rgb(vec3 hsl) {
    if (hsl.y == 0.0) return vec3(hsl.z);
    float q = hsl.z < 0.5 ? hsl.z * (1.0 + hsl.y) : hsl.z + hsl.y - hsl.z * hsl.y;
    float p = 2.0 * hsl.z - q;
    return vec3(
        hue2rgb(p, q, hsl.x + 1.0/3.0),
        hue2rgb(p, q, hsl.x),
        hue2rgb(p, q, hsl.x - 1.0/3.0)
    );
}

void main() {
    vec4 color = texture(u_texture, v_texCoord);
    if (u_highlight == 1) {
        // Sample neighbors to create expanded white silhouette
        vec2 texelSize = 1.0 / vec2(textureSize(u_texture, 0));
        float spread = 4.0;
        vec2 ts = spread * texelSize;
        float a = color.a;
        a = max(a, texture(u_texture, v_texCoord + vec2(ts.x, 0.0)).a);
        a = max(a, texture(u_texture, v_texCoord - vec2(ts.x, 0.0)).a);
        a = max(a, texture(u_texture, v_texCoord + vec2(0.0, ts.y)).a);
        a = max(a, texture(u_texture, v_texCoord - vec2(0.0, ts.y)).a);
        a = max(a, texture(u_texture, v_texCoord + ts).a);
        a = max(a, texture(u_texture, v_texCoord - ts).a);
        a = max(a, texture(u_texture, v_texCoord + vec2(ts.x, -ts.y)).a);
        a = max(a, texture(u_texture, v_texCoord + vec2(-ts.x, ts.y)).a);
        // White with premultiplied alpha
        fragColor = vec4(a, a, a, a) * u_opacity;
    } else {
        // Apply hue replacement for rainbow textures
        if (u_hueShift > 0.0 && color.a > 0.01) {
            // Un-premultiply alpha for correct color manipulation
            vec3 rgb = color.rgb / color.a;
            vec3 hsl = rgb2hsl(rgb);
            hsl.x = u_hueShift; // Replace hue entirely so all rainbow strokes sync
            hsl.y = max(hsl.y, 0.85); // Ensure vivid saturation
            vec3 shifted = hsl2rgb(hsl);
            // Re-premultiply alpha
            fragColor = vec4(shifted * color.a, color.a) * u_opacity;
        } else {
            fragColor = color * u_opacity;
        }
    }
}
`;

/**
 * Deep (3D surface) stroke: for each panorama pixel covered, look up where it sits on the stroke's
 * unfolded surface sheet (geodesic unwrap texture), sample the tool's drawing there, and multiply in
 * the panorama's shadows/texture. Output is premultiplied alpha.
 */
const DEEP_FRAGMENT_SHADER = `#version 300 es
precision highp float;
precision highp sampler2D;

in vec2 v_texCoord;          // region-local [0,1]
out vec4 fragColor;

uniform sampler2D u_dem;     // RGBA32F: decal x, decal y, placed, -
uniform sampler2D u_tool;    // tool drawing (decal space crop), premultiplied
uniform sampler2D u_surface; // RGB16F full panorama, LINEAR, wraps in u: paint multiplier (coloured shadows + texture)
uniform vec4 u_toolRect;     // crop rect in decal px: x0, y0, w, h
uniform vec2 u_regionSize;   // region size in panorama px
uniform vec2 u_regionOrigin; // region origin (col j0 unwrapped, row i0)
uniform vec2 u_panoSize;
uniform sampler2D u_objects; // R8 object labels at the depth grid resolution
uniform int u_objectId;      // -1 when there is no object map
uniform sampler2D u_relief;  // RGBA8 at the photo's resolution: groove, grain (128 +- 127), reflection, stick
uniform vec2 u_reliefSize;   // its size in px
uniform vec4 u_reliefTool;   // the tool: dry, pool, tooth, sheen (all 0: none; see deep/paintSurface)
uniform float u_tinted;  // u_detail's GBA hold the light's colour (Relief.detail.tint)
uniform sampler2D u_detail;  // R8 at the surface map's size: its own pattern apart from its light (log, 0.5 +- 0.5 = +-2)
uniform float u_texture;     // how much of that pattern shows in the paint (1: all, as without it)
uniform float u_body;        // the paint as a layer of its own (ToolRelief.body, paintBody)
uniform float u_reflect;
uniform sampler2D u_haze;    // air between camera and surface, 0..1 (Relief.haze)
uniform float u_sheet;       // decal px per depth px where the stroke started
uniform vec3 u_hazeColor;     // how much the surface's reflection still shows (ToolRelief.reflect)

vec3 paintToLinear(vec3 rgb) {
    return mix(pow((rgb + 0.055) / 1.055, vec3(2.4)), rgb / 12.92,
        lessThanEqual(rgb, vec3(0.04045)));
}

vec3 paintToSrgb(vec3 linearRgb) {
    return mix(1.055 * pow(linearRgb, vec3(1.0 / 2.4)) - 0.055, linearRgb * 12.92,
        lessThanEqual(linearRgb, vec3(0.0031308)));
}

const vec2 SOFT_TAPS[16] = vec2[16](${SOFT_TAPS.map((p) => `vec2(${p[0].toFixed(4)}, ${p[1].toFixed(4)})`).join(', ')});

bool sameSurface(ivec2 local) {
    if (u_objectId < 0) return true;
    ivec2 p = local + ivec2(u_regionOrigin);
    p.x = int(mod(float(p.x), u_panoSize.x));
    return int(round(texelFetch(u_objects, p, 0).r * 255.0)) == u_objectId;
}

void main() {
    vec2 local = v_texCoord * u_regionSize;
    vec2 p = local - 0.5;
    ivec2 b = ivec2(floor(p));
    vec2 f = p - vec2(b);
    ivec2 lim = ivec2(u_regionSize) - 1;
    if (!sameSurface(clamp(ivec2(floor(local)), ivec2(0), lim))) discard;
    vec2 acc = vec2(0.0);
    float wsum = 0.0, away = 0.0, surfaceWeight = 0.0;
    vec3 T[4] = vec3[4](vec3(0.0), vec3(0.0), vec3(0.0), vec3(0.0));
    for (int dy = 0; dy < 2; dy++) {
        for (int dx = 0; dx < 2; dx++) {
            ivec2 q = clamp(b + ivec2(dx, dy), ivec2(0), lim);
            if (!sameSurface(q)) continue;
            float w = (dx == 0 ? 1.0 - f.x : f.x) * (dy == 0 ? 1.0 - f.y : f.y);
            surfaceWeight += w;
            vec4 t = texelFetch(u_dem, q, 0);
            if (t.z > 0.5) { acc += t.xy * w; away += t.w * w; wsum += w; T[dy * 2 + dx] = vec3(t.xy, 1.0); }
        }
    }
    float coverage = wsum / max(surfaceWeight, 0.0001);
    vec2 decal = acc / max(wsum, 1e-6);
    float awayM = wsum > 0.0 ? away / wsum : 0.0;
    float edgeLo = 0.5, edgeHi = 1.0;
#if ${SMOOTH_EDGE ? 1 : 0}
    // smooth edge (SMOOTH_EDGE in deep/paintSurface): coverage from a gaussian over the cells around
    {
        float gs = 0.0, gc = 0.0, ga = 0.0; vec2 gx = vec2(0.0);
        for (int dy = -1; dy < 3; dy++) {
            for (int dx = -1; dx < 3; dx++) {
                ivec2 q = clamp(b + ivec2(dx, dy), ivec2(0), lim);
                if (!sameSurface(q)) continue;
                vec2 o = vec2(float(dx), float(dy)) - f;
                float g = exp(-dot(o, o) / ${(2 * EDGE_SIGMA * EDGE_SIGMA).toFixed(3)});
                gs += g;
                vec4 t = texelFetch(u_dem, q, 0);
                if (t.z > 0.5) { gc += g; gx += t.xy * g; ga += t.w * g; }
            }
        }
        coverage = gc / max(gs, 0.0001);
        if (wsum <= 0.0 && gc > 0.0) { decal = gx / gc; awayM = ga / gc; }
        edgeLo = ${EDGE_LO.toFixed(2)}; edgeHi = ${EDGE_HI.toFixed(2)};
    }
#endif
    if (coverage < edgeLo) discard;
    vec2 tuv = (decal - u_toolRect.xy) / u_toolRect.zw;
    if (tuv.x < 0.0 || tuv.y < 0.0 || tuv.x > 1.0 || tuv.y > 1.0) discard;
    vec4 c;
    float far = smoothstep(${SOFT_NEAR_M.toFixed(1)}, ${SOFT_FAR_M.toFixed(1)}, awayM), soft = ${PHOTO_SOFT.toFixed(3)} * far;
    if (soft > 0.02) {
        // as soft as the photo (PHOTO_SOFT): the drawing averaged over a bit of the panorama around
        vec3 ax = vec3(0.0), ay = vec3(0.0); // decal px per depth px, across and down
        ax += vec3(T[1].xy - T[0].xy, 1.0) * T[1].z * T[0].z * (1.001 - f.y); ax += vec3(T[3].xy - T[2].xy, 1.0) * T[3].z * T[2].z * (0.001 + f.y);
        ay += vec3(T[2].xy - T[0].xy, 1.0) * T[2].z * T[0].z * (1.001 - f.x); ay += vec3(T[3].xy - T[1].xy, 1.0) * T[3].z * T[1].z * (0.001 + f.x);
        vec2 jx = ax.z > 0.0 ? ax.xy / ax.z : vec2(u_sheet, 0.0), jy = ay.z > 0.0 ? ay.xy / ay.z : vec2(-jx.y, jx.x);
        jx *= min(1.0, 4.0 * u_sheet / max(0.001, length(jx))); jy *= min(1.0, 4.0 * u_sheet / max(0.001, length(jy)));
        c = vec4(0.0);
        for (int k = 0; k < 16; k++) c += texture(u_tool, tuv + (jx * SOFT_TAPS[k].x + jy * SOFT_TAPS[k].y) * soft / u_toolRect.zw);
        c /= 16.0;
    } else c = texture(u_tool, tuv);
    if (c.a < 0.003) discard;
    vec2 pp = v_texCoord * u_regionSize + u_regionOrigin;
    vec3 s = texture(u_surface, pp / u_panoSize).rgb; // bilinear, same as CPU sampleSurface
    // opaque paint hides the surface's own pattern, keeping its light (patternAt, ToolRelief.texture)
    vec4 dt = texture(u_detail, pp / u_panoSize);
    s *= exp((dt.r - 0.5) * 4.0 * (u_texture - 1.0));
    // ... in the light's own colour, not the surface's (tintLight)
    if (u_tinted > 0.5) s = mix(s, vec3((s.r + s.g + s.b) / 3.0) * (1.0 + (dt.gba * 255.0 - 128.0) / 256.0), 1.0 - u_texture);
    vec3 rgb = c.rgb / c.a;
    // the light the paint reflects: never quite zero, even for black (see paintReflectance)
    // paint meeting the surface: as paintMeetsSurface in deep/paintSurface (the bake does the same)
    vec2 ruv = pp / u_panoSize;
    vec4 rl = texture(u_relief, ruv);
    float groove = rl.x, grain = (rl.y * 255.0 - 128.0) / 127.0, reflection = rl.z * u_reflect;
    float cover = clamp(1.0 - u_reliefTool.x * pow(groove, 0.8) * (1.4 - 0.6 * c.a), 0.0, 1.0);
    if (u_reliefTool.z > 0.0) {
        float height = 0.5 + 0.35 * grain, thresh = pow(1.0 - min(1.0, c.a * 1.4), 1.5) * u_reliefTool.z;
        cover *= clamp((height - thresh + 0.08) / 0.16, 0.0, 1.0);
    }
    cover *= rl.w;
    float k = (1.0 - u_reliefTool.y * groove) * (1.0 - reflection);
    float sheen = u_reliefTool.w * reflection * ${SHEEN_ALBEDO.toFixed(3)};
    if (u_reliefSize.x > 1.0) {
        // the camera's grain, fixed to the photo's pixels (pixelNoise)
        ivec2 q = ivec2(mod(floor(ruv.x * u_reliefSize.x), u_reliefSize.x), min(u_reliefSize.y - 1.0, floor(ruv.y * u_reliefSize.y)));
        uint hsh = uint(q.x) * 374761393u + uint(q.y) * 668265263u;
        hsh = (hsh ^ (hsh >> 13u)) * 1274126177u;
        hsh = hsh ^ (hsh >> 16u);
        k *= 1.0 + ${PAINT_GRAIN} * ((float(hsh & 65535u) / 65535.0 - 0.5) * 3.46);
    }
    if (u_body > 0.0) {
        // paintBody: the film's rim, lit from above (decal y runs down)
        vec2 o = ${BODY_R.toFixed(1)} / u_toolRect.zw;
        float up = texture(u_tool, tuv - vec2(0.0, o.y)).a, dn = texture(u_tool, tuv + vec2(0.0, o.y)).a;
        float lf = texture(u_tool, tuv - vec2(o.x, 0.0)).a, rt = texture(u_tool, tuv + vec2(o.x, 0.0)).a;
        float bf = min(1.0, ${BODY_NEAR_M.toFixed(1)} / max(0.1, awayM)) * (1.0 - far); // bodyFade
        k *= 1.0 + u_body * bf * (0.22 * (dn - up) - 0.07 * min(1.0, abs(dn - up) + abs(rt - lf)));
    }
    vec3 lin = ((${PAINT_FLOOR.toFixed(4)} + paintToLinear(rgb) * ${(1 - PAINT_FLOOR).toFixed(4)}) * k + sheen) * s;
    lin = mix(lin, u_hazeColor, texture(u_haze, pp / u_panoSize).r);
    rgb = paintToSrgb(clamp(lin, 0.0, 1.0));
    float a = c.a * smoothstep(edgeLo, edgeHi, coverage) * cover;
    fragColor = vec4(rgb * a, a);
}
`;

// Panorama -> plain camera, the same view as shared/panoramaProjection.mjs. Upside down, because
// readPixels returns the bottom row first.
const PREVIEW_VERTEX_SHADER = `#version 300 es
precision highp float;
in vec2 a_basic;
in vec2 a_texCoord;
out vec2 v_texCoord;
uniform vec4 u_look;  // sin lon, cos lon, sin lat, cos lat of the view centre
uniform vec2 u_scale;
uniform float u_flat;  // > 0.5: the panorama laid flat (equirect), shifted by u_shift turns
uniform float u_shift;
void main() {
    v_texCoord = a_texCoord;
    // (readPixels reads bottom row first: v runs up here, as -y does below)
    if (u_flat > 0.5) { gl_Position = vec4((a_basic.x + u_shift) * 2.0 - 1.0, 2.0 * a_basic.y - 1.0, 0.0, 1.0); return; }
    float lon = (a_basic.x - 0.5) * 6.283185307179586, lat = (0.5 - a_basic.y) * 3.141592653589793;
    vec3 d = vec3(cos(lat) * sin(lon), sin(lat), cos(lat) * cos(lon));
    float sl = u_look.x, cl = u_look.y, sp = u_look.z, cp = u_look.w;
    float x = dot(d, vec3(cl, 0.0, -sl)), y = dot(d, vec3(-sp * sl, cp, -sp * cl)), w = dot(d, vec3(cp * sl, sp, cp * cl));
    gl_Position = vec4(x * u_scale.x, -y * u_scale.y, 0.0, w);
}
`;
const PREVIEW_FRAGMENT_SHADER = `#version 300 es
precision highp float;
in vec2 v_texCoord;
out vec4 fragColor;
uniform sampler2D u_texture;
uniform float u_opacity;
void main() { fragColor = texture(u_texture, v_texCoord) * u_opacity; }
`;

export interface DeepStrokeDraw {
    /** stable key for this stroke's unwrap texture (re-uploaded only where dirty) */
    key: object;
    dem: Float32Array;           // RGBA32F, regionW x regionH
    regionW: number;
    regionH: number;
    regionOrigin: [number, number]; // [j0 (unwrapped col), i0]
    dirty: { r0: number; c0: number; r1: number; c1: number } | null;
    basicCoords: Float32Array;   // triangles covering the reached area
    texCoords: Float32Array;     // region-local [0,1]
    layer: DecalLayer;           // the tool's drawing (decal space); only its dirty part is uploaded
    surface: LightMap;           // full panorama paint multiplier, interleaved RGB
    objects?: Uint8Array;         // full panorama object labels, when available
    objectId: number;
    /** decal px per depth px where the stroke started (GeodesicMap.sheet) */
    sheet: number;
    /** paint meeting the surface (deep/paintSurface): the surface's relief, and the tool's */
    relief?: { map: Relief; tool: ToolRelief } | null;
    panoW: number;
    panoH: number;
}

function createShader(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader | null {
    const shader = gl.createShader(type);
    if (!shader) return null;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        console.error('Shader compile error:', gl.getShaderInfoLog(shader));
        gl.deleteShader(shader);
        return null;
    }
    return shader;
}

function createProgram(gl: WebGL2RenderingContext, vertexShader: WebGLShader, fragmentShader: WebGLShader): WebGLProgram | null {
    const program = gl.createProgram();
    if (!program) return null;
    gl.attachShader(program, vertexShader);
    gl.attachShader(program, fragmentShader);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        console.error('Program link error:', gl.getProgramInfoLog(program));
        gl.deleteProgram(program);
        return null;
    }
    return program;
}

export interface GPUProjectionUniforms {
    cameraToWorld: Float32Array;     // 16 elements (mat4)
    projectionMatrix: Float32Array;  // 16 elements (mat4)
    viewMatrix: Float32Array;        // 16 elements (mat4)
    focal: number;
    imageWidth: number;
    imageHeight: number;
    ck1: number;
    ck2: number;
    orientation: number;
    cameraType: number;  // 0=perspective, 1=spherical, 2=fisheye
}

export class WebGLDrawingRenderer {
    private gl: WebGL2RenderingContext;
    private canvas: HTMLCanvasElement;

    private lineProgram: WebGLProgram | null = null;
    private circleProgram: WebGLProgram | null = null;
    private textureProgram: WebGLProgram | null = null;
    private gpuProjectedProgram: WebGLProgram | null = null;

    private lineVAO: WebGLVertexArrayObject | null = null;
    private circleVAO: WebGLVertexArrayObject | null = null;
    private textureVAO: WebGLVertexArrayObject | null = null;
    private gpuProjectedVAO: WebGLVertexArrayObject | null = null;

    private linePositionBuffer: WebGLBuffer | null = null;
    private lineInstanceBuffer: WebGLBuffer | null = null;
    private circlePositionBuffer: WebGLBuffer | null = null;
    private circleInstanceBuffer: WebGLBuffer | null = null;
    private texturePositionBuffer: WebGLBuffer | null = null;
    private textureTexCoordBuffer: WebGLBuffer | null = null;
    private gpuBasicBuffer: WebGLBuffer | null = null;
    private gpuTexCoordBuffer: WebGLBuffer | null = null;

    private lineResolutionLoc: WebGLUniformLocation | null = null;
    private circleResolutionLoc: WebGLUniformLocation | null = null;
    private textureResolutionLoc: WebGLUniformLocation | null = null;
    private textureSamplerLoc: WebGLUniformLocation | null = null;
    private textureOpacityLoc: WebGLUniformLocation | null = null;
    private textureHighlightLoc: WebGLUniformLocation | null = null;
    private textureHueShiftLoc: WebGLUniformLocation | null = null;

    // GPU projection uniform locations
    private gpuCameraToWorldLoc: WebGLUniformLocation | null = null;
    private gpuFocalLoc: WebGLUniformLocation | null = null;
    private gpuImageWidthLoc: WebGLUniformLocation | null = null;
    private gpuImageHeightLoc: WebGLUniformLocation | null = null;
    private gpuCk1Loc: WebGLUniformLocation | null = null;
    private gpuCk2Loc: WebGLUniformLocation | null = null;
    private gpuOrientationLoc: WebGLUniformLocation | null = null;
    private gpuCameraTypeLoc: WebGLUniformLocation | null = null;
    private gpuProjMatrixLoc: WebGLUniformLocation | null = null;
    private gpuViewMatrixLoc: WebGLUniformLocation | null = null;
    private gpuTextureLoc: WebGLUniformLocation | null = null;
    private gpuOpacityLoc: WebGLUniformLocation | null = null;
    private gpuHighlightLoc: WebGLUniformLocation | null = null;
    private gpuHueShiftLoc: WebGLUniformLocation | null = null;
    // deep (3D surface) strokes
    private deepProgram: WebGLProgram | null = null;
    private deepVAO: WebGLVertexArrayObject | null = null;
    private deepBasicBuffer: WebGLBuffer | null = null;
    private deepTexCoordBuffer: WebGLBuffer | null = null;
    private deepLocs: Record<string, WebGLUniformLocation | null> = {};
    private demTextures = new WeakMap<object, WebGLTexture>();
    private surfaceTextures = new WeakMap<LightMap, WebGLTexture>();
    private objectTexture: WebGLTexture | null = null;
    private objectTextureSource: Uint8Array | undefined;
    private reliefTextures = new WeakMap<Relief, WebGLTexture>();
    private detailTextures = new WeakMap<Relief, WebGLTexture>();
    private hazeTextures = new WeakMap<Relief, WebGLTexture>();
    private noHaze: WebGLTexture | null = null;
    private flatDetail: WebGLTexture | null = null;
    private flatRelief: WebGLTexture | null = null;
    private toolTextures = new Map<object, { tex: WebGLTexture; gen: number }>();
    private lastProjection: GPUProjectionUniforms | null = null;

    private textureCache: Map<TexImageSource, WebGLTexture> = new Map();
    private _boundResize: (() => void) | null = null;
    private _contextLost: boolean = false;
    private cssW = 1;
    private cssH = 1;

    constructor(container: HTMLElement) {
        this.canvas = document.createElement('canvas');
        this.canvas.style.position = 'absolute';
        this.canvas.style.top = '0';
        this.canvas.style.left = '0';
        this.canvas.style.width = '100%';
        this.canvas.style.height = '100%';
        this.canvas.style.pointerEvents = 'none';
        this.canvas.style.zIndex = '10';
        container.appendChild(this.canvas);

        const gl = this.canvas.getContext('webgl2', {
            alpha: true,
            // Everything is blended premultiplied (ONE, ONE_MINUS_SRC_ALPHA), so the canvas must be
            // composited as premultiplied too — with false, the page multiplied colour by alpha a
            // second time and every semi-transparent pixel (pencil grain, soft edges) went grey.
            premultipliedAlpha: true,
            antialias: true,
            // the replay reads the canvas back; its recorder sets this too, but only on contexts made
            // after it loads, which this one usually isn't (so the replay was blank)
            preserveDrawingBuffer: RECORD_CANVAS,
        });

        if (!gl) {
            throw new Error('WebGL2 not supported');
        }

        this.gl = gl;
        this.resizeCanvas();
        this._boundResize = () => this.resizeCanvas();
        window.addEventListener('resize', this._boundResize);

        // Handle WebGL context loss (common on mobile under memory pressure)
        this.canvas.addEventListener('webglcontextlost', (e) => {
            e.preventDefault();
            console.warn('[WebGLDrawingRenderer] Context lost');
            this._contextLost = true;
        });
        this.canvas.addEventListener('webglcontextrestored', () => {
            console.warn('[WebGLDrawingRenderer] Context restored');
            this._contextLost = false;
            this.textureCache.clear();
            this.objectTexture = null;
            this.objectTextureSource = undefined;
            this.initShaders();
            this.initBuffers();
        });

        this.initShaders();
        this.initBuffers();
    }

    private resizeCanvas(): void {
        const rect = this.canvas.parentElement?.getBoundingClientRect();
        if (rect) {
            // The backing store is in device pixels (capped at 2x) so paint is as sharp as the photo on
            // retina screens; everything is still placed in CSS pixels (cssW/cssH feed u_resolution).
            const dpr = Math.min(2, window.devicePixelRatio || 1);
            this.cssW = rect.width;
            this.cssH = rect.height;
            this.canvas.width = Math.round(rect.width * dpr);
            this.canvas.height = Math.round(rect.height * dpr);
            this.gl.viewport(0, 0, this.canvas.width, this.canvas.height);
        }
    }

    private initShaders(): void {
        const gl = this.gl;

        const lineVS = createShader(gl, gl.VERTEX_SHADER, LINE_VERTEX_SHADER);
        const lineFS = createShader(gl, gl.FRAGMENT_SHADER, LINE_FRAGMENT_SHADER);
        if (lineVS && lineFS) {
            this.lineProgram = createProgram(gl, lineVS, lineFS);
            if (this.lineProgram) {
                this.lineResolutionLoc = gl.getUniformLocation(this.lineProgram, 'u_resolution');
            }
        }

        const circleVS = createShader(gl, gl.VERTEX_SHADER, CIRCLE_VERTEX_SHADER);
        const circleFS = createShader(gl, gl.FRAGMENT_SHADER, CIRCLE_FRAGMENT_SHADER);
        if (circleVS && circleFS) {
            this.circleProgram = createProgram(gl, circleVS, circleFS);
            if (this.circleProgram) {
                this.circleResolutionLoc = gl.getUniformLocation(this.circleProgram, 'u_resolution');
            }
        }

        const textureVS = createShader(gl, gl.VERTEX_SHADER, TEXTURE_VERTEX_SHADER);
        const textureFS = createShader(gl, gl.FRAGMENT_SHADER, TEXTURE_FRAGMENT_SHADER);
        if (textureVS && textureFS) {
            this.textureProgram = createProgram(gl, textureVS, textureFS);
            if (this.textureProgram) {
                this.textureResolutionLoc = gl.getUniformLocation(this.textureProgram, 'u_resolution');
                this.textureSamplerLoc = gl.getUniformLocation(this.textureProgram, 'u_texture');
                this.textureOpacityLoc = gl.getUniformLocation(this.textureProgram, 'u_opacity');
                this.textureHighlightLoc = gl.getUniformLocation(this.textureProgram, 'u_highlight');
                this.textureHueShiftLoc = gl.getUniformLocation(this.textureProgram, 'u_hueShift');
            }
        }

        // GPU projected texture program (reuses texture fragment shader)
        const gpuVS = createShader(gl, gl.VERTEX_SHADER, GPU_PROJECTED_VERTEX_SHADER);
        const gpuFS = createShader(gl, gl.FRAGMENT_SHADER, TEXTURE_FRAGMENT_SHADER);
        if (gpuVS && gpuFS) {
            this.gpuProjectedProgram = createProgram(gl, gpuVS, gpuFS);
            if (this.gpuProjectedProgram) {
                this.gpuCameraToWorldLoc = gl.getUniformLocation(this.gpuProjectedProgram, 'u_cameraToWorld');
                this.gpuFocalLoc = gl.getUniformLocation(this.gpuProjectedProgram, 'u_focal');
                this.gpuImageWidthLoc = gl.getUniformLocation(this.gpuProjectedProgram, 'u_imageWidth');
                this.gpuImageHeightLoc = gl.getUniformLocation(this.gpuProjectedProgram, 'u_imageHeight');
                this.gpuCk1Loc = gl.getUniformLocation(this.gpuProjectedProgram, 'u_ck1');
                this.gpuCk2Loc = gl.getUniformLocation(this.gpuProjectedProgram, 'u_ck2');
                this.gpuOrientationLoc = gl.getUniformLocation(this.gpuProjectedProgram, 'u_orientation');
                this.gpuCameraTypeLoc = gl.getUniformLocation(this.gpuProjectedProgram, 'u_cameraType');
                this.gpuProjMatrixLoc = gl.getUniformLocation(this.gpuProjectedProgram, 'u_projMatrix');
                this.gpuViewMatrixLoc = gl.getUniformLocation(this.gpuProjectedProgram, 'u_viewMatrix');
                this.gpuTextureLoc = gl.getUniformLocation(this.gpuProjectedProgram, 'u_texture');
                this.gpuOpacityLoc = gl.getUniformLocation(this.gpuProjectedProgram, 'u_opacity');
                this.gpuHighlightLoc = gl.getUniformLocation(this.gpuProjectedProgram, 'u_highlight');
                this.gpuHueShiftLoc = gl.getUniformLocation(this.gpuProjectedProgram, 'u_hueShift');
            }
        }
    }

    private initBuffers(): void {
        const gl = this.gl;

        const quadPositions = new Float32Array([
            -1, -1,
            1, -1,
            -1, 1,
            1, 1,
        ]);

        this.lineVAO = gl.createVertexArray();
        gl.bindVertexArray(this.lineVAO);

        this.linePositionBuffer = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, this.linePositionBuffer);
        gl.bufferData(gl.ARRAY_BUFFER, quadPositions, gl.STATIC_DRAW);

        const posLoc = gl.getAttribLocation(this.lineProgram!, 'a_position');
        gl.enableVertexAttribArray(posLoc);
        gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);

        this.lineInstanceBuffer = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, this.lineInstanceBuffer);

        const p0Loc = gl.getAttribLocation(this.lineProgram!, 'a_p0');
        const p1Loc = gl.getAttribLocation(this.lineProgram!, 'a_p1');
        const widthLoc = gl.getAttribLocation(this.lineProgram!, 'a_width');
        const colorLoc = gl.getAttribLocation(this.lineProgram!, 'a_color');

        const stride = 9 * 4;
        gl.enableVertexAttribArray(p0Loc);
        gl.vertexAttribPointer(p0Loc, 2, gl.FLOAT, false, stride, 0);
        gl.vertexAttribDivisor(p0Loc, 1);

        gl.enableVertexAttribArray(p1Loc);
        gl.vertexAttribPointer(p1Loc, 2, gl.FLOAT, false, stride, 8);
        gl.vertexAttribDivisor(p1Loc, 1);

        gl.enableVertexAttribArray(widthLoc);
        gl.vertexAttribPointer(widthLoc, 1, gl.FLOAT, false, stride, 16);
        gl.vertexAttribDivisor(widthLoc, 1);

        gl.enableVertexAttribArray(colorLoc);
        gl.vertexAttribPointer(colorLoc, 4, gl.FLOAT, false, stride, 20);
        gl.vertexAttribDivisor(colorLoc, 1);

        gl.bindVertexArray(null);

        this.circleVAO = gl.createVertexArray();
        gl.bindVertexArray(this.circleVAO);

        this.circlePositionBuffer = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, this.circlePositionBuffer);
        gl.bufferData(gl.ARRAY_BUFFER, quadPositions, gl.STATIC_DRAW);

        const circlePosLoc = gl.getAttribLocation(this.circleProgram!, 'a_position');
        gl.enableVertexAttribArray(circlePosLoc);
        gl.vertexAttribPointer(circlePosLoc, 2, gl.FLOAT, false, 0, 0);

        this.circleInstanceBuffer = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, this.circleInstanceBuffer);

        const centerLoc = gl.getAttribLocation(this.circleProgram!, 'a_center');
        const radiusLoc = gl.getAttribLocation(this.circleProgram!, 'a_radius');
        const circleColorLoc = gl.getAttribLocation(this.circleProgram!, 'a_color');

        const circleStride = 7 * 4;
        gl.enableVertexAttribArray(centerLoc);
        gl.vertexAttribPointer(centerLoc, 2, gl.FLOAT, false, circleStride, 0);
        gl.vertexAttribDivisor(centerLoc, 1);

        gl.enableVertexAttribArray(radiusLoc);
        gl.vertexAttribPointer(radiusLoc, 1, gl.FLOAT, false, circleStride, 8);
        gl.vertexAttribDivisor(radiusLoc, 1);

        gl.enableVertexAttribArray(circleColorLoc);
        gl.vertexAttribPointer(circleColorLoc, 4, gl.FLOAT, false, circleStride, 12);
        gl.vertexAttribDivisor(circleColorLoc, 1);

        gl.bindVertexArray(null);

        this.textureVAO = gl.createVertexArray();
        gl.bindVertexArray(this.textureVAO);

        this.texturePositionBuffer = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, this.texturePositionBuffer);
        const texPosLoc = gl.getAttribLocation(this.textureProgram!, 'a_position');
        gl.enableVertexAttribArray(texPosLoc);
        gl.vertexAttribPointer(texPosLoc, 2, gl.FLOAT, false, 0, 0);

        this.textureTexCoordBuffer = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, this.textureTexCoordBuffer);
        const texCoordLoc = gl.getAttribLocation(this.textureProgram!, 'a_texCoord');
        gl.enableVertexAttribArray(texCoordLoc);
        gl.vertexAttribPointer(texCoordLoc, 2, gl.FLOAT, false, 0, 0);

        gl.bindVertexArray(null);

        // GPU projected texture VAO
        if (this.gpuProjectedProgram) {
            this.gpuProjectedVAO = gl.createVertexArray();
            gl.bindVertexArray(this.gpuProjectedVAO);

            this.gpuBasicBuffer = gl.createBuffer();
            gl.bindBuffer(gl.ARRAY_BUFFER, this.gpuBasicBuffer);
            const basicLoc = gl.getAttribLocation(this.gpuProjectedProgram, 'a_basic');
            gl.enableVertexAttribArray(basicLoc);
            gl.vertexAttribPointer(basicLoc, 2, gl.FLOAT, false, 0, 0);

            this.gpuTexCoordBuffer = gl.createBuffer();
            gl.bindBuffer(gl.ARRAY_BUFFER, this.gpuTexCoordBuffer);
            const gpuTexCoordLoc = gl.getAttribLocation(this.gpuProjectedProgram, 'a_texCoord');
            gl.enableVertexAttribArray(gpuTexCoordLoc);
            gl.vertexAttribPointer(gpuTexCoordLoc, 2, gl.FLOAT, false, 0, 0);

            gl.bindVertexArray(null);
        }

        // Deep stroke program: same projection vertex shader, deep fragment shader
        const deepVS = createShader(gl, gl.VERTEX_SHADER, GPU_PROJECTED_VERTEX_SHADER);
        const deepFS = createShader(gl, gl.FRAGMENT_SHADER, DEEP_FRAGMENT_SHADER);
        if (deepVS && deepFS) {
            this.deepProgram = createProgram(gl, deepVS, deepFS);
            if (this.deepProgram) {
                const prog = this.deepProgram;
                for (const name of ['u_cameraToWorld', 'u_focal', 'u_imageWidth', 'u_imageHeight', 'u_ck1', 'u_ck2', 'u_orientation', 'u_cameraType', 'u_projMatrix', 'u_viewMatrix', 'u_dem', 'u_tool', 'u_surface', 'u_toolRect', 'u_regionSize', 'u_regionOrigin', 'u_panoSize', 'u_objects', 'u_objectId', 'u_relief', 'u_reliefSize', 'u_reliefTool', 'u_detail', 'u_tinted', 'u_texture', 'u_body', 'u_reflect', 'u_haze', 'u_hazeColor', 'u_sheet']) {
                    this.deepLocs[name] = gl.getUniformLocation(prog, name);
                }
                this.deepVAO = gl.createVertexArray();
                gl.bindVertexArray(this.deepVAO);
                this.deepBasicBuffer = gl.createBuffer();
                gl.bindBuffer(gl.ARRAY_BUFFER, this.deepBasicBuffer);
                const bl = gl.getAttribLocation(prog, 'a_basic');
                gl.enableVertexAttribArray(bl);
                gl.vertexAttribPointer(bl, 2, gl.FLOAT, false, 0, 0);
                this.deepTexCoordBuffer = gl.createBuffer();
                gl.bindBuffer(gl.ARRAY_BUFFER, this.deepTexCoordBuffer);
                const tl = gl.getAttribLocation(prog, 'a_texCoord');
                gl.enableVertexAttribArray(tl);
                gl.vertexAttribPointer(tl, 2, gl.FLOAT, false, 0, 0);
                gl.bindVertexArray(null);
            }
        }
    }

    isContextLost(): boolean {
        return this._contextLost;
    }

    clear(): void {
        if (this._contextLost) return;
        const gl = this.gl;
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
    }

    drawLines(segments: LineSegment[]): void {
        if (segments.length === 0 || !this.lineProgram) return;

        const gl = this.gl;

        const instanceData = new Float32Array(segments.length * 9);
        for (let i = 0; i < segments.length; i++) {
            const s = segments[i];
            const offset = i * 9;
            instanceData[offset] = s.x0;
            instanceData[offset + 1] = s.y0;
            instanceData[offset + 2] = s.x1;
            instanceData[offset + 3] = s.y1;
            instanceData[offset + 4] = s.width;
            instanceData[offset + 5] = s.r;
            instanceData[offset + 6] = s.g;
            instanceData[offset + 7] = s.b;
            instanceData[offset + 8] = s.alpha;
        }

        gl.useProgram(this.lineProgram);
        gl.bindVertexArray(this.lineVAO);

        gl.bindBuffer(gl.ARRAY_BUFFER, this.lineInstanceBuffer);
        gl.bufferData(gl.ARRAY_BUFFER, instanceData, gl.DYNAMIC_DRAW);

        gl.uniform2f(this.lineResolutionLoc, this.cssW, this.cssH);

        gl.enable(gl.BLEND);
        gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA); // straight colour in, premultiplied out

        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, segments.length);

        gl.bindVertexArray(null);
    }

    drawCircles(circles: Circle[]): void {
        if (circles.length === 0 || !this.circleProgram) return;

        const gl = this.gl;

        const instanceData = new Float32Array(circles.length * 7);
        for (let i = 0; i < circles.length; i++) {
            const c = circles[i];
            const offset = i * 7;
            instanceData[offset] = c.x;
            instanceData[offset + 1] = c.y;
            instanceData[offset + 2] = c.radius;
            instanceData[offset + 3] = c.r;
            instanceData[offset + 4] = c.g;
            instanceData[offset + 5] = c.b;
            instanceData[offset + 6] = c.alpha;
        }

        gl.useProgram(this.circleProgram);
        gl.bindVertexArray(this.circleVAO);

        gl.bindBuffer(gl.ARRAY_BUFFER, this.circleInstanceBuffer);
        gl.bufferData(gl.ARRAY_BUFFER, instanceData, gl.DYNAMIC_DRAW);

        gl.uniform2f(this.circleResolutionLoc, this.cssW, this.cssH);

        gl.enable(gl.BLEND);
        gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA); // straight colour in, premultiplied out

        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, circles.length);

        gl.bindVertexArray(null);
    }

    getOrCreateTexture(source: TexImageSource): WebGLTexture | null {
        if (this.textureCache.has(source)) {
            return this.textureCache.get(source)!;
        }

        const gl = this.gl;
        const texture = gl.createTexture();
        if (!texture) return null;

        gl.bindTexture(gl.TEXTURE_2D, texture);
        // Canvas 2D produces premultiplied alpha — tell WebGL so blending works correctly.
        // For HTMLImageElement sources the flag is harmless (images aren't premultiplied,
        // but the GPU will handle it — minor alpha-edge difference is invisible for strokes).
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

        this.textureCache.set(source, texture);
        return texture;
    }

    drawTexturedTriangle(
        source: TexImageSource,
        sx0: number, sy0: number,
        sx1: number, sy1: number,
        sx2: number, sy2: number,
        dx0: number, dy0: number,
        dx1: number, dy1: number,
        dx2: number, dy2: number
    ): void {
        if (!this.textureProgram) return;

        const gl = this.gl;
        const texture = this.getOrCreateTexture(source);
        if (!texture) return;

        const positions = new Float32Array([dx0, dy0, dx1, dy1, dx2, dy2]);
        const texWidth = (source as HTMLCanvasElement).width || (source as HTMLImageElement).naturalWidth;
        const texHeight = (source as HTMLCanvasElement).height || (source as HTMLImageElement).naturalHeight;
        const texCoords = new Float32Array([
            sx0 / texWidth, sy0 / texHeight,
            sx1 / texWidth, sy1 / texHeight,
            sx2 / texWidth, sy2 / texHeight,
        ]);

        gl.useProgram(this.textureProgram);
        gl.bindVertexArray(this.textureVAO);

        gl.bindBuffer(gl.ARRAY_BUFFER, this.texturePositionBuffer);
        gl.bufferData(gl.ARRAY_BUFFER, positions, gl.DYNAMIC_DRAW);

        gl.bindBuffer(gl.ARRAY_BUFFER, this.textureTexCoordBuffer);
        gl.bufferData(gl.ARRAY_BUFFER, texCoords, gl.DYNAMIC_DRAW);

        gl.uniform2f(this.textureResolutionLoc, this.cssW, this.cssH);

        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.uniform1i(this.textureSamplerLoc, 0);

        gl.enable(gl.BLEND);
        // Premultiplied alpha blending — matches canvas 2D's premultiplied output
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

        gl.drawArrays(gl.TRIANGLES, 0, 3);

        gl.bindVertexArray(null);
    }

    /**
     * Batch-draw all triangles for a single source canvas in one GL call.
     * Dramatically reduces draw calls (e.g. 288 → 1 per texture).
     */
    drawTexturedTriangleBatch(
        source: TexImageSource,
        triangles: Float32Array,  // [dx0,dy0, dx1,dy1, dx2,dy2, ...] — 6 floats per tri
        texCoords: Float32Array,  // [sx0,sy0, sx1,sy1, sx2,sy2, ...] — 6 floats per tri (already normalized)
        opacity: number = 1,
        highlight: boolean = false,
        hueShift: number = 0
    ): void {
        if (!this.textureProgram || triangles.length === 0) return;

        const gl = this.gl;
        const texture = this.getOrCreateTexture(source);
        if (!texture) return;

        gl.useProgram(this.textureProgram);
        gl.bindVertexArray(this.textureVAO);

        gl.bindBuffer(gl.ARRAY_BUFFER, this.texturePositionBuffer);
        gl.bufferData(gl.ARRAY_BUFFER, triangles, gl.DYNAMIC_DRAW);

        gl.bindBuffer(gl.ARRAY_BUFFER, this.textureTexCoordBuffer);
        gl.bufferData(gl.ARRAY_BUFFER, texCoords, gl.DYNAMIC_DRAW);

        gl.uniform2f(this.textureResolutionLoc, this.cssW, this.cssH);

        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.uniform1i(this.textureSamplerLoc, 0);
        gl.uniform1f(this.textureOpacityLoc, opacity);
        gl.uniform1i(this.textureHighlightLoc, highlight ? 1 : 0);
        gl.uniform1f(this.textureHueShiftLoc, hueShift);

        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

        const vertexCount = triangles.length / 2; // 2 floats per vertex
        gl.drawArrays(gl.TRIANGLES, 0, vertexCount);

        gl.bindVertexArray(null);
    }

    /**
     * Check if GPU projection is available (shader compiled successfully).
     */
    hasGPUProjection(): boolean {
        return this.gpuProjectedProgram !== null && this.gpuProjectedVAO !== null;
    }

    /**
     * Set projection uniforms once per frame. Call before drawGPUProjectedBatch().
     */
    setGPUProjectionUniforms(uniforms: GPUProjectionUniforms): void {
        this.lastProjection = uniforms;
        if (!this.gpuProjectedProgram) return;
        const gl = this.gl;

        gl.useProgram(this.gpuProjectedProgram);
        gl.uniformMatrix4fv(this.gpuCameraToWorldLoc, false, uniforms.cameraToWorld);
        gl.uniformMatrix4fv(this.gpuProjMatrixLoc, false, uniforms.projectionMatrix);
        gl.uniformMatrix4fv(this.gpuViewMatrixLoc, false, uniforms.viewMatrix);
        gl.uniform1f(this.gpuFocalLoc, uniforms.focal);
        gl.uniform1f(this.gpuImageWidthLoc, uniforms.imageWidth);
        gl.uniform1f(this.gpuImageHeightLoc, uniforms.imageHeight);
        gl.uniform1f(this.gpuCk1Loc, uniforms.ck1);
        gl.uniform1f(this.gpuCk2Loc, uniforms.ck2);
        gl.uniform1i(this.gpuOrientationLoc, uniforms.orientation);
        gl.uniform1i(this.gpuCameraTypeLoc, uniforms.cameraType);
    }

    /**
     * Draw a textured triangle batch using GPU projection from basic coords.
     * Uniforms must be set via setGPUProjectionUniforms() first.
     */
    drawGPUProjectedBatch(
        source: TexImageSource,
        basicCoords: Float32Array,   // [bx0,by0, bx1,by1, bx2,by2, ...] — 6 floats per tri
        texCoords: Float32Array,     // [u0,v0, u1,v1, u2,v2, ...] — 6 floats per tri
        opacity: number = 1,
        highlight: boolean = false,
        hueShift: number = 0
    ): void {
        if (!this.gpuProjectedProgram || basicCoords.length === 0) return;

        const gl = this.gl;
        const texture = this.getOrCreateTexture(source);
        if (!texture) return;

        const geo = this.geometryFor(source, basicCoords, texCoords);
        gl.useProgram(this.gpuProjectedProgram);
        gl.bindVertexArray(geo.vao);

        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.uniform1i(this.gpuTextureLoc, 0);
        gl.uniform1f(this.gpuOpacityLoc, opacity);
        gl.uniform1i(this.gpuHighlightLoc, highlight ? 1 : 0);
        gl.uniform1f(this.gpuHueShiftLoc, hueShift);

        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

        const vertexCount = basicCoords.length / 2;
        gl.drawArrays(gl.TRIANGLES, 0, vertexCount);

        gl.bindVertexArray(null);
    }

    private geometryFor(source: TexImageSource, basicCoords: Float32Array, texCoords: Float32Array) {
        const gl = this.gl;
        // geometry never changes for a texture: upload it once, then only bind it
        let geo = this.geometryCache.get(source);
        if (!geo || geo.coords !== basicCoords) {
            if (geo) this.deleteGeometry(geo);
            const vao = gl.createVertexArray()!, basic = gl.createBuffer()!, uv = gl.createBuffer()!;
            gl.bindVertexArray(vao);
            for (const [buf, name, data] of [[basic, 'a_basic', basicCoords], [uv, 'a_texCoord', texCoords]] as const) {
                const loc = gl.getAttribLocation(this.gpuProjectedProgram!, name);
                gl.bindBuffer(gl.ARRAY_BUFFER, buf);
                gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
                gl.enableVertexAttribArray(loc);
                gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
            }
            geo = { coords: basicCoords, vao, basic, uv };
            this.geometryCache.set(source, geo);
        }
        return geo;
    }

    private previewProgram: WebGLProgram | null = null;
    /** Draw these textures as seen by a plain camera into a canvas (their own textures are reused). */
    renderPreview(draws: { source: TexImageSource; basic: Float32Array; uv: Float32Array; opacity: number }[], view: PreviewView, ss: number): HTMLCanvasElement | null {
        const gl = this.gl;
        if (this._contextLost || !this.gpuProjectedProgram) return null;
        const w = view.width * ss, h = view.height * ss;
        const out = document.createElement('canvas');
        out.width = w;
        out.height = h;
        if (!draws.length) return out;
        if (!this.previewProgram) {
            const vs = createShader(gl, gl.VERTEX_SHADER, PREVIEW_VERTEX_SHADER), fs = createShader(gl, gl.FRAGMENT_SHADER, PREVIEW_FRAGMENT_SHADER);
            const prog = gl.createProgram();
            if (!vs || !fs || !prog) return null;
            gl.attachShader(prog, vs);
            gl.attachShader(prog, fs);
            // same attribute slots as the projected program: both use the same vertex arrays
            for (const name of ['a_basic', 'a_texCoord']) gl.bindAttribLocation(prog, gl.getAttribLocation(this.gpuProjectedProgram, name), name);
            gl.linkProgram(prog);
            if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) return null;
            this.previewProgram = prog;
        }
        const prog = this.previewProgram;
        const target = gl.createTexture()!, fbo = gl.createFramebuffer()!;
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, target);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
        gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, target, 0);
        const viewport = gl.getParameter(gl.VIEWPORT) as Int32Array;
        gl.viewport(0, 0, w, h);
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        const lon = (view.u - 0.5) * Math.PI * 2, lat = (0.5 - view.v) * Math.PI, scale = Math.tan((view.horizontalFov * Math.PI) / 360);
        for (const d of draws) {
            const tex = this.getOrCreateTexture(d.source);
            if (!tex) continue;
            const geo = this.geometryFor(d.source, d.basic, d.uv);
            gl.useProgram(prog);
            gl.uniform4f(gl.getUniformLocation(prog, 'u_look'), Math.sin(lon), Math.cos(lon), Math.sin(lat), Math.cos(lat));
            gl.uniform2f(gl.getUniformLocation(prog, 'u_scale'), 1 / scale, w / h / scale);
            gl.uniform1f(gl.getUniformLocation(prog, 'u_opacity'), d.opacity);
            gl.uniform1i(gl.getUniformLocation(prog, 'u_texture'), 0);
            gl.uniform1f(gl.getUniformLocation(prog, 'u_flat'), view.equirect ? 1 : 0);
            gl.activeTexture(gl.TEXTURE0);
            gl.bindTexture(gl.TEXTURE_2D, tex);
            if (!view.equirect) {
                gl.bindVertexArray(geo.vao);
                gl.drawArrays(gl.TRIANGLES, 0, d.basic.length / 2);
                continue;
            }
            // laid flat: a triangle over the seam (u 1 -> 0) is moved past 1 whole, and drawn again a
            // turn to the left, so both edges get their half (as it was, it spanned the whole width)
            const basic = new Float32Array(d.basic);
            for (let i = 0; i + 5 < basic.length; i += 6) {
                const x0 = basic[i], x1 = basic[i + 2], x2 = basic[i + 4];
                if (Math.max(x0, x1, x2) - Math.min(x0, x1, x2) > 0.5) for (const k of [i, i + 2, i + 4]) if (basic[k] < 0.5) basic[k] += 1;
            }
            const vao = gl.createVertexArray()!, bufs = [gl.createBuffer()!, gl.createBuffer()!];
            gl.bindVertexArray(vao);
            ([['a_basic', basic], ['a_texCoord', d.uv]] as const).forEach(([name, data], k) => {
                const at = gl.getAttribLocation(prog, name);
                gl.bindBuffer(gl.ARRAY_BUFFER, bufs[k]);
                gl.bufferData(gl.ARRAY_BUFFER, data, gl.STREAM_DRAW);
                gl.enableVertexAttribArray(at);
                gl.vertexAttribPointer(at, 2, gl.FLOAT, false, 0, 0);
            });
            for (const shift of [0, -1]) {
                gl.uniform1f(gl.getUniformLocation(prog, 'u_shift'), shift);
                gl.drawArrays(gl.TRIANGLES, 0, basic.length / 2);
            }
            gl.bindVertexArray(null);
            gl.deleteVertexArray(vao);
            for (const buf of bufs) gl.deleteBuffer(buf);
        }
        gl.bindVertexArray(null);
        const px = new Uint8ClampedArray(w * h * 4);
        gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.deleteFramebuffer(fbo);
        gl.deleteTexture(target);
        gl.viewport(viewport[0], viewport[1], viewport[2], viewport[3]);
        // premultiplied -> straight
        for (let i = 3; i < px.length; i += 4) {
            const a = px[i];
            if (a === 0 || a === 255) continue;
            px[i - 3] = (px[i - 3] * 255) / a; px[i - 2] = (px[i - 2] * 255) / a; px[i - 1] = (px[i - 1] * 255) / a;
        }
        out.getContext('2d')!.putImageData(new ImageData(px, w, h), 0, 0);
        return out;
    }

    hasDeepStrokes(): boolean {
        return this.deepProgram !== null && this.deepVAO !== null;
    }

    /** Draw a live 3D-surface stroke (projection uniforms must have been set this frame). */
    drawDeepStroke(d: DeepStrokeDraw): void {
        const gl = this.gl;
        const prog = this.deepProgram, u = this.lastProjection;
        if (!prog || !this.deepVAO || !u || d.basicCoords.length === 0) return;
        const L = this.deepLocs;

        // unwrap texture: create once, then upload only the changed rectangle
        let dem = this.demTextures.get(d.key);
        gl.activeTexture(gl.TEXTURE1);
        if (!dem) {
            dem = gl.createTexture()!;
            gl.bindTexture(gl.TEXTURE_2D, dem);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
            gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, d.regionW, d.regionH, 0, gl.RGBA, gl.FLOAT, null);
            this.demTextures.set(d.key, dem);
        } else {
            gl.bindTexture(gl.TEXTURE_2D, dem);
        }
        {
            if (d.dirty) {
                const { r0, c0, r1, c1 } = d.dirty;
                gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
                gl.pixelStorei(gl.UNPACK_ROW_LENGTH, d.regionW);
                gl.texSubImage2D(gl.TEXTURE_2D, 0, c0, r0, c1 - c0 + 1, r1 - r0 + 1, gl.RGBA, gl.FLOAT, d.dem, (r0 * d.regionW + c0) * 4);
                gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
            }
        }

        // surface map: once per panorama
        let surf = this.surfaceTextures.get(d.surface);
        gl.activeTexture(gl.TEXTURE2);
        if (!surf) {
            surf = gl.createTexture()!;
            gl.bindTexture(gl.TEXTURE_2D, surf);
            // RGB16F is filterable in core WebGL2 (32F needs an extension); values stay below 2.5.
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
            gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB16F, d.panoW, d.panoH, 0, gl.RGB, d.surface instanceof Uint16Array ? gl.HALF_FLOAT : gl.FLOAT, d.surface);
            this.surfaceTextures.set(d.surface, surf);
        } else {
            gl.bindTexture(gl.TEXTURE_2D, surf);
        }

        // relief map: once per panorama (without one, a flat 1x1: no grooves)
        gl.activeTexture(gl.TEXTURE3);
        const rmap = d.relief?.map;
        let rel = rmap ? this.reliefTextures.get(rmap) : this.flatRelief;
        if (!rel) {
            rel = gl.createTexture()!;
            gl.bindTexture(gl.TEXTURE_2D, rel);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
            gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
            gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
            if (rmap) {
                gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, rmap.w, rmap.h, 0, gl.RGBA, gl.UNSIGNED_BYTE, rmap.data);
                this.reliefTextures.set(rmap, rel);
            } else {
                gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 128, 0, 255]));
                this.flatRelief = rel;
            }
            gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
        } else {
            gl.bindTexture(gl.TEXTURE_2D, rel);
        }

        // tool drawing: one texture per stroke; only the part painted since the last frame is uploaded
        gl.activeTexture(gl.TEXTURE0);
        let tt = this.toolTextures.get(d.key);
        const layer = d.layer;
        if (!tt) {
            const tex = gl.createTexture()!;
            gl.bindTexture(gl.TEXTURE_2D, tex);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
            tt = { tex, gen: -1 };
            this.toolTextures.set(d.key, tt);
        }
        gl.bindTexture(gl.TEXTURE_2D, tt.tex);
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
        if (tt.gen !== layer.gen) {
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, layer.canvas);
            tt.gen = layer.gen;
        } else if (layer.dirty) {
            const { x0, y0, x1, y1 } = layer.dirty;
            const px = layer.ctx.getImageData(x0 - layer.x0, y0 - layer.y0, x1 - x0, y1 - y0);
            gl.texSubImage2D(gl.TEXTURE_2D, 0, x0 - layer.x0, y0 - layer.y0, gl.RGBA, gl.UNSIGNED_BYTE, px);
        }
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);

        gl.useProgram(prog);
        gl.uniformMatrix4fv(L.u_cameraToWorld, false, u.cameraToWorld);
        gl.uniformMatrix4fv(L.u_projMatrix, false, u.projectionMatrix);
        gl.uniformMatrix4fv(L.u_viewMatrix, false, u.viewMatrix);
        gl.uniform1f(L.u_focal, u.focal);
        gl.uniform1f(L.u_imageWidth, u.imageWidth);
        gl.uniform1f(L.u_imageHeight, u.imageHeight);
        gl.uniform1f(L.u_ck1, u.ck1);
        gl.uniform1f(L.u_ck2, u.ck2);
        gl.uniform1i(L.u_orientation, u.orientation);
        gl.uniform1i(L.u_cameraType, u.cameraType);
        gl.uniform1i(L.u_tool, 0);
        gl.uniform1f(L.u_sheet, d.sheet);
        gl.uniform1i(L.u_dem, 1);
        gl.uniform1i(L.u_surface, 2);
        gl.uniform1i(L.u_relief, 3);
        gl.uniform2f(L.u_reliefSize, rmap?.w ?? 1, rmap?.h ?? 1);
        // the surface's pattern: once per panorama (without one, a flat 1x1: all of it shows)
        gl.activeTexture(gl.TEXTURE4);
        const dmap = rmap?.detail ? rmap : null;
        let det = dmap ? this.detailTextures.get(dmap) : this.flatDetail;
        if (!det) {
            det = gl.createTexture()!;
            gl.bindTexture(gl.TEXTURE_2D, det);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
            gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
            if (dmap?.detail?.tint) {
                const { w, h, data, tint } = dmap.detail, px = new Uint8Array(w * h * 4);
                for (let i = 0; i < w * h; i++) { px[i * 4] = data[i]; px[i * 4 + 1] = tint[i * 3]; px[i * 4 + 2] = tint[i * 3 + 1]; px[i * 4 + 3] = tint[i * 3 + 2]; }
                gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, px);
                this.detailTextures.set(dmap, det);
            } else if (dmap?.detail) {
                gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, dmap.detail.w, dmap.detail.h, 0, gl.RED, gl.UNSIGNED_BYTE, dmap.detail.data);
                this.detailTextures.set(dmap, det);
            } else {
                gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, 1, 1, 0, gl.RED, gl.UNSIGNED_BYTE, new Uint8Array([128]));
                this.flatDetail = det;
            }
            gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
        } else {
            gl.bindTexture(gl.TEXTURE_2D, det);
        }
        gl.uniform1i(L.u_detail, 4);
        gl.uniform1f(L.u_tinted, dmap?.detail?.tint ? 1 : 0);
        // the air between camera and surface: once per panorama (without one, a 1x1 of none)
        gl.activeTexture(gl.TEXTURE5);
        const hmap = rmap?.haze ? rmap : null;
        let hzt = hmap ? this.hazeTextures.get(hmap) : this.noHaze;
        if (!hzt) {
            hzt = gl.createTexture()!;
            gl.bindTexture(gl.TEXTURE_2D, hzt);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
            gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
            if (hmap?.haze) {
                gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, hmap.haze.w, hmap.haze.h, 0, gl.RED, gl.UNSIGNED_BYTE, hmap.haze.data);
                this.hazeTextures.set(hmap, hzt);
            } else {
                gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, 1, 1, 0, gl.RED, gl.UNSIGNED_BYTE, new Uint8Array([0]));
                this.noHaze = hzt;
            }
            gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
        } else {
            gl.bindTexture(gl.TEXTURE_2D, hzt);
        }
        gl.uniform1i(L.u_haze, 5);
        if (d.objects) {
            gl.activeTexture(gl.TEXTURE6);
            if (!this.objectTexture) this.objectTexture = gl.createTexture();
            gl.bindTexture(gl.TEXTURE_2D, this.objectTexture);
            if (this.objectTextureSource !== d.objects) {
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
                gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, d.panoW, d.panoH, 0, gl.RED, gl.UNSIGNED_BYTE, d.objects);
                this.objectTextureSource = d.objects;
            }
        }
        gl.uniform1i(L.u_objects, d.objects ? 6 : 5);
        gl.uniform1i(L.u_objectId, d.objects ? d.objectId : -1);
        const hc = hmap?.haze?.color ?? [0, 0, 0];
        gl.uniform3f(L.u_hazeColor, hc[0], hc[1], hc[2]);
        gl.uniform1f(L.u_texture, d.relief?.tool.texture ?? 1);
        gl.uniform1f(L.u_body, d.relief?.tool.body ?? 0);
        gl.uniform1f(L.u_reflect, d.relief?.tool.reflect ?? 1);
        gl.uniform4f(L.u_reliefTool, d.relief?.tool.dry ?? 0, d.relief?.tool.pool ?? 0, d.relief?.tool.tooth ?? 0, d.relief?.tool.sheen ?? 0);
        gl.uniform4f(L.u_toolRect, layer.x0, layer.y0, layer.w, layer.h);
        gl.uniform2f(L.u_regionSize, d.regionW, d.regionH);
        gl.uniform2f(L.u_regionOrigin, d.regionOrigin[0], d.regionOrigin[1]);
        gl.uniform2f(L.u_panoSize, d.panoW, d.panoH);

        gl.bindVertexArray(this.deepVAO);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.deepBasicBuffer);
        gl.bufferData(gl.ARRAY_BUFFER, d.basicCoords, gl.DYNAMIC_DRAW);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.deepTexCoordBuffer);
        gl.bufferData(gl.ARRAY_BUFFER, d.texCoords, gl.DYNAMIC_DRAW);
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        gl.drawArrays(gl.TRIANGLES, 0, d.basicCoords.length / 2);
        gl.bindVertexArray(null);
        gl.activeTexture(gl.TEXTURE0);
    }

    /** Free a deep stroke's unwrap texture. */
    releaseDeepStroke(key: object): void {
        const t = this.demTextures.get(key);
        if (t) {
            this.gl.deleteTexture(t);
            this.demTextures.delete(key);
        }
        const tt = this.toolTextures.get(key);
        if (tt) {
            this.gl.deleteTexture(tt.tex);
            this.toolTextures.delete(key);
        }
    }

    private geometryCache = new Map<TexImageSource, { coords: Float32Array; vao: WebGLVertexArrayObject; basic: WebGLBuffer; uv: WebGLBuffer }>();
    private deleteGeometry(g: { vao: WebGLVertexArrayObject; basic: WebGLBuffer; uv: WebGLBuffer }): void {
        this.gl.deleteVertexArray(g.vao);
        this.gl.deleteBuffer(g.basic);
        this.gl.deleteBuffer(g.uv);
    }

    invalidateTexture(source: TexImageSource): void {
        const g = this.geometryCache.get(source);
        if (g) {
            this.deleteGeometry(g);
            this.geometryCache.delete(source);
        }
        const texture = this.textureCache.get(source);
        if (texture) {
            this.gl.deleteTexture(texture);
            this.textureCache.delete(source);
        }
    }

    clearTextureCache(): void {
        for (const texture of this.textureCache.values()) {
            this.gl.deleteTexture(texture);
        }
        this.textureCache.clear();
        for (const g of this.geometryCache.values()) this.deleteGeometry(g);
        this.geometryCache.clear();
    }

    getCanvas(): HTMLCanvasElement {
        return this.canvas;
    }

    dispose(): void {
        this.clearTextureCache();
        this.gl.deleteTexture(this.objectTexture);
        if (this._boundResize) {
            window.removeEventListener('resize', this._boundResize);
        }
        this.canvas.remove();
    }
}

export function parseColor(color: string): { r: number; g: number; b: number } {
    if (color.startsWith('#')) {
        const hex = color.slice(1);
        if (hex.length === 3) {
            return {
                r: parseInt(hex[0] + hex[0], 16) / 255,
                g: parseInt(hex[1] + hex[1], 16) / 255,
                b: parseInt(hex[2] + hex[2], 16) / 255,
            };
        } else if (hex.length === 6) {
            return {
                r: parseInt(hex.slice(0, 2), 16) / 255,
                g: parseInt(hex.slice(2, 4), 16) / 255,
                b: parseInt(hex.slice(4, 6), 16) / 255,
            };
        }
    }

    if (color.startsWith('rgb')) {
        const match = color.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
        if (match) {
            return {
                r: parseInt(match[1]) / 255,
                g: parseInt(match[2]) / 255,
                b: parseInt(match[3]) / 255,
            };
        }
    }

    return { r: 0, g: 0, b: 0 };
}
