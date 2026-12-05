"""
Experiment: the light for opaque paint from a simulated sun and sky, kept honest by the photo.
Writes opaque-sim.png (same format as bake_opaque_light.py's opaque.png; the client uses it with ?light=sim).

Inputs per place, in DEEP_LAYERS_DIR/<id>/:
  distance-moge2.f32, trial/normals-moge2.png   MoGe-2 (MIT): sharp 3D and surface directions
  trial/sim.f32                                  the sun + sky render (scratch geo/sim.py: sun with shadows
                                                 ray-marched through the depth, sky seen from each point),
                                                 log light, 1024 x 512
  SUN env: "elev,az" in degrees, as sim.py found it

  1. Form from the render, levels from the photo: in every neighbourhood the photo's light map is fitted
     as a linear function of the render and the shape (a guided filter, as bake_opaque_light.py does
     with shape alone). The render's crisp recesses and ledges come through; where it gets shadows wrong
     (things the camera never saw), the photo's levels win.
  2. Cast shadows' edges put back where the photo has them (sharpen_shadows).
  3. The stone's bumps: fine surface directions (MoGe-2's normals minus their blur) lit by the same sun
     and sky. Real paint on stone shows the stone; this brings it back without the photo's colours
     (windows, stains, drawings), which taking the photo's detail out had removed with it.

  python bake_sim_light.py DEEP_LAYERS_DIR id
"""
import os, sys
from pathlib import Path
import numpy as np
from PIL import Image
from bake_opaque_light import W, H, blur, guided, sharpen_shadows, save_light, normals, flat_pictures, R, EPS, DEPTH_WEIGHT

SIM_WEIGHT = 2.0   # how strongly the guided fit follows the render, against the shape
BUMP_BLUR = 3      # px: surface directions finer than this are the stone's bumps
BUMP_GAIN = 1.0
CONTRAST = 1.0  # 1.8 tried Dec 2026: looked worse, no less flat
DETAIL_BLUR, DETAIL_MAX = 3, 0.35
PHOTO_DIR = '/Users/markotsymbaluk/Desktop/streetview/public/panorama-pool'


def bake(root, pid):
    import json
    from pathlib import Path
    meta = json.load(open(f'{root}/{pid}/meta.json'))
    surface = meta.get('surface') or next(Path(f'{root}/{pid}').glob('surface-*.f16')).name
    s = np.fromfile(f'{root}/{pid}/{surface}', np.float16).astype(np.float32).reshape(H, W, 3)
    lo = np.log(np.maximum(s.mean(-1), 1e-3))
    d = np.fromfile(f'{root}/{pid}/distance-moge2.f32', np.float32).reshape(H, W)
    _, valid, ok = normals(d)
    n = np.asarray(Image.open(f'{root}/{pid}/trial/normals-moge2.png').convert('RGB')).astype(np.float32) / 255 * 2 - 1
    n /= np.linalg.norm(n, axis=-1, keepdims=True) + 1e-9
    sim = np.fromfile(f'{root}/{pid}/trial/sim.f32', np.float32).reshape(H // 2, W // 2)
    sim = np.asarray(Image.fromarray(sim).resize((W, H), Image.BILINEAR))
    ld = np.log(np.maximum(d, 1e-3))
    flat = flat_pictures(root, pid)
    if flat is not None:
        ld = ld * (1 - flat) + blur(ld, 10, ok) * flat
    guide = np.concatenate([n, (ld * DEPTH_WEIGHT)[..., None], (sim * SIM_WEIGHT)[..., None]], -1)
    q = sharpen_shadows(guided(guide, lo, ok, R, EPS), lo)

    # the stone's bumps, lit by the render's sun and sky
    el, az = (np.radians(float(v)) for v in os.environ['SUN'].split(','))
    L = np.array([np.cos(el) * np.sin(az), np.sin(el), np.cos(el) * np.cos(az)])
    ns = np.stack([blur(n[..., i], BUMP_BLUR, ok) for i in range(3)], -1)
    ns /= np.linalg.norm(ns, axis=-1, keepdims=True) + 1e-9
    # how much of this point's light is sun (from the render vs its sky-only floor): bumps show in sun
    sunny = np.clip((np.exp(sim - np.median(sim[ok])) - 0.6) / 0.8, 0, 1)
    def shade(nn):
        return sunny * np.maximum((nn * L).sum(-1), 0) + 0.35 * (nn[..., 1] * 0.5 + 0.5) + 0.15
    bump = np.clip(np.log(shade(n) / shade(ns)), -0.5, 0.5) * BUMP_GAIN
    q = q + np.where(ok, bump, 0)

    # 4. fine carving detail from the photo divided by the surface's own colour (albedo.jpg): the
    #    carvings' light without the wall's colours (pink pilasters on a white wall). Only the fine
    #    part, and not on glass, metal, plants or people, nor where the colour map calls the surface
    #    near-black (windows, where dividing makes them glow).
    if Path(f'{root}/{pid}/albedo.jpg').exists():
        photo = np.asarray(Image.open(PHOTO_DIR + f'/{pid}.jpg').convert('RGB').resize((W, H), Image.LANCZOS)).astype(np.float32) / 255
        alb = np.asarray(Image.open(f'{root}/{pid}/albedo.jpg').convert('RGB').resize((W, H), Image.LANCZOS)).astype(np.float32) / 255
        la = (alb ** 2.2).mean(-1)
        ls = np.log(np.maximum((photo ** 2.2).mean(-1), 1e-3)) - np.log(np.maximum(la, 1e-3))
        fine = np.clip(ls - blur(ls, DETAIL_BLUR, ok), -DETAIL_MAX, DETAIL_MAX)
        keep = ok & (la > 0.04)
        m = np.asarray(Image.open(f'{root}/{pid}/material.png').convert('RGB'))[..., 1] if Path(f'{root}/{pid}/material.png').exists() else None
        if m is not None:
            if m.shape != (H, W):
                m = np.asarray(Image.fromarray(m).resize((W, H), Image.NEAREST))
            keep &= ~np.isin(m, [3, 4, 5, 6, 7])  # glass, metal, plant, person, sky
        keep = blur(keep.astype(np.float32), 1.5)
        q = q + fine * keep
        print(pid, f'carving detail {np.abs((fine * keep)[ok]).mean():.3f}')
    # 5. light contrast: the photo's light is tone-mapped flat; sunlit faces should be several times
    #    brighter than shaded ones (chosen by eye at Piazza Bologni, Dec 2026)
    med = np.median(q[ok])
    q = med + (q - med) * CONTRAST
    print(pid, f'{save_light(f"{root}/{pid}/opaque-sim.png", lo, q, ok):.3f} mean |log| taken out; bumps {np.abs(bump[ok]).mean():.3f}')


if __name__ == '__main__':
    bake(sys.argv[1], sys.argv[2])
