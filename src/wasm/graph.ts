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
 * little is left to do once the last one is in.
 *
 * This is AssemblyScript, compiled to src/engine/graph.wasm with `pnpm wasm`. Each city
 * is built once, before a JavaScript version would have warmed up. Memory is laid out by
 * hand for a number of tiles; pages that are never written to cost nothing.
 */
const EXTENT = 4096;
const WORLD = 15; // tiles per side of the world
const CELL = 5; // cells are 32 units, about 60 m
const WIDE = 7;
const SIDE = 1 << WIDE; // cells per side of a tile
const LAST = WORLD * SIDE - 1;
const SNAP: f64 = 3.2; // units
const SLACK: f64 = 0.01; // covers rounding when a segment only just reaches a cell
/** The densest tile seen has 17,500 segments. Streets beyond the limits are left out. */
const PER_TILE: u32 = 1 << 15;
const NONE: u32 = -1;

/** A plain array in linear memory. */
@unmanaged
class Row<T> {
  @inline @operator("[]") get(i: u32): T {
    return load<T>(changetype<usize>(this) + <usize>i * sizeof<T>());
  }
  @inline @operator("[]=") set(i: u32, v: T): void {
    store<T>(changetype<usize>(this) + <usize>i * sizeof<T>(), v);
  }
}

const base: usize = (__heap_base + 15) & ~15;
let end: usize = base;

function row<T>(n: u32): Row<T> {
  const at = end;
  end = (end + <usize>n * sizeof<T>() + 15) & ~15;
  return changetype<Row<T>>(at);
}

@inline
function clear<T>(r: Row<T>, n: u32): void {
  memory.fill(changetype<usize>(r), 0, <usize>n * sizeof<T>());
}

// Every row gets its place in open().

// Nodes, found by coordinate through an open-addressing hash table of node + 1.
let nodes: u32 = 0;
let maxNodes: u32 = 0;
let x = row<f32>(0);
let y = row<f32>(0);
let owner = row<i32>(0); // the segment ending at a node, plus one, or -1 when several do
let root = row<u32>(0); // union-find forest: nodes with the same root are connected
let table = row<u32>(0);
let bits: u32 = 0;

// Segments: ax, ay, bx, by in world units, and their end nodes.
let count: u32 = 0;
let maxCount: u32 = 0;
let pts = row<f32>(0);
let a = row<u32>(0);
let b = row<u32>(0);
let ranks = row<u8>(0);
let raised = row<u8>(0);

// One linked list per cell of [segment, next entry] pairs. Entry 0 ends a list.
let items: u32 = 1;
let maxItems: u32 = 0;
let list = row<u32>(0);
let heads = row<u32>(0); // a block of cells per tile
const touched = changetype<Row<u8>>(memory.data(WORLD * WORLD)); // blocks in use

// Split points, sorted per segment at the end, and links between loose ends and streets.
let cuts: u32 = 0;
let joins: u32 = 0;
let maxCuts: u32 = 0;
let cutSeg = row<u32>(0);
let cutT = row<f32>(0);
let cutNode = row<u32>(0);
let joinA = row<u32>(0);
let joinB = row<u32>(0);

// Lines being added.
let lineXy = row<u16>(0);
let lineStart = row<u32>(0);
let lineRaised = row<u8>(0);

// The finished graph.
let edges: u32 = 0;
let edgeA = row<u32>(0);
let edgeB = row<u32>(0);
let edgeRank = row<u8>(0);
let first = row<u32>(0);
let to = row<u32>(0);
let cost = row<f32>(0);
let edge = row<u32>(0);
let main = row<u8>(0);
let firstCut = row<u32>(0);
let cutOrder = row<u32>(0);
let size = row<u32>(0);

/** Lays out memory for a city of up to this many tiles. Runs once. */
export function open(tiles: u32): void {
  maxCount = tiles * PER_TILE;
  maxNodes = maxCuts = maxCount * 2;
  maxItems = maxCount * 4;
  bits = 32 - clz(maxNodes - 1);
  const most = maxCount + maxCuts;
  heads = row<u32>(WORLD * WORLD * SIDE * SIDE);
  table = row<u32>(1 << bits);
  x = row<f32>(maxNodes);
  y = row<f32>(maxNodes);
  owner = row<i32>(maxNodes);
  root = row<u32>(maxNodes);
  pts = row<f32>(maxCount * 4);
  a = row<u32>(maxCount);
  b = row<u32>(maxCount);
  ranks = row<u8>(maxCount);
  raised = row<u8>(maxCount);
  list = row<u32>(maxItems * 2);
  cutSeg = row<u32>(maxCuts);
  cutT = row<f32>(maxCuts);
  cutNode = row<u32>(maxCuts);
  joinA = row<u32>(maxCuts);
  joinB = row<u32>(maxCuts);
  lineXy = row<u16>(PER_TILE * 8);
  lineStart = row<u32>(PER_TILE * 4);
  lineRaised = row<u8>(PER_TILE * 4);
  edgeA = row<u32>(most);
  edgeB = row<u32>(most);
  edgeRank = row<u8>(most);
  first = row<u32>(maxNodes + 2);
  to = row<u32>(most * 2);
  cost = row<f32>(most * 2);
  edge = row<u32>(most * 2);
  main = row<u8>(maxNodes);
  firstCut = row<u32>(maxCount + 2);
  cutOrder = row<u32>(maxCuts);
  size = row<u32>(maxNodes);
  const pages = <i32>((end + 0xffff) >> 16) - memory.size();
  if (pages > 0 && memory.grow(pages) < 0) unreachable();
}

/** Forgets the last city. */
export function reset(): void {
  clear(table, 1 << bits);
  clear(owner, nodes);
  for (let t = 0; t < WORLD * WORLD; t++)
    if (touched[t]) memory.fill(changetype<usize>(heads) + t * SIDE * SIDE * 4, 0, SIDE * SIDE * 4);
  clear(touched, WORLD * WORLD);
  nodes = count = cuts = joins = edges = 0;
  items = 1;
}

function newNode(px: f32, py: f32): u32 {
  x[nodes] = px;
  y[nodes] = py;
  root[nodes] = nodes;
  return nodes++;
}

function nodeAt(px: f32, py: f32): u32 {
  const mask: u32 = (1 << bits) - 1;
  let h = <u32>((<i32>px * 0x9e3779b1) ^ (<i32>py * 0x85ebca6b)) >>> (32 - bits);
  while (table[h]) {
    const n = table[h] - 1;
    if (x[n] == px && y[n] == py) return n;
    h = (h + 1) & mask;
  }
  table[h] = nodes + 1;
  return newNode(px, py);
}

function find(n: u32): u32 {
  while (root[n] != n) n = root[n] = root[root[n]];
  return n;
}

function connect(p: u32, q: u32): void {
  const s = find(p);
  const t = find(q);
  // The older node stays the root, which keeps the forest shallow.
  if (s < t) root[t] = s;
  else root[s] = t;
}

/** Addresses to copy lines to before add(): x, y pairs, then line starts, then flags. */
export function xyAt(): usize {
  return changetype<usize>(lineXy);
}
export function startAt(): usize {
  return changetype<usize>(lineStart);
}
export function raisedAt(): usize {
  return changetype<usize>(lineRaised);
}

/** Adds lines from the tile at world position (tx, ty). */
export function add(tx: u32, ty: u32, rank: u32, lines: u32): void {
  const points = lineStart[lines];
  if (count + points - lines > maxCount || nodes + points > maxNodes) return;
  const ox: f32 = <f32>(tx * EXTENT);
  const oy: f32 = <f32>(ty * EXTENT);
  for (let i: u32 = 0; i < lines; i++) {
    const up = lineRaised[i];
    const stop = lineStart[i + 1];
    let j = lineStart[i];
    let ax = <f32>lineXy[j * 2] + ox;
    let ay = <f32>lineXy[j * 2 + 1] + oy;
    let from = nodeAt(ax, ay);
    while (++j < stop) {
      const bx = <f32>lineXy[j * 2] + ox;
      const by = <f32>lineXy[j * 2 + 1] + oy;
      const till = nodeAt(bx, by);
      const s = count++;
      pts[s * 4] = ax;
      pts[s * 4 + 1] = ay;
      pts[s * 4 + 2] = bx;
      pts[s * 4 + 3] = by;
      a[s] = from;
      b[s] = till;
      owner[from] = owner[from] ? -1 : s + 1;
      owner[till] = owner[till] ? -1 : s + 1;
      connect(from, till);
      ranks[s] = <u8>rank;
      raised[s] = up;
      place(s);
      ax = bx;
      ay = by;
      from = till;
    }
  }
}

/** Lists a segment in each cell it passes, after cutting it against what is there. */
function place(s: u32): void {
  const ax = <i32>pts[s * 4], ay = <i32>pts[s * 4 + 1], bx = <i32>pts[s * 4 + 2], by = <i32>pts[s * 4 + 3];
  const x0 = min(ax, bx) >> CELL, x1 = min(LAST, max(ax, bx) >> CELL);
  const y0 = min(ay, by) >> CELL, y1 = min(LAST, max(ay, by) >> CELL);
  if (x0 == x1 || y0 == y1) {
    for (let cy = y0; cy <= y1; cy++) for (let cx = x0; cx <= x1; cx++) visit(s, cx, cy);
    return;
  }
  // Long diagonals: visit only the columns the segment covers in each row.
  const dx: f64 = bx - ax, dy: f64 = by - ay;
  for (let cy = y0; cy <= y1; cy++) {
    const t0 = <f64>((cy << CELL) - ay) / dy, t1 = <f64>(((cy + 1) << CELL) - ay) / dy;
    const u = <f64>ax + dx * max<f64>(0, min(t0, t1)), v = <f64>ax + dx * min<f64>(1, max(t0, t1));
    const c0 = max(x0, <i32>(min(u, v) - SLACK) >> CELL);
    const c1 = min(x1, <i32>(max(u, v) + SLACK) >> CELL);
    for (let cx = c0; cx <= c1; cx++) visit(s, cx, cy);
  }
}

@inline
function cellAt(cx: i32, cy: i32): u32 {
  const tile = (cy >> WIDE) * WORLD + (cx >> WIDE);
  return (tile << (2 * WIDE)) | ((cy & (SIDE - 1)) << WIDE) | (cx & (SIDE - 1));
}

function visit(s: u32, cx: i32, cy: i32): void {
  const c = cellAt(cx, cy);
  const head = heads[c];
  if (head && !raised[s]) cross(s, head, cx, cy);
  if (items == maxItems) return;
  touched[c >>> (2 * WIDE)] = 1;
  list[items * 2] = s;
  list[items * 2 + 1] = head;
  heads[c] = items++;
}

function cross(s0: u32, head: u32, cx: i32, cy: i32): void {
  const a0 = a[s0], b0 = b[s0];
  const ax = pts[s0 * 4], ay = pts[s0 * 4 + 1], bx = pts[s0 * 4 + 2], by = pts[s0 * 4 + 3];
  const loX = min(ax, bx), hiX = max(ax, bx), loY = min(ay, by), hiY = max(ay, by);
  const rx = <f64>bx - ax, ry = <f64>by - ay;
  for (let i = head; i; i = list[i * 2 + 1]) {
    const s1 = list[i * 2];
    const ux = pts[s1 * 4], vx = pts[s1 * 4 + 2];
    if ((ux < loX && vx < loX) || (ux > hiX && vx > hiX)) continue;
    const uy = pts[s1 * 4 + 1], vy = pts[s1 * 4 + 3];
    if ((uy < loY && vy < loY) || (uy > hiY && vy > hiY)) continue;
    const a1 = a[s1], b1 = b[s1];
    if (a0 == a1 || a0 == b1 || b0 == a1 || b0 == b1 || raised[s1]) continue;
    const sx = <f64>vx - ux, sy = <f64>vy - uy;
    const den = rx * sy - ry * sx;
    if (den == 0) continue;
    const t = ((<f64>ux - ax) * sy - (<f64>uy - ay) * sx) / den;
    if (t < 0 || t > 1) continue;
    const u = ((<f64>ux - ax) * ry - (<f64>uy - ay) * rx) / den;
    if (u < 0 || u > 1) continue;
    const px = ax + rx * t, py = ay + ry * t;
    // Report each crossing only from the cell that contains it.
    if (<i32>px >> CELL != cx || <i32>py >> CELL != cy) continue;
    let n = t == 0 ? a0 : t == 1 ? b0 : u == 0 ? a1 : u == 1 ? b1 : NONE;
    if (n == NONE) {
      if (nodes == maxNodes) return;
      n = newNode(<f32>px, <f32>py);
    }
    if (t > 0 && t < 1) cut(s0, t, n);
    if (u > 0 && u < 1) cut(s1, u, n);
  }
}

function cut(s: u32, t: f64, n: u32): void {
  if (cuts + joins == maxCuts) return;
  connect(a[s], n);
  cutSeg[cuts] = s;
  cutT[cuts] = <f32>t;
  cutNode[cuts++] = n;
}

function join(p: u32, q: u32): void {
  if (cuts + joins == maxCuts) return;
  connect(p, q);
  joinA[joins] = p;
  joinB[joins++] = q;
}

/** Attaches a dead end to the closest street nearby, if there is one. */
function attach(own: u32, n: u32): void {
  const px: f64 = x[n], py: f64 = y[n];
  const x0 = <i32>max<f64>(0, px - SNAP) >> CELL, x1 = min(LAST, <i32>(px + SNAP) >> CELL);
  const y0 = <i32>max<f64>(0, py - SNAP) >> CELL, y1 = min(LAST, <i32>(py + SNAP) >> CELL);
  let best = SNAP * SNAP;
  let hit = NONE;
  let at: f64 = 0;
  for (let cy = y0; cy <= y1; cy++)
    for (let cx = x0; cx <= x1; cx++)
      for (let i = heads[cellAt(cx, cy)]; i; i = list[i * 2 + 1]) {
        const s = list[i * 2];
        if (s == own) continue;
        const ux: f64 = pts[s * 4], uy: f64 = pts[s * 4 + 1];
        const sx = <f64>pts[s * 4 + 2] - ux, sy = <f64>pts[s * 4 + 3] - uy;
        const t = max<f64>(0, min<f64>(1, ((px - ux) * sx + (py - uy) * sy) / (sx * sx + sy * sy)));
        const ex = ux + sx * t - px, ey = uy + sy * t - py;
        const d = ex * ex + ey * ey;
        if (d < best) {
          best = d;
          hit = s;
          at = t;
        }
      }
  if (hit == NONE) return;
  if (at <= 0) join(n, a[hit]);
  else if (at >= 1) join(n, b[hit]);
  else cut(hit, at, n);
}

/** Joins loose ends and lays out the graph for searching. Returns the node count. */
export function finish(): u32 {
  for (let n: u32 = 0; n < nodes; n++) if (owner[n] > 0) attach(owner[n] - 1, n);
  chain();
  layOut();
  markLargest();
  return nodes;
}

/** Turns segments into edges, passing through their split points. */
function chain(): void {
  // Counting two places ahead lets the fill below leave the final offsets behind.
  clear(firstCut, count + 2);
  for (let i: u32 = 0; i < cuts; i++) firstCut[cutSeg[i] + 2] += 1;
  for (let i: u32 = 2; i < count + 2; i++) firstCut[i] += firstCut[i - 1];
  for (let i: u32 = 0; i < cuts; i++) {
    const at = firstCut[cutSeg[i] + 1]++;
    cutOrder[at] = i;
  }
  for (let s: u32 = 0; s < count; s++) {
    const lo = <i32>firstCut[s];
    const hi = <i32>firstCut[s + 1];
    for (let k = lo + 1; k < hi; k++) {
      const c = cutOrder[k];
      let j = k - 1;
      for (; j >= lo && cutT[cutOrder[j]] > cutT[c]; j--) cutOrder[j + 1] = cutOrder[j];
      cutOrder[j + 1] = c;
    }
    let from = a[s];
    for (let k = lo; k <= hi; k++) {
      const till = k < hi ? cutNode[cutOrder[k]] : b[s];
      if (till == from) continue;
      edgeA[edges] = from;
      edgeB[edges] = till;
      edgeRank[edges++] = ranks[s];
      from = till;
    }
  }
  for (let i: u32 = 0; i < joins; i++) {
    edgeA[edges] = joinA[i];
    edgeB[edges] = joinB[i];
    edgeRank[edges++] = 3;
  }
}

/** Turns the edge list into adjacency lists. */
function layOut(): void {
  clear(first, nodes + 2);
  for (let i: u32 = 0; i < edges; i++) {
    first[edgeA[i] + 2] += 1;
    first[edgeB[i] + 2] += 1;
  }
  for (let i: u32 = 2; i < nodes + 2; i++) first[i] += first[i - 1];
  for (let i: u32 = 0; i < edges; i++) {
    const p = edgeA[i], q = edgeB[i];
    const dx = <f64>x[p] - x[q], dy = <f64>y[p] - y[q];
    const d = <f32>Math.sqrt(dx * dx + dy * dy);
    half(p, q, d, i);
    half(q, p, d, i);
  }
}

@inline
function half(p: u32, q: u32, d: f32, i: u32): void {
  const k = first[p + 1];
  first[p + 1] = k + 1;
  to[k] = q;
  cost[k] = d;
  edge[k] = i;
}

/** Marks the largest connected part, so a search between two points in it succeeds. */
function markLargest(): void {
  clear(size, nodes);
  let best: u32 = 0;
  for (let n: u32 = 0; n < nodes; n++) {
    const r = find(n);
    root[n] = r;
    size[r] += 1;
    if (size[r] > size[best]) best = r;
  }
  for (let n: u32 = 0; n < nodes; n++) main[n] = root[n] == best ? 1 : 0;
}

// Where the finished graph is. See Graph in src/engine/graph.ts.
export function edgeCount(): u32 {
  return edges;
}
export function xs(): usize {
  return changetype<usize>(x);
}
export function ys(): usize {
  return changetype<usize>(y);
}
export function firsts(): usize {
  return changetype<usize>(first);
}
export function tos(): usize {
  return changetype<usize>(to);
}
export function costs(): usize {
  return changetype<usize>(cost);
}
export function edgeIds(): usize {
  return changetype<usize>(edge);
}
export function edgeRanks(): usize {
  return changetype<usize>(edgeRank);
}
export function mains(): usize {
  return changetype<usize>(main);
}
