/**
 * Turns an A* run into something to watch: when each street catches fire.
 *
 * Streets light in the order the search settled them, but not at a constant rate: the
 * reference footage covers ground slowly at first and ever faster near the goal, which
 * fits explored ∝ time^1.55. Fire also has to travel along a street, so a street never
 * starts burning before the flame from its predecessor has arrived.
 */
import type { Search } from "./astar.ts";
import type { Graph } from "./graph.ts";

/** Uint16 fields per instance: x0 y0 x1 y1 t0 t1 rank pad. */
export const STRIDE = 8;
const EASE = 1 / 1.55;

export interface Timeline {
  /** Instances sorted by ignition time, ready for the GPU. */
  data: Uint16Array<ArrayBuffer>;
  count: number;
  /** Ignition time per instance in seconds, for finding the draw range. */
  t0: Float32Array<ArrayBuffer>;
  /** Seconds represented by a full-scale (65535) time value. */
  span: number;
  /** Second at which the flame reaches the goal. */
  end: number;
}

export function duration(settled: number): number {
  return Math.max(4, Math.min(18, 3 + 2 * Math.sqrt(settled / 1000)));
}

export function buildTimeline(g: Graph, s: Search, seconds = duration(s.order.length)): Timeline {
  const { order, length } = s;
  const { first, to, cost, edge, x, y, rank } = g;
  const speed = Math.max((3 * length) / seconds, 1);
  const arrive = new Float32Array(g.nodes).fill(-1);
  const seen = new Uint8Array(g.edges);
  let cap = 0;
  for (let i = 0; i < order.length; i++) cap += first[order[i]! + 1]! - first[order[i]!]!;
  const from = new Uint32Array(cap);
  const half = new Uint32Array(cap);
  const start = new Float32Array(cap);
  const stop = new Float32Array(cap);
  const last = Math.max(1, order.length - 1);
  let count = 0;
  let latest = 0;
  let end = 0;

  for (let i = 0; i < order.length; i++) {
    const n = order[i]!;
    const t = Math.max(seconds * (i / last) ** EASE, arrive[n]!);
    end = t;
    if (i === last) break; // nothing burns past the goal
    for (let k = first[n]!; k < first[n + 1]!; k++) {
      const e = edge[k]!;
      if (seen[e]) continue;
      seen[e] = 1;
      const m = to[k]!;
      const done = t + Math.max(0.03, Math.min(0.7, cost[k]! / speed));
      if (arrive[m]! < 0) arrive[m] = done;
      from[count] = n;
      half[count] = k;
      start[count] = t;
      stop[count] = done;
      if (done > latest) latest = done;
      count++;
    }
  }

  const keys = new Float64Array(count);
  for (let i = 0; i < count; i++) keys[i] = Math.round(start[i]! * 1e5) * 2 ** 20 + i;
  keys.sort();
  const span = Math.max(latest, end) + 0.001;
  const unit = 65535 / span;
  const data = new Uint16Array(count * STRIDE);
  const t0 = new Float32Array(count);
  for (let j = 0; j < count; j++) {
    const i = keys[j]! % 2 ** 20;
    const k = half[i]!;
    const a = from[i]!;
    const b = to[k]!;
    const q = j * STRIDE;
    data[q] = x[a]! + 0.5;
    data[q + 1] = y[a]! + 0.5;
    data[q + 2] = x[b]! + 0.5;
    data[q + 3] = y[b]! + 0.5;
    data[q + 4] = start[i]! * unit;
    data[q + 5] = Math.ceil(stop[i]! * unit);
    data[q + 6] = rank[edge[k]!]!;
    t0[j] = start[i]!;
  }
  return { data, count, t0, span, end };
}
