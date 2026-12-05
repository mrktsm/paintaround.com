import { expect, test, type Page } from '@playwright/test';
import { changed, drag, look, needsPlace, pick, visit } from './helpers';

needsPlace();

const PHONE = { viewport: { width: 393, height: 780 }, hasTouch: true, isMobile: true };
const PHONE_AREA = { x: 20, y: 300, width: 350, height: 260 };
type Finger = [number, number];

/** Real touches, with as many fingers as you like. */
async function fingers(page: Page) {
  const c = await page.context().newCDPSession(page);
  const send = (type: string, at: Finger[]) => c.send('Input.dispatchTouchEvent', { type, touchPoints: at.map(([x, y], id) => ({ x, y, id })) } as never);
  return {
    async tap(...at: Finger[]) { for (let k = 1; k <= at.length; k++) await send('touchStart', at.slice(0, k)); await page.waitForTimeout(60); await send('touchEnd', []); await page.waitForTimeout(1200); },
    async swipe(from: Finger[], by: Finger, { steps = 12, ms = 16, rest = 0 } = {}) {
      for (let k = 1; k <= from.length; k++) await send('touchStart', from.slice(0, k));
      for (let k = 1; k <= steps; k++) { await send('touchMove', from.map(([x, y]) => [x + (by[0] * k) / steps, y + (by[1] * k) / steps])); await page.waitForTimeout(ms); }
      if (rest) await page.waitForTimeout(rest);
      await send('touchEnd', []);
    },
  };
}
/** Where they're looking (from the link they'd share). */
async function looking(page: Page): Promise<{ u: number; v: number; zoom: number }> {
  await page.evaluate(() => Object.defineProperty(navigator, 'share', { configurable: true, value: async (d: { url: string }) => { (window as unknown as { __url: string }).__url = d.url; } }));
  await page.evaluate(() => { (window as unknown as { __url: string }).__url = ''; document.querySelector<HTMLElement>('.view-share')!.click(); });
  await expect.poll(() => page.evaluate(() => (window as unknown as { __url: string }).__url)).toBeTruthy();
  const [u, v, zoom] = new URL(await page.evaluate(() => (window as unknown as { __url: string }).__url)).searchParams.get('at')!.split(',').map(Number);
  return { u, v, zoom };
}
const turned = (a: { u: number }, b: { u: number }) => { const d = Math.abs(a.u - b.u); return Math.min(d, 1 - d) * 360; };

test('undo and redo with the keyboard', async ({ browser }) => {
  const p = await visit(browser, { alone: true });
  await pick(p, 'marker');
  const before = await look(p);
  await drag(p, [520, 620], [880, 620]);
  const painted = await look(p), size = await changed(before, painted);
  for (const [undo, redo] of [['ControlOrMeta+z', 'ControlOrMeta+Shift+z'], ['ControlOrMeta+z', 'ControlOrMeta+y']]) {
    await p.keyboard.press(undo);
    await p.waitForTimeout(700);
    expect(await changed(before, await look(p))).toBeLessThan(size * 0.1);
    await p.keyboard.press(redo);
    await p.waitForTimeout(700);
    expect(await changed(painted, await look(p))).toBeLessThan(size * 0.1);
  }
  expect(p.problems).toEqual([]);
});

test('arrow keys look around, + and - zoom', async ({ browser }) => {
  const p = await visit(browser, { alone: true });
  const hold = async (key: string) => { await p.keyboard.down(key); await p.waitForTimeout(500); await p.keyboard.up(key); await p.waitForTimeout(900); };
  const a = await looking(p);
  await hold('ArrowRight');
  const b = await looking(p);
  expect(turned(a, b)).toBeGreaterThan(15);
  await hold('ArrowLeft');
  expect(turned(a, await looking(p))).toBeLessThan(6);
  await hold('ArrowUp');
  expect((await looking(p)).v).toBeLessThan(a.v - 0.03);
  await hold('+');
  const zoomed = await looking(p);
  expect(zoomed.zoom).toBeGreaterThan(a.zoom + 0.3);
  // the wheel goes on from there instead of jumping back
  await p.mouse.move(700, 400);
  for (let k = 0; k < 3; k++) { await p.mouse.wheel(0, 120); await p.waitForTimeout(60); }
  await p.waitForTimeout(500);
  expect(Math.abs((await looking(p)).zoom - (zoomed.zoom - 0.72))).toBeLessThan(0.15);
  expect(p.problems).toEqual([]);
});

test('holding Space drags the view instead of drawing', async ({ browser }) => {
  const p = await visit(browser, { alone: true });
  await pick(p, 'marker');
  const a = await looking(p);
  await p.keyboard.down('Space');
  await drag(p, [800, 500], [600, 500]);
  await p.keyboard.up('Space');
  await p.waitForTimeout(700);
  expect(turned(a, await looking(p))).toBeGreaterThan(10);
  await expect(p.locator('[aria-label="Undo"]')).toBeDisabled();
  await expect(p.locator('.pen-btn.marker')).toHaveClass(/active/); // Space didn't press the pen
  await drag(p, [520, 620], [700, 620]);
  await expect(p.locator('[aria-label="Undo"]')).toBeEnabled();
});

test('dragging the view: it sticks to the pointer, and stays where it\'s let go', async ({ browser }) => {
  const p = await visit(browser, { alone: true });
  const a = await looking(p);
  await p.mouse.move(700, 400);
  await p.mouse.down({ button: 'right' });
  await p.mouse.move(600, 400, { steps: 10 });
  await p.waitForTimeout(200);
  await p.mouse.up({ button: 'right' });
  await p.waitForTimeout(500);
  // at zoom 0.35 the screen is 76.2° high, 800 px: 0.1124° per px in the middle
  expect(Math.abs(turned(a, await looking(p)) - 11.24)).toBeLessThan(0.4);
});

test('tapping the picked pen again keeps it', async ({ browser }) => {
  const p = await visit(browser, { alone: true });
  await p.click('.pen-btn.marker');
  await p.click('.pen-btn.marker');
  await expect(p.locator('.pen-btn.marker')).toHaveClass(/active/);
  await drag(p, [520, 620], [700, 620]);
  await expect(p.locator('[aria-label="Undo"]')).toBeEnabled();
});

test('on a phone: the photo stays under two fingers looking around, and stops when they do', async ({ browser }) => {
  const p = await visit(browser, { alone: true, ...PHONE });
  const f = await fingers(p);
  const a = await looking(p);
  await f.swipe([[300, 360], [300, 450]], [-150, 0], { rest: 150 });
  await p.waitForTimeout(300);
  expect(Math.abs(turned(a, await looking(p)) - 17.1)).toBeLessThan(1); // 150 px across a 76° view, right of the middle // held still before letting go: no glide
  await expect(p.locator('[aria-label="Undo"]')).toBeDisabled();
});

test('on a phone: you can look all the way up and down', async ({ browser }) => {
  const p = await visit(browser, { alone: true, ...PHONE });
  const f = await fingers(p);
  for (let k = 0; k < 6; k++) await f.swipe([[196, 200], [196, 290]], [0, 400], { rest: 150 }); // drag the photo down: look up
  await p.waitForTimeout(300);
  const a = ((await looking(p)).v - 0.5) * 180;
  for (let k = 0; k < 12; k++) await f.swipe([[196, 480], [196, 570]], [0, -300], { rest: 150 }); // and down (above the toolbar)
  await p.waitForTimeout(300);
  const b = ((await looking(p)).v - 0.5) * 180;
  // straight up one way, straight down the other (Mapillary alone stops at 81°)
  expect(Math.abs(a)).toBeGreaterThan(88);
  expect(Math.abs(b)).toBeGreaterThan(88);
  expect(Math.sign(a)).toBe(-Math.sign(b));
  expect(p.problems).toEqual([]);
});

test('on a phone: looking up, the photo still stays under the fingers', async ({ browser }) => {
  const p = await visit(browser, { alone: true, ...PHONE });
  const f = await fingers(p);
  await f.swipe([[196, 250], [196, 340]], [0, 260], { rest: 150 }); // drag the photo down: look up
  await p.waitForTimeout(300);
  const a = await looking(p), pitch = (0.5 - a.v) * Math.PI;
  expect(pitch * 180 / Math.PI).toBeGreaterThan(25);
  // 150 px across the middle row; there a turn of the view moves the photo less than at the horizon
  await f.swipe([[271, 345], [271, 435]], [-150, 0], { rest: 150 });
  await p.waitForTimeout(300);
  const focal = 390 / Math.tan((76.2 / 2) * Math.PI / 180), expected = 2 * Math.atan(75 / (focal * Math.cos(pitch))) * 180 / Math.PI;
  expect(Math.abs(turned(a, await looking(p)) - expected)).toBeLessThan(1.5);
});

test('on a phone: two fingers either look around or zoom, decided once and kept', async ({ browser }) => {
  const p = await visit(browser, { alone: true, ...PHONE });
  const c = await p.context().newCDPSession(p);
  const send = (type: string, at: Finger[]) => c.send('Input.dispatchTouchEvent', { type, touchPoints: at.map(([x, y], id) => ({ x, y, id })) } as never);
  /** two fingers, each moving from its start by its own step per frame */
  const gesture = async (from: [Finger, Finger], step: (k: number) => [Finger, Finger], steps = 15) => {
    await send('touchStart', [from[0]]);
    await send('touchStart', from);
    for (let k = 1; k <= steps; k++) { await send('touchMove', step(k)); await p.waitForTimeout(16); }
    await p.waitForTimeout(150);
    await send('touchEnd', []);
    await p.waitForTimeout(300);
  };
  const a = await looking(p);
  // looking around while the fingers drift apart (40 px over a 150 px swipe): no zoom
  await gesture([[300, 360], [300, 450]], k => [[300 - 10 * k, 360 - 1.3 * k], [300 - 10 * k, 450 + 1.3 * k]]);
  const b = await looking(p);
  expect(turned(a, b)).toBeGreaterThan(15);
  expect(Math.abs(b.zoom - a.zoom)).toBeLessThan(0.01);
  // spreading the fingers to twice as far apart zooms in twice as far (one step), without turning much
  await gesture([[196, 350], [196, 450]], k => [[196, 350 - (50 * k) / 15], [196, 450 + (50 * k) / 15]]);
  const z = await looking(p);
  expect(Math.abs(z.zoom - b.zoom - 1)).toBeLessThan(0.08);
  expect(turned(b, z)).toBeLessThan(1);
  // a pinch with one finger still is a pinch too: back out
  await gesture([[150, 300], [250, 500]], k => [[150, 300], [250 - (50 * k) / 15, 500 - (100 * k) / 15]]);
  expect((await looking(p)).zoom).toBeLessThan(z.zoom - 0.6);
});

test('on a phone: a flick glides far, and a touch stops it', async ({ browser }) => {
  const p = await visit(browser, { alone: true, ...PHONE });
  const f = await fingers(p);
  const a = await looking(p);
  await f.swipe([[250, 350], [250, 430]], [-120, 0], { steps: 6 });
  await p.waitForTimeout(2500);
  const b = await looking(p);
  expect(turned(a, b)).toBeGreaterThan(35); // the drag itself is about 14°
  await f.swipe([[250, 350], [250, 430]], [-120, 0], { steps: 6 });
  await p.waitForTimeout(80);
  await f.swipe([[200, 350], [200, 430]], [0, 0], { steps: 1, rest: 200 });
  const c = await looking(p);
  await p.waitForTimeout(800);
  expect(turned(c, await looking(p))).toBeLessThan(0.5);
});

test('on a phone: two fingers tapping undo, three redo; a pinch doesn\'t', async ({ browser }) => {
  const p = await visit(browser, { alone: true, ...PHONE });
  const f = await fingers(p);
  await p.locator('.pen-btn.marker').tap();
  await p.waitForTimeout(400);
  const empty = await look(p, [], PHONE_AREA);
  await f.swipe([[80, 480]], [220, 0], { steps: 20 });
  await p.waitForTimeout(1500);
  const painted = await look(p, [], PHONE_AREA), size = await changed(empty, painted);
  expect(size).toBeGreaterThan(400);
  await f.tap([150, 350], [240, 350]);
  expect(await changed(empty, await look(p, [], PHONE_AREA))).toBeLessThan(size * 0.1);
  await f.tap([120, 350], [200, 350], [280, 350]);
  expect(await changed(painted, await look(p, [], PHONE_AREA))).toBeLessThan(size * 0.15);
  // looking around with two fingers leaves the drawing alone
  await f.swipe([[150, 350], [240, 350]], [60, 0], { rest: 150 });
  await p.waitForTimeout(600);
  await expect(p.locator('[aria-label="Undo"]')).toBeEnabled();
  expect(p.problems).toEqual([]);
});

test('on a phone: starting to draw and then adding a finger takes back only that stroke', async ({ browser }) => {
  const p = await visit(browser, { alone: true, ...PHONE });
  const f = await fingers(p), c = await p.context().newCDPSession(p);
  const send = (type: string, at: Finger[]) => c.send('Input.dispatchTouchEvent', { type, touchPoints: at.map(([x, y], id) => ({ x, y, id })) } as never);
  for (const tool of ['marker', 'eraser']) {
    await p.locator(`.pen-btn.${tool}`).tap();
    await p.waitForTimeout(400);
    if (tool === 'marker') { await f.swipe([[80, 480]], [220, 0], { steps: 20 }); await p.waitForTimeout(1500); }
    const before = await look(p, [], PHONE_AREA);
    await send('touchStart', [[150, 400]]);
    for (let k = 1; k <= 14; k++) { await send('touchMove', [[150, 400 + k * 10]]); await p.waitForTimeout(16); }
    await send('touchStart', [[150, 540], [250, 540]]);
    await p.waitForTimeout(250);
    await send('touchEnd', []);
    await p.waitForTimeout(1500);
    expect(await changed(before, await look(p, [], PHONE_AREA)), tool).toBeLessThan(60);
    await expect(p.locator('[aria-label="Undo"]')).toBeEnabled();
    await expect(p.locator('[aria-label="Redo"]')).toBeDisabled();
  }
  expect(p.problems).toEqual([]);
});
