/** The places as Explore shows them: on the map, in the panel and in search. */
import { greatness, liveliness, pull } from '../pool/activity';
import { readVisited } from '../pool/visited';
import { MAP_LOCATIONS, PANORAMAS, type MapLocation } from '../pool/catalog';
import type { CityOption } from './CityMenu';

export type Place = Pick<MapLocation, 'id' | 'title' | 'city' | 'area' | 'previewUrl'>;

/** Every place, also the ones whose position isn't known. */
const PLACES: Place[] = PANORAMAS.map(p => ({
  id: p.id,
  title: p.title,
  city: MAP_LOCATIONS.find(l => l.id === p.id)?.city || (p.location === 'Location not recorded' ? p.category : p.location.replace(/^Near /, '')),
  area: p.category,
  previewUrl: p.thumbnailUrl || p.previewUrl,
}));
const BY_ID = new Map(PLACES.map(p => [p.id, p]));

/** The places with these ids (unknown ones left out). */
export const placesById = (ids: string[]): Place[] => ids.flatMap(id => BY_ID.get(id) ?? []);

/** Places whose title, city or area contain every word. */
export function searchPlaces(term: string): Place[] {
  if (!term) return [];
  const words = term.split(/\s+/);
  return PLACES.filter(p => {
    const text = `${p.title} ${p.city} ${p.area}`.toLocaleLowerCase();
    return words.every(word => text.includes(word));
  });
}

/** Cities, the ones with the most places first. */
export const CITIES = (() => {
  const counts = new Map<string, number>();
  for (const l of MAP_LOCATIONS) counts.set(l.city, (counts.get(l.city) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([c]) => c);
})();

/** A city's places, the best first. */
export const placesIn = (city: string): MapLocation[] => MAP_LOCATIONS.filter(l => l.city === city).sort((a, b) => a.tier - b.tier);

/** This visit's luck: which of the top places the map opens on, and the order of the lists (the same all visit). */
const VISIT_LUCK = Math.random();

/** A number in (0, 1) for this place this visit (the same all visit, different the next). */
function luck(id: string): number {
  let h = Math.floor(VISIT_LUCK * 2 ** 31) ^ 0x9e3779b9;
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 0x5bd1e995) ^ (h >>> 13);
  return ((h >>> 0) + 1) / (2 ** 32 + 2);
}

/**
 * How likely a place is to come first. People drawing there right now pull hard (you'd meet them),
 * great drawings some, with less and less for more; every place has a fair chance, a little more
 * the ones you haven't opened yet. (Sorted outright, the same few always led and the rest were
 * never seen: Dec 2026.)
 */
function weight(l: MapLocation, now: number, visited: Set<string>): number {
  return 0.5 * (l.tier === 1 ? 1.3 : l.tier === 2 ? 1 : 0.8)
    + 8 * liveliness(l.id, now)
    + 0.8 * Math.sqrt(greatness(l.id, now) / 3)
    + (visited.has(l.id) ? 0 : 0.25);
}

/** Places in a weighted random order, drawn once per visit (Efraimidis & Spirakis: log(luck) / weight, highest first). */
function drawOrder(ls: MapLocation[]): MapLocation[] {
  const now = Date.now(), visited = new Set(readVisited());
  const key = new Map(ls.map(l => [l.id, Math.log(luck(l.id)) / weight(l, now, visited)]));
  return [...ls].sort((a, b) => key.get(b.id)! - key.get(a.id)!);
}

/** A city's places in the order Explore shows them (see weight). */
export function placesByActivity(city: string): MapLocation[] {
  return drawOrder(placesIn(city));
}

/** The city that pulls most (great drawings, people drawing lately; fresher counts more), or null. */
export function livelyCity(): string | null {
  const score = new Map<string, number>();
  const now = Date.now();
  for (const l of MAP_LOCATIONS) {
    const w = pull(l.id, now);
    if (w > 0) score.set(l.city, (score.get(l.city) ?? 0) + w);
  }
  let best: string | null = null, top = 0;
  for (const [city, s] of score) if (s > top) { top = s; best = city; }
  return best;
}

/**
 * Where the map opens on a city: on one of its three places that pull most (great drawings, people
 * drawing lately), likelier the more it pulls, so not everyone lands in the same spot; close enough to
 * see the photos. Nothing pulls there: its middle.
 */
export function startView(city: string): { center: [number, number]; zoom: number } | null {
  const now = Date.now();
  const top = placesByActivity(city).slice(0, 3).map(l => ({ l, w: pull(l.id, now) })).filter(t => t.w > 0);
  let pick = VISIT_LUCK * top.reduce((sum, t) => sum + t.w, 0);
  const chosen = top.find(t => (pick -= t.w) < 0)?.l ?? top[0]?.l;
  if (chosen) return { center: [chosen.lng, chosen.lat], zoom: 13.5 };
  const middle = middleOf(placesIn(city));
  return middle && { center: middle, zoom: 12.5 };
}

/** The middle of these places. */
export function middleOf(places: MapLocation[]): [number, number] | null {
  if (!places.length) return null;
  return [places.reduce((sum, l) => sum + l.lng, 0) / places.length, places.reduce((sum, l) => sum + l.lat, 0) / places.length];
}

/** A few other cities' places: great drawings and people drawing lately first, then one of the best of each. */
export function aroundTheWorld(city: string): MapLocation[] {
  // one place from each of four other cities, all drawn the same way
  const picks: MapLocation[] = [];
  for (const l of drawOrder(MAP_LOCATIONS.filter(l => l.city !== city))) {
    if (picks.length >= 4) break;
    if (!picks.some(p => p.city === l.city)) picks.push(l);
  }
  return picks;
}

/** Continent from coordinates (city names don't always include a country). */
function continentOf(lat: number, lng: number): string {
  if (lng < -30) return lat > 12 ? 'North America' : 'South America';
  if (lat > 35 && lng < 45) return 'Europe';
  if (lng < 55 && lat <= 37) return 'Africa';
  if (lat < -10 && lng > 110) return 'Oceania';
  return 'Asia';
}
/** City picker options: name + country line, grouped by continent (bigger continents first). */
export const CITY_OPTIONS: CityOption[] = (() => {
  const opts = CITIES.map(city => {
    const first = MAP_LOCATIONS.find(l => l.city === city)!;
    const [name, ...rest] = city.split(',');
    return { city, name: name.trim(), sub: rest.join(',').trim(), continent: continentOf(first.lat, first.lng) };
  });
  const size = new Map<string, number>();
  for (const o of opts) size.set(o.continent, (size.get(o.continent) ?? 0) + 1);
  return opts.sort((a, b) => (size.get(b.continent)! - size.get(a.continent)!) || a.continent.localeCompare(b.continent) || a.name.localeCompare(b.name));
})();
