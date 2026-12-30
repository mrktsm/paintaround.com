import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useFaviconPlace } from '../pool/favicon';
import { Link, Navigate, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import 'mapillary-js/dist/mapillary.css';
import './view.css';
import { parseAt, type LookingAt } from '../../../shared/shareView';
import type { DrawingOverlay } from '../drawing/DrawingOverlay';
import { DEFAULT_PANORAMA, PANORAMA_BY_ID, placeByName, placePath, type Panorama } from '../pool/catalog';
import { showOwnDrawing } from '../pool/localPreview';
import { recordVisit } from '../pool/visited';
import { DARK_UI } from '../theme';
import { LoadingSpinner, PhotoCredit, Tutorial, UndoRedo, ViewActions } from './controls';
import { share, shareLink } from './share';
import Toolbar from './Toolbar';
import type { Tool } from './tools';
import { useLoadingPicture } from './useLoadingPicture';
import { canDive, getMapReady, leavePlace, lookedAt, onceMapDrawn, placeArrived, takeHandover } from '../explore/dive';
import { useBrushSizes } from './useBrushSizes';
import { usePanorama } from './usePanorama';
import { usePointer } from './usePointer';
import { useToolColors } from './useToolColors';
import { useTutorial } from './useTutorial';

/** leaving a place you dived into: the page turns into the map this far into the rise, ms */
const LEAVE_MS = 650;
/** ... and it waits this long at most for a map that's only being made now (you came by a link), ms */
const MAP_WAIT_MS = 1500;

/** A place: its photo, everyone's drawings on it, and the tools to draw with. */
function View({ panorama, at, landed }: { panorama: Panorama; at: LookingAt | null; landed?: Promise<void> }) {
  const navigate = useNavigate();
  const container = useRef<HTMLDivElement>(null);
  const [tool, setTool] = useState<Tool>('pencil');
  const [colors, setColor] = useToolColors();
  const [sizes, resize] = useBrushSizes();
  const [history, setHistory] = useState({ canUndo: false, canRedo: false });
  const readHistory = useCallback((o: DrawingOverlay) => setHistory({ canUndo: o.canUndo(), canRedo: o.canRedo() }), []);
  const { viewer, overlay, isLoaded, failed } = usePanorama(container, panorama, at, readHistory, landed);
  // dived in: the dive shows through (still landing) until the photo is up over it
  const loadingPicture = useLoadingPicture(panorama, at, !!landed);
  /** On the way out. */
  const gone = useRef(false);
  // (not if you've left by then: that hid the map as it rose, and the page went dark)
  useEffect(() => { if (landed && (isLoaded || failed) && !gone.current) placeArrived(); }, [landed, isLoaded, failed]);
  const tutorial = useTutorial();
  const pointer = usePointer({
    container, viewer, overlay, tool,
    color: colors[tool === 'eraser' ? 'pencil' : tool],
    size: sizes[tool],
    onResize: steps => resize(tool, steps),
    canDraw: isLoaded && tutorial.state !== 'shown',
    onLookAround: tutorial.dismiss,
  });

  const [leaving, setLeaving] = useState(false);
  // left with the browser's back: the map rises from where you were looking all the same
  useLayoutEffect(() => () => { if (!gone.current) lookedAt(panorama.id, overlay.current?.lookingAt() ?? null); }, [panorama.id, overlay]);
  const close = async () => {
    if (gone.current) return;
    gone.current = true;
    if (overlay.current) {
      pointer.endStroke();
      showOwnDrawing(panorama, overlay.current);
      overlay.current.leaveRealtime(); // (the drawings stay up until the map replaces the place)
    }
    // experiment: the map rises out of the place from where you're looking, at once, the controls
    // still on show for a moment as it lifts off (the way they came in as it landed)
    if (canDive(panorama.id)) {
      leavePlace(panorama.id, overlay.current?.lookingAt() ?? null);
      // the map is drawn under it first, then the photo steps aside for it
      if (!landed) await Promise.race([onceMapDrawn(), new Promise(r => setTimeout(r, MAP_WAIT_MS))]);
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      setLeaving(true);
      await new Promise(r => setTimeout(r, LEAVE_MS));
    }
    navigate('/', { state: { from: panorama.id } }); // the map reopens where this place is
  };

  return (
    <div className={`app${DARK_UI ? ' app--dark' : ''}${landed ? ' app--dived' : ''}${leaving ? ' app--leaving' : ''}`}>
      <div
        ref={container}
        className={`viewer-container drawing-active ${isLoaded ? 'loaded' : ''}`}
        style={{
          backgroundImage: loadingPicture,
          backgroundSize: 'cover',
          backgroundPosition: 'center',
        }}
        onPointerDownCapture={pointer.down}
        onPointerMoveCapture={pointer.move}
        onPointerUpCapture={pointer.up}
        onPointerCancelCapture={pointer.cancel}
        onPointerLeave={pointer.leave}
      />
      <PhotoCredit panorama={panorama} />
      {failed && (
        <div className="panorama-error" role="alert">
          <p>This panorama could not be loaded. Try again or choose another place.</p>
          <button onClick={() => window.location.reload()}>Try again</button>
          <Link to="/">Choose a place</Link>
        </div>
      )}
      {/* looking around works as soon as the photo is up, before the drawings are */}
      {tutorial.state !== 'gone' && isLoaded && <Tutorial fading={tutorial.state === 'fading'} />}
      {/* there right away, usable once the photo is up */}
      <div className="app__controls" style={{ pointerEvents: !isLoaded || tutorial.state !== 'gone' ? 'none' : 'auto' }}>
        <UndoRedo {...history} onUndo={() => overlay.current?.undo()} onRedo={() => overlay.current?.redo()} />
        <ViewActions
          canShare={isLoaded}
          onShare={async () => !!viewer.current && share(await shareLink(viewer.current, panorama.id))}
          onDone={close}
          onNearDone={() => { if (!landed && canDive(panorama.id)) getMapReady(panorama.id); }}
        />
        <Toolbar tool={tool} colors={colors} onTool={setTool} onColor={setColor} />
      </div>
      {!isLoaded && !failed && !landed && <LoadingSpinner />}
    </div>
  );
}

export default function ViewPage() {
  const { place = '' } = useParams();
  const [params] = useSearchParams();
  const panorama = placeByName(place);
  const id = panorama?.id;
  const link = params.get('at');
  // dived into from the map: opens where it'll land looking, the dive showing through until its photo's up
  const [dived] = useState(() => takeHandover(id));
  const at = useMemo(() => parseAt(link) ?? dived?.at ?? null, [link, dived]);
  useEffect(() => { if (id) recordVisit(id); }, [id]);
  useFaviconPlace(id ?? null); // the tab's icon: this place
  // the address stays simple: where a shared link looks was only needed to open it
  useEffect(() => { if (id && link !== null) window.history.replaceState(window.history.state, '', placePath(id)); }, [id, link]);
  if (!panorama) return <div className="panorama-unavailable"><h1>This place isn’t in the current collection.</h1><Link to="/">Explore places to draw</Link></div>;
  return <View key={`${panorama.id} ${link}`} panorama={panorama} at={at} landed={dived?.landed} />;
}

/** Addresses from before (/view?imageId=ph-colosseum). */
export function OldViewLink() {
  const [params] = useSearchParams();
  const id = params.get('imageId') || DEFAULT_PANORAMA.id, at = params.get('at');
  return <Navigate replace to={PANORAMA_BY_ID.has(id) ? `${placePath(id)}${at ? `?at=${encodeURIComponent(at)}` : ''}` : `/${encodeURIComponent(id)}`} />;
}
