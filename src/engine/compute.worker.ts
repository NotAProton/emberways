import { TileStream, ZOOM, type Lines } from "../shared/roads.ts";
import tileUrl from "../shared/tile.wasm?url";
import { loadTransform } from "../shared/transform.ts";
import { astar } from "./astar.ts";
import { GraphBuilder, type Graph } from "./graph.ts";
import graphUrl from "./graph.wasm?url";
import type { FromWorker, Spot, ToWorker } from "./protocol.ts";
import { buildTimeline } from "./timeline.ts";

const post = (m: FromWorker, transfer: Transferable[] = []) =>
  (self as unknown as { postMessage(m: FromWorker, t: Transferable[]): void }).postMessage(m, transfer);

let gen = -1;
let tiles = 0; // in the current view
let builder: GraphBuilder | undefined;
let waiting: { x: number; y: number; lines: Lines }[] = [];
let streams = new Map<number, TileStream>();
let graph: Graph | null = null;

/** Sends plain segments to the GPU at once and leaves the graph for a quiet moment. */
function accept(x: number, y: number, lines: Lines): void {
  if (waiting.push({ x, y, lines }) === 1) turn.port2.postMessage(0);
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

async function load(path: string, tries = 3): Promise<WebAssembly.Module> {
  try {
    // This worker runs from a blob, so relative addresses need the page's origin.
    const res = await fetch(new URL(path, location.origin));
    if (!res.ok) throw new Error(String(res.status));
    return await WebAssembly.compile(await res.arrayBuffer());
  } catch (error) {
    if (tries <= 1) throw error;
    await new Promise((done) => setTimeout(done, 300));
    return load(path, tries - 1);
  }
}

/** Starts downloading with the worker, and again for a new city if that failed. */
let code: Promise<WebAssembly.Module> | undefined;
function graphCode(): Promise<WebAssembly.Module> {
  code ??= load(graphUrl);
  code.catch(() => (code = undefined));
  return code;
}
graphCode();

/** Adds one waiting piece to the graph. Pieces take turns with newly arrived tiles. */
const turn = new MessageChannel();
turn.port1.onmessage = async () => {
  const module = await graphCode().catch(() => null);
  if (!module || !waiting.length) return;
  addTo(module, waiting.shift()!);
  if (waiting.length) turn.port2.postMessage(0);
};

function addTo(module: WebAssembly.Module, { x, y, lines }: (typeof waiting)[number]): void {
  builder ??= new GraphBuilder(module, tiles);
  builder.add(x, y, lines);
}

async function build(): Promise<void> {
  const mine = gen;
  let nodes: number | null = null;
  try {
    const module = await graphCode();
    if (mine !== gen) return;
    for (const part of waiting) addTo(module, part);
    graph = builder?.finish() ?? null;
    nodes = graph?.nodes ?? 0;
  } catch (error) {
    // No code, or not enough memory for a city this size.
    console.error(error);
    if (mine !== gen) return;
    builder = undefined;
  }
  waiting = [];
  post({ t: "graph", gen, nodes });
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
let transform: Promise<ReturnType<typeof loadTransform>> | undefined;

async function direct(m: Extract<ToWorker, { t: "direct" }>): Promise<void> {
  let ok = false;
  try {
    source ??= fetch("https://tiles.openfreemap.org/planet")
      .then((r) => r.json())
      .then((j: { tiles: string[] }) => j.tiles[0]!);
    transform ??= load(tileUrl).then(loadTransform);
    const [template, roadsFromMvt] = await Promise.all([source, transform]);
    const url = template.replace("{z}", `${ZOOM}`).replace("{x}", `${m.tx}`).replace("{y}", `${m.ty}`);
    const res = await fetch(url);
    if (res.ok || res.status === 404) {
      const mvt = res.ok ? new Uint8Array(await res.arrayBuffer()) : new Uint8Array(0);
      if (m.gen !== gen) return;
      new TileStream().push(roadsFromMvt(mvt), (l) => accept(m.x, m.y, l));
      ok = true;
    }
  } catch {
    source = transform = undefined;
  }
  if (m.gen === gen) post({ t: "direct", gen, ok });
}

self.onmessage = ({ data: m }: MessageEvent<ToWorker>) => {
  if (m.t === "reset") {
    gen = m.gen;
    tiles = m.tiles;
    if (builder && builder.tiles >= tiles) builder.reset();
    else builder = undefined;
    waiting = [];
    streams = new Map();
    graph = null;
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
      void build();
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
