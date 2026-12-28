import type { BakedPiece } from "../deep/geodesicMap";
import type { Scene } from "./scene";
import { releasePiece, startBaking, type DecalState } from "./surfaceStrokes";

/** Work per frame (ms), and how many pieces may wait: each one's surface map takes a good 20 MB. */
const SLICE = 4, WAITING = 2;

interface Job { st: DecalState; started: boolean; done: (piece: BakedPiece | null) => void }

/**
 * Turns finished pieces of strokes into pictures, a little every frame. All in one go, a long line stood
 * still for a moment where it ran past the piece it was on. Until its picture is there a piece stays on
 * screen as it was painted (StrokeRenderer), which looks the same.
 */
export class PieceBaker {
  /** Oldest first: a stroke's pieces are done in the order they were painted. */
  private readonly jobs: Job[] = [];
  private frame: number | null = null;
  private readonly scene: Scene;

  constructor(scene: Scene) {
    this.scene = scene;
  }

  /** This piece is finished. Calls `done` with its picture (null: nothing to see); its surface map is freed. */
  add(st: DecalState, done: Job["done"]): void {
    st.ended = true;
    this.jobs.push({ st, started: false, done });
    if (this.jobs.length > WAITING) this.work(this.jobs[0], Infinity);
    this.frame ??= requestAnimationFrame(this.next);
  }

  has(st: DecalState): boolean {
    return this.jobs.some((j) => j.st === st);
  }

  /** Do it right now. */
  finish(st: DecalState): void {
    const job = this.jobs.find((j) => j.st === st);
    if (job) this.work(job, Infinity);
  }

  /** Never mind its picture. */
  drop(st: DecalState): void {
    const job = this.jobs.find((j) => j.st === st);
    if (job) this.remove(job);
  }

  private readonly next = (): void => {
    const until = performance.now() + SLICE;
    this.frame = null;
    for (let left = SLICE; this.jobs.length && left > 0; left = until - performance.now()) this.work(this.jobs[0], left);
    if (this.jobs.length) this.frame ??= requestAnimationFrame(this.next);
  };

  private work(job: Job, ms: number): void {
    const { st } = job;
    let done = true;
    try {
      if (!job.started) job.started = startBaking(st);
      done = !job.started || st.geo.bakeSome(ms);
    } catch (err) {
      console.error("[drawing] a piece couldn't be baked:", err);
    }
    if (!done) return;
    this.remove(job);
    job.done(st.geo.baked);
  }

  private remove(job: Job): void {
    this.jobs.splice(this.jobs.indexOf(job), 1);
    releasePiece(this.scene, job.st);
  }
}
