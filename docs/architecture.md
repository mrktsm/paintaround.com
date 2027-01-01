# How it works

```
client/src/explore   the map page: every place, search, the panel
client/src/view      a place: the camera, the pointer, the toolbar
client/src/drawing   everything drawn over the photo
client/src/deep      3D: surfaces, unwrapping them, the brushes, lighting
client/src/pool      the places and their photos
client/src/realtime  the connection to the drawing server
server               the drawing server: rooms, previews, moderation, alerts
shared               what both use: messages, the catalog of places, panorama projection, shared links
pipeline             adding places: photos and 3D data
tests                server and unit tests (npm test), browser tests (npm run test:browser)
```

## Places

`shared/panorama-pool.json` lists the places. Photos are equirectangular (360° × 180°), 4096 × 2048.
A point on one is `(u, v)`, both from 0 to 1; the code calls these *basic* coordinates, like Mapillary.
[mapillary-js](https://github.com/mapillary/mapillary-js) shows the photo. The few of its internals that
are needed (to turn the camera freely and follow it every frame) are all behind
`client/src/viewer/mapillaryInternals.ts`.

**Opening one.** The map and the places are separate scripts (`Pages.tsx`), and `index.html` asks for the one in the
address right away. Flying to a place, everything it passes over is worked out before it sets off and loaded in order
of what matters most (`explore/tilePlan.ts`, `explore/satellite.ts`), and the place's 3D files come along. Those are
small: where its surfaces are is worked out beforehand (`deep/surfacesPack.ts`, `deep/lightPack.ts`). What's drawn
before all of it is there shows as a plain line, and is painted once it is (`drawing/EarlyStrokes.ts`).

## A stroke

`DrawingOverlay` ties the parts in `client/src/drawing` together. What's on screen right now (the camera, the
depth, the size) is the `Scene` the parts read.

**On a surface** (`SurfacePen`). Where the pointer is, the depth map gives a 3D point and a direction.
From there `GeodesicMap` unfolds the surface around the path into a flat sheet, flooding outwards along
it, so the sheet bends around corners and stops at edges. The brush (`deep/decalTools`) paints on that
sheet; a shader shows it on the photo while you draw. Where the path crosses onto something else, the
stroke goes on there as a new piece. At the end all pieces are baked, lit, into one bitmap with a small
grid saying where it sits on the panorama.

**Flat** (`FlatPen`, `flat/`). Without 3D data the stroke is drawn on screen and then put onto the
panorama the same way.

Finished strokes (`Strokes`) are only such bitmaps, so showing them is cheap: `StrokeRenderer` lets the
GPU project their grids in the same frame as the photo.

**Lighting.** A place's light map (`surface-….f16`) says how bright, and what colour, everything is lit. The
wall's own pattern is still in it, and showing through it made paint look like ink. `opaque-clay2.png` takes that
out again: it's the light on the place as if it were made of white clay. Paint is multiplied by the two, so shadows
fall across it and bricks don't show through it (`deep/paintSurface.ts`).

## Drawing together

Each place is a room on the server (`server/realtime.ts`). `LiveRoom` is its other end.

- While you draw on a surface, the brush's random seed and samples are sent. Others rebuild the same
  sheet and run the same brush (`Replays`). Flat strokes are shown as simple lines (`PeerPreviews`).
- What everyone is doing right now goes out together, 10 to 20 times a second (`server/live.ts`). In a crowd only 30
  people are shown moving; everybody's finished strokes always arrive.
- When you let go, the finished bitmap is sent and replaces that. It's what's kept.
- After a few minutes, or sooner in a busy place, the server flattens strokes into the room's *paint layer*, a tiled
  image (`server/layer.ts`, `PaintLayer`). A busy place then loads a few tiles instead of hundreds of strokes.
  Those strokes can't be undone any more.
- 200 people can draw in one place. Whoever comes after that sees what's there and gets in when someone leaves. What
  you finish meanwhile, or while your connection is gone, is sent once you're in.

Drawings live in the server's memory and are saved to disk so restarts don't wipe them
(`server/snapshots.ts`): every minute, each changed place's paint-layer tiles and its fresh
strokes go to `snapshots/<place>/` (written to a temporary folder, then swapped in), and once more when
the server stops; they're loaded back at startup. A place can also start with a *seed drawing*,
paint-layer tiles kept in the repo (`server/seeds/<place>/<x>_<y>.webp`, see `server/seeds.ts`), like the
demo scene by the Colosseum. Once people draw on a seeded place its snapshot takes over (with the seed
baked in); to bring a newer seed in, delete that place's snapshot. When memory runs short, the oldest
strokes of the least recently used rooms go, never a paint layer.

`server/previews.ts` draws each place's paint into the photos shown on the map.

## Sharing

A shared link says where to look: `/colosseum?at=<u>,<v>,<zoom>` (`shared/placePath.ts`,
`shared/shareView.ts`). The drawing server (`server/share.ts`) answers with the site's page plus the place's title and picture for chat
apps, and renders that picture on demand from the photo and the moderated drawings. What was drawn a moment
ago is checked right then instead of after the usual pause. The place then opens with
the same picture as its loading frame. Nothing is stored; the latest pictures are cached in memory, and there
is a limit per minute.

## Moderation

`server/moderation.ts`. About 20 seconds after someone stops drawing, what they drew is rendered as two
pictures, the paint alone and on a faded photo, and a vision model decides: allow, hold (it stays but
isn't shown on the map) or remove. Only that person's paint is in the pictures: with other
people's in them, harmless drawings next to bad ones got flagged. A drawing that can't be checked right now waits
and is checked again later; until then it isn't on the map, and people who come later don't see it. Removed drawings
can be put back for 24 hours, from the server itself:

```sh
curl localhost:8787/internal/held
curl -X POST localhost:8787/internal/restore/<id>
```

## Deploying

`scripts/deploy.sh` copies the site to a server where Caddy serves it and passes `/ws`, `/api` and the
places' addresses to the drawing server ([docs/Caddyfile](Caddyfile)). `.github/workflows/deploy.yml` does that for pushes to `main`, once the variables
listed at its top are set. The drawing server restarts only if its code changed, since that briefly disconnects
everyone.

`main` is protected: a commit gets there only once its checks have passed. Push it to a branch first, or
open a pull request.
