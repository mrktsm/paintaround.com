import assert from 'node:assert/strict';
import { test } from 'node:test';
import { smoothClutter } from '../../client/src/deep/clutter.ts';

const W = 256, H = 128;
const wall = () => new Float32Array(W * H).fill(10);

test('a railing in front of a far background becomes one surface', () => {
  const d = wall().fill(30);
  for (let y = 40; y < 90; y++) for (let x = 60; x < 200; x++) if (x % 5 < 2) d[y * W + x] = 8; // bars every 5 px
  smoothClutter(d, W, H);
  const row = Array.from({ length: 100 }, (_, i) => d[65 * W + 80 + i]);
  for (let i = 1; i < row.length; i++) assert.ok(Math.abs(row[i] - row[i - 1]) / Math.min(row[i], row[i - 1]) <= 0.12, `jump at ${i}: ${row[i - 1]} -> ${row[i]}`);
});

test('one pole in front of a wall keeps its edges', () => {
  const d = wall();
  for (let y = 0; y < H; y++) for (let x = 120; x < 126; x++) d[y * W + x] = 4;
  const before = d.slice();
  assert.equal(smoothClutter(d, W, H), 0);
  assert.deepEqual(d, before);
});

test('gaps of sky between leaves fill, the sky beside a roof does not', () => {
  const d = new Float32Array(W * H); // all sky
  for (let y = 70; y < H; y++) for (let x = 0; x < W; x++) d[y * W + x] = 10; // a roof, straight edge at y = 70
  for (let y = 10; y < 50; y++) for (let x = 20; x < 90; x++) if ((x * 7 + y * 13) % 9 > 1) d[y * W + x] = 6; // a canopy, gaps
  smoothClutter(d, W, H);
  assert.ok(d[30 * W + 55] > 0 && [...Array(24)].every((_, i) => d[(18 + i) * W + 55] > 0), "canopy holes filled (inside: its rim against open sky stays)");
  assert.ok([...Array(W)].every((_, x) => d[66 * W + x] === 0), 'sky above the roof left alone');
});
