"""Prototype: light a place's 3D (from distance.f32) with a sun and a sky, as if it were all one colour.
  python sim.py DEEP_LAYERS_DIR PHOTO_DIR id
Writes ../trial/<id>-sim.jpg (photo | lighting map | simulated light | yellow under each) and
../trial/<id>/sim.f32 (log light, half res).
"""
import json, sys, time
from pathlib import Path
import numpy as np
from PIL import Image
sys.path.insert(0, '/Users/markotsymbaluk/Desktop/paintaround-gestures/research/deep-brush')
import bake_opaque_light as B

root, photos, pid = sys.argv[1:4]
W, H = B.W, B.H


def dirs(h, w):
    y, x = np.mgrid[0:h, 0:w]
    lon = (x + 0.5) / w * 2 * np.pi - np.pi
    lat = np.pi / 2 - (y + 0.5) / h * np.pi
    return np.stack([np.cos(lat) * np.sin(lon), np.sin(lat), np.cos(lat) * np.cos(lon)], -1)


def to_px(v, h, w):
    r = np.linalg.norm(v, axis=-1)
    u = (np.arctan2(v[..., 0], v[..., 2]) / (2 * np.pi) + 0.5) * w
    lat = np.arcsin(np.clip(v[..., 1] / np.maximum(r, 1e-9), -1, 1))
    y = (0.5 - lat / np.pi) * h
    return np.clip(y.astype(int), 0, h - 1), (u.astype(int)) % w, r


def down(a, f):
    h, w = a.shape[:2]
    return a.reshape(h // f, f, w // f, f, *a.shape[2:]).mean((1, 3))


T = np.geomspace(0.15, 120, 56)


def visible(P, n, L, dmap):
    """1 where the ray from each point P along L (per point or one direction) gets out to the sky."""
    h, w = dmap.shape
    d0 = np.linalg.norm(P, axis=-1)
    start = P + n * (0.01 * d0 + 0.05)[..., None]
    vis = np.ones(P.shape[:-1], np.float32)
    for t in T:
        S = start + L * t
        yy, xx, r = to_px(S, h, w)
        dm = dmap[yy, xx]
        hit = (dm > 0) & (dm < r * 0.985) & (r - dm < 0.6 * dm + 3)
        vis = np.where(hit, 0, vis)
    return vis


meta = json.load(open(f'{root}/{pid}/meta.json'))
d = np.fromfile(f'{root}/{pid}/' + __import__('os').environ.get('DF', 'distance.f32'), np.float32).reshape(H, W)
surface = meta.get('surface') or next(Path(f'{root}/{pid}').glob('surface-*.f16')).name
s = np.fromfile(f'{root}/{pid}/{surface}', np.float16).astype(np.float32).reshape(H, W, 3)
lo_full = np.log(np.maximum(s.mean(-1), 1e-3))
n_full, valid_full, ok_full = B.normals(d)
n_full = B.model_normals(f'{root}/{pid}/trial', pid, n_full)
photo = np.asarray(Image.open(f'{photos}/{pid}.jpg').convert('RGB').resize((W, H), Image.LANCZOS)).astype(np.float32) / 255

F = 2  # half res
h, w = H // F, W // F
D = dirs(h, w)
dd = d[F // 2::F, F // 2::F]
valid = dd > 0
P = D * dd[..., None]
n = down(n_full, F); n /= np.linalg.norm(n, axis=-1, keepdims=True) + 1e-9
lo = down(lo_full, F)
ok = down(ok_full.astype(np.float32), F) > 0.99

# ---- the sun: brightest part of the photo's sky, else searched
lum = (photo ** 2.2).mean(-1)
sky = d <= 0
L_sky = None
if sky.any():
    b = B.blur(lum * sky, 6) / np.maximum(B.blur(sky.astype(np.float32), 6), 1e-3)
    b[~sky] = 0
    iy, ix = np.unravel_index(np.argmax(b), b.shape)
    peak, med = b[iy, ix], np.median(lum[sky])
    Dfull = dirs(H, W)
    L_sky = Dfull[iy, ix]
    print(f'brightest sky: elev {np.degrees(np.arcsin(L_sky[1])):.0f} az {np.degrees(np.arctan2(L_sky[0], L_sky[2])):.0f}  peak/median {peak / med:.1f}')

# search: which sun's shading + shadows explains the lighting map best (quarter res)
f2 = 4
P4 = P[::2, ::2]; n4 = n[::2, ::2]; lo4 = lo[::2, ::2]; ok4 = ok[::2, ::2]; d4 = dd  # dmap stays half res
ambient4 = np.clip(n4[..., 1] * 0.5 + 0.5, 0, 1)


def fit(sun, amb, target, m):
    A = np.stack([sun[m], amb[m], np.ones(m.sum())], 1)
    t = np.exp(target[m])
    coef, *_ = np.linalg.lstsq(A, t, rcond=None)
    coef[:2] = np.maximum(coef[:2], 0)
    model = np.log(np.maximum(sun * coef[0] + amb * coef[1] + max(coef[2], 0) + 1e-3, 1e-3))
    return np.corrcoef(model[m], target[m])[0, 1], coef, model


t0 = time.time()
cands = []
for el in range(10, 80, 10):
    for az in range(0, 360, 15):
        e, a = np.radians(el), np.radians(az)
        L = np.array([np.cos(e) * np.sin(a), np.sin(e), np.cos(e) * np.cos(a)])
        sun = np.maximum((n4 * L).sum(-1), 0) * visible(P4, n4, L, d4)
        cands.append((fit(sun, ambient4, lo4, ok4 & (d4[::2, ::2] > 0))[0], el, az, L))
if L_sky is not None:
    sun = np.maximum((n4 * L_sky).sum(-1), 0) * visible(P4, n4, L_sky, d4)
    rho_sky = fit(sun, ambient4, lo4, ok4)[0]
    print(f'sky sun scores {rho_sky:.3f}')
cands.sort(key=lambda c: -c[0])
print(f'search {time.time() - t0:.0f}s; best', [(round(c[0], 3), c[1], c[2]) for c in cands[:4]])
best = cands[0]
L = best[3]
if L_sky is not None and rho_sky > best[0] - 0.02:
    L = L_sky; print('using the sky sun')

# ---- full render at half res: sun with shadows + sky seen from each point
t0 = time.time()
sunvis = visible(P, n, L, dd)
sun = np.maximum((n * L).sum(-1), 0) * sunvis
rng = np.random.default_rng(0)
K = 20
skyv = np.zeros((h, w), np.float32)
for k in range(K):  # cosine-weighted directions around each normal
    u1, u2 = (k + 0.5) / K, (k * 0.618034) % 1
    r_, ph = np.sqrt(u1), 2 * np.pi * u2
    t1 = np.cross(n, np.array([0, 1, 0.0001])); t1 /= np.linalg.norm(t1, axis=-1, keepdims=True) + 1e-9
    t2 = np.cross(n, t1)
    v = n * np.sqrt(1 - u1) + t1 * (r_ * np.cos(ph)) + t2 * (r_ * np.sin(ph))
    up = np.clip(v[..., 1] * 0.6 + 0.4, 0.1, 1)  # the sky's brighter overhead
    skyv += visible(P, n, v, dd) * up / K
print(f'render {time.time() - t0:.0f}s')
m = ok & valid
rho, coef, model = fit(sun, skyv, lo, m)
print(f'{pid}: sun elev {np.degrees(np.arcsin(L[1])):.0f} az {np.degrees(np.arctan2(L[0], L[2])):.0f}; fit to lighting map {rho:.3f}; sun {coef[0]:.3f} sky {coef[1]:.3f} const {coef[2]:.3f}')
model = np.where(valid, model, lo)
Path(f'../trial/{pid}').mkdir(parents=True, exist_ok=True)
model.astype(np.float32).tofile(f'../trial/{pid}/sim.f32')

# ---- picture
def tone(x):  # log light -> grey
    return np.clip(np.exp(x - np.median(x[m])) * 0.45, 0, 1) ** (1 / 2.2)
ph = down(photo, F)
yellow = np.array([1.0, 0.78, 0.0]) ** 2.2
rows = [ph,
        np.repeat(tone(lo)[..., None], 3, -1),
        np.repeat(tone(model)[..., None], 3, -1),
        np.where(valid[..., None], np.clip(yellow * np.exp(lo - np.median(lo[m]))[..., None] * 0.8, 0, 1) ** (1 / 2.2), ph),
        np.where(valid[..., None], np.clip(yellow * np.exp(model - np.median(model[m]))[..., None] * 0.8, 0, 1) ** (1 / 2.2), ph)]
img = np.concatenate([r[h // 6: h * 5 // 6] for r in rows], 0)
Image.fromarray((img * 255).astype(np.uint8)).save(f'../trial/{pid}-sim' + __import__('os').environ.get('TAG', '') + '.jpg', quality=85)
