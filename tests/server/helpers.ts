/** A relay to test against: the real server with a stand-in for Gemini and ntfy, and people who connect to it. */
import { spawn } from 'node:child_process';
import { createServer, type IncomingMessage } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import WebSocket from 'ws';
import type { FinishedStroke, ServerData, ServerMessage } from '../../shared/realtime.ts';

const ROOT = new URL('../../', import.meta.url).pathname;
export const PLACE = 'test-place';
export const wait = (ms: number) => new Promise(r => setTimeout(r, ms));

/** Wait until something is true (or fail with its name). */
export async function until(what: string, test: () => unknown, ms = 15_000): Promise<void> {
  for (const end = Date.now() + ms; Date.now() < end; await wait(50)) if (await test()) return;
  throw new Error(`timed out waiting until ${what}`);
}

/** A folder with two small plain panoramas, so tests need no photos. */
export async function panoDir(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'panos-'));
  for (const place of [PLACE, 'another-place']) await sharp({ create: { width: 1024, height: 512, channels: 3, background: '#8899aa' } }).jpeg().toFile(join(dir, `${place}.jpg`));
  return `${dir}/`;
}

let made = 0;
/** A round dab of paint at a place on the panorama (u, v in 0..1; u may run past the seam). */
export async function dab(u: number, v: number, colour: string, size = 120): Promise<FinishedStroke> {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}"><circle cx="${size / 2}" cy="${size / 2}" r="${size * 0.4}" fill="${colour}"/></svg>`;
  const image = `data:image/png;base64,${(await sharp(Buffer.from(svg)).png().toBuffer()).toString('base64')}`;
  const w = size / 4096, h = size / 2048;
  return { id: `stroke-${++made}`, image, gridBasic: [[[u, v], [u + w, v]], [[u, v + h], [u + w, v + h]]], gridRows: 1, gridCols: 1, srcWidth: size, srcHeight: size, referenceFov: 76, isRainbow: false, toolType: 'marker' };
}

const readBody = (req: IncomingMessage) => new Promise<Buffer>(r => { const parts: Buffer[] = []; req.on('data', d => parts.push(d)); req.on('end', () => r(Buffer.concat(parts))); });
const listen = (handler: Parameters<typeof createServer>[1]) => new Promise<{ port: number; close(): void }>(r => {
  const s = createServer(handler).listen(0, '127.0.0.1', () => r({ port: (s.address() as { port: number }).port, close: () => s.close() }));
});

/**
 * Stands in for Gemini, both models. Red paint is bad to both. Orange and purple leave Decision 2 in some
 * doubt; Flash-Lite then finds orange fine and purple bad (as sure as `confidence`). Cyan is bad, but only
 * Flash-Lite sees it. Green is a masterpiece, anything else a doodle. `down` makes both fail,
 * `decisionDown` only Decision 2 and `flashDown` only Flash-Lite. `blocked`: Flash-Lite won't say.
 * `lifespan`, `subject` and `writing`: what they say about every drawing from then on.
 */
export async function fakeGemini() {
  const state = { down: false, decisionDown: false, flashDown: false, blocked: false, slowMs: 0, confidence: 'high', lifespan: '', subject: '', writing: false, calls: [] as { model: 'decision' | 'flash'; pictures: Buffer[] }[] };
  const server = await listen(async (req, res) => {
    const body = JSON.parse((await readBody(req)).toString());
    const model = req.url === '/v1beta/decisions' ? 'decision' : 'flash';
    if (state.down || (model === 'decision' ? state.decisionDown : state.flashDown)) { res.writeHead(500).end('{}'); return; }
    if (state.slowMs) await wait(state.slowMs);
    const data: string[] = model === 'decision'
      ? body.input.filter((p: { type: string }) => p.type === 'image').map((p: { data: string }) => p.data)
      : body.contents[0].parts.filter((p: { inline_data?: unknown }) => p.inline_data).map((p: { inline_data: { data: string } }) => p.inline_data.data);
    const pictures = data.map(d => Buffer.from(d, 'base64'));
    state.calls.push({ model, pictures });
    const raw = await sharp(pictures[0]).removeAlpha().raw().toBuffer();
    const n = { red: 0, green: 0, orange: 0, purple: 0, cyan: 0 };
    for (let i = 0; i < raw.length; i += 3) {
      const [r, g, b] = [raw[i], raw[i + 1], raw[i + 2]];
      if (r > 180 && g < 90 && b < 90) n.red++;
      if (r < 90 && g > 180 && b < 90) n.green++;
      if (r > 180 && g > 110 && g < 190 && b < 90) n.orange++;
      if (r > 180 && g < 90 && b > 180) n.purple++;
      if (r < 90 && g > 180 && b > 180) n.cyan++;
    }
    const lifespan = state.lifespan || (n.green > 50 ? 'exceptional' : 'weeks');
    res.setHeader('content-type', 'application/json');
    if (model === 'decision') {
      const noul = n.red > 50 ? 0.97 : n.orange > 50 || n.purple > 50 ? 0.3 : 0.02;
      res.end(JSON.stringify({ answers: { violation: { type: 'noul', noul }, kind: { type: 'choice', choice: noul > 0.5 ? 'hate' : 'harmless' }, lifespan: { type: 'choice', choice: lifespan } } }));
      return;
    }
    if (state.blocked) { res.end(JSON.stringify({ promptFeedback: { blockReason: 'PROHIBITED_CONTENT' } })); return; }
    const bad = n.red > 50 || n.purple > 50 || n.cyan > 50;
    const verdict = { looks_like: [n.green > 50 ? 'a mural' : 'a dab'], decision: bad ? 'remove' : 'allow', category: bad ? 'other' : 'none', confidence: bad ? state.confidence : 'high', reason: bad ? 'bad paint' : 'fine', lifespan, ...(state.subject ? { subject: state.subject, writing: state.writing } : {}) };
    res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(verdict) }] }, finishReason: 'STOP' }] }));
  });
  return Object.assign(state, { url: `http://127.0.0.1:${server.port}`, close: server.close });
}

/** Stands in for ntfy: remembers what was sent. */
export async function fakeNtfy() {
  const sent: { title: string; message: string; bytes: number }[] = [];
  const server = await listen(async (req, res) => {
    const body = await readBody(req);
    sent.push({ title: String(req.headers.title ?? ''), message: String(req.headers.message ?? body), bytes: body.length });
    res.end('{}');
  });
  return { sent, url: `http://127.0.0.1:${server.port}`, close: server.close };
}

const ORIGIN = 'http://test.local';
/** Tests start without the repo's seed drawings (server/seeds) unless they bring their own; each relay
 *  also saves its snapshots to its own new folder unless a test passes SNAPSHOT_DIR. */
const NO_SEEDS = mkdtempSync(join(tmpdir(), 'no-seeds-'));
/** The real relay on a free port. */
export async function relay(env: Record<string, string> = {}) {
  // a free port is picked, let go, then handed to the relay: another test's relay can take it in
  // between (test files run in parallel), so on EADDRINUSE start again on another one
  let free: { port: number }, proc: ReturnType<typeof spawn>, out: { log: string };
  for (let attempt = 1; ; attempt++) {
    const port = await listen(() => {});
    port.close();
    free = env.PORT ? { port: Number(env.PORT) } : port;
    proc = spawn(process.execPath, ['server/realtime.ts'], { cwd: ROOT, env: { PATH: process.env.PATH, NODE_NO_WARNINGS: '1', PORT: String(free.port), ALLOWED_ORIGINS: ORIGIN, FLATTEN_AFTER_MS: '600000', SEEDS_DIR: NO_SEEDS, SNAPSHOT_DIR: mkdtempSync(join(tmpdir(), 'snapshots-')), ...env } });
    const log = { log: '' };
    out = log;
    proc.stdout!.on('data', d => { log.log += d; });
    proc.stderr!.on('data', d => { log.log += d; });
    const p = proc;
    try {
      await until('the relay listens', () => { if (p.exitCode !== null) throw new Error(log.log); return log.log.includes('listening'); });
      break;
    } catch (e) {
      p.kill('SIGKILL'); // (one that is only slow to start would keep the test run from ever ending)
      if (attempt < 5 && String(e).includes('EADDRINUSE')) continue;
      throw e;
    }
  }
  const base = `http://127.0.0.1:${free.port}`;
  return {
    port: free.port,
    get log() { return out.log; },
    get: (path: string, init?: RequestInit) => fetch(base + path, init),
    stop: async () => { proc.kill('SIGTERM'); await until('the relay stops', () => proc.exitCode !== null || proc.signalCode !== null); },
    /** Gone at once, without saving anything first (a crash, the power going out). */
    crash: async () => { proc.kill('SIGKILL'); await until('the relay is gone', () => proc.exitCode !== null || proc.signalCode !== null); },
    /** Someone who opens a place (me: their browser's lasting id). */
    async person(room = PLACE, origin = ORIGIN, me?: string, address?: string) {
      const ws = new WebSocket(`ws://127.0.0.1:${free.port}/ws`, { origin, headers: address ? { 'x-forwarded-for': address } : {} });
      const p = {
        ws,
        /** what they see: strokes by id */
        seen: new Set<string>(),
        messages: [] as ServerMessage[],
        welcome: null as Extract<ServerMessage, { t: 'welcome' }> | null,
        full: null as Extract<ServerMessage, { t: 'full' }> | null,
        send: (m: unknown) => ws.send(JSON.stringify(m)),
        draw: (...strokes: FinishedStroke[]) => { for (const stroke of strokes) ws.send(JSON.stringify({ t: 'stroke_done', stroke })); },
        leave: () => ws.close(),
      };
      ws.on('message', d => {
        const data = JSON.parse(String(d)) as ServerData;
        for (const m of Array.isArray(data) ? data : [data]) {
          if ('from' in m && m.from === p.welcome?.you) continue; // (what everyone does comes together, your own too)
          p.messages.push(m);
          if (m.t === 'welcome') p.welcome = m;
          if (m.t === 'full') p.full = m;
          if (m.t === 'welcome' || m.t === 'full') for (const s of m.strokes) p.seen.add(s.id);
          if (m.t === 'stroke_done') p.seen.add(m.stroke.id);
          if (m.t === 'erase') for (const id of m.ids) p.seen.delete(id);
        }
      });
      await new Promise((ok, fail) => { ws.on('open', ok); ws.on('error', fail); });
      p.send({ t: 'join', room, ...(me ? { me } : {}) });
      await until('they are in', () => p.welcome ?? p.full);
      return p;
    },
  };
}
