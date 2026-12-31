/**
 * Watches frame pacing during a burn and lowers the render resolution when the GPU
 * cannot hold the display's refresh rate.
 *
 * Slow frames do not prove a slow GPU: phones in low-power mode cap pages at 30 fps.
 * So the first drop is a trial. If frames do not get faster, full resolution comes
 * back and stays.
 */
const STEPS = [1, 0.64, 0.5];
const WINDOW = 24;

export class Pace {
  private refresh = 0;
  private readonly recent = new Float32Array(WINDOW);
  private n = 0;
  private step = 0;
  /** Median interval before the last drop, while its effect is being judged. */
  private before = 0;
  private settled = false;
  /** Every frame interval, kept only when benchmarking. */
  log: number[] | null = null;

  /** Takes one frame interval; returns a new resolution scale when it should change. */
  frame(ms: number): number | null {
    this.log?.push(ms);
    if (this.settled || ms <= 0 || ms > 250) return null;
    this.recent[this.n++ % WINDOW] = ms;
    if (this.n % WINDOW) return null;
    const sorted = this.recent.slice().sort();
    const median = sorted[WINDOW / 2]!;
    if (this.before && median > this.before * 0.85) {
      this.settled = true;
      return STEPS[--this.step]!;
    }
    this.before = 0;
    // The fastest sustained interval seen so far is the display's refresh interval.
    const fast = Math.max(4, sorted[3]!);
    this.refresh = this.refresh ? Math.min(this.refresh, fast) : Math.min(fast, 16.9);
    if (median < this.refresh * 1.35 || median < 9 || this.step >= STEPS.length - 1) return null;
    this.before = median;
    return STEPS[++this.step]!;
  }

  report(): string {
    const v = (this.log ?? []).slice(2).sort((a, b) => a - b);
    const at = (q: number) => (v[Math.min(v.length - 1, Math.floor(v.length * q))] ?? 0).toFixed(1);
    const median = Number(at(0.5));
    const late = v.filter((x) => x > median * 1.5).length;
    return `${v.length} frames, p50 ${at(0.5)} ms, p95 ${at(0.95)} ms, p99 ${at(0.99)} ms, max ${at(1)} ms, ${late} late, scale ${STEPS[this.step]}`;
  }
}
