/**
 * The 1€ filter (Casiez, Roussel & Vogel, CHI 2012) for a pointer's screen position: smooths a lot
 * when the pointer moves slowly (hand tremor, mouse jitter: steadier lines on a thin branch or a
 * pole) and hardly at all when it moves fast (no lag on quick strokes). Two knobs: `minCutoff` (Hz,
 * lower = steadier when slow) and `beta` (higher = less lag when fast).
 */
export class OneEuro {
  private x: [number, number] | null = null;
  private dx: [number, number] = [0, 0];
  private t = 0;

  private readonly minCutoff: number;
  private readonly beta: number;
  private readonly dCutoff: number;

  constructor(minCutoff = 1.5, beta = 0.02, dCutoff = 1) {
    this.minCutoff = minCutoff;
    this.beta = beta;
    this.dCutoff = dCutoff;
  }

  /** The smoothed point for a raw one at time `ms`. */
  filter(x: number, y: number, ms: number): [number, number] {
    if (!this.x) {
      this.x = [x, y];
      this.t = ms;
      return [x, y];
    }
    const dt = Math.max(1e-3, (ms - this.t) / 1000);
    this.t = ms;
    const ad = alpha(this.dCutoff, dt);
    const vx = (x - this.x[0]) / dt, vy = (y - this.x[1]) / dt;
    this.dx = [this.dx[0] + ad * (vx - this.dx[0]), this.dx[1] + ad * (vy - this.dx[1])];
    const a = alpha(this.minCutoff + this.beta * Math.hypot(this.dx[0], this.dx[1]), dt);
    this.x = [this.x[0] + a * (x - this.x[0]), this.x[1] + a * (y - this.x[1])];
    return [this.x[0], this.x[1]];
  }
}

const alpha = (cutoff: number, dt: number) => 1 / (1 + 1 / (2 * Math.PI * cutoff * dt));
