"""Put a place's 3D together the way Piazza Bologni looks best (Dec 2026), as the default files.
  python finalize.py ID [ID ...]      (in the pod workspace: base/ from build_layers.py, sharp/ from
  sharp_depth.py, mats/ from batch_materials.py, panos/ -> final/<id>/)
- distance.f32: sharp MoGe-2 depth (82 narrow views). Sky where two of three agree: Mask2Former's sky
  on 14 camera views, UperNet's on the whole panorama, and MoGe finding no surface there;
  only sky connected to the top of the picture (no 'sky' reflected in windows). Holes MoGe left in
  things that aren't sky are filled from around them.
- opaque.png: bake_photo_light.py with the sharp normals, the sun found from the light map, FORM_GAIN 5,
  MAX_DROP 1.5, MAX_LIFT 1.8 (Piazza Bologni's sharp5)."""
import json, os, shutil, subprocess, sys
import numpy as np, cv2
from PIL import Image
W, H = 2048, 1024
SKY = 7  # batch_materials CLASSES

def sky_and_depth(pid, out):
    da = np.fromfile(f'base/{pid}/distance.f32', np.float32).reshape(H, W)
    sh = np.fromfile(f'sharp/{pid}/distance-sharp.f32', np.float32).reshape(H, W)
    m = np.asarray(Image.open(f'mats/{pid}/material.png').convert('RGB'))[..., 1]
    # sky where at least two of three agree: Mask2Former's sky (sharp edges, but it calls the top of
    # every panorama sky where its views don't reach), UperNet's (whole panorama), MoGe found no surface
    votes = (m == SKY).astype(np.uint8) + (da <= 0) + (sh <= 0)
    sky = (votes >= 2).astype(np.uint8)
    # only sky reaching the top part of the picture (wrapping around the seam)
    wrap = np.concatenate([sky, sky[:, :64]], 1)
    n, comp = cv2.connectedComponents(wrap, connectivity=8)
    top = set(np.unique(comp[:H // 3][wrap[:H // 3] > 0])) - {0}
    sky = np.isin(comp[:, :W], list(top))
    # small specks of not-sky inside the sky (birds, wires) go; small sky holes inside things stay sky
    sky = cv2.morphologyEx(sky.astype(np.uint8), cv2.MORPH_CLOSE, np.ones((3, 3), np.uint8)).astype(bool)
    d = sh.copy()
    hole = (d <= 0) & ~sky
    if hole.any():
        ld = np.log(np.maximum(d, 1e-3)).astype(np.float32)
        ld[d <= 0] = 0
        lo, hi = ld[d > 0].min(), ld[d > 0].max()
        u8 = np.clip((ld - lo) / (hi - lo + 1e-6) * 65535, 0, 65535).astype(np.uint16)
        # inpaint on a 16-bit image (Telea), half res for speed
        f = cv2.inpaint(cv2.resize((u8 / 257).astype(np.uint8), (W // 2, H // 2), interpolation=cv2.INTER_AREA),
                        cv2.resize((d <= 0).astype(np.uint8), (W // 2, H // 2), interpolation=cv2.INTER_NEAREST), 6, cv2.INPAINT_TELEA)
        f = cv2.resize(f, (W, H), interpolation=cv2.INTER_LINEAR).astype(np.float32) / 255 * (hi - lo) + lo
        d = np.where(hole, np.exp(f), d)
    d[sky] = 0
    d.astype(np.float32).tofile(f'{out}/distance.f32')
    return float(sky.mean()), float(hole.mean())

def find_sun(pid, out):
    """the sun direction whose shading best explains the light map (no shadows; quarter res)"""
    meta = json.load(open(f'base/{pid}/meta.json'))
    s = np.fromfile(f'base/{pid}/{meta["surface"]}', np.float16).astype(np.float32).reshape(H, W, 3)
    lo = np.log(np.maximum(s.mean(-1), 1e-3))[::4, ::4]
    n = np.asarray(Image.open(f'sharp/{pid}/normals-sharp.png').convert('RGB')).astype(np.float32)[::4, ::4] / 255 * 2 - 1
    n /= np.linalg.norm(n, axis=-1, keepdims=True) + 1e-9
    d = np.fromfile(f'{out}/distance.f32', np.float32).reshape(H, W)[::4, ::4]
    ok = d > 0
    amb = n[..., 1] * 0.5 + 0.5
    best = (-2, 45, 0)
    for el in range(10, 85, 5):
        for az in range(0, 360, 10):
            e, a = np.radians(el), np.radians(az)
            L = np.array([np.cos(e) * np.sin(a), np.sin(e), np.cos(e) * np.cos(a)])
            sun = np.maximum((n * L).sum(-1), 0)
            A = np.stack([sun[ok], amb[ok], np.ones(ok.sum())], 1)
            t = np.exp(lo[ok]); c, *_ = np.linalg.lstsq(A, t, rcond=None)
            if c[0] <= 0: continue
            r = np.corrcoef(A @ c, t)[0, 1]
            if r > best[0]: best = (r, el, az)
    return best

for pid in sys.argv[1:]:
    out = f'final/{pid}'
    if os.path.exists(f'{out}/opaque.png'): continue
    os.makedirs(f'{out}/trial', exist_ok=True)
    meta = json.load(open(f'base/{pid}/meta.json'))
    shutil.copy(f'base/{pid}/{meta["surface"]}', out)
    for f in ('material.png', 'albedo.jpg', 'materials.json'): shutil.copy(f'mats/{pid}/{f}', out)
    shutil.copy(f'sharp/{pid}/normals-sharp.png', f'{out}/trial/')
    sky, holes = sky_and_depth(pid, out)
    r, el, az = find_sun(pid, out)
    meta.update(depth='MoGe-2 x82 narrow views (sharp_depth.py)', sky_masked=True, sky_fraction=round(sky, 4),
                sky='Mask2Former x14 views + UperNet', sun=[el, az], sun_fit=round(float(r), 3), light='bake_photo_light sharp5')
    json.dump(meta, open(f'{out}/meta.json', 'w'), indent=1)
    env = dict(os.environ, SUN=f'{el},{az}', NORMALS='normals-sharp.png', TAG='final', FORM_GAIN='5', MAX_DROP='1.5', MAX_LIFT='1.8')
    subprocess.run([sys.executable, 'bake_photo_light.py', 'final', 'panos', pid], env=env, check=True, capture_output=True)
    os.replace(f'{out}/opaque-final.png', f'{out}/opaque.png')
    print(f'{pid}: sky {sky:.1%}, holes filled {holes:.1%}, sun {el},{az} (fit {r:.2f})', flush=True)
