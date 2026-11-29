import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import sharp from 'sharp';
import { panoDir, relay, PLACE } from './helpers.ts';

/** A seeds folder with one paint-layer tile for the test place. */
async function seedsDir(): Promise<{ dir: string; tile: Buffer }> {
  const dir = mkdtempSync(join(tmpdir(), 'seeds-'));
  mkdirSync(join(dir, PLACE));
  const tile = await sharp({ create: { width: 512, height: 512, channels: 4, background: { r: 0, g: 90, b: 255, alpha: 1 } } }).webp({ lossless: true }).toBuffer();
  writeFileSync(join(dir, PLACE, '1_0.webp'), tile);
  return { dir, tile };
}

test('a place with a seed drawing starts with it, and has it again after a restart', async t => {
  const { dir, tile } = await seedsDir();
  const env = { PANO_DIR: await panoDir(), SEEDS_DIR: dir };
  let version: number | undefined;
  for (const run of ['first start', 'after a restart']) {
    const r = await relay(env);
    t.after(r.stop);
    const a = await r.person();
    const layer = a.welcome?.t === 'welcome' ? a.welcome.layer : undefined;
    assert.ok(layer && '1_0' in layer, `${run}: the seed is in the paint layer`);
    version ??= layer['1_0'];
    assert.equal(layer['1_0'], version, `${run}: same version (cached tiles stay valid)`);
    const res = await r.get(`/api/layer/${PLACE}/1_0?v=${layer['1_0']}`);
    assert.equal(res.status, 200);
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), tile, `${run}: the tile is served as is`);
    await r.stop();
  }
});

test('places without a seed start empty', async t => {
  const { dir } = await seedsDir();
  const r = await relay({ PANO_DIR: await panoDir(), SEEDS_DIR: dir });
  t.after(r.stop);
  const a = await r.person('another-place');
  assert.equal(Object.keys((a.welcome?.t === 'welcome' && a.welcome.layer) || {}).length, 0);
});
