/**
 * Live drawing relay. One room per panorama; relays cursors and strokes to everyone else in the
 * room and keeps the room's finished strokes in memory (saved every little while, server/snapshots),
 * so people who come later see what's been drawn, within a total memory budget. Also serves previews
 * with the drawings on them (server/previews).
 *
 * Run:  node server/realtime.ts           (Node 23.6+, types stripped natively)
 * Settings: .env.example
 */
import { createHash, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import { join as joinPath } from 'node:path';
import { drawingsChanged, getPreview, previewManifest, schedulePreview } from './previews.ts';
import { canDrawAt, isPlace, placeNamed, placePage, sharePicture } from './share.ts';
import { EMPTY_TILE, PaintLayer } from './layer.ts';
import { asStrokes, Drawings, isGood, merged, overlap, Paint, type Drawing } from './drawings.ts';
import { hadToGo, isAlone, loadPeople, OVER, sameAgain, savePeople, wasFine } from './people.ts';
import { LiveFeed, toAll } from './live.ts';
import { imagePixels, isColor, isNum, isStr, isUV, strokePixels, TOOLS } from './validate.ts';
import { seededPlaces, seedTiles } from './seeds.ts';
import { forgetGone, listGone, loadGone, loadSnapshots, saveGone, saveSnapshot, SNAPSHOT_DIR, type Great, type SavedStroke } from './snapshots.ts';
import { alertFlagged, alertGood } from './alerts.ts';
import { LOG_ONLY, MODERATION_ON, moderate, paintBox, rateAgain, splitDrawings, type Pair, type Verdict } from './moderation.ts';
import { WebSocketServer, type WebSocket } from 'ws';
import { parseAt } from '../shared/shareView.ts';
import { LIMITS, PEER_COLORS, type ClientMessage, type FinishedStroke, type Peer, type ServerMessage } from '../shared/realtime.ts';

const PORT = Number(process.env.PORT ?? 8787);
const HOST = process.env.HOST ?? '127.0.0.1';
const ALLOWED_ORIGINS = new Set((process.env.ALLOWED_ORIGINS ?? 'http://localhost:5173').split(',').map(s => s.trim()).filter(Boolean));
/** Without that setting this is a dev server: any port on this machine (Vite takes another when 5173 is busy). */
const mayConnect = (origin: string) => ALLOWED_ORIGINS.has(origin) || (!process.env.ALLOWED_ORIGINS && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin));

interface Client {
  ws: WebSocket;
  peer: Peer;
  room: Room | null;
  alive: boolean;
  /** still to be sent to them when that was last looked at (a slow connection isn't a dead one) */
  behind: number;
  tokens: number;
  lastRefill: number;
  /** when they came into a place, and what they drew (pixels), in the last minute */
  joins: number[];
  drew: { at: number; pixels: number }[];
  /** this browser's lasting id, scrambled (it says it on join; not a person: anyone can make a new one) */
  artist?: string;
}

interface Drawn {
  stroke: FinishedStroke;
  bytes: number;
  pixels: number;
  added: number;
  author: string;
  /** the author's browser (Client.artist): still them after their connection dropped */
  artist?: string;
  mod: 'pending' | 'ok' | 'hold';
  /** checks that got no usable answer about this stroke */
  unclear?: number;
  /** the drawing it's part of (drawings.ts), once it's checked */
  drawing?: string;
}

interface Room {
  id: string;
  clients: Set<Client>;
  /** what they're doing right now */
  live: LiveFeed;
  /** people who came when it was full: the first gets in when someone leaves */
  waiting: Set<Client>;
  /**
   * fresh strokes, oldest first (undo / erase still work on these). mod: 'pending' until the
   * author's batch has been checked; only 'ok' strokes get baked into the layer or shown in
   * previews. 'hold' = the moderator wasn't sure: stays up in the place, kept off the map.
   */
  strokes: Map<string, Drawn>;
  /** older strokes, flattened: what everyone sees is one tiled image (paint.shown) */
  paint: Paint;
  drawings: Drawings;
  /** strokes only whoever drew them still sees, oldest first */
  own: Map<string, Drawn>;
  /** the paint that was here first is worth keeping as it is */
  keep: boolean;
  /** when people who drew here were last in the place (the ones who are there now aren't in it) */
  left: Map<string, number>;
  flattening: boolean;
  bytes: number;
  /** its separate strokes, unpacked: what they take up for everyone looking at them */
  pixels: number;
  /** last time someone drew or erased here (oldest rooms give way when memory runs short) */
  touched: number;
  /** when the newest stroke everyone sees was drawn, also once it's baked into the layer (0: none yet) */
  drawn: number;
  /** when a drawing here was last rated worth keeping for months / exceptional */
  great: Great;
  /** browsers that drew here (scrambled ids, newest last), for telling an artist's own shares from others' later */
  artists: string[];
}

/** People drawing in one place together (lower only in tests). */
const PEERS_PER_ROOM = Number(process.env.PEERS_PER_ROOM ?? LIMITS.maxPeersPerRoom);
const JOINS_PER_MINUTE = 40;
/** Connections at once, in all and from one address (an office or a school can share one). */
const MAX_CONNECTIONS = 3000, MAX_PER_ADDRESS = 60;
/** Browsers remembered per place as having drawn there (the most recent ones). */
const MAX_ARTISTS = 200;
/** Strokes older than this get flattened into the room's paint layer. */
const FLATTEN_AFTER_MS = Number(process.env.FLATTEN_AFTER_MS ?? 3 * 60_000);
/**
 * A busy place doesn't wait that long: everyone who comes has to load its separate strokes one by one.
 * From this many on, the ones older than `after` go into the layer.
 */
const BUSY = [
  { strokes: 500, bytes: 20 * 1024 ** 2, pixels: 100e6, after: Math.min(5_000, FLATTEN_AFTER_MS) },
  { strokes: 120, bytes: 4 * 1024 ** 2, pixels: 30e6, after: Math.min(45_000, FLATTEN_AFTER_MS) },
];
/** Strokes baked at a time: live drawing gets its turn in between. */
const BAKE_AT_ONCE = 60;
/** A place never has more separate strokes than this (only if they can't be checked as fast as they come). */
const FULL = { strokes: 1500, bytes: 64 * 1024 ** 2, pixels: 250e6 };
const over = (room: Room, most: { strokes: number; bytes: number; pixels: number }) =>
  room.strokes.size > most.strokes || room.bytes - room.paint.shown.bytes > most.bytes || room.pixels > most.pixels;
const MAX_OWN = { strokes: 200, bytes: 16 * 1024 ** 2 };
/** Finished strokes each person may send a minute (raised only for local scripted painting). */
const STROKES_PER_MINUTE = Number(process.env.STROKES_PER_MINUTE ?? LIMITS.finishedStrokesPerMinute);

/** All rooms' strokes together stay under this (oldest strokes of the least recent rooms go). */
const TOTAL_STROKE_BYTES = Number(process.env.TOTAL_STROKE_BYTES ?? 2 * 1024 ** 3);
let totalBytes = 0;
/** shown in previews (in log-only mode moderation changes nothing, so unchecked strokes show too) */
const shown = (s: { mod: string }) => s.mod === 'ok' || LOG_ONLY;
/** When something everyone sees was last drawn in a room (0: nothing, or only its seed). */
function drawnAt(room: Room): number {
  let t = room.drawn;
  for (const s of room.strokes.values()) if (shown(s) && s.added > t) t = s.added;
  return t;
}
const roomDrawings = (room: Room) => () => ({ layer: room.paint.shown, strokes: [...room.strokes.values()].filter(shown).map(s => s.stroke) });
/** A stroke leaves the room: erased, taken down, or in the paint layer now. */
function drop(room: Room, id: string): Drawn | undefined {
  const s = room.strokes.get(id);
  if (!s) return;
  room.strokes.delete(id);
  room.bytes -= s.bytes;
  room.pixels -= s.pixels;
  totalBytes -= s.bytes;
  return s;
}
/** Who drew it: their browser if it said, otherwise their connection. */
const drawer = (s: Drawn) => s.artist ?? s.author;
const whoIs = (c: Client) => c.artist ?? c.peer.id;
/** From now on only whoever drew it sees this stroke, for as long as a doodle stays. */
function keepOwn(room: Room, s: Drawn) {
  room.own.delete(s.stroke.id);
  room.own.set(s.stroke.id, s);
  let bytes = 0;
  for (const o of room.own.values()) bytes += o.bytes;
  for (const [id, o] of room.own) {
    if (room.own.size <= MAX_OWN.strokes && bytes <= MAX_OWN.bytes) break;
    room.own.delete(id);
    bytes -= o.bytes;
  }
}
function put(room: Room, s: Drawn) {
  room.strokes.set(s.stroke.id, s);
  room.bytes += s.bytes;
  room.pixels += s.pixels;
  totalBytes += s.bytes;
}
/** Too much waiting in this place: the oldest stroke goes of whoever has the most here. */
function trimRoom(room: Room) {
  while (over(room, FULL)) {
    const count = new Map<string, number>();
    for (const s of room.strokes.values()) count.set(s.author, (count.get(s.author) ?? 0) + 1);
    const [most] = [...count].reduce((a, b) => (b[1] > a[1] ? b : a));
    drop(room, [...room.strokes.values()].find(s => s.author === most)!.stroke.id);
  }
}
/** Too much in all: the oldest separate strokes go, of the place nobody drew in for longest. Never a paint layer: that's what people made there. */
function trimMemory(keep: Room) {
  while (totalBytes > TOTAL_STROKE_BYTES) {
    let oldest: Room | null = null;
    for (const r of rooms.values()) if (r !== keep && r.strokes.size && (!oldest || r.touched < oldest.touched)) oldest = r;
    const victim = oldest ?? keep;
    const first = victim.strokes.keys().next();
    if (first.done) return;
    drop(victim, first.value);
    schedulePreview(victim.id, roomDrawings(victim));
  }
}

const rooms = new Map<string, Room>();

/** What was drawn in each place before the last restart (snapshots.ts), until its room is made. */
const saved = loadSnapshots();
const PEOPLE = joinPath(SNAPSHOT_DIR, '.people.json');
loadPeople(PEOPLE);
/** Changed places are saved this often (and once more when the relay stops). */
const SNAPSHOT_EVERY_MS = Number(process.env.SNAPSHOT_EVERY_MS ?? 60_000);

/**
 * A room as it starts: what was drawn there before the last restart if it was saved, otherwise its
 * place's seed drawing (seeds.ts), otherwise empty. (A saved place has its seed baked in already.)
 */
function newRoom(id: string): Room {
  const clients = new Set<Client>();
  const room: Room = { id, clients, live: new LiveFeed(clients), waiting: new Set(), strokes: new Map(), paint: new Paint(), drawings: new Drawings(), own: new Map(), keep: false, left: new Map(), flattening: false, bytes: 0, pixels: 0, touched: Date.now(), drawn: 0, great: {}, artists: [] };
  const snapshot = saved.get(id);
  saved.delete(id); // used once: a room made again later (it emptied) starts fresh
  const tiles = snapshot?.tiles ?? seedTiles(id);
  room.drawn = snapshot?.drawn ?? 0;
  room.great = { ...snapshot?.great };
  room.artists = [...snapshot?.artists ?? []];
  if (tiles) room.paint.shown.load(tiles);
  if (snapshot?.base ?? tiles) room.paint.base.load(snapshot?.base ?? tiles!);
  for (const p of snapshot?.pieces ?? []) {
    const layer = new PaintLayer();
    layer.load(p.tiles);
    room.paint.pieces.push({ id: p.id, drawing: p.drawing, layer });
  }
  for (const d of snapshot?.drawings ?? []) room.drawings.byId.set(d.id, d);
  room.keep = snapshot?.keep ?? !!seedTiles(id);
  for (const o of snapshot?.own ?? []) room.own.set(o.stroke.id, { ...o, bytes: o.stroke.image.length, pixels: 0 });
  room.bytes += room.paint.shown.bytes;
  totalBytes += room.paint.bytes;
  for (const s of snapshot?.strokes ?? []) {
    put(room, { ...s, bytes: s.stroke.image.length, pixels: imagePixels(s.stroke.image) ?? 0, mod: s.mod === 'pending' && !MODERATION_ON ? 'ok' : s.mod });
    if (s.mod === 'pending' && MODERATION_ON) scheduleModeration(room, s.author);
  }
  return room;
}

// ── snapshots: save what changed, so a restart doesn't wipe the drawings ──
/** What each place looked like when it was last saved (tile versions + separate strokes). */
const lastSaved = new Map<string, string>();
const signature = (room: Room) =>
  [...room.paint.shown.tiles].map(([k, t]) => `${k}:${t.version}`).sort().join(',') + '|' + [...room.strokes.values()].map(s => `${s.stroke.id}:${s.mod}`).join(',') +
  `|${[...room.drawings.byId.values()].map(d => `${d.id}:${d.until}`).join(',')}|${[...room.own.keys()].join(',')}|${room.keep ? 1 : ''}` +
  `|${room.great.months ?? ''},${room.great.exceptional ?? ''},${room.artists.length},${room.artists.at(-1) ?? ''}`;
const NOTHING = '|||||,,0,';
/** Only its seed, untouched: nothing to save (a newer seed from the repo then takes effect on restart). */
function onlySeed(room: Room): boolean {
  const seed = seedTiles(room.id);
  if (!seed || room.strokes.size || room.own.size || room.paint.shown.tiles.size !== seed.size) return false;
  for (const [k, t] of room.paint.shown.tiles) if (seed.get(k)?.version !== t.version) return false;
  return true;
}
let saving: Promise<void> | null = null;
/** Save every changed place. Asked while a save is running: waits for it, then saves again (what changed meanwhile). */
async function snapshotAll(): Promise<void> {
  while (saving) await saving;
  saving = saveChanged();
  try { await saving; } finally { saving = null; }
}
async function saveChanged(): Promise<void> {
  try {
    for (const room of rooms.values()) {
      const sig = onlySeed(room) ? '' : signature(room);
      if (lastSaved.get(room.id) === sig || (!lastSaved.has(room.id) && sig === NOTHING)) continue;
      const plain = (all: Iterable<Drawn>): SavedStroke[] => [...all].map(({ stroke, added, author, artist, mod, drawing }) => ({ stroke, added, author, artist, mod, drawing }));
      await saveSnapshot(room.id, sig ? room.paint.shown.tiles : new Map(), sig ? plain(room.strokes.values()) : [], sig ? drawnAt(room) : 0, {
        great: room.great, artists: room.artists, keep: room.keep, own: plain(room.own.values()), drawings: [...room.drawings.byId.values()],
        base: room.paint.base.tiles, pieces: room.paint.pieces.map(p => ({ id: p.id, drawing: p.drawing, tiles: p.layer.tiles })),
      });
      lastSaved.set(room.id, sig);
    }
    // places whose room went away (nothing left there): their snapshot goes too
    for (const id of lastSaved.keys()) {
      if (rooms.has(id)) continue;
      await saveSnapshot(id, new Map(), []);
      lastSaved.delete(id);
    }
    await savePeople(PEOPLE);
  } catch (e) {
    console.warn(`[snapshots] saving failed: ${(e as Error).message}`);
  }
}
setInterval(() => void snapshotAll(), SNAPSHOT_EVERY_MS);
const clients = new Set<Client>();

const send = (c: Client, msg: ServerMessage) => {
  if (c.ws.readyState === c.ws.OPEN) c.ws.send(JSON.stringify(msg));
};
/** To everyone in the room (but them), after everything that happened before it. */
const broadcast = (room: Room, msg: ServerMessage, except?: Client) => {
  room.live.flush();
  toAll(room.clients, msg, except);
};

const isEmpty = (room: Room) => !room.clients.size && !room.strokes.size && !room.own.size && !room.paint.shown.tiles.size;

function leave(c: Client) {
  const room = c.room;
  if (!room) return;
  c.room = null;
  if (room.waiting.delete(c)) return;
  room.clients.delete(c);
  if (c.artist && room.artists.includes(c.artist)) room.left.set(c.artist, Date.now());
  room.live.left(c.peer.id);
  // the room (and its drawings) stays when the last person leaves; only empty rooms are dropped
  if (isEmpty(room)) rooms.delete(room.id);
  else if (room.clients.size) broadcast(room, { t: 'peer_leave', id: c.peer.id });
  const next = room.waiting.values().next().value;
  if (next) { room.waiting.delete(next); next.room = null; join(next, room.id, next.peer.color); }
}

/** What someone who comes now sees (with what's only there for them). What still isn't checked by the time it would be in the layer isn't shown to them. */
function look(room: Room, c: Client) {
  const late = Date.now() - FLATTEN_AFTER_MS;
  return {
    room: room.id,
    strokes: [...[...room.strokes.values()].filter(s => s.mod !== 'pending' || s.added > late), ...[...room.own.values()].filter(s => isTheirs(s, c))].map(s => s.stroke),
    ...(room.paint.shown.tiles.size ? { layer: room.paint.shown.manifest() } : {}),
  };
}

function join(c: Client, roomId: string, preferred?: string) {
  leave(c); // (also when it's the same place: they left and came back before the connection closed)
  let room = rooms.get(roomId);
  if (!room) rooms.set(roomId, (room = newRoom(roomId)));
  if (room.clients.size >= PEERS_PER_ROOM) {
    if (preferred) c.peer.color = preferred;
    room.waiting.add(c);
    c.room = room;
    return send(c, { t: 'full', ...look(room, c) });
  }
  // keep the person's own colour unless someone in the room already has it
  const taken = new Set([...room.clients].map(o => o.peer.color));
  const wanted = preferred ?? c.peer.color;
  const start = Math.max(0, PEER_COLORS.indexOf(wanted as (typeof PEER_COLORS)[number]));
  c.peer.color = wanted;
  for (let k = 0; k < PEER_COLORS.length && taken.has(c.peer.color); k++) c.peer.color = PEER_COLORS[(start + 1 + k) % PEER_COLORS.length];
  room.clients.add(c);
  c.room = room;
  send(c, { t: 'welcome', you: c.peer.id, peers: [...room.clients].filter(o => o !== c).map(o => o.peer), ...look(room, c) });
  broadcast(room, { t: 'peer_join', peer: c.peer }, c);
}

function allow(c: Client): boolean {
  const now = Date.now();
  c.tokens = Math.min(LIMITS.messagesPerSecond, c.tokens + ((now - c.lastRefill) / 1000) * LIMITS.messagesPerSecond);
  c.lastRefill = now;
  if (c.tokens < 1) return false;
  c.tokens -= 1;
  return true;
}

function handle(c: Client, raw: string) {
  if (!allow(c)) return;
  let m: ClientMessage;
  try { m = JSON.parse(raw); } catch { return; }
  if (!m || typeof m !== 'object') return;
  const now = Date.now();
  if (m.t === 'join') {
    // (each one gets everything that's drawn there)
    c.joins = c.joins.filter(t => now - t < 60_000);
    if (c.joins.length >= JOINS_PER_MINUTE) return;
    c.joins.push(now);
    if (typeof m.me === 'string' && /^[\w-]{16,64}$/.test(m.me)) c.artist = createHash('sha256').update(`paintaround:${m.me}`).digest('base64url').slice(0, 16);
    if (isStr(m.room, 128) && canDrawAt(m.room)) join(c, m.room, PEER_COLORS.find(p => p === m.color));
    return;
  }
  const room = c.room;
  if (!room?.clients.has(c)) return;
  const from = c.peer.id, alone = isAlone(whoIs(c));
  if (alone && m.t !== 'stroke_done' && m.t !== 'erase') return;
  switch (m.t) {
    case 'cursor':
      if (isUV(m) && isNum(m.radius, 0, 1) && (m.paint === null || isColor(m.paint)))
        room.live.add({ t: 'cursor', u: short(m.u), v: short(m.v), radius: short(m.radius), paint: m.paint, from });
      return;
    case 'cursor_hide':
    case 'stroke_end':
      room.live.add({ t: m.t, from });
      return;
    case 'stroke_start':
      if (isUV(m) && isColor(m.color) && isNum(m.lineWidth, 0, 200) && TOOLS.has(m.toolType) && isNum(m.fov, 1, 180))
        room.live.add({
          t: 'stroke_start', color: m.color, lineWidth: m.lineWidth, toolType: m.toolType, u: m.u, v: m.v, fov: m.fov, from,
          ...(isNum(m.group) ? { group: m.group } : {}),
          ...(Number.isInteger(m.seed) && isNum(m.seed, 0, 2 ** 32) ? { seed: m.seed } : {}),
          ...(isNum(m.wpp, 1e-9, 1e6) ? { wpp: m.wpp } : {}),
          ...(isNum(m.scale, 0.1, 10) ? { scale: m.scale } : {}),
        });
      return;
    case 'stroke_point':
      if (isUV(m)) {
        const pts = Array.isArray(m.pts) && m.pts.length <= 4 * 128 && m.pts.length % 4 === 0
          && m.pts.every(x => isNum(x, -1e5, 1e5)) ? m.pts : undefined;
        room.live.add({ t: 'stroke_point', u: m.u, v: m.v, ...(pts ? { pts } : {}), from });
      }
      return;
    case 'stroke_done': {
      const stroke = m.stroke, pixels = strokePixels(stroke);
      if (!pixels) return;
      const old = room.strokes.get(stroke.id) ?? room.own.get(stroke.id);
      if (old && !isTheirs(old, c)) return;
      c.drew = c.drew.filter(d => now - d.at < 60_000);
      if (c.drew.length >= STROKES_PER_MINUTE || c.drew.reduce((sum, d) => sum + d.pixels, pixels) > LIMITS.strokePixelsPerMinute) return;
      c.drew.push({ at: now, pixels });
      drop(room, stroke.id); // re-insert = newest (redo)
      const drawn: Drawn = { stroke, bytes: stroke.image.length, pixels, added: now, author: from, artist: c.artist, mod: MODERATION_ON ? 'pending' : 'ok' };
      if (alone || held.get(stroke.id)?.removed) {
        keepOwn(room, drawn);
        toAll([...room.clients].filter(o => o !== c && isTheirs(drawn, o)), { t: 'stroke_done', stroke, from } satisfies ServerMessage);
        return;
      }
      put(room, drawn);
      if (c.artist && room.artists.at(-1) !== c.artist) {
        room.artists = [...room.artists.filter(a => a !== c.artist), c.artist].slice(-MAX_ARTISTS);
      }
      if (MODERATION_ON) scheduleModeration(room, from);
      room.touched = now;
      trimRoom(room);
      trimMemory(room);
      broadcast(room, { t: 'stroke_done', stroke, from }, c);
      schedulePreview(room.id, roomDrawings(room));
      return;
    }
    case 'erase': {
      if (!Array.isArray(m.ids)) return;
      const ids = m.ids.filter(id => isStr(id, 64)).slice(0, 500).filter(id => { const s = room.strokes.get(id) ?? room.own.get(id); return !s || isTheirs(s, c); });
      if (!ids.length) return;
      for (const id of ids) { drop(room, id); room.own.delete(id); }
      room.touched = now;
      broadcast(room, { t: 'erase', ids, from }, c);
      schedulePreview(room.id, roomDrawings(room));
      return;
    }
  }
}
/** Only your own strokes can be erased or drawn again (their ids are no secret). */
const isTheirs = (s: Drawn, c: Client) => s.author === c.peer.id || (!!s.artist && s.artist === c.artist);
/** A position to about the pixel: cursors are most of what's sent, and long numbers most of that. */
const short = (x: number) => Math.round(x * 1e6) / 1e6;

// ── moderation: once a person stops drawing in a place, their new strokes get checked ──
/** wait this long after a person's last stroke in a place before checking their batch */
const QUIET_MS = Number(process.env.MODERATION_QUIET_MS ?? 20_000);
/** but never longer than this after their first unchecked stroke (someone who never pauses) */
const MAX_WAIT_MS = Number(process.env.MODERATION_MAX_WAIT_MS ?? 60_000);
/** couldn't be checked: try again after this long */
const RETRY_MS = Number(process.env.MODERATION_RETRY_MS ?? 30_000);
/** this many checks without a usable answer about a drawing: in doubt, so it comes down */
const MAX_UNCLEAR = 3;
const modTimers = new Map<string, ReturnType<typeof setTimeout>>();
/** when a person's oldest unchecked stroke in a place was drawn */
const modFirst = new Map<string, number>();
const modRunning = new Map<string, Promise<void>>();
interface Held { id: string; room: string; stroke: FinishedStroke; by: string; at: number; verdict: Verdict; removed: boolean; picture: string }
/**
 * removed strokes, kept 24 h so a wrong call can be restored (GET /internal/held, GET
 * /internal/held/<id>.jpg, POST /internal/restore/<id>). In log-only mode: what would have been removed.
 */
const held = new Map<string, Held>();
const MAX_HELD = 2000;

function scheduleModeration(room: Room, author: string, after = QUIET_MS) {
  const key = `${room.id}\n${author}`;
  const now = Date.now();
  if (!modFirst.has(key)) modFirst.set(key, now);
  // (not pushed back further once the longest wait is reached, however fast they draw)
  const wait = Math.max(0, Math.min(after, modFirst.get(key)! + MAX_WAIT_MS - now));
  clearTimeout(modTimers.get(key));
  modTimers.set(key, setTimeout(() => { modTimers.delete(key); void runModeration(room, author); }, wait));
}

/** Check a person's new strokes in a place (after the check that's running, if one is). */
async function runModeration(room: Room, author: string): Promise<void> {
  const key = `${room.id}\n${author}`;
  for (let running; (running = modRunning.get(key));) await running;
  clearTimeout(modTimers.get(key));
  modTimers.delete(key);
  modFirst.delete(key);
  const batch = [...room.strokes.values()].filter(s => s.author === author && s.mod === 'pending');
  if (!batch.length) return;
  const check = checkBatch(room, author, batch).finally(() => modRunning.delete(key));
  modRunning.set(key, check);
  await check;
}

async function checkBatch(room: Room, author: string, batch: Drawn[]): Promise<void> {
  const by = drawer(batch[0]);
  try {
    if (isAlone(by) && !LOG_ONLY) { setApart(room, batch); return; }
    // drawings far apart are judged separately, so one can't hide beside (or take down) another
    for (const strokes of await splitDrawings(batch.map(s => s.stroke))) {
      const these = new Set(strokes);
      const boxes = await Promise.all(strokes.map(paintBox));
      const drawing = LOG_ONLY ? null : room.drawings.of(by, boxes);
      // their own earlier strokes count (half now, half later), unless already flagged; nobody else's do
      const own = [
        ...asStrokes(drawing ? room.paint.of(drawing.id) : []),
        ...[...room.strokes.values()].filter(s => s.author === author && !these.has(s.stroke) && !held.has(s.stroke.id)).map(s => s.stroke),
      ];
      const outcome = await moderate(room.id, strokes, own);
      const now = batch.filter(s => these.has(s.stroke) && room.strokes.get(s.stroke.id) === s); // (not erased or redone while checking)
      if (outcome.action === 'allow') {
        const { verdict, pictures } = outcome, good = verdict?.lifespan;
        const no = drawing && now.length && verdict && !isGood(good) ? await unwelcome(room, by, now, verdict, drawing) : null;
        if (no && pictures) takeDown(room, now, { ...verdict!, decision: 'remove', category: 'other', reason: no }, pictures);
        else {
          for (const s of now) { s.mod = 'ok'; s.drawing = drawing?.id; }
          if (drawing && now.length) room.drawings.rated(drawing, boxes, good);
          if (pictures && (good === 'months' || good === 'exceptional')) {
            room.great[good] = Date.now();
            void alertGood({ place: room.id, lifespan: good, strokes: strokes.length, looksLike: verdict?.looks_like ?? [], pictures });
          }
        }
      } else if (outcome.action === 'wait') putOff(room, author, now, outcome.unclear, outcome.pictures);
      else if (outcome.action === 'remove') takeDown(room, now, outcome.verdict, outcome.pictures);
      else {
        for (const s of now) { s.mod = LOG_ONLY ? 'ok' : 'hold'; }
        if (now.length) tell(room, LOG_ONLY ? 'would hold off the map' : 'held off the map', now.length, outcome.verdict, outcome.pictures);
      }
      if (drawing && !drawing.looks) room.drawings.byId.delete(drawing.id); // (nothing came of it)
    }
  } catch (e) {
    console.warn(`[moderation] ${room.id}: ${(e as Error).message}`);
    putOff(room, author, batch.filter(s => s.mod === 'pending' && room.strokes.get(s.stroke.id) === s), true);
  }
  schedulePreview(room.id, roomDrawings(room));
}

/** Harmless, but it can't stay: the same again and again, or paint over someone's good drawing. Says which. */
async function unwelcome(room: Room, by: string, strokes: Drawn[], verdict: Verdict, drawing: Drawing): Promise<string | null> {
  if (verdict.lifespan !== 'days' && sameAgain(by, room.id, verdict, await Promise.all(strokes.map(s => paintBox(s.stroke))))) return 'the same drawing again';
  if (OVER >= 1) return null;
  const paint = new PaintLayer();
  await paint.bake(strokes.map(s => s.stroke));
  // (painted while its artist was there as well: they're painting together, so it stays as long as any doodle)
  const from = Math.min(...strokes.map(s => s.added)), here = new Set([...room.clients].map(whoIs));
  const together = (d: Drawing) => here.has(d.by) || (room.left.get(d.by) ?? 0) >= from;
  const theirs = [...room.drawings.byId.values()].filter(d => d !== drawing && isGood(d.lifespan) && d.by !== by && !d.with.includes(by) && !together(d));
  const layers = room.keep ? [room.paint.base] : [];
  for (const d of theirs) {
    const fresh = new PaintLayer();
    await fresh.bake([...room.strokes.values()].filter(s => s.drawing === d.id).map(s => s.stroke));
    layers.push(await merged([...room.paint.of(d.id), fresh]));
  }
  for (const good of layers) {
    const { a: all, b: mine, both } = await overlap(good, paint);
    if (both >= 6 && (both >= all * OVER || both >= mine / 2)) return 'painted over a good drawing';
  }
  return null;
}

/** Nobody but whoever drew these sees them any more. */
function setApart(room: Room, strokes: Drawn[]) {
  const mine = strokes.filter(s => drop(room, s.stroke.id));
  for (const s of mine) keepOwn(room, s);
  if (!mine.length) return;
  room.live.flush();
  toAll([...room.clients].filter(c => !isTheirs(mine[0], c)), { t: 'erase', ids: mine.map(s => s.stroke.id), from: 'moderation' } satisfies ServerMessage);
}

/** Take strokes down: gone for everyone else. The author still sees them (no fight with the filter). */
function takeDown(room: Room, strokes: Drawn[], verdict: Verdict, pictures?: Pair) {
  if (!strokes.length) return;
  const at = Date.now();
  for (const s of strokes) {
    held.set(s.stroke.id, { id: s.stroke.id, room: room.id, stroke: s.stroke, by: drawer(s), at, verdict, removed: !LOG_ONLY, picture: pictures?.inContext ?? '' });
    if (held.size > MAX_HELD) held.delete(held.keys().next().value!);
    if (LOG_ONLY) s.mod = 'ok';
  }
  tell(room, LOG_ONLY ? 'would remove' : 'removed', strokes.length, verdict, pictures);
  if (LOG_ONLY) return;
  setApart(room, strokes);
  if (verdict.reason === UNCLEAR || !hadToGo(drawer(strokes[0]), at)) return;
  // (what they're doing right now stops showing as well)
  for (const c of clients) if (whoIs(c) === drawer(strokes[0])) for (const t of ['stroke_end', 'cursor_hide'] as const) c.room?.live.add({ t, from: c.peer.id });
}
const UNCLEAR = 'could not be judged';

function tell(room: Room, did: string, strokes: number, v: Verdict, pictures?: Pair) {
  console.log(`[moderation] ${room.id}: ${did} ${strokes} stroke(s) (${v.category}/${v.confidence})`); // the reason can quote what was written: memory and alert only, never the log
  if (pictures) void alertFlagged({ place: room.id, did, strokes, category: v.category, reason: v.reason, pictures });
}

/**
 * These couldn't be checked: they stay as they are (unchecked strokes aren't on the map, don't get into the
 * layer, and people who come later don't see them) and get checked again. Not if it's the drawing itself
 * that can't be judged, time after time: then it comes down.
 */
function putOff(room: Room, author: string, strokes: Drawn[], unclear: boolean, pictures?: Pair) {
  if (LOG_ONLY) { for (const s of strokes) s.mod = 'ok'; return; }
  if (unclear) for (const s of strokes) s.unclear = (s.unclear ?? 0) + 1;
  const hopeless = strokes.filter(s => (s.unclear ?? 0) >= MAX_UNCLEAR);
  takeDown(room, hopeless, { decision: 'remove', category: 'other', confidence: 'low', reason: UNCLEAR }, pictures);
  if (strokes.length > hopeless.length) scheduleModeration(room, author, RETRY_MS);
}

/** A shared link's picture waits this long at most for the newest drawings to be checked. */
const SHARE_WAIT_MS = Number(process.env.SHARE_WAIT_MS ?? 5000);
/** Checks for shared pictures: one per place in this time. */
const SHARE_CHECK_EVERY_MS = 10_000;
const shareChecks = new Map<string, { at: number; done: Promise<unknown> }>();

/** Someone shares this place: check what's waiting there now, so the picture can show it. */
function checkNow(room: Room): Promise<unknown> {
  if (!MODERATION_ON || LOG_ONLY) return Promise.resolve(); // (then everything shows anyway)
  const now = Date.now(), last = shareChecks.get(room.id);
  let done = last?.done;
  if (!last || !done || now - last.at >= SHARE_CHECK_EVERY_MS) {
    const authors = new Set([...room.strokes.values()].filter(s => s.mod === 'pending').map(s => s.author));
    if (!authors.size) return Promise.resolve();
    done = Promise.all([...authors].map(author => runModeration(room, author)));
    shareChecks.delete(room.id);
    shareChecks.set(room.id, { at: now, done });
    if (shareChecks.size > 500) shareChecks.delete(shareChecks.keys().next().value!);
  }
  return Promise.race([done, new Promise(r => setTimeout(r, SHARE_WAIT_MS))]);
}
setInterval(() => { const cut = Date.now() - 24 * 3_600_000; for (const [id, h] of held) if (h.at < cut) held.delete(id); }, 600_000);

/** Put a wrongly removed stroke back (approved, so it isn't checked again). */
function restore(id: string): boolean {
  const h = held.get(id);
  if (!h?.removed) return false;
  held.delete(id);
  wasFine(h.by, h.at);
  let room = rooms.get(h.room);
  if (!room) rooms.set(h.room, (room = newRoom(h.room)));
  room.own.delete(id);
  const s: Drawn = { stroke: h.stroke, bytes: h.stroke.image.length, pixels: imagePixels(h.stroke.image) ?? 0, added: Date.now(), author: 'restore', mod: 'ok' };
  put(room, s);
  const at = room;
  void paintBox(h.stroke).then(box => {
    const drawing = at.drawings.of(h.by, [box]);
    at.drawings.rated(drawing, [box], h.verdict.lifespan);
    s.drawing = drawing.id;
  }, () => {});
  broadcast(room, { t: 'stroke_done', stroke: h.stroke, from: 'moderation' });
  schedulePreview(room.id, roomDrawings(room));
  return true;
}

// ── flattening: strokes older than FLATTEN_AFTER_MS are baked into the room's paint layer (sooner in a busy place) ──
/** The next strokes to go into the layer, oldest first. Only checked ones: the others wait for moderation. */
function due(room: Room): Drawn[] {
  const cutoff = Date.now() - (BUSY.find(b => over(room, b))?.after ?? FLATTEN_AFTER_MS);
  return [...room.strokes.values()].filter(s => s.added <= cutoff && s.mod === 'ok').slice(0, BAKE_AT_ONCE);
}
async function flatten(room: Room) {
  if (room.flattening) return;
  room.flattening = true;
  try {
    for (let next = due(room); next.length; next = due(room)) {
      const before = room.paint.shown.bytes, all = room.paint.bytes;
      const tiles = await room.paint.bake(next);
      // (one erased while baking wrongly stays in the layer: rare)
      const ids: string[] = [];
      for (const s of next) {
        if (room.strokes.get(s.stroke.id) !== s) continue;
        drop(room, s.stroke.id);
        room.drawn = Math.max(room.drawn, s.added);
        ids.push(s.stroke.id);
      }
      room.bytes += room.paint.shown.bytes - before;
      totalBytes += room.paint.bytes - all;
      broadcast(room, { t: 'flattened', ids, tiles });
      schedulePreview(room.id, roomDrawings(room));
      trimMemory(room);
    }
  } catch (e) {
    console.warn(`[layer] ${room.id}: ${(e as Error).message}`);
  } finally {
    room.flattening = false;
  }
}
setInterval(() => { for (const room of rooms.values()) void flatten(room); }, Math.min(10_000, Math.max(2_000, FLATTEN_AFTER_MS / 4)));

// ── time's up: drawings that aren't meant to stay go after a while (drawings.ts) ──
/** How often places are looked through for those. */
const FADE_EVERY_MS = Number(process.env.FADE_EVERY_MS ?? 5 * 60_000);
/** What nobody but its author sees, and what was never cleared for the map, goes after this long. */
const LOOSE_MS = 3 * Number(process.env.DAY_MS ?? 24 * 3_600_000);
async function fade(room: Room) {
  if (room.flattening || LOG_ONLY || !MODERATION_ON) return;
  const now = Date.now();
  for (const [id, s] of room.own) if (now - s.added > LOOSE_MS) room.own.delete(id);
  const loose = [...room.strokes.values()].filter(s => s.mod === 'hold' && now - s.added > LOOSE_MS).map(s => s.stroke.id);
  for (const id of loose) drop(room, id);
  if (loose.length) broadcast(room, { t: 'erase', ids: loose, from: 'moderation' });
  const fresh = new Set([...room.strokes.values()].map(s => s.drawing));
  const up = room.drawings.due(now).filter(d => !fresh.has(d.id)); // (what's still in separate strokes gets its turn once it's flattened)
  if (!up.length) return;
  room.flattening = true;
  try {
    const going: Drawing[] = [];
    for (const d of up) if (d.until > now || !(await deservesMore(room, d))) going.push(d);
    const before = room.paint.shown.bytes, all = room.paint.bytes;
    for (const d of going) {
      const layer = await merged(room.paint.of(d.id));
      if (layer.tiles.size) await saveGone(room.id, d, layer.tiles);
      room.drawings.byId.delete(d.id);
    }
    if (!going.length) return;
    const tiles = await room.paint.remove(new Set(going.map(d => d.id)));
    room.bytes += room.paint.shown.bytes - before;
    totalBytes += room.paint.bytes - all;
    console.log(`[drawings] ${room.id}: ${going.length} went, ${room.drawings.byId.size} left`);
    if (Object.keys(tiles).length) broadcast(room, { t: 'flattened', ids: [], tiles });
    schedulePreview(room.id, roomDrawings(room));
    if (isEmpty(room)) rooms.delete(room.id);
  } catch (e) {
    console.warn(`[drawings] ${room.id}: ${(e as Error).message}`);
  } finally {
    room.flattening = false;
  }
}
/** Before a drawing goes: is it part of one that stays, or better as a whole than its parts seemed one by one? */
async function deservesMore(room: Room, d: Drawing): Promise<boolean> {
  const paint = await merged(room.paint.of(d.id));
  if (!paint.tiles.size) return false;
  for (const o of room.drawings.byId.values()) {
    if (o === d || !isGood(o.lifespan) || !o.with.includes(d.by)) continue;
    if ((await overlap(await merged(room.paint.of(o.id)), paint)).both) { d.until = 0; return true; }
  }
  if (d.looks < 2) return false;
  const now = Date.now(), again = await rateAgain(room.id, asStrokes([paint]));
  if (!again) { // (couldn't ask: later, but not forever)
    if (now - d.until > LOOSE_MS / 3) return false;
    return true;
  }
  room.drawings.rate(d, again);
  d.looks = 1; // (this was the whole of it)
  return !d.until || d.until > now;
}
let fading = false;
setInterval(() => {
  if (fading) return;
  fading = true;
  void (async () => { for (const room of [...rooms.values()]) await fade(room); await forgetGone(); })().catch(e => console.warn(`[drawings] ${(e as Error).message}`)).finally(() => { fading = false; });
}, FADE_EVERY_MS);

/** Put a drawing back that went when its time was up, for good. */
async function bringBack(place: string, id: string): Promise<boolean> {
  const gone = loadGone(place, id);
  if (!gone) return false;
  let room = rooms.get(place);
  if (!room) rooms.set(place, (room = newRoom(place)));
  while (room.flattening) await new Promise(r => setTimeout(r, 200));
  room.flattening = true;
  try {
    const layer = new PaintLayer(), before = room.paint.shown.bytes, all = room.paint.bytes;
    layer.load(gone.tiles);
    room.drawings.byId.set(id, { ...gone.drawing, lifespan: 'months', until: 0 });
    const tiles = await room.paint.add(id, layer);
    room.bytes += room.paint.shown.bytes - before;
    totalBytes += room.paint.bytes - all;
    broadcast(room, { t: 'flattened', ids: [], tiles });
    schedulePreview(place, roomDrawings(room));
    return true;
  } finally {
    room.flattening = false;
  }
}

// HTTP: previews with drawings (the site proxies /api/ here)
//   GET /api/previews                 -> { [placeId]: version } for places whose preview has drawings
//   GET /api/activity                 -> { [placeId]: ms } when each of those was last drawn in
//   GET /api/highlights               -> { [placeId]: { months?, exceptional? } } when a drawing there was last rated that
//   GET /api/previews/<id>/card|loading -> the JPEG
//   GET /api/layer/<room>/<x_y>         -> a paint-layer tile (WebP)
//   GET /api/share/<id>.jpg?at=u,v,zoom -> a shared link's picture (with &v=: the newest drawings get checked first)
//   GET /<place>?at=u,v,zoom            -> the site's page, telling chat apps about that picture
const http = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://x');
  const cors = { 'access-control-allow-origin': '*' };
  // moderation tools, only from the server itself (anything through the site has X-Forwarded-For)
  if (url.pathname.startsWith('/internal/')) {
    if (req.headers['x-forwarded-for'] || !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '')) { res.writeHead(404).end(); return; }
    if (req.method === 'GET' && url.pathname === '/internal/held') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify([...held.values()].map(h => ({ id: h.id, place: h.room, at: new Date(h.at).toISOString(), removed: h.removed, ...h.verdict })), null, 2));
      return;
    }
    const pic = url.pathname.match(/^\/internal\/held\/([\w-]{1,64})\.jpg$/);
    if (req.method === 'GET' && pic) {
      const h = held.get(pic[1]);
      if (h?.picture) res.writeHead(200, { 'content-type': 'image/jpeg' }).end(Buffer.from(h.picture, 'base64'));
      else res.writeHead(404).end();
      return;
    }
    const r = url.pathname.match(/^\/internal\/restore\/([\w-]{1,64})$/);
    // drawings whose time was up, and putting one back; and keeping what's in a place now as it is
    if (req.method === 'GET' && url.pathname === '/internal/gone') { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(listGone(), null, 2)); return; }
    const back = url.pathname.match(/^\/internal\/gone\/([\w.-]{1,128})\/(\w{1,32})$/);
    if (req.method === 'POST' && back) { void bringBack(back[1], back[2]).then(ok => res.writeHead(ok ? 200 : 404).end(ok ? 'back\n' : 'not found\n'), () => res.writeHead(500).end()); return; }
    const keep = url.pathname.match(/^\/internal\/keep\/([\w.-]{1,128})$/), kept = keep && rooms.get(keep[1]);
    if (req.method === 'POST' && kept) { kept.keep = true; res.writeHead(200).end('kept\n'); return; }
    if (req.method === 'POST' && r) { const ok = restore(r[1]); res.writeHead(ok ? 200 : 404).end(ok ? 'restored\n' : 'not found\n'); return; }
    res.writeHead(404).end();
    return;
  }
  if (req.method !== 'GET') { res.writeHead(405, cors).end(); return; }
  if (url.pathname === '/api/previews') {
    res.writeHead(200, { ...cors, 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(previewManifest()));
    return;
  }
  // when each place with drawings on the map was last drawn in (Explore opens where people draw)
  if (url.pathname === '/api/activity') {
    const out: Record<string, number> = {};
    for (const id of Object.keys(previewManifest())) {
      const room = rooms.get(id), t = room ? drawnAt(room) : 0;
      if (t) out[id] = t;
    }
    res.writeHead(200, { ...cors, 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(out));
    return;
  }
  // when a drawing in each place on the map was last rated worth keeping (Explore leads with great drawings)
  if (url.pathname === '/api/highlights') {
    const out: Record<string, Great> = {};
    for (const id of Object.keys(previewManifest())) {
      const great = rooms.get(id)?.great;
      if (great && (great.months || great.exceptional)) out[id] = great;
    }
    res.writeHead(200, { ...cors, 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(out));
    return;
  }
  // a room's paint-layer tile (versioned URL, cached for good)
  const lt = url.pathname.match(/^\/api\/layer\/([\w.-]{1,128})\/(\d{1,2}_\d{1,2})$/);
  if (lt) {
    const tile = rooms.get(lt[1])?.paint.shown.tiles.get(lt[2]);
    // (nothing there now, but someone who came before still asks)
    if (!tile && rooms.has(lt[1])) { res.writeHead(200, { ...cors, 'content-type': 'image/webp', 'cache-control': 'no-store' }).end(EMPTY_TILE); return; }
    if (!tile) { res.writeHead(404, cors).end(); return; }
    res.writeHead(200, { ...cors, 'content-type': 'image/webp', 'cache-control': 'public, max-age=31536000, immutable' });
    res.end(tile.buf);
    return;
  }
  const shared = url.pathname.match(/^\/api\/share\/([\w.-]{1,128})\.jpg$/);
  if (shared && isPlace(shared[1])) {
    const id = shared[1], room = rooms.get(id);
    const fresh = room && url.searchParams.has('v') ? checkNow(room) : Promise.resolve();
    void fresh.then(() => sharePicture(id, parseAt(url.searchParams.get('at')), drawingsChanged(id), room ? roomDrawings(room) : () => null)).then(jpeg => {
      if (jpeg) res.writeHead(200, { ...cors, 'content-type': 'image/jpeg', 'cache-control': 'public, max-age=60' }).end(jpeg);
      else res.writeHead(302, { location: `/panorama-pool/${id}-card.jpg`, 'cache-control': 'no-store' }).end(); // too busy: the plain photo
    });
    return;
  }
  if (/^\/[\w-]{1,80}$/.test(url.pathname)) {
    const id = url.pathname === '/view' ? url.searchParams.get('imageId') ?? '' : placeNamed(url.pathname.slice(1)), origin = `https://${req.headers.host}`;
    void placePage(id, parseAt(url.searchParams.get('at')), drawingsChanged(id), ALLOWED_ORIGINS.has(origin) ? origin : [...ALLOWED_ORIGINS][0]).then(html => {
      if (html) res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' }).end(html);
      else res.writeHead(503).end(); // the web server sends the plain page instead
    });
    return;
  }
  const m = url.pathname.match(/^\/api\/previews\/([\w.-]{1,128})\/(card|loading)$/);
  const p = m && getPreview(m[1]);
  if (!p) { res.writeHead(404, cors).end(); return; }
  // versioned URLs (?v=) never change, so they can be cached for good
  res.writeHead(200, { ...cors, 'content-type': 'image/jpeg', 'cache-control': 'public, max-age=31536000, immutable' });
  res.end(m![2] === 'card' ? p.card : p.loading);
});
// places with a drawing (saved before the last restart, or a seed) have it from the start, in their
// map and link previews too
const restored = [...saved.keys()];
for (const id of new Set([...restored, ...seededPlaces()])) {
  const room = newRoom(id);
  rooms.set(id, room);
  lastSaved.set(id, onlySeed(room) ? '' : signature(room));
  schedulePreview(id, roomDrawings(room));
}
console.log(`[realtime] seed drawings: ${seededPlaces().join(', ') || 'none'}; restored from ${SNAPSHOT_DIR}: ${restored.length} place(s)`);

http.listen(PORT, HOST);

const wss = new WebSocketServer({
  server: http,
  path: '/ws',
  maxPayload: LIMITS.maxMessageBytes,
  perMessageDeflate: false,
  verifyClient: ({ origin, req }: { origin?: string; req: IncomingMessage }) => (!origin || mayConnect(origin))
    && clients.size < MAX_CONNECTIONS && (addresses.get(addressOf(req)) ?? 0) < MAX_PER_ADDRESS,
});
/** Who's connecting, as the web server in front saw it (it sets this itself; '' without one). */
const addressOf = (req: IncomingMessage) => String(req.headers['x-forwarded-for'] ?? '').split(',').at(-1)!.trim();
/** Connections from each address. */
const addresses = new Map<string, number>();

let next = 0;
wss.on('connection', (ws, req) => {
  const address = addressOf(req);
  if (address) addresses.set(address, (addresses.get(address) ?? 0) + 1);
  const c: Client = {
    ws, room: null, alive: true, behind: 0, tokens: LIMITS.messagesPerSecond, lastRefill: Date.now(), joins: [], drew: [],
    peer: { id: randomUUID().slice(0, 8), color: PEER_COLORS[next++ % PEER_COLORS.length] },
  };
  clients.add(c);
  ws.on('pong', () => { c.alive = true; });
  ws.on('message', (data, isBinary) => { if (!isBinary) handle(c, data.toString()); });
  ws.on('error', () => {}); // (a close follows)
  ws.on('close', () => {
    leave(c);
    clients.delete(c);
    const left = (addresses.get(address) ?? 0) - 1;
    if (left > 0) addresses.set(address, left); else addresses.delete(address);
  });
});

// drop dead connections (laptop lid closed, network gone) so their cursors disappear. Not one that's still
// loading what's drawn here over a slow connection: its answer waits in line behind that
setInterval(() => {
  for (const c of clients) {
    const behind = c.ws.bufferedAmount, loading = c.behind > 0 && behind < c.behind;
    c.behind = behind;
    if (!c.alive && !loading) { c.ws.terminate(); continue; }
    if (!c.alive) continue;
    c.alive = false;
    c.ws.ping();
  }
}, 30_000);

http.on('listening', () => console.log(`[realtime] listening on http://${HOST}:${PORT} (ws /ws, previews /api/previews)`));
// stopping (a deploy restarts the relay): save what changed first, but never hang the restart
let stopping = false;
const stop = () => {
  if (stopping) return;
  stopping = true;
  wss.close();
  http.close();
  void Promise.race([snapshotAll(), new Promise(r => setTimeout(r, 20_000))]).finally(() => process.exit(0));
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
