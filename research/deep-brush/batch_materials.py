"""GPU batch: what each surface is, for paint (materials, roughness/metal, reflections, surface colour).

Usage: python batch_materials.py PANO_DIR OUT_DIR [--ids a,b,c] [--keep-views]
  PANO_DIR  holds <id>.jpg (4096 x 2048 equirect)
  OUT_DIR   gets <id>/material.png and <id>/albedo.jpg (2048 x 1024, equirect), plus <id>/materials.json

Same 14 cameras as batch_view_lighting.py (90 deg x 4:3): the models see ordinary photos, and each
panorama pixel leans on the camera that sees it least distorted (cos^4 x border feather, as
merge_view_lighting.py does). Three models per camera:

  - Marigold IID appearance (prs-eth/marigold-iid-appearance-v1-1): albedo, roughness, metallicity.
  - Marigold IID lighting (prs-eth/marigold-iid-lighting-v1-1): albedo, shading, residual. The
    residual is the light that is not diffuse (reflections in glass, highlights on metal and wet
    stone): kept as the fraction of each pixel's light it makes up.
  - Mask2Former, ADE20K semantic (facebook/mask2former-swin-large-ade-semantic): what each pixel is
    (wall, window, car, tree, person, ...), mapped to how paint behaves on it (CLASSES below).

material.png (RGBA8):
  R  roughness 0..255 (0 = mirror smooth)
  G  metallicity 0..255
  B  reflection: fraction of the pixel's light that is non-diffuse (residual / photo), 0..255
  A  surface class (index into CLASSES), voted across cameras
albedo.jpg: the surface's own colour (sRGB), averaged from both models' albedo.
"""
import argparse
import json
from pathlib import Path
import time

import cv2
import numpy as np
from PIL import Image
import torch
from diffusers import MarigoldIntrinsicsPipeline
from transformers import AutoImageProcessor, Mask2FormerForUniversalSegmentation

W, H = 2048, 1024
VIEWS = (
    [('mid0', 0.8, 0.5)]
    + [(f'mid{k}', (0.8 + k / 6) % 1, 0.5) for k in range(1, 6)]
    + [(f'down{k}', (0.8 + 1 / 12 + k / 6) % 1, 0.5 + 50 / 180) for k in range(6)]
    + [('up0', 0.8, 0.25), ('up1', 0.05, 0.25)]
)

# How paint behaves, by surface. Order is the file format: append only.
CLASSES = ['other', 'stone', 'ground', 'glass', 'metal', 'plant', 'person', 'sky', 'water', 'fabric', 'wood', 'sign']
# ADE20K label words -> class (first match wins; anything else is 'other', painted like stone).
WORDS = [
    ('person', ['person', 'animal']),
    ('sky', ['sky']),
    ('glass', ['window', 'glass', 'mirror', 'screen', 'showcase', 'crt']),
    ('metal', ['car', 'truck', 'bus', 'van', 'bicycle', 'minibike', 'motorbike', 'pole', 'streetlight',
               'traffic light', 'railing', 'fence', 'radiator', 'airplane', 'boat', 'ship', 'lamp', 'bannister',
               'grandstand', 'escalator', 'hood', 'kitchen', 'stove', 'refrigerator', 'washer', 'microwave', 'trash can',
               'ashcan', 'barrel', 'tank']),
    ('plant', ['tree', 'plant', 'grass', 'palm', 'flower', 'field', 'hedge']),
    ('water', ['water', 'sea', 'river', 'lake', 'pool']),
    ('fabric', ['awning', 'tent', 'umbrella', 'curtain', 'flag', 'canopy', 'blind', 'cloth', 'towel', 'pillow', 'cushion']),
    ('wood', ['door', 'bench', 'wood', 'cabinet', 'table', 'chair', 'shelf', 'box', 'chest', 'crate', 'counter', 'stool']),
    ('sign', ['signboard', 'sign', 'poster', 'board', 'billboard', 'painting', 'picture', 'bulletin']),
    ('ground', ['road', 'sidewalk', 'floor', 'path', 'earth', 'sand', 'runway', 'dirt', 'land', 'stage', 'step', 'stair',
                'rug', 'carpet', 'snow']),
    ('stone', ['wall', 'building', 'house', 'column', 'rock', 'stone', 'skyscraper', 'tower', 'bridge', 'ceiling',
               'fountain', 'sculpture', 'statue', 'monument', 'arcade', 'mountain', 'hill', 'base', 'pedestal',
               'chimney', 'fireplace', 'pier', 'dam', 'booth', 'hovel', 'temple', 'castle']),
]


def class_of(label):
    words = label.lower()
    for name, keys in WORDS:
        if any(k in words for k in keys):
            return CLASSES.index(name)
    return 0


def basis(u, v):
    lon, lat = (u - 0.5) * 2 * np.pi, (0.5 - v) * np.pi
    forward = np.array([np.cos(lat) * np.sin(lon), np.sin(lat), np.cos(lat) * np.cos(lon)])
    right = np.array([np.cos(lon), 0, -np.sin(lon)])
    return forward, right, np.cross(forward, right)


def camera_view(photo, u, v, hfov=90, width=1024, height=768):
    f, r, up = basis(u, v)
    scale = np.tan(np.deg2rad(hfov) / 2)
    xx, yy = np.meshgrid(np.arange(width), np.arange(height))
    rx = ((xx + 0.5) / width * 2 - 1) * scale
    uy = (1 - (yy + 0.5) / height * 2) * scale * height / width
    rays = f + rx[..., None] * r + uy[..., None] * up
    rays /= np.linalg.norm(rays, axis=-1, keepdims=True)
    sx = ((np.arctan2(rays[..., 0], rays[..., 2]) / (2 * np.pi) + 0.5) * photo.shape[1] - 0.5) % photo.shape[1]
    sy = np.clip((0.5 - np.arcsin(np.clip(rays[..., 1], -1, 1)) / np.pi) * photo.shape[0] - 0.5, 0, photo.shape[0] - 1)
    return cv2.remap(photo, sx.astype('f4'), sy.astype('f4'), cv2.INTER_LINEAR, borderMode=cv2.BORDER_WRAP)


LON, LAT = np.meshgrid((np.arange(W) + 0.5) / W * 2 * np.pi - np.pi,
                       np.pi / 2 - (np.arange(H) + 0.5) / H * np.pi)
DIRS = np.stack([np.cos(LAT) * np.sin(LON), np.sin(LAT), np.cos(LAT) * np.cos(LON)], axis=-1)


def back_projection(u, v, hfov=90, vw=1024, vh=768):
    """Where each panorama pixel falls in this camera, and how much to trust it there."""
    f, r, up = basis(u, v)
    scale = np.tan(np.deg2rad(hfov) / 2)
    z = DIRS @ f
    nx = (DIRS @ r) / np.maximum(z, 1e-6) / scale
    ny = (DIRS @ up) / np.maximum(z, 1e-6) / (scale * vh / vw)
    feather = np.clip((1 - np.maximum(np.abs(nx), np.abs(ny))) / 0.12, 0, 1) * (z > 0)
    weight = (feather * np.clip(z, 0, 1) ** 4).astype('f4')
    px = ((nx + 1) * vw / 2 - 0.5).astype('f4')
    py = ((1 - ny) * vh / 2 - 0.5).astype('f4')
    return weight, px, py


PROJ = {name: back_projection(u, v) for name, u, v in VIEWS}


def srgb_to_linear(x):
    return np.where(x <= 0.04045, x / 12.92, ((x + 0.055) / 1.055) ** 2.4)


def linear_to_srgb(x):
    x = np.clip(x, 0, 1)
    return np.where(x <= 0.0031308, x * 12.92, 1.055 * x ** (1 / 2.4) - 0.055)


def marigold(pipe, img, device):
    with torch.inference_mode():
        res = pipe(Image.fromarray(img), num_inference_steps=4, processing_resolution=768,
                   match_input_resolution=True, generator=torch.Generator(device).manual_seed(42))
    names = pipe.target_properties['target_names']
    return {n: np.asarray(p, dtype='f4') for n, p in zip(names, res.prediction)}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('pano_dir', type=Path)
    ap.add_argument('out_dir', type=Path)
    ap.add_argument('--ids', default='')
    ap.add_argument('--keep-views', action='store_true')
    args = ap.parse_args()
    ids = [i for i in args.ids.split(',') if i] or sorted(p.stem for p in args.pano_dir.glob('*.jpg'))
    device = 'cuda'
    t0 = time.perf_counter()
    appearance = MarigoldIntrinsicsPipeline.from_pretrained(
        'prs-eth/marigold-iid-appearance-v1-1', variant='fp16', torch_dtype=torch.float16).to(device)
    lighting = MarigoldIntrinsicsPipeline.from_pretrained(
        'prs-eth/marigold-iid-lighting-v1-1', variant='fp16', torch_dtype=torch.float16).to(device)
    for p in (appearance, lighting):
        p.set_progress_bar_config(disable=True)
    seg_name = 'facebook/mask2former-swin-large-ade-semantic'
    seg_proc = AutoImageProcessor.from_pretrained(seg_name)
    seg = Mask2FormerForUniversalSegmentation.from_pretrained(seg_name).to(device).eval().half()
    labels = seg.config.id2label
    to_class = np.array([class_of(labels[i]) for i in range(len(labels))], dtype='u1')
    print(f'models loaded in {time.perf_counter() - t0:.0f}s; appearance targets '
          f'{appearance.target_properties["target_names"]}, lighting {lighting.target_properties["target_names"]}', flush=True)
    mapping = {labels[i]: CLASSES[to_class[i]] for i in range(len(labels))}

    for n, pid in enumerate(ids, 1):
        out = args.out_dir / pid
        if (out / 'materials.json').exists():
            continue
        out.mkdir(parents=True, exist_ok=True)
        started = time.perf_counter()
        photo = np.asarray(Image.open(args.pano_dir / f'{pid}.jpg').convert('RGB'))
        wsum = np.zeros((H, W), 'f4')
        acc = np.zeros((H, W, 6), 'f4')  # roughness, metal, reflection, albedo rgb
        votes = np.zeros((H, W, len(CLASSES)), 'f4')
        for name, u, v in VIEWS:
            cam = camera_view(photo, u, v)
            a = marigold(appearance, cam, device)
            li = marigold(lighting, cam, device)
            # appearance: 'material' holds roughness (R) and metallicity (G), linear 0..1
            mat = a.get('material')
            rough, metal = (mat[..., 0], mat[..., 1]) if mat is not None else (a['roughness'][..., 0], a['metallicity'][..., 0])
            # reflection: residual's share of the pixel's light (both linear)
            lin = srgb_to_linear(cam.astype('f4') / 255).mean(-1)
            resid = np.clip(li['residual'], 0, None).mean(-1)
            refl = np.clip(resid / np.maximum(lin, 0.02), 0, 1)
            albedo = (srgb_to_linear(np.clip(a['albedo'], 0, 1)) + np.clip(li['albedo'], 0, 1)) / 2  # (appearance albedo is sRGB)
            with torch.inference_mode():
                inp = seg_proc(images=Image.fromarray(cam), return_tensors='pt').to(device)
                inp['pixel_values'] = inp['pixel_values'].half()
                o = seg(**inp)
                sem = seg_proc.post_process_semantic_segmentation(o, target_sizes=[cam.shape[:2]])[0].cpu().numpy()
            cls = to_class[sem]
            view = np.dstack([rough, metal, refl, albedo]).astype('f4')
            weight, px, py = PROJ[name]
            remap = lambda img, interp=cv2.INTER_LINEAR: cv2.remap(np.ascontiguousarray(img), px, py, interp, borderMode=cv2.BORDER_REPLICATE)
            projected = np.dstack([remap(view[..., c]) for c in range(6)])
            acc += weight[..., None] * projected
            wsum += weight
            pc = remap(cls, cv2.INTER_NEAREST)
            for c in range(len(CLASSES)):
                votes[..., c] += weight * (pc == c)
            if args.keep_views:
                vd = out / 'views'; vd.mkdir(exist_ok=True)
                Image.fromarray(cam).save(vd / f'{name}.jpg', quality=85)
                Image.fromarray((np.dstack([rough, metal, refl]) * 255).clip(0, 255).astype('u1')).save(vd / f'{name}-pbr.png')
                Image.fromarray((np.array(CLASSES and [[0, 0, 0], [170, 150, 120], [90, 90, 90], [80, 200, 255], [220, 60, 60],
                                                        [40, 170, 60], [255, 0, 255], [150, 200, 255], [0, 80, 200],
                                                        [255, 170, 0], [140, 80, 30], [255, 255, 0]], 'u1'))[cls]).save(vd / f'{name}-class.png')
        m = acc / np.maximum(wsum, 1e-6)[..., None]
        cls = votes.argmax(-1).astype('u1')
        # the camera ring doesn't reach the very top/bottom caps: sky above, ground below
        empty = wsum < 1e-4
        cls[empty & (LAT > 0)] = CLASSES.index('sky')
        cls[empty & (LAT <= 0)] = CLASSES.index('ground')
        rgba = np.dstack([(m[..., :3] * 255).round().clip(0, 255).astype('u1'), cls])
        Image.fromarray(rgba, 'RGBA').save(out / 'material.png', optimize=True)
        Image.fromarray((linear_to_srgb(m[..., 3:6]) * 255).round().astype('u1')).save(out / 'albedo.jpg', quality=90)
        area = np.cos(LAT)
        share = {c: round(float((area * (cls == i)).sum() / area.sum()), 4) for i, c in enumerate(CLASSES)}
        meta = dict(classes=CLASSES, class_share=share, views=[v[0] for v in VIEWS],
                    models=['prs-eth/marigold-iid-appearance-v1-1', 'prs-eth/marigold-iid-lighting-v1-1', seg_name],
                    steps=4, resolution=768, seconds=round(time.perf_counter() - started, 1))
        (out / 'materials.json').write_text(json.dumps(meta, indent=2) + '\n')
        print(f'[{n}/{len(ids)}] {pid} {meta["seconds"]}s ({time.perf_counter() - t0:.0f}s total)', flush=True)
    (args.out_dir / 'label-map.json').write_text(json.dumps(mapping, indent=2) + '\n')


if __name__ == '__main__':
    main()
