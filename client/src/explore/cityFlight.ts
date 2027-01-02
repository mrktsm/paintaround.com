/** Flying the map to another city: what loads ahead of it, and off it goes. */
import type { Map, PointLike } from 'maplibre-gl';
import { glide, STAY_MS } from './divePath';
import { showExtras } from './mapExtras';
import { flightOver, loadAhead } from './satellite';
import { smoothPath, tilesAlong, type Look } from './tilePlan';

export interface CityView { center: [number, number]; zoom: number }
/** How long it takes for each step of the way (smoothPath's length), and at least and at most, ms. */
const PACE_MS = 300, LEAST_MS = 1200, MOST_MS = 2400;

/** How long the flight takes, and what the map shows on the way, as its flyTo will fly it (`offset`: where the middle of
 * the visible part is). */
function flightTo(map: Map, { center: [lng, lat], zoom }: CityView, offset: [number, number]): { ms: number; looks: { at: number; look: Look }[] } {
  const { clientWidth: w, clientHeight: h } = map.getContainer(), start = map.getZoom(), bearing = map.getBearing();
  // in px of the whole world as big as it is now
  const world = 512 * 2 ** start;
  const px = (lo: number, la: number): [number, number] => { const s = Math.sin(la * Math.PI / 180); return [(lo + 180) / 360 * world, (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * world]; };
  const middle = map.unproject([w / 2 + offset[0], h / 2 + offset[1]]), a = px(middle.lng, middle.lat), b = px(lng + 360 * Math.round((middle.lng - lng) / 360), lat);
  const u = Math.hypot(b[0] - a[0], b[1] - a[1]), w0 = Math.max(w, h), path = smoothPath(w0, w0 / 2 ** (zoom - start), u);
  const ms = Math.min(MOST_MS, Math.max(LEAST_MS, path.length * PACE_MS));
  const looks: { at: number; look: Look }[] = [];
  for (let at = 0; at < ms + 50; at += 50) {
    const [along, inView] = path.at(glide(Math.min(1, at / ms)) * path.length), zoomed = w0 / inView, f = u ? along / u : 0;
    const r = bearing * Math.PI / 180, ox = (offset[0] * Math.cos(r) - offset[1] * Math.sin(r)) / zoomed, oy = (offset[0] * Math.sin(r) + offset[1] * Math.cos(r)) / zoomed;
    const x = (a[0] + (b[0] - a[0]) * f - ox) / world, y = (a[1] + (b[1] - a[1]) * f - oy) / world;
    const la = Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180 / Math.PI;
    looks.push({ at, look: { lng: x * 360 - 180, lat: la, bearing, metres: h / (world * zoomed) * 40_075_017 * Math.cos(la * Math.PI / 180) } });
  }
  looks.push({ at: ms + STAY_MS, look: looks.at(-1)!.look });
  return { ms, looks };
}

/** Load the map on the way there (how long that will take, ms). `guess`: you're only pointing at it. */
export function loadToCity(map: Map, view: CityView, offset: [number, number], guess = true): number {
  const { clientWidth: w, clientHeight: h } = map.getContainer(), { ms, looks } = flightTo(map, view, offset);
  if (map.getPitch() < 1) loadAhead(tilesAlong(looks, { w, h }), { guess }); // (tilted, it sees more than this thinks)
  return ms;
}

/** The roads and names go as it gets going, and are back as it slows down, ms. */
const GONE_MS = 150, BACK_MS = 450;

export function flyToCity(map: Map, view: CityView, offset: [number, number]): void {
  map.stop(); // (the flight before this one is over)
  const ms = loadToCity(map, view, offset, false), timers = [setTimeout(showExtras, GONE_MS, map, false), setTimeout(showExtras, ms - BACK_MS, map, true)];
  map.flyTo({ ...view, offset: offset as PointLike, duration: ms, easing: glide, essential: true });
  // (there, or you took over)
  map.once('moveend', () => { timers.forEach(clearTimeout); showExtras(map, true); flightOver(); });
}
