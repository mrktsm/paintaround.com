import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildShell, EYE, SKY_M, type Shell } from '../../client/src/explore/diveShell.ts';

const W = 2048, H = 1024;
/** A made-up place: how far things are in each direction (`up`: degrees above the horizon, `round`: 0 to 360; 0: sky). */
function place(far: (up: number, round: number) => number): Shell {
  const depth = new Float32Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) depth[y * W + x] = far(90 - ((y + 0.5) / H) * 180, (x / W) * 360);
  return buildShell(depth);
}
const ground = (up: number) => Math.min(60, EYE / Math.sin(-up * Math.PI / 180));
/** A flat ceiling this high. */
const ceiling = (up: number, metres: number) => Math.min(60, (metres - EYE) / Math.sin(up * Math.PI / 180));

/** The triangles in part of the shell that reach across a jump in depth: from away from the spot, long streaks. */
function streaks(s: Shell, from: number, count: number): number {
  const far = (q: number) => Math.hypot(s.pos[q * 3], s.pos[q * 3 + 1], s.pos[q * 3 + 2] - EYE);
  let n = 0;
  for (let i = from; i < from + count; i += 3) {
    const r = [far(s.index[i]), far(s.index[i + 1]), far(s.index[i + 2])];
    if (Math.max(...r) / Math.min(...r) > 1.3 && Math.max(...r) <= SKY_M * 1.01) n++;
  }
  return n;
}
const ceilingAt = (s: Shell) => s.count + s.curtains;

test('under trees, the leaves drawn on the way down never reach to the sky behind them', () => {
  // leaves 8 m up over most of the street, with sky in the gaps
  const s = place((up, round) => up < 0 ? ground(up) : up > 20 && Math.floor(round / 6) % 4 !== 0 ? ceiling(up, 8) : 0);
  assert.ok(s.ceiling > 0, 'the leaves are overhead');
  assert.equal(streaks(s, ceilingAt(s), s.ceiling), 0);
  assert.equal(s.beams, 0, 'what fills the gaps is only drawn at the spot');
  assert.ok(s.curtains > 0);
});

test('in a hall, what is behind the beams waits until you are under the roof', () => {
  const s = place((up, round) => up < 0 ? ground(up) : ceiling(up, Math.floor(round / 10) % 3 === 0 ? 6 : 12));
  assert.ok(s.roofM !== null && s.ceiling > 0);
  assert.equal(streaks(s, ceilingAt(s), s.ceiling), 0);
  assert.ok(streaks(s, ceilingAt(s) + s.ceiling, s.beams) > 0);
});

test('every triangle is drawn once, in one part or another', () => {
  const s = place((up) => up < 0 ? ground(up) : 0);
  assert.equal(s.count + s.curtains + s.ceiling + s.beams, s.index.length);
  assert.equal(s.index.length, 512 * 256 * 6);
  assert.equal(s.roofM, null);
});
