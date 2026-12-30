import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { pack, packable, unpack } from '../../client/src/deep/packed.ts';

const PIXELS = 2048 * 1024;
const same = (a: ArrayBuffer, b: ArrayBuffer) => Buffer.from(a).equals(Buffer.from(b));

test('a packed depth or light file comes back exactly, whatever is in it', () => {
  for (const bytes of [PIXELS * 4, PIXELS * 6]) {
    const any = new Uint32Array(bytes / 4);
    let x = 12345;
    for (let i = 0; i < any.length; i++) any[i] = i % 7 ? (x = Math.imul(x, 1664525) + 1013904223) : i % 2 ? 0 : 0xffffffff; // every kind of number, NaN and infinity too
    assert.ok(same(unpack(pack(any.buffer)), any.buffer));
  }
});

test('packing makes a smooth surface a lot smaller', () => {
  const depth = new Float32Array(PIXELS);
  for (let i = 0; i < PIXELS; i++) depth[i] = i < PIXELS / 4 ? 0 : 4 / Math.cos(((i % 2048) / 2048 - 0.5) * 2);
  const plain = gzipSync(Buffer.from(depth.buffer)).length, packed = gzipSync(pack(depth.buffer)).length;
  assert.ok(packed < plain * 0.7, `${packed} against ${plain}`);
  assert.ok(same(unpack(pack(depth.buffer)), depth.buffer));
});

test('other files are left alone', () => {
  assert.equal(packable(PIXELS * 12), false);
  assert.throws(() => pack(new ArrayBuffer(100)));
});
