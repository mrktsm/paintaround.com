/** Someone who starts drawing the moment a place opens gets the same lines as someone who waits. */
import { expect, test } from '@playwright/test';
import sharp from 'sharp';
import { changed, drag, look, middle, needsPlace, pick, PLACE, visit, type Visitor } from './helpers';

const ADDRESS = `/${PLACE.replace(/^ph-/, '').replaceAll('_', '-')}`;

needsPlace();

/** Open a place whose 3D data only comes once `send` is called. */
async function openWithout3D(page: Visitor): Promise<{ send: () => void; ready: () => boolean }> {
  let send = () => {}, ready = false;
  const sent = new Promise<void>(r => { send = r; });
  await page.route('**/deep-layers/**', async route => { await sent; await route.continue().catch(() => {}); });
  page.on('console', m => { if (m.text().includes('3D surface painting ON')) ready = true; });
  await page.goto(ADDRESS);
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
  let ready = false;
  later.on('console', m => { if (m.text().includes('3D surface painting ON')) ready = true; });
  await later.reload();
  await expect.poll(() => ready, { timeout: 30_000 }).toBe(true);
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

test('strokes drawn over the loading picture, before the photo is there, end up in the place', async ({ browser }) => {
  test.setTimeout(90_000);
  const page = await visit(browser, { alone: true, path: '/privacy' });
  let send = () => {};
  const sent = new Promise<void>(r => { send = r; });
  await page.route(`**/panorama-pool/${PLACE}.jpg`, async route => { await sent; await route.continue().catch(() => {}); });
  await page.goto(ADDRESS);
  await expect(page.locator('.viewer-container')).toBeVisible();
  await page.waitForTimeout(1500);
  const loading = await look(page);
  await drag(page, [520, 560], [820, 640]);
  const line = await look(page);
  const shown = await changed(loading, line);
  expect(shown, 'it shows under the pencil').toBeGreaterThan(500);

  send();
  await expect(page.locator('.viewer-container.loaded')).toBeVisible({ timeout: 20_000 });
  await page.waitForTimeout(1500);
  const painted = await look(page);
  await page.click('[aria-label="Undo"]');
  await page.waitForTimeout(500);
  const empty = await look(page);
  // (wider where the ground is nearer: its middle is further along the line, but on it)
  const at = await middle(empty, painted), was = await middle(loading, line), [dx, dy] = [300, 80].map(d => d / Math.hypot(300, 80));
  expect(at.n, "it's painted").toBeGreaterThan(500);
  expect(Math.abs((at.x - was.x) * dy - (at.y - was.y) * dx), 'on the line that was drawn').toBeLessThan(3);
  expect(Math.abs((at.x - was.x) * dx + (at.y - was.y) * dy), 'all along it').toBeLessThan(20);
  expect(page.problems).toEqual([]);
});
