/**
 * Loads the satellite picture (Esri's World Imagery), for the map's layers and ahead of a flight (tilePlan.ts).
 *
 * Esri only speaks HTTP/1.1: a browser fetches six tiles at a time from a server, and calling one off midway
 * costs its connection too. Left to the map, which calls off whatever it has flown past, a dive got 13 of the 112
 * tiles it asked for, and ended in a blur (Jan 2027). So: both of Esri's servers, what's on its way is let
 * finish (and kept), what nobody wants any more never sets off, and what's worth most goes first.
 */
import { addProtocol, config } from 'maplibre-gl';
import { FIREFOX, unpack } from '../pool/unpack';
import { RANK, type Needed } from './tilePlan';

// Public Esri imagery service. These URLs do not configure an ArcGIS account, subscription, or usage entitlement.
const SERVERS = ['services', 'server'].map((name) => `https://${name}.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile`);
const AT_ONCE = 6; // from each
/** Esri's "Map data not yet available" tile: the same grey picture, byte for byte, wherever there's no imagery this close */
const PLACEHOLDER_BYTES = 2521;
/** Tiles kept as they came, about 20 KB each (the map keeps the unpacked ones, 15 times that). */
const KEEP = window.matchMedia('(pointer: coarse)').matches ? 400 : 1200;

/** The map's layers, by what they're worth (RANK). */
export type Layer = 'overview' | 'under' | 'full' | 'fine';
/** The finest layer only sharpens a map that's standing still: it waits until it has been, this long, ms. */
const SETTLED_MS = 180;

interface Wanted {
  tile: string; rank: number;
  /** When it's first on screen, and when it's gone again (performance.now). */
  from: number; until: number;
  /** The map's layers waiting for it: none for what's only planned. */
  waiting: Set<(bytes: ArrayBuffer | Error) => void>;
}
const have = new Map<string, ArrayBuffer>();
const queue = new Map<string, Wanted>();
const loading = new Map<string, Wanted>();
const busy = SERVERS.map(() => 0);
/** Until when a flight is on. */
let flying = 0;
/** The levels of detail it rushes through, where those stay a level coarser, which at that speed can't be seen: on a
 * slow line, and in Firefox (there every tile put up costs the page's thread a good part of a millisecond, and the
 * flight stuttered over them). */
let passing = new Set<number>();
/** Tiles the map asked for of a level like that: theirs once the flight is over, if it's still waiting. */
const held = new Set<() => void>();
let wake: ReturnType<typeof setTimeout> | undefined, landing: ReturnType<typeof setTimeout> | undefined;

/** How fast tiles have been coming in, bytes/ms, and since when they've been coming without a break. */
let speed = Infinity, since = 0, got = 0;
/** Slower than this (about 12 Mbit/s), a flight does without the finest tiles of what it rushes through. And on the way
 * into a place (`sharing`), whose photo is on the same line, it loads only the coarser ones, and few at once. */
const SLOW = 1500, FEW = 1;
let sharing = false;

const levelOf = (tile: string) => Number(tile.slice(0, tile.indexOf('/')));
/** Which server has a tile: always the same one, so the browser's own cache finds it again. */
const serverOf = (tile: string) => { const [, y, x] = tile.split('/').map(Number); return (x + y) % SERVERS.length; };

function next(): void {
  clearTimeout(wake);
  const now = performance.now(), slow = sharing && speed < SLOW && now < flying, atOnce = slow ? FEW : AT_ONCE;
  let soon = Infinity;
  const left: Wanted[] = [];
  for (const w of queue.values()) {
    if (!w.waiting.size && (w.until < now || (slow && w.rank > RANK.under && w.until < Infinity))) { queue.delete(w.tile); continue; } // (too late for it)
    const ready = w.rank < RANK.fine ? 0 : Math.max(flying, w.from + SETTLED_MS);
    if (ready > now) soon = Math.min(soon, ready); else left.push(w);
  }
  left.sort((a, b) => a.rank - b.rank || a.from - b.from);
  for (const w of left) {
    const s = serverOf(w.tile);
    if (busy[s] >= atOnce) { if (busy.every((n) => n >= atOnce)) break; continue; }
    queue.delete(w.tile);
    void load(w, s);
  }
  if (soon < Infinity) wake = setTimeout(next, soon - now + 1);
}

async function load(w: Wanted, server: number): Promise<void> {
  const started = performance.now();
  if (!loading.size) { since = started; got = 0; }
  loading.set(w.tile, w);
  busy[server]++;
  let result: ArrayBuffer | Error;
  try {
    const r = await fetch(`${SERVERS[server]}/${w.tile}`);
    if (!r.ok) throw new Error(`tile ${r.status}`);
    result = await r.arrayBuffer();
    have.set(w.tile, result);
    for (const old of have.keys()) if (have.size <= KEEP) break; else if (levelOf(old) > WORLD_LEVELS) have.delete(old);
    got += result.byteLength;
    if (got > 150_000) speed = got / (performance.now() - since); // (the first few are all waiting, no loading)
  } catch (e) { result = e instanceof Error ? e : new Error(String(e)); }
  loading.delete(w.tile);
  busy[server]--;
  for (const done of w.waiting) done(result);
  next();
}

/** A tile's bytes, for one of the map's layers. */
function tileFor(layer: Layer, tile: string, signal: AbortSignal): Promise<ArrayBuffer> {
  if (layer === 'full' && passing.has(levelOf(tile)) && performance.now() < flying) return new Promise((resolve, reject) => {
    const go = () => { held.delete(go); signal.removeEventListener('abort', stop); resolve(tileFor(layer, tile, signal)); };
    const stop = () => { held.delete(go); reject(signal.reason); };
    held.add(go);
    signal.addEventListener('abort', stop, { once: true });
  });
  const here = have.get(tile);
  if (here) { have.delete(tile); have.set(tile, here); return Promise.resolve(here); } // (used lately: kept longest)
  return new Promise((resolve, reject) => {
    const now = performance.now(), rank = RANK[layer];
    const w = loading.get(tile) ?? queue.get(tile) ?? { tile, rank, from: now, until: Infinity, waiting: new Set() };
    const done = (bytes: ArrayBuffer | Error) => {
      signal.removeEventListener('abort', giveUp);
      if (bytes instanceof Error) reject(bytes); else resolve(bytes);
    };
    const giveUp = () => {
      w.waiting.delete(done);
      reject(signal.reason);
      if (!w.waiting.size && w.until === Infinity) queue.delete(tile); // (not planned for either)
    };
    w.rank = Math.min(w.rank, rank);
    w.waiting.add(done);
    signal.addEventListener('abort', giveUp, { once: true });
    if (!loading.has(tile)) { queue.set(tile, w); next(); }
  });
}

/** Load what a flight will need: it sets off now, or soon (`guess`: you're only pointing at where it would go).
 * Instead of whatever the last one still needed. `place`: into a place, or out of it. */
export function loadAhead(needed: Needed[], { guess = false, place = false } = {}): void {
  const now = performance.now();
  if (guess && now < flying) return; // (there's a flight on)
  for (const w of queue.values()) if (w.waiting.size) w.until = Infinity; else if (w.until < Infinity) queue.delete(w.tile);
  const slow = speed < SLOW, coarser = FIREFOX || slow;
  sharing = place;
  let last = 0;
  if (!guess) passing = new Set(coarser ? needed.filter((t) => t.rank === RANK.fullInPassing).map((t) => levelOf(t.tile)) : []);
  for (const { tile, from, until, rank } of needed) {
    last = Math.max(last, until);
    if (coarser && rank === RANK.fullInPassing) continue;
    if (have.has(tile) || loading.has(tile) || (guess && rank > (slow && place ? RANK.overview : RANK.underInPassing))) continue;
    const w = queue.get(tile) ?? { tile, rank: RANK.fine, from: 0, until: 0, waiting: new Set() };
    w.rank = Math.min(w.rank, rank);
    w.from = now + from;
    w.until = now + until + (guess ? 5000 : 0);
    queue.set(tile, w);
  }
  if (!guess) {
    flying = now + last;
    clearTimeout(landing);
    landing = setTimeout(flightOver, last); // (if nobody says so before)
  }
  next();
}
/** The whole world, coarse (21 tiles, 0.2 MB): whatever a flight comes to first, there's something there. */
export const WORLD_LEVELS = 2;
export function loadWorld(): void {
  for (let z = 0; z <= WORLD_LEVELS; z++) for (let y = 0; y < 2 ** z; y++) for (let x = 0; x < 2 ** z; x++) {
    const tile = `${z}/${y}/${x}`;
    if (!have.has(tile) && !loading.has(tile) && !queue.has(tile)) queue.set(tile, { tile, rank: RANK.overview, from: 0, until: Infinity, waiting: new Set() });
  }
  next();
}
/** It has landed, or was called off. */
export function flightOver(): void {
  clearTimeout(landing);
  flying = 0;
  for (const go of held) go();
  next();
}

// how much loads at once is for this file to say, not the map's own queue: a tile waiting its turn here held up
// others that were in already
config.MAX_PARALLEL_IMAGE_REQUESTS = config.MAX_PARALLEL_IMAGE_REQUESTS_PER_FRAME = 1000;

/** Tiles for a layer of the map: satellite://<layer>/{z}/{y}/{x}. */
export const tilesFor = (layer: Layer): string[] => [`satellite://${layer}/{z}/{y}/{x}`];
/**
 * Where Esri has nothing this close (out in the countryside, zoomed in) the nearest coarser tile that does have
 * imagery, enlarged, rather than a grey "Map data not yet available" (Dec 2026).
 */
addProtocol('satellite', async (params, abort) => {
  const [layer, ...at] = params.url.slice('satellite://'.length).split('/'), [z, y, x] = at.map(Number);
  const tile = (up: number) => tileFor(layer as Layer, `${z - up}/${y >> up}/${x >> up}`, abort.signal);
  const own = await tile(0);
  if (own.byteLength !== PLACEHOLDER_BYTES) return { data: await unpack(new Blob([own])) };
  for (let up = 1; up <= Math.min(z, 8); up++) {
    const parent = await tile(up);
    if (parent.byteLength === PLACEHOLDER_BYTES) continue;
    const img = await unpack(new Blob([parent])), k = 2 ** up;
    const size = img.width / k, canvas = new OffscreenCanvas(256, 256), ctx = canvas.getContext('2d')!;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, (x % k) * size, (y % k) * size, size, size, 0, 0, 256, 256);
    img.close();
    return { data: canvas.transferToImageBitmap() };
  }
  return { data: await unpack(new Blob([own])) };
});
