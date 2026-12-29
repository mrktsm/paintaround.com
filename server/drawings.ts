/**
 * What's painted in a place once it's flattened, drawing by drawing. People get one image of it all (`shown`),
 * but each drawing's own paint is kept as well, so one can go later without a trace on the others: scribbles
 * after a day, quick doodles after a few, and good drawings stay (see LIFE).
 */
import sharp from 'sharp';
import { PAINT_LAYER, type FinishedStroke, type LayerTiles } from '../shared/realtime.ts';
import { cutStrokes, PaintLayer, type CutStroke } from './layer.ts';
import { near, type Box, type Lifespan } from './moderation.ts';

const DAY = Number(process.env.DAY_MS ?? 24 * 3_600_000);
/** How long a drawing stays up after it was last worked on, by its rating (0: it stays). */
const LIFE: Record<Lifespan, number> = { days: DAY, weeks: 3 * DAY, months: 0, exceptional: 0 };
const RANK: Record<Lifespan, number> = { days: 0, weeks: 1, months: 2, exceptional: 3 };
/** A place remembers this many drawings one by one; beyond it, the ones with the least time left go early. */
const MAX_DRAWINGS = 400;
const MAX_BOXES = 100;

export const isGood = (l?: Lifespan): boolean => l === 'months' || l === 'exceptional';

/** One person's drawing in one spot, however many sittings it took. */
export interface Drawing {
  id: string;
  by: string;
  lifespan?: Lifespan;
  /** when it goes (0: it stays) */
  until: number;
  /** when it was last worked on, and in how many goes it was checked */
  at: number;
  looks: number;
  /** where its paint is */
  boxes: Box[];
  /** who else was painting on that spot before it was good: it's theirs too */
  with: string[];
}
/** Some of a drawing's paint, between what was painted before and after it. */
export interface Piece { id: string; drawing: string; layer: PaintLayer }

let made = 0;
const newId = () => `${Date.now().toString(36)}${(made++ % 1296).toString(36).padStart(2, '0')}`;

export class Drawings {
  readonly byId = new Map<string, Drawing>();

  /** The drawing these new strokes belong to: one this person was already making right there, or a new one. */
  of(by: string, boxes: Box[]): Drawing {
    let d = [...this.byId.values()].findLast(o => o.by === by && o.boxes.some(a => boxes.some(b => near(a, b))));
    if (!d) this.byId.set((d = { id: newId(), by, until: 0, at: 0, looks: 0, boxes: [], with: [] }).id, d);
    return d;
  }

  /** It was checked (again), with this rating: its best one so far counts. */
  rated(d: Drawing, boxes: Box[], lifespan: Lifespan = 'weeks', now = Date.now()): void {
    const wasGood = isGood(d.lifespan);
    d.boxes = [...d.boxes, ...boxes].slice(-MAX_BOXES);
    d.at = now;
    d.looks++;
    this.rate(d, lifespan);
    if (isGood(d.lifespan) && !wasGood) {
      const together = [...this.byId.values()].filter(o => o.by !== d.by && now - o.at < DAY / 12 && o.boxes.some(a => d.boxes.some(b => near(a, b, 1))));
      d.with = [...new Set([...d.with, ...together.map(o => o.by)])];
    }
  }

  rate(d: Drawing, lifespan: Lifespan): void {
    if (!d.lifespan || RANK[lifespan] > RANK[d.lifespan]) d.lifespan = lifespan;
    const life = LIFE[d.lifespan];
    d.until = life && d.at + life;
  }

  /** The drawings whose time is up, and the ones a very full place can't keep. */
  due(now = Date.now()): Drawing[] {
    const passing = [...this.byId.values()].filter(d => d.until).sort((a, b) => a.until - b.until);
    const extra = Math.max(0, this.byId.size - MAX_DRAWINGS);
    return passing.filter((d, i) => i < extra || d.until <= now);
  }
}

/** All the flattened paint of a place. */
export class Paint {
  /** everything together, as people see it */
  readonly shown = new PaintLayer();
  /** paint that belongs to no drawing (a seed, or from before drawings were kept apart): at the bottom, it stays */
  readonly base = new PaintLayer();
  /** the drawings' paint, bottom first */
  pieces: Piece[] = [];

  get bytes(): number {
    return this.pieces.reduce((sum, p) => sum + p.layer.bytes, this.shown.bytes + this.base.bytes);
  }

  /** Flatten these strokes (oldest first). Returns the tiles that changed. */
  async bake(strokes: { stroke: FinishedStroke; drawing?: string }[]): Promise<LayerTiles> {
    const cuts = await cutStrokes(strokes.map(s => s.stroke));
    const each = new Map<string, CutStroke[]>();
    strokes.forEach((s, i) => each.set(s.drawing ?? '', [...(each.get(s.drawing ?? '') ?? []), cuts[i]]));
    for (const [drawing, cut] of each) {
      if (!drawing) { await this.base.paint(cut); continue; }
      const fresh = new PaintLayer();
      await fresh.paint(cut);
      if (!fresh.tiles.size) continue;
      const last = this.pieces.findLastIndex(p => p.drawing === drawing);
      // more of the same goes with it, unless someone painted there since: then it's on top of that
      let covered = last < 0;
      for (const p of this.pieces.slice(last + 1)) covered ||= (await overlap(p.layer, fresh)).both > 0;
      if (covered) this.pieces.push({ id: newId(), drawing, layer: fresh });
      else await this.pieces[last].layer.paint(cut);
    }
    return this.shown.paint(cuts);
  }

  /** A drawing's own paint. */
  of(drawing: string): PaintLayer[] {
    return this.pieces.filter(p => p.drawing === drawing).map(p => p.layer);
  }

  /** Take drawings out: what was under them shows again. Returns the tiles that changed. */
  async remove(drawings: Set<string>): Promise<LayerTiles> {
    const gone = this.pieces.filter(p => drawings.has(p.drawing));
    this.pieces = this.pieces.filter(p => !drawings.has(p.drawing));
    const changed: LayerTiles = {};
    for (const key of new Set(gone.flatMap(p => [...p.layer.tiles.keys()]))) {
      const stack = [this.base, ...this.pieces.map(p => p.layer)].flatMap(l => l.tiles.get(key)?.buf ?? []);
      changed[key] = this.shown.set(key, await stacked(stack));
    }
    return changed;
  }

  /** Put a whole drawing (back) on top. */
  async add(drawing: string, layer: PaintLayer): Promise<LayerTiles> {
    this.pieces.push({ id: newId(), drawing, layer });
    const changed: LayerTiles = {};
    for (const [key, t] of layer.tiles) changed[key] = this.shown.set(key, await stacked([this.shown.tiles.get(key)?.buf ?? [], t.buf].flat()));
    return changed;
  }
}

/** Tiles on top of each other, bottom first (null: none). */
async function stacked(tiles: Buffer[]): Promise<Buffer | null> {
  if (tiles.length < 2) return tiles[0] ?? null;
  return sharp(await sharp(tiles[0]).composite(tiles.slice(1).map(input => ({ input }))).png().toBuffer()).webp({ lossless: true }).toBuffer();
}

/** Several layers as one, bottom first. */
export async function merged(layers: PaintLayer[]): Promise<PaintLayer> {
  const out = new PaintLayer();
  for (const key of new Set(layers.flatMap(l => [...l.tiles.keys()]))) out.set(key, await stacked(layers.flatMap(l => l.tiles.get(key)?.buf ?? [])));
  return out;
}

/** Painted or not, for each 8 x 8 px of a tile. */
const CELLS = PAINT_LAYER.tile / 8;
const masks = new WeakMap<Buffer, Uint8Array>();
async function maskOf(tile: Buffer): Promise<Uint8Array> {
  let m = masks.get(tile);
  if (!m) {
    const alpha = await sharp(tile).ensureAlpha().extractChannel(3).resize(CELLS, CELLS, { fit: 'fill' }).raw().toBuffer();
    masks.set(tile, (m = Uint8Array.from(alpha, a => (a > 64 ? 1 : 0))));
  }
  return m;
}
const count = (m: Uint8Array) => m.reduce((n, x) => n + x, 0);

/** How much paint two layers have, and how much of it is in the same spot (in cells). */
export async function overlap(a: PaintLayer, b: PaintLayer): Promise<{ a: number; b: number; both: number }> {
  const out = { a: 0, b: 0, both: 0 };
  const shared = [...a.tiles.keys()].filter(key => b.tiles.has(key));
  if (!shared.length) return out;
  for (const t of a.tiles.values()) out.a += count(await maskOf(t.buf));
  for (const t of b.tiles.values()) out.b += count(await maskOf(t.buf));
  for (const key of shared) {
    const [m, n] = [await maskOf(a.tiles.get(key)!.buf), await maskOf(b.tiles.get(key)!.buf)];
    for (let i = 0; i < m.length; i++) out.both += m[i] & n[i];
  }
  return out;
}

/** Flattened paint in the shape of strokes, for the pictures a drawing is judged by. */
export function asStrokes(layers: PaintLayer[]): FinishedStroke[] {
  const { width: W, height: H, tile: T } = PAINT_LAYER;
  return layers.flatMap(l => [...l.tiles].map(([key, t]) => {
    const [x, y] = key.split('_').map(Number), [u0, v0, u1, v1] = [(x * T) / W, (y * T) / H, ((x + 1) * T) / W, ((y + 1) * T) / H];
    return {
      id: `tile-${key}`, image: `data:image/webp;base64,${t.buf.toString('base64')}`, gridBasic: [[[u0, v0], [u1, v0]], [[u0, v1], [u1, v1]]], gridRows: 1, gridCols: 1,
      srcWidth: T, srcHeight: T, referenceFov: 90, isRainbow: true, toolType: 'marker', // (rainbow: its colours stay as they are)
    } satisfies FinishedStroke;
  }));
}
