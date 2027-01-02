import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gunzipSync, gzipSync } from 'node:zlib';
import { BASE_H, BASE_W, baseMap, joinLight, splitLight } from '../../client/src/deep/lightPack.ts';
import { SURFACE_H, SURFACE_W } from '../../client/src/deep/surfaceSize.ts';

const half = (h: number) => 2 ** ((h >> 10) - 15) * (1 + (h & 1023) / 1024);
/** Light from deep shade to full sun, all around. */
const light = (u: number, v: number) => Math.log(0.002) * v + Math.log(2.5) * (1 - v) + 0.2 * Math.sin(u * 2 * Math.PI);

test('a packed light comes back: its pictures as they were, its coarse part within 1%', () => {
  const base = Float32Array.from({ length: BASE_W * BASE_H }, (_, p) => light(((p % BASE_W) + 0.5) / BASE_W, (Math.floor(p / BASE_W) + 0.5) / BASE_H));
  const file = joinLight(base, new Uint8Array([1, 2, 3]), new Uint8Array([4, 5]), (b) => gzipSync(b)), parts = splitLight(file.buffer as ArrayBuffer);
  assert.deepEqual([[...parts.pattern], [...parts.tint]], [[1, 2, 3], [4, 5]]);
  const map = baseMap(gunzipSync(parts.base), parts.low, parts.high);
  assert.equal(map.length, SURFACE_W * SURFACE_H * 3);
  for (let y = 2; y < SURFACE_H - 2; y += 37) for (let x = 0; x < SURFACE_W; x += 41) {
    const p = (y * SURFACE_W + x) * 3, want = Math.exp(light((x + 0.5) / SURFACE_W, (y + 0.5) / SURFACE_H));
    assert.ok(Math.abs(half(map[p]) / want - 1) < 0.01, `${half(map[p])} for ${want} at ${x}, ${y}`);
    assert.ok(map[p] === map[p + 1] && map[p] === map[p + 2]);
  }
});

test('something else is turned down', () => {
  assert.throws(() => splitLight(new ArrayBuffer(4000)));
});
