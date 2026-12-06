/**
 * What Explore shows first. Pure rules (no storage, no clock of their own) so they can be tested and
 * simulated; places.ts feeds them this browser's visits and the server's activity.
 *
 * The aims (Dec 2026), from how feeds, maps and matchmaking handle the same problem:
 * - meet people: a place someone is drawing in right now pulls hard, the way matchmaking fills
 *   rooms that have players before opening empty ones;
 * - don't flock: everything is a weighted draw, fixed for one visit, never "the top one", so two
 *   people arriving together usually land in different spots;
 * - every place gets seen: a couple of fixed spots in each list go to places you haven't opened or
 *   nobody has drawn on (feeds reserve slots for exploration; a gentler sort alone doesn't fix
 *   rich-get-richer), and big cities don't win just by having more places;
 * - home first: people look at their own part of the world first, then wander.
 */

export interface Candidate {
  id: string;
  city: string;
  lat: number;
  lng: number;
}

/** Everything known about a place right now, for weighing it. */
export interface Signals {
  /** people drawing there lately: 1 = just now, halving every 2 h */
  live: number;
  /** great drawings there (moderation's ratings, fading over a month): 0 to 3 */
  great: number;
  /** ms since you last opened it, or Infinity */
  sinceVisit: number;
  /** ms since it was added to paintaround, or Infinity if it's from the start */
  age: number;
  /** someone has drawn there that everyone sees */
  drawn: boolean;
}

const DAY = 86_400_000;
/** How long a place you just opened stays pushed back (halving time). */
const VISIT_HALF_LIFE = 3 * DAY;
/** How long a new place stays pushed forward (halving time). */
const NEW_HALF_LIFE = 14 * DAY;

/** How likely a place is to come first in a list. Every place keeps a fair base chance. */
export function placeWeight(s: Signals): number {
  const w = 1
    + 8 * s.live
    + 0.8 * Math.sqrt(s.great / 3)
    + 1.5 * 0.5 ** (s.age / NEW_HALF_LIFE)
    + (s.drawn ? 0 : 0.3) // a blank wall is an invitation
    + (Number.isFinite(s.sinceVisit) ? 0 : 0.4); // never opened by you
  // just been there: much less likely for a few days (but someone drawing there still pulls)
  const recent = 0.5 ** (s.sinceVisit / VISIT_HALF_LIFE);
  return w * (1 - 0.8 * recent) + 8 * s.live * 0.8 * recent;
}

/** A number in (0, 1), fixed for this id and this luck (one visit). */
export function luck(id: string, visitLuck: number): number {
  let h = Math.floor(visitLuck * 2 ** 31) ^ 0x9e3779b9;
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 0x5bd1e995) ^ (h >>> 13);
  return ((h >>> 0) + 1) / (2 ** 32 + 2);
}

/** Weighted random order, fixed per visit (Efraimidis & Spirakis: log(u) / weight, highest first). */
export function weightedOrder<T extends { id: string }>(items: T[], weight: (t: T) => number, visitLuck: number): T[] {
  const key = new Map(items.map(t => [t.id, Math.log(luck(t.id, visitLuck)) / Math.max(1e-6, weight(t))]));
  return [...items].sort((a, b) => key.get(b.id)! - key.get(a.id)!);
}

/**
 * A city's places in the order Explore shows them: the first (the big card, the tab's icon) is the
 * weighted draw's winner; the second and third are kept for discovery: the first in line you've never
 * opened, and the first in line nobody has drawn on.
 */
export function cityOrder<T extends Candidate>(places: T[], signals: (t: T) => Signals, visitLuck: number): T[] {
  const order = weightedOrder(places, p => placeWeight(signals(p)), visitLuck);
  if (order.length < 3) return order;
  const [first, ...rest] = order;
  const unseen = rest.find(p => !Number.isFinite(signals(p).sinceVisit));
  const blank = rest.find(p => p !== unseen && !signals(p).drawn);
  const kept = [unseen, blank].filter((p): p is T => !!p);
  return [first, ...kept, ...rest.filter(p => !kept.includes(p))];
}

/** Distance in km. */
export function km(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const r = Math.PI / 180, dLat = (b.lat - a.lat) * r, dLng = (b.lng - a.lng) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLng / 2) ** 2;
  return 12742 * Math.asin(Math.min(1, Math.sqrt(h)));
}

export interface CityInfo {
  city: string;
  lat: number;
  lng: number;
  /** how many places it has */
  size: number;
  /** its liveliest place's live signal (0 to 1) */
  live: number;
  /** its best great-drawing signal (0 to 3) */
  great: number;
}

/** Up to this share of arrivals go where people are drawing right now (all of it with someone drawing this minute). */
export const LIVE_SHARE = 0.5;
/** Of the rest, this share opens near you. */
export const HOME_SHARE = 0.5;

/**
 * How likely Explore opens on each city, as shares that add up to 1. A mix of three draws rather than
 * one score, so each part keeps its share however many cities there are:
 * - people drawing now: up to LIVE_SHARE of arrivals (you'd meet them), split by how live each city is;
 * - near you: HOME_SHARE of the rest, cities fading out over a couple of thousand km;
 * - fair: the remainder, by the square root of a city's size (so many places don't win on their own)
 *   and a little for great drawings.
 */
export function cityShares(cities: CityInfo[], home: { lat: number; lng: number } | null): Map<string, number> {
  const fair = cities.map(c => Math.sqrt(c.size) + 0.6 * Math.sqrt(c.great / 3));
  const near = cities.map((c, i) => (home ? fair[i] * Math.exp(-km(c, home) / 1500) : 0));
  const live = cities.map(c => c.live);
  const sum = (a: number[]) => a.reduce((t, x) => t + x, 0);
  const liveShare = LIVE_SHARE * Math.min(1, Math.max(0, ...live));
  const homeShare = sum(near) > 1e-9 ? (1 - liveShare) * HOME_SHARE : 0;
  const fairShare = 1 - liveShare - homeShare;
  return new Map(cities.map((c, i) => [c.city,
    (liveShare ? (liveShare * live[i]) / sum(live) : 0)
    + (homeShare ? (homeShare * near[i]) / sum(near) : 0)
    + (fairShare * fair[i]) / sum(fair)]));
}

/** Continent from coordinates (city names don't always include a country). */
export function continentOf(lat: number, lng: number): string {
  if (lng < -30) return lat > 12 ? 'North America' : 'South America';
  if (lat > 35 && lng < 45) return 'Europe';
  if (lng < 55 && lat <= 37) return 'Africa';
  if (lat < -10 && lng > 110) return 'Oceania';
  return 'Asia';
}

/**
 * Cities for "around the world": drawn one city at a time (not one place at a time, which let cities
 * with many places win), different continents first, then any.
 */
export function worldCities(cities: CityInfo[], exclude: string, n: number, visitLuck: number): CityInfo[] {
  const order = weightedOrder(cities.filter(c => c.city !== exclude).map(c => ({ ...c, id: c.city })),
    c => Math.sqrt(c.size) + 12 * c.live + 0.6 * Math.sqrt(c.great / 3), visitLuck);
  const picks: CityInfo[] = [], continents = new Set<string>();
  for (const c of order) {
    if (picks.length >= n) break;
    const k = continentOf(c.lat, c.lng);
    if (!continents.has(k)) { picks.push(c); continents.add(k); }
  }
  for (const c of order) if (picks.length < n && !picks.includes(c)) picks.push(c);
  return picks;
}

const SOUTH_AMERICA = /^America\/(Argentina|Sao_Paulo|Buenos_Aires|Santiago|Lima|Bogota|Caracas|Montevideo|Asuncion|La_Paz|Guayaquil|Recife|Fortaleza|Bahia|Belem|Manaus|Cuiaba|Campo_Grande|Porto_Velho|Rio_Branco|Boa_Vista|Maceio|Araguaina|Santarem|Noronha|Cayenne|Paramaribo|Guyana|Punta_Arenas)/;

/**
 * Roughly where you are, from the browser's time zone only (no location prompt, nothing sent):
 * longitude from the UTC offset, latitude from the zone's region. Good to a few thousand km, which
 * is all "your part of the world" needs. null when unknown.
 */
export function homeFromTimeZone(zone: string | undefined, offsetMinutes: number): { lat: number; lng: number } | null {
  if (!zone || !zone.includes('/')) return null;
  const lng = Math.max(-180, Math.min(180, (offsetMinutes / 60) * 15));
  const region = zone.split('/')[0];
  const lat = SOUTH_AMERICA.test(zone) ? -20
    : region === 'America' ? 38
    : region === 'Europe' ? 50
    : region === 'Africa' ? 5
    : region === 'Asia' ? 30
    : region === 'Australia' ? -30
    : region === 'Pacific' ? (offsetMinutes > 0 ? -30 : 20)
    : region === 'Atlantic' ? 40
    : region === 'Indian' ? -10
    : null;
  return lat === null ? null : { lat, lng };
}
