"""
Experiment: the light for opaque paint is the photo's own light (opaque-photo.png; ?light=photo).

The light models (bake_opaque_light.py, bake_sim_light.py) work the light out from rough 3D: their
shadows come out soft and in slightly the wrong places, and paint shaded by them reads as a texture
on top of the colour rather than paint in the scene (Piazza Bologni, Dec 2026). The photo's own
brightness has the real shadows, edges and patches of sun.

But the photo is dark where the surface itself is dark (a brown wooden door, stains, signs), not only
where it's in shade, and opaque paint would look thin there. So where the surface colour map
(albedo.jpg, Marigold) says the surface is darker than the place's typical surface, the light is
raised by that much (at most x3.3); in shade the colour map stays bright, so real shadows are kept.

  python bake_photo_light.py DEEP_LAYERS_DIR PHOTO_DIR id [id ...]
"""
import json, os, sys
from pathlib import Path
import numpy as np
from PIL import Image
from bake_opaque_light import W, H, blur, normals, save_light

MAX_LIFT = 1.2  # log: how much a dark surface's light may be raised
SMOOTH_PASSES, SMOOTH_RANGE, SMOOTH_PX = 4, 0.35, 7
FORM_BLUR, FORM_MAX = 12, 0.7  # px, log: the shape's own shading, finer than this blur  # steps smaller than ~0.35 log are texture


def bake(root, photos, pid):
    meta = json.load(open(f'{root}/{pid}/meta.json'))
    surface = meta.get('surface') or next(Path(f'{root}/{pid}').glob('surface-*.f16')).name
    s = np.fromfile(f'{root}/{pid}/{surface}', np.float16).astype(np.float32).reshape(H, W, 3)
    lo = np.log(np.maximum(s.mean(-1), 1e-3))
    d = np.fromfile(f'{root}/{pid}/distance.f32', np.float32).reshape(H, W)
    _, _, ok = normals(d)
    photo = np.asarray(Image.open(f'{photos}/{pid}.jpg').convert('RGB').resize((W, H), Image.LANCZOS)).astype(np.float32) / 255
    q = np.log(np.maximum((photo ** 2.2) @ np.array([0.2126, 0.7152, 0.0722]), 1e-4))
    lift = np.zeros((H, W), np.float32)
    if Path(f'{root}/{pid}/albedo.jpg').exists():
        alb = np.asarray(Image.open(f'{root}/{pid}/albedo.jpg').convert('RGB').resize((W, H), Image.LANCZOS)).astype(np.float32) / 255
        la = np.log(np.maximum((alb ** 2.2) @ np.array([0.2126, 0.7152, 0.0722]), 1e-4))
        lift = np.clip(np.median(la[ok]) - la, -float(os.environ.get('MAX_DROP', 0)), float(os.environ.get('MAX_LIFT', MAX_LIFT)))
        lift = blur(lift, 1.0, ok)
    q = q + lift
    # keep only big steps (shadow edges, sun patches); smooth away the stone's texture and small
    # stains inside them, which made the paint look see-through (edge-preserving, repeated)
    import cv2
    for _ in range(SMOOTH_PASSES):
        q = cv2.bilateralFilter(q.astype(np.float32), 0, SMOOTH_RANGE, SMOOTH_PX)
    # form: smoothing leaves flat blocks of sun and shade, so columns don't round. Light the surface
    # directions (MoGe-2's, sharp) by the sun (SUN="elev,az", as sim.py found it) where the photo is
    # sunlit, by the sky where it's in shade, and add how much that varies around its neighbourhood
    npath = Path(f'{root}/{pid}/trial/' + os.environ.get('NORMALS', 'normals-moge2.png'))
    if npath.exists() and os.environ.get('SUN'):
        n = np.asarray(Image.open(npath).convert('RGB')).astype(np.float32) / 255 * 2 - 1
        n = np.stack([blur(n[..., i], 1.0, ok) for i in range(3)], -1)
        n /= np.linalg.norm(n, axis=-1, keepdims=True) + 1e-9
        el, az = (np.radians(float(v)) for v in os.environ['SUN'].split(','))
        L = np.array([np.cos(el) * np.sin(az), np.sin(el), np.cos(el) * np.cos(az)])
        sunny = np.clip((q - np.percentile(q[ok], 40)) / 0.8, 0, 1)
        shade = sunny * (np.maximum((n * L).sum(-1), 0) * 0.8 + 0.2) + (1 - sunny) * (0.55 + 0.45 * n[..., 1])
        form = np.log(np.maximum(shade, 0.05))
        form = np.clip((form - blur(form, FORM_BLUR, ok)) * float(os.environ.get('FORM_GAIN', 1)), -FORM_MAX, FORM_MAX)
        q = q + form * ok
        print(pid, f'form {np.abs(form[ok]).mean():.3f}')
    q = q + np.median((lo - q)[ok])  # same overall level as the surface map
    print(pid, f'{save_light(f"{root}/{pid}/opaque-{os.environ.get('TAG', 'photo')}.png", lo, q, ok):.3f} mean |log| from the surface map; dark surfaces lifted {lift[ok].mean():.3f}')


if __name__ == '__main__':
    for pid in sys.argv[3:]:
        bake(sys.argv[1], sys.argv[2], pid)
