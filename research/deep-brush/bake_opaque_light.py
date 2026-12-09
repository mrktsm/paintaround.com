"""
The light for opaque paint, per place: opaque.png next to its surface map.

The surface map (light x the wall's own pattern) shows windows, stains and graffiti through
opaque paint, which then reads as see-through ink: we see a film as transparent when the
background's edges carry on through it (Metelli; Adelson & Anderson's X-junctions; Singh &
Anderson's contrast ratio). Here the light is re-explained by the shape of the scene: in every
neighbourhood, the light is fitted as a linear function of the surface's direction and distance
(a guided filter, He et al., guided by normals from distance.f32 and log distance). Carvings,
ledges, steps and big shadows follow the shape and stay; windows, joints and graffiti don't, and go.
The fit blurs cast shadows' edges; sharpen_shadows puts them back where the map has them.

opaque.png: 8-bit grey, 2048x1024, log(surface map luminance / opaque light) as 128 + 63.5 x,
clamped to +-2. The client divides it out of the surface map for opaque tools (ToolRelief.texture).

Then dark materials come out of the light (not_dark_material): the fit still read black railings,
bollards and a graffiti tag's outlines as shadow, and opaque paint over them showed them through.
And the ground around cars and posts keeps its contact shadow (contact_shadows): the fit had a glow there.

  python bake_opaque_light.py DEEP_LAYERS_DIR id [id ...]
  python bake_opaque_light.py --refine DEEP_LAYERS_DIR id [id ...]   (only those last steps, on an
      opaque.png already baked; the one it replaces is kept as opaque-shape.png)

Uses trial_models.py's outputs when a place has them in DEEP_LAYERS_DIR/<id>/trial/
(normals-marigold_normals.png, shading-rgbx.png).
  With Marigold normals there, they replace the normals worked out from distance.f32: much sharper
  (fountain tiers, steps, pilasters), same licence as the lighting model (OpenRAIL++).
  With RGB<->X shading there, also writes opaque-rgbx.png: that shading with whatever in it moves
  together with the surface colour (albedo.jpg) taken out, window by window. Crisper and with less
  of the photo in it than the shape fit at all four test places (Dec 2026), but RGB<->X is under
  Adobe's research licence: the client only uses it with ?light=rgbx.
"""
import json, sys
from pathlib import Path
import numpy as np
from PIL import Image
from scipy.ndimage import distance_transform_edt, gaussian_filter, grey_closing, grey_dilation, grey_erosion, uniform_filter

W, H = 2048, 1024
R, EPS, DEPTH_WEIGHT = 16, 0.01, 1.5
# shadow edges: within SNAP_R px of both a lit and a shaded level at least SNAP_MIN apart (log)
SNAP_R, SNAP_MIN, SNAP_SOFT = 20, 0.5, 0.6


def blur(a, s, valid=None):
    if valid is None:
        return gaussian_filter(a, s, mode=('nearest', 'wrap'))
    num = gaussian_filter(a * valid, s, mode=('nearest', 'wrap'))
    den = gaussian_filter(valid.astype(np.float32), s, mode=('nearest', 'wrap'))
    return num / np.maximum(den, 1e-6)


def box(a, r):
    return uniform_filter(a, size=(2 * r + 1, 2 * r + 1) + (1,) * (a.ndim - 2), mode=('nearest', 'wrap') + ('nearest',) * (a.ndim - 2))


def normals(d):
    y, x = np.mgrid[0:H, 0:W]
    lon = (x + 0.5) / W * 2 * np.pi - np.pi
    lat = np.pi / 2 - (y + 0.5) / H * np.pi
    D = np.stack([np.cos(lat) * np.sin(lon), np.sin(lat), np.cos(lat) * np.cos(lon)], -1)
    valid = d > 0
    P = np.stack([blur(D[..., i] * d, 2.0, valid) for i in range(3)], -1)
    n = np.cross(np.roll(P, -2, 0) - np.roll(P, 2, 0), np.roll(P, -2, 1) - np.roll(P, 2, 1))
    n /= np.linalg.norm(n, axis=-1, keepdims=True) + 1e-9
    n[(n * D).sum(-1) > 0] *= -1
    ld = np.log(np.maximum(d, 1e-3))
    edge = np.abs(np.roll(ld, -3, 1) - np.roll(ld, 3, 1)) + np.abs(np.roll(ld, -3, 0) - np.roll(ld, 3, 0))
    return n, valid, valid & (edge < 0.25)


def guided(guide, p, valid, r, eps):
    """p ~ a . guide + b in every (2r+1)^2 window, over valid pixels only."""
    k = guide.shape[-1]
    v = valid.astype(np.float32)[..., None]
    I = guide * v
    P = (p * valid)[..., None]
    cnt = box(v, r) + 1e-6
    mI, mP = box(I, r) / cnt, box(P, r) / cnt
    mII = box(np.einsum('hwi,hwj->hwij', I, I).reshape(H, W, k * k), r).reshape(H, W, k, k) / cnt[..., None]
    cov = mII - np.einsum('hwi,hwj->hwij', mI, mI) + eps * np.eye(k)
    a = np.linalg.solve(cov, (box(I * P, r) / cnt - mI * mP)[..., None])[..., 0]
    b = mP[..., 0] - (a * mI).sum(-1)
    return (box(a, r) * guide).sum(-1) + box(b[..., None], r)[..., 0]


def sharpen_shadows(q, lo):
    """The fit blurs a cast shadow's edge over ~2R px. Where it fades between a lit and a shaded
    level, put the edge where the surface map has it: each pixel takes the level whose side of the
    middle it is on in the map, softly (SNAP_SOFT), so windows next to a shadow barely move."""
    size = (2 * SNAP_R + 1, 2 * SNAP_R + 1)
    hi, low = grey_dilation(q, size=size, mode='wrap'), grey_erosion(q, size=size, mode='wrap')
    c = np.maximum(hi - low, 1e-3)
    t = np.clip((q - low) / c, 0, 1)
    ts = np.clip((np.clip((blur(lo, 0.7) - low) / c, 0, 1) - 0.5) / SNAP_SOFT + 0.5, 0, 1)
    ts = ts * ts * (3 - 2 * ts)
    # only where the fit itself is fading from one level to the other: a blurred shadow edge falls by
    # about c over 2R px. On a flat stretch (a painted face next to a lit edge) it isn't, and a
    # drawing there would otherwise be snapped back in, line by line.
    gy, gx = np.gradient(q)
    fading = np.clip(np.hypot(gx, gy) * 2 * R / c - 0.5, 0, 1)
    band = np.clip((c - SNAP_MIN) / 0.15, 0, 1) * np.clip(1 - np.abs(t - 0.5) / 0.35, 0, 1) * fading
    return q + band * (low + c * ts - q)


FLAT_BLUR = 10
SIGN = 11  # CLASSES.index('sign') in batch_materials.py


def flat_pictures(root, pid):
    """0..1 where material.png says sign/poster/painting, feathered; None without a material.png."""
    try:
        m = np.asarray(Image.open(f'{root}/{pid}/material.png').convert('RGB'))
    except FileNotFoundError:
        return None
    cls = m[..., 1]
    if cls.shape != (H, W):
        cls = np.asarray(Image.fromarray(cls).resize((W, H), Image.NEAREST))
    return np.clip(blur((cls == SIGN).astype(np.float32), 2) * 1.5, 0, 1)


def model_normals(trial, pid, fallback):
    try:
        n = np.asarray(Image.open(f'{trial}/normals-marigold_normals.png')).astype(np.float32) / 255 * 2 - 1
    except FileNotFoundError:
        return fallback
    bad = np.linalg.norm(n, axis=-1) < 0.5  # no camera saw it
    n[bad] = fallback[bad]
    return n / (np.linalg.norm(n, axis=-1, keepdims=True) + 1e-9)


UNLEAK_R = 8


def without_colour_pattern(ls, albedo_log, r=UNLEAK_R, s=6):
    """ls minus its part that moves with the surface colour's pattern (finer than s px), fitted per window."""
    Ab = albedo_log - blur(albedo_log, s)
    Sb = ls - blur(ls, s)
    one = np.ones_like(Ab)
    cnt = box(one, r)
    mA, mS = box(Ab, r) / cnt, box(Sb, r) / cnt
    a = np.clip((box(Ab * Sb, r) / cnt - mA * mS) / (box(Ab * Ab, r) / cnt - mA * mA + 1e-3), 0, 1.5)
    return ls - box(a, r) / cnt * Ab


SKY, PLANT = 7, 5  # CLASSES.index('sky'), ('plant') in batch_materials.py
LEAF_R, LEAF_EPS = 6, 0.02
AROUND = 4  # px: the level a thin dark line is lifted to at most
THIN = np.array([[0, 1, 1, 1, 0], [1, 1, 1, 1, 1], [1, 1, 1, 1, 1], [1, 1, 1, 1, 1], [0, 1, 1, 1, 0]], bool)


def not_dark_material(q, root, pid):
    """A dark thing isn't a shadow. Two steps, both leaving the sky alone:
    - light that gets darker together with the surface's own colour (albedo.jpg) is that colour, not
      light: without_colour_pattern at two sizes (fine marks; then a bollard, a black car);
    - a thin line much darker than right around it (a tag's outline, a railing's bars, a joint) is a
      mark, not a shadow: shadows are wider than a few px. A rounded closing, softened, faded in by
      how much darker the line is, so a soft shadow edge is left alone and there are no blocks."""
    try:
        alb = np.asarray(Image.open(f'{root}/{pid}/albedo.jpg').convert('RGB').resize((W, H), Image.LANCZOS)).astype(np.float32) / 255
        out = without_colour_pattern(q, np.log(np.maximum((alb ** 2.2).mean(-1), 1e-3)))
        out = without_colour_pattern(out, np.log(np.maximum((alb ** 2.2).mean(-1), 1e-3)), r=16, s=14)
    except FileNotFoundError:
        out = q.copy()
    try:
        cls = np.asarray(Image.open(f'{root}/{pid}/material.png').convert('RGB'))[..., 1]
        if cls.shape != (H, W):
            cls = np.asarray(Image.fromarray(cls).resize((W, H), Image.NEAREST))
        sky = cls == SKY
    except FileNotFoundError:
        cls = None
        sky = np.zeros((H, W), bool)
    # lifted to what's around it at most, never past it: a closing takes the brightest neighbour, and
    # between cobbles or bricks the joints came out lighter than the stones (paint in reverse)
    c = blur(grey_closing(np.where(sky, -9, out), footprint=THIN, mode='wrap'), 1.0)
    c = np.minimum(c, blur(out, AROUND, ~sky))
    t = np.clip((c - out - 0.12) / 0.25, 0, 1)
    # not on the ground: the joints between paving stones are grooves, which paint stays in
    if cls is not None:
        t = t * (1 - np.clip(blur((cls == GROUND).astype(np.float32), 2) * 1.5, 0, 1))
    out = out + t * t * (3 - 2 * t) * (c - out)
    # these may take a mark's detail out, never more than all of it: fitted per window, the colour
    # step overshot on joints (the light brighter in them than on the stones, paint in reverse). Fine
    # detail (finer than AROUND px) keeps the sign it had and at most its size; broader lifts stay
    base, base_q = blur(out, AROUND, ~sky), blur(q, AROUND, ~sky)
    dq = q - base_q
    out = base + np.clip(out - base, np.minimum(dq, 0), np.maximum(dq, 0))
    # leaves: the gaps between them aren't shade on a coat of paint over the tree. Smoothed along the
    # tree's shape (log distance as the guide), so a trunk keeps its outline and roundness
    try:
        d = np.fromfile(f'{root}/{pid}/distance.f32', np.float32).reshape(H, W)
        ld = np.log(np.maximum(d, 1e-3))[..., None] * 4
        plant = np.clip(blur((cls == PLANT).astype(np.float32), 2) * 1.5, 0, 1) if cls is not None else 0
        out = out * (1 - plant) + guided(ld, out, ~sky, LEAF_R, LEAF_EPS) * plant
    except (FileNotFoundError, NameError):
        pass
    return np.where(sky, q, out)


GROUND, STANDING = 2, (4, 6, 10, 11)  # batch_materials.py: ground; metal, person, wood, sign
CONTACT_R = 20


def contact_shadows(q, lo, root, pid):
    """The ground right around what stands on it (a car, a bollard, a post) keeps the surface map's
    own light: the shape fit can't explain the shade of something blocking the sky, so it took the
    darkening under a car out and left bright speckle along its edge, a glow around every car.
    Fades back to the fit over CONTACT_R px. Found by material: where a car meets the road there's
    no jump in depth to find it by."""
    try:
        cls = np.asarray(Image.open(f'{root}/{pid}/material.png').convert('RGB'))[..., 1]
    except FileNotFoundError:
        return q
    if cls.shape != (H, W):
        cls = np.asarray(Image.fromarray(cls).resize((W, H), Image.NEAREST))
    t = np.clip(distance_transform_edt(~np.isin(cls, STANDING)) / CONTACT_R, 0, 1)
    keep = (cls == GROUND) * (1 - t * t * (3 - 2 * t))
    return q + keep * (lo - q)


def save_light(path, lo, q, ok):
    x = (lo - q) * blur(ok.astype(np.float32), 2)
    Image.fromarray(np.clip(np.round(128 + 63.5 * x), 0, 255).astype(np.uint8), 'L').save(path, optimize=True)
    return np.abs(x[ok]).mean()


def bake(root, pid):
    trial = f'{root}/{pid}/trial'
    meta = json.load(open(f'{root}/{pid}/meta.json'))
    variant = __import__('os').environ.get('DEPTH')  # e.g. moge2: distance-moge2.f32 -> opaque-moge2.png
    suffix = '-' + variant if variant else ''
    d = np.fromfile(f'{root}/{pid}/distance{suffix}.f32', np.float32).reshape(H, W)
    surface = meta.get('surface') or Path(f'{root}/{pid}').glob('surface-*.f16').__next__().name  # older meta.json lack it
    s = np.fromfile(f'{root}/{pid}/{surface}', np.float16).astype(np.float32).reshape(H, W, 3)
    n, valid, ok = normals(d)
    n = model_normals(trial, pid, n)
    lo = np.log(np.maximum(s.mean(-1), 1e-3))
    ld = np.log(np.maximum(d, 1e-3))
    # Pictures are flat: the depth model reads a mural's arches and faces as relief, and the light
    # would follow them. Where segmentation saw a sign, poster or painting (material.png), use the
    # shape smoothed far past any drawing on it.
    flat = flat_pictures(root, pid)
    if flat is not None:
        n_s = np.stack([blur(n[..., i], FLAT_BLUR, ok) for i in range(3)], -1)
        n_s /= np.linalg.norm(n_s, axis=-1, keepdims=True) + 1e-9
        n = n * (1 - flat[..., None]) + n_s * flat[..., None]
        ld = ld * (1 - flat) + blur(ld, FLAT_BLUR, ok) * flat
    guide = np.concatenate([n, (ld * DEPTH_WEIGHT)[..., None]], -1)
    q = contact_shadows(not_dark_material(sharpen_shadows(guided(guide, lo, ok, R, EPS), lo), root, pid), lo, root, pid)
    # where the shape is unknown (sky, depth edges): leave the surface map as it is
    print(pid, f'{save_light(f"{root}/{pid}/opaque{suffix}.png", lo, q, ok):.3f} mean |log| taken out')
    if variant:
        return
    if Path(f'{trial}/shading-rgbx.png').exists():
        ls = (np.asarray(Image.open(f'{trial}/shading-rgbx.png')).astype(np.float32) - 200) / 40
        ls = np.where(ok, ls - np.median(ls[ok]) + np.median(lo[ok]), lo)
        alb = np.asarray(Image.open(f'{root}/{pid}/albedo.jpg').convert('RGB').resize((W, H), Image.LANCZOS)).astype(np.float32) / 255
        q2 = without_colour_pattern(ls, np.log(np.maximum((alb ** 2.2).mean(-1), 1e-3)))
        print(pid, f'rgbx: {save_light(f"{root}/{pid}/opaque-rgbx.png", lo, q2, ok):.3f} mean |log| taken out')


def refine(root, pid):
    """not_dark_material on an opaque.png already baked (no depth, normals or models needed)."""
    meta = json.load(open(f'{root}/{pid}/meta.json')) if Path(f'{root}/{pid}/meta.json').exists() else {}
    surface = meta.get('surface') or Path(f'{root}/{pid}').glob('surface-*.f16').__next__().name
    s = np.fromfile(f'{root}/{pid}/{surface}', np.float16).astype(np.float32).reshape(H, W, 3)
    lo = np.log(np.maximum(s.mean(-1), 1e-3))
    old, keep = Path(f'{root}/{pid}/opaque.png'), Path(f'{root}/{pid}/opaque-shape.png')
    if not keep.exists():
        keep.write_bytes(old.read_bytes())
    x = (np.asarray(Image.open(keep)).astype(np.float32) - 128) / 63.5
    q2 = contact_shadows(not_dark_material(lo - x, root, pid), lo, root, pid)
    x2 = np.where(x == 0, 0, lo - q2)  # still nothing where the bake left the surface map as it is
    old.unlink()  # a new file: the deploys hardlink the old one
    Image.fromarray(np.clip(np.round(128 + 63.5 * x2), 0, 255).astype(np.uint8), 'L').save(old, optimize=True)
    print(pid, f'refined: {np.abs(x2 - x).mean():.3f} mean |log| changed')


if __name__ == '__main__':
    if sys.argv[1] == '--refine':
        for pid in sys.argv[3:]:
            refine(sys.argv[2], pid)
    else:
        for pid in sys.argv[2:]:
            bake(sys.argv[1], pid)
