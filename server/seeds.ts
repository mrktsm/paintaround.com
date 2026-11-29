/**
 * Seed drawings: a place can start with paint already on it (like the demo scene on the wall by the
 * Colosseum), so it comes back after every restart instead of living only in memory like the rest.
 *
 * A seed is paint-layer tiles, server/seeds/<place id>/<x>_<y>.webp: exactly what GET /api/layer serves
 * (PAINT_LAYER tiles). Rooms with a seed start their layer from it; strokes drawn there later flatten
 * on top as usual. To make one: draw it locally, let it flatten, and save the room's tiles here.
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Tile } from './layer.ts';

const DIR = process.env.SEEDS_DIR ?? new URL('./seeds/', import.meta.url).pathname;
const TILE = /^(\d+)_(\d+)\.webp$/;
const ID = /^[\w.-]+$/;

/** place id -> its seed tiles. A tile's version is a hash of its pixels: the same across restarts (caches stay valid). */
const seeds = new Map<string, Map<string, Tile>>();
if (existsSync(DIR)) {
  for (const id of readdirSync(DIR)) {
    if (!ID.test(id)) continue;
    const tiles = new Map<string, Tile>();
    for (const f of readdirSync(join(DIR, id))) {
      const m = TILE.exec(f);
      if (!m) continue;
      const buf = readFileSync(join(DIR, id, f));
      tiles.set(`${m[1]}_${m[2]}`, { buf, version: parseInt(createHash('sha1').update(buf).digest('hex').slice(0, 12), 16) });
    }
    if (tiles.size) seeds.set(id, tiles);
  }
}

/** The places that start with a drawing. */
export const seededPlaces = (): string[] => [...seeds.keys()];
/** A place's seed tiles, if it has any. */
export const seedTiles = (id: string): Map<string, Tile> | undefined => seeds.get(id);
