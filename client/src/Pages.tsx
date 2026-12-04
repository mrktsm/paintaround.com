import { useState } from 'react'
import { Routes, Route, useLocation } from 'react-router-dom'
import ViewPage, { OldViewLink } from './view/ViewPage.tsx' // before Explore: the order of their CSS matters
import PrivacyPolicy from './legal/PrivacyPolicy.tsx'
import Terms from './legal/Terms.tsx'
import ExplorePage from './explore/ExplorePage.tsx'

const onMap = (path: string) => path === '/' || path === '/explore';

/**
 * Once opened, the map stays (hidden) while you're in a place: rebuilt on the way back, it was an
 * empty grid until its tiles came in again, and it's back where you left it.
 */
export default function Pages() {
  const showMap = onMap(useLocation().pathname);
  const [mapOpened, setMapOpened] = useState(showMap);
  if (showMap && !mapOpened) setMapOpened(true);
  return (
    <>
      {mapOpened && <div style={{ display: showMap ? 'contents' : 'none' }}><ExplorePage active={showMap} /></div>}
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
