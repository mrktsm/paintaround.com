/** The places as Explore shows them: on the map, in the panel and in search. */
import { greatness, lastDrawn, liveliness, pull } from '../pool/activity';
import { drawingsVersion } from '../pool/drawnPreviews';
import { readVisitTimes } from '../pool/visited';
import { cityOrder, cityShares, continentOf, homeFromTimeZone, weightedOrder, worldCities, type CityInfo, type Signals } from './discovery';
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

/** This visit's luck: which city and place Explore opens on, and the order of the lists (the same all visit). */
const VISIT_LUCK = Math.random();

/** Roughly where you are, from the time zone (see homeFromTimeZone). */
const HOME = (() => {
  try {
    return homeFromTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone, -new Date().getTimezoneOffset());
  } catch {
    return null;
  }
})();

const ADDED = new Map(PANORAMAS.map(p => [p.id, p.addedAt]));

/** What's known about a place right now (see discovery.ts). */
function signalsAt(now: number, visits: Map<string, number>) {
  return (l: { id: string }): Signals => {
    const at = visits.get(l.id), added = ADDED.get(l.id);
    return {
      live: liveliness(l.id, now),
      great: greatness(l.id, now),
      sinceVisit: at === undefined ? Infinity : Math.max(0, now - at),
      age: added ? Math.max(0, now - added) : Infinity,
      drawn: lastDrawn(l.id) > 0 || drawingsVersion(l.id) !== undefined,
    };
  };
}

/** A city's places in the order Explore shows them: the draw's winner, then two kept for discovery (see cityOrder). */
export function placesByActivity(city: string): MapLocation[] {
  return cityOrder(placesIn(city), signalsAt(Date.now(), readVisitTimes()), VISIT_LUCK);
}

/** Every city with what pulls to it now. */
function cityInfos(): CityInfo[] {
  const now = Date.now();
  return CITIES.map(city => {
    const ls = placesIn(city);
    return {
      city, lat: ls[0].lat, lng: ls[0].lng, size: ls.length,
      live: Math.max(...ls.map(l => liveliness(l.id, now))),
      great: Math.max(...ls.map(l => greatness(l.id, now))),
    };
  });
}

/**
 * The city Explore opens on: a weighted draw, fixed for this visit (see cityShares): people drawing
 * there now pull hardest, then nearness to you; every city has a chance. (It used to be the single
 * liveliest city, so once anyone drew, everyone opened in the same place: Dec 2026.)
 */
export function startCity(): string {
  const shares = cityShares(cityInfos(), HOME);
  const order = weightedOrder(CITIES.map(c => ({ id: c })), c => shares.get(c.id)!, VISIT_LUCK);
  return order[0]?.id ?? CITIES[0];
}

/**
 * Where the map opens on a city: on one of its three places that pull most (great drawings, people
 * drawing lately), likelier the more it pulls, so not everyone lands in the same spot; close enough to
 * see the photos. Nothing pulls there: the middle of its places.
 */
export function startView(city: string): { center: [number, number]; zoom: number } | null {
  const now = Date.now();
  const top = placesByActivity(city).slice(0, 3).map(l => ({ l, w: pull(l.id, now) })).filter(t => t.w > 0);
  let pick = VISIT_LUCK * top.reduce((sum, t) => sum + t.w, 0);
  const chosen = top.find(t => (pick -= t.w) < 0)?.l ?? top[0]?.l;
  if (chosen) return { center: [chosen.lng, chosen.lat], zoom: 13.5 };
  return cityView(city);
}

/** How the map shows a city you pick. */
export function cityView(city: string): { center: [number, number]; zoom: number } | null {
  const center = middleOf(placesIn(city));
  return center && { center, zoom: 12.5 };
}

/**
 * The place with most of the others close by. (Not the average of where they are: a city's places can be
 * 30 km apart, and a third of the cities opened on an empty bit of map between them. Dec 2026.)
 */
export function middleOf(places: MapLocation[]): [number, number] | null {
  const near = (a: MapLocation, b: MapLocation) => Math.min(0.1, Math.hypot(a.lat - b.lat, (a.lng - b.lng) * Math.cos(a.lat * Math.PI / 180)));
  let middle: MapLocation | null = null, least = Infinity;
  for (const l of places) {
    const sum = places.reduce((s, o) => s + near(l, o), 0);
    if (sum < least) { least = sum; middle = l; }
  }
  return middle && [middle.lng, middle.lat];
}

/** Four other cities' places, one each: cities drawn first (different continents first), then each one's first place. */
export function aroundTheWorld(city: string): MapLocation[] {
  return worldCities(cityInfos(), city, 4, VISIT_LUCK).flatMap(c => placesByActivity(c.city)[0] ?? []);
}

/** Your continent (from the time zone), or null. */
export const homeContinent = HOME && continentOf(HOME.lat, HOME.lng);

/** City picker options: name + country line, grouped by continent (bigger continents first). */
export const CITY_OPTIONS: CityOption[] = (() => {
  const opts = CITIES.map(city => {
    const first = MAP_LOCATIONS.find(l => l.city === city)!;
    const [name, ...rest] = city.split(',');
    return { city, name: name.trim(), sub: rest.join(',').trim(), continent: continentOf(first.lat, first.lng) };
  });
  const size = new Map<string, number>();
  for (const o of opts) size.set(o.continent, (size.get(o.continent) ?? 0) + 1);
  // your continent first, then the bigger ones
  const rank = (c: string) => (c === homeContinent ? 1e9 : size.get(c)!);
  return opts.sort((a, b) => (rank(b.continent) - rank(a.continent)) || a.continent.localeCompare(b.continent) || a.name.localeCompare(b.name));
})();
