import { roadsFromMvt } from "../shared/mvt.ts";
import { EXTENT, TileStream, ZOOM, type Lines } from "../shared/roads.ts";
import { astar } from "./astar.ts";
import { buildGraph, type Graph } from "./graph.ts";
import type { FromWorker, Spot, ToWorker } from "./protocol.ts";
import { buildTimeline } from "./timeline.ts";

const post = (m: FromWorker, transfer: Transferable[] = []) =>
  (self as unknown as { postMessage(m: FromWorker, t: Transferable[]): void }).postMessage(m, transfer);

let gen = -1;
let parts: { x: number; y: number; lines: Lines }[] = [];
let streams = new Map<number, TileStream>();
let graph: Graph | undefined;

/** Keeps the lines for the graph and sends plain segments to the GPU. */
function accept(x: number, y: number, lines: Lines): void {
  parts.push({ x, y, lines });
  const { xy, start, elevated, rank } = lines;
  const seg = new Uint16Array((xy.length / 2 - elevated.length) * 4);
  let q = 0;
  for (let i = 0; i < elevated.length; i++)
    for (let j = start[i]! * 2, end = start[i + 1]! * 2 - 2; j < end; j += 2) {
      seg[q++] = xy[j]!;
      seg[q++] = xy[j + 1]!;
      seg[q++] = xy[j + 2]!;
      seg[q++] = xy[j + 3]!;
    }
  if (q) post({ t: "roads", gen, x, y, rank, seg }, [seg.buffer]);
}

function build(): void {
  let count = 0;
  let x0 = Infinity, y0 = Infinity, x1 = 0, y1 = 0;
  for (const { x, y, lines } of parts) {
    count += lines.xy.length / 2 - lines.elevated.length;
    x0 = Math.min(x0, x);
    y0 = Math.min(y0, y);
    x1 = Math.max(x1, x + 1);
    y1 = Math.max(y1, y + 1);
  }
  graph = undefined;
  if (!count) return;
  const pts = new Int32Array(count * 4);
  const rank = new Uint8Array(count);
  const up = new Uint8Array(count);
  let k = 0;
  for (const { x, y, lines } of parts) {
    const ox = (x - x0) * EXTENT;
    const oy = (y - y0) * EXTENT;
    const { xy, start, elevated } = lines;
    for (let i = 0; i < elevated.length; i++)
      for (let j = start[i]! * 2, end = start[i + 1]! * 2 - 2; j < end; j += 2) {
        const q = k * 4;
        pts[q] = xy[j]! + ox;
        pts[q + 1] = xy[j + 1]! + oy;
        pts[q + 2] = xy[j + 2]! + ox;
        pts[q + 3] = xy[j + 3]! + oy;
        rank[k] = lines.rank;
        up[k++] = elevated[i]!;
      }
  }
  parts = [];
  const g = buildGraph({ pts, rank, elevated: up, count }, (x1 - x0) * EXTENT, (y1 - y0) * EXTENT);
  for (let i = 0; i < g.nodes; i++) {
    g.x[i]! += x0 * EXTENT;
    g.y[i]! += y0 * EXTENT;
  }
  graph = g;
}

/** Closest junction that can reach the rest of the city. */
function nearest(g: Graph, x: number, y: number): Spot | null {
  let best = Infinity;
  let node = -1;
  for (let i = 0; i < g.nodes; i++) {
    const dx = g.x[i]! - x;
    const dy = g.y[i]! - y;
    const d = dx * dx + dy * dy;
    if (d < best && g.main[i]) {
      best = d;
      node = i;
    }
  }
  return node < 0 ? null : { node, x: g.x[node]!, y: g.y[node]! };
}

/** Two points most of a screen apart, both close to real streets. */
function pair(g: Graph, [x0, y0, x1, y1]: [number, number, number, number]): [Spot, Spot] | null {
  const w = x1 - x0;
  const h = y1 - y0;
  const near = Math.min(w, h) * 0.12;
  let fallback: [Spot, Spot] | null = null;
  for (let tries = 0; tries < 12; tries++) {
    const angle = Math.random() * Math.PI * 2;
    const reach = 0.28 + Math.random() * 0.1;
    const ax = x0 + w * (0.5 + Math.cos(angle) * reach), ay = y0 + h * (0.5 + Math.sin(angle) * reach);
    const bx = x0 + w * (0.5 - Math.cos(angle) * reach), by = y0 + h * (0.5 - Math.sin(angle) * reach);
    const a = nearest(g, ax, ay);
    const b = nearest(g, bx, by);
    if (!a || !b || a.node === b.node) continue;
    fallback = [a, b];
    if (Math.hypot(a.x - ax, a.y - ay) < near && Math.hypot(b.x - bx, b.y - by) < near) break;
  }
  return fallback;
}

/** Douglas-Peucker. The wide glow cannot show detail finer than a pixel. */
function thin(p: Float32Array, tolerance: number): Float32Array<ArrayBuffer> {
  const n = p.length / 2;
  const keep = new Uint8Array(n);
  keep[0] = keep[n - 1] = 1;
  const stack = [0, n - 1];
  while (stack.length) {
    const b = stack.pop()!;
    const a = stack.pop()!;
    const ax = p[a * 2]!, ay = p[a * 2 + 1]!;
    const dx = p[b * 2]! - ax, dy = p[b * 2 + 1]! - ay;
    const len = dx * dx + dy * dy || 1;
    let worst = tolerance * tolerance;
    let at = -1;
    for (let i = a + 1; i < b; i++) {
      const ex = p[i * 2]! - ax, ey = p[i * 2 + 1]! - ay;
      const t = Math.max(0, Math.min(1, (ex * dx + ey * dy) / len));
      const d = (ex - dx * t) ** 2 + (ey - dy * t) ** 2;
      if (d > worst) {
        worst = d;
        at = i;
      }
    }
    if (at >= 0) {
      keep[at] = 1;
      stack.push(a, at, at, b);
    }
  }
  const out: number[] = [];
  for (let i = 0; i < n; i++) if (keep[i]) out.push(p[i * 2]!, p[i * 2 + 1]!);
  return Float32Array.from(out);
}

let source: Promise<string> | undefined;

async function direct(m: Extract<ToWorker, { t: "direct" }>): Promise<void> {
  let ok = false;
  try {
    source ??= fetch("https://tiles.openfreemap.org/planet")
      .then((r) => r.json())
      .then((j: { tiles: string[] }) => j.tiles[0]!);
    const url = (await source).replace("{z}", `${ZOOM}`).replace("{x}", `${m.tx}`).replace("{y}", `${m.ty}`);
    const res = await fetch(url);
    if (res.ok || res.status === 404) {
      const mvt = res.ok ? new Uint8Array(await res.arrayBuffer()) : new Uint8Array(0);
      if (m.gen !== gen) return;
      new TileStream().push(roadsFromMvt(mvt), (l) => accept(m.x, m.y, l));
      ok = true;
    }
  } catch {
    source = undefined;
  }
  if (m.gen === gen) post({ t: "direct", gen, ok });
}

self.onmessage = ({ data: m }: MessageEvent<ToWorker>) => {
  if (m.t === "reset") {
    gen = m.gen;
    parts = [];
    streams = new Map();
    graph = undefined;
    return;
  }
  if (m.gen !== gen) return;
  switch (m.t) {
    case "chunk": {
      const key = m.y * 64 + m.x;
      let s = streams.get(key);
      if (!s) streams.set(key, (s = new TileStream()));
      s.push(m.bytes, (l) => accept(m.x, m.y, l));
      break;
    }
    case "direct":
      void direct(m);
      break;
    case "build":
      build();
      post({ t: "graph", gen, nodes: graph?.nodes ?? 0 });
      break;
    case "pick":
      post({ t: "pick", gen, id: m.id, spot: graph ? nearest(graph, m.x, m.y) : null });
      break;
    case "random":
      post({ t: "random", gen, id: m.id, spots: graph ? pair(graph, m.box) : null });
      break;
    case "route": {
      const g = graph;
      const s = g && astar(g, m.a, m.b);
      if (!g || !s) {
        post({ t: "route", gen, id: m.id, route: null });
        break;
      }
      const { data, count, t0, span, end } = buildTimeline(g, s);
      const path = new Float32Array(s.path.length * 2);
      s.path.forEach((n, i) => {
        path[i * 2] = g.x[n]!;
        path[i * 2 + 1] = g.y[n]!;
      });
      const slim = thin(path, m.tolerance);
      post(
        { t: "route", gen, id: m.id, route: { data, count, t0, span, end, path, thin: slim, length: s.length } },
        [data.buffer, t0.buffer, path.buffer, slim.buffer],
      );
    }
  }
};
