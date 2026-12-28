import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OneEuro } from '../../client/src/drawing/oneEuro.ts';

// a pointer at 120 Hz
const run = (f: OneEuro, pts: [number, number][]) => pts.map(([x, y], i) => f.filter(x, y, i * (1000 / 120)));

test('a slow, shaky line comes out much steadier', () => {
  const raw = Array.from({ length: 240 }, (_, i): [number, number] => [100 + i * 0.5, 200 + (i % 2 ? 1.5 : -1.5)]);
  const out = run(new OneEuro(), raw).slice(20);
  const wobble = Math.max(...out.map((p) => Math.abs(p[1] - 200)));
  assert.ok(wobble < 0.6, `wobble ${wobble.toFixed(2)} px (raw 1.5)`);
});

test('a fast stroke barely lags', () => {
  const raw = Array.from({ length: 60 }, (_, i): [number, number] => [100 + i * 15, 300]); // 1800 px/s
  const out = run(new OneEuro(), raw);
  const lag = raw.at(-1)![0] - out.at(-1)![0];
  assert.ok(lag < 15, `lag ${lag.toFixed(1)} px (one sample is 15)`);
});

test('the first point is where the pointer is', () => {
  assert.deepEqual(new OneEuro().filter(10, 20, 0), [10, 20]);
});
