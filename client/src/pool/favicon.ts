/**
 * The tab's icon follows the place: the one you're in, or the one Explore shows first, inside the
 * white ring of the logo (like the circles on the map). Nothing to show: the logo, with a colour
 * wheel inside (/favicon.png). Only desktop browsers show it changing; phones keep the fixed icon.
 */
import { useEffect } from 'react';
import { panoramaThumbnail } from './catalog';
import { onDrawnPreviewsChange, refreshDrawnPreviews } from './drawnPreviews';

const SIZE = 64;
const STATIC = '/favicon.png?v=wheel-1'; // (as in index.html)
const made = new Map<string, Promise<string | null>>();
let wanted: string | null = null;
/** the place on show (undefined: none asked for yet) */
let place: string | null | undefined;

function link(): HTMLLinkElement {
  let l = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
  if (!l) { l = document.createElement('link'); l.rel = 'icon'; document.head.appendChild(l); }
  return l;
}

/** The photo, cropped round to fill the ring (as the logo: ring out to 0.478 of the size, photo inside 0.418). */
function draw(url: string): Promise<string | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const c = document.createElement('canvas');
        c.width = c.height = SIZE;
        const ctx = c.getContext('2d')!, mid = SIZE / 2;
        ctx.fillStyle = '#fff';
        ctx.beginPath(); ctx.arc(mid, mid, SIZE * 0.478, 0, Math.PI * 2); ctx.fill();
        ctx.save();
        ctx.beginPath(); ctx.arc(mid, mid, SIZE * 0.418, 0, Math.PI * 2); ctx.clip();
        // the middle of the photo, as big as the circle (cover)
        const d = SIZE * 0.836, s = Math.min(img.naturalWidth, img.naturalHeight);
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(img, (img.naturalWidth - s) / 2, (img.naturalHeight - s) / 2, s, s, mid - d / 2, mid - d / 2, d, d);
        ctx.restore();
        resolve(c.toDataURL('image/png'));
      } catch {
        resolve(null); // (a picture from elsewhere can't be read back: the logo then)
      }
    };
    img.onerror = () => resolve(null);
    img.src = url;
  });
}

/** Show this place in the tab's icon (null: the logo). */
export function setFaviconPlace(id: string | null): void {
  place = id;
  void refreshDrawnPreviews(); // (which places have drawings: throttled; when it answers, the icon follows)
  const url = id ? panoramaThumbnail(id) : null;
  wanted = url;
  if (!url) { link().href = STATIC; return; }
  let p = made.get(url);
  if (!p) { p = draw(url); made.set(url, p); }
  void p.then((icon) => { if (wanted === url) link().href = icon ?? STATIC; });
}

/** While mounted (and `id` set), the tab's icon shows this place. */
export function useFaviconPlace(id: string | null | undefined): void {
  useEffect(() => { if (id !== undefined) setFaviconPlace(id); }, [id]);
}

// drawings in it change (the server's preview, or yours as you leave): the icon has them too
onDrawnPreviewsChange(() => { if (place !== undefined) setFaviconPlace(place); });
