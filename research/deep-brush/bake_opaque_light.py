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

  python bake_opaque_light.py DEEP_LAYERS_DIR id [id ...]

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
from scipy.ndimage import gaussian_filter, grey_dilation, grey_erosion, uniform_filter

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


def without_colour_pattern(ls, albedo_log):
    """ls minus its part that moves with the surface colour's fine pattern, fitted per window."""
    Ab = albedo_log - blur(albedo_log, 6)
    Sb = ls - blur(ls, 6)
    one = np.ones_like(Ab)
    cnt = box(one, UNLEAK_R)
    mA, mS = box(Ab, UNLEAK_R) / cnt, box(Sb, UNLEAK_R) / cnt
    a = np.clip((box(Ab * Sb, UNLEAK_R) / cnt - mA * mS) / (box(Ab * Ab, UNLEAK_R) / cnt - mA * mA + 1e-3), 0, 1.5)
    return ls - box(a, UNLEAK_R) / cnt * Ab


def save_light(path, lo, q, ok):
    x = (lo - q) * blur(ok.astype(np.float32), 2)
    Image.fromarray(np.clip(np.round(128 + 63.5 * x), 0, 255).astype(np.uint8), 'L').save(path, optimize=True)
    return np.abs(x[ok]).mean()


def bake(root, pid):
    trial = f'{root}/{pid}/trial'
    meta = json.load(open(f'{root}/{pid}/meta.json'))
    variant = __import__('os').environ.get('DEPTH')  # e.g. moge2: distance-moge2.f32 -> opaque-moge2.png
    d = np.fromfile(f'{root}/{pid}/distance{"-" + variant if variant else ""}.f32', np.float32).reshape(H, W)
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
    q = sharpen_shadows(guided(guide, lo, ok, R, EPS), lo)
    # where the shape is unknown (sky, depth edges): leave the surface map as it is
    print(pid, f'{save_light(f"{root}/{pid}/opaque{"-" + variant if variant else ""}.png", lo, q, ok):.3f} mean |log| taken out')
    if variant:
        return
    if Path(f'{trial}/shading-rgbx.png').exists():
        ls = (np.asarray(Image.open(f'{trial}/shading-rgbx.png')).astype(np.float32) - 200) / 40
        ls = np.where(ok, ls - np.median(ls[ok]) + np.median(lo[ok]), lo)
        alb = np.asarray(Image.open(f'{root}/{pid}/albedo.jpg').convert('RGB').resize((W, H), Image.LANCZOS)).astype(np.float32) / 255
        q2 = without_colour_pattern(ls, np.log(np.maximum((alb ** 2.2).mean(-1), 1e-3)))
        print(pid, f'rgbx: {save_light(f"{root}/{pid}/opaque-rgbx.png", lo, q2, ok):.3f} mean |log| taken out')


if __name__ == '__main__':
    for pid in sys.argv[2:]:
        bake(sys.argv[1], pid)
