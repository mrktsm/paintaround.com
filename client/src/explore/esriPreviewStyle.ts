import type { AddLayerObject, RasterSourceSpecification, StyleSpecification } from 'maplibre-gl';
import { tilesFor, WORLD_LEVELS, type Layer } from './satellite';
import { OVERVIEW, UNDER } from './tilePlan';

export const ESRI_DATA_CREDIT = 'Esri, Vantor, Earthstar Geographics, TomTom, Garmin, FAO, NOAA, USGS, and the GIS User Community';
const vectorService = 'https://basemaps.arcgis.com/arcgis/rest/services/World_Basemap_v2/VectorTileServer';
const referenceStyle = 'https://www.arcgis.com/sharing/rest/content/items/30d6b8271e1849cd9c3042060001f425/resources/styles/root.json';

const imagery = (layer: Layer, tileSize: number, maxzoom: number): RasterSourceSpecification => ({ type: 'raster', tiles: tilesFor(layer), tileSize, maxzoom, attribution: ESRI_DATA_CREDIT });
/** The same picture four times over: the whole world, always there; coarse, a few tiles; a level coarser than the screen could show, a quarter of
 * the tiles (all there is time for in a fast flight); and the full one. What's in of the finest covers the rest. */
export const ESRI_PREVIEW_STYLE: StyleSpecification = {
  version: 8,
  name: 'Esri imagery preview',
  sources: {
    'esri-world': imagery('overview', 256, WORLD_LEVELS),
    'esri-overview': imagery('overview', 256 * 2 ** OVERVIEW, 19 - OVERVIEW),
    'esri-underlay': imagery('under', 256 * 2 ** UNDER, 19 - UNDER),
    'esri-imagery': imagery('full', 256, 19),
  },
  layers: ['esri-world', 'esri-overview', 'esri-underlay', 'esri-imagery'].map((id) => ({ id, type: 'raster', source: id, paint: { 'raster-fade-duration': 0 } })),
};

/** Twice as sharp: a tile's pixel for each of a sharp screen's. (Closer than its maxzoom there's nothing finer.) */
export const FINE_LAYER: AddLayerObject = {
  id: 'esri-fine', type: 'raster', source: imagery('fine', 128, 19), maxzoom: 17.5, paint: { 'raster-fade-duration': 0 },
};

/** Render reference text as vectors so it stays sharp on Retina screens and during zoom. */
export async function loadEsriHybridStyle(signal: AbortSignal): Promise<StyleSpecification> {
  const response = await fetch(referenceStyle, { signal });
  if (!response.ok) throw new Error(`Esri reference style: ${response.status}`);
  const reference: StyleSpecification = await response.json();
  return {
    ...ESRI_PREVIEW_STYLE,
    name: 'Esri imagery with vector labels',
    sprite: reference.sprite,
    glyphs: reference.glyphs,
    sources: {
      ...ESRI_PREVIEW_STYLE.sources,
      esri: {
        type: 'vector',
        tiles: [`${vectorService}/tile/{z}/{y}/{x}.pbf`],
        maxzoom: 14,
        attribution: ESRI_DATA_CREDIT,
      },
    },
    // (600 of its 800 layers, one for every kind of shop, are switched off; the map still worked them all out
    // again on every frame that zooms, a third of its time: Jan 2027)
    layers: [...ESRI_PREVIEW_STYLE.layers, ...reference.layers.filter((l) => l.layout?.visibility !== 'none')],
  };
}
