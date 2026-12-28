/** What people send, checked before anything is done with it: nothing from the wire is trusted. */
import { LIMITS, type FinishedStroke } from '../shared/realtime.ts';

export const isNum = (x: unknown, lo = -Infinity, hi = Infinity): x is number => typeof x === 'number' && Number.isFinite(x) && x >= lo && x <= hi;
export const isStr = (x: unknown, max: number): x is string => typeof x === 'string' && x.length > 0 && x.length <= max;
export const isColor = (x: unknown) => isStr(x, 64) && /^(#[0-9a-fA-F]{3,8}|rainbow|hsla?\([\d.,%\s]+\))$/.test(x as string);
export const isUV = (m: { u?: unknown; v?: unknown }) => isNum(m.u, -2, 3) && isNum(m.v, -0.5, 1.5);
export const TOOLS = new Set(['pencil', 'marker', 'crayon', 'fountainPen', 'watercolor']);

/**
 * How many pixels a PNG or WebP (as a data URL) unpacks to, from its first bytes. Null when it's neither,
 * or animated. A file of a few KB can unpack to a gigabyte, for the server and for everyone in the place.
 */
export function imagePixels(image: string): number | null {
  const at = image.indexOf(',') + 1, b = Buffer.from(image.slice(at, at + 64), 'base64');
  if (b.length < 30) return null;
  const text = (from: number, to: number) => b.toString('latin1', from, to);
  let w = 0, h = 0;
  if (text(1, 4) === 'PNG' && text(12, 16) === 'IHDR') {
    w = b.readUInt32BE(16);
    h = b.readUInt32BE(20);
  } else if (text(0, 4) === 'RIFF' && text(8, 12) === 'WEBP') {
    const kind = text(12, 16);
    if (kind === 'VP8 ') { w = b.readUInt16LE(26) & 0x3fff; h = b.readUInt16LE(28) & 0x3fff; }
    if (kind === 'VP8L') { const bits = b.readUInt32LE(21); w = (bits & 0x3fff) + 1; h = ((bits >>> 14) & 0x3fff) + 1; }
    if (kind === 'VP8X' && !(b[20] & 2)) { w = b.readUIntLE(24, 3) + 1; h = b.readUIntLE(27, 3) + 1; }
  }
  return w && h ? w * h : null;
}

/** A finished stroke's size in pixels, or null if there's something wrong with it. */
export function strokePixels(s: unknown): number | null {
  const x = s as FinishedStroke;
  if (!x || !isStr(x.id, 64) || !isStr(x.image, LIMITS.maxMessageBytes)) return null;
  if (!/^data:image\/(webp|png);base64,/.test(x.image)) return null;
  if (!isNum(x.gridRows, 1, 64) || !isNum(x.gridCols, 1, 64)) return null;
  if (!isNum(x.srcWidth, 1, 16384) || !isNum(x.srcHeight, 1, 16384) || !isNum(x.referenceFov, 1, 180)) return null;
  if (!Array.isArray(x.gridBasic) || x.gridBasic.length !== x.gridRows + 1) return null;
  for (const row of x.gridBasic) {
    if (!Array.isArray(row) || row.length !== x.gridCols + 1) return null;
    for (const p of row) if (!Array.isArray(p) || !isNum(p[0], -2, 3) || !isNum(p[1], -0.5, 1.5)) return null;
  }
  if (x.toolType !== undefined && !TOOLS.has(x.toolType)) return null;
  if (x.strokeGroup !== undefined && !isNum(x.strokeGroup)) return null;
  if (typeof x.isRainbow !== 'boolean') return null;
  const pixels = imagePixels(x.image);
  return pixels && pixels <= LIMITS.maxStrokePixels ? pixels : null;
}
