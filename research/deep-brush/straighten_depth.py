"""
Straighten a place's 3D: distance.f32 -> distance-straight.f32 (same units and format).

Depth guessed from one photo bends the world: the ground rises into a shallow bowl a few tens of
metres out (0.5-0.8 m by 25-40 m at three of the four Palermo test places), which squashes the
distance, and building fronts come out wavy. Two fixes:

1. Ground. The ground plane is fitted where the depth is reliable (the nearby ground, under 8 m), and
   every distance is remapped by one curve (log distance -> log distance, rising) that puts the far
   ground on that plane too. One curve for all pixels, so walls stay standing on the ground.
2. Walls. Building fronts are found as vertical planes (sequential RANSAC on the points seen from
   above, each candidate a point and its own normal) and the points on them are moved onto them;
   only the fine relief (cornices, mouldings, frames: log distance minus its blur) is kept.

Ground and walls come from material.png (batch_materials.py) where a place has one, else from the
normals alone.

  python straighten_depth.py DEEP_LAYERS_DIR id [id ...]
"""
import json, sys
from pathlib import Path
import numpy as np
from PIL import Image
from bake_opaque_light import W, H, blur, normals

CAM = 1.7  # m: the camera's height, which fixes the scale
GROUND, PLANT, PERSON, METAL, SKY = 2, 5, 6, 4, 7  # batch_materials.CLASSES
NEAR = 8.0  # m: ground nearer than this fixes the plane
SECTOR = 15  # degrees around the camera
MIN_GAIN, MAX_GAIN = 0.8, 1.35  # how far a distance may move
RELIEF_BLUR, RELIEF_MAX = 4, 0.08


def directions():
    y, x = np.mgrid[0:H, 0:W]
    lon = (x + 0.5) / W * 2 * np.pi - np.pi
    lat = np.pi / 2 - (y + 0.5) / H * np.pi
    return np.stack([np.cos(lat) * np.sin(lon), np.sin(lat), np.cos(lat) * np.cos(lon)], -1), lat


def classes(root, pid):
    try:
        m = np.asarray(Image.open(f'{root}/{pid}/material.png').convert('RGB'))[..., 1]
    except FileNotFoundError:
        return None
    return m if m.shape == (H, W) else np.asarray(Image.fromarray(m).resize((W, H), Image.NEAREST))


def fit_ground(P, mask):
    """y = a x + b z + c over the masked points, reweighted against outliers (kerbs, steps)."""
    x, y, z = P[mask].T
    A = np.stack([x, z, np.ones_like(x)], 1)
    w = np.ones_like(x)
    for _ in range(6):
        coef, *_ = np.linalg.lstsq(A * w[:, None], y * w, rcond=None)
        r = y - A @ coef
        w = 1 / np.maximum(np.abs(r) / 0.05, 1)
    return coef


def remap_curve(d_pred, d_true):
    """Rising piecewise-linear curve in log distance, medians per bin, slopes kept sane."""
    lp, lt = np.log(d_pred), np.log(d_true)
    edges = np.quantile(lp, np.linspace(0, 1, 25))
    xs, ys = [], []
    for a, b in zip(edges[:-1], edges[1:]):
        s = (lp >= a) & (lp <= b)
        if s.sum() > 100:
            xs.append(np.median(lp[s])); ys.append(np.median(lt[s]))
    xs, ys = np.array(xs), np.array(ys)
    # rising, with slopes between 0.7 and 2.5
    for i in range(1, len(xs)):
        dx = max(xs[i] - xs[i - 1], 1e-6)
        ys[i] = np.clip(ys[i], ys[i - 1] + 0.7 * dx, ys[i - 1] + 2.5 * dx)
    # beyond the data: carry on with the slope of its last stretch (at most 2), and identity-offset below
    def f(l):
        out = np.interp(l, xs, ys)
        hi = l > xs[-1]
        slope = np.clip((ys[-1] - ys[-4]) / max(xs[-1] - xs[-4], 1e-6), 1.0, 2.0)
        out[hi] = ys[-1] + slope * (l[hi] - xs[-1])
        lo = l < xs[0]
        out[lo] = ys[0] + (l[lo] - xs[0])
        return out
    return f


def find_walls(P, n, cand, rng, max_planes=14):
    """Vertical planes (unit horizontal normal (nx, nz), offset c: nx x + nz z = c), biggest first."""
    idx = np.flatnonzero(cand.ravel()[::1])
    sub = idx[rng.permutation(len(idx))[:60000]]
    xz = P.reshape(-1, 3)[sub][:, [0, 2]]
    nz = n.reshape(-1, 3)[sub][:, [0, 2]]
    nz /= np.linalg.norm(nz, axis=1, keepdims=True) + 1e-9
    dist = np.linalg.norm(xz, axis=1)
    left = np.ones(len(sub), bool)
    planes = []
    for _ in range(max_planes):
        pool = np.flatnonzero(left)
        if len(pool) < 0.015 * len(sub):
            break
        best = None
        for k in rng.choice(pool, size=min(500, len(pool)), replace=False):
            nn = nz[k]; c = nn @ xz[k]
            r = np.abs(xz[pool] @ nn - c)
            inl = (r < 0.6 + 0.05 * dist[pool]) & (nz[pool] @ nn > 0.8)
            if best is None or inl.sum() > best[0]:
                best = (inl.sum(), nn, c)
        cnt, nn, c = best
        if cnt < 0.015 * len(sub):
            break
        # refine: principal direction of the inliers' footprint
        r = np.abs(xz[pool] @ nn - c)
        inl = pool[(r < 0.6 + 0.05 * dist[pool]) & (nz[pool] @ nn > 0.8)]
        q = xz[inl]; mu = q.mean(0)
        _, _, vt = np.linalg.svd(q - mu, full_matrices=False)
        n2 = vt[1] * np.sign(vt[1] @ nn)
        planes.append((n2, n2 @ mu, len(inl)))
        left[inl] = False
    return planes


def straighten(root, pid, rng=np.random.default_rng(0)):
    d = np.fromfile(f'{root}/{pid}/distance.f32', np.float32).reshape(H, W)
    valid = d > 0
    D, lat = directions()
    cls = classes(root, pid)
    n0, _, ok0 = normals(d)

    # scale: the camera CAM above the ground straight below it
    below = valid & (lat < np.radians(-60))
    k = CAM / -np.median((D[..., 1] * d)[below])
    dm = d * k
    P = D * dm[..., None]
    ground = valid & (lat < np.radians(-2)) & ((cls == GROUND) if cls is not None else (n0[..., 1] > 0.85))
    hd = np.hypot(P[..., 0], P[..., 2])
    a, b, c = fit_ground(P, ground & (hd < NEAR) & ok0)
    # where each ground ray meets that plane
    den = D[..., 1] - a * D[..., 0] - b * D[..., 2]
    t = np.where(den < -1e-3, c / np.minimum(den, -1e-3), 0)
    use = ground & ok0 & (t > 0.5) & (t < 150)
    f = remap_curve(dm[use], t[use])
    # per direction: the bend differs around the camera. A wall and the ground at its foot share a
    # direction, so they move together. Sectors with too little ground use the overall curve.
    lon = np.arctan2(D[..., 0], D[..., 2])
    lgrid = np.linspace(np.log(0.3), np.log(400), 96)
    base = f(lgrid)
    tables = []
    for az in np.radians(np.arange(0, 360, SECTOR)):
        near = np.abs(np.angle(np.exp(1j * (lon - az)))) < np.radians(SECTOR)
        sel = use & near
        tables.append(remap_curve(dm[sel], t[sel])(lgrid) if sel.sum() > 3000 else base)
    tab = np.array(tables)
    tab = (np.roll(tab, 1, 0) + 2 * tab + np.roll(tab, -1, 0)) / 4
    tab = lgrid + np.clip(tab - lgrid, np.log(MIN_GAIN), np.log(MAX_GAIN))
    sec = (lon % (2 * np.pi)) / np.radians(SECTOR)
    i0 = np.floor(sec).astype(int) % len(tab); i1 = (i0 + 1) % len(tab); fr = sec - np.floor(sec)
    ld = np.log(np.maximum(dm, 1e-3))
    g = np.clip((ld - lgrid[0]) / (lgrid[1] - lgrid[0]), 0, len(lgrid) - 1.001)
    j = g.astype(int); gf = g - j
    def look(i):
        return tab[i, j] * (1 - gf) + tab[i, j + 1] * gf
    d1 = np.where(valid, np.exp(look(i0) * (1 - fr) + look(i1) * fr), 0)

    # walls on the remapped 3D
    P = D * d1[..., None]
    n1, _, ok1 = normals(d1)
    wallish = valid & ok1 & (np.abs(n1[..., 1]) < 0.3) & (lat > np.radians(-40))
    if cls is not None:
        wallish &= ~np.isin(cls, [GROUND, PLANT, PERSON, METAL, SKY])
    planes = find_walls(P, n1, wallish, rng)
    l1 = np.log(np.maximum(d1, 1e-3))
    relief = np.clip(l1 - blur(l1, RELIEF_BLUR, valid), -RELIEF_MAX, RELIEF_MAX)
    best_r = np.full((H, W), np.inf); best_t = np.zeros((H, W))
    dist = np.hypot(P[..., 0], P[..., 2])
    for nn, cc, _ in planes:
        dn = D[..., 0] * nn[0] + D[..., 2] * nn[1]
        tp = np.where(np.abs(dn) > 1e-3, cc / np.where(np.abs(dn) > 1e-3, dn, 1), 0)
        r = np.abs(P[..., 0] * nn[0] + P[..., 2] * nn[1] - cc)
        fits = wallish & (tp > 0.3) & (r < 0.8 + 0.07 * dist) & ((n1[..., 0] * nn[0] + n1[..., 2] * nn[1]) > 0.7) & (r < best_r)
        best_r = np.where(fits, r, best_r); best_t = np.where(fits, tp, best_t)
    snap = best_t > 0
    soft = np.clip(blur(snap.astype(np.float32), 1.5) * 1.3, 0, 1) * snap
    l2 = np.where(snap, np.log(np.maximum(best_t, 1e-3)) + relief, l1)
    out = np.where(valid, np.exp(l1 * (1 - soft) + l2 * soft) / k, 0).astype(np.float32)
    out.tofile(f'{root}/{pid}/distance-straight.f32')
    print(f'{pid}: ground plane tilt {np.degrees(np.arctan(np.hypot(a, b))):.1f} deg, camera {-c:.2f} m; '
          f'far ground x{np.exp(np.interp(np.log(30), lgrid, base)) / 30:.2f} at 30 m (overall); {len(planes)} walls, '
          f'{snap.sum() / valid.sum():.0%} of the 3D snapped onto them')
    return out


if __name__ == '__main__':
    for pid in sys.argv[2:]:
        straighten(sys.argv[1], pid)
