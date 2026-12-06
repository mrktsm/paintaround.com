import { readFileSync } from 'node:fs';
import { placeNames } from '../shared/placePath.ts';

const ORIGIN = 'https://paintaround.com';

/** The sitemap: the map, then each place's page (paintaround.com/colosseum). */
export function sitemap(): string {
  const { items } = JSON.parse(readFileSync(new URL('../shared/panorama-pool.json', import.meta.url), 'utf8')) as { items: { id: string; title: string }[] };
  const names = placeNames(items);
  const urls = [`${ORIGIN}/`, ...items.map(p => `${ORIGIN}/${names.get(p.id)}`)];
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.map(u => `  <url><loc>${u}</loc></url>`).join('\n')}\n</urlset>\n`;
}
