/**
 * Where people have drawn lately and where the great drawings are: when each place was last drawn
 * in (GET /api/activity, plus your own drawings from this browser) and when a drawing there was last
 * rated worth keeping for months or exceptional (GET /api/highlights, from moderation). Explore opens
 * where these pull most and shows those places first. The last answers are kept in this browser, so
 * the next visit can open in the right place before the server has answered.
 */
import { useSyncExternalStore } from 'react';

const KEY = 'paintaround:activity', GREAT_KEY = 'paintaround:highlights';
/** A place's pull halves every this long since it was last drawn in. */
const HALF_LIFE_MS = 2 * 3600_000;
/** A great drawing's pull halves every this long since it was rated. */
const GREAT_HALF_LIFE_MS = 30 * 86_400_000;
/** How much a great drawing pulls, just rated (a drawing made right now pulls 1). */
const GREAT_PULL = { months: 1.5, exceptional: 3 } as const;
type Great = { months?: number; exceptional?: number };

let drawnAt = new Map<string, number>(read(KEY, (v): v is number => typeof v === 'number'));
let great = new Map<string, Great>(read(GREAT_KEY, isGreat));
let revision = 0;
const listeners = new Set<() => void>();
let loading: Promise<void> | null = null;

function isGreat(v: unknown): v is Great {
  if (!v || typeof v !== 'object') return false;
  const g = v as Record<string, unknown>;
  return ['months', 'exceptional'].every(k => g[k] === undefined || typeof g[k] === 'number');
}

function read<T>(key: string, ok: (v: unknown) => v is T): [string, T][] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(key) ?? '{}');
    return saved && typeof saved === 'object'
      ? Object.entries(saved as Record<string, unknown>).filter((e): e is [string, T] => ok(e[1]))
      : [];
  } catch {
    return [];
  }
}

function changed() {
  revision++;
  try {
    localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(drawnAt)));
    localStorage.setItem(GREAT_KEY, JSON.stringify(Object.fromEntries(great)));
  } catch { /* not kept: fine */ }
  for (const l of listeners) l();
}

const getJson = (url: string) => fetch(url, { cache: 'no-store' }).then(r => (r.ok ? r.json() : null)).catch(() => null) as Promise<unknown>;

/** Ask the server once per page load (call freely). */
export function loadActivity(): Promise<void> {
  loading ??= Promise.all([getJson('/api/activity'), getJson('/api/highlights')]).then(([m, g]) => {
    // no answer: what this browser remembers is used
    if (m && typeof m === 'object') {
      const answer = m as Record<string, unknown>;
      const own = [...drawnAt].filter(([id, at]) => mine.has(id) && at > ((answer[id] as number) ?? 0));
      drawnAt = new Map([...Object.entries(answer).filter((e): e is [string, number] => typeof e[1] === 'number'), ...own]);
    }
    if (g && typeof g === 'object') great = new Map(Object.entries(g).filter((e): e is [string, Great] => isGreat(e[1])));
    if (m || g) changed();
  });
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

/** How strongly recent drawing pulls to a place (1 = drawn in just now, 0 = never). */
export function liveliness(id: string, now = Date.now()): number {
  const at = drawnAt.get(id);
  return at ? 0.5 ** (Math.max(0, now - at) / HALF_LIFE_MS) : 0;
}

/** How strongly great drawings pull to a place (0 = none rated). */
export function greatness(id: string, now = Date.now()): number {
  const g = great.get(id);
  if (!g) return 0;
  let best = 0;
  for (const kind of ['months', 'exceptional'] as const) {
    const at = g[kind];
    if (at) best = Math.max(best, GREAT_PULL[kind] * 0.5 ** (Math.max(0, now - at) / GREAT_HALF_LIFE_MS));
  }
  return best;
}

/** Everything that pulls to a place: great drawings, and people drawing there lately. */
export const pull = (id: string, now = Date.now()): number => liveliness(id, now) + greatness(id, now);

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
