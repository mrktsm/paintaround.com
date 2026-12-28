import assert from 'node:assert/strict';
import { test } from 'node:test';
import sharp from 'sharp';
import { dab, panoDir, relay, until, wait, PLACE } from './helpers.ts';

test('people in a place see each other\'s strokes, and people elsewhere don\'t', async t => {
  const r = await relay({ PANO_DIR: await panoDir() });
  t.after(r.stop);
  const [a, b, elsewhere] = [await r.person(), await r.person(), await r.person('another-place')];
  const s = await dab(0.5, 0.5, '#0000ff');
  a.draw(s);
  await until('b sees it', () => b.seen.has(s.id));
  await wait(150);
  assert.ok(!elsewhere.seen.has(s.id));
  assert.ok(!a.seen.has(s.id), 'your own stroke is not sent back');

  const late = await r.person();
  assert.ok(late.seen.has(s.id), 'someone arriving later gets it');
  a.send({ t: 'erase', ids: [s.id] });
  await until('it goes for everyone', () => !b.seen.has(s.id) && !late.seen.has(s.id));
});

test('drawings stay when everyone leaves', async t => {
  const r = await relay({ PANO_DIR: await panoDir() });
  t.after(r.stop);
  const a = await r.person(), s = await dab(0.5, 0.5, '#0000ff');
  a.draw(s);
  await wait(200);
  a.leave();
  await wait(200);
  assert.ok((await r.person()).seen.has(s.id));
});

test('nonsense and strangers are refused', async t => {
  const r = await relay({ PANO_DIR: await panoDir() });
  t.after(r.stop);
  await assert.rejects(r.person(PLACE, 'https://evil.example'));
  const [a, b] = [await r.person(), await r.person()];
  const good = await dab(0.5, 0.5, '#0000ff');
  a.ws.send('not json');
  a.draw({ ...good, id: 'bad-image', image: 'javascript:alert(1)' }, { ...good, id: 'bad-grid', gridBasic: [] }, { ...good, id: 'x'.repeat(100) });
  a.draw(good);
  await until('the good one arrives', () => b.seen.has(good.id));
  assert.deepEqual([...b.seen], [good.id]);
});

test('previews show the drawings, and older strokes become paint-layer tiles', async t => {
  const r = await relay({ PANO_DIR: await panoDir(), FLATTEN_AFTER_MS: '300' });
  t.after(r.stop);
  const [a, b] = [await r.person(), await r.person()];
  const s = await dab(0.75, 0.5, '#00ff00', 400);
  a.draw(s);
  await until('it is flattened', () => b.messages.some(m => m.t === 'flattened' && m.ids.includes(s.id)));
  const late = await r.person();
  assert.ok(!late.seen.has(s.id) && late.welcome?.layer, 'newcomers get tiles instead of the stroke');
  const [key, version] = Object.entries(late.welcome.layer)[0];
  const tile = await r.get(`/api/layer/${PLACE}/${key}?v=${version}`);
  assert.equal(tile.headers.get('content-type'), 'image/webp');

  await until('a preview exists', async () => PLACE in (await (await r.get('/api/previews')).json() as object));
  const card = await r.get(`/api/previews/${PLACE}/card`);
  assert.equal(card.status, 200);
  const { channels } = await sharp(Buffer.from(await card.arrayBuffer())).stats();
  assert.ok(channels[1].max > 200 && channels[0].min < 80, 'the green paint is in the picture');
});

test('a stroke across the panorama\'s seam lands on both sides', async t => {
  const r = await relay({ PANO_DIR: await panoDir(), FLATTEN_AFTER_MS: '300' });
  t.after(r.stop);
  const a = await r.person();
  a.draw(await dab(0.97, 0.5, '#00ff00', 300));
  await until('it is flattened', () => a.messages.some(m => m.t === 'flattened'));
  const columns = new Set(a.messages.flatMap(m => m.t === 'flattened' ? Object.keys(m.tiles) : []).map(k => k.split('_')[0]));
  assert.ok(columns.has('7') && columns.has('0'), `tiles in columns ${[...columns]}`);
});

test('in a busy place nothing gets lost: what does not fit goes into the paint layer early', async t => {
  const r = await relay({ PANO_DIR: await panoDir(), FLATTEN_AFTER_MS: '4000', STROKES_PER_MINUTE: '1000' });
  t.after(r.stop);
  const people = await Promise.all(Array.from({ length: 10 }, () => r.person())), watcher = await r.person();
  const ids: string[] = [];
  for (let k = 0; k < 60; k++) for (const p of people) { const s = await dab(Math.random() * 0.9, 0.3 + Math.random() * 0.3, '#0000ff', 40); ids.push(s.id); p.draw(s); if (ids.length % 60 === 0) await wait(60); }
  const layered = () => new Set(watcher.messages.flatMap(m => m.t === 'flattened' ? m.ids : []));
  await until('every stroke is in the layer', () => ids.every(id => layered().has(id)), 40_000);
  const late = await r.person();
  assert.equal(late.seen.size, 0);
  assert.ok(late.welcome?.layer);
});

test('when a place is full you see what is there, and get in when someone leaves', async t => {
  const r = await relay({ PANO_DIR: await panoDir(), PEERS_PER_ROOM: '2' });
  t.after(r.stop);
  const [a, b] = [await r.person(), await r.person()], s = await dab(0.5, 0.5, '#0000ff');
  a.draw(s);
  await until('b sees it', () => b.seen.has(s.id));
  const c = await r.person(), d = await r.person();
  assert.ok(c.full && !c.welcome && c.seen.has(s.id));
  c.draw(await dab(0.2, 0.5, '#00ff00'));
  await wait(200);
  assert.equal(b.seen.size, 1, 'they are not in yet');
  a.leave();
  await until('the first one waiting is in', () => c.welcome);
  assert.ok(!d.welcome);
  const mine = await dab(0.3, 0.5, '#00ff00');
  c.draw(mine);
  await until('and draws with everyone', () => b.seen.has(mine.id));
  d.leave();
  b.leave();
  await wait(200);
  assert.ok((await r.person()).welcome, 'nobody who left holds a spot');
});

test('nobody can erase or replace someone else\'s strokes; you still can your own after your connection dropped', async t => {
  const r = await relay({ PANO_DIR: await panoDir() });
  t.after(r.stop);
  const me = 'the-same-browser-all-along';
  const [a, b, watcher] = [await r.person(undefined, undefined, me), await r.person(), await r.person()], s = await dab(0.5, 0.5, '#0000ff');
  a.draw(s);
  await until('b sees it', () => b.seen.has(s.id));
  b.send({ t: 'erase', ids: [s.id] });
  b.draw({ ...await dab(0.1, 0.5, '#ff0000'), id: s.id });
  await wait(300);
  assert.ok(watcher.seen.has(s.id));
  assert.equal(watcher.messages.filter(m => m.t === 'stroke_done').length, 1);
  a.leave();
  const again = await r.person(undefined, undefined, me);
  again.send({ t: 'erase', ids: [s.id] });
  await until('it goes', () => !watcher.seen.has(s.id));
});

test('pictures that unpack to something huge are refused, and so are made-up places', async t => {
  const r = await relay({ PANO_DIR: await panoDir() });
  t.after(r.stop);
  const [a, b] = [await r.person(), await r.person()], good = await dab(0.5, 0.5, '#0000ff');
  const huge = async (width: number, height: number) => `data:image/webp;base64,${(await sharp({ create: { width, height, channels: 4, background: '#0000' } }).webp({ lossless: true }).toBuffer()).toString('base64')}`;
  a.draw({ ...good, id: 'huge', image: await huge(8000, 8000) }, { ...good, id: 'no-image', image: 'data:image/png;base64,aGVsbG8gdGhlcmUsIHRoaXMgaXMgbm90IGEgcGljdHVyZSBhdCBhbGw=' }, { ...good, id: 'large', image: await huge(4000, 2000) }, good);
  await until('the good one arrives', () => b.seen.has(good.id));
  assert.deepEqual([...b.seen], ['large', good.id]);
  await assert.rejects(r.person('no-such-place'), /they are in/);
});

test('one address can only hold so many connections', async t => {
  const r = await relay({ PANO_DIR: await panoDir() });
  t.after(r.stop);
  const all = await Promise.all(Array.from({ length: 60 }, () => r.person(undefined, undefined, undefined, '203.0.113.7')));
  await assert.rejects(r.person(undefined, undefined, undefined, '203.0.113.7'));
  assert.ok((await r.person(undefined, undefined, undefined, '203.0.113.8')).welcome);
  all[0].leave();
  await wait(200);
  assert.ok((await r.person(undefined, undefined, undefined, '1.2.3.4, 203.0.113.7')).welcome);
});

test('movements arrive together, the latest place of everyone, never your own', async t => {
  const r = await relay({ PANO_DIR: await panoDir() });
  t.after(r.stop);
  const [a, b] = [await r.person(), await r.person()];
  a.send({ t: 'stroke_start', color: '#ff0000', lineWidth: 5, toolType: 'marker', u: 0.1, v: 0.5, fov: 70 });
  for (let k = 0; k < 10; k++) { a.send({ t: 'cursor', u: 0.1 + k / 100, v: 0.5, radius: 0.01, paint: null }); a.send({ t: 'stroke_point', u: 0.1 + k / 100, v: 0.5 }); }
  a.send({ t: 'stroke_end' });
  a.draw(await dab(0.5, 0.5, '#0000ff'));
  await until('the stroke is finished', () => b.messages.some(m => m.t === 'stroke_done'));
  const kinds = b.messages.filter(m => 'from' in m).map(m => m.t);
  assert.equal(kinds.filter(k => k === 'stroke_point').length, 10, 'no point of a stroke is left out');
  assert.ok(kinds.filter(k => k === 'cursor').length < 10);
  assert.ok(kinds.indexOf('stroke_start') < kinds.indexOf('stroke_point') && kinds.lastIndexOf('stroke_point') < kinds.indexOf('stroke_end') && kinds.indexOf('stroke_end') < kinds.indexOf('stroke_done'));
  assert.ok(!a.messages.some(m => 'from' in m));
});
