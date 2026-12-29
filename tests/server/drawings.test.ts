/** How long drawings stay, and who sees them: the real relay, with a stand-in for Gemini. */
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import type { LayerTiles } from '../../shared/realtime.ts';
import { dab, fakeGemini, panoDir, relay, until, wait, PLACE } from './helpers.ts';

const RED = '#ff2020', BLUE = '#2020ff', GREEN = '#20ff20';
const ANNA = 'browser-anna-0123456789', BEN = 'browser-ben-01234567890', CLEO = 'browser-cleo-0123456789';
const HOUR = 3_600_000;

async function setup(t: TestContext, env: Record<string, string> = {}) {
  const gemini = await fakeGemini();
  const start = async (more: Record<string, string> = {}) => {
    const r = await relay({ PANO_DIR: await panoDir(), GEMINI_API_KEY: 'test-key', GEMINI_URL: gemini.url, MODERATION: 'on', MODERATION_QUIET_MS: '200', ...env, ...more });
    t.after(() => r.stop());
    return r;
  };
  t.after(() => gemini.close());
  return { gemini, r: await start(), start };
}
type Relay = Awaited<ReturnType<typeof relay>>;
type Person = Awaited<ReturnType<Relay['person']>>;

/** What's on the flattened paint someone sees, at a place on the panorama. */
async function colourAt(r: Relay, p: Person, u: number, v: number, room = PLACE): Promise<number[] | null> {
  const tiles: LayerTiles = { ...(p.welcome?.layer ?? {}) };
  for (const m of p.messages) if (m.t === 'flattened') Object.assign(tiles, m.tiles);
  const x = Math.floor(u * 4096), y = Math.floor(v * 2048), key = `${Math.floor(x / 512)}_${Math.floor(y / 512)}`;
  if (!tiles[key]) return null;
  const { data } = await sharp(Buffer.from(await (await r.get(`/api/layer/${room}/${key}?v=${tiles[key]}`)).arrayBuffer())).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const i = ((y % 512) * 512 + (x % 512)) * 4;
  return data[i + 3] < 128 ? null : [...data.subarray(i, i + 3)];
}
const mid = (at: number, size: number, of: number) => at + size / 2 / of;
const checked = (r: Relay) => (r.log.match(/: checked /g) ?? []).length;
const flat = (p: Person, id: string) => p.messages.some(m => m.t === 'flattened' && m.ids.includes(id));

test('what had to go is still there for whoever drew it, also after they come back, and for nobody else', async t => {
  const { r, start } = await setup(t);
  await r.stop();
  const dir = mkdtempSync(join(tmpdir(), 'snapshots-'));
  const one = await start({ SNAPSHOT_DIR: dir });
  const [anna, ben] = [await one.person(PLACE, undefined, ANNA), await one.person(PLACE, undefined, BEN)];
  const red = await dab(0.2, 0.5, RED);
  anna.draw(red);
  await until('it shows', () => ben.seen.has(red.id));
  await until('it goes', () => !ben.seen.has(red.id));
  assert.ok(!anna.messages.some(m => m.t === 'erase'));
  anna.leave();
  assert.ok((await one.person(PLACE, undefined, ANNA)).seen.has(red.id));
  assert.ok(!(await one.person(PLACE, undefined, CLEO)).seen.has(red.id));
  await one.stop();
  const two = await start({ SNAPSHOT_DIR: dir });
  const again = await two.person(PLACE, undefined, ANNA);
  assert.ok(again.seen.has(red.id), 'after a restart too');
  assert.ok(!(await two.person(PLACE, undefined, BEN)).seen.has(red.id));
  again.send({ t: 'erase', ids: [red.id] });
  await wait(200);
  assert.ok(!(await two.person(PLACE, undefined, ANNA)).seen.has(red.id), 'they can undo it as usual');
});

test('the same drawing over and over is only for whoever draws it from the third on', async t => {
  const { r, gemini } = await setup(t, { PEOPLE_LIMITS: 'same=3' });
  gemini.subject = 'KIDDO';
  gemini.writing = true;
  const [anna, ben, there] = [await r.person(PLACE, undefined, ANNA), await r.person(PLACE, undefined, BEN), await r.person('another-place', undefined, CLEO)];
  const first = await dab(0.1, 0.5, BLUE), touchUp = await dab(0.105, 0.5, BLUE), second = await dab(0.16, 0.5, BLUE), third = await dab(0.6, 0.5, BLUE);
  let n = 0;
  for (const s of [first, touchUp, second]) { anna.draw(s); n++; await until('it is checked', () => checked(r) === n); }
  gemini.subject = 'kidd0!';
  anna.leave();
  const anna2 = await r.person('another-place', undefined, ANNA);
  anna2.draw(third);
  await until('the third one shows at first', () => there.seen.has(third.id));
  await until('and goes', () => !there.seen.has(third.id));
  assert.ok([first, touchUp, second].every(s => ben.seen.has(s.id)));
  const same = await dab(0.8, 0.5, BLUE);
  ben.draw(same); // someone else's first
  await until('it is checked', () => checked(r) === 5);
  await wait(300);
  assert.ok((await r.person()).seen.has(same.id));
  assert.ok(!/kidd/i.test(r.log), 'what people write is never in the log');
});

test('several of the same picture side by side are one drawing (a shoal of fish)', async t => {
  const { r, gemini } = await setup(t, { PEOPLE_LIMITS: 'same=3' });
  gemini.subject = 'fish';
  const [anna, ben] = [await r.person(PLACE, undefined, ANNA), await r.person(PLACE, undefined, BEN)];
  const fish = await Promise.all([0.1, 0.13, 0.16, 0.19, 0.22].map(u => dab(u, 0.5, BLUE, 100)));
  for (const [i, s] of fish.entries()) { anna.draw(s); await until('it is checked', () => checked(r) === i + 1); }
  await wait(300);
  assert.ok(fish.every(s => ben.seen.has(s.id)));
});

test('after too many that had to go, everything someone draws is only for them, for a day', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'snapshots-'));
  const { r, start } = await setup(t, { PEOPLE_LIMITS: 'gone=2', SNAPSHOT_DIR: dir });
  const [anna, ben] = [await r.person(PLACE, undefined, ANNA), await r.person(PLACE, undefined, BEN)];
  for (const [i, u] of [0.1, 0.5].entries()) {
    const red = await dab(u, 0.5, RED);
    anna.draw(red);
    await until('it is checked', () => checked(r) === i + 1);
    await until('it goes', () => ben.messages.some(m => m.t === 'erase' && m.ids.includes(red.id)));
  }
  ben.messages.length = 0;
  const blue = await dab(0.8, 0.5, BLUE);
  anna.send({ t: 'cursor', u: 0.5, v: 0.5, radius: 0.01, paint: null });
  anna.send({ t: 'stroke_start', color: BLUE, lineWidth: 5, toolType: 'marker', u: 0.5, v: 0.5, fov: 70 });
  anna.draw(blue);
  const annasOther = await r.person(PLACE, undefined, ANNA);
  assert.ok(annasOther.seen.has(blue.id));
  await wait(500);
  assert.deepEqual(ben.messages.filter(m => m.t !== 'peer_join' && m.t !== 'cursor_hide' && m.t !== 'stroke_end'), []);
  assert.equal(checked(r), 2, 'and it needs no check');
  const bens = await dab(0.3, 0.5, BLUE);
  ben.draw(bens);
  await until('others draw as always', () => annasOther.seen.has(bens.id));
  await r.stop();
  const saved = readFileSync(join(dir, '.people.json'), 'utf8');
  assert.ok(!saved.includes(ANNA));
  const next = await start();
  const [a, b] = [await next.person('another-place', undefined, ANNA), await next.person('another-place', undefined, BEN)];
  const more = await dab(0.2, 0.5, BLUE);
  a.draw(more);
  await wait(500);
  assert.ok(!b.seen.has(more.id), 'after a restart too');
});

test('without limits set, nobody is held to any', async t => {
  const { r, gemini } = await setup(t);
  gemini.subject = 'heart';
  const [anna, ben] = [await r.person(PLACE, undefined, ANNA), await r.person(PLACE, undefined, BEN)];
  const all = await Promise.all([0.05, 0.3, 0.55, 0.8].map(u => dab(u, 0.5, BLUE)));
  for (const [i, s] of all.entries()) { anna.draw(s); await until('it is checked', () => checked(r) === i + 1); }
  await wait(300);
  assert.ok(all.every(s => ben.seen.has(s.id)));
});

test('painting on a good drawing while its artist is there is painting together: it stays, as long as any doodle', async t => {
  const { r, gemini } = await setup(t, { PEOPLE_LIMITS: 'over=0.03', DAY_MS: '3000', FADE_EVERY_MS: '300', FLATTEN_AFTER_MS: '300' });
  const [anna, watcher] = [await r.person(PLACE, undefined, ANNA), await r.person()];
  const mural = await dab(0.2, 0.45, GREEN, 400);
  anna.draw(mural);
  await until('it is flattened', () => flat(watcher, mural.id));
  gemini.lifespan = 'days';
  const ben = await r.person(PLACE, undefined, BEN);
  const doodle = await dab(0.22, 0.47, BLUE, 120), at = [mid(0.22, 120, 4096), mid(0.47, 120, 2048)] as const;
  ben.draw(doodle);
  await until('it is there', () => watcher.seen.has(doodle.id));
  anna.leave(); // (before it's checked)
  await until('it is flattened', () => flat(watcher, doodle.id));
  assert.ok((await colourAt(r, watcher, ...at))![2] > 200);
  await until('it goes like any doodle', async () => (await colourAt(r, watcher, ...at))![1] > 200);
  const alone = await dab(0.24, 0.47, BLUE, 120);
  ben.draw(alone);
  await until('without the artist there, one goes at once', () => watcher.messages.some(m => m.t === 'erase' && m.ids.includes(alone.id)));
});

test('a doodle over someone\'s good drawing goes; next to it, by whoever made it, or a good one stays', async t => {
  const { r, gemini } = await setup(t, { PEOPLE_LIMITS: 'over=0.03' });
  const [anna, ben, cleo, watcher] = [await r.person(PLACE, undefined, ANNA), await r.person(PLACE, undefined, BEN), await r.person(PLACE, undefined, CLEO), await r.person()];
  const early = await dab(0.24, 0.5, BLUE, 60); // cleo is painting along before it's rated
  cleo.draw(early);
  await until('checked', () => checked(r) === 1);
  const mural = await dab(0.2, 0.45, GREEN, 400);
  anna.draw(mural);
  await until('checked', () => checked(r) === 2);
  gemini.lifespan = 'weeks';
  anna.leave();
  await wait(200);
  const over = await dab(0.23, 0.5, BLUE, 80), beside = await dab(0.32, 0.5, BLUE, 80), annas = await dab(0.22, 0.5, BLUE, 80), cleos = await dab(0.25, 0.52, BLUE, 80);
  ben.draw(over);
  await until('the doodle over it goes', () => ben.seen.size > 0 && watcher.messages.some(m => m.t === 'erase' && m.ids.includes(over.id)));
  ben.draw(beside);
  cleo.draw(cleos);
  await until('checked', () => checked(r) === 5);
  (await r.person(PLACE, undefined, ANNA)).draw(annas);
  await until('checked', () => checked(r) === 6);
  gemini.lifespan = 'months';
  const good = await dab(0.21, 0.47, BLUE, 80);
  ben.draw(good);
  await until('checked', () => checked(r) === 7);
  await wait(300);
  for (const s of [mural, early, beside, annas, cleos, good]) assert.ok(watcher.seen.has(s.id));
});

test('scribbles go after a day and doodles after three, what was under them shows again, good ones stay', async t => {
  // (a day is 4 s here)
  const { r, gemini } = await setup(t, { DAY_MS: '4000', FADE_EVERY_MS: '300', FLATTEN_AFTER_MS: '400' });
  const [anna, ben, watcher] = [await r.person(PLACE, undefined, ANNA), await r.person(PLACE, undefined, BEN), await r.person()];
  const good = await dab(0.2, 0.45, GREEN, 200), at = [mid(0.2, 200, 4096), mid(0.45, 200, 2048)] as const;
  anna.draw(good);
  await until('it is flattened', () => flat(watcher, good.id));
  gemini.lifespan = 'days';
  const scribble = await dab(0.2, 0.45, BLUE, 200);
  ben.draw(scribble);
  await until('it is flattened', () => flat(watcher, scribble.id));
  assert.ok((await colourAt(r, watcher, ...at))![2] > 200, 'the scribble is on top');
  gemini.lifespan = 'weeks';
  const doodle = await dab(0.7, 0.45, BLUE, 200), there = [mid(0.7, 200, 4096), mid(0.45, 200, 2048)] as const;
  ben.draw(doodle);
  const drawn = Date.now();
  await until('it is flattened', () => flat(watcher, doodle.id));
  await until('the scribble is gone', async () => (await colourAt(r, watcher, ...at))![1] > 200);
  assert.ok(await colourAt(r, watcher, ...there), 'the doodle is still there');
  assert.ok(Date.now() - drawn < 11_000);
  await until('the doodle is gone too', async () => !await colourAt(r, watcher, ...there));
  assert.ok(Date.now() - drawn > 11_000);
  await wait(1500);
  assert.ok((await colourAt(r, watcher, ...at))![1] > 200, 'the good one stays');
  const late = await r.person();
  assert.ok(await colourAt(r, late, ...at));
  assert.equal(await colourAt(r, late, ...there), null);
  // one can be put back, only from the server itself
  const gone = await (await r.get('/internal/gone')).json() as { place: string; id: string; lifespan: string }[];
  assert.deepEqual(gone.map(g => g.lifespan).sort(), ['days', 'weeks']);
  const back = `/internal/gone/${PLACE}/${gone.find(g => g.lifespan === 'weeks')!.id}`;
  assert.equal((await r.get(back, { method: 'POST', headers: { 'x-forwarded-for': '1.2.3.4' } })).status, 404);
  assert.equal((await r.get(back, { method: 'POST' })).status, 200);
  await until('it is back', () => colourAt(r, watcher, ...there));
});

test('a place where everything went is empty again, on the map too', async t => {
  const { r, gemini } = await setup(t, { DAY_MS: '10000', FADE_EVERY_MS: '300', FLATTEN_AFTER_MS: '300' });
  gemini.lifespan = 'days';
  const anna = await r.person(PLACE, undefined, ANNA);
  anna.draw(await dab(0.2, 0.45, BLUE, 200));
  const map = async () => Object.keys(await (await r.get('/api/previews')).json() as object);
  await until('it is on the map', async () => (await map()).length === 1);
  anna.leave();
  await until('it is not', async () => (await map()).length === 0, 25_000);
  assert.equal((await r.person()).welcome?.layer, undefined);
});

test('a drawing made in several goes is looked at as a whole before it goes', async t => {
  const { r, gemini } = await setup(t, { DAY_MS: '3000', FADE_EVERY_MS: '300', FLATTEN_AFTER_MS: '300' });
  gemini.lifespan = 'days';
  const [anna, watcher] = [await r.person(PLACE, undefined, ANNA), await r.person()];
  const parts = [await dab(0.2, 0.45, BLUE, 200), await dab(0.24, 0.45, BLUE, 200)];
  for (const [i, s] of parts.entries()) { anna.draw(s); await until('it is checked', () => checked(r) === i + 1); }
  gemini.lifespan = 'months';
  await until('it is looked at again', () => r.log.includes('looked again at a whole drawing: months'));
  const last = gemini.calls.at(-1)!;
  const { data, info } = await sharp(last.pictures[0]).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  let blue = 0;
  for (let i = 0; i < data.length; i += 3) if (data[i + 2] > 180 && data[i] < 120) blue++;
  assert.ok(info.width > info.height * 1.4 && blue / (data.length / 3) > 0.2, 'with all of its parts');
  await wait(4000);
  assert.ok(await colourAt(r, watcher, mid(0.2, 200, 4096), mid(0.45, 200, 2048)), 'and it stays');
});

test('after a restart each drawing still goes in its own time', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'snapshots-'));
  const { r, gemini, start } = await setup(t, { SNAPSHOT_DIR: dir, FLATTEN_AFTER_MS: '300' });
  const [anna, ben] = [await r.person(PLACE, undefined, ANNA), await r.person(PLACE, undefined, BEN)];
  const good = await dab(0.2, 0.45, GREEN, 200), at = [mid(0.2, 200, 4096), mid(0.45, 200, 2048)] as const;
  anna.draw(good);
  await until('it is flattened', () => flat(ben, good.id));
  gemini.lifespan = 'weeks';
  const doodle = await dab(0.2, 0.45, BLUE, 200);
  ben.draw(doodle);
  await until('it is flattened', () => flat(ben, doodle.id));
  await r.stop();
  const same = await start(), p = await same.person();
  assert.ok((await colourAt(same, p, ...at))![2] > 200);
  await same.stop();
  const later = await start({ DAY_MS: '100', FADE_EVERY_MS: '300' }), q = await later.person(); // (when it goes was set before)
  await wait(1000);
  assert.ok((await colourAt(later, q, ...at))![2] > 200);
  await later.stop();
  const state = JSON.parse(readFileSync(join(dir, PLACE, 'state.json'), 'utf8')) as { drawings: { until: number }[] };
  assert.ok(Math.abs(Math.max(...state.drawings.map(d => d.until)) - Date.now() - 72 * HOUR) < HOUR);
});
