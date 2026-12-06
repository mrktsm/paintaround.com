import numpy as np, cv2, colorsys, sys
def wheel(n):
    """a colour wheel as a sinebow (each of red, green, blue a smooth sine around the wheel: no
    corners at yellow, cyan, magenta as HSV has, that made spokes), white in the middle fading out
    smoothly to full colour at the edge"""
    y, x = np.mgrid[0:n, 0:n] + 0.5
    dx, dy = (x - n / 2) / (n / 2), (y - n / 2) / (n / 2)
    h = (np.arctan2(dx, -dy) / (2 * np.pi)) % 1  # red at the top, clockwise
    t = np.clip(np.hypot(dx, dy) / 0.84, 0, 1)
    e = (t * t * (3 - 2 * t)) ** 0.85
    rgb = np.stack([np.sin(np.pi * (0.5 - h + k / 3)) ** 2 for k in (0, 1, 2)], -1)
    rgb = 1 - e[..., None] * 0.92 * (1 - rgb)  # white in the middle
    return rgb[..., ::-1].astype(np.float32)
def icon(size, outer, inner, bg=None, shadow=False):
    S = 4; n = size * S
    y, x = np.mgrid[0:n, 0:n] + 0.5
    r = np.hypot(x - n / 2, y - n / 2) / n
    img = np.zeros((n, n, 4), np.float32)
    if bg is not None: img[..., :3] = np.array(bg[::-1]) / 255; img[..., 3] = 1
    if shadow:
        sh = np.clip((outer + 0.02 - r) / 0.03, 0, 1) * 0.35
        sh = cv2.GaussianBlur(sh, (0, 0), n * 0.01); off = int(n * 0.008)
        sh = np.roll(sh, off, 0); img[..., :3] *= (1 - sh[..., None]); 
    ring = r <= outer
    img[ring, :3] = 1; img[ring, 3] = 1
    w = wheel(n); inside = r <= inner
    img[inside, :3] = w[inside]
    out = cv2.resize(img, (size, size), interpolation=cv2.INTER_AREA)
    return (np.clip(out, 0, 1) * 255).round().astype(np.uint8)
bg = (44, 44, 46)
d = sys.argv[1]
cv2.imwrite(f'{d}/favicon.png', icon(512, 0.478, 0.418))
for s in (512, 192): cv2.imwrite(f'{d}/icon-{s}.png', icon(s, 0.37, 0.324, bg, True)[..., :3])
cv2.imwrite(f'{d}/apple-touch-icon.png', icon(180, 0.37, 0.324, bg, True)[..., :3])
