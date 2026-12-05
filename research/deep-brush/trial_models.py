"""
Trial of other lighting (shading) and shape (normal) models against what the paint uses now
(Marigold IID lighting for the light, DA360 depth for the shape), on the same 14 cameras per place
as batch_materials.py, merged back into the panorama the same way.

  python trial_models.py PANO_DIR OUT_DIR --ids a,b --models intrinsic,rgbx,marigold_normals,dsine,stablenormal

Per place and model, OUT_DIR/<id>/:
  shading-<model>.png   8-bit grey, log luminance of the diffuse shading, each camera pinned to the photo's
                        median brightness: 200 + 40 * log(s), clamped
  normals-<model>.png   8-bit RGB world normals (y up, as surfaceDecal): (n * 0.5 + 0.5) * 255

Licences: compphoto/Intrinsic (Careaga & Aksoy): academic use only. RGB<->X (Adobe): Adobe Research
licence, non-commercial. Marigold: Apache-2.0 code. DSINE, StableNormal: see their repos.
"""
import argparse
import sys
import time
from pathlib import Path

import cv2
import numpy as np
import torch
from PIL import Image

try:
    from batch_materials import VIEWS, PROJ, camera_view, basis, srgb_to_linear, W, H
except ImportError:
    # an older diffusers (StableNormal needs one) lacks the pipelines batch_materials imports: take
    # only its camera geometry
    _src = Path(__file__).with_name('batch_materials.py').read_text()
    _src = '\n'.join(l for l in _src.splitlines() if not l.startswith(('from diffusers', 'from transformers')))
    _ns = {'__name__': 'batch_materials_geometry'}
    exec(compile(_src, 'batch_materials.py', 'exec'), _ns)
    VIEWS, PROJ, camera_view, basis, srgb_to_linear, W, H = (_ns[k] for k in ('VIEWS', 'PROJ', 'camera_view', 'basis', 'srgb_to_linear', 'W', 'H'))

VW, VH, HFOV = 1024, 768, 90


def view_rays(u, v):
    f, r, up = basis(u, v)
    scale = np.tan(np.deg2rad(HFOV) / 2)
    xx, yy = np.meshgrid(np.arange(VW), np.arange(VH))
    rx = ((xx + 0.5) / VW * 2 - 1) * scale
    uy = (1 - (yy + 0.5) / VH * 2) * scale * VH / VW
    rays = f + rx[..., None] * r + uy[..., None] * up
    return rays / np.linalg.norm(rays, axis=-1, keepdims=True), (f, r, up)


# ---- models: each returns, for an RGB uint8 camera image, {'shading': HxW (linear, >0)} and/or {'normal': HxWx3 camera frame}

def load_intrinsic():
    from intrinsic.pipeline import load_models, run_pipeline
    try:
        models = load_models('v2')
    except Exception:
        models = load_models('paper_weights')

    def run(img):
        res = run_pipeline(models, img.astype('f4') / 255)
        shd = res.get('dif_shd', res.get('hr_shd', res.get('gry_shd')))
        shd = np.asarray(shd, dtype='f4')
        if shd.ndim == 3:
            shd = shd.mean(-1)
        if shd.shape != img.shape[:2]:
            shd = cv2.resize(shd, (img.shape[1], img.shape[0]), interpolation=cv2.INTER_LINEAR)
        return {'shading': np.maximum(shd, 1e-4)}
    return run


def load_rgbx():
    sys.path.insert(0, '/workspace/rgbx/rgb2x')
    from pipeline_rgb2x import StableDiffusionAOVMatEstPipeline
    from diffusers import DDIMScheduler
    pipe = StableDiffusionAOVMatEstPipeline.from_pretrained('zheng95z/rgb-to-x', torch_dtype=torch.float16).to('cuda')
    pipe.scheduler = DDIMScheduler.from_config(pipe.scheduler.config, rescale_betas_zero_snr=True, timestep_spacing='trailing')
    pipe.set_progress_bar_config(disable=True)

    def aov(photo, name, prompt):
        out = pipe(prompt=prompt, photo=photo, num_inference_steps=50, height=VH, width=VW,
                   generator=torch.Generator('cuda').manual_seed(42), required_aovs=[name], output_type='np').images[0][0]
        out = out.cpu().numpy() if torch.is_tensor(out) else np.asarray(out)
        if out.ndim == 3 and out.shape[0] in (1, 3):
            out = out.transpose(1, 2, 0)
        return out.astype('f4')

    def run(img):
        photo = torch.from_numpy((img.astype('f4') / 255) ** 2.2).permute(2, 0, 1).cuda()
        irr = aov(photo, 'irradiance', 'Irradiance (diffuse lighting)')
        nrm = aov(photo, 'normal', 'Camera-space Normal')
        if irr.max() > 1.5:
            irr = irr / 255
        if nrm.max() > 1.5:
            nrm = nrm / 255
        return {'shading': np.maximum(irr.mean(-1) ** 2.2, 1e-4), 'normal': nrm * 2 - 1}
    return run


def load_marigold_normals():
    from diffusers import MarigoldNormalsPipeline
    pipe = MarigoldNormalsPipeline.from_pretrained('prs-eth/marigold-normals-v1-1', variant='fp16', torch_dtype=torch.float16).to('cuda')
    pipe.set_progress_bar_config(disable=True)

    def run(img):
        with torch.inference_mode():
            res = pipe(Image.fromarray(img), num_inference_steps=4, ensemble_size=3, processing_resolution=768,
                       match_input_resolution=True, generator=torch.Generator('cuda').manual_seed(42))
        return {'normal': np.asarray(res.prediction[0], dtype='f4')}
    return run


def load_dsine():
    # code from /workspace/dsine (hubconf.py, models/, utils/ off GitHub: the repo zip is 100 MB of demo
    # GIFs); weights from huggingface.co/camenduru/DSINE
    sys.path.insert(0, '/workspace/dsine')
    from hubconf import get_intrins_from_fov
    model = torch.hub.load('/workspace/dsine', 'DSINE', source='local')
    intrins = get_intrins_from_fov(new_fov=HFOV, H=VH, W=VW, device='cuda').unsqueeze(0)

    def run(img):
        t = torch.from_numpy(img.astype('f4') / 255).permute(2, 0, 1).unsqueeze(0)
        with torch.inference_mode():
            n = model.infer_tensor(t, intrins=intrins.clone())[0]
        return {'normal': n.permute(1, 2, 0).float().cpu().numpy()}
    return run


def load_stablenormal():
    model = torch.hub.load('Stable-X/StableNormal', 'StableNormal', trust_repo=True)

    def run(img):
        out = model(Image.fromarray(img))
        n = np.asarray(out, dtype='f4') / 255 * 2 - 1
        if n.shape[:2] != img.shape[:2]:
            n = cv2.resize(n, (img.shape[1], img.shape[0]), interpolation=cv2.INTER_LINEAR)
        return {'normal': n}
    return run


LOADERS = {'intrinsic': load_intrinsic, 'rgbx': load_rgbx, 'marigold_normals': load_marigold_normals,
           'dsine': load_dsine, 'stablenormal': load_stablenormal}

# each model's camera-frame axes as signs on (right, up, toward the camera); found on the first place
SIGNS = {}


def to_world(n, frame, signs):
    f, r, up = frame
    a, b, c = signs
    w = a * n[..., 0:1] * r + b * n[..., 1:2] * up + c * n[..., 2:3] * (-f)
    return w / (np.linalg.norm(w, axis=-1, keepdims=True) + 1e-9)


def pick_signs(samples):
    """The sign set under which ground (rays well below the horizon) faces up and everything faces the camera."""
    best = None
    for a in (1, -1):
        for b in (1, -1):
            for c in (1, -1):
                score = 0.0
                for n, rays, frame in samples:
                    w = to_world(n, frame, (a, b, c))
                    ground = rays[..., 1] < -0.6
                    if ground.any():
                        score += w[ground][:, 1].mean()
                    score += -(w * rays).sum(-1).mean()
                if best is None or score > best[0]:
                    best = (score, (a, b, c))
    return best[1]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('pano_dir', type=Path)
    ap.add_argument('out_dir', type=Path)
    ap.add_argument('--ids', required=True)
    ap.add_argument('--models', default=','.join(LOADERS))
    args = ap.parse_args()
    ids = args.ids.split(',')
    for name in args.models.split(','):
        t0 = time.perf_counter()
        try:
            run = LOADERS[name]()
        except Exception as e:
            print(f'{name}: failed to load: {e!r}', flush=True)
            continue
        print(f'{name}: loaded in {time.perf_counter() - t0:.0f}s', flush=True)
        for pid in ids:
            started = time.perf_counter()
            out = args.out_dir / pid
            out.mkdir(parents=True, exist_ok=True)
            photo = np.asarray(Image.open(args.pano_dir / f'{pid}.jpg').convert('RGB'))
            wsum = np.zeros((H, W), 'f4')
            shd = np.zeros((H, W), 'f4')
            nrm = np.zeros((H, W, 3), 'f4')
            got = set()
            pending = []
            try:
                for vname, u, v in VIEWS:
                    cam = camera_view(photo, u, v)
                    res = run(cam)
                    rays, frame = view_rays(u, v)
                    # the camera's brightness (log, linear light): each view's shading is pinned to it
                    res['photo_level'] = float(np.median(np.log(np.maximum(srgb_to_linear(cam / 255).mean(-1), 1e-3))))
                    pending.append((vname, res, rays, frame))
            except Exception as e:
                print(f'{name} {pid}: failed: {e!r}', flush=True)
                continue
            if 'normal' in pending[0][1] and name not in SIGNS:
                SIGNS[name] = pick_signs([(r['normal'], rays, frame) for _, r, rays, frame in pending])
                print(f'{name}: camera axes signs {SIGNS[name]}', flush=True)
            for vname, res, rays, frame in pending:
                weight, px, py = PROJ[vname]
                remap = lambda img: cv2.remap(np.ascontiguousarray(img, dtype='f4'), px, py, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
                if 'shading' in res:
                    # views disagree on scale: match each to the photo's brightness before merging
                    ls = np.log(res['shading'])
                    shd += weight * remap(ls - np.median(ls) + res['photo_level'])
                    got.add('shading')
                if 'normal' in res:
                    w = to_world(res['normal'], frame, SIGNS[name])
                    nrm += weight[..., None] * np.dstack([remap(w[..., i]) for i in range(3)])
                    got.add('normal')
                wsum += weight
            ok = wsum > 1e-4
            if 'shading' in got:
                ls = np.where(ok, shd / np.maximum(wsum, 1e-6), 0)
                Image.fromarray(np.clip(np.round(200 + 40 * ls), 0, 255).astype('u1'), 'L').save(out / f'shading-{name}.png', optimize=True)
            if 'normal' in got:
                n = nrm / (np.linalg.norm(nrm, axis=-1, keepdims=True) + 1e-9)
                n[~ok] = 0
                Image.fromarray(np.clip(np.round((n * 0.5 + 0.5) * 255), 0, 255).astype('u1'), 'RGB').save(out / f'normals-{name}.png', optimize=True)
            print(f'{name} {pid}: {time.perf_counter() - started:.0f}s', flush=True)
        del run
        torch.cuda.empty_cache()


if __name__ == '__main__':
    main()
