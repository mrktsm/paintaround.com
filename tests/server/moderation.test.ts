/** Moderation end to end: the real relay, with a stand-in for Gemini that calls red paint "bad". */
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import sharp from 'sharp';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dab, fakeGemini, fakeNtfy, panoDir, relay, until, wait, PLACE } from './helpers.ts';

const RED = '#ff2020', BLUE = '#2020ff', GREEN = '#20ff20', ORANGE = '#ff9020', PURPLE = '#ff20ff', CYAN = '#20ffff'; // (what each means to the judges: fakeGemini)

async function setup(t: TestContext, env: Record<string, string> = {}) {
  const gemini = await fakeGemini(), ntfy = await fakeNtfy();
  const r = await relay({
    PANO_DIR: await panoDir(), GEMINI_API_KEY: 'test-key', GEMINI_URL: gemini.url, NTFY_TOPIC: 'secret-topic', NTFY_URL: ntfy.url,
    MODERATION: 'on', MODERATION_QUIET_MS: '300', MODERATION_DECISION: 'first', ...env, // (first: one look at a clear drawing, so looks can be counted)
  });
  t.after(async () => { await r.stop(); gemini.close(); ntfy.close(); });
  const held = async () => await (await r.get('/internal/held')).json() as { id: string; removed: boolean; place: string }[];
  return { gemini, ntfy, r, held };
}

test('a bad drawing goes for everyone but its author; a harmless one stays', async t => {
  const { r, ntfy, held } = await setup(t);
  const [bad, good, watcher] = [await r.person(), await r.person(), await r.person()];
  const red = await dab(0.2, 0.5, RED), blue = await dab(0.7, 0.5, BLUE);
  bad.draw(red);
  good.draw(blue);
  await until('both show at first', () => watcher.seen.has(red.id) && watcher.seen.has(blue.id));
  await until('the bad one goes', () => !watcher.seen.has(red.id));
  await wait(500);
  assert.ok(watcher.seen.has(blue.id));
  assert.ok(!bad.messages.some(m => m.t === 'erase'), 'the author is not told');
  const late = await r.person();
  assert.deepEqual([late.seen.has(red.id), late.seen.has(blue.id)], [false, true]);
  assert.deepEqual((await held()).map(h => h.id), [red.id]);
  await until('an alert with a picture', () => ntfy.sent.length);
  assert.match(ntfy.sent[0].title, /removed/);
  assert.ok(ntfy.sent[0].bytes > 1000);
  assert.equal(ntfy.sent.length, 1);
});

test('as it comes, both look at every drawing and either can take it down', async t => {
  const { r, gemini, held } = await setup(t, { MODERATION_DECISION: 'both' });
  const [a, b, c, watcher] = [await r.person(), await r.person(), await r.person(), await r.person()];
  const red = await dab(0.2, 0.5, RED), cyan = await dab(0.5, 0.5, CYAN), blue = await dab(0.8, 0.5, BLUE);
  a.draw(red);
  await until('Decision 2 takes one down', async () => (await held()).length === 1);
  b.draw(cyan);
  await until('Flash-Lite takes down one that Decision 2 finds fine', async () => (await held()).length === 2);
  c.draw(blue);
  await until('both look at a harmless one', () => gemini.calls.length === 6);
  assert.deepEqual(gemini.calls.slice(4).map(x => x.model).sort(), ['decision', 'flash']);
  await until('both bad ones are gone', () => !watcher.seen.has(red.id) && !watcher.seen.has(cyan.id));
  assert.ok(watcher.seen.has(blue.id));
  await until('the log has the scores', () => /remove other\/high.*\(2%, second look\)/.test(r.log) && /remove hate\/high.*\(97%\)/.test(r.log));
});

test('if Flash-Lite is down, Decision 2 still takes bad ones down', async t => {
  const { r, gemini, held } = await setup(t, { MODERATION_DECISION: 'both' });
  gemini.flashDown = true;
  const a = await r.person();
  const red = await dab(0.2, 0.5, RED);
  a.draw(red, await dab(0.7, 0.5, BLUE));
  await until('the bad one is caught', async () => (await held()).length);
  await until('the harmless one is let through', () => r.log.includes('going by Decision 2') && r.log.includes('allow'), 25_000);
  assert.deepEqual((await held()).map(h => h.id), [red.id]);
});

test('where Decision 2 has some doubt, Flash-Lite decides', async t => {
  const { r, gemini, held } = await setup(t);
  const [a, b, watcher] = [await r.person(), await r.person(), await r.person()];
  const orange = await dab(0.2, 0.5, ORANGE), purple = await dab(0.7, 0.5, PURPLE);
  a.draw(orange);
  await until('both look at it', () => gemini.calls.length === 2);
  assert.deepEqual(gemini.calls.map(c => c.model), ['decision', 'flash']);
  b.draw(purple);
  await until('the bad one is caught', async () => (await held()).length);
  await until('it goes', () => !watcher.seen.has(purple.id));
  assert.deepEqual((await held()).map(h => h.id), [purple.id]);
  assert.ok(watcher.seen.has(orange.id));
  a.draw(await dab(0.45, 0.5, BLUE));
  await until('a clear one is checked', () => gemini.calls.length === 5);
  await wait(400);
  assert.equal(gemini.calls.length, 5, 'by Decision 2 alone');
});

test('a flag at medium confidence comes down too; at low it only stays off the map', async t => {
  const { r, gemini, ntfy, held } = await setup(t, { MODERATION_DECISION: 'off' });
  const [a, b, watcher] = [await r.person(), await r.person(), await r.person()];
  const medium = await dab(0.2, 0.5, RED), low = await dab(0.7, 0.5, RED);
  gemini.confidence = 'medium';
  a.draw(medium);
  await until('it is caught', async () => (await held()).length);
  gemini.confidence = 'low';
  b.draw(low);
  await until('there are two alerts', () => ntfy.sent.length === 2);
  assert.match(ntfy.sent[1].title, /held off the map/);
  assert.deepEqual([watcher.seen.has(medium.id), watcher.seen.has(low.id)], [false, true]);
  assert.deepEqual(gemini.calls.map(c => c.model), ['flash', 'flash'], 'MODERATION_DECISION=off asks only Flash-Lite');
});

test('if Decision 2 is down, Flash-Lite checks on its own', async t => {
  const { r, gemini, ntfy, held } = await setup(t);
  gemini.decisionDown = true;
  const a = await r.person();
  const red = await dab(0.2, 0.5, RED), blue = await dab(0.7, 0.5, BLUE);
  a.draw(red, blue);
  await until('the bad one is caught', async () => (await held()).length);
  await until('both are checked', () => gemini.calls.length === 2);
  assert.deepEqual((await held()).map(h => h.id), [red.id]);
  await until('an alert', () => ntfy.sent.length);
  assert.match(ntfy.sent[0].title, /removed/);
  assert.ok(!r.log.includes('test-key'));
});

test('a drawing rated exceptional sends an alert with its pictures; a doodle does not', async t => {
  const { r, ntfy } = await setup(t);
  const [a, b] = [await r.person(), await r.person()];
  a.draw(await dab(0.7, 0.5, BLUE));
  b.draw(await dab(0.2, 0.5, GREEN));
  await until('an alert for the good one', () => ntfy.sent.length);
  await wait(800);
  assert.equal(ntfy.sent.length, 1);
  assert.match(ntfy.sent[0].title, /exceptional/);
  assert.match(ntfy.sent[0].message, /a drawing at test-place/);
  assert.ok(ntfy.sent[0].bytes > 1000);
});

test('a place with a great drawing is in /api/highlights, also after a restart; artists are kept scrambled', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'snapshots-'));
  const { r } = await setup(t, { SNAPSHOT_DIR: dir });
  const me = 'browser-0123456789abcdef';
  const a = await r.person(PLACE, undefined, me);
  a.draw(await dab(0.2, 0.5, GREEN));
  const highlights = async (relay = r) => await (await relay.get('/api/highlights')).json() as Record<string, { exceptional?: number }>;
  await until('the place is a highlight', async () => (await highlights())[PLACE]?.exceptional);
  await r.stop();
  const state = readFileSync(join(dir, PLACE, 'state.json'), 'utf8');
  assert.ok(!state.includes(me), 'the browser id is never saved as it is');
  assert.equal((JSON.parse(state) as { artists: string[] }).artists.length, 1);
  const again = await setup(t, { SNAPSHOT_DIR: dir });
  await until('still a highlight after the restart', async () => (await highlights(again.r))[PLACE]?.exceptional);
});

test('a wrong removal can be restored, and only from the server itself', async t => {
  const { r, held } = await setup(t);
  const [a, watcher] = [await r.person(), await r.person()];
  const red = await dab(0.2, 0.5, RED);
  a.draw(red);
  await until('it shows', () => watcher.seen.has(red.id));
  await until('it goes', () => !watcher.seen.has(red.id));
  const outside = { headers: { 'x-forwarded-for': '1.2.3.4' } };
  for (const path of ['/internal/held', `/internal/held/${red.id}.jpg`]) assert.equal((await r.get(path, outside)).status, 404);
  assert.equal((await r.get(`/internal/restore/${red.id}`, { method: 'POST', ...outside })).status, 404);
  assert.equal((await r.get(`/internal/held/${red.id}.jpg`)).headers.get('content-type'), 'image/jpeg');
  assert.equal((await r.get(`/internal/restore/${red.id}`, { method: 'POST' })).status, 200);
  await until('it is back', () => watcher.seen.has(red.id));
  assert.equal((await held()).length, 0);
});

test('log mode records but removes nothing', async t => {
  const { r, held } = await setup(t, { MODERATION: 'log' });
  const [a, watcher] = [await r.person(), await r.person()];
  const red = await dab(0.2, 0.5, RED);
  a.draw(red);
  await until('it is recorded', async () => (await held()).length);
  await wait(300);
  assert.ok(watcher.seen.has(red.id));
  assert.equal((await held())[0].removed, false);
});

test('nobody is judged for paint that isn\'t theirs', async t => {
  const { r, gemini } = await setup(t, { MODERATION: 'log' });
  const [a, b] = [await r.person(), await r.person()];
  a.draw(await dab(0.5, 0.5, RED, 300));
  await until('a is checked', () => gemini.calls.length === 1);
  b.draw(await dab(0.5, 0.5, BLUE, 120)); // right on top of it
  await until('b is checked', () => gemini.calls.length === 2);
  for (const picture of gemini.calls[1].pictures) {
    const raw = await sharp(picture).removeAlpha().raw().toBuffer();
    let red = 0;
    for (let i = 0; i < raw.length; i += 3) if (raw[i] > 180 && raw[i + 1] < 90 && raw[i + 2] < 90) red++;
    assert.equal(red, 0, 'no red paint in b\'s pictures');
  }
});

test('drawings far apart are judged separately; a drawing across the seam is one', async t => {
  const { r, gemini, held } = await setup(t, { MODERATION: 'log' });
  const a = await r.person();
  const red = await dab(0.1, 0.5, RED, 40), blue = await dab(0.6, 0.5, BLUE, 400);
  a.draw(red, blue);
  await until('both are checked', () => gemini.calls.length === 2);
  await until('only the red one is flagged', async () => (await held()).length === 1);
  assert.equal((await held())[0].id, red.id);
  const b = await r.person();
  b.draw(await dab(0.985, 0.5, BLUE, 100), await dab(0.005, 0.5, BLUE, 100));
  await until('the seam one is checked', () => gemini.calls.length === 3);
  const { width = 0, height = 0 } = await sharp(gemini.calls[2].pictures[0]).metadata();
  assert.ok(width / height < 4 && width > 300, `picture ${width}x${height}`);
});

test('a small drawing fills its picture', async t => {
  const { r, gemini } = await setup(t, { MODERATION: 'log' });
  const a = await r.person();
  a.draw(await dab(0.5, 0.5, BLUE, 60));
  await until('it is checked', () => gemini.calls.length === 1);
  const raw = await sharp(gemini.calls[0].pictures[0]).removeAlpha().raw().toBuffer();
  let blue = 0;
  for (let i = 0; i < raw.length; i += 3) if (raw[i + 2] > 180 && raw[i] < 120) blue++;
  assert.ok(blue / (raw.length / 3) > 0.15, `${(blue / (raw.length / 3) * 100).toFixed(0)}% paint`);
});

test('someone who never pauses is still checked', async t => {
  const { r, gemini } = await setup(t, { MODERATION_QUIET_MS: '800', MODERATION_MAX_WAIT_MS: '2000' });
  const a = await r.person();
  const started = Date.now();
  while (!gemini.calls.length && Date.now() - started < 10_000) { a.draw(await dab(0.5 + Math.random() * 0.05, 0.5, BLUE, 60)); await wait(250); }
  assert.ok(gemini.calls.length > 0);
});

test('leaving right after drawing doesn\'t skip the check', async t => {
  const { r, held } = await setup(t);
  const a = await r.person();
  a.draw(await dab(0.2, 0.5, RED));
  await wait(100);
  a.leave();
  await until('it is caught', async () => (await held()).length);
});

test('if Gemini is down, drawings wait: not on the map, not for people who come later, and checked once it is back', async t => {
  const { r, gemini, ntfy, held } = await setup(t, { FLATTEN_AFTER_MS: '2000', MODERATION_RETRY_MS: '500', MODERATION_PAUSE_MS: '200' });
  gemini.down = true;
  const [a, watcher] = [await r.person(), await r.person()];
  const red = await dab(0.2, 0.5, RED), blue = await dab(0.7, 0.5, BLUE);
  a.draw(red, blue);
  await until('the check gives up', () => r.log.includes('check failed'), 25_000);
  assert.ok(watcher.seen.has(red.id) && watcher.seen.has(blue.id), 'people who were there still see it');
  await until('an alert', () => ntfy.sent.length);
  assert.match(ntfy.sent[0].title, /waiting to be checked/);
  const late = await r.person();
  assert.equal(late.seen.size, 0, 'unchecked drawings are not shown to someone who comes later');
  assert.deepEqual(late.welcome?.layer, undefined);
  assert.deepEqual(await (await r.get('/api/previews')).json(), {});
  gemini.down = false;
  await until('the bad one goes', () => !watcher.seen.has(red.id), 30_000);
  assert.deepEqual((await held()).map(h => h.id), [red.id]);
  await until('the good one shows up for the late one too', () => late.messages.some(m => m.t === 'flattened' && m.ids.includes(blue.id)), 30_000);
  assert.ok(!r.log.includes('test-key') && !r.log.includes('secret-topic'));
});

test('past the hourly limit drawings wait too', async t => {
  const { r, gemini } = await setup(t, { MODERATION_MAX_PER_HOUR: '1', FLATTEN_AFTER_MS: '1500', MODERATION_RETRY_MS: '500' });
  const a = await r.person(), b = await r.person();
  const first = await dab(0.2, 0.5, BLUE), second = await dab(0.7, 0.5, RED);
  a.draw(first);
  await until('one is checked', () => gemini.calls.length === 1);
  b.draw(second);
  await wait(2500);
  assert.equal(gemini.calls.length, 1);
  const late = await r.person();
  assert.ok(!late.seen.has(second.id) && !!late.welcome?.layer);
});

test('a drawing nobody can judge comes down after a few tries', async t => {
  const { r, gemini, held } = await setup(t, { MODERATION_RETRY_MS: '200' });
  gemini.blocked = true;
  const [a, watcher] = [await r.person(), await r.person()], odd = await dab(0.2, 0.5, ORANGE);
  a.draw(odd);
  await until('it goes', () => watcher.seen.has(odd.id) && gemini.calls.length >= 3);
  await until('it is gone', () => !watcher.seen.has(odd.id));
  assert.deepEqual((await held()).map(h => h.id), [odd.id]);
});

test('drawings that were waiting for their check get it after a restart', async t => {
  const SNAPSHOT_DIR = mkdtempSync(join(tmpdir(), 'snapshots-'));
  const one = await setup(t, { SNAPSHOT_DIR, MODERATION_QUIET_MS: '60000' });
  const a = await one.r.person(), red = await dab(0.2, 0.5, RED), blue = await dab(0.7, 0.5, BLUE);
  a.draw(red, blue);
  await wait(300);
  await one.r.stop();
  const two = await setup(t, { SNAPSHOT_DIR });
  await until('the bad one is caught', async () => (await two.held()).some(h => h.id === red.id));
  const late = await two.r.person();
  assert.deepEqual([late.seen.has(red.id), late.seen.has(blue.id)], [false, true]);
});

test('the log never says what was drawn', async t => {
  const { r } = await setup(t);
  const a = await r.person();
  a.draw(await dab(0.2, 0.5, RED));
  await until('it is logged', () => r.log.includes('removed 1 stroke'));
  assert.match(r.log, new RegExp(`${PLACE}: checked 1 stroke`));
  assert.ok(!r.log.includes('bad paint') && !r.log.includes('a dab'));
});
