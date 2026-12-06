/** Writes client/public/sitemap.xml: the map and every place's page. Run after changing the places:
 *  node scripts/make-sitemap.ts (tests/unit/sitemap.test.ts checks it's up to date). */
import { writeFileSync } from 'node:fs';
import { sitemap } from './sitemap.ts';

writeFileSync(new URL('../client/public/sitemap.xml', import.meta.url), sitemap());
