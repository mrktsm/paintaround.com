# The photos

How the places were chosen, 200 at first and now 98: the ones with walls close enough to draw on. All photos are 360° × 180°, at least 6000 px wide, and free to use: from
[Poly Haven](https://polyhaven.com) (CC0), Wikimedia Commons and contributors (CC0, CC BY or CC BY-SA). The catalog,
`shared/panorama-pool.json`, has each one's author, source and license, and the checksum of the
original. Positions are the source's; places without one aren't on the map.

- `candidates.json`: the candidates with the sources' own metadata, best first. Squares, streets,
  landmarks, transit and interiors rank high; skies, studios and ordinary rural roads are left out.
- `curation.json`: what was left out or preferred after looking at them.

To get the photos for running the app, use `npm run photos`. To add one, see [CONTRIBUTING.md](../../CONTRIBUTING.md).
These are for changing the collection:

```sh
npm run photos:add -- --id=ph-colosseum        # download this candidate and add it to the catalog
npm run photos:add -- --expanded --limit=200   # download candidates until there are 200, and add them to the catalog
npm run photos:verify                          # check files, provenance and dimensions; make contact sheets to look through
npm run photos:thumbnails                      # the map's card photos
npm run photos:loading-previews                # the wide photo shown while a place loads
```
