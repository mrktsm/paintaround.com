# Contributing

Bug reports, places and code are all welcome.

## Add a place

The best way to help: more places to draw on. You need a 360° photo that

- covers everything, 360° × 180° (a JPG exactly twice as wide as it is high), at least 6000 px wide
- you took yourself, or whose license is CC0, CC BY or CC BY-SA. Not Google Street View: it can't be reused
- has something close by to draw on: walls, ground, stairs. Wide open fields and landscapes don't work well
- shows nobody who can be recognised, no readable number plates, and nothing private like the inside of a home

A 360° camera makes these (Insta360, Ricoh Theta), and so do some phone apps.
[Poly Haven](https://polyhaven.com/hdris/urban) and
[Wikimedia Commons](https://commons.wikimedia.org/wiki/Category:360%C2%B0_panoramas_with_equirectangular_projection)
have many free ones.

**[Suggest it here](https://github.com/mrktsm/paintaround.com/issues/new?template=place.yml)**: the photo, where it
is, who took it and its license. That's all, no code needed. If it fits, a maintainer makes its 3D data (that takes a
GPU) and puts it on the map, with your name in the photo's credit unless it's CC0.

### As a pull request

If you'd like to do more of it yourself:

1. Add the photo to the end of `candidates` in `pipeline/photos/candidates.json`:

   ```json
   {
     "id": "own-lisbon-stairs",
     "provider": "Contributed",
     "url": "https://…/original.jpg",
     "sourceUrl": "https://github.com/mrktsm/paintaround.com/issues/123",
     "author": "Your Name",
     "license": "CC BY 4.0",
     "title": "Alfama Stairs",
     "location": "Lisbon, Portugal",
     "category": "Streets & squares",
     "appeal": "Tiled walls on both sides of steep stairs.",
     "lat": 38.7118,
     "lng": -9.13
   }
   ```

   For Poly Haven it's `"provider": "Poly Haven"` and `"asset"`, the name in its address, instead of the url, author,
   license and position. For Wikimedia Commons, `"provider": "Wikimedia Commons"` and `"file"`, the file's name.
2. `npm run photos:add -- --id=own-lisbon-stairs` downloads it, makes the sizes the site needs and adds it to
   `shared/panorama-pool.json`. Then `node scripts/make-sitemap.ts`.
3. Run the site and look at it. Drawing on it is flat until it has 3D data.
4. Open a pull request with the changed files. The photo itself stays out of the repository.

## Report a bug

[Open an issue](https://github.com/mrktsm/paintaround.com/issues/new?template=bug.yml) with the place, your browser
and what happened. To report a drawing, please use the contact in the [terms](https://paintaround.com/terms) instead of
a public issue.

## Change the code

[Running it](README.md#run-it) takes two terminals and no downloads. [docs/architecture.md](docs/architecture.md)
says how it fits together. For anything big, open an issue first so we can talk about it.

Before you open a pull request:

```sh
npm run lint
npm run typecheck
npm test
```

GitHub runs the same checks. `npm run test:browser` runs the real app in Chrome and is worth it when you change
drawing or the map.
