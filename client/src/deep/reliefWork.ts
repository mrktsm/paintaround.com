/**
 * Works out a place's paint relief (deep/relief) from its files: its photo, what its surfaces are
 * (material.png), their own colour (albedo.jpg), the light on opaque paint and the haze. In a worker
 * (reliefWorker.ts): unpacking eight pictures of 4096 x 2048 and reading them through held the page up
 * for a quarter of a second, right after you arrived.
 */
import { unpack } from '../pool/unpack';
import { readLight, SURFACE_H, SURFACE_W, unpacked } from './lightMap';
import { computeRelief, type Material, type Relief } from './relief';
import { computeReliefGpu } from './reliefGpu';

export interface ReliefJob {
  /** the place's folder, and its photo */
  files: string; photo: string;
  /** a phone or tablet: at half the photo's size, and one picture unpacked at a time (a few at once were 100 MB more, right as a place opened) */
  small: boolean;
  /** which light for opaque paint: the first of these it has */
  opaque: string[];
  /** its light map: only read without any of those */
  light: string;
  /** look for a haze map too (an experiment: no place on the site has one) */
  haze: boolean;
}

export async function workOutRelief(job: ReliefJob, on: 'gpu' | 'cpu'): Promise<Relief | null> {
  const file = (name: string) => `${job.files}/${name}`;
  let turn: Promise<unknown> = Promise.resolve();
  const inTurn = <T,>(task: () => Promise<T>): Promise<T> => {
    if (!job.small) return task();
    const mine = turn.then(task);
    turn = mine.catch(() => {});
    return mine;
  };
  const read = (name: string, width = 0) => picture(file(name), width, inTurn);

  // read first, so the GPU doesn't work out the surface's pattern too (its float buffers) only to drop it
  let opaque: Relief['detail'] | null = null;
  for (const name of job.opaque) if ((opaque = await readOpaque(name, read, job.small))) break;
  const haze = job.haze && Promise.all([read('haze.png'), fetch(file('haze.json')).then((x) => (x.ok ? x.json() as Promise<{ color: [number, number, number] }> : null)).catch(() => null)]);
  const mat = read('material.png');

  let relief: Relief | null;
  if (on === 'gpu') {
    // unpacked here, so handing it to the GPU doesn't decode it there
    const photo = fetch(job.photo).then((r) => (r.ok ? r.blob() : Promise.reject(new Error(String(r.status)))))
      .then((b) => inTurn(() => unpack(b, { width: job.small ? 2048 : 0 })));
    // the surface's own colour, where the place has it: grooves from light and shade, not paint marks
    const albedo = fetch(file('albedo.jpg')).then((r) => (r.ok ? r.blob() : null)).then((b) => (b ? inTurn(() => unpack(b)) : null)).catch(() => null);
    const light = opaque ? null : await readLight(file(job.light), true);
    const [bmp, m, alb] = await Promise.all([photo, mat, albedo]);
    try { relief = await computeReliefGpu(bmp, bmp.width, bmp.height, m, light && { w: SURFACE_W, h: SURFACE_H, rgb: unpacked(light) }, alb); } finally { bmp.close(); alb?.close(); }
  } else {
    const photo = await picture(job.photo, 0, inTurn, false);
    relief = photo && computeRelief(photo.px, photo.w, photo.h, await mat);
  }
  if (!relief) return null;
  if (opaque) relief.detail = opaque;
  const [hz, hc] = (await haze) || [];
  if (hz && hc?.color) relief.haze = { w: hz.w, h: hz.h, data: firstOfFour(hz), color: hc.color };
  return relief;
}

/** The place's opaque.png (research/deep-brush/bake_opaque_light.py): the surface map's pattern as
 * Relief.detail, worked out from the scene's shape, with the light's colour. */
async function readOpaque(name: string, read: (name: string, width?: number) => Promise<Material | null>, small: boolean): Promise<Relief['detail'] | null> {
  const versioned = name.startsWith('opaque-');
  const width = small && versioned ? SURFACE_W : 0; // clay2 is twice the surface map's size: 40 MB more than a phone needs
  const [m, t] = await Promise.all([read(`${name}.png`, width), versioned ? read(`${name}-tint.png`, width) : null]);
  if (!m) return null;
  if (!t || t.w !== m.w || t.h !== m.h) return { w: m.w, h: m.h, data: firstOfFour(m) };
  // the pattern, then the colour: in the memory the colour is in already (a pixel at a time, as numbers of four bytes)
  const data = new Uint8Array(t.px.buffer, t.px.byteOffset, t.px.length);
  const from = new Uint32Array(m.px.buffer, m.px.byteOffset, m.w * m.h), to = new Uint32Array(data.buffer, data.byteOffset, m.w * m.h);
  for (let i = 0; i < to.length; i++) to[i] = (to[i] << 8) | (from[i] & 255); // (little endian: R is the lowest byte)
  return { w: m.w, h: m.h, data, tinted: true };
}

function firstOfFour({ px, w, h }: Material): Uint8Array {
  const out = new Uint8Array(w * h);
  for (let i = 0; i < out.length; i++) out[i] = px[i * 4];
  return out;
}

/** A picture's pixels, as data: its bytes as they are, no colour management (no alpha, which browsers would premultiply). */
async function picture(url: string, width: number, inTurn: <T>(task: () => Promise<T>) => Promise<T>, asData = true): Promise<Material | null> {
  try {
    const r = await fetch(url);
    if (!r.ok || !(r.headers.get('content-type') ?? '').startsWith('image/')) return null; // (the dev server answers a missing file with the page)
    const file = await r.blob();
    return await inTurn(async () => {
      const bmp = await unpack(file, { asData, width });
      const c = new OffscreenCanvas(bmp.width, bmp.height);
      const ctx = c.getContext('2d', { willReadFrequently: true })!;
      ctx.drawImage(bmp, 0, 0);
      bmp.close();
      const { width: w, height: h } = c, px = ctx.getImageData(0, 0, w, h).data;
      c.width = c.height = 0; // its memory goes now, not whenever the browser tidies up
      return { w, h, px };
    });
  } catch { return null; }
}
