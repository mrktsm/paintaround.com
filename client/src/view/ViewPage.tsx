import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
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
import { canDive, leavingPlace, takeHandover } from '../explore/dive';
import { useBrushSizes } from './useBrushSizes';
import { usePanorama } from './usePanorama';
import { usePointer } from './usePointer';
import { useToolColors } from './useToolColors';
import { useTutorial } from './useTutorial';

/** A place: its photo, everyone's drawings on it, and the tools to draw with. */
function View({ panorama, at, picture }: { panorama: Panorama; at: LookingAt | null; picture?: HTMLCanvasElement }) {
  const navigate = useNavigate();
  const container = useRef<HTMLDivElement>(null);
  const [tool, setTool] = useState<Tool>('pencil');
  const [colors, setColor] = useToolColors();
  const [sizes, resize] = useBrushSizes();
  const [history, setHistory] = useState({ canUndo: false, canRedo: false });
  const readHistory = useCallback((o: DrawingOverlay) => setHistory({ canUndo: o.canUndo(), canRedo: o.canRedo() }), []);
  const { viewer, overlay, isLoaded, isReady, failed } = usePanorama(container, panorama, at, readHistory);
  const loadingPicture = useLoadingPicture(panorama, at, !!picture);
  const frame = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { if (picture) frame.current?.appendChild(picture); }, [picture]); // before the first paint
  const tutorial = useTutorial();
  const pointer = usePointer({
    container, viewer, overlay, tool,
    color: colors[tool === 'eraser' ? 'pencil' : tool],
    size: sizes[tool],
    onResize: steps => resize(tool, steps),
    canDraw: isLoaded && isReady && tutorial.state !== 'shown',
    onLookAround: tutorial.dismiss,
  });

  const [leaving, setLeaving] = useState(false);
  const close = async () => {
    // experiment: the map rises out of the place from where you're looking; the controls fade first
    const v = viewer.current;
    if (v && canDive(panorama.id)) {
      setLeaving(true);
      const [look] = await Promise.all([
        Promise.race([Promise.all([v.getCenter(), v.getZoom()]), new Promise<null>(r => setTimeout(r, 150, null))]),
        new Promise(r => setTimeout(r, 300)), // (the same pace as everything else in the handover)
      ]);
      if (look) leavingPlace(panorama.id, { u: look[0][0], v: look[0][1], zoom: look[1] });
    }
    if (overlay.current) {
      pointer.endStroke();
      showOwnDrawing(panorama, overlay.current);
      overlay.current.leaveRealtime(); // (the drawings stay up until the map replaces the place)
    }
    navigate('/', { state: { from: panorama.id } }); // the map reopens where this place is
  };

  return (
    <div className={`app${DARK_UI ? ' app--dark' : ''}${picture ? ' app--dived' : ''}${leaving ? ' app--leaving' : ''}`}>
      {/* dived in: the dive's last frame, under the viewer until the photo is up */}
      {picture && !isLoaded && <div ref={frame} className="dive-frame" />}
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
      {/* there right away, usable once the place can be drawn on */}
      <div style={{ pointerEvents: !isLoaded || !isReady || tutorial.state !== 'gone' ? 'none' : 'auto' }}>
        <UndoRedo {...history} onUndo={() => overlay.current?.undo()} onRedo={() => overlay.current?.redo()} />
        <ViewActions
          canShare={isLoaded}
          onShare={async () => !!viewer.current && share(await shareLink(viewer.current, panorama.id))}
          onDone={close}
        />
        <Toolbar tool={tool} colors={colors} onTool={setTool} onColor={setColor} />
      </div>
      {!isLoaded && !failed && !picture && <LoadingSpinner />}
    </div>
  );
}

export default function ViewPage() {
  const { place = '' } = useParams();
  const [params] = useSearchParams();
  const panorama = placeByName(place);
  const id = panorama?.id;
  const link = params.get('at');
  // dived into from the map: opens where it landed looking, its last frame showing until the photo's up
  const [dived] = useState(() => takeHandover(id));
  const at = useMemo(() => parseAt(link) ?? dived?.at ?? null, [link, dived]);
  useEffect(() => { if (id) recordVisit(id); }, [id]);
  // the address stays simple: where a shared link looks was only needed to open it
  useEffect(() => { if (id && link !== null) window.history.replaceState(window.history.state, '', placePath(id)); }, [id, link]);
  if (!panorama) return <div className="panorama-unavailable"><h1>This place isn’t in the current collection.</h1><Link to="/">Explore places to draw</Link></div>;
  return <View key={`${panorama.id} ${link}`} panorama={panorama} at={at} picture={dived?.picture} />;
}

/** Addresses from before (/view?imageId=ph-colosseum). */
export function OldViewLink() {
  const [params] = useSearchParams();
  const id = params.get('imageId') || DEFAULT_PANORAMA.id, at = params.get('at');
  return <Navigate replace to={PANORAMA_BY_ID.has(id) ? `${placePath(id)}${at ? `?at=${encodeURIComponent(at)}` : ''}` : `/${encodeURIComponent(id)}`} />;
}
