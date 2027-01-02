/**
 * The light opaque paint is in, at each point of a place: the surface map (deep/lightMap) times what this
 * makes of it. That map can carry the surface's own pattern with its light (stains, joints, colour
 * patches), and the objects' own colour; none of that shows through paint.
 */
export interface PaintLight {
  /** The photo's size: the camera's grain on paint goes by its pixels. */
  w: number; h: number;
  /** What to take out of the surface map (log, 128 +- 127 = +-2), a byte a pixel. Absent: nothing. */
  pattern?: Sheet;
  /** The light's colour instead of the surface map's (128 = 1, +-128 = +-0.5), RGBA bytes. */
  tint?: Sheet;
}
export interface Sheet { w: number; h: number; data: Uint8Array }
