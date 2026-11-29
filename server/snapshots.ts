/**
 * Snapshots: what's drawn in each place is saved to disk, so a restart (a deploy, a crash, a reboot)
 * doesn't wipe it.
 *
 * Per place, SNAPSHOT_DIR/<place id>/ holds its paint-layer tiles (<x>_<y>.webp, the same tiles
 * GET /api/layer serves) and state.json: each tile's version (so browsers' cached tiles stay valid)
 * and the fresh strokes that aren't in the layer yet, with their moderation state. Strokes still
 * waiting for moderation aren't saved: they'd come back unchecked.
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

export interface SavedStroke { stroke: FinishedStroke; added: number; author: string; mod: 'ok' | 'hold' }
export interface Saved { tiles: Map<string, Tile>; strokes: SavedStroke[] }
interface StateFile { versions: Record<string, number>; strokes: SavedStroke[] }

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
      out.set(id, { tiles, strokes: state.strokes ?? [] });
    } catch (e) {
      console.warn(`[snapshots] ${id}: not loaded (${(e as Error).message})`);
    }
  }
  return out;
}

/** Save a place (replacing its previous snapshot). Nothing drawn there: its snapshot is removed. */
export async function saveSnapshot(id: string, tiles: Map<string, Tile>, strokes: SavedStroke[]): Promise<void> {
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
  await writeFile(join(tmp, 'state.json'), JSON.stringify({ versions, strokes } satisfies StateFile));
  const old = `${final}.old`;
  await rm(old, { recursive: true, force: true });
  if (existsSync(final)) await rename(final, old);
  await rename(tmp, final);
  await rm(old, { recursive: true, force: true });
}
