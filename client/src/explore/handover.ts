/**
 * Handing over between the map and a place: diving in, and rising back out (dive.ts). Apart from it, as a place's
 * page needs this much of it too, without the map.
 */
import type { LookingAt } from '../../../shared/shareView';
import { HEADINGS } from './headings';

const KEY = 'paintaround-dive';
const flag = new URLSearchParams(location.search).get('dive');
if (flag !== null) { try { localStorage.setItem(KEY, flag === '0' ? '0' : '1'); } catch { /* private mode */ } }
const ON = (() => { try { return localStorage.getItem(KEY) !== '0'; } catch { return true; } })();
/** Places whose heading is known. ?dive=0 turns it off, remembered. */
export const canDive = (id: string): boolean => ON && id in HEADINGS;

/** the place opens just before the dive lands (its controls come in as it does): where it'll be
 * looking, and when it has landed (the place's photo only shows then, over the landing) */
let handover: { id: string; at: LookingAt; landed: Promise<void> } | null = null;
export function handOver(to: NonNullable<typeof handover>): void { handover = to; }
/** the map stays on show, under the place, until its photo is up */
let mapKept = false;
const keptListeners = new Set<() => void>();
export const setMapKept = (on: boolean) => { if (on !== mapKept) { mapKept = on; keptListeners.forEach(l => l()); } };
export const mapKeptUnderPlace = (): boolean => mapKept;
export function onMapKeptChange(listener: () => void): () => void { keptListeners.add(listener); return () => keptListeners.delete(listener); }
/** the place's photo is up: the map can go */
export function placeArrived(): void { leaving = undefined; setMapKept(false); }
/** the place you're leaving right now (the map may only be made now, if you came by a link: it opens there) */
export const leavingPlace = (): string | undefined => leaving;
let leaving: string | undefined;
/** Resolves once the map has been drawn: opened by a link, a place has none under it yet. */
let mapDrawn: () => void = () => {};
const drawn = new Promise<void>(r => { mapDrawn = r; });
export const onceMapDrawn = (): Promise<void> => drawn;
export const mapIsDrawn = (): void => mapDrawn();
/** Have the map there, under the place, for when you leave it (it's made then, if you came by a link). */
export function getMapReady(id: string): void { leaving = id; setMapKept(true); }
let backFrom: { id: string; at: LookingAt } | null = null;
/** the place opening from a dive: where it landed looking, and that last frame (shown until the photo's up) */
export function takeHandover(id: string | undefined): { at: LookingAt; landed: Promise<void> } | null {
  const h = handover?.id === id ? handover : null;
  handover = null;
  return h;
}
/** leaving a place you dived into: the map comes back under it (drawn at where you're looking) and
 * starts rising at once, while the place's controls are still on show (they go a moment later) */
export function leavePlace(id: string, at: LookingAt | null): void {
  lookedAt(id, at);
  getMapReady(id);
  riseListeners.forEach(l => l());
}
/** where you were looking in a place as you left it (null: its photo wasn't up yet) */
export function lookedAt(id: string, at: LookingAt | null): void { backFrom = at && { id, at }; }
const riseListeners = new Set<() => void>();
export function onLeavePlace(listener: () => void): () => void { riseListeners.add(listener); return () => riseListeners.delete(listener); }
export function takeBackFrom(id: string): LookingAt | null {
  const b = backFrom?.id === id ? backFrom.at : null;
  backFrom = null;
  return b;
}
