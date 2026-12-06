import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { sitemap } from '../../scripts/sitemap.ts';

test('the sitemap lists the map and every place (run node scripts/make-sitemap.ts after changing the places)', () => {
  const file = readFileSync(new URL('../../client/public/sitemap.xml', import.meta.url), 'utf8');
  assert.equal(file, sitemap());
  assert.ok(file.includes('<loc>https://paintaround.com/colosseum</loc>'));
});
