/**
 * Snapshots: what's drawn in each place is saved to disk, so a restart (a deploy, a crash, a reboot)
 * doesn't wipe it.
 *
 * Per place, SNAPSHOT_DIR/<place id>/ holds its paint-layer tiles (<x>_<y>.webp, the same tiles
 * GET /api/layer serves) and state.json: each tile's version (so browsers' cached tiles stay valid)
 * and the fresh strokes that aren't in the layer yet, with their moderation state (the ones still
 * waiting to be checked get checked after the restart).
 *
 * The paint of each drawing that's kept apart (drawings.ts) is there as well: <piece>-<x>_<y>.webp, and
 * base-<x>_<y>.webp for what's under them. Drawings whose time was up are in .gone/ for two weeks.
 *
 * A place is written to a temporary folder first and then swapped in, so a crash mid-write leaves
 * the previous snapshot whole. The relay saves changed places every SNAPSHOT_EVERY_MS and once more
 * when it's stopped.
 */
import { existsSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { link, mkdir, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { FinishedStroke } from '../shared/realtime.ts';
import type { Drawing } from './drawings.ts';
import type { Tile } from './layer.ts';

export const SNAPSHOT_DIR = process.env.SNAPSHOT_DIR ?? new URL('../snapshots/', import.meta.url).pathname;
const TILE = /^(?:(\w+)-)?(\d+_\d+)\.webp$/;
const ID = /^[\w-][\w.-]*$/;

export interface SavedStroke { stroke: FinishedStroke; added: number; author: string; artist?: string; mod: 'pending' | 'ok' | 'hold'; drawing?: string }
/** drawn: when something was last drawn there that everyone sees (0: unknown, e.g. only a seed) */
/** when a drawing there was last rated worth keeping for months / exceptional (moderation's lifespan) */
export interface Great { months?: number; exceptional?: number }
/** about a place besides what everyone sees: its best ratings, who drew there (scrambled browser ids), and its drawings one by one */
export interface PlaceInfo {
  great: Great;
  artists: string[];
  keep?: boolean;
  own?: SavedStroke[];
  drawings?: Drawing[];
  base?: Map<string, Tile>;
  pieces?: { id: string; drawing: string; tiles: Map<string, Tile> }[];
}
export interface Saved extends PlaceInfo { tiles: Map<string, Tile>; strokes: SavedStroke[]; drawn: number }
interface StateFile extends Omit<Partial<PlaceInfo>, 'base' | 'pieces'> { versions: Record<string, number>; strokes: SavedStroke[]; drawn?: number; pieces?: { id: string; drawing: string }[] }

/** The tiles in a folder, by what's before the dash in their names ('' for the ones everyone sees). */
function readTiles(dir: string, versions: Record<string, number>): Map<string, Map<string, Tile>> {
  const out = new Map<string, Map<string, Tile>>();
  for (const f of readdirSync(dir)) {
    const m = TILE.exec(f);
    if (!m) continue;
    const of = m[1] ?? '', buf = readFileSync(join(dir, f));
    writtenAs.set(buf, join(dir, f));
    if (!out.has(of)) out.set(of, new Map());
    out.get(of)!.set(m[2], { buf, version: versions[m[2]] ?? Date.now() });
  }
  return out;
}
/** The file each tile was last saved in: one that hasn't changed isn't written again. */
const writtenAs = new WeakMap<Buffer, string>();
async function writeTile(buf: Buffer, file: string, final: string): Promise<void> {
  const before = writtenAs.get(buf);
  const linked = before && await link(before, file).then(() => true, () => false);
  if (!linked) await writeFile(file, buf);
  writtenAs.set(buf, final);
}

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
      const all = readTiles(dir, state.versions), tiles = all.get('') ?? new Map<string, Tile>();
      const strokes = state.strokes ?? [];
      // saved before this was recorded: the newest baked tile or kept stroke (seed tiles' versions are hashes, not times)
      const times = [...Object.values(state.versions), ...strokes.filter(s => s.mod === 'ok').map(s => s.added)].filter(t => t > 1.6e12 && t <= Date.now());
      out.set(id, { tiles, strokes, drawn: state.drawn ?? Math.max(0, ...times), great: state.great ?? {}, artists: state.artists ?? [],
        keep: state.keep, own: state.own, drawings: state.drawings, ...(state.pieces ? { base: all.get('base') ?? new Map(), pieces: state.pieces.map(p => ({ ...p, tiles: all.get(p.id) ?? new Map() })) } : {}) });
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
  if (!tiles.size && !strokes.length && !info.own?.length) {
    await rm(final, { recursive: true, force: true });
    return;
  }
  const tmp = `${final}.tmp-${process.pid}-${Date.now()}`;
  await mkdir(tmp, { recursive: true });
  const versions: Record<string, number> = {};
  for (const [key, t] of tiles) {
    versions[key] = t.version;
    await writeTile(t.buf, join(tmp, `${key}.webp`), join(final, `${key}.webp`));
  }
  const apart = info.pieces?.length ? [{ id: 'base', tiles: info.base ?? new Map<string, Tile>() }, ...info.pieces] : [];
  for (const p of apart) for (const [key, t] of p.tiles) await writeTile(t.buf, join(tmp, `${p.id}-${key}.webp`), join(final, `${p.id}-${key}.webp`));
  await writeFile(join(tmp, 'state.json'), JSON.stringify({
    versions, strokes, drawn, great: info.great, artists: info.artists, keep: info.keep, own: info.own, drawings: info.drawings,
    ...(apart.length ? { pieces: info.pieces!.map(({ id, drawing }) => ({ id, drawing })) } : {}),
  } satisfies StateFile));
  const old = `${final}.old`;
  await rm(old, { recursive: true, force: true });
  if (existsSync(final)) await rename(final, old);
  await rename(tmp, final);
  await rm(old, { recursive: true, force: true });
}

// ── drawings whose time was up: .gone/<place>/<drawing>/ ──
const GONE = join(SNAPSHOT_DIR, '.gone'), GONE_MS = 14 * 24 * 3_600_000;

export async function saveGone(place: string, drawing: Drawing, tiles: Map<string, Tile>): Promise<void> {
  if (!ID.test(place)) return;
  const dir = join(GONE, place, drawing.id);
  await mkdir(dir, { recursive: true });
  for (const [key, t] of tiles) await writeFile(join(dir, `${key}.webp`), t.buf);
  await writeFile(join(dir, 'state.json'), JSON.stringify(drawing));
}
export function loadGone(place: string, id: string): { drawing: Drawing; tiles: Map<string, Tile> } | null {
  const dir = join(GONE, place, id);
  if (!ID.test(place) || !ID.test(id) || !existsSync(join(dir, 'state.json'))) return null;
  return { drawing: JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')) as Drawing, tiles: readTiles(dir, {}).get('') ?? new Map() };
}
const goneNow = () => (existsSync(GONE) ? readdirSync(GONE).flatMap(place => readdirSync(join(GONE, place)).map(id => ({ place, id }))) : []);
export const listGone = () => goneNow().map(g => ({ ...g, lifespan: loadGone(g.place, g.id)?.drawing.lifespan }));
/** The ones from more than two weeks ago are really gone. */
export async function forgetGone(): Promise<void> {
  if (!existsSync(GONE)) return;
  for (const place of await readdir(GONE)) for (const id of await readdir(join(GONE, place))) {
    const dir = join(GONE, place, id);
    if (Date.now() - (await stat(dir)).mtimeMs > GONE_MS) await rm(dir, { recursive: true, force: true });
  }
}
