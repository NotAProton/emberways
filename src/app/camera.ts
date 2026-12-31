import type { Camera } from "./renderer.ts";

/**
 * Pan and zoom with a little inertia. The camera eases toward a target, so wheel steps
 * and flicks look continuous. Presses that barely move are reported as taps.
 */
export class CameraControl {
  now: Camera = { x: 0, y: 0, k: 1 };
  private goal: Camera = { x: 0, y: 0, k: 1 };
  private fitK = 1;
  private bounds: [number, number, number, number] = [0, 0, 1, 1];
  private w = 1;
  private h = 1;
  private readonly pointers = new Map<number, { x: number; y: number }>();
  private travel = 0;
  private vx = 0;
  private vy = 0;
  private lastMove = 0;
  private pinched = false;

  constructor(el: HTMLElement, tap: (x: number, y: number) => void, wake: () => void, hover: (x: number, y: number) => void) {
    el.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      el.setPointerCapture(e.pointerId);
      this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (this.pointers.size === 1) {
        this.travel = this.vx = this.vy = 0;
        this.pinched = false;
        this.goal = { ...this.now };
      } else this.pinched = true;
    });
    el.addEventListener("pointermove", (e) => {
      const p = this.pointers.get(e.pointerId);
      if (!p) {
        if (e.pointerType === "mouse") hover(e.clientX, e.clientY);
        return;
      }
      const dx = e.clientX - p.x;
      const dy = e.clientY - p.y;
      if (this.pointers.size === 2) {
        const other = [...this.pointers].find(([id]) => id !== e.pointerId)![1];
        const before = Math.hypot(p.x - other.x, p.y - other.y) || 1;
        const after = Math.hypot(e.clientX - other.x, e.clientY - other.y);
        this.pan(dx / 2, dy / 2);
        this.zoom((e.clientX + other.x) / 2, (e.clientY + other.y) / 2, after / before);
        this.now = { ...this.goal };
      } else {
        this.travel += Math.abs(dx) + Math.abs(dy);
        if (this.travel > 6) {
          this.pan(dx, dy);
          this.now = { ...this.goal };
          const dt = Math.max(1, e.timeStamp - this.lastMove);
          const mix = Math.min(1, dt / 40);
          this.vx += (dx / dt - this.vx) * mix;
          this.vy += (dy / dt - this.vy) * mix;
        }
      }
      this.lastMove = e.timeStamp;
      p.x = e.clientX;
      p.y = e.clientY;
      wake();
    });
    const up = (e: PointerEvent) => {
      if (!this.pointers.delete(e.pointerId) || this.pointers.size) return;
      if (e.type === "pointerup" && !this.pinched && this.travel <= 6) tap(e.clientX, e.clientY);
      else if (!this.pinched && e.timeStamp - this.lastMove < 60) this.pan(this.vx * 140, this.vy * 140);
      wake();
    };
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
    el.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        const step = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
        this.zoom(e.clientX, e.clientY, Math.exp(-step * (e.ctrlKey ? 0.01 : 0.0016)));
        wake();
      },
      { passive: false },
    );
  }

  fit(x: number, y: number, k: number, w: number, h: number, bounds: [number, number, number, number]): void {
    this.fitK = k;
    this.w = w;
    this.h = h;
    this.bounds = bounds;
    this.goal = { x, y, k };
    this.clamp();
    this.now = { ...this.goal };
  }

  toWorld(px: number, py: number): [number, number] {
    const { x, y, k } = this.now;
    return [x + (px - this.w / 2) / k, y + (py - this.h / 2) / k];
  }

  /** Advances the easing; returns whether the camera moved. */
  step(dt: number): boolean {
    const { now, goal } = this;
    const dx = goal.x - now.x;
    const dy = goal.y - now.y;
    const dk = goal.k / now.k;
    if (!dx && !dy && dk === 1) return false;
    if (Math.abs(dx * now.k) < 0.05 && Math.abs(dy * now.k) < 0.05 && Math.abs(dk - 1) < 1e-4) {
      this.now = { ...goal };
      return true;
    }
    const f = 1 - Math.exp(-dt * 13);
    // Ease position in step with zoom so the point under the cursor stays put.
    const k = now.k * dk ** f;
    const g = dk === 1 ? f : (1 / now.k - 1 / k) / (1 / now.k - 1 / goal.k);
    this.now = { x: now.x + dx * g, y: now.y + dy * g, k };
    return true;
  }

  private pan(dx: number, dy: number): void {
    this.goal.x -= dx / this.goal.k;
    this.goal.y -= dy / this.goal.k;
    this.clamp();
  }

  private zoom(px: number, py: number, by: number): void {
    const g = this.goal;
    const k = Math.max(this.fitK, Math.min(this.fitK * 12, g.k * by));
    const ox = px - this.w / 2;
    const oy = py - this.h / 2;
    g.x += ox / g.k - ox / k;
    g.y += oy / g.k - oy / k;
    g.k = k;
    this.clamp();
  }

  private clamp(): void {
    const g = this.goal;
    const [x0, y0, x1, y1] = this.bounds;
    const hw = this.w / 2 / g.k;
    const hh = this.h / 2 / g.k;
    g.x = x1 - x0 < hw * 2 ? (x0 + x1) / 2 : Math.max(x0 + hw, Math.min(x1 - hw, g.x));
    g.y = y1 - y0 < hh * 2 ? (y0 + y1) / 2 : Math.max(y0 + hh, Math.min(y1 - hh, g.y));
  }
}
