import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { dab, panoDir, relay, until, wait } from './helpers.ts';

const snapshots = () => mkdtempSync(join(tmpdir(), 'snapshots-'));

test('drawings come back after the relay is restarted', async t => {
  const env = { PANO_DIR: await panoDir(), SNAPSHOT_DIR: snapshots() };
  const r1 = await relay(env);
  t.after(r1.stop);
  const a = await r1.person(), b = await r1.person(), s = await dab(0.5, 0.5, '#0000ff');
  a.draw(s);
  await until('b sees it', () => b.seen.has(s.id));
  await r1.stop(); // a deploy: stopped politely, saves first

  const r2 = await relay(env);
  t.after(r2.stop);
  assert.ok((await r2.person()).seen.has(s.id), 'the stroke is there after the restart');
});

test('drawings survive a crash too (saved every little while)', async t => {
  const env = { PANO_DIR: await panoDir(), SNAPSHOT_DIR: snapshots(), SNAPSHOT_EVERY_MS: '200' };
  const r1 = await relay(env);
  t.after(r1.stop);
  const a = await r1.person(), b = await r1.person(), s = await dab(0.3, 0.5, '#0000ff');
  a.draw(s);
  await until('b sees it', () => b.seen.has(s.id));
  await wait(700);
  await r1.crash();

  const r2 = await relay(env);
  t.after(r2.stop);
  assert.ok((await r2.person()).seen.has(s.id));
});

test('the paint layer comes back as it was (same tiles, same versions)', async t => {
  const env = { PANO_DIR: await panoDir(), SNAPSHOT_DIR: snapshots(), FLATTEN_AFTER_MS: '300' };
  const r1 = await relay(env);
  t.after(r1.stop);
  const a = await r1.person(), b = await r1.person(), s = await dab(0.5, 0.5, '#0000ff');
  a.draw(s);
  await until('it is flattened into the layer', () => b.messages.some(m => m.t === 'flattened'), 20_000);
  const before = (await r1.person()).welcome?.layer ?? {};
  assert.ok(Object.keys(before).length > 0);
  await r1.stop();

  const r2 = await relay(env);
  t.after(r2.stop);
  assert.deepEqual((await r2.person()).welcome?.layer, before);
});

test('what was erased stays erased after a restart', async t => {
  const env = { PANO_DIR: await panoDir(), SNAPSHOT_DIR: snapshots(), SNAPSHOT_EVERY_MS: '200' };
  const r1 = await relay(env);
  t.after(r1.stop);
  const a = await r1.person(), b = await r1.person();
  const keep = await dab(0.2, 0.5, '#0000ff'), gone = await dab(0.7, 0.5, '#00aa00');
  a.draw(keep, gone);
  await until('b sees both', () => b.seen.has(keep.id) && b.seen.has(gone.id));
  await wait(500); // saved with both
  a.send({ t: 'erase', ids: [gone.id] });
  await until('the erase arrives', () => !b.seen.has(gone.id));
  await r1.stop();

  const r2 = await relay(env);
  t.after(r2.stop);
  const late = await r2.person();
  assert.ok(late.seen.has(keep.id));
  assert.ok(!late.seen.has(gone.id));
});
