import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useFaviconPlace } from '../pool/favicon';
import { useLocation, useNavigate } from 'react-router-dom';
import type maplibregl from 'maplibre-gl';
import { loadActivity } from '../pool/activity';
import { MAP_LOCATIONS, PANORAMA_BY_ID, placePath } from '../pool/catalog';
import { onDrawnPreviewsChange, refreshDrawnPreviews } from '../pool/drawnPreviews';
import { aimed, prefetchPanorama } from '../pool/panoramaImages';
import { readVisited } from '../pool/visited';
import { DARK_UI } from '../theme';
import { aimAt, startDive, type Dive, type DivePlace } from './dive';
import { canDive, leavingPlace, onLeavePlace, placeArrived } from './handover';
import MapControls from './MapControls';
import { IS_SATELLITE } from './mapStyles';
import type { Detent } from './MobileSheet';
import PhonePanel from './PhonePanel';
import { refreshPinPhotos } from './PhotoPins';
import { loadToCity } from './cityFlight';
import { CITIES, cityView, placesByActivity, placesById, startCity } from './places';
import SidePanel from './SidePanel';
import { useExploreMap } from './useExploreMap';
import { useIsPhone } from './useIsPhone';
import { useSearch } from './useSearch';
import './explore.css';

/** The place you came back from, else a city drawn for this visit (people drawing there, near you; see startCity). */
function firstCity(from: string | undefined): string {
  if (from) return MAP_LOCATIONS.find(l => l.id === from)?.city || CITIES[0];
  return startCity();
}

/** What a dive needs to know about a place. */
function divePlace(id: string): DivePlace | null {
  const place = PANORAMA_BY_ID.get(id), at = MAP_LOCATIONS.find(l => l.id === id);
  return place && at ? { id, lng: at.lng, lat: at.lat, imageUrl: place.imageUrl, previewUrl: place.previewUrl, thumbnailView: place.thumbnailView } : null;
}

/** Places with drawings show them in their photos: ask which ones now (and on coming back), then every 30 s. */
function useDrawnPreviews(active: boolean): void {
  const [, setRevision] = useState(0);
  useEffect(() => {
    const off = onDrawnPreviewsChange(() => {
      setRevision(r => r + 1);
      refreshPinPhotos();
    });
    if (!active) return off;
    void refreshDrawnPreviews(true);
    const timer = setInterval(() => { if (!document.hidden) void refreshDrawnPreviews(); }, 30_000);
    return () => { off(); clearInterval(timer); };
  }, [active]);
}

/**
 * The home page: a full-screen map with every place on it, and a panel to browse and search them.
 * `active`: false while it waits hidden behind a place.
 */
export default function ExplorePage({ active = true }: { active?: boolean }) {
  const navigate = useNavigate();
  const phone = useIsPhone();
  const root = useRef<HTMLDivElement>(null);
  const mapArea = useRef<HTMLElement>(null);
  const mapEl = useRef<HTMLDivElement>(null);
  const side = useRef<HTMLDivElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const panelBody = useRef<HTMLDivElement>(null);
  /** The place you came back from. */
  const { from = leavingPlace() } = (useLocation().state ?? {}) as { from?: string };
  const [city, setCity] = useState(() => firstCity(from));
  /** Still the city picked for you on arrival: nothing moved or picked yet (coming back: the place you left). */
  const arriving = useRef(!from);
  // what this browser remembered may be old: once the server says where people draw now, go there
  // (unless you've started looking around)
  useEffect(() => {
    void loadActivity().then(() => {
      if (!arriving.current) return;
      setCity(startCity());
    });
  }, []);
  const [panelOpen, setPanelOpen] = useState(true);
  const [detent, setDetent] = useState<Detent>('half');
  const sheet = useRef({ height: 0, dragging: false });
  // straight to the page, not through a render: the controls above the sheet move in the same frame
  const placeControls = useCallback(() => {
    mapArea.current?.style.setProperty('--sheet-h', `${sheet.current.height}px`);
    mapArea.current?.classList.toggle('is-dragging', sheet.current.dragging);
  }, []);
  const onVisibleHeight = useCallback((height: number, dragging: boolean) => {
    sheet.current = { height, dragging };
    placeControls();
  }, [placeControls]);
  useLayoutEffect(placeControls, [placeControls, phone]); // the sheet is there before the map is
  const [visited, setVisited] = useState(() => placesById(readVisited()));
  const [wasActive, setWasActive] = useState(active);
  if (active !== wasActive) { // back from a place: you've just been to one
    setWasActive(active);
    if (active) setVisited(placesById(readVisited()));
  }
  const search = useSearch();
  useDrawnPreviews(active);

  // experiment: opening a place dives into it from the map (and leaving rises back out)
  const mapRef = useRef<maplibregl.Map | null>(null);
  const dive = useRef<Dive | null>(null);
  /** the map's own things (panel, controls, pins) go with the map: while it's the 3D street, hidden */
  const onStreet = useCallback((street: boolean) => root.current?.classList.toggle('ex--dive-street', street), []);
  const open = useCallback(({ id }: { id: string }) => {
    prefetchPanorama(id);
    const m = mapRef.current, place = divePlace(id);
    if (!m || !place || !canDive(id) || dive.current) { navigate(placePath(id)); return; }
    const d = startDive(m, place);
    dive.current = d;
    root.current?.classList.add('ex--diving'); // nothing on the map is clickable meanwhile
    setDetent('collapsed'); // on a phone the sheet folds down out of the way, as if you'd swiped it
    let opened = false;
    const openPlace = () => { if (!opened) { opened = true; navigate(placePath(id)); } };
    void d.dive(() => onStreet(true), openPlace).then(ok => {
      if (!ok) { d.remove(); dive.current = null; root.current?.classList.remove('ex--diving'); onStreet(false); } // couldn't: opens as usual
      openPlace();
    });
  }, [navigate, onStreet]);

  useEffect(() => {
    if (!active) return;
    aimed.at = (id) => { const m = mapRef.current, place = divePlace(id); if (m && place && !dive.current) aimAt(m, place); };
    return () => { aimed.at = undefined; };
  }, [active]);

  // the panel's list fades out and the new one in right away; photos fill in as they load
  const swap = useRef<ReturnType<typeof setTimeout>>(undefined);
  const followCity = (next: string): boolean => {
    arriving.current = false;
    if ((scroll.current?.scrollTop ?? 0) > 40) return false; // reading further down: not under you
    const body = panelBody.current;
    if (!body || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      setCity(next);
      return true;
    }
    body.classList.add('is-swapping');
    clearTimeout(swap.current);
    swap.current = setTimeout(() => {
      setCity(next);
      requestAnimationFrame(() => requestAnimationFrame(() => body.classList.remove('is-swapping')));
    }, 160);
    return true;
  };
  const pickCity = (next: string) => {
    arriving.current = false;
    clearTimeout(swap.current);
    panelBody.current?.classList.remove('is-swapping');
    setCity(next);
  };

  const offset = (): [number, number] => phone
    ? [0, -Math.min(sheet.current.height, window.innerHeight * 0.6) / 2]
    : [(side.current?.getBoundingClientRect().right ?? 0) / 2, 0];
  // the map on the way to a city starts loading when you point at it in the menu (and don't just pass over it)
  const aim = useRef<ReturnType<typeof setTimeout>>(undefined);
  const aimAtCity = (next: string) => {
    clearTimeout(aim.current);
    aim.current = setTimeout(() => {
      const view = cityView(next);
      if (map.current && view && next !== city) loadToCity(map.current, view, offset());
    }, 80);
  };

  const compass = useRef<((bearing: number) => void) | null>(null);
  const map = useExploreMap(mapEl, {
    city,
    from,
    active,
    onOpen: open,
    onCity: followCity,
    onUserMove: () => { arriving.current = false; },
    holdCamera: () => dive.current !== null,
    onRotate: (bearing) => compass.current?.(bearing),
    arriving: () => arriving.current,
    offset,
  });

  useEffect(() => { mapRef.current = map.current; });
  // back from a place you dived into: rise out of it, then the map is yours again
  const rising = useRef(false);
  const rise = useCallback(() => {
    const d = dive.current;
    if (!d || rising.current) return;
    rising.current = true;
    // the map's things come back once it's the map again
    void d.rise(() => onStreet(false)).then(() => {
      d.remove();
      dive.current = null;
      rising.current = false;
      root.current?.classList.remove('ex--diving');
      onStreet(false);
    });
  }, [onStreet]);
  // the place asks as you leave it: rising starts at once, under its controls
  useEffect(() => onLeavePlace(rise), [rise]);
  // back on the map (left some other way, the browser's back: it rises now)
  useLayoutEffect(() => {
    if (!active) return;
    placeArrived(); // (the map is the page now)
    rise();
  }, [active, rise]);

  // the first place you'd open loads ahead of time
  const heroId = placesByActivity(city)[0]?.id;
  useFaviconPlace(active ? heroId ?? null : undefined); // the tab's icon: the place shown first (in a place: that one's)
  useEffect(() => {
    if (!heroId || !panelOpen || !active) return;
    const m = mapRef.current, go = () => prefetchPanorama(heroId);
    // (not while the map flies to its city: it needs the line)
    const timer = setTimeout(() => { if (m?.isMoving()) m.once('moveend', go); else go(); }, 600);
    return () => { clearTimeout(timer); m?.off('moveend', go); };
  }, [heroId, panelOpen, active]);

  const shared = { city, visited, search, scroll, onCity: pickCity, onOpen: open };
  return (
    <div
      ref={root}
      className={`ex ${IS_SATELLITE ? 'ex--satellite' : ''} ${DARK_UI ? 'ex--dark' : ''} ${panelOpen ? '' : 'is-panel-closed'} ${phone ? `ex--phone ex--sheet-${detent}` : ''}`}
    >
      {phone
        ? <PhonePanel {...shared} detent={detent} onDetent={setDetent} onVisibleHeight={onVisibleHeight} />
        : <SidePanel {...shared} onAimCity={aimAtCity} open={panelOpen} root={root} side={side} body={panelBody} onToggle={setPanelOpen} />}
      <main ref={mapArea} className="ex-map">
        <div ref={mapEl} className="ex-map__canvas" />
        <MapControls map={map} compass={compass} />
      </main>
    </div>
  );
}
