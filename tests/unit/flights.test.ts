import assert from 'node:assert/strict';
import { test } from 'node:test';
import { looksAlong, pathInto } from '../../client/src/explore/divePath.ts';
import { RANK, smoothPath, tilesAlong } from '../../client/src/explore/tilePlan.ts';

const SCREEN = { w: 1440, h: 820 }, ROME: [number, number] = [12.4924, 41.8902];
const level = (tile: string) => Number(tile.split('/')[0]);
/** The tile a spot is on. */
const tileAt = ([lng, lat]: [number, number], z: number) => {
  const s = Math.sin((lat * Math.PI) / 180), n = 2 ** z;
  return `${z}/${Math.floor((0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * n)}/${Math.floor(((lng + 180) / 360) * n)}`;
};

test('standing still, the plan is the tiles on screen and a few coarser ones', () => {
  const look = { lng: ROME[0], lat: ROME[1], bearing: 0, metres: 2000 };
  const tiles = tilesAlong([{ at: 0, look }, { at: 1000, look }], SCREEN), levels = [...new Set(tiles.map((t) => level(t.tile)))].sort();
  assert.deepEqual(levels, [13, 15, 16]);
  for (const z of levels) assert.ok(tiles.some((t) => t.tile === tileAt(ROME, z)), `the middle at level ${z}`);
  const finest = tiles.filter((t) => level(t.tile) === 16).length;
  assert.ok(finest >= 24 && finest <= 60, `${finest} tiles on screen`);
  assert.ok(tiles.every((t, k) => !k || tiles[k - 1].rank <= t.rank), 'what matters most first');
});

test('across the date line, the tiles of both sides', () => {
  const look = { lng: 179.999, lat: -17, bearing: 0, metres: 3000 }, tiles = tilesAlong([{ at: 0, look }], SCREEN);
  const columns = tiles.filter((t) => level(t.tile) === 15).map((t) => Number(t.tile.split('/')[2]));
  assert.ok(columns.includes(0) && columns.includes(2 ** 15 - 1));
  assert.ok(columns.every((x) => x >= 0 && x < 2 ** 15));
});

test('a flight is over the place at its end, and never rushes', () => {
  const u = 400, w0 = 3, w1 = 2, { length, at } = smoothPath(w0, w1, u);
  assert.ok(Math.abs(at(0)[0]) < 1e-9 && Math.abs(at(0)[1] - w0) < 1e-9);
  assert.ok(Math.abs(at(length)[0] - u) < 1e-6 && Math.abs(at(length)[1] - w1) < 1e-6);
  let most = 0;
  for (let k = 1; k <= 200; k++) { const a = at((length * (k - 1)) / 200), b = at((length * k) / 200); most = Math.max(most, (b[0] - a[0]) / b[1] / (length / 200)); }
  assert.ok(most < 1.1, `${most.toFixed(2)} screens of ground for each step`);
});

test('a dive ends at eye level in the place, facing the way it was asked to', () => {
  const start = { lng: ROME[0] + 0.01, lat: ROME[1] - 0.006, alt: 4000, bearing: 20, pitch: 0 };
  for (const onScreen of [true, false]) {
    const path = pathInto(ROME, start, { onScreen, bearing: 350 }), a = path.at(0), b = path.at(1);
    assert.ok(Math.abs(a.lng - start.lng) < 1e-6 && Math.abs(a.lat - start.lat) < 1e-6 && Math.abs(a.alt - 4000) < 1, 'from where the map is');
    assert.ok(Math.abs(b.lng - ROME[0]) < 1e-7 && Math.abs(b.lat - ROME[1]) < 1e-7);
    assert.ok(b.alt < 3 && b.pitch > 89.9);
    assert.ok(Math.abs(b.bearing + 10) < 1e-6, 'the short way round');
    let high = Infinity;
    for (let s = 0.5; s <= 1; s += 0.01) { const { alt } = path.at(s); assert.ok(alt <= high + 1e-9, 'only down'); high = alt; }
  }
});

test('everything a dive passes over is planned for, and the last of it matters most', () => {
  const start = { lng: ROME[0] + 0.004, lat: ROME[1], alt: 3000, bearing: 0, pitch: 0 }, path = pathInto(ROME, start, { onScreen: true });
  const looks = looksAlong(path, 0, 1, path.ms, path.easing, 37), tiles = tilesAlong(looks, SCREEN);
  const planned = new Map(tiles.map((t) => [t.tile, t]));
  for (const z of [14, 16, 18, 19]) assert.ok(planned.has(tileAt(ROME, z)), `the place at level ${z}`);
  assert.equal(planned.get(tileAt(ROME, 19))!.rank, RANK.full);
  assert.ok(tiles.length < 400, `${tiles.length} tiles`);
});
