/**
 * Makes the small files the site draws with from a place's 3D data, beside the originals, which stay as they are:
 *
 *  - surfaces.pack: its surfaces, worked out from the depth and the photo (client/src/deep/surfacesPack.ts)
 *  - light.pack: the light for paint (client/src/deep/lightPack.ts), from the surface map and opaque-clay2.png
 *    with its -tint.png, or else opaque.png
 *
 * Together about 2 MB instead of 24. Each is checked against what it's made from before it's put there.
 *
 *   node scripts/pack-layers.ts <deep-layers dir> <photos dir> [place]   where missing, or older than an original
 */
import { existsSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import sharp from 'sharp';
import { BASE_H, BASE_W, baseMap, joinLight, LIGHT_PACK, splitLight } from '../client/src/deep/lightPack.ts';
import { SURFACE_H, SURFACE_W } from '../client/src/deep/surfaceSize.ts';
import { photoForEdges, workOutSurfaces, type Surfaces } from '../client/src/deep/surfaces.ts';
import { packSurfaces, SURFACES_PACK, unpackSurfaces } from '../client/src/deep/surfacesPack.ts';

/** Each place's surface map: its file's name. */
const materials: Record<string, { surface: string } | undefined> = JSON.parse(readFileSync(new URL('../client/src/data/paint-materials.json', import.meta.url), 'utf8'));
/** How far the light may be off from the originals', at 99 of 100 points. (The camera's grain on paint is about 2%, up to 7.) */
const CLOSE = 0.08;
const gzip = (bytes: Uint8Array) => gzipSync(bytes, { level: 9 });
const read = (path: string): ArrayBuffer => new Uint8Array(readFileSync(path)).buffer;

/** A half float's value. */
const half = Float32Array.from({ length: 1 << 15 }, (_, h) => { const e = h >> 10, f = (h & 1023) / 1024; return e ? 2 ** (e - 15) * (1 + f) : 2 ** -14 * f; });

/** A map's value between its points, as the GPU has it: round the seam, no farther than the top and bottom rows. */
function sampler(a: ArrayLike<number>, w: number, h: number, channels = 1) {
  return (u: number, v: number, k = 0): number => {
    const x = u * w - 0.5, y = Math.min(h - 1, Math.max(0, v * h - 0.5)), x0 = Math.floor(x), y0 = Math.floor(y), fx = x - x0, fy = y - y0;
    const l = (x0 + w) % w, r = (x0 + 1) % w, y1 = Math.min(h - 1, y0 + 1), at = (row: number, column: number) => a[(row * w + column) * channels + k];
    return (at(y0, l) * (1 - fx) + at(y0, r) * fx) * (1 - fy) + (at(y1, l) * (1 - fx) + at(y1, r) * fx) * fy;
  };
}

/** A place's surface map, linear RGB (it's in floats or half floats, RGB or grey). */
function surfaceMap(place: string, dir: string): Float32Array {
  const file = read(join(dir, materials[place]?.surface ?? 'surface.f32')), n = SURFACE_W * SURFACE_H;
  const values = file.byteLength === n * 6 ? Float32Array.from(new Uint16Array(file), (h) => half[h & 0x7fff]) : new Float32Array(file);
  return values.length === n * 3 ? values : Float32Array.from({ length: n * 3 }, (_, i) => values[(i / 3) | 0]);
}

async function lightPackOf(place: string, dir: string): Promise<Uint8Array> {
  const rgb = surfaceMap(place, dir), clay = existsSync(join(dir, 'opaque-clay2.png'));
  const { data: hide, info: { width: w, height: h } } = await sharp(join(dir, clay ? 'opaque-clay2.png' : 'opaque.png')).extractChannel(0).raw().toBuffer({ resolveWithObject: true });
  // the light on paint, at the pattern's size
  const grey = Float32Array.from({ length: SURFACE_W * SURFACE_H }, (_, p) => (rgb[p * 3] + rgb[p * 3 + 1] + rgb[p * 3 + 2]) / 3), greyAt = sampler(grey, SURFACE_W, SURFACE_H);
  const light = new Float32Array(w * h);
  for (let y = 0, p = 0; y < h; y++) for (let x = 0; x < w; x++, p++) light[p] = Math.max(1e-3, greyAt((x + 0.5) / w, (y + 0.5) / h) * Math.exp((0.5 - hide[p] / 255) * 4));
  // its coarse part, and what's finer than that
  const base = new Float32Array(BASE_W * BASE_H), k = w / BASE_W;
  for (let p = 0; p < light.length; p++) base[Math.floor(Math.floor(p / w) / k) * BASE_W + Math.floor((p % w) / k)] += Math.log(light[p]) / (k * k);
  const draft = splitLight(joinLight(base, new Uint8Array(), new Uint8Array(), gzip).buffer as ArrayBuffer);
  const map = baseMap(gunzipSync(draft.base), draft.low, draft.high), coarse = sampler(Float32Array.from({ length: SURFACE_W * SURFACE_H }, (_, p) => half[map[p * 3]]), SURFACE_W, SURFACE_H);
  const fine = Buffer.alloc(light.length);
  for (let y = 0, p = 0; y < h; y++) for (let x = 0; x < w; x++, p++) fine[p] = Math.max(0, Math.min(255, Math.round((0.5 + Math.log(coarse((x + 0.5) / w, (y + 0.5) / h) / light[p]) / 4) * 255)));
  const pattern = await sharp(fine, { raw: { width: w, height: h, channels: 1 } }).jpeg({ quality: 95, mozjpeg: true }).toBuffer();
  // its colour: the clay's, or the surface map's
  const colour = clay ? sharp(join(dir, 'opaque-clay2-tint.png')).resize(1024, 512)
    : sharp(Uint8ClampedArray.from(rgb, (v, i) => Math.round(128 + 256 * (v / Math.max(1e-4, grey[(i / 3) | 0]) - 1))), { raw: { width: SURFACE_W, height: SURFACE_H, channels: 3 } });
  const tint = await colour.removeAlpha().jpeg({ quality: 95, chromaSubsampling: '4:4:4', mozjpeg: true }).toBuffer();

  // read back as the site does
  const file = joinLight(base, pattern, tint, gzip), again = await sharp(Buffer.from(splitLight(file.buffer as ArrayBuffer).pattern)).extractChannel(0).raw().toBuffer(), off: number[] = [];
  for (let p = 0; p < light.length; p += 211) off.push(Math.abs((coarse(((p % w) + 0.5) / w, (Math.floor(p / w) + 0.5) / h) * Math.exp((0.5 - again[p] / 255) * 4)) / light[p] - 1));
  off.sort((a, b) => a - b);
  const most = off[Math.floor(off.length * 0.99)];
  if (!(most < CLOSE)) throw new Error(`It's ${(most * 100).toFixed(1)}% off`);
  return file;
}

async function surfacesPackOf(dir: string, photo: string): Promise<Uint8Array> {
  const { data: rgb, info: { width: w, height: h } } = await sharp(photo).toColourspace('srgb').removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const edges = photoForEdges(rgb, w, h);
  if (!edges) throw new Error(`The photo is ${w} x ${h}`);
  const made = workOutSurfaces(new Float32Array(read(join(dir, 'distance.f32'))), edges, { clean: true, sheet: true });
  const packed = gzip(packSurfaces(made)), back = unpackSurfaces(new Uint8Array(gunzipSync(packed)));
  check(made, back);
  if (made.detailed) check({ ...made.detailed, dist: made.original! }, { ...back.detailed!, dist: back.original! });
  return packed;
}
/** Are these as good as the same? A depth to a millimetre at 10 m; where surfaces end exactly; which way they
 * face within half a degree, and a degree evened out, at 999 of 1000 points (not within 10 degrees of straight up or down, where neighbours are too close to tell). */
function check(a: Pick<Surfaces, 'dist' | 'steps' | 'normals' | 'sheetNormals'>, b: typeof a): void {
  if (a.dist.some((d, p) => Math.abs(b.dist[p] - d) > d * 1.3e-4)) throw new Error('The depth is off');
  if (a.steps!.some((s, p) => s !== b.steps![p])) throw new Error("Where surfaces end isn't the same");
  for (const [k, limit] of [['normals', 0.5], ['sheetNormals', 1]] as const) {
    const [m, n] = [a[k]!, b[k]!], off: number[] = [];
    for (let q = 28 * 1024 * 3; q < 484 * 1024 * 3; q += 3) if (a.dist[(Math.floor(q / 3 / 1024) * 2 + 1) * 2048 + ((q / 3) % 1024) * 2 + 1] > 0) off.push(Math.hypot(m[q] - n[q], m[q + 1] - n[q + 1], m[q + 2] - n[q + 2]) * 57.3);
    const most = off.sort((x, y) => x - y)[Math.floor(off.length * 0.999)];
    if (most > limit) throw new Error(`${k} are ${most.toFixed(1)} degrees off`);
  }
}

const [dir, photos, only] = process.argv.slice(2);
if (!dir || !photos) { console.error('usage: node scripts/pack-layers.ts <deep-layers dir> <photos dir> [place]'); process.exit(1); }
let files = 0, size = 0;
for (const place of readdirSync(dir)) {
  const at = join(dir, place);
  if ((only && place !== only) || !existsSync(join(at, 'distance.f32'))) continue;
  const photo = resolve(photos, `${place}.jpg`), made: [string, string[], () => Promise<Uint8Array>][] = [];
  if (existsSync(photo)) made.push([SURFACES_PACK, ['distance.f32', photo], () => surfacesPackOf(at, photo)]);
  if (['opaque-clay2.png', 'opaque.png'].some((f) => existsSync(join(at, f)))) made.push([LIGHT_PACK, readdirSync(at).filter((f) => /^(surface.*\.f(16|32)|opaque(-clay2(-tint)?)?\.png)$/.test(f)), () => lightPackOf(place, at)]);
  for (const [name, from, make] of made) {
    const to = join(at, name);
    if (existsSync(to) && from.every((f) => statSync(resolve(at, f)).mtimeMs <= statSync(to).mtimeMs)) continue;
    const file = await make().catch((e: Error) => { console.error(`${place}/${name}: not made. ${e.message}`); process.exitCode = 1; return null; });
    if (!file) continue; // (the site uses the originals there)
    writeFileSync(`${to}.new`, file);
    renameSync(`${to}.new`, to);
    console.log(`${place}/${name}: ${(file.length / 1e6).toFixed(2)} MB`);
    files++; size += file.length;
  }
}
console.log(`${files} files, ${(size / 1e6).toFixed(1)} MB`);
