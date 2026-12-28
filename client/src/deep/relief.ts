/**
 * How paint meets a place's surfaces (deep/paintSurface uses it, the live GPU stroke and the bake
 * both sample it): worked out once per place, from its photo and its material.png, in a worker
 * (reliefWorker.ts). Pure: no DOM.
 */

/**
 * What the surface is (research/deep-brush/batch_materials.py, its order), and how paint behaves on it:
 *   porous  how much its grooves and grain show in the paint (stone 1; glass and metal are smooth: crisp)
 *   stick   how much paint stays at all (people walking by don't get painted)
 *   patchy  leaves: paint lands on the leaves, not the gaps between them
 *   mirror  how far to trust the reflection map here. Only shiny things: the lighting model's
 *           "residual" also takes in plain sunlight on plaster, which isn't a reflection at all
 */
export const SURFACES = ['other', 'stone', 'ground', 'glass', 'metal', 'plant', 'person', 'sky', 'water', 'fabric', 'wood', 'sign'] as const;
export interface Substrate { porous: number; stick: number; patchy: number; mirror: number }
export const SUBSTRATE: Substrate[] = [
  { porous: 1, stick: 1, patchy: 0, mirror: 0 }, // other: as stone
  { porous: 1, stick: 1, patchy: 0, mirror: 0 }, // stone, plaster, brick
  { porous: 1, stick: 1, patchy: 0, mirror: 0 }, // ground: paving, asphalt
  { porous: 0, stick: 1, patchy: 0, mirror: 1 }, // glass
  { porous: 0.15, stick: 1, patchy: 0, mirror: 1 }, // metal: cars, poles, railings
  { porous: 0.6, stick: 1, patchy: 0, mirror: 0 }, // plants: paint covers them like any surface (patchy made a speckle)
  { porous: 0.8, stick: 1, patchy: 0, mirror: 0 }, // people: painted like anything else (the mask missed and cut too often)
  { porous: 0, stick: 1, patchy: 0, mirror: 0 }, // sky
  { porous: 0, stick: 1, patchy: 0, mirror: 1 }, // water
  { porous: 1.2, stick: 1, patchy: 0, mirror: 0 }, // fabric: awnings soak it up
  { porous: 0.7, stick: 1, patchy: 0, mirror: 0 }, // wood: doors, benches
  { porous: 0.2, stick: 1, patchy: 0, mirror: 0.5 }, // signs: painted, smooth
];
/**
 * The result, at the photo's own resolution, four bytes a pixel. What each surface is is already
 * folded in, so every value can be filtered and edges between surfaces blend:
 *   groove      0..255: how deep a thin dark line it sits in, darker than the stone on both sides
 *               (a black top-hat, which ignores the edge of a shadow), x how porous the surface is
 *   grain       128 +/- 127: brighter or darker than right around it; on smooth surfaces (glass,
 *               metal) pushed to +1, "all raised": a dry tool covers it evenly
 *   reflection  0..255: the share of its light that is reflection, on shiny surfaces only
 *   stick       0..255: how much paint stays. 0 on people (paint goes behind them, the edge snapped
 *               to the photo), patchy on leaves, 255 elsewhere
 */
export interface Relief {
  w: number; h: number; data: Uint8Array;
  /** The surface map's own pattern apart from its light (log, 128 +- 127 = +-2), at the map's size:
   * opaque paint hides it (see ToolRelief.texture). Absent: the pattern shows, as before. */
  detail?: { w: number; h: number; data: Uint8Array;
    /** `data` is four bytes a pixel, the pattern first, then the light's colour (opaque-<name>-tint.png,
     * 128 = 1, +-128 = +-0.5): opaque paint takes this colour instead of the surface map's, which carries
     * the objects' own colour. (As the GPU takes them.) Else one byte, the pattern. */
    tinted?: boolean };
  /** Air between the camera and each point (haze.png, 0..255 = 0..1; research/deep-brush/bake_haze.py):
   * paint fades towards `color` (linear RGB, the photo's sky at the horizon) the farther it is. */
  haze?: { w: number; h: number; data: Uint8Array; color: [number, number, number] };
}
/** A material.png's pixels: R reflection, G surface (an index into SURFACES), RGBA bytes. */
export interface Material { w: number; h: number; px: Uint8Array | Uint8ClampedArray }

const GROOVE_SCALE = 0.6, GRAIN_SCALE = 0.15, R = 3;

/** photo: RGBA bytes, w x h (wraps around in x: a 360 panorama). */
export function computeRelief(px: Uint8Array | Uint8ClampedArray, w: number, h: number, mat: Material | null): Relief {
  const n = w * h;
  const lut = Float32Array.from({ length: 256 }, (_, i) => { const v = i / 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; });
  const L = new Float32Array(n);
  for (let p = 0, q = 0; p < n; p++, q += 4) L[p] = Math.log(Math.max(1e-3, 0.2126 * lut[px[q]] + 0.7152 * lut[px[q + 1]] + 0.0722 * lut[px[q + 2]]));
  // closing: max then min over a 7x7 square (separable)
  const a = new Float32Array(n), b = new Float32Array(n);
  extremeRows(L, a, w, h, true); extremeCols(a, b, w, h, true);
  extremeRows(b, a, w, h, false); extremeCols(a, b, w, h, false);
  const closed = b;
  // a small blur (three 3x3 box passes, about a 1.4 px gaussian) for the grain
  const blur = new Float32Array(n), t = new Float32Array(n);
  blur.set(L);
  for (let k = 0; k < 3; k++) { box3Rows(blur, t, w, h); box3Cols(t, blur, w, h); }

  const data = new Uint8Array(n * 4);
  const stick = new Float32Array(n), person = new Uint8Array(n);
  let people = false;
  // per surface: its numbers, and which surface each photo pixel is (material.png is half the size)
  const S = SUBSTRATE.length;
  const porous = Float32Array.from(SUBSTRATE, (t) => t.porous), patchy = Float32Array.from(SUBSTRATE, (t) => t.patchy);
  const stickOf = Float32Array.from(SUBSTRATE, (t) => t.stick), mirror = Float32Array.from(SUBSTRATE, (t) => t.mirror);
  const colOf = new Int32Array(w);
  if (mat) for (let x = 0; x < w; x++) colOf[x] = Math.min(mat.w - 1, Math.floor(x * mat.w / w)) * 4;
  for (let y = 0, p = 0; y < h; y++) {
    const row = mat ? Math.min(mat.h - 1, Math.floor(y * mat.h / h)) * mat.w * 4 : 0;
    for (let x = 0; x < w; x++, p++) {
      let s = 0, reflection = 0;
      if (mat) {
        const q = row + colOf[x];
        s = mat.px[q + 1]; if (s >= S) s = 0;
        reflection = mat.px[q] / 255;
      }
      const pr = porous[s];
      let groove = ((closed[p] - L[p]) / GROOVE_SCALE) * pr; if (groove > 1) groove = 1; else if (groove < 0) groove = 0;
      let grain = (L[p] - blur[p]) / GRAIN_SCALE; if (grain > 1) grain = 1; else if (grain < -1) grain = -1;
      const smooth = pr < 1 ? pr : 1;
      // leaves: paint lands on the (lighter) leaves, not the gaps between them
      let leaf = (grain + 0.25) / 0.3; if (leaf > 1) leaf = 1; else if (leaf < 0) leaf = 0;
      stick[p] = stickOf[s] * (1 - patchy[s] * (1 - leaf));
      if (stickOf[s] < 1) { people = true; person[p] = 1; }
      const q = p * 4;
      data[q] = groove * 255 + 0.5;
      data[q + 1] = 128.5 + (smooth * grain + (1 - smooth)) * 127;
      data[q + 2] = reflection * mirror[s] * 255 + 0.5;
    }
  }
  if (people) snapToPhoto(stick, person, L, w, h);
  for (let p = 0; p < n; p++) { const v = stick[p]; data[p * 4 + 3] = (v > 1 ? 1 : v < 0 ? 0 : v) * 255 + 0.5; }
  return { w, h, data };
}

/** Max (or min) over 2R+1 neighbours along each row, wrapping around (a 360 panorama). */
function extremeRows(src: Float32Array, out: Float32Array, w: number, h: number, max: boolean): void {
  const pad = new Float32Array(w + 2 * R);
  for (let y = 0; y < h; y++) {
    const o = y * w;
    // the row with R pixels of wrap-around on each side, so the inner loop has no edge cases
    pad.set(src.subarray(o + w - R, o + w), 0);
    pad.set(src.subarray(o, o + w), R);
    pad.set(src.subarray(o, o + R), w + R);
    if (max) {
      for (let x = 0; x < w; x++) {
        let m = pad[x];
        for (let k = 1; k <= 2 * R; k++) { const v = pad[x + k]; if (v > m) m = v; }
        out[o + x] = m;
      }
    } else {
      for (let x = 0; x < w; x++) {
        let m = pad[x];
        for (let k = 1; k <= 2 * R; k++) { const v = pad[x + k]; if (v < m) m = v; }
        out[o + x] = m;
      }
    }
  }
}
/** The same along each column (clamped at the top and bottom). */
function extremeCols(src: Float32Array, out: Float32Array, w: number, h: number, max: boolean): void {
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - R), y1 = Math.min(h - 1, y + R), o = y * w;
    out.set(src.subarray(y0 * w, y0 * w + w), o);
    for (let yy = y0 + 1; yy <= y1; yy++) {
      const r = yy * w;
      if (max) { for (let x = 0; x < w; x++) { const v = src[r + x]; if (v > out[o + x]) out[o + x] = v; } }
      else { for (let x = 0; x < w; x++) { const v = src[r + x]; if (v < out[o + x]) out[o + x] = v; } }
    }
  }
}
function box3Rows(src: Float32Array, out: Float32Array, w: number, h: number): void {
  for (let y = 0; y < h; y++) {
    const o = y * w;
    out[o] = (src[o + w - 1] + src[o] + src[o + 1]) / 3;
    for (let x = 1; x < w - 1; x++) out[o + x] = (src[o + x - 1] + src[o + x] + src[o + x + 1]) / 3;
    out[o + w - 1] = (src[o + w - 2] + src[o + w - 1] + src[o]) / 3;
  }
}
function box3Cols(src: Float32Array, out: Float32Array, w: number, h: number): void {
  for (let y = 0; y < h; y++) {
    const a = Math.max(0, y - 1) * w, b = y * w, c = Math.min(h - 1, y + 1) * w;
    for (let x = 0; x < w; x++) out[b + x] = (src[a + x] + src[b + x] + src[c + x]) / 3;
  }
}

/**
 * The people mask comes at half the photo's resolution, blocky: snap its edges to the photo with a
 * guided filter (He et al. 2010), so paint stops at a person's real outline. Only near people.
 */
export function snapToPhoto(mask: Float32Array, person: Uint8Array, L: Float32Array, w: number, h: number): void {
  const T = 64, r = 6, eps = 0.002;
  for (let ty = 0; ty < h; ty += T) for (let tx = 0; tx < w; tx += T) {
    let any = false;
    for (let y = ty; y < Math.min(h, ty + T) && !any; y++) for (let x = tx; x < Math.min(w, tx + T); x++) if (person[y * w + x]) { any = true; break; }
    if (!any) continue;
    // the tile plus a margin: filter there, write back the tile
    const x0 = Math.max(0, tx - 2 * r), y0 = Math.max(0, ty - 2 * r), x1 = Math.min(w, tx + T + 2 * r), y1 = Math.min(h, ty + T + 2 * r);
    const bw = x1 - x0, bh = y1 - y0, m = bw * bh;
    const I = new Float32Array(m), P = new Float32Array(m);
    for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) { I[y * bw + x] = L[(y0 + y) * w + x0 + x] / 4; P[y * bw + x] = mask[(y0 + y) * w + x0 + x]; }
    const mean = (a: Float32Array) => boxMean(a, bw, bh, r);
    const mI = mean(I), mP = mean(P);
    const II = I.map((v) => v * v), IP = I.map((v, i) => v * P[i]);
    const mII = mean(II), mIP = mean(IP);
    const A = new Float32Array(m), B = new Float32Array(m);
    for (let i = 0; i < m; i++) { const varI = mII[i] - mI[i] * mI[i]; A[i] = (mIP[i] - mI[i] * mP[i]) / (varI + eps); B[i] = mP[i] - A[i] * mI[i]; }
    const mA = mean(A), mB = mean(B);
    for (let y = ty; y < Math.min(h, ty + T); y++) for (let x = tx; x < Math.min(w, tx + T); x++) {
      const i = (y - y0) * bw + (x - x0);
      // sharpened back: the filter finds where the edge is, it shouldn't leave it see-through
      const f = Math.min(1, Math.max(0, (mA[i] * I[i] + mB[i] - 0.3) / 0.4));
      mask[y * w + x] = f * f * (3 - 2 * f);
    }
  }
}

function boxMean(a: Float32Array, w: number, h: number, r: number): Float32Array {
  const t = new Float32Array(w * h), out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    let acc = 0, cnt = 0;
    for (let x = -r; x < w + r; x++) {
      if (x + r < w && x + r >= 0) { acc += a[y * w + x + r]; cnt++; }
      if (x - r - 1 >= 0 && x - r - 1 < w) { acc -= a[y * w + x - r - 1]; cnt--; }
      if (x >= 0 && x < w) t[y * w + x] = acc / cnt;
    }
  }
  for (let x = 0; x < w; x++) {
    let acc = 0, cnt = 0;
    for (let y = -r; y < h + r; y++) {
      if (y + r < h && y + r >= 0) { acc += t[(y + r) * w + x]; cnt++; }
      if (y - r - 1 >= 0 && y - r - 1 < h) { acc -= t[(y - r - 1) * w + x]; cnt--; }
      if (y >= 0 && y < h) out[y * w + x] = acc / cnt;
    }
  }
  return out;
}

