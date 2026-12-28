import { addProtocol, type StyleSpecification } from 'maplibre-gl';

// Public Esri imagery and vector-reference services. These URLs do not configure
// an ArcGIS account, subscription, or usage entitlement.
const service = 'https://services.arcgisonline.com/ArcGIS/rest/services';
const imageryUrl = (z: number, y: number, x: number) => `${service}/World_Imagery/MapServer/tile/${z}/${y}/${x}`;
/** Esri's "Map data not yet available" tile: the same grey picture, byte for byte, wherever there's no imagery this close */
const PLACEHOLDER_BYTES = 2521;
interface Download { bytes: Promise<ArrayBuffer>; wanted: number; done: boolean; stop: AbortController }
const downloads = new Map<string, Download>();
function download(key: string, url: string): Download {
  const stop = new AbortController();
  const d: Download = {
    wanted: 0, done: false, stop,
    bytes: fetch(url, { signal: stop.signal }).then(r => { if (!r.ok) throw new Error(`tile ${r.status}`); return r.arrayBuffer(); }),
  };
  d.bytes.then(() => { d.done = true; }, () => { if (downloads.get(key) === d) downloads.delete(key); });
  downloads.set(key, d);
  if (downloads.size > 256) downloads.delete(downloads.keys().next().value!);
  return d;
}
/** A tile's bytes. The same one gets asked for more than once (by two layers, or by finer tiles with nothing
 * of their own): it's one download, called off only when nobody wants it any more. */
const fetchTile = (z: number, y: number, x: number, signal: AbortSignal) => new Promise<ArrayBuffer>((resolve, reject) => {
  if (signal.aborted) { reject(signal.reason); return; }
  const key = `${z}/${y}/${x}`, d = downloads.get(key) ?? download(key, imageryUrl(z, y, x));
  d.wanted++;
  const giveUp = () => {
    reject(signal.reason);
    if (--d.wanted > 0 || d.done) return;
    if (downloads.get(key) === d) downloads.delete(key);
    d.stop.abort();
  };
  signal.addEventListener('abort', giveUp, { once: true });
  d.bytes.then(resolve, reject).finally(() => signal.removeEventListener('abort', giveUp));
});
/**
 * Imagery tiles, but where Esri has nothing this close (out in the countryside, zoomed in) the nearest
 * coarser tile that does have imagery, enlarged, rather than a grey "Map data not yet available" (Dec 2026).
 */
addProtocol('esri-fill', async (params, abort) => {
  const [z, y, x] = params.url.slice('esri-fill://'.length).split('/').map(Number);
  const own = await fetchTile(z, y, x, abort.signal);
  if (own.byteLength !== PLACEHOLDER_BYTES) return { data: own };
  for (let up = 1; up <= Math.min(z, 8); up++) {
    const k = 2 ** up, py = Math.floor(y / k), px = Math.floor(x / k);
    const parent = await fetchTile(z - up, py, px, abort.signal);
    if (parent.byteLength === PLACEHOLDER_BYTES) continue;
    const img = await createImageBitmap(new Blob([parent]));
    const size = img.width / k, canvas = new OffscreenCanvas(256, 256), ctx = canvas.getContext('2d')!;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, (x - px * k) * size, (y - py * k) * size, size, size, 0, 0, 256, 256);
    img.close();
    return { data: await (await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.9 })).arrayBuffer() };
  }
  return { data: own };
});
const imageryTiles = ['esri-fill://{z}/{y}/{x}'];
export const ESRI_DATA_CREDIT = 'Esri, Vantor, Earthstar Geographics, TomTom, Garmin, FAO, NOAA, USGS, and the GIS User Community';
const vectorService = 'https://basemaps.arcgis.com/arcgis/rest/services/World_Basemap_v2/VectorTileServer';
const referenceStyle = 'https://www.arcgis.com/sharing/rest/content/items/30d6b8271e1849cd9c3042060001f425/resources/styles/root.json';

export const ESRI_PREVIEW_STYLE: StyleSpecification = {
  version: 8,
  name: 'Esri imagery preview',
  sources: {
    // Keep a few coarse tiles ready beneath the detail layer. Zooming out can
    // reveal large areas before their detailed tiles have arrived.
    'esri-overview': {
      type: 'raster',
      tiles: imageryTiles,
      tileSize: 256,
      maxzoom: 3,
    },
    // and close up a few nearer ones: rising out of a place outran the detailed tiles, and the map had
    // bare patches in it (Dec 2026)
    'esri-underlay': {
      type: 'raster',
      tiles: imageryTiles,
      tileSize: 256,
      maxzoom: 14,
    },
    'esri-imagery': {
      type: 'raster',
      tiles: imageryTiles,
      tileSize: 256,
      maxzoom: 19,
      attribution: ESRI_DATA_CREDIT,
    },
  },
  layers: [
    { id: 'esri-overview', type: 'raster', source: 'esri-overview', paint: { 'raster-fade-duration': 0 } },
    { id: 'esri-underlay', type: 'raster', source: 'esri-underlay', minzoom: 13.5, paint: { 'raster-fade-duration': 0 } },
    { id: 'esri-imagery', type: 'raster', source: 'esri-imagery', paint: { 'raster-fade-duration': 0 } },
  ],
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
    layers: [...ESRI_PREVIEW_STYLE.layers, ...reference.layers],
  };
}
