/** The drawing tools. */
import type { ToolType } from '../deep/decalTools';

export type { ToolType };
/** What can be picked in the toolbar. */
export type Tool = ToolType | 'eraser';

/** Brush radius on screen per tool (px at the stroke's start), measured from real strokes: the
 * ring's line (the middle of its outline) runs along the paint's edge (Dec 2026, on a flat wall). */
export const BRUSH_RADIUS: Record<Tool, number> = {
  pencil: 6.5, // slow: about 15 px wide, fast: 10 (deep/brushParts PENCIL_WIDTH x its size)
  marker: 15, // its wet edge varies stroke to stroke: about 24 to 36 px wide, 29 on average
  crayon: 12,
  fountainPen: 10, // its width when drawn slowly, as you do when aiming (fast strokes thin out)
  watercolor: 18, // the paint brush (deep/decalTools BRUSH_WIDTH x its size)
  eraser: 12,
};

/** How much bigger or smaller a brush may be made, and by how much at a time. */
const SIZES = { min: 0.4, max: 2.2, step: 1.12 };
export function resized(size: number, steps: number): number {
  const next = Math.min(SIZES.max, Math.max(SIZES.min, size * SIZES.step ** steps));
  return Math.abs(next - 1) < 0.05 ? 1 : next; // the usual size is easy to get back to
}

export const lineWidth = (tool: ToolType): number => (tool === 'marker' ? 8 : 3);
