/**
 * Snapshots: what's drawn in each place is saved to disk, so a restart (a deploy, a crash, a reboot)
 * doesn't wipe it.
 *
 * Per place, SNAPSHOT_DIR/<place id>/ holds its paint-layer tiles (<x>_<y>.webp, the same tiles
 * GET /api/layer serves) and state.json: each tile's version (so browsers' cached tiles stay valid)
 * and the fresh strokes that aren't in the layer yet, with their moderation state (the ones still
 * waiting to be checked get checked after the restart).
 *
 * A place is written to a temporary folder first and then swapped in, so a crash mid-write leaves
 * the previous snapshot whole. The relay saves changed places every SNAPSHOT_EVERY_MS and once more
 * when it's stopped.
 */
import { existsSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { FinishedStroke } from '../shared/realtime.ts';
import type { Tile } from './layer.ts';

export const SNAPSHOT_DIR = process.env.SNAPSHOT_DIR ?? new URL('../snapshots/', import.meta.url).pathname;
const TILE = /^(\d+)_(\d+)\.webp$/;
const ID = /^[\w.-]+$/;

export interface SavedStroke { stroke: FinishedStroke; added: number; author: string; artist?: string; mod: 'pending' | 'ok' | 'hold' }
/** drawn: when something was last drawn there that everyone sees (0: unknown, e.g. only a seed) */
/** when a drawing there was last rated worth keeping for months / exceptional (moderation's lifespan) */
export interface Great { months?: number; exceptional?: number }
/** about a place besides its paint: its best ratings, and who drew there (scrambled browser ids) */
export interface PlaceInfo { great: Great; artists: string[] }
export interface Saved extends PlaceInfo { tiles: Map<string, Tile>; strokes: SavedStroke[]; drawn: number }
interface StateFile { versions: Record<string, number>; strokes: SavedStroke[]; drawn?: number; great?: Great; artists?: string[] }

/** Every saved place, read once at startup. Unreadable ones are skipped (and logged), never fatal. */
export function loadSnapshots(): Map<string, Saved> {
  const out = new Map<string, Saved>();
  if (!existsSync(SNAPSHOT_DIR)) return out;
  // stopped between moving the old snapshot aside and the new one in: the old one is all there is
  for (const f of readdirSync(SNAPSHOT_DIR)) {
    if (f.includes('.tmp-')) { rmSync(join(SNAPSHOT_DIR, f), { recursive: true, force: true }); continue; } // half-written
    const base = f.endsWith('.old') ? f.slice(0, -4) : null;
    if (base && ID.test(base) && !existsSync(join(SNAPSHOT_DIR, base))) renameSync(join(SNAPSHOT_DIR, f), join(SNAPSHOT_DIR, base));
  }
  for (const id of readdirSync(SNAPSHOT_DIR)) {
    if (!ID.test(id) || id.includes('.tmp-') || id.endsWith('.old')) continue;
    try {
      const dir = join(SNAPSHOT_DIR, id);
      const state = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')) as StateFile;
      const tiles = new Map<string, Tile>();
      for (const f of readdirSync(dir)) {
        const m = TILE.exec(f);
        if (!m) continue;
        const key = `${m[1]}_${m[2]}`;
        tiles.set(key, { buf: readFileSync(join(dir, f)), version: state.versions[key] ?? Date.now() });
      }
      const strokes = state.strokes ?? [];
      // saved before this was recorded: the newest baked tile or kept stroke (seed tiles' versions are hashes, not times)
      const times = [...Object.values(state.versions), ...strokes.filter(s => s.mod === 'ok').map(s => s.added)].filter(t => t > 1.6e12 && t <= Date.now());
      out.set(id, { tiles, strokes, drawn: state.drawn ?? Math.max(0, ...times), great: state.great ?? {}, artists: state.artists ?? [] });
    } catch (e) {
      console.warn(`[snapshots] ${id}: not loaded (${(e as Error).message})`);
    }
  }
  return out;
}

/** Save a place (replacing its previous snapshot). Nothing drawn there: its snapshot is removed. */
export async function saveSnapshot(id: string, tiles: Map<string, Tile>, strokes: SavedStroke[], drawn = 0, info: PlaceInfo = { great: {}, artists: [] }): Promise<void> {
  if (!ID.test(id)) return;
  const final = join(SNAPSHOT_DIR, id);
  if (!tiles.size && !strokes.length) {
    await rm(final, { recursive: true, force: true });
    return;
  }
  const tmp = `${final}.tmp-${process.pid}-${Date.now()}`;
  await mkdir(tmp, { recursive: true });
  const versions: Record<string, number> = {};
  for (const [key, t] of tiles) {
    versions[key] = t.version;
    await writeFile(join(tmp, `${key}.webp`), t.buf);
  }
  await writeFile(join(tmp, 'state.json'), JSON.stringify({ versions, strokes, drawn, great: info.great, artists: info.artists } satisfies StateFile));
  const old = `${final}.old`;
  await rm(old, { recursive: true, force: true });
  if (existsSync(final)) await rename(final, old);
  await rename(tmp, final);
  await rm(old, { recursive: true, force: true });
}
