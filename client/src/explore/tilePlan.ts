/**
 * Which pieces of the satellite picture a flight passes over, and when, worked out before it sets off: the map
 * only asks for what it's over right now, and by the time that's in, it's somewhere else.
 *
 * Pure: satellite.ts does the loading.
 */
const TILE = 256;
/** The finest there is. */
export const FINEST = 19;
const ROUND_THE_EARTH_M = 40_075_017;

/** What the map shows, looking straight down: its middle, which way is up, metres of ground from top to bottom. */
export interface Look { lng: number; lat: number; bearing: number; metres: number }
/** A tile (z/y/x) the flight needs, from and until when (ms from its start). The lower its rank, the more it's worth. */
export interface Needed { tile: string; from: number; until: number; rank: number }

/** How much coarser than the screen could show the map's two lower layers are, in levels (esriPreviewStyle.ts). */
export const UNDER = 1, OVERVIEW = 3;
/** On show for less than this, a level of detail rushes by, and what's under it will do if it has to, ms. */
const DWELL_MS = 300;
/** What each tile is worth (Needed.rank). First the coarse ones, a handful, so there's always a picture. Then what
 * stays on show: where you end up matters most (Esri's coarser levels are another picture, browner: a tile missing
 * there is a brown block). What rushes by last. */
export const RANK = { overview: 0, under: 1, full: 2, underInPassing: 3, fullInPassing: 4, fine: 5 } as const;

/** The tiles for a flight, the ones worth most first. `looks`: along the way, every 50 ms or so; `screen`: css px. */
export function tilesAlong(looks: { at: number; look: Look }[], screen: { w: number; h: number }): Needed[] {
  const found = new Map<string, Needed & { coarser: number }>();
  const levels = new Map<number, { from: number; until: number }>(); // (when each is the one on show)
  for (const { at, look } of looks) {
    const across = look.metres / (ROUND_THE_EARTH_M * Math.cos((look.lat * Math.PI) / 180)); // share of the world, top to bottom
    const level = Math.round(Math.log2(screen.h / across / TILE)), full = Math.min(FINEST, level);
    const seen = levels.get(full) ?? { from: at, until: at };
    seen.until = at;
    levels.set(full, seen);
    for (const coarser of [0, UNDER, OVERVIEW]) if (coarser <= full) for (const tile of onScreen(look, across, screen.w / screen.h, full - coarser)) {
      const f = found.get(tile) ?? { tile, from: at, until: at, rank: 0, coarser };
      f.until = at;
      f.coarser = Math.max(f.coarser, coarser);
      found.set(tile, f);
    }
  }
  const rankOf = (tile: string, coarser: number) => {
    if (coarser === OVERVIEW) return RANK.overview;
    const l = levels.get(Number(tile.split('/')[0]) + coarser), dwell = l ? l.until - l.from : 0;
    return dwell >= DWELL_MS ? (coarser ? RANK.under : RANK.full) : coarser ? RANK.underInPassing : RANK.fullInPassing;
  };
  return [...found.values()]
    .map(({ coarser, ...f }) => ({ ...f, rank: rankOf(f.tile, coarser) }))
    .sort((a, b) => a.rank - b.rank || a.from - b.from);
}

/** The tiles of one level on screen, the middle ones first. */
function onScreen({ lng, lat, bearing }: Look, across: number, aspect: number, z: number): string[] {
  const n = 2 ** z, s = Math.sin((lat * Math.PI) / 180), b = (bearing * Math.PI) / 180;
  const x = ((lng + 180) / 360) * n, y = (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * n;
  const hh = (across * n) / 2, hw = hh * aspect, c = Math.cos(b), d = Math.sin(b);
  const rx = Math.abs(hw * c) + Math.abs(hh * d), ry = Math.abs(hw * d) + Math.abs(hh * c); // (around the turned screen)
  const tiles: { tile: string; off: number }[] = [];
  for (let ty = Math.max(0, Math.floor(y - ry)); ty <= Math.min(n - 1, Math.floor(y + ry)); ty++) {
    for (let tx = Math.floor(x - rx); tx <= Math.floor(x + rx); tx++) {
      // (a turned screen doesn't reach its box's corners)
      const ex = tx + 0.5 - x, ey = ty + 0.5 - y, half = (Math.abs(c) + Math.abs(d)) / 2;
      if (Math.abs(ex * c + ey * d) > hw + half || Math.abs(ey * c - ex * d) > hh + half) continue;
      tiles.push({ tile: `${z}/${ty}/${((tx % n) + n) % n}`, off: Math.hypot(ex, ey) });
    }
  }
  return tiles.sort((p, q) => p.off - q.off).map((t) => t.tile);
}

/**
 * Van Wijk & Nuij's path ("Smooth and efficient zooming and panning", 2003; what map flyTo does): as high as it
 * must go for the ground to never rush past faster than a steady pace on screen. `w0`, `w1`: how much is in view
 * at the start and the end, `u`: how far apart they are, all in the same unit. At `s` (0 .. `length`): how far
 * along, and how much is in view.
 */
export function smoothPath(w0: number, w1: number, u: number): { length: number; at(s: number): [number, number] } {
  const R = 1.42;
  if (u < w0 * 1e-6) {
    const k = w1 < w0 ? -1 : 1;
    return { length: Math.abs(Math.log(w1 / w0)) / R, at: (s) => [0, w0 * Math.exp(k * R * s)] };
  }
  const b = (w: number, sign: number) => (w1 * w1 - w0 * w0 + sign * R ** 4 * u * u) / (2 * w * R * R * u);
  const r = (v: number) => -Math.asinh(v); // (ln(-b + sqrt(b² + 1)), without cancelling out)
  const r0 = r(b(w0, 1)), r1 = r(b(w1, -1)), k = w0 / (R * R);
  return {
    length: (r1 - r0) / R,
    at: (s) => [k * Math.cosh(r0) * Math.tanh(R * s + r0) - k * Math.sinh(r0), (w0 * Math.cosh(r0)) / Math.cosh(R * s + r0)],
  };
}
