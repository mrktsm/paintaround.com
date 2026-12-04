import { expect, test } from '@playwright/test';
import { changed, drag, look, middle, needsPlace, pick, visit } from './helpers';

needsPlace();

for (const flat of [false, true]) for (const tool of ['pencil', 'marker', 'crayon', 'fountainPen', 'watercolor']) {
  test(`${tool} paints${flat ? ' without 3D data' : ''}, undo removes it, redo brings it back`, async ({ browser }) => {
    const p = await visit(browser, { alone: true, flat });
    await pick(p, tool);
    const before = await look(p);
    await drag(p, [520, 620], [880, 620]);
    const painted = await look(p), size = await changed(before, painted);
    expect(size).toBeGreaterThan(60);
    await p.click('[aria-label="Undo"]');
    await p.waitForTimeout(900);
    expect(await changed(before, await look(p))).toBeLessThan(size * 0.1);
    await p.click('[aria-label="Redo"]');
    await p.waitForTimeout(900);
    expect(await changed(painted, await look(p))).toBeLessThan(size * 0.1);
    expect(p.problems).toEqual([]);
  });
}

test('paint lands under the pointer', async ({ browser }) => {
  const p = await visit(browser, { alone: true });
  await pick(p, 'marker');
  const before = await look(p);
  await drag(p, [640, 600], [760, 600]);
  const at = await middle(before, await look(p));
  expect(Math.abs(at.x - 700)).toBeLessThan(15);
  expect(Math.abs(at.y - 600)).toBeLessThan(15);
});

for (const flat of [false, true]) {
  test(`paint turns with the scene${flat ? ' without 3D data' : ''}`, async ({ browser }) => {
    const p = await visit(browser, { alone: true, flat });
    await pick(p, 'marker');
    const before = await look(p);
    await drag(p, [700, 600], [800, 600]);
    const after = await look(p);
    await drag(p, [700, 460], [560, 460], { button: 'right' });
    const afterTurned = await look(p);
    await p.click('[aria-label="Undo"]');
    await p.waitForTimeout(900);
    const beforeTurned = await look(p);
    const at = await middle(before, after), turned = await middle(beforeTurned, afterTurned);
    expect(Math.abs(at.x - 750)).toBeLessThan(20);
    expect(at.x - turned.x).toBeGreaterThan(60);
    expect(Math.abs(turned.n - at.n) / at.n).toBeLessThan(0.35); // all of it, where it belongs
    expect(p.problems).toEqual([]);
  });
}

test('the eraser rubs out paint, and undo puts it back', async ({ browser }) => {
  const p = await visit(browser, { alone: true });
  await pick(p, 'marker');
  await drag(p, [520, 620], [880, 620]);
  const painted = await look(p);
  await pick(p, 'eraser');
  await drag(p, [700, 580], [700, 660]);
  expect(await changed(painted, await look(p))).toBeGreaterThan(20);
  await p.click('[aria-label="Undo"]');
  await p.waitForTimeout(900);
  expect(await changed(painted, await look(p))).toBeLessThan(15);
});

test('right-drag looks around and the wheel zooms', async ({ browser }) => {
  const p = await visit(browser, { alone: true });
  const a = await look(p);
  await drag(p, [700, 500], [500, 500], { button: 'right' });
  const b = await look(p);
  expect(await changed(a, b)).toBeGreaterThan(20_000);
  await p.mouse.move(700, 500);
  for (let k = 0; k < 8; k++) { await p.mouse.wheel(0, -120); await p.waitForTimeout(40); }
  await p.waitForTimeout(800);
  expect(await changed(b, await look(p))).toBeGreaterThan(20_000);
});

test('the colour is remembered, and closing goes back to the place on the map', async ({ browser }) => {
  const p = await visit(browser, { alone: true });
  await pick(p, 'marker');
  await p.fill('.color-picker-swatch input', '#00aa55');
  await expect.poll(() => p.evaluate(() => localStorage.getItem('markerColor')?.toLowerCase())).toBe('#00aa55');
  await p.click('.view-close');
  await expect(p).toHaveURL(/\/$/);
  await expect(p.locator('.ex-city__btn')).toContainText('Rome');
  expect(p.problems).toEqual([]);
});

test('a first-time visitor is shown how to look around, until they do', async ({ browser }) => {
  const p = await visit(browser, { alone: true, firstTime: true });
  const tip = p.getByText('Right-click and drag to look around');
  await expect(tip).toBeVisible();
  await drag(p, [700, 400], [600, 400], { button: 'right' });
  await expect(tip).toBeHidden();
});

test('an unknown place says so', async ({ browser }) => {
  const p = await visit(browser, { alone: true, path: '/nope' });
  await expect(p.getByText('Explore places to draw')).toBeVisible();
});

test('on a phone one finger paints and two look around', async ({ browser }) => {
  const p = await visit(browser, { alone: true, viewport: { width: 402, height: 874 }, isMobile: true, hasTouch: true });
  const c = await p.context().newCDPSession(p);
  const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', points: [number, number][]) => c.send('Input.dispatchTouchEvent', { type, touchPoints: points.map(([x, y], id) => ({ x, y, id })) });
  const area = { x: 0, y: 420, width: 402, height: 280 }, shot = () => p.screenshot({ clip: area });
  await p.tap('.pen-btn.marker');
  await p.waitForTimeout(500);
  const before = await shot();
  await touch('touchStart', [[200, 620]]);
  await p.waitForTimeout(100);
  for (let k = 1; k <= 20; k++) { await touch('touchMove', [[200 + k * 5, 620]]); await p.waitForTimeout(16); }
  await touch('touchEnd', []);
  await p.waitForTimeout(1600);
  const painted = await shot();
  expect(await changed(before, painted)).toBeGreaterThan(80);
  await touch('touchStart', [[120, 500], [240, 500]]);
  await p.waitForTimeout(250);
  for (let k = 1; k <= 20; k++) { await touch('touchMove', [[120 + k * 5, 500], [240 + k * 5, 500]]); await p.waitForTimeout(16); }
  await touch('touchEnd', []);
  await p.waitForTimeout(1200);
  expect(await changed(painted, await shot())).toBeGreaterThan(8000);
  // the two fingers left no stroke behind: one undo empties the history
  await p.tap('[aria-label="Undo"]');
  await p.waitForTimeout(800);
  await expect(p.locator('[aria-label="Undo"]')).toBeDisabled();
});

for (const [name, options] of Object.entries({ desktop: {}, phone: { viewport: { width: 393, height: 780 }, hasTouch: true, isMobile: true } })) {
  test(`the pens stay where they are when you tab through them (${name})`, async ({ browser }) => {
    const p = await visit(browser, { alone: true, ...options });
    const places = () => p.evaluate(() => [...document.querySelectorAll('.pen-btn:not(.active), .color-picker-swatch')].map(e => { const r = e.getBoundingClientRect(); return [Math.round(r.x), Math.round(r.y)]; }));
    const before = await places();
    for (let k = 0; k < 14; k++) await p.keyboard.press('Tab');
    await p.waitForTimeout(500);
    expect(await places()).toEqual(before);
  });
}

test('the brush ring follows the mouse smoothly over the ground, pixel by pixel', async ({ browser }) => {
  const p = await visit(browser, { alone: true });
  await pick(p, 'marker');
  const ring = () => p.evaluate(() => {
    const d = [...document.querySelectorAll('svg path')].map(e => e.getAttribute('d') ?? '').find(d => (d.match(/L/g) ?? []).length > 20);
    const pts = [...(d ?? '').matchAll(/[ML](-?[\d.]+),(-?[\d.]+)/g)].map(m => [+m[1], +m[2]]);
    return pts.length ? [pts.reduce((a, q) => a + q[0], 0) / pts.length, pts.reduce((a, q) => a + q[1], 0) / pts.length] : null;
  });
  const at: number[][] = [];
  for (let x = 560; x <= 600; x++) { await p.mouse.move(x, 720); await p.waitForTimeout(25); const c = await ring(); if (c) at.push(c); }
  expect(at.length).toBeGreaterThan(35);
  // it snapped to the 3D data's pixels: stuck, then hopping 1.7 px across and 2 px up or down
  for (let k = 1; k < at.length; k++) {
    expect(Math.abs(at[k][0] - at[k - 1][0] - 1)).toBeLessThan(0.25);
    expect(Math.abs(at[k][1] - at[k - 1][1])).toBeLessThan(0.3);
  }
});
