import { useEffect, useState, useSyncExternalStore } from 'react'
import { mapKeptUnderPlace, onceMapDrawn, onMapKeptChange } from './explore/handover'
import { Routes, Route, useLocation } from 'react-router-dom'
import { later } from './later'
import 'mapillary-js/dist/mapillary.css' // the place's before the map's (which comes with it): their order matters
import './view/view.css'
import OldViewLink from './view/OldViewLink.tsx'
import PrivacyPolicy from './legal/PrivacyPolicy.tsx'
import Terms from './legal/Terms.tsx'
import { placeByName } from './pool/catalog'
import { startTelemetry } from './telemetry'

// The map and the places each need a big library the other doesn't: the one in the address comes first
// (index.html sends for it), the rest once that's up.
const ViewPage = later(() => import('./view/ViewPage.tsx'));
const ExplorePage = later(() => import('./explore/ExplorePage.tsx'));

let others: ReturnType<typeof setTimeout> | undefined;
/** (A moment later: right now the first line is drawn, or a dive begins.) */
function pageUp(): void {
  others ??= setTimeout(() => {
    startTelemetry();
    for (const page of [ViewPage, ExplorePage]) void page.load().catch(() => {}); // (asked for again when it's needed)
  }, 1000);
}
void onceMapDrawn().then(pageUp);

const onMap = (path: string) => path === '/' || path === '/explore';

/**
 * Once opened, the map stays (hidden) while you're in a place: rebuilt on the way back, it was an
 * empty grid until its tiles came in again, and it's back where you left it; and leaving a place you
 * dived into rises out of it on that map (let go on phones to save memory, there was no rise).
 * ?keepmap=0 lets it go while you're in a place, to compare memory.
 */
const KEEP_MAP = new URLSearchParams(location.search).get('keepmap') !== '0';
export default function Pages() {
  const { pathname } = useLocation();
  const onMapPage = onMap(pathname);
  const canonicalPath = onMapPage ? '/' : placeByName(pathname.slice(1)) ? pathname : null;
  useEffect(() => {
    const current = document.head.querySelector<HTMLLinkElement>('link[rel="canonical"]');
    if (!canonicalPath) {
      current?.remove();
      return;
    }
    const canonical = current ?? document.createElement('link');
    canonical.rel = 'canonical';
    canonical.href = `https://paintaround.com${canonicalPath}`;
    if (!current) document.head.append(canonical);
  }, [canonicalPath]);
  // diving into a place: the map stays on show under it until the place's photo is up
  const kept = useSyncExternalStore(onMapKeptChange, mapKeptUnderPlace);
  const showMap = onMapPage || kept;
  const [mapOpened, setMapOpened] = useState(showMap);
  if (showMap && !mapOpened) setMapOpened(true);
  if (!showMap && mapOpened && !KEEP_MAP) setMapOpened(false);
  return (
    <>
      {mapOpened && <div style={{ display: showMap ? 'contents' : 'none' }}><ExplorePage active={onMapPage} /></div>}
      <Routes>
        <Route path="/" element={null} />
        <Route path="/privacy" element={<PrivacyPolicy />} />
        <Route path="/terms" element={<Terms />} />
        <Route path="/explore" element={null} />
        <Route path="/view" element={<OldViewLink />} />
        <Route path="/:place" element={<ViewPage onUp={pageUp} />} />
      </Routes>
    </>
  )
}
