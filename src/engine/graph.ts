/**
 * Rebuilds a routable street graph from drawn road lines.
 *
 * The tiles hold merged, simplified lines: a cross street often meets a long avenue
 * at a point where the avenue has no vertex, and a road is cut wherever it crosses a
 * tile edge. So topology comes from geometry:
 *
 *   1. identical points become one node
 *   2. ground-level segments that cross are split at the crossing
 *   3. loose ends are joined to the nearest street within a few metres
 *
 * Everything is flat typed arrays; a 25 km city builds in well under a second.
 */
export interface Graph {
  nodes: number;
  x: Float32Array<ArrayBuffer>;
  y: Float32Array<ArrayBuffer>;
  /** CSR adjacency: edges of node n are first[n]..first[n + 1]. */
  first: Uint32Array<ArrayBuffer>;
  to: Uint32Array<ArrayBuffer>;
  cost: Float32Array<ArrayBuffer>;
  /** Undirected edge id for each half edge. */
  edge: Uint32Array<ArrayBuffer>;
  edges: number;
  rank: Uint8Array<ArrayBuffer>;
  /** 1 for nodes in the largest connected component. */
  main: Uint8Array<ArrayBuffer>;
  mainShare: number;
}

export interface Segments {
  /** ax, ay, bx, by per segment in world units. */
  pts: Int32Array;
  rank: Uint8Array;
  elevated: Uint8Array;
  count: number;
}

const CELL = 5; // 32 units, about 60 m
const SNAP = 3.2; // units

/** Uniform grid over segments, stored as CSR. */
function buildGrid(s: Segments, w: number, h: number) {
  const { pts, count } = s;
  const first = new Uint32Array(w * h + 1);
  const visit = (fn: (cell: number, seg: number) => void) => {
    for (let i = 0; i < count; i++) {
      const q = i * 4;
      const ax = pts[q]!, ay = pts[q + 1]!, bx = pts[q + 2]!, by = pts[q + 3]!;
      // Pad by the snap radius so loose ends find streets just across a cell edge.
      const x0 = Math.max(0, (Math.min(ax, bx) - 4) >> CELL);
      const x1 = Math.min(w - 1, (Math.max(ax, bx) + 4) >> CELL);
      const y0 = Math.max(0, (Math.min(ay, by) - 4) >> CELL);
      const y1 = Math.min(h - 1, (Math.max(ay, by) + 4) >> CELL);
      if (x0 === x1 || y0 === y1) {
        for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) fn(y * w + x, i);
        continue;
      }
      // Long diagonals: visit only the columns the segment covers in each row.
      const dx = bx - ax, dy = by - ay;
      for (let y = y0; y <= y1; y++) {
        const top = (y << CELL) - 4, bottom = ((y + 1) << CELL) + 4;
        let t0 = 0, t1 = 1;
        if (dy !== 0) {
          const a = (top - ay) / dy, b = (bottom - ay) / dy;
          t0 = Math.max(0, Math.min(a, b));
          t1 = Math.min(1, Math.max(a, b));
        }
        const u = ax + dx * t0, v = ax + dx * t1;
        const c0 = Math.max(x0, (Math.min(u, v) - 4) >> CELL);
        const c1 = Math.min(x1, (Math.max(u, v) + 4) >> CELL);
        for (let x = c0; x <= c1; x++) fn(y * w + x, i);
      }
    }
  };
  visit((c) => first[c + 1]!++);
  for (let i = 0; i < w * h; i++) first[i + 1]! += first[i]!;
  const fill = first.slice();
  const items = new Uint32Array(first[w * h]!);
  visit((c, i) => (items[fill[c]!++] = i));
  return { first, items };
}

export function buildGraph(s: Segments, width: number, height: number): Graph {
  const { pts, count, elevated } = s;

  // 1. Identical points share a node (open-addressing hash on the packed coordinate).
  let bits = 4;
  while (1 << bits < count * 4) bits++;
  const mask = (1 << bits) - 1;
  const table = new Int32Array(1 << bits).fill(-1);
  let cap = count * 2 + 16;
  let nx = new Float32Array(cap);
  let ny = new Float32Array(cap);
  let nodes = 0;
  const nodeAt = (x: number, y: number): number => {
    let h = (Math.imul(x, 0x9e3779b1) ^ Math.imul(y, 0x85ebca6b)) >>> (32 - bits);
    for (;;) {
      const n = table[h]!;
      if (n < 0) {
        nx[nodes] = x;
        ny[nodes] = y;
        return (table[h] = nodes++);
      }
      if (nx[n] === x && ny[n] === y) return n;
      h = (h + 1) & mask;
    }
  };
  const a = new Uint32Array(count);
  const b = new Uint32Array(count);
  for (let i = 0; i < count; i++) {
    a[i] = nodeAt(pts[i * 4]!, pts[i * 4 + 1]!);
    b[i] = nodeAt(pts[i * 4 + 2]!, pts[i * 4 + 3]!);
  }
  const degree = new Uint16Array(nodes);
  for (let i = 0; i < count; i++) {
    degree[a[i]!]!++;
    degree[b[i]!]!++;
  }

  const w = (width >> CELL) + 1;
  const h = (height >> CELL) + 1;
  const grid = buildGrid(s, w, h);

  const addNode = (x: number, y: number): number => {
    if (nodes === cap) {
      cap *= 2;
      const gx = new Float32Array(cap);
      const gy = new Float32Array(cap);
      gx.set(nx);
      gy.set(ny);
      nx = gx;
      ny = gy;
    }
    nx[nodes] = x;
    ny[nodes] = y;
    return nodes++;
  };

  // Split points, gathered as parallel lists and sorted per segment later.
  const cutSeg: number[] = [];
  const cutT: number[] = [];
  const cutNode: number[] = [];

  // 2. Crossings between ground-level segments.
  for (let cy = 0; cy < h; cy++) {
    for (let cx = 0; cx < w; cx++) {
      const c = cy * w + cx;
      const from = grid.first[c]!;
      const end = grid.first[c + 1]!;
      for (let i = from; i < end; i++) {
        const s0 = grid.items[i]!;
        if (elevated[s0]) continue;
        const q = s0 * 4;
        const ax = pts[q]!, ay = pts[q + 1]!, bx = pts[q + 2]!, by = pts[q + 3]!;
        const rx = bx - ax, ry = by - ay;
        const loX = ax < bx ? ax : bx, hiX = ax < bx ? bx : ax;
        const loY = ay < by ? ay : by, hiY = ay < by ? by : ay;
        for (let j = i + 1; j < end; j++) {
          const s1 = grid.items[j]!;
          if (elevated[s1]) continue;
          const p = s1 * 4;
          const ux = pts[p]!, uy = pts[p + 1]!, vx = pts[p + 2]!, vy = pts[p + 3]!;
          if ((ux < loX && vx < loX) || (ux > hiX && vx > hiX)) continue;
          if ((uy < loY && vy < loY) || (uy > hiY && vy > hiY)) continue;
          if (a[s0] === a[s1] || a[s0] === b[s1] || b[s0] === a[s1] || b[s0] === b[s1]) continue;
          const sx = vx - ux, sy = vy - uy;
          const den = rx * sy - ry * sx;
          if (den === 0) continue;
          const t = ((ux - ax) * sy - (uy - ay) * sx) / den;
          if (t < 0 || t > 1) continue;
          const u = ((ux - ax) * ry - (uy - ay) * rx) / den;
          if (u < 0 || u > 1) continue;
          const x = ax + rx * t, y = ay + ry * t;
          // Report each crossing only from the cell that contains it.
          if (x >> CELL !== cx || y >> CELL !== cy) continue;
          const n =
            t === 0 ? a[s0]! : t === 1 ? b[s0]! : u === 0 ? a[s1]! : u === 1 ? b[s1]! : addNode(x, y);
          if (t > 0 && t < 1) cutSeg.push(s0), cutT.push(t), cutNode.push(n);
          if (u > 0 && u < 1) cutSeg.push(s1), cutT.push(u), cutNode.push(n);
        }
      }
    }
  }

  // 3. Loose ends join the closest street nearby.
  const joinA: number[] = [];
  const joinB: number[] = [];
  const loose = (seg: number, n: number) => {
    if (degree[n] !== 1) return;
    const x = nx[n]!, y = ny[n]!;
    const cx = Math.min(w - 1, x >> CELL), cy = Math.min(h - 1, y >> CELL);
    const c = cy * w + cx;
    let best = SNAP * SNAP;
    let hit = -1;
    let hitT = 0;
    for (let i = grid.first[c]!; i < grid.first[c + 1]!; i++) {
      const o = grid.items[i]!;
      if (o === seg) continue;
      const p = o * 4;
      const ux = pts[p]!, uy = pts[p + 1]!;
      const sx = pts[p + 2]! - ux, sy = pts[p + 3]! - uy;
      const len = sx * sx + sy * sy;
      if (!len) continue;
      let t = ((x - ux) * sx + (y - uy) * sy) / len;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const ex = ux + sx * t - x, ey = uy + sy * t - y;
      const d = ex * ex + ey * ey;
      if (d < best) {
        best = d;
        hit = o;
        hitT = t;
      }
    }
    if (hit < 0) return;
    if (hitT <= 0) joinA.push(n), joinB.push(a[hit]!);
    else if (hitT >= 1) joinA.push(n), joinB.push(b[hit]!);
    else cutSeg.push(hit), cutT.push(hitT), cutNode.push(n);
  };
  for (let i = 0; i < count; i++) {
    loose(i, a[i]!);
    loose(i, b[i]!);
  }

  // Chain each segment through its split points.
  const cuts = cutSeg.length;
  const firstCut = new Uint32Array(count + 1);
  for (let i = 0; i < cuts; i++) firstCut[cutSeg[i]! + 1]!++;
  for (let i = 0; i < count; i++) firstCut[i + 1]! += firstCut[i]!;
  const fill = firstCut.slice();
  const cut = new Uint32Array(cuts);
  for (let i = 0; i < cuts; i++) cut[fill[cutSeg[i]!]!++] = i;

  const maxEdges = count + cuts + joinA.length;
  const ea = new Uint32Array(maxEdges);
  const eb = new Uint32Array(maxEdges);
  const rank = new Uint8Array(maxEdges);
  let edges = 0;
  const link = (p: number, q: number, r: number) => {
    if (p === q) return;
    ea[edges] = p;
    eb[edges] = q;
    rank[edges++] = r;
  };
  for (let i = 0; i < count; i++) {
    const lo = firstCut[i]!;
    const hi = firstCut[i + 1]!;
    for (let k = lo + 1; k < hi; k++) {
      const c = cut[k]!;
      let j = k - 1;
      while (j >= lo && cutT[cut[j]!]! > cutT[c]!) cut[j + 1] = cut[j--]!;
      cut[j + 1] = c;
    }
    let prev = a[i]!;
    for (let k = lo; k < hi; k++) {
      const n = cutNode[cut[k]!]!;
      link(prev, n, s.rank[i]!);
      prev = n;
    }
    link(prev, b[i]!, s.rank[i]!);
  }
  for (let i = 0; i < joinA.length; i++) link(joinA[i]!, joinB[i]!, 3);

  return finish(nodes, nx, ny, edges, ea, eb, rank);
}

function finish(
  nodes: number,
  nx: Float32Array,
  ny: Float32Array,
  edges: number,
  ea: Uint32Array,
  eb: Uint32Array,
  rank: Uint8Array,
): Graph {
  const x = nx.slice(0, nodes) as Float32Array<ArrayBuffer>;
  const y = ny.slice(0, nodes) as Float32Array<ArrayBuffer>;
  const first = new Uint32Array(nodes + 1);
  for (let i = 0; i < edges; i++) {
    first[ea[i]! + 1]!++;
    first[eb[i]! + 1]!++;
  }
  for (let i = 0; i < nodes; i++) first[i + 1]! += first[i]!;
  const fill = first.slice();
  const to = new Uint32Array(edges * 2);
  const cost = new Float32Array(edges * 2);
  const edge = new Uint32Array(edges * 2);
  for (let i = 0; i < edges; i++) {
    const p = ea[i]!, q = eb[i]!;
    const d = Math.hypot(x[p]! - x[q]!, y[p]! - y[q]!);
    let k = fill[p]!++;
    to[k] = q;
    cost[k] = d;
    edge[k] = i;
    k = fill[q]!++;
    to[k] = p;
    cost[k] = d;
    edge[k] = i;
  }

  // Largest connected component, so a search between two snapped points always succeeds.
  const comp = new Int32Array(nodes).fill(-1);
  const stack = new Uint32Array(nodes);
  let best = -1;
  let bestSize = 0;
  for (let i = 0, id = 0; i < nodes; i++) {
    if (comp[i]! >= 0) continue;
    let top = 0;
    let size = 0;
    stack[top++] = i;
    comp[i] = id;
    while (top) {
      const n = stack[--top]!;
      size++;
      for (let k = first[n]!; k < first[n + 1]!; k++) {
        const m = to[k]!;
        if (comp[m]! < 0) {
          comp[m] = id;
          stack[top++] = m;
        }
      }
    }
    if (size > bestSize) {
      bestSize = size;
      best = id;
    }
    id++;
  }
  const main = new Uint8Array(nodes);
  let all = 0;
  let inMain = 0;
  for (let i = 0; i < nodes; i++) if (comp[i] === best) main[i] = 1;
  for (let n = 0; n < nodes; n++)
    for (let k = first[n]!; k < first[n + 1]!; k++) {
      all += cost[k]!;
      if (main[n]) inMain += cost[k]!;
    }
  return {
    nodes, x, y, first, to, cost, edge, edges,
    rank: rank.slice(0, edges) as Uint8Array<ArrayBuffer>,
    main,
    mainShare: all ? inMain / all : 0,
  };
}
