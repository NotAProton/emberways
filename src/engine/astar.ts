import type { Graph } from "./graph.ts";

export interface Search {
  /** Nodes in the order A* settled them. */
  order: Uint32Array<ArrayBuffer>;
  /** Predecessor of each node, or -1. */
  parent: Int32Array<ArrayBuffer>;
  /** Node ids from start to goal. */
  path: Uint32Array<ArrayBuffer>;
  /** Path length in world units. */
  length: number;
}

/**
 * A* over street length with a straight-line heuristic (consistent, so each node
 * settles once). Uses an indexed 4-ary heap: decrease-key keeps it small, and four
 * children per level share a cache line.
 */
export function astar(g: Graph, start: number, goal: number): Search | null {
  const { nodes, x, y, first, to, cost } = g;
  const gx = x[goal]!;
  const gy = y[goal]!;
  const dist = new Float64Array(nodes).fill(Infinity);
  const f = new Float64Array(nodes);
  const parent = new Int32Array(nodes).fill(-1);
  const heap = new Uint32Array(nodes + 1);
  const pos = new Int32Array(nodes).fill(-1); // -1 unseen, -2 settled, else heap index
  const order = new Uint32Array(nodes);
  let size = 0;
  let settled = 0;

  const up = (i: number, n: number) => {
    const fn = f[n]!;
    while (i > 0) {
      const p = (i - 1) >> 2;
      const m = heap[p]!;
      if (f[m]! <= fn) break;
      heap[i] = m;
      pos[m] = i;
      i = p;
    }
    heap[i] = n;
    pos[n] = i;
  };
  const down = (n: number) => {
    const fn = f[n]!;
    let i = 0;
    for (;;) {
      let c = i * 4 + 1;
      if (c >= size) break;
      const end = Math.min(c + 4, size);
      let m = heap[c]!;
      let fm = f[m]!;
      for (let k = c + 1; k < end; k++) {
        const q = heap[k]!;
        if (f[q]! < fm) {
          fm = f[q]!;
          m = q;
          c = k;
        }
      }
      if (fm >= fn) break;
      heap[i] = m;
      pos[m] = i;
      i = c;
    }
    heap[i] = n;
    pos[n] = i;
  };

  dist[start] = 0;
  f[start] = Math.hypot(x[start]! - gx, y[start]! - gy);
  heap[0] = start;
  pos[start] = 0;
  size = 1;
  while (size) {
    const n: number = heap[0]!;
    const last = heap[--size]!;
    pos[n] = -2;
    order[settled++] = n;
    if (n === goal) break;
    if (size) down(last);
    const d = dist[n]!;
    for (let k: number = first[n]!; k < first[n + 1]!; k++) {
      const m = to[k]!;
      const at = pos[m]!;
      if (at === -2) continue;
      const nd = d + cost[k]!;
      if (nd >= dist[m]!) continue;
      dist[m] = nd;
      parent[m] = n;
      const dx = x[m]! - gx;
      const dy = y[m]! - gy;
      f[m] = nd + Math.sqrt(dx * dx + dy * dy);
      up(at === -1 ? size++ : at, m);
    }
  }
  if (pos[goal] !== -2) return null;

  let hops = 1;
  for (let n = goal; n !== start; n = parent[n]!) hops++;
  const path = new Uint32Array(hops);
  for (let n = goal, i = hops - 1; i >= 0; i--, n = parent[n]!) path[i] = n;
  return { order: order.slice(0, settled), parent, path, length: dist[goal]! };
}
