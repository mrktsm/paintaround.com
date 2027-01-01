/**
 * What's on the satellite picture (roads, names, the glow over places) and its sharpest layer: they rest while the
 * map flies. Names were placed anew on every frame, half of a flight's work in Firefox, for a few frames each.
 */
import type maplibregl from 'maplibre-gl';
import { FINE_LAYER } from './esriPreviewStyle';

type Layer = { minzoom?: number };
/** Each one's own minzoom, while they rest. */
const resting = new WeakMap<maplibregl.Map, [Layer, number | undefined][]>();

/** (As if out of their zoom range: switching their visibility had the map load all its tiles again.) */
export function showExtras(map: maplibregl.Map, on: boolean): void {
  const away = resting.get(map);
  if (on === !away) return;
  if (away) {
    for (const [layer, minzoom] of away) layer.minzoom = minzoom;
    resting.delete(map);
  } else {
    const layers = map.getLayersOrder().filter((id) => { const { type } = map.getLayer(id)!; return id === FINE_LAYER.id || !(type === 'raster' || type === 'background' || type === 'custom'); });
    resting.set(map, layers.map((id) => { const layer: Layer = map.getLayer(id)!, { minzoom } = layer; layer.minzoom = 99; return [layer, minzoom]; }));
  }
  map.triggerRepaint();
}
