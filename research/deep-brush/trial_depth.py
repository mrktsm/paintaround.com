"""Depth models on the 4 Palermo places: per-view metric models joined into a 360, and UniK3D on the 360.
  python trial_depth.py PANO_DIR OUT_DIR --ids a,b --models moge2,da3,unik3d
Writes OUT_DIR/<id>/distance-<model>.png: 16-bit, 2048x1024, 15000 + 6000 * log(metres), 0 = none.
"""
import argparse, sys, time
from pathlib import Path
import numpy as np, cv2, torch
from PIL import Image

W, H = 2048, 1024
VW, VH, HFOV = 1024, 768, 90
VIEWS = [(yaw, 0) for yaw in range(0, 360, 60)] + [(yaw + 30, -50) for yaw in range(0, 360, 60)] + [(yaw + 30, 45) for yaw in range(0, 360, 60)] + [(0, 90), (0, -90)]


def basis(yaw, pitch):
    lon, lat = np.radians(yaw), np.radians(pitch)
    f = np.array([np.cos(lat) * np.sin(lon), np.sin(lat), np.cos(lat) * np.cos(lon)])
    r = np.array([np.cos(lon), 0, -np.sin(lon)])
    return f, r, np.cross(f, r)


SCALE = np.tan(np.radians(HFOV) / 2)
FOCAL = VW / 2 / SCALE


def view(photo, yaw, pitch):
    f, r, up = basis(yaw, pitch)
    xx, yy = np.meshgrid(np.arange(VW), np.arange(VH))
    rx = ((xx + 0.5) / VW * 2 - 1) * SCALE
    uy = (1 - (yy + 0.5) / VH * 2) * SCALE * VH / VW
    rays = f + rx[..., None] * r + uy[..., None] * up
    rays /= np.linalg.norm(rays, axis=-1, keepdims=True)
    sx = ((np.arctan2(rays[..., 0], rays[..., 2]) / (2 * np.pi) + 0.5) * photo.shape[1] - 0.5) % photo.shape[1]
    sy = (0.5 - np.arcsin(np.clip(rays[..., 1], -1, 1)) / np.pi) * photo.shape[0] - 0.5
    img = cv2.remap(photo, sx.astype(np.float32), sy.astype(np.float32), cv2.INTER_LINEAR, borderMode=cv2.BORDER_WRAP)
    return img, rays


def pano_dirs():
    y, x = np.mgrid[0:H, 0:W]
    lon = (x + 0.5) / W * 2 * np.pi - np.pi
    lat = np.pi / 2 - (y + 0.5) / H * np.pi
    return np.stack([np.cos(lat) * np.sin(lon), np.sin(lat), np.cos(lat) * np.cos(lon)], -1)


def merge(dists):
    """dists: [(yaw, pitch, VHxVW distance along each pixel's ray)] -> HxW distance. Each view's scale is
    aligned to its neighbours (least squares on the log ratio where they overlap), then blended, weighted
    towards each view's centre."""
    D = pano_dirs()
    samples = []
    for yaw, pitch, dist in dists:
        f, r, up = basis(yaw, pitch)
        z = D @ f
        x = (D @ r) / np.maximum(z, 1e-6) / SCALE
        y = (D @ up) / np.maximum(z, 1e-6) / (SCALE * VH / VW)
        inside = (z > 0.1) & (np.abs(x) < 0.98) & (np.abs(y) < 0.98)
        px = ((x + 1) / 2 * VW - 0.5).astype(np.float32)
        py = ((1 - y) / 2 * VH - 0.5).astype(np.float32)
        ld = cv2.remap(np.log(np.maximum(dist, 1e-3)).astype(np.float32), px, py, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
        ok = cv2.remap((dist > 0).astype(np.float32), px, py, cv2.INTER_NEAREST) > 0.5
        w = np.where(inside & ok, (1 - np.abs(x)) * (1 - np.abs(y)) + 1e-3, 0)
        samples.append((ld, w))
    n = len(samples)
    # scale offsets: minimise sum over overlapping pairs of (ld_i + s_i - ld_j - s_j)^2, s_0 = 0
    A, b = [], []
    for i in range(n):
        for j in range(i + 1, n):
            both = (samples[i][1] > 0) & (samples[j][1] > 0)
            if both.sum() < 2000:
                continue
            diff = np.median(samples[j][0][both] - samples[i][0][both])
            row = np.zeros(n); row[i], row[j] = 1, -1
            A.append(row); b.append(diff)
    row = np.zeros(n); row[0] = 1; A.append(row); b.append(0)
    s = np.linalg.lstsq(np.array(A), np.array(b), rcond=None)[0]
    s -= np.median(s)
    num = np.zeros((H, W)); den = np.zeros((H, W))
    for (ld, w), si in zip(samples, s):
        num += w * (ld + si); den += w
    print('  view scale offsets (log):', ' '.join(f'{v:+.2f}' for v in s), flush=True)
    return np.where(den > 0, np.exp(num / np.maximum(den, 1e-9)), 0)


def load_moge2():
    from moge.model.v2 import MoGeModel
    model = MoGeModel.from_pretrained('Ruicheng/moge-2-vitl-normal').cuda().eval()

    def run(img):
        t = torch.tensor(img / 255, dtype=torch.float32, device='cuda').permute(2, 0, 1)
        with torch.inference_mode():
            out = model.infer(t, fov_x=HFOV)
        pts = out['points'].float().cpu().numpy()
        mask = out['mask'].cpu().numpy() if 'mask' in out else np.ones(pts.shape[:2], bool)
        d = np.linalg.norm(pts, axis=-1)
        d = np.where(mask & np.isfinite(d), d, 0)
        if 'normal' in out:
            run.normals.append(out['normal'].float().cpu().numpy())  # camera frame: x right, y down, z forward
        return d
    run.normals = []
    return run


def load_da3():
    from depth_anything_3.api import DepthAnything3
    model = DepthAnything3.from_pretrained('depth-anything/DA3METRIC-LARGE').to('cuda').eval()

    def run(img):
        pred = model.inference([Image.fromarray(img)])
        dep = np.asarray(pred.depth[0], dtype=np.float32)
        if dep.shape != (VH, VW):
            dep = cv2.resize(dep, (VW, VH), interpolation=cv2.INTER_LINEAR)
        dep = FOCAL * dep / 300  # their metric model: depth = focal * output / 300
        xx, yy = np.meshgrid(np.arange(VW), np.arange(VH))
        rx = ((xx + 0.5) / VW * 2 - 1) * SCALE
        uy = (1 - (yy + 0.5) / VH * 2) * SCALE * VH / VW
        return dep * np.sqrt(1 + rx ** 2 + uy ** 2)  # along the ray
    return run


def run_unik3d(photo):
    from unik3d.models import UniK3D
    from unik3d.utils.camera import Spherical
    model = UniK3D.from_pretrained('lpiccinelli/unik3d-vitl').cuda().eval()
    img = cv2.resize(photo, (W, H), interpolation=cv2.INTER_AREA)
    t = torch.from_numpy(img).permute(2, 0, 1).float().cuda()
    cam = Spherical(params=torch.tensor([1.0, 1.0, 1.0, 1.0, W, H, np.pi, np.pi / 2], device='cuda'))
    with torch.inference_mode():
        out = model.infer(t, cam)
    pts = out['points'][0].permute(1, 2, 0).float().cpu().numpy() if out['points'].dim() == 4 else out['points'].permute(1, 2, 0).cpu().numpy()
    d = np.linalg.norm(pts, axis=-1)
    if d.shape != (H, W):
        d = cv2.resize(d, (W, H), interpolation=cv2.INTER_LINEAR)
    return d


def save_normals(path, normals):
    """Per-view camera-frame normals -> world (y up) equirect, blended like merge(); RGB8 (n*0.5+0.5)*255."""
    D = pano_dirs()
    num = np.zeros((H, W, 3)); den = np.zeros((H, W))
    for (yaw, pitch), nc in zip(VIEWS, normals):
        f, r, up = basis(yaw, pitch)
        nw = nc[..., 0:1] * r - nc[..., 1:2] * up + nc[..., 2:3] * f
        z = D @ f
        x = (D @ r) / np.maximum(z, 1e-6) / SCALE
        y = (D @ up) / np.maximum(z, 1e-6) / (SCALE * VH / VW)
        inside = (z > 0.1) & (np.abs(x) < 0.98) & (np.abs(y) < 0.98)
        px = ((x + 1) / 2 * VW - 0.5).astype(np.float32); py = ((1 - y) / 2 * VH - 0.5).astype(np.float32)
        s = np.dstack([cv2.remap(nw[..., i].astype(np.float32), px, py, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE) for i in range(3)])
        w = np.where(inside, (1 - np.abs(x)) * (1 - np.abs(y)) + 1e-3, 0)
        num += w[..., None] * s; den += w
    n = num / np.maximum(np.linalg.norm(num, axis=-1, keepdims=True), 1e-9)
    # face the camera
    flip = (n * D).sum(-1) > 0
    n[flip] *= -1
    cv2.imwrite(str(path), cv2.cvtColor(np.clip(np.round((n * 0.5 + 0.5) * 255), 0, 255).astype(np.uint8), cv2.COLOR_RGB2BGR))


def save(path, d):
    v = np.where(d > 0, np.clip(np.round(15000 + 6000 * np.log(np.maximum(d, 1e-3))), 1, 65535), 0).astype(np.uint16)
    cv2.imwrite(str(path), v)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('pano_dir', type=Path); ap.add_argument('out_dir', type=Path)
    ap.add_argument('--ids', required=True); ap.add_argument('--models', default='moge2,da3,unik3d')
    a = ap.parse_args()
    ids = a.ids.split(',')
    for name in a.models.split(','):
        t0 = time.time()
        try:
            run = {'moge2': load_moge2, 'da3': load_da3}[name]() if name != 'unik3d' else None
        except Exception as e:
            print(f'{name}: failed to load: {e!r}', flush=True); continue
        print(f'{name}: loaded in {time.time() - t0:.0f}s', flush=True)
        for pid in ids:
            t1 = time.time()
            photo = np.asarray(Image.open(a.pano_dir / f'{pid}.jpg').convert('RGB'))
            (a.out_dir / pid).mkdir(parents=True, exist_ok=True)
            try:
                if name == 'unik3d':
                    d = run_unik3d(photo)
                else:
                    if hasattr(run, 'normals'):
                        run.normals.clear()
                    d = merge([(yaw, pitch, run(view(photo, yaw, pitch)[0])) for yaw, pitch in VIEWS])
                    if getattr(run, 'normals', None):
                        save_normals(a.out_dir / pid / f'normals-{name}.png', run.normals)
            except Exception as e:
                import traceback; traceback.print_exc()
                print(f'{name} {pid}: failed: {e!r}', flush=True); continue
            save(a.out_dir / pid / f'distance-{name}.png', d)
            print(f'{name} {pid}: {time.time() - t1:.0f}s, median {np.median(d[d > 0]):.1f} m', flush=True)
        del run; torch.cuda.empty_cache()


if __name__ == '__main__':
    main()
