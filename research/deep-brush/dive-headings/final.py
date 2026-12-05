import sys, os, json, datetime, numpy as np, cv2
from scipy.signal import fftconvolve
os.environ['OUTLINE'] = '0'
import heading as H, orient as O, sun as SUN
split = json.load(open('split.json'))
def ncc_at(pid, hs):
    lat, lon0 = H.places[pid][:2]
    lon, hd, col = H.ground(pid)
    I = H.feat(H.satellite(lat, lon0, H.R + H.SEARCH)); I2 = I * I
    res = []
    for h in hs:
        T, M = H.render(lon, hd, col, h % 360)
        M = cv2.erode(M.astype(np.uint8), np.ones((3, 3), np.uint8)).astype(np.float32)
        Tf = H.feat(T) * M; n = M.sum()
        Tz = (Tf - Tf[M > 0].mean()) * M
        f = lambda a: a[::-1, ::-1]
        sI, sI2, sIT = fftconvolve(I, f(M), 'valid'), fftconvolve(I2, f(M), 'valid'), fftconvolve(I, f(Tz), 'valid')
        ncc = sIT / (np.sqrt(np.maximum(sI2 - sI * sI / n, 1e-6)) * np.sqrt((Tz * Tz).sum()) + 1e-6)
        y, x = np.unravel_index(np.argmax(ncc), ncc.shape); c = (ncc.shape[0] - 1) / 2
        res.append((float(ncc[y, x]), h % 360, (x - c) * H.MPP, -(y - c) * H.MPP))
    return res
def sun_heading(pid):
    p = SUN.pool[pid]; m = json.load(open(f'../metas/{pid}/meta.json'))
    if not p.get('capturedAt') or not m.get('sun'): return None
    t = datetime.datetime.fromtimestamp(p['capturedAt'] / 1000, datetime.timezone.utc)
    el, az = SUN.solar(p['latitude'], p['longitude'], t)
    if el < 15 or m['sun_fit'] < 0.3: return None
    return round((az - m['sun'][1]) % 360), m['sun_fit']
for pid in sys.argv[1:]:
    try:
        b, _ = O.run(pid)
        if pid in split['indoor']:
            print(json.dumps({'id': pid, 'indoor': True, 'b': b}), flush=True); continue
        a = max(ncc_at(pid, range(b - 8, b + 9, 2)))
        c = max(ncc_at(pid, range(b + 172, b + 189, 2)))
        out = {'id': pid, 'b': b, 'A': a, 'B': c, 'sun': sun_heading(pid)}
        print(json.dumps(out), flush=True)
        os.makedirs('cand', exist_ok=True)
        H.sheet(pid, a[1], a[2], a[3], f'cand/{pid}_A.jpg'); H.sheet(pid, c[1], c[2], c[3], f'cand/{pid}_B.jpg')
    except Exception as e:
        print(json.dumps({'id': pid, 'error': str(e)}), flush=True)
