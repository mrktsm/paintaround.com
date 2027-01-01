import assert from 'node:assert/strict';
import { test } from 'node:test';
import { workOutSurfaces, type Surfaces } from '../../client/src/deep/surfaces.ts';
import { packSurfaces, unpackSurfaces } from '../../client/src/deep/surfacesPack.ts';

const W = 2048, H = 1024;
/** Flat ground with a round wall 8 m away, a pole before it, sky above; and a railing's bars, if asked. */
function place(railing: boolean): Float32Array {
  const d = new Float32Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const lat = Math.PI / 2 - ((y + 0.5) / H) * Math.PI, wall = 8 / Math.cos(lat), ground = lat < 0 ? -1.7 / Math.sin(lat) : Infinity;
    if (lat > 0.6) continue;
    d[y * W + x] = Math.min(wall, ground);
    if (x > 600 && x < 612 && lat > -0.5) d[y * W + x] = 3 / Math.cos(lat);
    if (railing && x > 1200 && x < 1400 && x % 6 < 2 && Math.abs(lat) < 0.2) d[y * W + x] = 4 / Math.cos(lat);
  }
  return d;
}
const worked = (railing: boolean): Surfaces => workOutSurfaces(place(railing), null, { clean: true, sheet: true });
/** The biggest angle between two maps of directions (degrees), straight up and down aside. */
function apart(a: Float32Array, b: Float32Array): number {
  let most = 0;
  for (let q = 40 * 1024 * 3; q < 472 * 1024 * 3; q += 3) most = Math.max(most, Math.hypot(a[q] - b[q], a[q + 1] - b[q + 1], a[q + 2] - b[q + 2]));
  return (most * 180) / Math.PI;
}

for (const railing of [false, true]) test(`packed surfaces come back as they were${railing ? ', with a railing' : ''}`, () => {
  const made = worked(railing), back = unpackSurfaces(packSurfaces(made));
  assert.equal(!!made.detailed, railing);
  assert.equal(!!back.detailed, railing);
  const pairs: [Float32Array, Float32Array][] = [[made.dist, back.dist]];
  if (railing) pairs.push([made.original!, back.original!]);
  for (const [a, b] of pairs) assert.ok(a.every((d, p) => Math.abs(b[p] - d) <= d * 1.3e-4), 'the depth, to a millimetre');
  assert.deepEqual(back.steps, made.steps);
  assert.ok(apart(back.normals, made.normals) < 0.7);
  assert.ok(apart(back.sheetNormals!, made.sheetNormals!) < 1.2);
  if (!railing) return;
  assert.deepEqual(back.detailed!.steps, made.detailed!.steps);
  assert.deepEqual(back.busy, made.busy);
  assert.ok(apart(back.detailed!.sheetNormals!, made.detailed!.sheetNormals!) < 1.2);
});

test('anything else is turned down', () => {
  assert.throws(() => unpackSurfaces(new Uint8Array(100)));
  const file = packSurfaces(worked(false));
  assert.throws(() => unpackSurfaces(file.subarray(0, file.length - 1)));
  assert.throws(() => packSurfaces({ ...worked(false), steps: undefined }));
});
