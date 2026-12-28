import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildSync } from 'esbuild';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const out = join(mkdtempSync(join(tmpdir(), 'snap-')), 'snap.mjs');
const { outputFiles } = buildSync({
  stdin: { contents: "export { snapEdges } from './client/src/deep/edgeSnap';", resolveDir: process.cwd(), loader: 'ts' },
  bundle: true, format: 'esm', platform: 'node', write: false, logLevel: 'silent',
});
writeFileSync(out, outputFiles[0].text);
const { snapEdges } = await import(out);

const w = 64, h = 32;

/** A dark box (depth 5) in front of a light wall (depth 9). The photo's edge is at column 30; the
 * depth's is blurred and a few px off: box to 26, in between at 27-28, wall from 29 on. */
function boxScene() {
  const dist = new Float32Array(w * h), rgb = new Uint8Array(w * h * 3);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const p = y * w + x;
    dist[p] = x <= 26 ? 5 : x === 27 ? 6.2 : x === 28 ? 7.6 : 9;
    const v = x < 30 ? 40 : 200, n = ((x * 7 + y * 13) % 9) - 4; // a little grain
    rgb[p * 3] = rgb[p * 3 + 1] = rgb[p * 3 + 2] = v + n;
  }
  return { dist, rgb };
}

test("a box's depth edge moves to its edge in the photo, with nothing in between", () => {
  const { dist, rgb } = boxScene();
  snapEdges(dist, rgb, w, h);
  for (const y of [5, 16, 26]) {
    for (let x = 20; x < 30; x++) assert.ok(Math.abs(dist[y * w + x] - 5) < 0.3, `box at x=${x}: ${dist[y * w + x]}`);
    for (let x = 30; x < 40; x++) assert.ok(Math.abs(dist[y * w + x] - 9) < 0.5, `wall at x=${x}: ${dist[y * w + x]}`);
  }
});

test('where the photo shows no edge, the in-between pixels join the side nearer in depth', () => {
  const { dist, rgb } = boxScene();
  rgb.fill(120);
  snapEdges(dist, rgb, w, h);
  const y = 16;
  assert.ok(Math.abs(dist[y * w + 27] - 5) < 0.3, `x=27: ${dist[y * w + 27]}`); // 6.2: nearer the box
  assert.ok(Math.abs(dist[y * w + 28] - 9) < 0.5, `x=28: ${dist[y * w + 28]}`); // 7.6: nearer the wall
  assert.equal(dist[y * w + 20], 5);
  assert.equal(dist[y * w + 35], 9);
});

test('a road getting farther (no jump between neighbours) is left alone, however busy its texture', () => {
  const dist = new Float32Array(w * h), rgb = new Uint8Array(w * h * 3);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const p = y * w + x;
    dist[p] = 3 * Math.pow(1.06, Math.min(x, w - 1 - x)); // 6% a px: steep, but no jump (and the same at both ends: the panorama wraps)
    rgb[p * 3] = rgb[p * 3 + 1] = rgb[p * 3 + 2] = (x * 37 + y * 11) % 2 ? 30 : 220;
  }
  const before = dist.slice();
  assert.equal(snapEdges(dist, rgb, w, h), 0);
  assert.deepEqual(dist, before);
});

test('the sky stays sky, and the skip mask is left alone', () => {
  const { dist, rgb } = boxScene();
  for (let y = 0; y < 4; y++) for (let x = 0; x < w; x++) dist[y * w + x] = 0;
  const skip = new Uint8Array(w * h);
  for (let x = 0; x < w; x++) skip[20 * w + x] = 1;
  const row20 = dist.slice(20 * w, 21 * w);
  snapEdges(dist, rgb, w, h, undefined, skip);
  for (let y = 0; y < 4; y++) for (let x = 0; x < w; x++) assert.equal(dist[y * w + x], 0);
  assert.deepEqual(dist.slice(20 * w, 21 * w), row20);
});
