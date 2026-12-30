/** Someone who starts drawing the moment a place opens gets the same lines as someone who waits. */
import { existsSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import sharp from 'sharp';
import { changed, drag, look, pick, PLACE as USUAL, visit, type Visitor } from './helpers';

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

/** Open a place whose 3D data only comes once `send` is called. */
async function openWithout3D(page: Visitor): Promise<{ send: () => void; ready: () => boolean }> {
  let send = () => {}, ready = false;
  const sent = new Promise<void>(r => { send = r; });
  await page.route('**/deep-layers/**', async route => { await sent; await route.continue().catch(() => {}); });
  page.on('console', m => { if (m.text().includes('3D surface painting ON')) ready = true; });
  await page.goto(`/${USUAL.replace(/^ph-/, '').replaceAll('_', '-')}`);
  await expect(page.locator('.viewer-container.loaded')).toBeVisible({ timeout: 20_000 });
  await page.waitForTimeout(500);
  return { send, ready: () => ready };
}

test('strokes drawn before the 3D data is in show at once, and end up the same as drawn after', async ({ browser }) => {
  test.setTimeout(120_000);
  // the same brush each time (its edge is random: two marker strokes in one place differ by a third)
  const sameBrush = () => { Math.random = () => 0.37; };
  const early = await visit(browser, { alone: true, path: '/privacy' });
  await early.addInitScript(sameBrush);
  const place = await openWithout3D(early);
  const empty = await look(early);
  await pick(early, 'marker');
  await drag(early, [520, 560], [820, 640]);
  await drag(early, [560, 660], [760, 520]);
  expect(await changed(empty, await look(early)), 'they show under the brush').toBeGreaterThan(3000);
  expect(place.ready()).toBe(false);
  await expect(early.locator('[aria-label="Undo"]')).toBeEnabled();
  place.send();
  await expect.poll(place.ready, { timeout: 20_000 }).toBe(true);
  await early.waitForTimeout(4000);

  const later = await visit(browser, { alone: true });
  await later.addInitScript(sameBrush);
  let worked = false;
  later.on('console', m => { if (m.text().includes('surfaces worked out')) worked = true; });
  await later.reload();
  await expect.poll(() => worked, { timeout: 30_000 }).toBe(true);
  await later.waitForTimeout(1500);
  await pick(later, 'marker');
  await drag(later, [520, 560], [820, 640]);
  await drag(later, [560, 660], [760, 520]);
  await later.waitForTimeout(1500);
  const a = await look(early), b = await look(later);
  const painted = await changed(empty, b);
  expect(painted).toBeGreaterThan(3000);
  expect(await changed(a, b), `of ${painted} painted`).toBeLessThan(painted * 0.03);
  expect([...early.problems, ...later.problems]).toEqual([]);
});

test('a stroke still being drawn when the 3D data comes goes on under the pointer', async ({ browser }) => {
  test.setTimeout(90_000);
  const page = await visit(browser, { alone: true, path: '/privacy' });
  const place = await openWithout3D(page);
  const empty = await look(page);
  await pick(page, 'marker');
  await page.mouse.move(500, 600);
  await page.mouse.down();
  await page.mouse.move(600, 600, { steps: 15 });
  place.send();
  await expect.poll(place.ready, { timeout: 20_000 }).toBe(true);
  await page.waitForTimeout(500);
  await page.mouse.move(800, 600, { steps: 30 });
  await page.mouse.up();
  const drawn = await look(page);
  for (const x of [500, 580, 660, 740]) {
    const at = { x: x - 300, y: 0 }, cut = (b: Buffer) => sharp(b).extract({ left: at.x, top: 120, width: 60, height: 200 }).png().toBuffer();
    expect(await changed(await cut(empty), await cut(drawn)), `paint at ${x}`).toBeGreaterThan(300);
  }
  // it's one stroke: one undo takes it all away
  await page.click('[aria-label="Undo"]');
  await page.waitForTimeout(500);
  expect(await changed(empty, await look(page))).toBeLessThan(60);
  expect(page.problems).toEqual([]);
});
