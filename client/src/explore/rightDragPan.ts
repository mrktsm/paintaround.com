import type { Map } from 'maplibre-gl';

/**
 * On a desktop, dragging with the right (or middle) button pans the map as the left button does: in a
 * place it's how you look around, so the map does the same (maplibre would rotate it). Ctrl + drag
 * and the compass still turn it. Ends with the same glide as a left-button drag.
 */
export function rightDragPan(map: Map): () => void {
  const el = map.getCanvasContainer();
  let last: { x: number; y: number; t: number } | null = null;
  let vx = 0, vy = 0;
  const move = (e: MouseEvent) => {
    if (!last) return;
    const t = performance.now(), dx = e.clientX - last.x, dy = e.clientY - last.y, dt = Math.max(1, t - last.t);
    vx = 0.6 * (dx / dt) + 0.4 * vx; vy = 0.6 * (dy / dt) + 0.4 * vy;
    map.panBy([-dx, -dy], { animate: false }, { originalEvent: e });
    last = { x: e.clientX, y: e.clientY, t };
  };
  const up = (e: MouseEvent) => {
    if (!last || (e.button !== 1 && e.button !== 2)) return;
    const still = performance.now() - last.t > 60;
    last = null;
    window.removeEventListener('mousemove', move, true);
    window.removeEventListener('mouseup', up, true);
    if (still || Math.hypot(vx, vy) < 0.1) return;
    // glide on, slowing down (px/ms * a tenth of a second, as far as a left-button drag glides)
    map.panBy([-vx * 100, -vy * 100], { duration: 500, easing: (k) => 1 - (1 - k) ** 3 }, { originalEvent: e });
  };
  const down = (e: MouseEvent) => {
    if ((e.button !== 1 && e.button !== 2) || e.ctrlKey) return;
    e.stopPropagation(); // not maplibre's rotate
    e.preventDefault();
    map.stop();
    last = { x: e.clientX, y: e.clientY, t: performance.now() }; vx = vy = 0;
    window.addEventListener('mousemove', move, true);
    window.addEventListener('mouseup', up, true);
  };
  const noMenu = (e: MouseEvent) => e.preventDefault();
  el.addEventListener('mousedown', down, true);
  el.addEventListener('contextmenu', noMenu, true);
  return () => {
    el.removeEventListener('mousedown', down, true);
    el.removeEventListener('contextmenu', noMenu, true);
    window.removeEventListener('mousemove', move, true);
    window.removeEventListener('mouseup', up, true);
  };
}
