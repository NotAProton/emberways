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
 * Steps 1 and 2 run as each piece of a tile arrives, while the rest is downloading, so
 * little is left to do once the last one is in. Everything is flat typed arrays.
 */
import { EXTENT, type Lines } from "../shared/roads.ts";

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
}

/** Tiles per side of the world. Coordinates stay below 2^16. */
export const WORLD = 15;
const CELL = 5; // 32 units, about 60 m
const WIDE = 7;
const SIDE = 1 << WIDE; // cells per side of a tile
const SNAP = 3.2; // units
const SLACK = 0.01; // covers rounding when a segment only just reaches a cell
const LAST = WORLD * SIDE - 1;

type Typed = Float32Array<ArrayBuffer> | Uint32Array<ArrayBuffer> | Int32Array<ArrayBuffer> | Uint16Array<ArrayBuffer> | Uint8Array<ArrayBuffer>;

/** Returns the array itself when it already holds n values, else a larger copy. */
function room<T extends Typed>(old: T, n: number): T {
  if (n <= old.length) return old;
  const next = new (old.constructor as new (n: number) => T)(Math.max(n, old.length * 2));
  next.set(old);
  return next;
}

export class GraphBuilder {
  // Arrays start large enough for most cities. Pages never written to cost nothing.
  // Nodes, found by coordinate through an open-addressing hash table of node + 1.
  private nodes = 0;
  private nx = new Float32Array(1 << 18);
  private ny = new Float32Array(1 << 18);
  /** The segment ending at each node, plus one, or -1 when several do. */
  private owner = new Int32Array(1 << 18);
  /** Union-find forest: nodes with the same root are connected. */
  private root = new Uint32Array(1 << 18);
  private bits = 19;
  private table = new Uint32Array(1 << 19);

  // Segments: ax, ay, bx, by in world units, and their end nodes.
  private count = 0;
  private pts = new Float32Array(1 << 20);
  private a = new Uint32Array(1 << 18);
  private b = new Uint32Array(1 << 18);
  private rank = new Uint8Array(1 << 18);
  private elevated = new Uint8Array(1 << 18);

  // One linked list of segments per cell. Entry 0 ends a list.
  private readonly tiles: (Uint32Array<ArrayBuffer> | undefined)[] = [];
  private items = 1;
  private item = new Uint32Array(1 << 19);
  private next = new Uint32Array(1 << 19);

  // Split points as parallel lists, sorted per segment at the end.
  private cuts = 0;
  private cutSeg = new Uint32Array(1 << 17);
  private cutT = new Float32Array(1 << 17);
  private cutNode = new Uint32Array(1 << 17);

  /** Adds lines from the tile at world position (tx, ty). */
  add(tx: number, ty: number, { rank, xy, start, elevated }: Lines): void {
    const lines = elevated.length;
    const points = xy.length >> 1;
    this.reserve(points);
    const ox = tx * EXTENT;
    const oy = ty * EXTENT;
    const { pts } = this;
    for (let i = 0; i < lines; i++) {
      const up = elevated[i]!;
      const end = start[i + 1]!;
      let j = start[i]!;
      let ax = xy[j * 2]! + ox;
      let ay = xy[j * 2 + 1]! + oy;
      let a = this.nodeAt(ax, ay);
      while (++j < end) {
        const bx = xy[j * 2]! + ox;
        const by = xy[j * 2 + 1]! + oy;
        const b = this.nodeAt(bx, by);
        const s = this.count++;
        pts[s * 4] = ax;
        pts[s * 4 + 1] = ay;
        pts[s * 4 + 2] = bx;
        pts[s * 4 + 3] = by;
        this.a[s] = a;
        this.b[s] = b;
        this.owner[a] = this.owner[a] ? -1 : s + 1;
        this.owner[b] = this.owner[b] ? -1 : s + 1;
        this.join(a, b);
        this.rank[s] = rank;
        this.elevated[s] = up;
        this.place(s, ax, ay, bx, by, up);
        ax = bx;
        ay = by;
        a = b;
      }
    }
  }

  private reserve(points: number): void {
    const n = this.nodes + points;
    this.growNodes(n);
    while (1 << this.bits < n * 2) {
      this.bits++;
      this.table = new Uint32Array(1 << this.bits);
      const mask = (1 << this.bits) - 1;
      for (let i = 0; i < this.nodes; i++) {
        let h = this.hash(this.nx[i]!, this.ny[i]!);
        while (this.table[h]) h = (h + 1) & mask;
        this.table[h] = i + 1;
      }
    }
    const s = this.count + points;
    this.pts = room(this.pts, s * 4);
    this.a = room(this.a, s);
    this.b = room(this.b, s);
    this.rank = room(this.rank, s);
    this.elevated = room(this.elevated, s);
  }

  private growNodes(n: number): void {
    this.nx = room(this.nx, n);
    this.ny = room(this.ny, n);
    this.owner = room(this.owner, n);
    this.root = room(this.root, n);
  }

  private hash(x: number, y: number): number {
    return (Math.imul(x, 0x9e3779b1) ^ Math.imul(y, 0x85ebca6b)) >>> (32 - this.bits);
  }

  private nodeAt(x: number, y: number): number {
    const { table, nx, ny } = this;
    const mask = table.length - 1;
    let h = this.hash(x, y);
    for (;;) {
      const n = table[h]! - 1;
      if (n < 0) {
        nx[this.nodes] = x;
        ny[this.nodes] = y;
        this.root[this.nodes] = this.nodes;
        return (table[h] = ++this.nodes) - 1;
      }
      if (nx[n] === x && ny[n] === y) return n;
      h = (h + 1) & mask;
    }
  }

  /** Lists a segment in each cell it passes, after cutting it against what is there. */
  private place(s: number, ax: number, ay: number, bx: number, by: number, up: number): void {
    const loX = ax < bx ? ax : bx, hiX = ax < bx ? bx : ax;
    const loY = ay < by ? ay : by, hiY = ay < by ? by : ay;
    const x0 = loX >> CELL, x1 = Math.min(LAST, hiX >> CELL);
    const y0 = loY >> CELL, y1 = Math.min(LAST, hiY >> CELL);
    if (x0 === x1 || y0 === y1) {
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) this.visit(s, x, y, up);
      return;
    }
    // Long diagonals: visit only the columns the segment covers in each row.
    const dx = bx - ax, dy = by - ay;
    for (let y = y0; y <= y1; y++) {
      const a = ((y << CELL) - ay) / dy, b = (((y + 1) << CELL) - ay) / dy;
      const u = ax + dx * Math.max(0, Math.min(a, b)), v = ax + dx * Math.min(1, Math.max(a, b));
      const c0 = Math.max(x0, (Math.min(u, v) - SLACK) >> CELL);
      const c1 = Math.min(x1, (Math.max(u, v) + SLACK) >> CELL);
      for (let x = c0; x <= c1; x++) this.visit(s, x, y, up);
    }
  }

  private visit(s0: number, cx: number, cy: number, up: number): void {
    const t = (cy >> WIDE) * WORLD + (cx >> WIDE);
    const heads = (this.tiles[t] ??= new Uint32Array(SIDE * SIDE));
    const c = ((cy & (SIDE - 1)) << WIDE) | (cx & (SIDE - 1));
    const head = heads[c]!;
    if (!up) this.cross(s0, head, cx, cy);
    if (this.items === this.item.length) {
      this.item = room(this.item, this.items + 1);
      this.next = room(this.next, this.items + 1);
    }
    this.item[this.items] = s0;
    this.next[this.items] = head;
    heads[c] = this.items++;
  }

  private cross(s0: number, head: number, cx: number, cy: number): void {
    const { pts, a, b, elevated, item, next } = this;
    const a0 = a[s0]!, b0 = b[s0]!;
    const ax = pts[s0 * 4]!, ay = pts[s0 * 4 + 1]!, bx = pts[s0 * 4 + 2]!, by = pts[s0 * 4 + 3]!;
    const rx = bx - ax, ry = by - ay;
    const loX = ax < bx ? ax : bx, hiX = ax < bx ? bx : ax;
    const loY = ay < by ? ay : by, hiY = ay < by ? by : ay;
    for (let i = head; i; i = next[i]!) {
      const s1 = item[i]!;
      const p = s1 * 4;
      const ux = pts[p]!, vx = pts[p + 2]!;
      if ((ux < loX && vx < loX) || (ux > hiX && vx > hiX)) continue;
      const uy = pts[p + 1]!, vy = pts[p + 3]!;
      if ((uy < loY && vy < loY) || (uy > hiY && vy > hiY)) continue;
      const a1 = a[s1]!, b1 = b[s1]!;
      if (a0 === a1 || a0 === b1 || b0 === a1 || b0 === b1 || elevated[s1]) continue;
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
      let n = t === 0 ? a0 : t === 1 ? b0 : u === 0 ? a1 : u === 1 ? b1 : -1;
      if (n < 0) {
        n = this.nodes++;
        this.growNodes(this.nodes);
        this.nx[n] = x;
        this.ny[n] = y;
        this.root[n] = n;
      }
      if (t > 0 && t < 1) this.cut(s0, t, n);
      if (u > 0 && u < 1) this.cut(s1, u, n);
    }
  }

  private find(n: number): number {
    const { root } = this;
    while (root[n] !== n) n = root[n] = root[root[n]!]!;
    return n;
  }

  private join(p: number, q: number): void {
    const a = this.find(p);
    const b = this.find(q);
    // The older node stays the root, which keeps the forest shallow.
    if (a < b) this.root[b] = a;
    else this.root[a] = b;
  }

  private cut(seg: number, t: number, node: number): void {
    this.join(this.a[seg]!, node);
    const i = this.cuts++;
    if (i === this.cutSeg.length) {
      this.cutSeg = room(this.cutSeg, i + 1);
      this.cutT = room(this.cutT, i + 1);
      this.cutNode = room(this.cutNode, i + 1);
    }
    this.cutSeg[i] = seg;
    this.cutT[i] = t;
    this.cutNode[i] = node;
  }

  /** Joins loose ends and lays out the graph for searching. Null without any streets. */
  finish(): Graph | null {
    if (!this.count) return null;
    const joins: number[] = [];
    for (let n = 0; n < this.nodes; n++) if (this.owner[n]! > 0) this.loose(this.owner[n]! - 1, n, joins);

    // Chain each segment through its split points.
    const { count, cuts, cutSeg, cutT, cutNode, a, b } = this;
    const firstCut = new Uint32Array(count + 2);
    for (let i = 0; i < cuts; i++) firstCut[cutSeg[i]! + 2]!++;
    for (let i = 2; i < count + 2; i++) firstCut[i]! += firstCut[i - 1]!;
    const order = new Uint32Array(cuts);
    for (let i = 0; i < cuts; i++) order[firstCut[cutSeg[i]! + 1]!++] = i;

    const most = count + cuts + joins.length / 2;
    const ea = new Uint32Array(most);
    const eb = new Uint32Array(most);
    const rank = new Uint8Array(most);
    let edges = 0;
    for (let i = 0; i < count; i++) {
      const lo = firstCut[i]!;
      const hi = firstCut[i + 1]!;
      for (let k = lo + 1; k < hi; k++) {
        const c = order[k]!;
        let j = k - 1;
        while (j >= lo && cutT[order[j]!]! > cutT[c]!) order[j + 1] = order[j--]!;
        order[j + 1] = c;
      }
      let from = a[i]!;
      for (let k = lo; k <= hi; k++) {
        const to = k < hi ? cutNode[order[k]!]! : b[i]!;
        if (to === from) continue;
        ea[edges] = from;
        eb[edges] = to;
        rank[edges++] = this.rank[i]!;
        from = to;
      }
    }
    for (let i = 0; i < joins.length; i += 2) {
      ea[edges] = joins[i]!;
      eb[edges] = joins[i + 1]!;
      rank[edges++] = 3;
      this.join(joins[i]!, joins[i + 1]!);
    }
    const x = this.nx.slice(0, this.nodes);
    const y = this.ny.slice(0, this.nodes);
    return { ...adjacency(x, y, edges, ea, eb), rank: rank.slice(0, edges), main: this.largest() };
  }

  /** Marks the largest connected part, so a search between two points in it succeeds. */
  private largest(): Uint8Array<ArrayBuffer> {
    const { nodes, root } = this;
    const size = new Uint32Array(nodes);
    let best = 0;
    for (let n = 0; n < nodes; n++) {
      const r = (root[n] = this.find(n));
      if (++size[r]! > size[best]!) best = r;
    }
    const main = new Uint8Array(nodes);
    for (let n = 0; n < nodes; n++) if (root[n] === best) main[n] = 1;
    return main;
  }

  /** First list entry of a cell. */
  private head(cx: number, cy: number): number {
    const heads = this.tiles[(cy >> WIDE) * WORLD + (cx >> WIDE)];
    return heads ? heads[((cy & (SIDE - 1)) << WIDE) | (cx & (SIDE - 1))]! : 0;
  }

  /** Attaches a dead end to the closest street nearby, if there is one. */
  private loose(seg: number, n: number, joins: number[]): void {
    const { pts, item, next } = this;
    const x = this.nx[n]!, y = this.ny[n]!;
    const x0 = Math.max(0, x - SNAP) >> CELL, x1 = Math.min(LAST, (x + SNAP) >> CELL);
    const y0 = Math.max(0, y - SNAP) >> CELL, y1 = Math.min(LAST, (y + SNAP) >> CELL);
    let best = SNAP * SNAP;
    let hit = -1;
    let at = 0;
    for (let cy = y0; cy <= y1; cy++)
      for (let cx = x0; cx <= x1; cx++)
        for (let i = this.head(cx, cy); i; i = next[i]!) {
          const s = item[i]!;
          if (s === seg) continue;
          const p = s * 4;
          const ux = pts[p]!, uy = pts[p + 1]!;
          const sx = pts[p + 2]! - ux, sy = pts[p + 3]! - uy;
          let t = ((x - ux) * sx + (y - uy) * sy) / (sx * sx + sy * sy);
          t = t < 0 ? 0 : t > 1 ? 1 : t;
          const ex = ux + sx * t - x, ey = uy + sy * t - y;
          const d = ex * ex + ey * ey;
          if (d < best) {
            best = d;
            hit = s;
            at = t;
          }
        }
    if (hit < 0) return;
    if (at <= 0) joins.push(n, this.a[hit]!);
    else if (at >= 1) joins.push(n, this.b[hit]!);
    else this.cut(hit, at, n);
  }
}

/** Turns an edge list into adjacency lists. */
function adjacency(
  x: Float32Array<ArrayBuffer>,
  y: Float32Array<ArrayBuffer>,
  edges: number,
  ea: Uint32Array,
  eb: Uint32Array,
): Omit<Graph, "rank" | "main"> {
  const nodes = x.length;
  // Counting two places ahead lets the fill below leave the final offsets behind.
  const offset = new Uint32Array(nodes + 2);
  for (let i = 0; i < edges; i++) {
    offset[ea[i]! + 2]!++;
    offset[eb[i]! + 2]!++;
  }
  for (let i = 2; i < nodes + 2; i++) offset[i]! += offset[i - 1]!;
  const to = new Uint32Array(edges * 2);
  const cost = new Float32Array(edges * 2);
  const edge = new Uint32Array(edges * 2);
  for (let i = 0; i < edges; i++) {
    const p = ea[i]!, q = eb[i]!;
    const dx = x[p]! - x[q]!, dy = y[p]! - y[q]!;
    const d = Math.sqrt(dx * dx + dy * dy);
    let k = offset[p + 1]!++;
    to[k] = q;
    cost[k] = d;
    edge[k] = i;
    k = offset[q + 1]!++;
    to[k] = p;
    cost[k] = d;
    edge[k] = i;
  }
  return { nodes, x, y, first: offset.subarray(0, nodes + 1), to, cost, edge, edges };
}
