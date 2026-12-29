# paintaround.com

[![Build](https://img.shields.io/github/check-runs/mrktsm/paintaround.com/main?nameFilter=build&label=build&logo=github)](https://github.com/mrktsm/paintaround.com/actions)
[![Tests](https://img.shields.io/github/check-runs/mrktsm/paintaround.com/main?nameFilter=tests&label=tests)](https://github.com/mrktsm/paintaround.com/actions)
[![MIT license](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

Draw on 360° photos of real places, together with whoever else is there.

[**Try it live**](https://paintaround.com) · [How it works](#how-it-works) · [Run it](#run-it) · [Add a place](CONTRIBUTING.md#add-a-place)

[![Three people painting a wall by the Colosseum at once, next to a mural of clownfish and a "ciao" tag: a heart and arrows on the bricks, and paint that wraps over the rocks and darkens in their shadows](docs/cover.webp)](https://paintaround.com)

## Features

- Strokes follow the surfaces in the photo and are shaded by its light
- Other people's strokes and cursors show up live
- 98 places on a map you dive into and rise out of, with search
- Pencil, marker, crayon, fountain pen, paintbrush, eraser, undo and redo
- No accounts and no database: drawings are kept in the server's memory and saved to disk every minute, so they survive restarts
- Finished drawings are checked by a vision model
- Works on phones (one finger draws, two look around) and can be installed as a PWA

## How it works

Each place has two things worked out ahead of time: how far away everything is, and how the light falls. When you
draw, the surface around the stroke is unwrapped into a flat sheet using the distances. The brush paints on the
sheet, and a shader wraps it back onto the photo and lights it like the wall it's on.

![Stone steps and an old leather sofa in Palermo, four times: the photo, the distances, the light on a white clay version, and an orange octopus painted down the steps with one arm over the sofa](docs/how-it-works.webp)

<sub>Top: the photo, the distances. Bottom: the light, paint using both.</sub>

The distances come from a depth model that looks at the place through 82 narrow views, for sharp edges. The light is
harder: read straight from the photo, bricks and stains end up in it and paint looks see-through. So an image model
repaints the place as if it were made of white clay, and what's left on the clay is only light and shadow.

More in [docs/architecture.md](docs/architecture.md) and [pipeline/3d](pipeline/3d/README.md).

## Tech stack

- **Client:** React, TypeScript, Vite, WebGL, [MapLibre](https://maplibre.org) for the map,
  [mapillary-js](https://github.com/mapillary/mapillary-js) for the 360° view
- **Server:** Node, WebSockets, [sharp](https://sharp.pixelplumbing.com)
- **3D data:** [MoGe-2](https://github.com/microsoft/MoGe) for the distances,
  [Marigold](https://huggingface.co/prs-eth/marigold-iid-lighting-v1-1) and
  [Qwen-Image-Edit](https://huggingface.co/Qwen/Qwen-Image-Edit-2511) for the light
- **CI/CD:** GitHub Actions runs the checks on every push and deploys `main`

## Run it

You need Node 24.

```sh
npm install
npm run server       # the drawing server, in one terminal
npm run dev          # the site, in another: http://localhost:5173
```

The photos and 3D data aren't in the repository; the dev site gets them from paintaround.com as you open places.
`npm run photos` downloads some to keep, for working offline and for photos with drawings on the map. The server's
settings (moderation, alerts) are in [.env.example](.env.example); `node --env-file=.env server/realtime.ts` uses them.

## Development

```
client/     the website
server/     the live drawing server
shared/     what both use
pipeline/   adding places: choosing photos, making 3D data
research/   the scripts behind the 3D data, and what was tried
scripts/    getting the photos, deploying
tests/
```

```sh
npm run lint
npm run typecheck
npm test              # the drawing server, moderation and the map's clustering
npm run test:browser  # the real app in Chrome; needs photos (and 3D data for most)
```

## Contributing

Know a place that should be on the map, or took a 360° photo yourself?
[Suggest it](https://github.com/mrktsm/paintaround.com/issues/new?template=place.yml), no code needed.
[CONTRIBUTING.md](CONTRIBUTING.md) has what makes a good photo, and how to help with the code.

## License

The code is under the [MIT license](LICENSE). These are not covered by it:

- The photos, which come from [Poly Haven](https://polyhaven.com) (CC0), Wikimedia Commons and contributors. Each
  one's author and license are in `shared/panorama-pool.json`.
- The textures in `client/public/textures`, by David Revoy (CC0).
