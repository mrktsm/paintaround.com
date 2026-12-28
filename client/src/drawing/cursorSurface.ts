import { blendedDepthAt, cursorSurfaceNormal, dirFromBasic, isDepthOccluder, objectLabelAt, paintDepth, SurfaceDecal, surfaceDepthAt, surfaceRing, type DeepData } from "../deep/surfaceDecal";
import type { DecalState } from "./surfaceStrokes";

export type BasicPoint = [number, number];
export const OCCLUDED_CURSOR_DASH = "3 3";

/** Build the footprint on the active surface, even when the center ray hits an occluder. */
export function surfaceCursorOutline(
  place: DeepData,
  center: BasicPoint,
  radius: number,
  radPerPx: number,
  active?: DecalState | null,
): { points: BasicPoint[]; occluded: boolean[]; allowsPaint: (u: number, v: number) => number } | null {
  const deep = active?.deep ?? paintDepth(place, ...center);
  // Clutter smoothing can widen a pole in the paint geometry. Use the original
  // depths for the cursor unless this place has silhouettes aligned to the photo.
  const data = deep.cursorDepth ? { ...deep, dist: deep.cursorDepth } : deep;
  const hit = objectLabelAt(deep, ...center);
  const id = active?.geo.objectId ?? hit;
  const hitDepth = surfaceDepthAt(data, ...center);
  const occludedAtCenter = active && (active.geo.hasObjectMask
    ? hitDepth * 1.12 < active.geo.distanceAt(...active.prev.basic)
    : isDepthOccluder(deep, active.prev.basic, center, active.way));
  const onSurface = hit === id && hitDepth > 0 && !active?.gap && !occludedAtCenter;
  const at = active && !onSurface ? active.prev.basic : center;
  const scale = active?.geo.worldPerPxAt(...at) ?? undefined;
  const normal = cursorSurfaceNormal(data, ...at);
  const decal = SurfaceDecal.create(data, ...at, radPerPx, scale, true, normal);
  if (!decal) return null;

  const basis = decal.basis;
  if (active && !onSurface) {
    const projected = decal.pointOnPlane(...center, basis.nSurf);
    // At a grazing angle the current plane can miss the cursor ray. Keep the depth
    // of the last visible sample in that case so the outline still follows the pointer.
    const [x, y, z] = dirFromBasic(...center);
    const d = Math.hypot(...basis.P0);
    basis.P0 = projected ?? [x * d, y * d, z * d];
  }
  const onMask = (u: number, v: number) => objectLabelAt(deep, u, v) === id;
  /** How much of the paint shows here, 0..1: soft over a sliver of a depth pixel at an edge (a hard
   * per-pixel cut was a staircase along every pole and car). */
  const allowsPaint = (u: number, v: number): number => {
    if (!onMask(u, v)) return 0;
    if (id) return surfaceDepthAt(data, u, v) > 0 ? 1 : 0; // a curated silhouette is more precise than a local plane test
    const projected = decal.pointOnPlane(u, v, basis.nSurf);
    const expected = projected ? Math.hypot(...projected) : 0;
    if (!expected) return surfaceDepthAt(data, u, v) > 0 ? 1 : 0;
    const d = blendedDepthAt(data, u, v, expected * 4);
    const ratio = Math.max(d, expected) / Math.min(d, expected);
    const t = Math.max(0, Math.min(1, (ratio - 1.09) / 0.06));
    return 1 - t * t * (3 - 2 * t);
  };
  const occluded: boolean[] = [];
  const points = surfaceRing(data, basis, radius * basis.s, 64, 20, onMask, occluded);
  return { points, occluded, allowsPaint };
}

/** Split the projected outline at depth edges, keeping both sides of each transition joined. */
export function cursorPaths(projected: (BasicPoint | null)[], occluded?: boolean[]): { solid: string; dashed: string } {
  const paths = ["", ""];
  let previous = -1;
  const append = (style: number, a: BasicPoint, b: BasicPoint) => {
    if (previous !== style) paths[style] += `M${a[0].toFixed(1)},${a[1].toFixed(1)}`;
    paths[style] += `L${b[0].toFixed(1)},${b[1].toFixed(1)}`;
    previous = style;
  };
  for (let i = 1; i < projected.length; i++) {
    const a = projected[i - 1], b = projected[i];
    if (!a || !b) {
      previous = -1;
      continue;
    }
    const from = occluded?.[i - 1] ? 1 : 0, to = occluded?.[i] ? 1 : 0;
    if (from === to) {
      append(from, a, b);
    } else {
      const mid: BasicPoint = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
      append(from, a, mid);
      append(to, mid, b);
    }
  }
  if (projected.every(Boolean)) {
    if (paths[0] && !paths[1]) paths[0] += "Z";
    if (paths[1] && !paths[0]) paths[1] += "Z";
  }
  return { solid: paths[0], dashed: paths[1] };
}
