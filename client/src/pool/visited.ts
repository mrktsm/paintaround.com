import { PANORAMA_BY_ID } from './catalog';

/** Places this browser has opened, most recent first (local only — no account needed). */
const KEY = 'streetview:visited-places';
export const VISITED_LIMIT = 8;

export function readVisited(): string[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(KEY) ?? '[]');
    return Array.isArray(saved)
      ? [...new Set(saved.filter((id): id is string => typeof id === 'string' && PANORAMA_BY_ID.has(id)))].slice(0, VISITED_LIMIT)
      : [];
  } catch {
    return [];
  }
}

/** When this browser last opened each place (ms), for Explore to show others first for a few days. */
const TIMES_KEY = 'paintaround:visit-times';

export function readVisitTimes(): Map<string, number> {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(TIMES_KEY) ?? '{}');
    const times = new Map(saved && typeof saved === 'object'
      ? Object.entries(saved as Record<string, unknown>).filter((e): e is [string, number] => typeof e[1] === 'number')
      : []);
    // opened before times were kept: counts as a while ago
    for (const id of readVisited()) if (!times.has(id)) times.set(id, 0);
    return times;
  } catch {
    return new Map();
  }
}

export function recordVisit(id: string): void {
  if (!PANORAMA_BY_ID.has(id)) return;
  try {
    localStorage.setItem(KEY, JSON.stringify([id, ...readVisited().filter(v => v !== id)].slice(0, VISITED_LIMIT)));
    const times = readVisitTimes();
    times.set(id, Date.now());
    localStorage.setItem(TIMES_KEY, JSON.stringify(Object.fromEntries(times)));
  } catch {
    // storage unavailable: nothing to remember
  }
}
