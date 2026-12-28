/**
 * What people in a place are doing right now (cursors, strokes in progress), sent to everyone there
 * together, a few times a second. One by one, fifty people were 50,000 messages a second.
 *
 * Only so many people are shown moving at once: in a crowd more rings than that are just noise. Whoever
 * isn't still draws like everyone else, their strokes show up when they're finished.
 */
import type { WebSocket } from 'ws';
import { LIMITS, type Peer, type RelayedMessage } from '../shared/realtime.ts';

export interface Listener { ws: WebSocket; peer: Peer }

/** How often what's happening goes out (ms), and in a place with more than a few people. */
const TICK_MS = 50, CROWD_TICK_MS = 100, CROWD = 12;
/** Someone who hasn't moved for this long can lose their turn to be shown moving. */
const IDLE_MS = 3000;
/** This much still on its way to someone: they skip what's only interesting now, so they can catch up. */
const BEHIND_BYTES = 512 * 1024;
/** This much: they never will. They get cut off, and start again with only what's there by then. */
const HOPELESS_BYTES = 48 * 1024 * 1024;

/** Send this to everyone here (encoded once, for all of them), except one of them. */
export function toAll(people: Iterable<Listener>, message: unknown, except?: Listener): void {
  const data = Buffer.from(JSON.stringify(message));
  for (const p of people) {
    if (p === except || p.ws.readyState !== p.ws.OPEN) continue;
    if (p.ws.bufferedAmount > HOPELESS_BYTES) p.ws.terminate();
    else p.ws.send(data, { binary: false });
  }
}

export class LiveFeed {
  private readonly people: Set<Listener>;
  /** where everyone is now (only the latest matters) */
  private readonly cursors = new Map<string, RelayedMessage>();
  private readonly strokes: RelayedMessage[] = [];
  /** who is shown moving, and when they last did */
  private readonly moving = new Map<string, number>();
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(people: Set<Listener>) {
    this.people = people;
  }

  add(m: RelayedMessage): void {
    if (this.people.size < 2 || !this.turn(m.from, m.t === 'cursor' || m.t === 'stroke_start')) return;
    if (m.t === 'cursor' || m.t === 'cursor_hide') this.cursors.set(m.from, m);
    else this.strokes.push(m);
    this.timer ??= setTimeout(() => this.flush(), this.people.size > CROWD ? CROWD_TICK_MS : TICK_MS);
  }

  /** Is this person one of those shown moving? If they ask and there's room, they are from now on. */
  private turn(id: string, asks: boolean): boolean {
    const now = Date.now();
    if (!this.moving.has(id)) {
      if (!asks) return false;
      if (this.moving.size >= LIMITS.maxMoving) {
        const idle = [...this.moving].find(([, last]) => now - last > IDLE_MS)?.[0];
        if (!idle) return false;
        this.moving.delete(idle);
        this.cursors.set(idle, { t: 'cursor_hide', from: idle });
      }
    }
    this.moving.set(id, now);
    return true;
  }

  /** Send what's waiting now. Before anything that has to come after it (a finished stroke, someone leaving). */
  flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const news = [...this.cursors.values(), ...this.strokes];
    this.cursors.clear();
    this.strokes.length = 0;
    if (!news.length) return;
    const only = news.every(m => m.from === news[0].from) ? news[0].from : null; // (nobody needs their own)
    toAll([...this.people].filter(p => p.peer.id !== only && p.ws.bufferedAmount < BEHIND_BYTES), news);
  }

  left(id: string): void {
    this.moving.delete(id);
    this.cursors.delete(id);
  }
}
