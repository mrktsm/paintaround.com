/** What moderation looks at: drawings on the ground or sky are seen in shape, not stretched by the panorama. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PAINT_LAYER } from '../../shared/realtime.ts';
import { project, splitDrawings, viewOf } from '../../server/moderation.ts';
import { dab } from './helpers.ts';

const { width: W, height: H } = PAINT_LAYER;

/** paint a round spot on the ground (camera 1 above it) into a panorama-sized RGBA layer */
function groundSpot(ahead: number, radius: number) {
  const ink = Buffer.alloc(W * H * 4);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const lon = ((x + 0.5) / W - 0.5) * 2 * Math.PI, lat = (0.5 - (y + 0.5) / H) * Math.PI;
    if (lat >= 0) continue;
    const reach = Math.cos(lat) / -Math.sin(lat); // how far along the ground this ray lands
    const gx = reach * Math.sin(lon), gz = reach * Math.cos(lon);
    if (Math.hypot(gx, gz - ahead) < radius) ink[(y * W + x) * 4 + 3] = 255;
  }
  return ink;
}

/** the paint's bounding box in a projected picture (paint black on white) */
function paintBox(ink: Buffer) {
  const view = viewOf(ink);
  assert.ok(view, 'it gets a view');
  const rgb = Buffer.alloc(W * H * 3, 255);
  for (let i = 0; i < W * H; i++) if (ink[i * 4 + 3]) rgb.fill(0, i * 3, i * 3 + 3);
  const pic = project(rgb, view);
  let x0 = Infinity, x1 = -1, y0 = Infinity, y1 = -1, n = 0;
  for (let j = 0; j < view.height; j++) for (let i = 0; i < view.width; i++) {
    if (pic[(j * view.width + i) * 3] > 128) continue;
    n++; x0 = Math.min(x0, i); x1 = Math.max(x1, i); y0 = Math.min(y0, j); y1 = Math.max(y1, j);
  }
  return { w: x1 - x0 + 1, h: y1 - y0 + 1, fill: n / (view.width * view.height) };
}

test('a round spot on the ground right under the camera is seen round, not stretched', () => {
  const { w, h, fill } = paintBox(groundSpot(0.15, 0.4)); // reaches past the point straight down
  assert.ok(w / h > 0.8 && w / h < 1.25, `${w}x${h}`);
  assert.ok(fill > 0.25, `fills ${(fill * 100).toFixed(0)}%`);
});

test('a round spot on the ground a little ahead is seen round too', () => {
  const { w, h } = paintBox(groundSpot(1.2, 0.3));
  assert.ok(w / h > 0.6 && w / h < 1.6, `${w}x${h}`);
});

test('paint all the way around the horizon is too wide for one view', () => {
  const ink = Buffer.alloc(W * H * 4);
  for (let x = 0; x < W; x++) ink[((H / 2) * W + x) * 4 + 3] = 255;
  assert.equal(viewOf(ink), null);
});

test('strokes far apart across the panorama but close together on the ground are one drawing', async () => {
  const low = [await dab(0.1, 0.94, '#f00', 100), await dab(0.4, 0.94, '#f00', 100)];
  assert.equal((await splitDrawings(low)).length, 1);
  const level = [await dab(0.1, 0.5, '#f00', 100), await dab(0.4, 0.5, '#f00', 100)];
  assert.equal((await splitDrawings(level)).length, 2);
});
