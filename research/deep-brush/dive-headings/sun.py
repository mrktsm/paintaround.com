import json, math, datetime, sys
pool = {x['id']: x for x in json.load(open('/Users/markotsymbaluk/Desktop/paintaround-gestures/shared/panorama-pool.json'))['items']}
def solar(lat, lon, t):  # NOAA approximation; t: UTC datetime -> (elevation, compass azimuth) degrees
    jd = t.timestamp() / 86400 + 2440587.5; n = jd - 2451545.0
    L = (280.460 + 0.9856474 * n) % 360; g = math.radians((357.528 + 0.9856003 * n) % 360)
    lam = math.radians(L + 1.915 * math.sin(g) + 0.020 * math.sin(2 * g)); eps = math.radians(23.439 - 4e-7 * n)
    ra = math.atan2(math.cos(eps) * math.sin(lam), math.cos(lam)); dec = math.asin(math.sin(eps) * math.sin(lam))
    gmst = (18.697374558 + 24.06570982441908 * n) % 24
    ha = math.radians(gmst * 15 + lon) - ra
    la = math.radians(lat)
    el = math.asin(math.sin(la) * math.sin(dec) + math.cos(la) * math.cos(dec) * math.cos(ha))
    az = math.atan2(-math.sin(ha), math.tan(dec) * math.cos(la) - math.sin(la) * math.cos(ha))
    return math.degrees(el), math.degrees(az) % 360
def tzguess(lon): return round(lon / 15)
if __name__ == '__main__':
    known = {'ph-quattro_canti': 190, 'ph-palermo_sidewalk': 325, 'ph-urban_alley_01': 345, 'ph-stone_alley_02': 145, 'ph-stone_alley_03': 200}
    for pid in sys.argv[1:] or known:
        p = pool.get(pid); m = json.load(open(f'../metas/{pid}/meta.json'))
        if not p or not p.get('capturedAt'): print(pid, 'no time'); continue
        t = datetime.datetime.fromtimestamp(p['capturedAt'] / 1000, datetime.timezone.utc)
        el_p, az_p = m['sun']
        out = []
        for label, shift in (('utc', 0), ('local', -tzguess(p['longitude']))):
            el, az = solar(p['latitude'], p['longitude'], t + datetime.timedelta(hours=shift))
            out.append(f"{label}: sun el {el:.0f} az {az:.0f} -> heading {(az - az_p) % 360:.0f}")
        print(pid, t.strftime('%Y-%m-%d %H:%M'), f"photo sun el {el_p} az {az_p} fit {m['sun_fit']}", '|', ' | '.join(out), '| known', known.get(pid))
