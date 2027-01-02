/**
 * Paint check: the same strokes at a few places, in the real renderer, compared with a saved baseline,
 * so a change to the paint (lighting, shading, masks, tools, the cursor) shows what it does everywhere
 * before it ships, not one hand-made screenshot at a time.
 *
 *   npm run paint-check -- --baseline     save the current look as the baseline
 *   npm run paint-check -- --only a,b     just those scenes
 *   npm run paint-check                   paint again and compare: a score per scene (0 = the same) and
 *                                         paint-check/latest/compare-<scene>.png (baseline | now | difference)
 *
 * Starts its own drawing server (empty rooms, nothing touches the real ones) and dev server. Needs the
 * places' photos and 3D data in client/public (npm run photos; deep-layers). Firefox: npx playwright install firefox.
 */
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, existsSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { firefox } from '@playwright/test';

const ROOT = new URL('..', import.meta.url).pathname;
const OUT = join(ROOT, 'paint-check');
const baseline = process.argv.includes('--baseline');
const RELAY = 8795, WEB = 5195, VIEW = { width: 1180, height: 885 };

/** Rows of strokes, left to right (screen px at VIEW). */
const rows = (tool, color, y0, y1, step, x0 = 150, x1 = 1050) => {
  const out = [];
  for (let y = y0; y <= y1; y += step) out.push({ tool, color, pts: Array.from({ length: Math.floor((x1 - x0) / 20) + 1 }, (_, i) => [x0 + i * 20, y + (i % 2 ? 6 : -6)]) });
  return out;
};
const SCENES = [
  // every tool on a flat sunlit wall, and over the rocks below it
  { name: 'colosseum-tools', place: 'colosseum', at: '0.3995,0.4735,0.58', strokes: [
    ...rows('pencil', '#1d3c8f', 300, 300, 1), ...rows('fountainPen', '#7a1fa2', 350, 350, 1), ...rows('crayon', '#e2322b', 400, 420, 20),
    ...rows('marker', '#f2c200', 470, 490, 20), ...rows('watercolor', '#1aa37a', 540, 700, 26)] },
  // a coat over trees, a bush and a railing: no speckle, holes or stripes
  { name: 'trees-railing', place: 'urban-street-01', at: '0.12,0.47,0.6', strokes: rows('watercolor', '#f2f2ee', 180, 740, 28, 80, 760) },
  // the road around a parked car: contact shadow, no glow
  { name: 'road-car', place: 'urban-street-01', at: '0.27,0.55,0.6', strokes: rows('watercolor', '#f2f2ee', 520, 850, 22) },
  // every tool at its biggest size: as sharp as at the usual size
  { name: 'big-brushes', place: 'colosseum', at: '0.3995,0.4735,0.58', sizes: 2.2, strokes: [
    ...rows('pencil', '#1d3c8f', 290, 290, 1), ...rows('fountainPen', '#7a1fa2', 350, 350, 1), ...rows('crayon', '#e2322b', 420, 420, 1),
    ...rows('marker', '#f2c200', 510, 510, 1), ...rows('watercolor', '#1aa37a', 620, 700, 80)] },
  // a graffiti wall: its dark outlines mustn't show through
  { name: 'graffiti', place: 'birbeck-street-underpass', at: '0.40,0.46,0.6', strokes: rows('watercolor', '#f2f2ee', 180, 740, 28, 80, 760) },
];
/** The brush cursor's preview over unpainted wall, per scene: [x, y]. */
const CURSOR = { 'colosseum-tools': [1100, 420], graffiti: [940, 420] };

function start(cmd, args, env) {
  const p = spawn(cmd, args, { cwd: ROOT, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  p.stdout.on('data', () => {}); p.stderr.on('data', () => {});
  return p;
}
async function waitFor(url) {
  for (let i = 0; i < 120; i++) { try { if ((await fetch(url)).status < 500) return; } catch { /* not yet */ } await new Promise((r) => setTimeout(r, 500)); }
  throw new Error(`${url} didn't come up`);
}

const tmp = mkdtempSync(join(tmpdir(), 'paint-check-'));
mkdirSync(join(tmp, 'snap')); mkdirSync(join(tmp, 'seeds'));
const relay = start('node', ['server/realtime.ts'], { PORT: String(RELAY), SNAPSHOT_DIR: join(tmp, 'snap'), SEEDS_DIR: join(tmp, 'seeds'), FLATTEN_AFTER_MS: '3600000', GEMINI_API_KEY: '', ALLOWED_ORIGINS: `http://localhost:${WEB},http://127.0.0.1:${WEB}` });
const web = start('node', [join(ROOT, 'node_modules/vite/bin/vite.js'), '--port', String(WEB), '--strictPort'], { RELAY_PORT: String(RELAY) });
const dir = join(OUT, baseline ? 'baseline' : 'latest');
mkdirSync(dir, { recursive: true });
const browser = await firefox.launch();
const report = [];
try {
  await waitFor(`http://localhost:${WEB}/`);
  const only = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1].split(',') : null;
  for (const scene of SCENES.filter((x) => !only || only.includes(x.name))) {
    const page = await browser.newPage({ viewport: VIEW });
    // the same strokes every run: brushes draw their bristles, drips and grain from Math.random
    // (reseeded right before painting: how many draws loading takes depends on timing)
    await page.addInitScript(() => {
      let a = 0;
      window.__seed = (v) => { a = v; };
      // while painting, the clock moves on a fixed step per pointer move: the pen splits strokes
      // over leaves by how many pieces began in the last moments, so a busy machine painted differently
      const real = performance.now.bind(performance);
      let fake = null;
      performance.now = () => fake ?? real();
      window.__clock = (step) => { fake = step === null ? null : (fake ?? real()) + step; };
      Math.random = () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    });
    // painted only once the place's surfaces are worked out properly, as someone who looks around first would
    const surfaces = page.waitForEvent('console', { predicate: (m) => /surfaces worked out|only rough surfaces|no deep data/.test(m.text()), timeout: 120000 });
    await page.goto(`http://localhost:${WEB}/`, { waitUntil: 'domcontentloaded' });
    await page.evaluate((k) => {
      localStorage.setItem('tutorialSeen', '1');
      if (k) localStorage.setItem('brushSizes', JSON.stringify(Object.fromEntries(['pencil', 'marker', 'crayon', 'fountainPen', 'watercolor', 'eraser'].map((t) => [t, k]))));
      else localStorage.removeItem('brushSizes');
    }, scene.sizes ?? 0);
    await page.goto(`http://localhost:${WEB}/${scene.place}?at=${scene.at}`, { waitUntil: 'domcontentloaded', timeout: 90000 });
    await page.waitForSelector('.pen-btn.marker', { timeout: 90000 });
    await surfaces;
    await page.waitForTimeout(2000); // the photo settled
    await page.evaluate(() => window.__seed(0x2f6b9c1d));
    // strokes go under the toolbar: let them through
    await page.addStyleTag({ content: '.toolbar, .toolbar *, .pen-container, .pen-container * { pointer-events: none !important; }' });
    let tool = null, color = null;
    for (const s of scene.strokes) {
      if (s.tool !== tool) { await page.locator(`.pen-btn.${s.tool}`).dispatchEvent('click'); tool = s.tool; }
      if (s.color !== color) { await page.locator('.color-picker-swatch input[type=color]').fill(s.color); color = s.color; }
      await page.mouse.move(...s.pts[0]); await page.mouse.down();
      // one point per frame: brushes take a frame's points together (speed, where a stroke breaks)
      for (const p of s.pts.slice(1)) {
        await page.evaluate(() => window.__clock(33));
        await page.mouse.move(...p);
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      }
      await page.mouse.up(); await page.evaluate(() => window.__clock(null)); await page.waitForTimeout(80);
    }
    const c = CURSOR[scene.name];
    if (c) { for (let k = 0; k < 4; k++) { await page.mouse.move(c[0] + k * 2, c[1] + k); await page.waitForTimeout(150); } }
    else await page.mouse.move(600, 60);
    await page.waitForTimeout(3000); // the strokes baked
    const file = join(dir, `${scene.name}.png`);
    await page.screenshot({ path: file });
    await page.close();
    if (baseline) { report.push(`${scene.name}: saved`); continue; }
    const base = join(OUT, 'baseline', `${scene.name}.png`);
    if (!existsSync(base)) { report.push(`${scene.name}: no baseline (npm run paint-check -- --baseline)`); continue; }
    // compare in a page: baseline | now | difference (x4), and how many pixels changed noticeably
    const cmp = await browser.newPage();
    const result = await cmp.evaluate(async ([a, b]) => {
      const load = (src) => new Promise((res) => { const i = new Image(); i.onload = () => res(i); i.src = src; });
      const [A, B] = await Promise.all([load(a), load(b)]);
      const w = A.width, h = A.height, cv = document.createElement('canvas');
      cv.width = w * 3; cv.height = h;
      const ctx = cv.getContext('2d');
      ctx.drawImage(A, 0, 0); ctx.drawImage(B, w, 0);
      const da = ctx.getImageData(0, 0, w, h), db = ctx.getImageData(w, 0, w, h), dd = ctx.createImageData(w, h);
      let changed = 0;
      for (let i = 0; i < da.data.length; i += 4) {
        const d = Math.abs(da.data[i] - db.data[i]) + Math.abs(da.data[i + 1] - db.data[i + 1]) + Math.abs(da.data[i + 2] - db.data[i + 2]);
        if (d > 30) changed++;
        dd.data[i] = dd.data[i + 1] = dd.data[i + 2] = Math.min(255, d * 4); dd.data[i + 3] = 255;
      }
      ctx.putImageData(dd, w * 2, 0);
      return { changed: changed / (w * h), png: cv.toDataURL('image/png') };
    }, [`data:image/png;base64,${readFileSync(base).toString('base64')}`, `data:image/png;base64,${readFileSync(file).toString('base64')}`]);
    await cmp.close();
    writeFileSync(join(dir, `compare-${scene.name}.png`), Buffer.from(result.png.split(',')[1], 'base64'));
    report.push(`${scene.name}: ${(result.changed * 100).toFixed(2)}% of pixels changed`);
  }
} catch (e) {
  report.push(`failed: ${e.message}`);
  process.exitCode = 1;
} finally {
  await browser.close();
  const gone = (p) => new Promise((r) => { if (p.exitCode !== null) r(); else { p.once('exit', r); p.kill(); } });
  await Promise.all([gone(relay), gone(web)]);
  try { rmSync(tmp, { recursive: true, force: true }); } catch { /* the OS cleans its temp folder */ }
}
console.log(report.join('\n'));
console.log(`(images: ${dir})`);
