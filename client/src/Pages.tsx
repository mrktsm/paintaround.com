import { useEffect, useState, useSyncExternalStore } from 'react'
import { mapKeptUnderPlace, onMapKeptChange } from './explore/dive'
import { Routes, Route, useLocation } from 'react-router-dom'
import ViewPage, { OldViewLink } from './view/ViewPage.tsx' // before Explore: the order of their CSS matters
import PrivacyPolicy from './legal/PrivacyPolicy.tsx'
import Terms from './legal/Terms.tsx'
import ExplorePage from './explore/ExplorePage.tsx'
import { placeByName } from './pool/catalog'

const onMap = (path: string) => path === '/' || path === '/explore';

/**
 * Once opened, the map stays (hidden) while you're in a place: rebuilt on the way back, it was an
 * empty grid until its tiles came in again, and it's back where you left it. Not on phones and
 * tablets (a coarse pointer): there the hidden map's WebGL context and tiles, on top of the place's
 * own viewer and paint, were too much memory, and the browser reloaded the page on entering a place.
 * There it's let go once you're in, and built again on the way back. ?keepmap=1 / =0 to try either.
 */
const KEEP_MAP = (() => {
  const flag = new URLSearchParams(location.search).get('keepmap');
  if (flag !== null) return flag !== '0';
  return !matchMedia('(pointer: coarse)').matches;
})();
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
        <Route path="/:place" element={<ViewPage />} />
      </Routes>
    </>
  )
}
