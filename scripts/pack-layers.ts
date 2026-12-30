/**
 * Packs places' depth and light files (client/src/deep/packed.ts), a third of the download with exactly
 * the same numbers. The files stay as they are; each gets a .pack beside it, checked by unpacking it again.
 *
 *   node scripts/pack-layers.ts <deep-layers dir> [place]   writes <place>/*.pack where missing or older
 */
import { existsSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { pack, packable, packedName, unpack } from '../client/src/deep/packed.ts';

const [dir, only] = process.argv.slice(2);
if (!dir) { console.error('usage: node scripts/pack-layers.ts <deep-layers dir> [place]'); process.exit(1); }
let files = 0, before = 0, after = 0;
for (const place of readdirSync(dir)) {
  if ((only && place !== only) || !statSync(join(dir, place)).isDirectory()) continue;
  for (const name of readdirSync(join(dir, place))) {
    const from = join(dir, place, name), to = packedName(from);
    if (!/^(distance\.f32|surface(-\w+)?\.f(16|32))$/.test(name) || !packable(statSync(from).size)) continue;
    if (existsSync(to) && statSync(to).mtimeMs >= statSync(from).mtimeMs) continue;
    const file = readFileSync(from), packed = gzipSync(pack(new Uint8Array(file).buffer), { level: 9 });
    if (!Buffer.from(unpack(gunzipSync(packed))).equals(file)) throw new Error(`${from}: not the same after unpacking`);
    writeFileSync(`${to}.new`, packed);
    renameSync(`${to}.new`, to);
    files++; before += file.length; after += packed.length;
  }
}
console.log(`${files} files packed: ${(before / 1e6).toFixed(0)} MB -> ${(after / 1e6).toFixed(0)} MB`);
