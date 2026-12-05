"""Sharper 360 depth: MoGe-2 on many narrow views (45 deg), aligned to a wide-view merge (90 deg).
  python sharp_depth.py PHOTO OUT_DIR
Writes OUT_DIR/distance-wide.f32, distance-sharp.f32 (2048x1024 float32 metres, 0 = sky),
normals-sharp.png (world, y up, camera-facing)."""
import sys, time
import numpy as np, cv2, torch
from PIL import Image
W, H = 2048, 1024

def basis(yaw, pitch):
    lon, lat = np.radians(yaw), np.radians(pitch)
    f = np.array([np.cos(lat) * np.sin(lon), np.sin(lat), np.cos(lat) * np.cos(lon)])
    r = np.array([np.cos(lon), 0, -np.sin(lon)])
    return f, r, np.cross(f, r)

def render(photo, yaw, pitch, hfov, vw, vh):
    f, r, up = basis(yaw, pitch); s = np.tan(np.radians(hfov) / 2)
    xx, yy = np.meshgrid(np.arange(vw), np.arange(vh))
    rx = ((xx + .5) / vw * 2 - 1) * s; uy = (1 - (yy + .5) / vh * 2) * s * vh / vw
    rays = f + rx[..., None] * r + uy[..., None] * up; rays /= np.linalg.norm(rays, axis=-1, keepdims=True)
    sx = ((np.arctan2(rays[..., 0], rays[..., 2]) / (2 * np.pi) + .5) * photo.shape[1] - .5) % photo.shape[1]
    sy = (.5 - np.arcsin(np.clip(rays[..., 1], -1, 1)) / np.pi) * photo.shape[0] - .5
    return cv2.remap(photo, sx.astype(np.float32), sy.astype(np.float32), cv2.INTER_CUBIC, borderMode=cv2.BORDER_WRAP)

y, x = np.mgrid[0:H, 0:W]
LON = (x + .5) / W * 2 * np.pi - np.pi; LAT = np.pi / 2 - (y + .5) / H * np.pi
DIRS = np.stack([np.cos(LAT) * np.sin(LON), np.sin(LAT), np.cos(LAT) * np.cos(LON)], -1)

def to_pano(yaw, pitch, hfov, vw, vh, img, interp=cv2.INTER_LINEAR):
    """a view's per-pixel values -> panorama, and a weight (centre-heavy, 0 outside)"""
    f, r, up = basis(yaw, pitch); s = np.tan(np.radians(hfov) / 2)
    z = DIRS @ f; xs = (DIRS @ r) / np.maximum(z, 1e-6) / s; ys = (DIRS @ up) / np.maximum(z, 1e-6) / (s * vh / vw)
    inside = (z > .1) & (np.abs(xs) < .97) & (np.abs(ys) < .97)
    px = ((xs + 1) / 2 * vw - .5).astype(np.float32); py = ((1 - ys) / 2 * vh - .5).astype(np.float32)
    out = cv2.remap(img.astype(np.float32), px, py, interp, borderMode=cv2.BORDER_REPLICATE)
    w = np.where(inside, ((1 - np.abs(xs)) * (1 - np.abs(ys))) ** 1.5 + 1e-4, 0)
    return out, w

from moge.model.v2 import MoGeModel
model = MoGeModel.from_pretrained('Ruicheng/moge-2-vitl-normal').cuda().eval()

def infer(img, hfov):
    t = torch.tensor(img / 255, dtype=torch.float32, device='cuda').permute(2, 0, 1)
    with torch.inference_mode():
        o = model.infer(t, fov_x=hfov)
    p = o['points'].float().cpu().numpy(); d = np.linalg.norm(p, axis=-1)
    m = o['mask'].cpu().numpy() if 'mask' in o else np.isfinite(d)
    n = o['normal'].float().cpu().numpy() if 'normal' in o else None
    return np.where(m & np.isfinite(d), d, 0), n

def views(spec):
    out = []
    for hfov, vw, vh, pitches, step in spec:
        for pitch in pitches:
            for yaw in np.arange(0, 360, step) + (step / 2 if pitch % 2 else 0):
                out.append((float(yaw), float(pitch), hfov, vw, vh))
    out += [(0., 90., 90, 1024, 768), (0., -90., 90, 1024, 768)]
    return out

def run(photo, vs, ref=None):
    """infer every view; scale each to `ref` (log median ratio) if given, else to its neighbours; blend"""
    samples = []
    for i, (yaw, pitch, hfov, vw, vh) in enumerate(vs):
        d, n = infer(render(photo, yaw, pitch, hfov, vw, vh), hfov)
        ld, w = to_pano(yaw, pitch, hfov, vw, vh, np.log(np.maximum(d, 1e-3)))
        ok, _ = to_pano(yaw, pitch, hfov, vw, vh, (d > 0).astype(np.float32), cv2.INTER_NEAREST)
        w = np.where(ok > .5, w, 0)
        nw = None
        if n is not None:
            f, r, up = basis(yaw, pitch)
            nwv = n[..., 0:1] * r - n[..., 1:2] * up + n[..., 2:3] * f
            nw = np.dstack([to_pano(yaw, pitch, hfov, vw, vh, nwv[..., k])[0] for k in range(3)])
        samples.append([ld, w, nw])
        if i % 10 == 0: print(f'  view {i}/{len(vs)}', flush=True)
    if ref is not None:
        lref = np.log(np.maximum(ref, 1e-3))
        for s in samples:
            m = (s[1] > 0.05) & (ref > 0)
            if m.sum() > 500:
                # fit a (scale in log) + b: also undoes a narrow view squashing or stretching depth
                A = np.stack([s[0][m], np.ones(m.sum())], 1); a, b = np.linalg.lstsq(A, lref[m], rcond=None)[0]
                a = np.clip(a, .7, 1.4); s[0] = a * s[0] + (np.median(lref[m] - a * s[0][m]))
    num = sum(s[1] * s[0] for s in samples); den = sum(s[1] for s in samples)
    d = np.where(den > 0, np.exp(num / np.maximum(den, 1e-9)), 0)
    nn = sum(s[1][..., None] * s[2] for s in samples if s[2] is not None)
    nn = nn / np.maximum(np.linalg.norm(nn, axis=-1, keepdims=True), 1e-9)
    nn[(nn * DIRS).sum(-1) > 0] *= -1
    return d, nn

photo = np.asarray(Image.open(sys.argv[1]).convert('RGB')); out = sys.argv[2]
t0 = time.time()
# wide: as before (20 views at 90 deg), joined pairwise -> here simply aligned to one another via the first pass
wide, _ = run(photo, views([(90, 1024, 768, [0], 60), (90, 1024, 768, [-50, 45], 60)]))
# the wide pass has no reference; align views to that blend once more for consistency
wide, _ = run(photo, views([(90, 1024, 768, [0], 60), (90, 1024, 768, [-50, 45], 60)]), ref=wide)
wide.astype(np.float32).tofile(f'{out}/distance-wide.f32'); print('wide', round(time.time() - t0), 's', flush=True)
sharp, n = run(photo, views([(45, 1024, 768, [-50, -25, 0, 22, 45], 22.5)]), ref=wide)
sharp = np.where(wide > 0, sharp, 0)
sharp.astype(np.float32).tofile(f'{out}/distance-sharp.f32')
cv2.imwrite(f'{out}/normals-sharp.png', cv2.cvtColor(np.clip(np.round((n * .5 + .5) * 255), 0, 255).astype(np.uint8), cv2.COLOR_RGB2BGR))
print('sharp', round(time.time() - t0), 's', flush=True)
