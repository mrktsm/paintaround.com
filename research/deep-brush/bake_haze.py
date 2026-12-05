"""
The air between the camera and each point, for paint (haze.png + haze.json; client Relief.haze).

Far things look paler and closer to the sky's colour; paint of one even colour at every distance
reads as a picture in front of you rather than paint in the place. h = 1 - exp(-metres / HAZE_M),
and the colour is the photo's sky just above the horizon (linear RGB, x0.9).

Distances in metres: MoGe-2's (distance-moge2.f32) where there is one, else distance.f32 scaled so
the ground straight below is 1.7 m down.

  python bake_haze.py DEEP_LAYERS_DIR PHOTO_DIR id [id ...]
"""
import json, sys
from pathlib import Path
import numpy as np
from PIL import Image

W, H = 2048, 1024
HAZE_M = 130.0  # chosen by eye at Piazza Bologni (Dec 2026)


def bake(root, photos, pid):
    y, x = np.mgrid[0:H, 0:W]
    lat = np.pi / 2 - (y + 0.5) / H * np.pi
    moge = Path(f'{root}/{pid}/distance-moge2.f32')
    d = np.fromfile(moge if moge.exists() else f'{root}/{pid}/distance.f32', np.float32).reshape(H, W)
    if not moge.exists():
        below = (d > 0) & (lat < np.radians(-60))
        d = d * (1.7 / np.median((np.sin(lat) * -d)[below]))
    h = np.where(d > 0, 1 - np.exp(-np.maximum(d, 0) / HAZE_M), 0)
    img = Image.fromarray(np.round(h * 255).astype(np.uint8)).resize((W // 2, H // 2), Image.BILINEAR)
    img.save(f'{root}/{pid}/haze.png', optimize=True)
    photo = (np.asarray(Image.open(f'{photos}/{pid}.jpg').convert('RGB').resize((W, H), Image.LANCZOS)).astype(np.float32) / 255) ** 2.2
    sky = (d <= 0) & (lat > 0) & (lat < np.radians(12))
    if sky.sum() < 500:
        sky = (d <= 0) & (lat > 0)
    color = (photo[sky].mean(0) if sky.sum() > 500 else photo.reshape(-1, 3).mean(0)) * 0.9
    json.dump({'color': [round(float(c), 4) for c in color], 'haze_m': HAZE_M}, open(f'{root}/{pid}/haze.json', 'w'))
    print(pid, f'haze at 30 m {1 - np.exp(-30 / HAZE_M):.2f}, sky colour {np.round(color, 3)}')


if __name__ == '__main__':
    for pid in sys.argv[3:]:
        bake(sys.argv[1], sys.argv[2], pid)
