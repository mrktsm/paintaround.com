"""Find each place's compass heading (bearing of the photo's middle) and GPS offset by lining the photo's
ground, seen from above, up with Esri's satellite picture. Usage: python heading.py id [id ...]
Prints: id heading dx dy (metres east/north to move the place) score second-best-heading score2"""
import sys, os, json, math, urllib.request, io
import numpy as np, cv2
from scipy.signal import fftconvolve

HERE = os.path.dirname(os.path.abspath(__file__))
PHOTOS = '/Users/markotsymbaluk/Desktop/paintaround.com/client/public/panorama-pool'
EYE, GW, GH = 1.7, 512, 256
MPP = 0.2            # metres per pixel of the top-down pictures
R = 22               # metres of ground around the camera
SEARCH = 12          # metres the GPS may be off
Z = 19
OUTLINE = os.environ.get('OUTLINE') == '1'
places = json.load(open(f'{HERE}/places.json'))


def tile(x, y):
    p = f'{HERE}/tiles/{Z}_{x}_{y}.jpg'
    if not os.path.exists(p):
        os.makedirs(f'{HERE}/tiles', exist_ok=True)
        url = f'https://services.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{Z}/{y}/{x}'
        data = urllib.request.urlopen(urllib.request.Request(url, headers={'User-Agent': 'heading-align'}), timeout=30).read()
        open(p, 'wb').write(data)
    return cv2.imread(p)


def satellite(lat, lon, half_m):
    """north-up picture, MPP m/px, centred on lat/lon, 2*half_m across"""
    n = 2 ** Z
    fx = (lon + 180) / 360 * n * 256
    fy = (1 - math.log(math.tan(math.radians(lat)) + 1 / math.cos(math.radians(lat))) / math.pi) / 2 * n * 256
    mpp = 156543.03392 * math.cos(math.radians(lat)) / n
    r = half_m / mpp + 2
    x0, x1, y0, y1 = int((fx - r) // 256), int((fx + r) // 256), int((fy - r) // 256), int((fy + r) // 256)
    mosaic = np.vstack([np.hstack([tile(x, y) for x in range(x0, x1 + 1)]) for y in range(y0, y1 + 1)])
    S = int(round(2 * half_m / MPP))
    g = (np.arange(S) + 0.5) * MPP - half_m
    E, N = np.meshgrid(g, -g)
    mx = (fx + E / mpp - x0 * 256).astype(np.float32)
    my = (fy - N / mpp - y0 * 256).astype(np.float32)
    return cv2.remap(mosaic, mx, my, cv2.INTER_LINEAR)


def ground(pid):
    d = np.fromfile(f'{HERE}/dive/{pid}/dive.f32', np.float32)
    down, D = d[0], d[1:].reshape(GH + 1, GW + 1)
    k = EYE / down
    img = cv2.imread(f'{PHOTOS}/{pid}.jpg')
    H, W = 1024, 2048
    img = cv2.resize(img, (W, H), interpolation=cv2.INTER_AREA)
    Dn = cv2.resize(D[:, :GW], (W, H), interpolation=cv2.INTER_NEAREST)  # nearest: no blending with sky's 0
    v = (np.arange(H) + 0.5) / H
    u = (np.arange(W) + 0.5) / W
    lat = (np.pi / 2 - v * np.pi)[:, None]
    lon = (u * 2 * np.pi - np.pi)[None, :]
    # flat floor: a ground pixel's depth is EYE / sin(-lat) times this place's depth scale, which bends with
    # elevation (the depth is bowl-shaped); walls stand in front of the floor, so they're nearer than that
    with np.errstate(divide='ignore', invalid='ignore'):
        q = Dn * (-np.sin(lat)) / EYE
    rows = np.where((lat[:, 0] < -np.radians(20)) & (lat[:, 0] > -np.radians(70)))[0]
    med = np.array([np.median(q[j][Dn[j] > 0]) if (Dn[j] > 0).sum() > 50 else np.nan for j in rows])
    good = ~np.isnan(med)
    a1, a0 = np.polyfit(lat[rows[good], 0], med[good], 1)
    fit = (a1 * lat + a0)
    hd = EYE / np.tan(np.maximum(-lat, 1e-3)) * np.ones_like(Dn)
    ok = (Dn > 0) & (q > 0.85 * fit) & (lat < -np.radians(4)) & (lat > -np.radians(70)) & (hd < R)
    lonb = np.broadcast_to(lon, ok.shape)
    if OUTLINE:
        # each column's farthest ground pixel, if a wall stops it inside R: the wall's foot
        okc = ok.copy(); okc[: H // 2] = False
        first = np.where(okc.any(0), okc.argmax(0), -1)  # topmost ground row per column
        cols = np.where(first > 0)[0]
        r = hd[first[cols], cols]
        keep = r < R * 0.95
        cols, r = cols[keep], r[keep]
        return lon[0, cols], r, np.full((len(cols), 3), 255, np.float32)
    return lonb[ok], hd[ok], img[ok].astype(np.float32)


def render(lon, hd, col, h):
    b = lon + math.radians(h)
    e, n = np.sin(b) * hd, np.cos(b) * hd
    S = int(round(2 * R / MPP))
    ix = np.clip(((e + R) / MPP).astype(int), 0, S - 1)
    iy = np.clip(((R - n) / MPP).astype(int), 0, S - 1)
    acc = np.zeros((S, S, 3), np.float32); cnt = np.zeros((S, S), np.float32)
    np.add.at(acc, (iy, ix), col); np.add.at(cnt, (iy, ix), 1)
    m = cnt > 0
    acc[m] /= cnt[m][:, None]
    return acc, m


def feat(bgr, edges=False):
    g = cv2.cvtColor(bgr.astype(np.uint8), cv2.COLOR_BGR2GRAY).astype(np.float32)
    g = cv2.GaussianBlur(g, (0, 0), 1.0)
    if edges:
        g = cv2.GaussianBlur(np.hypot(cv2.Sobel(g, cv2.CV_32F, 1, 0), cv2.Sobel(g, cv2.CV_32F, 0, 1)), (0, 0), 2.0)
    return g


def match(pid):
    lat, lon0 = places[pid][:2]
    lon, hd, col = ground(pid)
    sat = satellite(lat, lon0, R + SEARCH)
    I = feat(sat, OUTLINE)
    I2 = I * I
    best = []
    for h in range(0, 360, 5):
        T, M = render(lon, hd, col, h)
        if OUTLINE:
            Tf = cv2.GaussianBlur(M.astype(np.float32), (0, 0), 2.0); M = np.ones_like(Tf)
        else:
            M = cv2.erode(M.astype(np.uint8), np.ones((3, 3), np.uint8)).astype(np.float32)
            Tf = feat(T) * M
        n = M.sum()
        if n < 500 or (OUTLINE and len(lon) < 60): return None
        Tz = (Tf - Tf[M > 0].mean()) * M
        flip = lambda a: a[::-1, ::-1]
        sI = fftconvolve(I, flip(M), 'valid'); sI2 = fftconvolve(I2, flip(M), 'valid')
        sIT = fftconvolve(I, flip(Tz), 'valid')
        ncc = sIT / (np.sqrt(np.maximum(sI2 - sI * sI / n, 1e-6)) * np.sqrt((Tz * Tz).sum()) + 1e-6)
        y, x = np.unravel_index(np.argmax(ncc), ncc.shape)
        c = (ncc.shape[0] - 1) / 2
        best.append((float(ncc[y, x]), h, (x - c) * MPP, -(y - c) * MPP))
    best.sort(reverse=True)
    top = best[0]
    second = next((b for b in best if min(abs(b[1] - top[1]), 360 - abs(b[1] - top[1])) > 30), best[1])
    return top, second, int(n)


def sheet(pid, h, dx, dy, path):
    lat, lon0 = places[pid][:2]
    lon, hd, col = ground(pid)
    T, M = render(lon, hd, col, h)
    sat = satellite(lat, lon0, R + SEARCH)
    c = sat.shape[0] // 2; S = T.shape[0]
    x0 = int(round(c + dx / MPP - S / 2)); y0 = int(round(c - dy / MPP - S / 2))
    crop = sat[y0:y0 + S, x0:x0 + S].copy()
    over = crop.copy(); over[M] = (0.6 * T[M] + 0.4 * crop[M]).astype(np.uint8)
    out = np.hstack([crop, over, np.where(M[..., None], T, 0).astype(np.uint8)])
    cv2.putText(out, f'{pid} h={h} off={dx:.0f},{dy:.0f}', (4, 14), cv2.FONT_HERSHEY_SIMPLEX, 0.45, (255, 255, 255), 1, cv2.LINE_AA)
    cv2.imwrite(path, out)


if __name__ == '__main__':
    for pid in sys.argv[1:]:
        try:
            r = match(pid)
        except Exception as e:
            print(pid, 'ERROR', e, flush=True); continue
        if r is None:
            print(pid, 'NOGROUND', flush=True); continue
        (s, h, dx, dy), (s2, h2, _, _), n = r
        print(f'{pid} {h} {dx:.1f} {dy:.1f} {s:.3f} {h2} {s2:.3f} {n}', flush=True)
        os.makedirs(f'{HERE}/sheets', exist_ok=True)
        sheet(pid, h, dx, dy, f'{HERE}/sheets/{pid}.jpg')
