import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { TileStream, type Lines } from "../src/shared/roads.ts";
import { loadTransform } from "../src/shared/transform.ts";

const roadsFromMvt = loadTransform(
  new WebAssembly.Module(readFileSync(new URL("../src/shared/tile.wasm", import.meta.url))),
);

const asText = (l: Lines) =>
  Array.from(l.elevated, (e, i) => `${e}:${l.xy.slice(l.start[i]! * 2, l.start[i + 1]! * 2).join(",")}`).sort();

/** Growable byte sink. */
class Writer {
  bytes: number[] = [];
  u(v: number): void {
    for (; v > 127; v >>>= 7) this.bytes.push((v & 127) | 128);
    this.bytes.push(v);
  }
  s(v: number): void {
    this.u(((v << 1) ^ (v >> 31)) >>> 0);
  }
  field(tag: number, b: ArrayLike<number>): void {
    this.u(tag);
    this.u(b.length);
    this.bytes.push(...Array.from(b));
  }
}

interface Feature {
  cls: string;
  brunnel?: string;
  pts: number[];
}

/** Builds a minimal vector tile with one line per feature. */
function mvt(features: Feature[]): Uint8Array {
  const enc = new TextEncoder();
  const layer = new Writer();
  layer.field(0x0a, enc.encode("transportation"));
  const values: string[] = [];
  const val = (v: string) => (values.includes(v) ? values.indexOf(v) : values.push(v) - 1);
  for (const f of features) {
    const tags = new Writer();
    tags.u(0), tags.u(val(f.cls));
    if (f.brunnel) tags.u(1), tags.u(val(f.brunnel));
    const g = new Writer();
    g.u(9), g.s(f.pts[0]!), g.s(f.pts[1]!);
    g.u(((f.pts.length / 2 - 1) << 3) | 2);
    for (let i = 2; i < f.pts.length; i += 2) g.s(f.pts[i]! - f.pts[i - 2]!), g.s(f.pts[i + 1]! - f.pts[i - 1]!);
    const feat = new Writer();
    feat.field(0x12, tags.bytes), feat.u(0x18), feat.u(2), feat.field(0x22, g.bytes);
    layer.field(0x12, feat.bytes);
  }
  for (const k of ["class", "brunnel"]) layer.field(0x1a, enc.encode(k));
  for (const v of values) {
    const w = new Writer();
    w.field(0x0a, enc.encode(v));
    layer.field(0x22, w.bytes);
  }
  const tile = new Writer();
  tile.field(0x1a, enc.encode("\x0a\x05water")), tile.field(0x1a, layer.bytes);
  return Uint8Array.from(tile.bytes);
}

const decode = (tile: Uint8Array, size = Infinity): Lines[] => {
  const got: Lines[] = [];
  const s = new TileStream();
  for (let i = 0; i < tile.length; i += size) s.push(tile.slice(i, i + size), (l) => got.push(l));
  return got;
};

test("tiles read the same at any chunk size", () => {
  const tile = roadsFromMvt(mvt([
    { cls: "trunk", brunnel: "tunnel", pts: [0, 0, 4096, 4096] },
    { cls: "motorway", pts: [17, 4000, 300, 2, 299, 1] },
    { cls: "minor", pts: [5, 5, 5, 900] },
  ]));
  for (const size of [1, 2, 7, 1000]) {
    const got = decode(tile, size);
    assert.deepEqual(got.map((l) => l.rank), [0, 3]);
    assert.deepEqual(got.map(asText), [["0:17,4000,300,2,299,1", "1:0,0,4096,4096"], ["0:5,5,5,900"]]);
  }
});

test("lines that touch are joined, unless one is a bridge", () => {
  const [street] = decode(roadsFromMvt(mvt([
    { cls: "minor", pts: [10, 10, 20, 20] },
    { cls: "minor", pts: [40, 40, 20, 20] },
    { cls: "minor", brunnel: "bridge", pts: [40, 40, 900, 4096] },
    { cls: "minor", pts: [900, 4096, 10, 4000] },
  ])));
  assert.deepEqual(asText(street!), ["0:10,10,20,20,40,40", "0:900,4096,10,4000", "1:40,40,900,4096"]);
});

test("no segment is lost or invented in a dense tile", () => {
  let seed = 5;
  const rnd = (n: number) => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) % n;
  const classes = ["motorway", "secondary", "tertiary", "minor"];
  const features = Array.from({ length: 4000 }, () => {
    const pts = [rnd(4096), rnd(4096)];
    for (let i = rnd(6); i >= 0; i--) pts.push(Math.min(4095, pts.at(-2)! + 1 + rnd(300)), rnd(4096));
    const rank = rnd(4);
    return { cls: classes[rank]!, brunnel: rnd(9) ? undefined : "bridge", pts, rank };
  });
  const key = (rank: number, up: number, [ax, ay, bx, by]: ArrayLike<number> & Iterable<number>) =>
    [rank, up, ...(ax! < bx! || (ax === bx && ay! < by!) ? [ax, ay, bx, by] : [bx, by, ax, ay])].join();
  const want: string[] = [];
  for (const { rank, brunnel, pts } of features)
    for (let i = 0; i + 3 < pts.length; i += 2)
      if (pts[i] !== pts[i + 2] || pts[i + 1] !== pts[i + 3]) want.push(key(rank, brunnel ? 1 : 0, pts.slice(i, i + 4)));
  const got: string[] = [];
  for (const { rank, xy, start, elevated } of decode(roadsFromMvt(mvt(features))))
    for (let i = 0; i < elevated.length; i++)
      for (let j = start[i]!; j < start[i + 1]! - 1; j++) got.push(key(rank, elevated[i]!, xy.subarray(j * 2, j * 2 + 4)));
  assert.deepEqual(got.sort(), want.sort());
});

test("a partial tile already yields its major roads", () => {
  const tile = roadsFromMvt(mvt([{ cls: "minor", pts: [5, 5, 5, 900] }, { cls: "trunk", pts: [1, 1, 2, 2] }]));
  assert.deepEqual(decode(tile.slice(0, -1)).map((l) => l.rank), [0]);
});

test("anything that is not a road tile is rejected", () => {
  assert.throws(() => new TileStream().push(new TextEncoder().encode("<!doctype html>"), () => {}));
});

test("vector tiles keep drivable roads, clipped to the tile", () => {
  const got = decode(roadsFromMvt(mvt([
    { cls: "minor", pts: [-100, 50, 100, 50, 100, 5000] },
    { cls: "motorway", brunnel: "bridge", pts: [10, 10, 20, 20] },
    { cls: "path", pts: [1, 1, 9, 9] },
    { cls: "minor", pts: [-50, -50, -10, -10] },
  ])));
  assert.deepEqual(got.map(asText), [["1:10,10,20,20"], ["0:0,50,100,50,100,4096"]]);
});

test("an empty upstream tile is an empty road tile", () => {
  assert.deepEqual(decode(roadsFromMvt(new Uint8Array(0))), []);
});

test("the transform can run again after a broken tile", () => {
  const good = mvt([{ cls: "minor", pts: [5, 5, 5, 900] }]);
  const before = roadsFromMvt(good);
  try {
    roadsFromMvt(good.subarray(0, good.length - 40).fill(255, 60));
  } catch {
    // A trap is fine as long as it leaves the instance usable.
  }
  assert.deepEqual(roadsFromMvt(mvt([{ cls: "minor", pts: [5, 5, 5, 900] }])), before);
});
