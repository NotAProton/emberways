import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { astar } from "../src/engine/astar.ts";
import { GraphBuilder, type Graph } from "../src/engine/graph.ts";
import { type Lines } from "../src/shared/roads.ts";
import { STRIDE, buildTimeline } from "../src/engine/timeline.ts";

const code = new WebAssembly.Module(readFileSync(new URL("../src/engine/graph.wasm", import.meta.url)));

type Seg = [number, number, number, number, number?];
const lines = (segs: Seg[], rank = 3): Lines => ({
  rank,
  xy: Uint16Array.from(segs.flatMap((s) => s.slice(0, 4) as number[])),
  start: Uint32Array.from({ length: segs.length + 1 }, (_, i) => i * 2),
  elevated: Uint8Array.from(segs, (s) => s[4] ?? 0),
});

function graph(segs: Seg[]): Graph {
  const b = new GraphBuilder(code, 1);
  b.add(0, 0, lines(segs));
  return b.finish()!;
}
/** Share of street length in the largest connected part. */
function mainShare(g: Graph): number {
  let all = 0;
  let main = 0;
  for (let n = 0; n < g.nodes; n++)
    for (let k = g.first[n]!; k < g.first[n + 1]!; k++) {
      all += g.cost[k]!;
      if (g.main[n]) main += g.cost[k]!;
    }
  return main / all;
}
const at = (g: Graph, x: number, y: number) => {
  for (let i = 0; i < g.nodes; i++) if (Math.hypot(g.x[i]! - x, g.y[i]! - y) < 1.5) return i;
  throw new Error(`no node at ${x},${y}`);
};

test("streets that cross at grade connect", () => {
  const g = graph([[0, 100, 200, 100], [100, 0, 100, 200]]);
  assert.equal(mainShare(g), 1);
  assert.equal(astar(g, at(g, 0, 100), at(g, 100, 0))!.length, 200);
});

test("a bridge does not connect to the street below it", () => {
  const g = graph([[0, 100, 200, 100, 1], [100, 0, 100, 200]]);
  assert.equal(mainShare(g), 0.5);
  assert.equal(astar(g, at(g, 0, 100), at(g, 100, 0)), null);
});

test("a side street ending just short of an avenue joins it", () => {
  const g = graph([[0, 100, 1000, 103], [500, 104, 500, 300]]);
  assert.equal(mainShare(g), 1);
  assert.ok(astar(g, at(g, 0, 100), at(g, 500, 300)));
});

test("streets connect across tiles, whatever order they arrive in", () => {
  const west: [number, number, Lines] = [3, 5, lines([[4000, 100, 4096, 110], [4000, 300, 4095, 300]])];
  // The first continues west's street. The second only passes the loose end of the other.
  const east: [number, number, Lines] = [4, 5, lines([[0, 110, 100, 120], [0, 110, 0, 500]], 0)];
  for (const parts of [[west, east], [east, west]]) {
    const b = new GraphBuilder(code, 1);
    for (const part of parts) b.add(...part);
    const g = b.finish()!;
    assert.equal(mainShare(g), 1);
    assert.ok(astar(g, at(g, 3 * 4096 + 4000, 5 * 4096 + 300), at(g, 4 * 4096 + 100, 5 * 4096 + 120)));
  }
});

test("a builder can be used for another city", () => {
  const b = new GraphBuilder(code, 2);
  b.add(7, 7, lines([[0, 100, 200, 100], [100, 0, 100, 200], [50, 97, 50, 40]]));
  assert.ok(b.finish()!.edges > 4);
  b.reset();
  assert.equal(b.finish(), null);
  b.reset();
  b.add(7, 7, lines([[100, 0, 100, 200]]));
  b.add(2, 3, lines([[0, 100, 200, 100], [100, 0, 100, 200]]));
  const g = b.finish()!;
  assert.deepEqual([g.nodes, g.edges, g.first[g.nodes]], [7, 5, 10]);
  assert.deepEqual([...g.main].filter(Boolean).length, 5);
});

test("streets beyond the builder's limits are left out", () => {
  const b = new GraphBuilder(code, 1);
  const zigzag = lines(Array.from({ length: 12_000 }, (_, i) => [i % 4096, (i >> 12) * 9, (i % 4096) + 1, (i >> 12) * 9 + 5]));
  for (let i = 0; i < 4; i++) b.add(i, 0, zigzag);
  const g = b.finish()!;
  assert.ok(g.edges >= 24_000);
  assert.ok(g.x.every((x) => x <= 2 * 4096), "only the first two pieces fit");
});

test("a city without streets has no graph", () => {
  assert.equal(new GraphBuilder(code, 1).finish(), null);
});

test("streets arriving one at a time are cut where they cross", () => {
  const n = 200;
  const b = new GraphBuilder(code, 2);
  for (let i = 0; i < n; i++) {
    const at = 11 + i * 20;
    b.add(0, 0, lines([[0, at, 4090, at]]));
    b.add(0, 0, lines([[at, 0, at, 4090]]));
  }
  const g = b.finish()!;
  assert.equal(g.nodes, n * n + n * 4);
  assert.equal(g.edges, n * (n + 1) * 2);
  assert.equal(mainShare(g), 1);
});

/** Random street grid with some blocks missing. */
function town(n: number, seed: number): Graph {
  let s = seed;
  const rnd = () => ((s = (Math.imul(s, 1103515245) + 12345) >>> 0) / 2 ** 32);
  const segs: Seg[] = [];
  for (let i = 0; i < n; i++)
    for (let j = 0; j < n; j++) {
      const x = 20 + i * 40, y = 20 + j * 40;
      if (i < n - 1 && rnd() < 0.8) segs.push([x, y, x + 40, y]);
      if (j < n - 1 && rnd() < 0.8) segs.push([x, y, x, y + 40]);
    }
  return graph(segs);
}

test("A* matches Dijkstra on random towns", () => {
  for (let seed = 1; seed <= 20; seed++) {
    const g = town(14, seed);
    const main = [...g.main.keys()].filter((i) => g.main[i]);
    const a = main[0]!, b = main.at(-1)!;
    const dist = new Float64Array(g.nodes).fill(Infinity);
    dist[a] = 0;
    for (let changed = true; changed; ) {
      changed = false;
      for (let n = 0; n < g.nodes; n++)
        for (let k = g.first[n]!; k < g.first[n + 1]!; k++)
          if (dist[n]! + g.cost[k]! < dist[g.to[k]!]!) (dist[g.to[k]!] = dist[n]! + g.cost[k]!), (changed = true);
    }
    const r = astar(g, a, b)!;
    assert.ok(Math.abs(r.length - dist[b]!) < 1e-3);
    assert.equal(r.path[0], a);
    assert.equal(r.path.at(-1), b);
  }
});

test("fire only spreads from streets already burning", () => {
  const g = town(20, 7);
  const main = [...g.main.keys()].filter((i) => g.main[i]);
  const s = astar(g, main[0]!, main.at(-1)!)!;
  const t = buildTimeline(g, s, 10);
  const lit = new Map<string, number>([[`${g.x[main[0]!]},${g.y[main[0]!]}`, 0]]);
  for (let i = 0; i < t.count; i++) {
    const [x0, y0, x1, y1, a, b] = t.data.subarray(i * STRIDE);
    assert.ok(i === 0 || t.t0[i]! >= t.t0[i - 1]!, "sorted by ignition");
    assert.ok(b! > a!);
    const from = lit.get(`${x0},${y0}`);
    assert.ok(from !== undefined && from <= a! + 2, "source is burning");
    const key = `${x1},${y1}`;
    lit.set(key, Math.min(lit.get(key) ?? Infinity, b!));
  }
  assert.ok(t.end >= 10 && t.end < 12);
});
