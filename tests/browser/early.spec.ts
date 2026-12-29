/** Someone who starts drawing the moment a place opens gets the same clean lines as someone who waits. */
import { existsSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import sharp from 'sharp';
import { visit } from './helpers';

const PUBLIC = new URL('../../client/public/', import.meta.url).pathname, PLACE = 'ph-quattro_canti';
test.skip(!existsSync(`${PUBLIC}panorama-pool/${PLACE}.jpg`) || !existsSync(`${PUBLIC}deep-layers/${PLACE}/distance.f32`), `needs ${PLACE}'s photo and 3D data`);

test('a line down a wall and over the ground is no wider before the surfaces are worked out properly', async ({ browser }) => {
  test.setTimeout(90_000);
  const page = await visit(browser, { alone: true, viewport: { width: 1280, height: 804 }, path: '/privacy' });
  await page.addInitScript(() => {
    localStorage.setItem('brushSizes', '{"marker":1.6}');
    // the proper ones never come
    const post = Worker.prototype.postMessage as (...args: unknown[]) => void;
    Worker.prototype.postMessage = function (this: Worker, ...args: unknown[]) { if (!(args[0] as { proper?: object } | null)?.proper) post.apply(this, args); };
  });
  await page.goto('/quattro-canti?at=0.752,0.5,0.35');
  await expect(page.locator('.viewer-container.loaded')).toBeVisible({ timeout: 20_000 });
  await page.waitForTimeout(4000);

  await page.click('.pen-btn.marker');
  const line = [[830, 250], [822, 400], [855, 520], [960, 730]];
  await page.mouse.move(line[0][0], line[0][1]);
  await page.mouse.down();
  for (const [x, y] of line.slice(1)) { await page.mouse.move(x, y, { steps: 40 }); await page.waitForTimeout(300); }
  await page.mouse.up();
  await page.mouse.move(1200, 60);
  await page.waitForTimeout(1500);

  // how wide it is at the foot of the wall, where it bends onto the ground (magenta paint)
  const clip = { x: 740, y: 450, width: 300, height: 90 };
  const px = await sharp(await page.screenshot({ clip })).removeAlpha().raw().toBuffer();
  const wide = Array.from({ length: clip.height }, (_, y) => {
    let n = 0;
    for (let i = y * clip.width * 3, end = i + clip.width * 3; i < end; i += 3) if (px[i] > px[i + 1] + 70 && px[i + 2] > px[i + 1] + 70) n++;
    return n;
  });
  expect(Math.min(...wide)).toBeGreaterThan(15);
  expect(Math.max(...wide)).toBeLessThan(75);
});
