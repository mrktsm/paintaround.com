/**
 * Where people have drawn lately: when each place was last drawn in (GET /api/activity), plus your
 * own drawings from this browser. Explore opens on a city with recent drawings and shows the
 * freshest places first. The last answer is kept in this browser, so the next visit can open in the
 * right place before the server has answered.
 */
import { useSyncExternalStore } from 'react';

const KEY = 'paintaround:activity';
/** A place's pull halves every this long since it was last drawn in. */
const HALF_LIFE_MS = 12 * 3600_000;

let drawnAt = new Map<string, number>(read());
let revision = 0;
const listeners = new Set<() => void>();
let loading: Promise<void> | null = null;

function read(): [string, number][] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(KEY) ?? '{}');
    return saved && typeof saved === 'object'
      ? Object.entries(saved as Record<string, unknown>).filter((e): e is [string, number] => typeof e[1] === 'number')
      : [];
  } catch {
    return [];
  }
}

function changed() {
  revision++;
  try { localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(drawnAt))); } catch { /* not kept: fine */ }
  for (const l of listeners) l();
}

/** Ask the server once per page load (call freely). */
export function loadActivity(): Promise<void> {
  loading ??= fetch('/api/activity', { cache: 'no-store' })
    .then(r => (r.ok ? r.json() : null))
    .then((m: Record<string, unknown> | null) => {
      if (!m || typeof m !== 'object') return;
      const own = [...drawnAt].filter(([id, at]) => mine.has(id) && at > ((m[id] as number) ?? 0));
      drawnAt = new Map([...Object.entries(m).filter((e): e is [string, number] => typeof e[1] === 'number'), ...own]);
      changed();
    })
    .catch(() => {}); // no answer: what this browser remembers is used
  return loading;
}

/** Places you drew in during this visit (the server may not have them yet). */
const mine = new Set<string>();
/** You just drew here. */
export function drewHere(id: string): void {
  mine.add(id);
  drawnAt.set(id, Date.now());
  changed();
}

/** How strongly a place pulls (1 = drawn in just now, 0 = never). */
export function liveliness(id: string, now = Date.now()): number {
  const at = drawnAt.get(id);
  return at ? 0.5 ** (Math.max(0, now - at) / HALF_LIFE_MS) : 0;
}

/** When a place was last drawn in, or 0. */
export const lastDrawn = (id: string): number => drawnAt.get(id) ?? 0;

/** Places that have been drawn in, the freshest first. */
export const drawnPlaces = (): string[] => [...drawnAt].sort((a, b) => b[1] - a[1]).map(([id]) => id);

/** Re-renders when the activity changes; returns a number that changes with it (for memo deps). */
export function useActivity(): number {
  return useSyncExternalStore(
    (l) => { listeners.add(l); return () => listeners.delete(l); },
    () => revision,
  );
}
