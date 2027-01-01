/**
 * The way a dive takes (dive.ts): a flight to the place where it's far off, then down into it. Worked out before
 * it sets off, so what it passes over can be sent for (tilePlan.ts).
 *
 * Pure.
 */
import { EYE } from './diveShell.ts';
import { smoothPath, type Look } from './tilePlan.ts';

export interface Pose { lng: number; lat: number; alt: number; bearing: number; pitch: number }
export interface Path {
  at(s: number): Pose;
  /** the height its last part, straight down, starts from */
  top: number;
}

/** metres up where tilting up to eye level starts */
export const TILT_M = 12;
const DIVE_MS = 2800;
/** metres up where the flight hands over to the descent into the place */
export const HANDOVER_M = 1500;
/** the longest a flight across the map takes, ms (then the descent) */
const FLIGHT_MAX_MS = 5500;
/** how much of the way down the place takes to come to the middle of the screen */
const CENTRE_SHARE = 0.4;
/** below this it's the 3D street, not the map any more, metres */
export const STREET_M = 220;

export const smoothstep = (a: number, b: number, x: number) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
export const mix = (a: number, b: number, t: number) => a + (b - a) * t;
/** this angle, turned by whole turns to be nearest `near` (so it never spins the long way) */
export const unwrap = (a: number, near: number) => a + Math.round((near - a) / 360) * 360;
const ease = (t: number) => t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2;
/** the dive's pace: speeding up over the first GLIDE_END, steady, slowing over the last (the flight's
 * own path keeps the ground's pace steady; an ease-in-out on top ran its middle at three times that) */
const GLIDE_END = 0.18;
export const glide = (t: number) => {
  const a = GLIDE_END, v = 1 / (1 - a);
  if (t < a) return (v / (2 * a)) * t * t;
  if (t > 1 - a) return 1 - (v / (2 * a)) * (1 - t) ** 2;
  return v * (t - a / 2);
};

/** Metres on the ground around a place. */
export const groundAround = ([lng, lat]: [number, number]) => {
  const perLng = 111_320 * Math.cos(lat * Math.PI / 180), perLat = 111_320;
  return {
    distance: (p: { lng: number; lat: number }) => Math.hypot((p.lng - lng) * perLng, (p.lat - lat) * perLat),
    /** which way it is to there, radians */
    toward: (p: { lng: number; lat: number }) => Math.atan2((p.lng - lng) * perLng, (p.lat - lat) * perLat),
    /** the spot this many metres away, that way */
    spot: (toward: number, m: number): [number, number] => [lng + (m * Math.sin(toward)) / perLng, lat + (m * Math.cos(toward)) / perLat],
  };
};

/**
 * The flight to a place, then down into it. Far off for how high you are, it flies the smooth path
 * (tilePlan.ts): the camera goes as high as it must for the ground to never rush past faster than a steady
 * pace on screen, crosses up there and comes down near the place (Dec 2026: it skimmed the map a few hundred
 * metres up, faster than the map could load). It hands over HANDOVER_M above the place to the descent: a
 * straight line to the spot at a steady rate (height as a ratio), so what you clicked stays put on screen and
 * grows, tilting up to eye level only from TILT_M down. Facing `bearing` in the street; any turn from the
 * start's to it happens while it's still the map (above STREET_M), never in the 3D.
 *
 * `onScreen`: the place is in view at the start. `hurry`: how much sooner than at that steady rate it loses
 * height (1: steady; see hurryFor in dive.ts), asked as it goes.
 */
export function pathInto(place: [number, number], start: Pose, { onScreen, bearing = start.bearing, hurry = () => 1 }: { onScreen: boolean; bearing?: number; hurry?: () => number }): Path & { ms: number; easing(t: number): number } {
  const ground = groundAround(place), d0 = ground.distance(start), toward = unwrap(bearing, start.bearing);
  const from = d0 > 5 ? ground.toward(start) : 0;
  const alt0 = Math.max(start.alt, EYE * 2), lnB = Math.log(EYE);
  // the place on screen already: straight down the line of sight to it from where you are, so it
  // stays put and grows (a flight first panned and zoomed out, then came back in: Dec 2026)
  const direct = d0 < 5 || onScreen; // (rising starts above the place: d0 0)
  // else the flight ends right above it, as high as you were if that's lower
  const top = direct ? alt0 : Math.min(alt0, HANDOVER_M), dTop = direct ? d0 : 0;
  const u1 = d0 - dTop; // ground to cross before that
  const fly = !direct && (u1 > top * 0.1 || alt0 > top * 1.01);
  const flight = fly ? smoothPath(alt0, top, u1 < 1 ? 0 : u1) : null;
  // a steady pace: ~1.3 widths of view a second, but not so long a flight drags
  // (from high up, straight down takes a little longer)
  const flightMs = flight ? Math.min(FLIGHT_MAX_MS, Math.max(900, (flight.length / 1.3) * 1000)) : direct ? 500 * Math.max(0, Math.log10(alt0 / HANDOVER_M)) : 0;
  const share = flight ? flightMs / (flightMs + DIVE_MS) : 0;
  const sStreet = share + (1 - share) * Math.max(0, Math.log(top / STREET_M) / Math.log(top / EYE)); // where it stops being the map
  return {
    ms: DIVE_MS + flightMs,
    easing: fly ? glide : ease,
    top,
    at(s) {
      let alt: number, away: number, steady = Infinity;
      if (flight && s < share) {
        const [u, w] = flight.at((s / share) * flight.length);
        alt = w; away = d0 - u;
      } else {
        const q = share < 1 ? (s - share) / (1 - share) : 1;
        alt = Math.exp(mix(Math.log(top), lnB, 1 - (1 - q) ** hurry()));
        steady = Math.exp(mix(Math.log(top), lnB, q));
        // the place comes to the middle of the screen over the first part of the way down, then it's
        // straight down into it (along the line of sight it stayed off to the side until the last
        // metres, and on a narrow phone screen off it: Dec 2026)
        away = alt * (dTop / top) * (1 - smoothstep(0, CENTRE_SHARE, q));
      }
      const [lng, lat] = ground.spot(from, away);
      const tq = Math.min(1, Math.max(0, Math.log(TILT_M / steady) / Math.log(TILT_M / EYE)));
      const turn = sStreet > 0 ? smoothstep(0, sStreet, s) : 1;
      return { lng, lat, alt, bearing: mix(start.bearing, toward, turn), pitch: 90 * tq * tq * (3 - 2 * tq) };
    },
  };
}

/** What a flight ends on stays on show: this long counts as a while (tilePlan's DWELL_MS), ms. */
export const STAY_MS = 1000;
/** What the map shows along the way, for tilePlan.ts: down to where the camera tilts up out of it. `fov`: the
 * map's, degrees from top to bottom; `from`, `to`: the part of the way, as it's played over `ms`. */
export function looksAlong(path: Path, from: number, to: number, ms: number, easing: (t: number) => number, fov: number): { at: number; look: Look }[] {
  const looks: { at: number; look: Look }[] = [], k = 2 * Math.tan((fov * Math.PI) / 360);
  for (let at = 0; at <= ms; at += 50) {
    const { lng, lat, alt, bearing } = path.at(mix(from, to, easing(at / ms)));
    if (alt > TILT_M) looks.push({ at, look: { lng, lat, bearing, metres: alt * k } });
  }
  const last = looks.at(-1);
  if (last && last.at > ms - 50) looks.push({ at: ms + STAY_MS, look: last.look }); // (it ends on the map)
  return looks;
}
