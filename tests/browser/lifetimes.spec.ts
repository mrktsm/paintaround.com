/** What someone whose drawing had to go sees: their drawing, as if nothing happened. */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { fakeGemini, relay } from '../server/helpers';
import { changed, drag, look, needsPlace, pick, visit } from './helpers';

needsPlace();

test('a drawing that had to go stays as it was for whoever drew it: drawing on, coming back, losing the connection', async ({ browser }) => {
  test.setTimeout(240_000);
  const gemini = await fakeGemini(), saved = mkdtempSync(join(tmpdir(), 'snapshots-')); // (magenta, what they draw with, is bad)
  const env = { ALLOWED_ORIGINS: 'http://127.0.0.1:5399', PANO_DIR: new URL('../../client/public/panorama-pool/', import.meta.url).pathname, GEMINI_API_KEY: 'test-key', GEMINI_URL: gemini.url, MODERATION: 'on', MODERATION_QUIET_MS: '1500', FLATTEN_AFTER_MS: '4000', SNAPSHOT_DIR: saved, PEOPLE_LIMITS: 'gone=1' };
  let server = await relay(env);
  const { port } = server;
  try {
    const a = await visit(browser, { relay: port }), b = await visit(browser, { relay: port }), all = [a, b];
    const see = (p: typeof a) => look(p, all);
    const emptyA = await see(a), emptyB = await see(b);
    await pick(a, 'marker');
    await drag(a, [520, 620], [900, 620]);
    await a.waitForTimeout(700);
    const mine = await see(a), size = await changed(emptyA, mine);
    expect(size).toBeGreaterThan(400);

    await test.step('it goes for b, nothing changes for a', async () => {
      await expect.poll(async () => await changed(emptyB, await see(b)), { timeout: 30_000 }).toBeLessThan(40);
      expect(await changed(mine, await see(a))).toBeLessThan(40);
      await a.waitForTimeout(9000); // (long after others' paint is flattened)
      expect(await changed(mine, await see(a))).toBeLessThan(40);
    });

    await drag(a, [520, 560], [900, 560]);
    await a.waitForTimeout(3000);
    const both = await see(a), twice = await changed(emptyA, both);
    await test.step('what they draw next shows as always, only for them', async () => {
      expect(twice).toBeGreaterThan(size * 1.25); // (it's farther away, so thinner; and a marker's edge is random: 1.4 to 1.7)
      expect(await changed(emptyB, await see(b))).toBeLessThan(40);
    });

    await test.step('undo and redo work', async () => {
      await a.click('[aria-label="Undo"]');
      await a.waitForTimeout(800);
      expect(await changed(mine, await see(a))).toBeLessThan(40);
      await a.click('[aria-label="Redo"]');
      await a.waitForTimeout(800);
      expect(await changed(both, await see(a))).toBeLessThan(40);
    });

    await test.step('the drawing server restarts: still there', async () => {
      await server.stop();
      server = await relay({ ...env, PORT: String(port) });
      await a.waitForTimeout(6000);
      expect(await changed(both, await see(a))).toBeLessThan(40);
      expect(await changed(emptyB, await see(b))).toBeLessThan(40);
    });

    await test.step('and after a reload', async () => {
      await a.reload();
      await expect(a.locator('.viewer-container.loaded')).toBeVisible({ timeout: 20_000 });
      await expect.poll(async () => await changed(both, await see(a)), { timeout: 20_000 }).toBeLessThan(twice * 0.1);
    });
    expect(a.problems).toEqual([]);
  } finally {
    await server.stop();
    gemini.close();
  }
});
