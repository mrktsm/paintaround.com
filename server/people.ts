/**
 * What the relay remembers about the browsers that draw (scrambled ids, a day at most): what they drew
 * and what of it had to go. The limits are settings on the server (PEOPLE_LIMITS); without them there are none.
 */
import { readFileSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { near, type Box } from './moderation.ts';

const HOURS_24 = 24 * 3_600_000;
const limits = Object.fromEntries((process.env.PEOPLE_LIMITS ?? '').split(',').map(x => x.split('=')).filter(x => x.length === 2).map(([k, v]) => [k.trim(), Number(v)])) as { same?: number; gone?: number; over?: number };
/** Part of a good drawing that may be painted over by someone else (0..1). */
export const OVER = limits.over ?? 1;

interface Person { gone: number[]; until: number; drew: { subject: string; place: string; boxes: Box[]; at: number }[] }
const people = new Map<string, Person>();
const person = (id: string): Person => {
  let p = people.get(id);
  if (!p) people.set(id, (p = { gone: [], until: 0, drew: [] }));
  return p;
};

/** Is their paint only for themselves now? */
export const isAlone = (id: string): boolean => (people.get(id)?.until ?? 0) > Date.now();

/** A drawing of theirs had to go. True if that was one too many. */
export function hadToGo(id: string, now: number): boolean {
  const p = person(id);
  p.gone = [...p.gone.filter(t => now - t < HOURS_24), now];
  if (!limits.gone || p.gone.length < limits.gone || p.until > now) return false;
  p.until = now + HOURS_24;
  return true;
}
/** One of those was a mistake. */
export function wasFine(id: string, at: number): void {
  const p = people.get(id);
  if (!p) return;
  p.gone = p.gone.filter(t => t !== at);
  p.until = 0;
}

/** The same word or picture, however it's written: "KIDD0!" is kiddo. */
const plain = (s: string) => s.toLowerCase().replace(/0/g, 'o').replace(/[13](?=\D|$)/g, d => (d === '1' ? 'i' : 'e')).replace(/[^\p{L}\p{N}]+/gu, '').replace(/s$/, '');
function alike(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.min(a.length, b.length) < 4 || Math.abs(a.length - b.length) > 1) return false;
  let i = 0, j = 0;
  while (i < a.length && a[i] === b[i]) i++;
  while (j < Math.min(a.length, b.length) - i && a.at(-1 - j) === b.at(-1 - j)) j++;
  return Math.max(a.length, b.length) - i - j <= 1; // (one letter different, missing or extra)
}

/**
 * They drew this now. True if they've drawn the same too often today. Going over what's already there
 * doesn't count as another one, and neither do more of the same picture side by side (a shoal of fish);
 * the same word again next to itself does.
 */
export function sameAgain(id: string, place: string, { subject, writing }: { subject?: string; writing?: boolean }, boxes: Box[]): boolean {
  const what = plain(subject ?? '');
  if (!limits.same || !what) return false;
  const p = person(id), now = Date.now();
  p.drew = p.drew.filter(d => now - d.at < HOURS_24).slice(-200);
  const same = p.drew.filter(d => alike(d.subject, what));
  const here = same.find(d => d.place === place && d.boxes.some(a => boxes.some(b => near(a, b, writing ? -Math.min(a.h, b.h) / 3 : undefined))));
  if (here) { here.boxes.push(...boxes); here.at = now; return same.indexOf(here) + 1 >= limits.same; }
  p.drew.push({ subject: what, place, boxes: [...boxes], at: now });
  return same.length + 1 >= limits.same;
}

/** Kept over a restart: whose paint is only for themselves, and what had to go (never what they drew). */
export function loadPeople(file: string): void {
  try {
    for (const [id, p] of Object.entries(JSON.parse(readFileSync(file, 'utf8')) as Record<string, Pick<Person, 'gone' | 'until'>>)) people.set(id, { ...p, drew: [] });
  } catch { /* none saved */ }
}
export async function savePeople(file: string): Promise<void> {
  const now = Date.now(), out: Record<string, Pick<Person, 'gone' | 'until'>> = {};
  for (const [id, p] of people) {
    p.gone = p.gone.filter(t => now - t < HOURS_24);
    p.drew = p.drew.filter(d => now - d.at < HOURS_24);
    if (!p.gone.length && !p.drew.length && p.until < now) people.delete(id);
    else if (p.gone.length || p.until > now) out[id] = { gone: p.gone, until: p.until };
  }
  await mkdir(dirname(file), { recursive: true });
  await writeFile(`${file}.tmp`, JSON.stringify(out));
  await rename(`${file}.tmp`, file);
}
