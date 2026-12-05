import sys, os, numpy as np, cv2
os.environ['OUTLINE'] = '0'
import heading as H
def hist(img, mask=None, nb=90):
    gx, gy = cv2.Sobel(img, cv2.CV_32F, 1, 0, ksize=3), cv2.Sobel(img, cv2.CV_32F, 0, 1, ksize=3)
    mag = np.hypot(gx, gy); ang = (np.degrees(np.arctan2(-gy, gx)) % 180)  # image y down -> north up
    if mask is not None: mag = mag * mask
    h, _ = np.histogram(ang, bins=nb, range=(0, 180), weights=mag)
    h = np.convolve(np.r_[h[-3:], h, h[:3]], np.ones(5) / 5, 'same')[3:-3]
    return h / (np.linalg.norm(h) + 1e-9)
def run(pid):
    lat, lon0 = H.places[pid][:2]
    lon, hd, col = H.ground(pid)
    T, M = H.render(lon, hd, col, 0)
    sat = H.satellite(lat, lon0, H.R)
    S = sat.shape[0]; yy, xx = np.mgrid[:S, :S]; disk = ((xx - S / 2) ** 2 + (yy - S / 2) ** 2 < (S / 2) ** 2).astype(np.float32)
    hs = hist(cv2.GaussianBlur(cv2.cvtColor(sat, cv2.COLOR_BGR2GRAY).astype(np.float32), (0, 0), 1.5), disk)
    # the ground's own lines (paving, kerbs) and its outline (walls' feet)
    g = cv2.GaussianBlur(cv2.cvtColor(T.astype(np.uint8), cv2.COLOR_BGR2GRAY).astype(np.float32), (0, 0), 1.5)
    inner = cv2.erode(M.astype(np.uint8), np.ones((5, 5), np.uint8)).astype(np.float32)
    ht = hist(g, inner) + hist(cv2.GaussianBlur(M.astype(np.float32) * 255, (0, 0), 2), None)
    ht /= np.linalg.norm(ht)
    # photo turned by h: its line at angle a appears at a - h (compass clockwise, math angle anticlockwise)
    sc = [float(np.dot(np.roll(ht, -int(round(h / 2))), hs)) for h in range(0, 180, 2)]
    best = int(np.argmax(sc)) * 2
    return best, sc
if __name__ == '__main__':
    known = {'ph-quattro_canti': 190, 'ph-palermo_sidewalk': 325, 'ph-urban_alley_01': 345, 'ph-stone_alley_02': 145, 'ph-stone_alley_03': 200}
    for pid in sys.argv[1:] or known:
        b, sc = run(pid)
        k = known.get(pid)
        print(pid, 'best mod180', b, 'mod90', b % 90, '| known', k, (k % 90) if k is not None else '', f'score {max(sc):.2f}')
