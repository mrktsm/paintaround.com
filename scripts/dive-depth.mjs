#!/usr/bin/env node
/**
 * The depth a dive into a place needs (client/src/explore/dive.ts), small enough to arrive during the
 * first moments of the fall: the 513 x 257 points its 3D is built from, taken from the place's full
 * depth (distance.f32, 2048 x 1024, 8 MB), plus the distance straight down (its scale). About 0.5 MB.
 *
 *   node scripts/dive-depth.mjs <deep-layers dir> [variant]   writes <place>/dive.f32 for every place in it
 *   (variant 'straight': from distance-straight.f32 into dive-straight.f32; research/deep-brush/straighten_depth.py)
 *
 * Layout (float32, little-endian): [distance straight down, then rows top to bottom of 513 values].
 * Without it, a dive falls back to the full depth (and starts later on a slow connection).
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const DW = 2048, DH = 1024, GW = 512, GH = 256;
const dir = process.argv[2];
const variant = process.argv[3] ? `-${process.argv[3]}` : '';
if (!dir) { console.error('usage: node scripts/dive-depth.mjs <deep-layers dir>'); process.exit(1); }

for (const place of readdirSync(dir)) {
  const src = join(dir, place, `distance${variant}.f32`);
  if (!existsSync(src)) continue;
  const buf = readFileSync(src);
  if (buf.byteLength !== DW * DH * 4) { console.warn(`${place}: unexpected size, skipped`); continue; }
  const dist = new Float32Array(buf.buffer, buf.byteOffset, DW * DH);
  const at = (u, v) => dist[Math.min(DH - 1, Math.floor(v * DH)) * DW + (Math.floor(u * DW) % DW)];
  // the ground straight below: the median of the bottom 3% (as the dive measured it from the full depth)
  const below = [];
  for (let y = Math.floor(DH * 0.97); y < DH; y++) for (let x = 0; x < DW; x += 8) if (dist[y * DW + x] > 0) below.push(dist[y * DW + x]);
  below.sort((a, b) => a - b);
  const out = new Float32Array(1 + (GW + 1) * (GH + 1));
  out[0] = below[below.length >> 1] ?? 0;
  for (let j = 0; j <= GH; j++) for (let i = 0; i <= GW; i++) out[1 + j * (GW + 1) + i] = at(i / GW, Math.min(j / GH, 0.9999));
  writeFileSync(join(dir, place, `dive${variant}.f32`), Buffer.from(out.buffer));
  console.log(`${place}: dive${variant}.f32 ${(out.byteLength / 1024).toFixed(0)} KB`);
}
