"""
opaque-clay2.png (+ -tint.png): the clay light (opaque-clay.png) as strong as the light in the photo.

opaque-clay.png is the light from a clay render: an image model repaints the photo as matte white clay
(not opaque.png, which is the older shape fit). It puts light and shade in the right places, but draws
them weaker than the camera saw them, so paint came out solid but evenly lit, like a sticker. Where the
clay gets darker, the photo gets darker about 1.8 times as much (in log), at every brightness (Dec 2026:
Colosseum 1.76, urban_street_01 1.80, quattro_canti 1.93). Here:
  strength: that number, measured per place: how much the photo changes where clay changes, from small
      local differences on one kind of surface, so a wall being a dark colour doesn't count. It
      multiplies clay's own light and dark and nothing else: no pattern that isn't in the clay can come
      back, which is what made every light taken from the photo look see-through. The less the photo and
      the clay agree (graffiti, a station hall under lamps), the less of it (SURE), and none on leaves
      anywhere: the gaps between them went black. Paint never goes darker than DARKEST.
  level: the middle of the place's walls and ground stays as bright as under clay, lifted when that is
      too dark: how pale a thing must be to look as it does in the photo is the photo over the light.
      When the palest walls come out paler than their own colour (albedo.jpg; at least pale stone, PALE),
      or white things (road markings) whiter than the app's white paint (WHITE), the light is too low.
      Metal has its own: clay draws cars and posts darker than the ground, and white cars tell by how
      much. Never more than BRIGHTER over the place's old light (opaque.png), whose colours burn out in
      places but whose middle is right (paint in the shade of a white house glowed). The brightest end
      is eased off, so light paint in the sun keeps its colour instead of burning out.
  grain: the image model's faint grain isn't made stronger along with the shading.
  colour: paint takes the colour of the light in its area, from the walls around it on a wall and from
      the ground around it on the ground, never the colour of what is right under it: sky behind an arch
      came through as purple (tintLight in deep/paintSurface).
  outlines: opaque-clay.png is the clay against the surface map scaled up in log, but the app scales
      that map up as light, so at sharp edges in the photo (a kerb, a lamp post, a car's roof) thin
      bright lines came through the paint. This file is written the way the app reads it.

  python bake_clay_strength.py DEEP_LAYERS_DIR PANORAMA_DIR OUT_DIR id [id ...]     (?light=clay2)
"""
import json, sys
from pathlib import Path
import numpy as np
from PIL import Image
sys.path.insert(0, str(Path(__file__).parent))
from bake_opaque_light import H, W, blur

STONE, GROUND, METAL, PLANT = 1, 2, 4, 5   # material.png's classes (batch_materials.py)
NEAR, FAR = 2, 20         # px at 2048 wide: the size of the local differences that are compared
SURE = (0.3, 0.5)         # how well photo and clay must agree for clay to be strengthened: a little from the first, fully from the second
MAX_STRENGTH = 2.2
KNEE, TOP = 0.05, 0.3     # log light: eased off above KNEE, never past TOP
DARKEST, TOE = -4.0, 0.4  # log light: never under DARKEST (1/55 of full light), eased in over TOE
GRAIN = 0.03              # log: fine detail fainter than this is the model's grain
BRIGHTER = 1.45           # over the old light, at most: the middle of the walls and ground (the Colosseum's is 1.4 as it is)
PALE = 0.40               # the palest fifth of the walls may always be this pale (pale stone)
WHITE = 0.88              # the app's white paint (#f4f1ea): white things in the photo should look like it
WHITE_FROM, WHITE_PX = 0.4, 1500           # how pale counts as white, and how many px it takes to go by them
AREA, AMOUNT, COLOUR_MAX = 50, 0.7, 0.2    # px at 2048 wide: how large an area's colour is; how much of it
MAT = json.load(open(Path(__file__).parents[2] / 'client/src/data/paint-materials.json'))


def rgb(p):
    c = np.asarray(Image.open(p).convert('RGB').resize((W, H), Image.BOX)).astype(np.float32) / 255
    return np.where(c <= 0.04045, c / 12.92, ((c + 0.055) / 1.055) ** 2.4)


def up(a, r):
    """r times as fine, the way the app reads a map: straight lines between the pixels' centres, around the seam."""
    p = np.pad(a.astype(np.float32), ((0, 0), (2, 2)), 'wrap')
    return np.asarray(Image.fromarray(p).resize((p.shape[1] * r, p.shape[0] * r), Image.BILINEAR))[:, 2 * r:p.shape[1] * r - 2 * r]


def down(a):
    return np.asarray(Image.fromarray(a.astype(np.float32)).resize((W, H), Image.BOX))


def within(a, m, px):
    """a, smoothed over the pixels of m only."""
    return blur(np.where(m, a, 0), px, m.astype(np.float32))


def soft(m, px):
    return blur(m.astype(np.float32), px)


def strength(clay, photo, m):
    """How much more the photo changes than clay, where clay changes, and how well the two agree."""
    band = lambda a: (within(a, m, NEAR) - within(a, m, FAR))[m]
    c, p = band(clay), band(photo)
    return float((c * p).sum() / (c * c).sum()), float(np.corrcoef(c, p)[0, 1])


def area_colour(surface, stone, ground):
    """The light's colour around each point, far too smooth to show what is under the paint."""
    c = np.log(np.maximum(surface, 1e-4) / np.maximum(surface.mean(-1, keepdims=True), 1e-4))
    of = lambda m: np.stack([within(c[..., k], m, AREA) for k in range(3)], -1) if m.any() else np.zeros_like(c)
    s, g = soft(stone, 3)[..., None], soft(ground, 3)[..., None]
    rest = np.maximum(1 - s - g, 0)
    t = (of(stone) * s + of(ground) * g + of(stone | ground) * rest) / np.maximum(s + g + rest, 1e-3)
    return np.clip(AMOUNT * t, -COLOUR_MAX, COLOUR_MAX)


def bake(root, panos, out, pid):
    d = Path(root) / pid
    s = np.fromfile(d / MAT[pid]['surface'], np.float16).astype(np.float32).reshape(H, W, 3)
    png = np.asarray(Image.open(d / 'opaque-clay.png').convert('L')).astype(np.float32)
    r = png.shape[1] // W                                        # clay is finer than the surface map
    clay = up(np.log(np.maximum(s.mean(-1), 1e-3)), r) - (png - 128) / 63.5   # as opaque-clay.png was baked
    small = down(clay)

    photo, albedo = rgb(Path(panos) / f'{pid}.jpg'), rgb(d / 'albedo.jpg')
    solid = np.fromfile(d / 'distance.f32', np.float32).reshape(H, W) > 0
    cls = np.asarray(Image.open(d / 'material.png').convert('RGB').resize((W, H), Image.NEAREST))[..., 1]
    stone, ground, metal = (solid & (cls == c) for c in (STONE, GROUND, METAL))
    walls = stone | ground
    # leaves: the plants, and what is green near them (material.png's plants are blocky, leaves stick out)
    green = (albedo[..., 1] > 1.15 * albedo[..., 0]) & (albedo[..., 1] > 1.15 * albedo[..., 2])
    leaves = np.clip(1.5 * soft((cls == PLANT) | (green & (soft(cls == PLANT, 30) > 0.02)), 4), 0, 1)

    # (under 0.002 the photo is black on any screen: how far under says nothing about the light)
    bright = np.log(np.maximum((photo * [0.2126, 0.7152, 0.0722]).sum(-1), 2e-3))
    k, match = strength(small, bright, solid & np.isin(cls, (STONE, GROUND, METAL, PLANT)))
    sure = float(np.clip((match - SURE[0]) / (SURE[1] - SURE[0]), 0, 1))
    k = 1 + (min(max(k, 1.0), MAX_STRENGTH) - 1) * sure

    mid = float(np.median(small[walls]))
    more = up(1 + (k - 1) * (1 - leaves), r)
    base = blur(clay, 1.5 * r)
    fine = clay - base
    q = mid + more * (base - mid) + fine * (1 + (more - 1) * np.clip(np.abs(fine) / GRAIN - 0.5, 0, 1))

    lift = lift_metal = 0.0
    if k > 1:
        qs = down(q)
        pale = float(np.percentile(within(bright - qs, stone, 6)[stone], 80)) - np.log(max(PALE, float(np.percentile(albedo.mean(-1)[stone], 80)))) if stone.any() else 0.0
        grey = lambda c: c.max(-1) - c.min(-1) < 0.2 * c.max(-1)
        white = (albedo.mean(-1) > WHITE_FROM) & grey(albedo) & grey(photo)
        asks = lambda m: float(np.median((bright - qs)[m & white])) - np.log(WHITE) if (m & white).sum() >= WHITE_PX else 0.0
        old = np.log(np.maximum(s.mean(-1), 1e-3)) - (np.asarray(Image.open(d / 'opaque.png').convert('L').resize((W, H), Image.BOX)).astype(np.float32) - 128) / 63.5
        most = lambda m: max(0.0, float(np.median(old[m]) - np.median(qs[m])) + np.log(BRIGHTER)) if m.any() else 0.0
        lift = min(max(0.0, pale, asks(walls)) * sure, most(walls))
        lift_metal = max(lift, min(asks(metal) * sure, most(metal)))
        q = q + lift + up((lift_metal - lift) * soft(metal, 1.5), r)
        q = np.where(q > KNEE, KNEE + (TOP - KNEE) * (1 - np.exp(-np.maximum(q - KNEE, 0) / (TOP - KNEE))), q)
        q = DARKEST + TOE * np.logaddexp(0, (q - DARKEST) / TOE)

    x = np.log(np.maximum(up(s.mean(-1), r), 1e-3)) - q          # as the app reads it
    to = Path(out) / pid
    to.mkdir(parents=True, exist_ok=True)
    Image.fromarray(np.clip(np.round(128 + 63.5 * x), 0, 255).astype(np.uint8), 'L').save(to / 'opaque-clay2.png', optimize=True)

    warm = area_colour(s, stone, ground)
    t = np.exp(np.stack([up(warm[..., c], r) for c in range(3)], -1))
    t /= t.mean(-1, keepdims=True)
    Image.fromarray(np.clip(np.round(128 + 256 * (t - 1)), 0, 255).astype(np.uint8), 'RGB').save(to / 'opaque-clay2-tint.png', optimize=True)

    qs = down(q)
    span = lambda a: np.exp(np.percentile(a[walls], 95) - np.percentile(a[walls], 5))
    colour = lambda m: np.round(np.exp(np.median(warm[m], axis=0)), 2) if m.any() else '-'
    print(f'{pid}: {k:.2f}x as strong (photo and clay agree {match:.2f}); bright/dark on walls and ground '
          f'{span(small):.1f}x -> {span(qs):.1f}x; {np.exp(lift):.2f}x as bright, metal {np.exp(lift_metal):.2f}x; light on walls '
          f'and ground {np.round(np.exp(np.percentile(qs[walls], [5, 50, 95])), 2)}; its colour on walls {colour(stone)}, ground '
          f'{colour(ground)}; at the format\'s limit {np.mean(np.abs(x[up(walls, r) > .5]) > 2) * 100:.1f}%', flush=True)


if __name__ == '__main__':
    root, panos, out, *ids = sys.argv[1:]
    for pid in ids:
        bake(root, panos, out, pid)
