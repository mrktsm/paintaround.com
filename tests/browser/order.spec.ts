/** Paint goes on in the order it was painted, also for someone who opens the place later. */
import { expect, test } from '@playwright/test';
import { changed, drag, look, needsPlace, pick, visit } from './helpers';

needsPlace();

test('what was painted last is on top, however long the strokes take to load', async ({ browser }) => {
  test.setTimeout(120_000);
  const a = await visit(browser);
  await pick(a, 'marker');
  // three strokes across each other, each in another colour
  for (const [i, color] of ['#ff2020', '#ffffff', '#2040ff'].entries()) {
    await a.fill('input[type=color]', color);
    await drag(a, [520 + i * 60, 560 + i * 20], [820 - i * 60, 640 - i * 20]);
    await a.waitForTimeout(700);
  }
  await a.waitForTimeout(1500);

  // someone comes in, and the strokes' pictures take longer the earlier they were painted
  const b = await visit(browser);
  await b.addInitScript(() => {
    const load = window.fetch.bind(window);
    let n = 0;
    window.fetch = async (...args) => {
      if (String(args[0]).startsWith('data:image')) await new Promise(r => setTimeout(r, Math.max(0, 1500 - 400 * n++)));
      return load(...args);
    };
  });
  await b.reload();
  await expect(b.locator('.viewer-container.loaded')).toBeVisible({ timeout: 20_000 });
  await b.waitForTimeout(6000);
  expect(await changed(await look(a, [a, b]), await look(b, [a, b]))).toBeLessThan(60);
});
