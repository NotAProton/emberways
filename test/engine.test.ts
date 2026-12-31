import assert from "node:assert/strict";
import { test } from "node:test";
import { astar } from "../src/engine/astar.ts";
import { buildGraph, type Graph } from "../src/engine/graph.ts";
import { STRIDE, buildTimeline } from "../src/engine/timeline.ts";

function graph(segs: [number, number, number, number, number?][], size = 4096): Graph {
  return buildGraph(
    {
      pts: Int32Array.from(segs.flatMap((s) => s.slice(0, 4) as number[])),
      rank: new Uint8Array(segs.length).fill(3),
      elevated: Uint8Array.from(segs, (s) => s[4] ?? 0),
      count: segs.length,
    },
    size,
    size,
  );
}
const at = (g: Graph, x: number, y: number) => {
  for (let i = 0; i < g.nodes; i++) if (Math.hypot(g.x[i]! - x, g.y[i]! - y) < 1.5) return i;
  throw new Error(`no node at ${x},${y}`);
};

test("streets that cross at grade connect", () => {
  const g = graph([[0, 100, 200, 100], [100, 0, 100, 200]]);
  assert.equal(g.mainShare, 1);
  assert.equal(astar(g, at(g, 0, 100), at(g, 100, 0))!.length, 200);
});

test("a bridge does not connect to the street below it", () => {
  const g = graph([[0, 100, 200, 100, 1], [100, 0, 100, 200]]);
  assert.equal(g.mainShare, 0.5);
  assert.equal(astar(g, at(g, 0, 100), at(g, 100, 0)), null);
});

test("a side street ending just short of an avenue joins it", () => {
  const g = graph([[0, 100, 1000, 103], [500, 104, 500, 300]]);
  assert.equal(g.mainShare, 1);
  assert.ok(astar(g, at(g, 0, 100), at(g, 500, 300)));
});

/** Random street grid with some blocks missing. */
function town(n: number, seed: number): Graph {
  let s = seed;
  const rnd = () => ((s = (Math.imul(s, 1103515245) + 12345) >>> 0) / 2 ** 32);
  const segs: [number, number, number, number][] = [];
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
