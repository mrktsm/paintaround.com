import { PEER_COLORS, type ClientMessage, type ServerData, type ServerMessage } from '../../../shared/realtime';
import { deviceId } from '../deviceId';

/** This device's cursor colour: the same every visit (hash of the device id). */
const MY_COLOR = (() => {
  let h = 0;
  for (const ch of deviceId) h = (h * 31 + ch.charCodeAt(0)) | 0;
  return PEER_COLORS[Math.abs(h) % PEER_COLORS.length];
})();

type Listener = (msg: ServerMessage) => void;

/** in: drawing with everyone. full: no room yet, only a look at what's there. offline: no connection, for a while now. */
export type RoomState = 'in' | 'full' | 'offline';
/** Losing the connection shorter than this isn't worth mentioning (ms). */
const BLIP_MS = 4000;
/** Finished strokes kept for later while nobody can get them (the newest ones). */
const KEEP = 100;

/**
 * One WebSocket per tab to the live drawing server (same origin, /ws). Reconnects with backoff
 * and re-joins the current room, so a dropped connection heals on its own. What's finished or erased
 * meanwhile is sent once we're back in; cursors and strokes in progress only mean something live.
 */
class RealtimeClient {
  private ws: WebSocket | null = null;
  private room: string | null = null;
  private listeners = new Set<Listener>();
  private retry = 0;
  private joins = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** Our id in the current room (from the server's welcome): null while we're not in. */
  me: string | null = null;
  /** Finished strokes and erased ids to send once we're in. */
  private readonly unsent = new Map<string, ClientMessage>();
  private readonly erased = new Set<string>();
  private state: RoomState = 'in';
  private offline: ReturnType<typeof setTimeout> | null = null;
  /** Called when we get in, find the place full or lose the connection. */
  onState: ((state: RoomState) => void) | null = null;

  private set(state: RoomState): void {
    if (this.offline) { clearTimeout(this.offline); this.offline = null; }
    if (state === this.state) return;
    this.state = state;
    this.onState?.(state);
  }

  private url(): string {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${location.host}/ws`;
  }

  private connect(): void {
    if (this.ws || typeof WebSocket === 'undefined') return;
    const ws = new WebSocket(this.url());
    this.ws = ws;
    // a socket closed while still connecting (leaving and coming straight back) reports in late:
    // it must not touch the new one (its close used to clear it, and a reconnect then opened a
    // second connection: the same person twice in the room)
    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.retry = 0;
      if (this.room) ws.send(JSON.stringify({ t: 'join', room: this.room, color: MY_COLOR, me: deviceId } satisfies ClientMessage));
    };
    ws.onmessage = (event) => {
      if (this.ws !== ws) return;
      let data: ServerData;
      try { data = JSON.parse(event.data); } catch { return; }
      for (const msg of Array.isArray(data) ? data : [data]) {
        if ('from' in msg && msg.from === this.me) continue;
        if (msg.t === 'welcome') this.me = msg.you;
        for (const l of this.listeners) l(msg);
        if (msg.t === 'welcome') { this.set('in'); this.catchUp(); }
        if (msg.t === 'full') this.set('full');
      }
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.me = null;
      if (!this.room) return;
      this.offline ??= setTimeout(() => this.set('offline'), BLIP_MS);
      const delay = Math.min(15000, 500 * 2 ** this.retry++) * (0.75 + Math.random() * 0.5);
      this.timer = setTimeout(() => { this.timer = null; this.connect(); }, delay);
    };
  }

  /** Enter a panorama's room (leaves the previous one). */
  join(room: string): void {
    this.joins++;
    if (room !== this.room) this.forget();
    this.room = room;
    this.me = null;
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ t: 'join', room, color: MY_COLOR, me: deviceId } satisfies ClientMessage));
    else this.connect();
  }

  /** Leave entirely (closes the socket; no reconnect). */
  leave(): void {
    this.room = null;
    this.me = null;
    this.forget();
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    this.ws?.close();
    this.ws = null;
  }

  /** What we did while we weren't in. */
  private catchUp(): void {
    if (this.erased.size) this.send({ t: 'erase', ids: [...this.erased] });
    for (const msg of this.unsent.values()) this.send(msg);
    this.erased.clear();
    this.unsent.clear();
  }

  private forget(): void {
    this.unsent.clear();
    this.erased.clear();
    this.set('in');
  }

  /** Is this stroke of ours still waiting to be sent? */
  isUnsent(id: string): boolean {
    return this.unsent.has(id);
  }

  /** Leave once this is done (the last strokes are still being encoded), unless another room is joined first. */
  leaveAfter(done: Promise<unknown>): void {
    const joins = this.joins;
    void done.finally(() => { if (this.joins === joins) this.leave(); });
  }

  /** The room we're in. */
  get current(): string | null { return this.room; }

  send(msg: ClientMessage): void {
    if (!this.room) return;
    if (this.ws?.readyState === WebSocket.OPEN && this.me) return this.ws.send(JSON.stringify(msg));
    if (msg.t === 'stroke_done') {
      this.unsent.delete(msg.stroke.id); // (drawn again: the newest)
      this.unsent.set(msg.stroke.id, msg);
      this.erased.delete(msg.stroke.id);
      if (this.unsent.size > KEEP) this.unsent.delete(this.unsent.keys().next().value!);
    }
    if (msg.t === 'erase') for (const id of msg.ids) if (!this.unsent.delete(id)) this.erased.add(id);
  }

  on(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

export const realtime = new RealtimeClient();
