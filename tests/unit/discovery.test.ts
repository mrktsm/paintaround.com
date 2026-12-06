import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cityOrder, cityShares, homeFromTimeZone, placeWeight, weightedOrder, worldCities, type CityInfo, type Signals } from '../../client/src/explore/discovery.ts';

const DAY = 86_400_000;
const plain: Signals = { live: 0, great: 0, sinceVisit: Infinity, age: Infinity, drawn: true };
const city = (name: string, lat: number, lng: number, size = 3, live = 0): CityInfo => ({ city: name, lat, lng, size, live, great: 0 });
const cities = [city('Rome', 41.9, 12.5, 15), city('Berlin', 52.5, 13.4, 8), city('Shanghai', 31.2, 121.5, 2), city('Portland', 45.5, -122.7, 1), city('Cape Town', -33.9, 18.4, 3)];

test('city shares add up to 1 and every city keeps a chance', () => {
  for (const home of [null, { lat: 30, lng: 120 }]) {
    const shares = cityShares(cities, home);
    assert.ok(Math.abs([...shares.values()].reduce((a, b) => a + b, 0) - 1) < 1e-9);
    for (const s of shares.values()) assert.ok(s > 0.01);
  }
});

test('someone drawing right now draws about half of arrivals, not all of them', () => {
  const live = cities.map(c => (c.city === 'Berlin' ? { ...c, live: 1 } : c));
  const share = cityShares(live, null).get('Berlin')!;
  assert.ok(share > 0.5 && share < 0.75, String(share));
});

test('near you counts, and a big city does not win on size alone', () => {
  const fromShanghai = cityShares(cities, { lat: 30, lng: 120 });
  const fromNowhere = cityShares(cities, null);
  assert.ok(fromShanghai.get('Shanghai')! > 3 * fromNowhere.get('Shanghai')!);
  assert.ok(fromNowhere.get('Rome')! < 0.4); // 15 of 29 places, but well under half the arrivals
});

test('a place you just opened steps back for a few days, unless someone is drawing there', () => {
  assert.ok(placeWeight({ ...plain, sinceVisit: 0 }) < 0.3 * placeWeight(plain));
  assert.ok(placeWeight({ ...plain, sinceVisit: 14 * DAY }) > 0.9 * placeWeight({ ...plain, sinceVisit: 1e15 }));
  assert.ok(placeWeight({ ...plain, sinceVisit: 0, live: 1 }) > placeWeight(plain) * 3);
});

test('new places and blank walls get a lift', () => {
  assert.ok(placeWeight({ ...plain, age: 0 }) > 1.5 * placeWeight(plain));
  assert.ok(placeWeight({ ...plain, drawn: false }) > placeWeight(plain));
});

test("a city's list keeps the 2nd and 3rd spots for a place you haven't opened and a blank one", () => {
  const ps = Array.from({ length: 10 }, (_, i) => ({ id: `p${i}`, city: 'X', lat: 0, lng: 0 }));
  const sig = (p: { id: string }): Signals => ({ ...plain, sinceVisit: p.id === 'p9' ? Infinity : 5 * DAY, drawn: p.id !== 'p8' });
  for (let k = 0; k < 20; k++) {
    const order = cityOrder(ps, sig, k / 20 + 0.01);
    assert.equal(order.length, 10);
    const second = order.slice(1, 3).map(p => p.id);
    if (order[0].id !== 'p9') assert.ok(second.includes('p9'));
    if (order[0].id !== 'p8') assert.ok(second.includes('p8'));
  }
});

test('the order is fixed within a visit and changes between visits', () => {
  const items = Array.from({ length: 30 }, (_, i) => ({ id: `i${i}` }));
  const a = weightedOrder(items, () => 1, 0.3).map(i => i.id).join();
  assert.equal(weightedOrder(items, () => 1, 0.3).map(i => i.id).join(), a);
  assert.notEqual(weightedOrder(items, () => 1, 0.7).map(i => i.id).join(), a);
});

test('"around the world" spreads over continents before repeating one', () => {
  const picks = worldCities(cities, 'Rome', 4, 0.5);
  assert.equal(picks.length, 4);
  assert.ok(!picks.some(c => c.city === 'Rome'));
  assert.ok(new Set(picks.map(c => c.city)).size === 4);
  assert.ok(picks.some(c => c.city === 'Shanghai') && picks.some(c => c.city === 'Portland') && picks.some(c => c.city === 'Cape Town'));
});

test('home from the time zone', () => {
  assert.deepEqual(homeFromTimeZone('America/New_York', -300), { lat: 38, lng: -75 });
  assert.equal(homeFromTimeZone('America/Sao_Paulo', -180)!.lat, -20);
  assert.deepEqual(homeFromTimeZone('Asia/Shanghai', 480), { lat: 30, lng: 120 });
  assert.equal(homeFromTimeZone('UTC', 0), null);
  assert.equal(homeFromTimeZone(undefined, 0), null);
});
