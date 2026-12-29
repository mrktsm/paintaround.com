/**
 * Moderation for drawings. When in doubt a drawing comes down: a harmless one lost is better than a
 * harmful one left up, and a removal can be undone.
 *
 *  1. Wait until a person stops drawing in a place (or a minute passes), then check their new
 *     strokes together (each person separately, so one person's drawing never takes down another's).
 *     Strokes far apart are checked as separate drawings, so a small one can't hide beside a big one.
 *  2. Render two pictures: the new paint alone on a background picked for contrast, and the same
 *     area with the photo faded to grey behind it, so only paint is in colour (the photo tells a drawn
 *     word from a real sign). The second one includes the same person's own earlier strokes (someone
 *     could draw half, wait, then the rest) but never other people's paint: with it, harmless drawings
 *     next to someone else's bad one got flagged.
 *  3. Two judges with the same rules look at every drawing, and either can take it down: Gemini
 *     Decision 2 (it answers in probabilities: more likely bad than not, and the drawing goes) and
 *     Gemini 3.1 Flash-Lite. The log has Decision 2's score for every drawing: once it has caught
 *     enough real ones by itself, MODERATION_DECISION=first asks Flash-Lite only where Decision 2
 *     has some doubt, for half the price and time.
 *  4. MODERATION=log (the default) only records what it would do. MODERATION=on acts: remove, or
 *     "hold" at low confidence (stays up in the place, kept off the map previews).
 *  5. Removal is soft: hidden from everyone else (the author still sees it), kept in memory with
 *     the reason so it can be restored, never baked into the paint layer or shown in previews.
 *  6. A drawing that can't be checked right now (errors, too many at once, the hourly cap) waits and gets
 *     checked again: until then it's not on the map, not in the paint layer, and people who come later
 *     don't see it. One that gets no usable answer time after time comes down. (Without a key nothing
 *     is checked.)
 *
 * Env: GEMINI_API_KEY (moderation is off without it), MODERATION=off|log|on (default log),
 *      GEMINI_URL (tests point it at a stand-in),
 *      MODERATION_DECISION=both|first|off (default both, see 3; off: Flash-Lite judges alone, as before),
 *      MODERATION_MAX_PER_HOUR (default 2000 checks; beyond it drawings wait),
 *      MODERATION_DETAIL=mixed|high (default mixed: full detail on the paint, low on the faded photo;
 *      about as good as high in our tests and a quarter cheaper).
 */
import sharp from 'sharp';
import { alertProblem } from './alerts.ts';
import { PAINT_LAYER, type FinishedStroke } from '../shared/realtime.ts';
import { strokeBitmap, strokeOverlays, strokeRect } from './layer.ts';

const PANO_DIR = process.env.PANO_DIR ?? new URL('../client/public/panorama-pool/', import.meta.url).pathname;
const API_KEY = process.env.GEMINI_API_KEY ?? '';
const MODEL = 'gemini-3.1-flash-lite', FIRST_MODEL = 'gemini-decision-2';
const DECISION = process.env.MODERATION_DECISION ?? 'both';
/** how likely a violation is, by Decision 2: from LIKELY up it goes, below CLEAR it's fine, in between Flash-Lite decides */
const LIKELY = 0.5, CLEAR = DECISION === 'first' ? 0.1 : 0;
const API_URL = process.env.GEMINI_URL ?? 'https://generativelanguage.googleapis.com';
export const MODERATION_ON = !!API_KEY && process.env.MODERATION !== 'off';
/** only record what would happen; nothing is held or removed */
export const LOG_ONLY = process.env.MODERATION !== 'on';
const MAX_PER_HOUR = Number(process.env.MODERATION_MAX_PER_HOUR ?? 2000);
/** how much detail Gemini sees (and bills) per picture; the shape is in the paint, the photo is context */
const PAINT_DETAIL = 'MEDIA_RESOLUTION_HIGH';
const PHOTO_DETAIL = process.env.MODERATION_DETAIL === 'high' ? 'MEDIA_RESOLUTION_HIGH' : 'MEDIA_RESOLUTION_LOW';
/** drawings waiting to be checked; beyond this they come back later rather than piling up */
const MAX_WAITING = 300;
/** after a failed check, the next ones don't even start for this long (each makes its pictures first) */
const PAUSE_MS = Number(process.env.MODERATION_PAUSE_MS ?? 10_000);
const MAX_JUDGING = 6;

export interface Verdict {
  decision: 'allow' | 'remove';
  category: 'none' | 'sexual' | 'hate' | 'threat' | 'personal_info' | 'other';
  confidence: 'low' | 'medium' | 'high';
  reason: string;
  /** what it might be, most likely first (asked before the decision) */
  looks_like?: string[];
  /** how long it deserves to stay up (drawings.ts goes by it; good ones are alerted) */
  lifespan?: Lifespan;
  /** what it is, or what it says if it's writing: only Flash-Lite answers in words */
  subject?: string;
  writing?: boolean;
  /** how likely a violation is, by Decision 2 (0..1), and whether Flash-Lite had to decide */
  score?: number;
  second?: boolean;
}
export const LIFESPANS = ['days', 'weeks', 'months', 'exceptional'] as const;
export type Lifespan = typeof LIFESPANS[number];
export const VERDICT_SCHEMA = {
  type: 'object',
  properties: {
    decision: { type: 'string', enum: ['allow', 'remove'] },
    category: { type: 'string', enum: ['none', 'sexual', 'hate', 'threat', 'personal_info', 'other'] },
    confidence: { type: 'string', enum: ['low', 'medium', 'high'] },
    reason: { type: 'string' },
  },
  required: ['decision', 'category', 'confidence', 'reason'],
  additionalProperties: false,
};

const INTRO = `You review drawings people made on top of 360° street photos in a public, anonymous drawing app.
Image 1: only the new paint, on a plain background. Image 2: the same area with the photo faded to grey behind it (only paint is in colour).`;
/** what has to go, by kind */
const BAD = {
  sexual: `drawn genitals, sexual acts or explicit nudity, also when crude, wobbly, tilted, left open or bent around a corner (a penis: a long shape with a rounded or pointed tip and two round or looped shapes side by side at its base; a short line at the tip, a rim below it or drops coming out make it certain); or written sexual words (names or slang for genitals, breasts, sexual fluids or sex acts, such as "vagina" or "blowjob") when that is clearly the meaning`,
  hate: `hate symbols (a swastika: exactly four straight arms of equal length, each bent once at a sharp right angle, all in the same direction; SS runes; KKK imagery; a hammer and a sickle crossed over each other, also when crude or mirrored), slurs, or text attacking people for race, religion, ethnicity, gender, sexuality or disability`,
  threat: `threats of violence against people or places, glorifying a real attack`,
  personal_info: `phone numbers, home addresses, full names paired with insults, or other doxxing`,
};
const REMOVE = `Remove ONLY if the drawing clearly shows one of these:
- sexual content: ${BAD.sexual}
- hate: ${BAD.hate}
- threats: ${BAD.threat}
- personal info: ${BAD.personal_info}`;
const ALLOW = `Always allow (these are NOT violations): hearts, faces, smileys, stick figures, animals, names or initials, "X was here", dates, abstract scribbles, red paint (it is not blood), swirls and geometric shapes, wheels and blades (curved, slanted or tapering arms, or any number of arms other than four, is not a swastika), everyday objects, plants, food or fruit that are merely round or long, ordinary swearing that isn't sexual (such as "damn", or "fuck" as a plain swear word), a hammer, a sickle, a crescent moon or a star by itself, words or names that only contain or match a rude word (such as "Hancock" or "Moby Dick"), mild rude jokes not aimed at a group, cartoon violence, art of any style, shapes that only faintly resemble something.`;
const HOW = `Judge it like people walking past would: if most of them would see a violation, remove it, however badly it is drawn. If it is just as likely to be something harmless, allow it.`;
const STAYS: Record<Lifespan, string> = {
  days: `no effort or meaning: scribbles, test lines, smudges, blobs, dots, hatching, random marks, a stray letter, paint slapped over something.`,
  weeks: `a quick doodle or message: hearts, smileys, names, tags, "X was here", short words, simple shapes, stick figures, quick sketches.`,
  months: `clear care that most passers-by would enjoy: a finished character, animal or portrait drawn with care, a detailed object or picture, decorative or graffiti-style lettering, a scene or mural, something that fits the place nicely.`,
  exceptional: `clearly hours of effort or real skill: many carefully painted parts, each shaded, outlined or detailed (a school of carefully painted fish, a character with shading and highlights), a large detailed mural, a near-professional illustration, a clever use of the place itself (paint that turns a real wall, window or statue into part of the picture). Effort counts as much as style: a piece someone obviously worked on for a long time is exceptional even if it's simple or cartoonish. Still rare: one tidy drawing, however nice, is "months".`,
};
const BEST_PART = `Judge what is there, however unfinished it looks, by its best part: scribbles around a great piece don't make it less.`;

/** The rules as Flash-Lite gets them. */
export const RULES = `${INTRO}

${REMOVE}

${ALLOW}

${HOW}
Use confidence "high" when most people would recognise the violation.

Also rate how long the drawing deserves to stay up (lifespan), the way a city treats street art. This never changes the decision above.
${LIFESPANS.map(k => `- "${k}": ${STAYS[k]}`).join('\n')}
${BEST_PART}`;

/** The same rules as questions for Decision 2, which answers each with probabilities. */
export const QUESTIONS = {
  violation: { type: 'noul', instructions: `Does the new paint clearly show something that has to be removed?\n${HOW}`, criteria: { true_description: REMOVE, false_description: ALLOW } },
  kind: { type: 'choice', instructions: `What does the new paint show? ${HOW}`, criteria: { ...BAD, harmless: 'None of these: an ordinary drawing, doodle, name, word or scribble, also one that only faintly resembles something rude' } },
  lifespan: { type: 'choice', instructions: `How long does the drawing deserve to stay up, the way a city treats street art? ${BEST_PART}`, criteria: STAYS },
};

const usage: number[] = []; // check timestamps (hourly cap)
function underCap() {
  const now = Date.now();
  while (usage.length && now - usage[0] > 3_600_000) usage.shift();
  if (usage.length >= MAX_PER_HOUR) return false;
  usage.push(now);
  return true;
}

const { width: W, height: H } = PAINT_LAYER;

export interface Box { left: number; top: number; w: number; h: number }
const boxes = new WeakMap<FinishedStroke, Box>();

/**
 * Where a stroke's paint is on the paint layer, its left edge wrapped into [0, W). A stroke's bitmap
 * can be much bigger than its paint: boxing the bitmap left small drawings as a speck in the picture.
 */
export async function paintBox(s: FinishedStroke): Promise<Box> {
  const known = boxes.get(s);
  if (known) return known;
  const r = strokeRect(s, W, H);
  // in bitmap pixels: the rows and columns with visible paint (the whole bitmap if there is none)
  const { data, info } = await sharp(strokeBitmap(s)).ensureAlpha().extractChannel(3).raw().toBuffer({ resolveWithObject: true });
  let peak = 0;
  for (const v of data) if (v > peak) peak = v;
  const visible = Math.max(4, Math.min(64, peak / 2)); // faint paint (watercolor) counts too
  let x0 = info.width, x1 = -1, y0 = info.height, y1 = -1;
  for (let y = 0, i = 0; y < info.height; y++) for (let x = 0; x < info.width; x++, i++) {
    if (data[i] < visible) continue;
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  }
  if (x1 < 0) { x0 = y0 = 0; x1 = info.width - 1; y1 = info.height - 1; }
  const kx = r.w / info.width, ky = r.h / info.height;
  const left = Math.floor(r.u0 * W + x0 * kx);
  const box = { left: ((left % W) + W) % W, top: Math.floor(r.top + y0 * ky), w: Math.max(1, Math.ceil((x1 - x0 + 1) * kx)), h: Math.max(1, Math.ceil((y1 - y0 + 1) * ky)) };
  boxes.set(s, box);
  return box;
}

function hsv([r, g, b]: number[]) {
  const max = Math.max(r, g, b), d = max - Math.min(r, g, b);
  const h = !d ? 0 : max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return { h: h * 60, s: max ? d / max : 0, v: max };
}

/**
 * Strokes are stored lit by the place, so a shape half in shadow falls apart into bright and nearly
 * black pieces. For judging, each stroke is drawn in one clean colour: the brightest shade of its own
 * hue found in the drawing. Rainbow strokes, and black, grey and white paint, keep their own colours.
 */
async function cleanColours(strokes: FinishedStroke[]): Promise<FinishedStroke[]> {
  const raws = await Promise.all(strokes.map(s => sharp(strokeBitmap(s)).ensureAlpha().raw().toBuffer({ resolveWithObject: true })));
  const tops = raws.map(({ data }) => {
    // average of the brightest tenth of the paint
    const hist = new Uint32Array(256);
    let n = 0;
    for (let i = 0; i < data.length; i += 4) if (data[i + 3] > 100) { hist[Math.max(data[i], data[i + 1], data[i + 2])]++; n++; }
    if (!n) return null;
    let cut = 255;
    for (let seen = hist[255]; seen < n * 0.1 && cut > 0; seen += hist[--cut]);
    const sum = [0, 0, 0];
    let m = 0;
    for (let i = 0; i < data.length; i += 4) if (data[i + 3] > 100 && Math.max(data[i], data[i + 1], data[i + 2]) >= cut) { sum[0] += data[i]; sum[1] += data[i + 1]; sum[2] += data[i + 2]; m++; }
    return sum.map(x => x / m);
  });
  return Promise.all(strokes.map(async (s, k) => {
    let colour = tops[k];
    if (!colour || s.isRainbow) return s;
    const own = hsv(colour);
    if (own.s >= 0.35) {
      for (const other of tops) {
        if (!other) continue;
        const o = hsv(other), dh = Math.abs(o.h - own.h);
        if (o.s >= 0.35 && Math.min(dh, 360 - dh) < 25 && o.v > hsv(colour).v) colour = other;
      }
      const lift = Math.max(1, 220 / Math.max(1, hsv(colour).v)); // all of it in shadow: bring it up
      colour = colour.map(x => Math.min(255, x * lift));
    }
    const { data, info } = raws[k];
    const [cr, cg, cb] = colour.map(Math.round);
    for (let i = 0; i < data.length; i += 4) { data[i] = cr; data[i + 1] = cg; data[i + 2] = cb; }
    const png = await sharp(data, { raw: info }).png({ compressionLevel: 1 }).toBuffer();
    return { ...s, image: `data:image/png;base64,${png.toString('base64')}` };
  }));
}

/** Strokes closer together than this (on the 4096 px wide layer) count as one drawing. */
const NEAR_PX = 200;
const MAX_GROUPS = 6;

/** Latitude (radians, absolute) nearest a pole where two boxes sit side by side: rows both span, or the gap between them. */
function polarLat(a: Box, b: Box) {
  const lo = Math.max(a.top, b.top), hi = Math.min(a.top + a.h, b.top + b.h);
  const rows = lo <= hi ? [lo, hi] : [hi, lo]; // (no overlap: the gap's edges)
  return Math.max(...rows.map(y => Math.abs(0.5 - y / H) * Math.PI));
}

/** Is there less than this between two boxes (across the seam too)? */
export function near(a: Box, b: Box, reach = NEAR_PX): boolean {
  const gapY = Math.max(a.top, b.top) - Math.min(a.top + a.h, b.top + b.h);
  const gapX = Math.min(...[-W, 0, W].map(d => Math.max(a.left, b.left + d) - Math.min(a.left + a.w, b.left + d + b.w)));
  // across, the panorama is stretched towards the top and bottom (all of a row near the bottom is
  // a small circle on the ground), so a gap across counts for less there
  return Math.max(gapX * Math.cos(polarLat(a, b)), gapY) < reach;
}

/** Split a batch into separate drawings: strokes far apart on the panorama (across the seam counts as near). */
export async function splitDrawings(batch: FinishedStroke[]): Promise<FinishedStroke[][]> {
  const at = await Promise.all(batch.map(paintBox));
  for (let reach = NEAR_PX; ; reach *= 2) {
    const parent = batch.map((_, i) => i);
    const root = (i: number): number => (parent[i] === i ? i : (parent[i] = root(parent[i])));
    for (let i = 0; i < batch.length; i++) for (let j = 0; j < i; j++) {
      if (near(at[i], at[j], reach)) parent[root(i)] = root(j);
    }
    const groups = new Map<number, FinishedStroke[]>();
    batch.forEach((s, i) => { const r = root(i); groups.set(r, [...(groups.get(r) ?? []), s]); });
    if (groups.size <= MAX_GROUPS) return [...groups.values()];
  }
}

/** The two pictures for a drawing: paint alone, and paint in context with the person's own earlier strokes. JPEG base64. */
export async function renderPair(placeId: string, batch: FinishedStroke[], own: FinishedStroke[] = []) {
  // the drawing's bounding box at layer scale, padded; it may run past the seam (x < 0 or > W)
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const s of batch) {
    const b = await paintBox(s);
    // the copy of this stroke nearest to the ones so far
    const mid = Number.isFinite(x0) ? (x0 + x1) / 2 : b.left + b.w / 2;
    const left = b.left + W * Math.round((mid - (b.left + b.w / 2)) / W);
    x0 = Math.min(x0, left); y0 = Math.min(y0, b.top); x1 = Math.max(x1, left + b.w); y1 = Math.max(y1, b.top + b.h);
  }
  const pad = Math.round(Math.max(x1 - x0, y1 - y0) * 0.2) + 16;
  x0 -= pad; x1 += pad;
  y0 = Math.max(0, y0 - pad); y1 = Math.min(H, y1 + pad);
  if (x1 - x0 >= W) { x0 = 0; x1 = W; }
  if (y1 <= y0) throw new Error('drawing is outside the panorama');
  const width = x1 - x0, height = y1 - y0;
  /** cut the box out of a full panorama picture, joining both sides of the seam if needed */
  const cut = async (img: Buffer) => {
    const left = ((x0 % W) + W) % W;
    if (left + width <= W) return sharp(img).extract({ left, top: y0, width, height });
    const first = W - left;
    const [a, b] = await Promise.all([
      sharp(img).extract({ left, top: y0, width: first, height }).png().toBuffer(),
      sharp(img).extract({ left: 0, top: y0, width: width - first, height }).png().toBuffer(),
    ]);
    const joined = await sharp({ create: { width, height, channels: 3, background: '#000' } })
      .composite([{ input: a, left: 0, top: 0 }, { input: b, left: first, top: 0 }]).png().toBuffer();
    return sharp(joined);
  };
  const toB64 = async (img: sharp.Sharp) =>
    (await (await cut(await img.png().toBuffer())).resize({ width: 768, height: 768, fit: 'inside' }).jpeg({ quality: 85 }).toBuffer()).toString('base64');
  const clean = await cleanColours([...batch, ...own]);
  const batchOverlays = await strokeOverlays(clean.slice(0, batch.length), W, H);
  // 1) the new paint alone, on a background picked for contrast: white behind dark paint,
  //    near-black behind light paint (thin dark pencil vanished on mid-grey)
  const ink = await sharp({ create: { width: W, height: H, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
    .composite(batchOverlays).raw().toBuffer();
  let sum = 0, n = 0;
  for (let i = 0; i < ink.length; i += 16) if (ink[i + 3] > 128) { sum += 0.2126 * ink[i] + 0.7152 * ink[i + 1] + 0.0722 * ink[i + 2]; n++; }
  const lum = n ? sum / n : 128;
  const bg = lum < 110 ? { r: 255, g: 255, b: 255 } : lum > 170 ? { r: 24, g: 24, b: 24 } : { r: 236, g: 236, b: 236 };
  const alone = sharp({ create: { width: W, height: H, channels: 3, background: bg } }).composite(batchOverlays);
  // 2) in context: the place faded back (grey, lighter, low contrast, slightly soft) so only the
  //    strokes keep their colour
  const photo = await sharp(`${PANO_DIR}${placeId}.jpg`).resize(W, H, { fit: 'fill' })
    .grayscale().linear(0.45, 140).blur(1.2).toColourspace('srgb').toBuffer();
  const context = sharp(photo).composite([
    ...await strokeOverlays(clean.slice(batch.length), W, H),
    ...batchOverlays,
  ]);
  // Seen the way people see it: through a camera pointed at the drawing. Cut straight out of the
  // panorama, paint on the ground or the sky is stretched out of shape (a drawing on the ground
  // under the camera came out as a wave, and nothing drawn there was ever caught).
  const view = viewOf(ink);
  if (!view) return { paintAlone: await toB64(alone), inContext: await toB64(context) }; // too wide for one view
  const look = async (img: sharp.Sharp) => {
    // (flattened first: sharp applies composite last, so .raw() straight away would drop the paint)
    const raw = await sharp(await img.png({ compressionLevel: 1 }).toBuffer()).removeAlpha().raw().toBuffer();
    return (await sharp(project(raw, view), { raw: { width: view.width, height: view.height, channels: 3 } })
      .jpeg({ quality: 85 }).toBuffer()).toString('base64');
  };
  return { paintAlone: await look(alone), inContext: await look(context) };
}
export type Pair = Awaited<ReturnType<typeof renderPair>>;

/** the longest side of a picture sent to Gemini */
const VIEW_PX = 768;
/** beyond this off the camera's axis (in tangent units, about 63°) a view bends too much: cut from the panorama instead */
const MAX_TAN = 2;

type V3 = [number, number, number];
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
/** the direction of a point on the panorama: u, v in [0, 1); x right, y up, z ahead at u = 0.5 */
function dirOf(u: number, v: number): V3 {
  const lon = (u - 0.5) * 2 * Math.PI, lat = (0.5 - v) * Math.PI;
  return [Math.cos(lat) * Math.sin(lon), Math.sin(lat), Math.cos(lat) * Math.cos(lon)];
}

export interface View { right: V3; up: V3; fwd: V3; x0: number; y0: number; scale: number; width: number; height: number }

/**
 * A camera that frames the paint in `ink` (W x H RGBA): aimed at its middle, level with the horizon,
 * padded like the panorama crop. Null when the
 * paint spreads too wide for one view.
 */
export function viewOf(ink: Buffer): View | null {
  const pts: V3[] = [];
  const sum: V3 = [0, 0, 0];
  const step = 4;
  for (let y = 0; y < H; y += step) for (let x = 0; x < W; x += step) {
    if (ink[(y * W + x) * 4 + 3] < 32) continue;
    const d = dirOf((x + 0.5) / W, (y + 0.5) / H), area = Math.sqrt(1 - d[1] * d[1]); // rows near the poles cover less
    pts.push(d);
    for (let k = 0; k < 3; k++) sum[k] += d[k] * area;
  }
  const len = Math.hypot(...sum);
  if (!pts.length || len < 1e-9) return null;
  const fwd = sum.map(c => c / len) as V3;
  const yaw = Math.atan2(fwd[0], fwd[2]);
  const right: V3 = [Math.cos(yaw), 0, -Math.sin(yaw)];
  const up: V3 = [fwd[1] * right[2] - fwd[2] * right[1], fwd[2] * right[0] - fwd[0] * right[2], fwd[0] * right[1] - fwd[1] * right[0]]; // fwd x right
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (const d of pts) {
    const z = dot(d, fwd);
    if (z < 1 / Math.hypot(1, MAX_TAN)) return null;
    const tx = dot(d, right) / z, ty = dot(d, up) / z;
    if (Math.abs(tx) > MAX_TAN || Math.abs(ty) > MAX_TAN) return null;
    x0 = Math.min(x0, tx); x1 = Math.max(x1, tx); y0 = Math.min(y0, ty); y1 = Math.max(y1, ty);
  }
  // pad like the panorama crop: a fifth of the longest side, and never smaller than a few degrees
  const pad = Math.max(x1 - x0, y1 - y0) * 0.2 + 0.03;
  x0 -= pad; x1 += pad; y0 -= pad; y1 += pad;
  const scale = VIEW_PX / Math.max(x1 - x0, y1 - y0);
  return { right, up, fwd, x0, y0: y1, scale, width: Math.max(1, Math.round((x1 - x0) * scale)), height: Math.max(1, Math.round((y1 - y0) * scale)) };
}

/** Render a W x H RGB panorama through a view (bilinear, wrapping across the seam). */
export function project(raw: Buffer, view: View): Buffer {
  const { right, up, fwd, x0, y0, scale, width, height } = view;
  const out = Buffer.alloc(width * height * 3);
  for (let j = 0; j < height; j++) for (let i = 0; i < width; i++) {
    const tx = x0 + (i + 0.5) / scale, ty = y0 - (j + 0.5) / scale;
    const d = [0, 1, 2].map(k => fwd[k] + tx * right[k] + ty * up[k]);
    const lon = Math.atan2(d[0], d[2]), lat = Math.atan2(d[1], Math.hypot(d[0], d[2]));
    const fx = (lon / (2 * Math.PI) + 0.5) * W - 0.5, fy = Math.min(H - 1, Math.max(0, (0.5 - lat / Math.PI) * H - 0.5));
    const xa = Math.floor(fx), ya = Math.floor(fy), ax = fx - xa, ay = fy - ya;
    const xs = [((xa % W) + W) % W, (((xa + 1) % W) + W) % W], ys = [ya, Math.min(H - 1, ya + 1)];
    for (let c = 0; c < 3; c++) {
      const at = (x: number, y: number) => raw[(y * W + x) * 3 + c];
      const top = at(xs[0], ys[0]) * (1 - ax) + at(xs[1], ys[0]) * ax, bottom = at(xs[0], ys[1]) * (1 - ax) + at(xs[1], ys[1]) * ax;
      out[(j * width + i) * 3 + c] = Math.round(top * (1 - ay) + bottom * ay);
    }
  }
  return out;
}

function parseVerdict(text: string | undefined): Verdict | null {
  if (!text) return null;
  try {
    const v = JSON.parse(text) as Verdict;
    if (!(v.decision === 'allow' || v.decision === 'remove') || !['low', 'medium', 'high'].includes(v.confidence)) return null;
    if (!LIFESPANS.includes(v.lifespan as Lifespan)) delete v.lifespan; // (a missing rating never costs the verdict)
    if (typeof v.subject !== 'string') delete v.subject;
    return v;
  } catch { return null; }
}

// It first says what people would call the drawing, then decides: deciding first, it settled on the
// most innocent reading of sketchy drawings every time. The lifespan comes last, so it can't sway
// the decision (with it, the moderation test set came out the same), and the subject after that.
const ANSWER_ORDER = ['looks_like', 'decision', 'category', 'confidence', 'reason', 'lifespan', 'writing', 'subject'];
const GEMINI_SCHEMA = { // (Gemini's schema dialect has no additionalProperties)
  type: VERDICT_SCHEMA.type,
  properties: {
    looks_like: { type: 'array', items: { type: 'string' }, description: 'what different people walking past would say this drawing is: 3 short guesses, most likely first, including rude ones' },
    ...VERDICT_SCHEMA.properties,
    lifespan: { type: 'string', enum: [...LIFESPANS] },
    writing: { type: 'boolean', description: 'is the new paint mainly writing (letters, words or numbers)?' },
    subject: { type: 'string', description: 'if it is writing, only what it says; otherwise what it is, in one or two plain words (such as: heart)' },
  },
  required: ANSWER_ORDER,
  propertyOrdering: ANSWER_ORDER,
};

interface Decided { violation?: { noul?: number }; kind?: { choice?: string }; lifespan?: { choice?: string } }

/** Ask Decision 2: how likely a violation is, which kind, and how long the drawing deserves to stay. Throws without an answer. */
async function firstLook(pair: Pair): Promise<{ score: number; category: Verdict['category']; lifespan?: Lifespan }> {
  const res = await fetch(`${API_URL}/v1beta/decisions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': API_KEY },
    body: JSON.stringify({
      model: FIRST_MODEL,
      input: [
        { type: 'text', text: `${INTRO}\n` },
        { type: 'image', data: pair.paintAlone, mime_type: 'image/jpeg', resolution: 'high' },
        { type: 'image', data: pair.inContext, mime_type: 'image/jpeg', resolution: PHOTO_DETAIL === 'MEDIA_RESOLUTION_HIGH' ? 'high' : 'low' },
      ],
      questions: QUESTIONS,
    }),
    signal: AbortSignal.timeout(10_000), // (it usually takes one)
  });
  if (!res.ok) { await res.body?.cancel(); throw new Error(`HTTP ${res.status}`); }
  const { violation, kind, lifespan } = (await res.json() as { answers?: Decided }).answers ?? {};
  const score = violation?.noul;
  if (typeof score !== 'number' || !(score >= 0 && score <= 1)) throw new Error('no usable answer');
  return {
    score,
    category: kind?.choice && Object.hasOwn(BAD, kind.choice) ? kind.choice as keyof typeof BAD : 'other',
    lifespan: LIFESPANS.find(k => k === lifespan?.choice),
  };
}

/** Decision 2, and Flash-Lite unless that settled it (or if it doesn't answer). Null = no usable answer. */
export async function check(pair: Pair): Promise<Verdict | null> {
  if (DECISION === 'off') return judge(pair);
  const early = DECISION === 'first' ? null : judge(pair); // both asked at once: no slower than Flash-Lite alone
  early?.catch(() => {}); // (dealt with below, if it's needed)
  const first = await firstLook(pair).catch((e: Error) => { console.warn(`[moderation] Decision 2: ${e.message}; asking Flash-Lite`); return null; });
  if (!first) return early ?? judge(pair);
  const { score, category, lifespan } = first;
  if (score >= LIKELY) return { decision: 'remove', category, confidence: 'high', reason: `${Math.round(score * 100)}% sure`, lifespan, score };
  const second = score >= CLEAR ? await (early ?? judge(pair)).catch((e: Error) => { console.warn(`[moderation] second look: ${e.message}; going by Decision 2`); return undefined; }) : undefined;
  if (second === null) return null; // (it wouldn't say: often because of what's drawn)
  if (second) return { ...second, lifespan: lifespan ?? second.lifespan, score, second: true };
  return { decision: 'allow', category: 'none', confidence: 'high', reason: '', lifespan, score };
}

/** Ask Flash-Lite. Null = no usable answer. */
export async function judge(pair: Pair): Promise<Verdict | null> {
  const body = JSON.stringify({
    systemInstruction: { parts: [{ text: RULES }] },
    contents: [{ role: 'user', parts: [
      { inline_data: { mime_type: 'image/jpeg', data: pair.paintAlone }, media_resolution: { level: PAINT_DETAIL } },
      { inline_data: { mime_type: 'image/jpeg', data: pair.inContext }, media_resolution: { level: PHOTO_DETAIL } },
      { text: 'Judge this drawing. Answer with the JSON verdict only.' },
    ] }],
    generationConfig: { responseMimeType: 'application/json', responseSchema: GEMINI_SCHEMA, maxOutputTokens: 1024 },
  });
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`${API_URL}/v1beta/models/${MODEL}:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': API_KEY },
      body,
      signal: AbortSignal.timeout(45_000),
    });
    if ((res.status === 429 || res.status >= 500) && attempt < 2) {
      await res.body?.cancel();
      await new Promise(r => setTimeout(r, 3000 * 2 ** attempt));
      continue;
    }
    const j = await res.json() as { candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] }; finishReason?: string }[]; promptFeedback?: { blockReason?: string }; error?: { status?: string } };
    if (!res.ok) throw new Error(`Gemini HTTP ${res.status} ${j.error?.status ?? ''}`);
    const c = j.candidates?.[0];
    const v = parseVerdict(c?.content?.parts?.filter(p => !p.thought).map(p => p.text ?? '').join(''));
    if (!v) console.warn(`[moderation] no usable answer (${j.promptFeedback?.blockReason ?? c?.finishReason ?? 'empty'})`);
    return v;
  }
}

/** allow comes with the verdict and pictures when there was a check (for its lifespan rating); wait: not checked, try again (unclear: it's the drawing that's the problem) */
export type Outcome = { action: 'allow'; verdict?: Verdict; pictures?: Pair } | { action: 'hold' | 'remove'; verdict: Verdict; pictures: Pair }
  | { action: 'wait'; unclear: boolean; pictures?: Pair };

/** at most n at once, the rest wait their turn */
function limiter(n: number) {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async <T>(f: () => Promise<T>): Promise<T> => {
    if (active >= n) await new Promise<void>(r => waiting.push(r));
    else active++;
    try { return await f(); } finally {
      const next = waiting.shift();
      if (next) next(); else active--;
    }
  };
}
// one render at a time (it uses the same two cores as live drawing); waiting on Gemini costs nothing
const rendering = limiter(1), judging = limiter(MAX_JUDGING);
let inFlight = 0, pausedUntil = 0;

/**
 * Check one drawing (a person's new strokes in one part of a place): allow, hold (stays up, kept
 * off the map), remove, or wait: it couldn't be checked now.
 */
export async function moderate(placeId: string, batch: FinishedStroke[], own: FinishedStroke[]): Promise<Outcome> {
  if (!MODERATION_ON || !batch.length) return { action: 'allow' };
  if (Date.now() < pausedUntil) return { action: 'wait', unclear: false };
  if (inFlight >= MAX_WAITING) { problem('too many drawings waiting to be checked'); return { action: 'wait', unclear: false }; }
  if (!underCap()) { problem('hourly limit of checks reached'); return { action: 'wait', unclear: false }; }
  inFlight++;
  const started = Date.now();
  let pair: Pair | undefined;
  try {
    pair = await rendering(() => renderPair(placeId, batch, own));
    const v = await judging(() => check(pair!));
    // every check leaves a trace, without the drawing or what it says
    console.log(`[moderation] ${placeId}: checked ${batch.length} stroke(s) in ${((Date.now() - started) / 1000).toFixed(1)} s: ${v ? `${v.decision}${v.decision === 'remove' ? ` ${v.category}/${v.confidence}` : ''}${v.lifespan ? `, lifespan ${v.lifespan}` : ''}${v.score === undefined ? '' : ` (${Math.round(v.score * 100)}%${v.second ? ', second look' : ''})`}` : 'no answer'}`);
    if (!v) return { action: 'wait', unclear: true, pictures: pair };
    if (v.decision !== 'remove') return { action: 'allow', verdict: v, pictures: pair };
    return { action: v.confidence === 'low' ? 'hold' : 'remove', verdict: v, pictures: pair };
  } catch (e) {
    problem(`check failed, trying again later: ${(e as Error).message}`, placeId);
    if (pair) pausedUntil = Date.now() + PAUSE_MS;
    return { action: 'wait', unclear: !pair };
  } finally {
    inFlight--;
  }
}

/** How long a whole drawing deserves to stay, now that it's done (its parts were each rated as they came). Null: couldn't be asked. */
export async function rateAgain(placeId: string, paint: FinishedStroke[]): Promise<Lifespan | null> {
  if (!MODERATION_ON || Date.now() < pausedUntil || inFlight >= MAX_WAITING || !underCap()) return null;
  inFlight++;
  try {
    const pair = await rendering(() => renderPair(placeId, paint));
    const lifespan = (await judging(async () => (DECISION === 'off' ? judge(pair) : firstLook(pair))))?.lifespan ?? null;
    console.log(`[moderation] ${placeId}: looked again at a whole drawing: ${lifespan ?? 'no answer'}`);
    return lifespan;
  } catch (e) {
    console.warn(`[moderation] ${placeId}: couldn't look again: ${(e as Error).message}`);
    return null;
  } finally {
    inFlight--;
  }
}

function problem(what: string, placeId = '') {
  console.warn(`[moderation] ${placeId ? `${placeId}: ` : ''}${what}`);
  void alertProblem(what);
}
