import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildSync } from 'esbuild';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// the brush code imports without file extensions (vite style): bundle it for node
const out = join(mkdtempSync(join(tmpdir(), 'geo-')), 'geo.mjs');
const { outputFiles } = buildSync({
  stdin: { contents: "export { GeodesicMap } from './client/src/deep/geodesicMap'; export { cursorSurfaceNormal, isDepthOccluder, computeNormals, normalIndex, SurfaceDecal, surfaceRing } from './client/src/deep/surfaceDecal';", resolveDir: process.cwd(), loader: 'ts' },
  bundle: true, format: 'esm', platform: 'node', write: false, logLevel: 'silent',
});
writeFileSync(out, outputFiles[0].text);
const { GeodesicMap, cursorSurfaceNormal, isDepthOccluder, computeNormals, normalIndex, SurfaceDecal, surfaceRing } = await import(out);

const W = 2048, H = 1024;

// The fixture is shared with the frontend bundle without pulling browser code into the Node typecheck.
type DepthFixture = { dist: Float32Array; surface: Float32Array; normals: Float32Array; objects?: Uint8Array };

/** A flat wall 4 m ahead (and a floor 1.7 m down, for the depth scale), optionally a short pole in front of it (the flood gets round it). */
function scene(pole: { c0: number; c1: number; depth: number } | null): DepthFixture {
  const dist = new Float32Array(W * H);
  for (let i = 0; i < H; i++) {
    const lat = Math.PI / 2 - ((i + 0.5) / H) * Math.PI;
    for (let j = 0; j < W; j++) {
      const lon = ((j + 0.5) / W) * 2 * Math.PI - Math.PI;
      const fwd = Math.cos(lat) * Math.cos(lon);
      let d = fwd > 0.3 ? 4 / fwd : 0;
      if (lat < -0.6) d = 1.7 / -Math.sin(lat); // floor below
      dist[i * W + j] = d;
      if (pole && j >= pole.c0 && j < pole.c1 && i > 500 && i < 525 && d > 0) dist[i * W + j] = d * pole.depth;
    }
  }
  return { dist, surface: new Float32Array(0), normals: computeNormals(dist) };
}

const wallBasis = { P0: [0, 0, 4], nSurf: [0, 0, -1], t1: [1, 0, 0], t2: [0, -1, 0] };

test('the cursor footprint warps on visible depth', () => {
  const deep = scene(null);
  const flat = surfaceRing(deep, wallBasis, 0.4, 64, 20, () => true);
  for (let row = 490; row < 535; row++) {
    for (let col = 1024; col <= 1072; col++) {
      deep.dist[row * W + col] *= 1 + ((col - 1024) / 48) ** 2 * 0.3;
    }
  }
  const curved = surfaceRing(deep, wallBasis, 0.4, 64, 20, () => true);
  assert.ok(flat[0][0] - curved[0][0] > 3 / W, 'the visible curve changes the right edge of the ring');
  assert.equal(curved[32][0], flat[32][0], 'the unmodified side of the ring stays put');
});

test('the cursor continues along the current surface behind a foreground pole', () => {
  const flat = surfaceRing(scene(null), wallBasis, 0.4);
  const pole = scene({ c0: 1030, c1: 1046, depth: 0.5 });
  const stopped = surfaceRing(pole, wallBasis, 0.4);
  const outlined = surfaceRing(pole, wallBasis, 0.4, 64, 20, (u: number) => u * W < 1030 || u * W >= 1046);
  assert.ok(stopped[0][0] * W < 1032, 'the paint footprint stops at the pole');
  assert.ok(Math.abs(outlined[0][0] - flat[0][0]) < 1 / W, 'the visible ring reaches the background beyond it');
  assert.deepEqual(outlined[0], outlined.at(-1), 'the ring stays closed');
  const occluded: boolean[] = [];
  surfaceRing(pole, wallBasis, 0.22, 64, 20, (u: number) => u * W < 1030 || u * W >= 1046, occluded);
  assert.equal(occluded[0], true, 'the right edge behind the pole is occluded');
  assert.equal(occluded[32], false, 'the visible left edge is solid');
  assert.equal(occluded.at(-1), occluded[0], 'the occlusion state wraps with the ring');
});

test('the depth brush distinguishes a foreground interruption from a floor sloping closer', () => {
  const deep = scene({ c0: 1030, c1: 1046, depth: 0.5 });
  const point = (x: number, y: number): [number, number] => [(x + 0.5) / W, (y + 0.5) / H];
  const wall = point(1028, 512);
  const pole = point(1035, 512);
  assert.equal(isDepthOccluder(deep, wall, pole), true);
  assert.equal(isDepthOccluder(deep, pole, wall), false);
  assert.equal(isDepthOccluder(deep, point(1024, 730), point(1024, 820)), false);
});

test('the background cursor keeps the ground normal beside and below a pole', () => {
  const dist = new Float32Array(W * H);
  const objects = new Uint8Array(W * H);
  for (let y = 550; y < H; y++) {
    const height = Math.sin(((y + 0.5) / H - 0.5) * Math.PI);
    dist.fill(1.7 / height, y * W, (y + 1) * W);
    if (y >= 680) continue;
    dist.fill(1.0 / height, y * W + 1030, y * W + 1050);
    objects.fill(1, y * W + 1030, y * W + 1050);
  }
  const deep: DepthFixture = { dist, objects, normals: computeNormals(dist), surface: new Float32Array() };
  for (const [x, y] of [[1029, 650], [1050, 650], [1040, 680]]) {
    const u = (x + 0.5) / W, v = (y + 0.5) / H;
    const original = deep.normals[normalIndex(u, v) + 1];
    assert.ok(original < 0.95, 'smoothing across the pole contaminates the original normal');
    const fixed = cursorSurfaceNormal(deep, u, v);
    assert.ok(fixed && fixed[1] > 0.99, 'the cursor measures the ground separately');
    const depthOnly = cursorSurfaceNormal({ ...deep, objects: undefined }, u, v);
    assert.ok(depthOnly && depthOnly[1] > 0.99, 'depth alone excludes the foreground from the normal');
  }
});

/** Paint a straight stroke along row 512 from column a to b; returns which columns of that row got paint. */
function stroke(deep: DepthFixture, a: number, b: number): (c: number) => boolean {
  const v = 512.5 / H, u = (c: number) => (c + 0.5) / W;
  const decal = SurfaceDecal.create(deep, u(a), v, (Math.PI / 2) / 800)!;
  const g = new GeodesicMap(deep, u(a), v, decal.basis);
  for (let c = a; c <= b; c += 2) { g.openTo(u(c), v); g.markNear(u(c), v, 6 * g.s); }
  g.fillSeams(g.paintBox);
  g.fillHoles(g.paintBox);
  return (c: number) => g.tex[((512 - g.i0) * g.RW + (c - g.j0)) * 4 + 2] > 0.5;
}

test('a stroke across the wall paints the wall either side of it', () => {
  const painted = stroke(scene(null), 1000, 1050);
  for (let c = 1002; c <= 1048; c++) assert.ok(painted(c), `col ${c}`);
});

for (const width of [2, 3, 4]) test(`a ${width} px pole in front of a painted wall stays bare`, () => {
  const painted = stroke(scene({ c0: 1024, c1: 1024 + width, depth: 0.75 }), 1000, 1050);
  for (let c = 1024; c < 1024 + width; c++) assert.ok(!painted(c), `pole col ${c} got paint`);
  assert.ok(painted(1010) && painted(1040), 'the wall on both sides is painted');
});

test('an object-started stroke stays inside its mask even when the depth is continuous', () => {
  const deep = scene(null);
  const objects = new Uint8Array(W * H);
  deep.objects = objects;
  for (let row = 500; row < 525; row++) {
    objects.fill(1, row * W + 1017, row * W + 1033);
    objects.fill(2, row * W + 1033, row * W + 1038);
  }
  objects[512 * W + 1024] = 0; // the gap fillers must also respect the silhouette

  const assisted = stroke(deep, 1020, 1042);
  assert.ok(assisted(1023) && assisted(1025));
  for (const column of [1016, 1024, 1033, 1040]) {
    assert.equal(assisted(column), false, `column ${column} lies outside the selected object`);
  }
  const around = stroke(deep, 1010, 1050);
  assert.ok(around(1016) && around(1040), 'the stroke resumes beyond the object');
  for (const column of [1017, 1023, 1025, 1033, 1037]) {
    assert.equal(around(column), false, `the background brush must leave the foreground bare at ${column}`);
  }
  const through = stroke({ ...deep, objects: undefined }, 1010, 1042);
  for (const column of [1016, 1024, 1033, 1040]) {
    assert.ok(through(column), `the depth brush should still reach column ${column}`);
  }
});

test('object snapping gives the pointer one pixel of tolerance across the panorama seam', () => {
  const objects = new Uint8Array(W * H);
  objects[512 * W] = 1;
  objects[512 * W + 1] = 2;
  const deep: DepthFixture = { objects, dist: new Float32Array(W * H).fill(4), surface: new Float32Array(), normals: new Float32Array() };
  const v = 512.5 / H, u = 0.5 / W;
  const geo = new GeodesicMap(deep, u, v, { P0: [0, 0, -4], n: [0, 0, 1], nSurf: [0, 0, 1], t1: [1, 0, 0], t2: [0, 1, 0], s: 0.01 });
  assert.deepEqual(geo.objectPoint(1 - u, v), [u, v]);
  assert.equal(geo.objectPoint(1 - 3 * u, v), null);
  assert.equal(geo.objectPoint(3 * u, v), null);
  geo.release();
});

test('gaps the brush mark skipped keep their own place on the sheet (no holes in the paint)', () => {
  const deep = scene(null), v = 512.5 / H, u = (c: number) => (c + 0.5) / W;
  const decal = SurfaceDecal.create(deep, u(1000), v, (Math.PI / 2) / 800)!;
  const g = new GeodesicMap(deep, u(1000), v, decal.basis);
  // a fast stroke: marks far apart, small, so they leave gaps between them for the fills
  for (let c = 1000; c <= 1060; c += 6) { g.openTo(u(c), v); g.markNear(u(c), v, 16 * g.s); }
  g.fillSeams(g.paintBox);
  g.fillHoles(g.paintBox);
  let worst = 0;
  for (let r = 500; r < 525; r++) for (let c = 1002; c < 1058; c++) {
    const t = (k: number) => ((r - g.i0) * g.RW + (k - g.j0)) * 4;
    if ([c - 1, c, c + 1].some((k) => g.tex[t(k) + 2] < 0.5)) continue;
    // on a flat wall the sheet is smooth: each pixel halfway between its neighbours
    worst = Math.max(worst, Math.abs(g.tex[t(c)] - (g.tex[t(c - 1)] + g.tex[t(c + 1)]) / 2), Math.abs(g.tex[t(c) + 1] - (g.tex[t(c - 1) + 1] + g.tex[t(c + 1) + 1]) / 2));
  }
  assert.ok(worst < 0.5, `a painted pixel is ${worst.toFixed(2)} decal px off its neighbours`);
});

test("a round pole's normals are the pole's, not the wall's behind it", () => {
  // a vertical cylinder (radius 0.15 m, axis 3 m ahead) in front of a wall 4 m ahead
  const R = 0.15, D = 3;
  const dist = new Float32Array(W * H);
  for (let i = 0; i < H; i++) {
    const lat = Math.PI / 2 - ((i + 0.5) / H) * Math.PI;
    for (let j = 0; j < W; j++) {
      const lon = ((j + 0.5) / W) * 2 * Math.PI - Math.PI;
      const dx = Math.cos(lat) * Math.sin(lon), dz = Math.cos(lat) * Math.cos(lon);
      let d = dz > 0.3 ? 4 / dz : 0;
      // ray (dx, dz) against the circle x^2 + (z - D)^2 = R^2 in the ground plane
      const a = dx * dx + dz * dz, b = -2 * dz * D, c = D * D - R * R, disc = b * b - 4 * a * c;
      if (disc > 0 && Math.abs(lat) < 0.3) { const t = (-b - Math.sqrt(disc)) / (2 * a); if (t > 0 && t < d) d = t; }
      dist[i * W + j] = d;
    }
  }
  const n = computeNormals(dist);
  let err = 0, count = 0;
  for (let y = 240; y < 272; y++) for (let x = 0; x < 1024; x++) {
    const i = y * 2 + 1, j = x * 2 + 1, d = dist[i * W + j];
    if (!(d > 0 && d < 3.5)) continue; // on the pole
    const lat = Math.PI / 2 - ((i + 0.5) / H) * Math.PI, lon = ((j + 0.5) / W) * 2 * Math.PI - Math.PI;
    const px = Math.cos(lat) * Math.sin(lon) * d, pz = Math.cos(lat) * Math.cos(lon) * d;
    const tx = px / R, tz = (pz - D) / R, tl = Math.hypot(tx, tz); // true normal: out from the axis
    const q = (y * 1024 + x) * 3;
    err += Math.acos(Math.max(-1, Math.min(1, (n[q] * tx + n[q + 2] * tz) / tl))) * 180 / Math.PI;
    count++;
  }
  assert.ok(count > 100, `pole pixels: ${count}`);
  assert.ok(err / count < 10, `mean normal error on the pole ${(err / count).toFixed(1)}°`);
});

test('a piece baked a little at a time is the same picture as baked at once', () => {
  class Picture {
    data: Uint8ClampedArray; width: number; height: number;
    constructor(width: number, height: number) { this.width = width; this.height = height; this.data = new Uint8ClampedArray(width * height * 4); }
  }
  const page = globalThis as unknown as Record<string, unknown>, was = { ImageData: page.ImageData, document: page.document };
  const canvas = () => ({ width: 0, height: 0, picture: null as Picture | null, getContext() { return { putImageData: (p: Picture) => { this.picture = p; } }; } });
  Object.assign(page, { ImageData: Picture, document: { createElement: canvas } });
  try {
    const paint = (steps: boolean) => {
      const g = new GeodesicMap(scene({ c0: 1030, c1: 1034, depth: 0.7 }), 0.5, 0.5, { ...wallBasis, n: [0, 0, -1], s: 0.0045 });
      for (let u = 0.5; u < 0.52; u += 0.002) { g.openTo(u, 0.5); g.markNear(u, 0.5, 20 * g.s); }
      const src = new Picture(400, 120);
      for (let i = 0; i < src.data.length; i++) src.data[i] = i % 4 === 3 ? 255 : (i * 7) % 256;
      const rect = { x0: 980, y0: 964, w: 400, h: 120 };
      let calls = 1;
      if (steps) { g.startBake(src, rect, null); while (!g.bakeSome(0)) calls++; } else g.bake(src, rect, null);
      const { canvas: c, ...place } = g.baked;
      return { place, pixels: Buffer.from((c as unknown as ReturnType<typeof canvas>).picture!.data), calls };
    };
    const once = paint(false), bits = paint(true);
    assert.ok(bits.calls > 20, 'it stopped in between');
    assert.ok(once.pixels.some((v) => v > 0), 'there is paint');
    assert.deepEqual(bits.place, once.place);
    assert.ok(bits.pixels.equals(once.pixels));
  } finally { Object.assign(page, was); }
});
