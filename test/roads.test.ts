import assert from "node:assert/strict";
import { test } from "node:test";
import { roadsFromMvt } from "../src/shared/mvt.ts";
import { TileStream, encodeTile, type Lines } from "../src/shared/roads.ts";
import { Writer } from "../src/shared/varint.ts";

const lines = (rank: number, parts: number[][], elevated: number[]): Lines => {
  const start = [0];
  for (const p of parts) start.push(start.at(-1)! + p.length / 2);
  return { rank, xy: Uint16Array.from(parts.flat()), start: Uint32Array.from(start), elevated: Uint8Array.from(elevated) };
};
const asText = (l: Lines) =>
  Array.from(l.elevated, (e, i) => `${e}:${l.xy.slice(l.start[i]! * 2, l.start[i + 1]! * 2).join(",")}`).sort();

test("tiles survive a round trip at any chunk size", () => {
  const a = lines(0, [[0, 0, 4096, 4096], [17, 4000, 300, 2, 299, 1]], [1, 0]);
  const b = lines(3, [[5, 5, 5, 900]], [0]);
  const bytes = encodeTile([a, b]);
  for (const size of [1, 2, 7, 1000]) {
    const got: Lines[] = [];
    const s = new TileStream();
    for (let i = 0; i < bytes.length; i += size) s.push(bytes.slice(i, i + size), (l) => got.push(l));
    assert.deepEqual(got.map((l) => l.rank), [0, 3]);
    assert.deepEqual(asText(got[0]!), asText(a));
    assert.deepEqual(asText(got[1]!), asText(b));
  }
});

test("lines that touch are joined, unless one is a bridge", () => {
  const got: Lines[] = [];
  const street = lines(3, [[10, 10, 20, 20], [40, 40, 20, 20], [40, 40, 900, 4096], [900, 4096, 10, 4000]], [0, 0, 1, 0]);
  new TileStream().push(encodeTile([street]), (l) => got.push(l));
  assert.deepEqual(asText(got[0]!), ["0:10,10,20,20,40,40", "0:900,4096,10,4000", "1:40,40,900,4096"]);
});

test("a partial tile already yields its major roads", () => {
  const bytes = encodeTile([lines(0, [[1, 1, 2, 2]], [0]), lines(3, [[5, 5, 5, 900]], [0])]);
  const got: Lines[] = [];
  new TileStream().push(bytes.slice(0, bytes.length - 1), (l) => got.push(l));
  assert.deepEqual(got.map((l) => l.rank), [0]);
});

test("anything that is not a road tile is rejected", () => {
  assert.throws(() => new TileStream().push(new TextEncoder().encode("<!doctype html>"), () => {}));
});

/** Builds a minimal vector tile with one line per feature. */
function mvt(features: { cls: string; brunnel?: string; pts: number[] }[]): Uint8Array {
  const enc = new TextEncoder();
  const field = (w: Writer, tag: number, b: Uint8Array) => (w.u(tag), w.u(b.length), w.bytes(b));
  const layer = new Writer();
  field(layer, 0x0a, enc.encode("transportation"));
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
    field(feat, 0x12, tags.done()), feat.u(0x18), feat.u(2), field(feat, 0x22, g.done());
    field(layer, 0x12, feat.done());
  }
  for (const k of ["class", "brunnel"]) field(layer, 0x1a, enc.encode(k));
  for (const v of values) {
    const w = new Writer();
    field(w, 0x0a, enc.encode(v));
    field(layer, 0x22, w.done());
  }
  const tile = new Writer();
  field(tile, 0x1a, enc.encode("\x0a\x05water")), field(tile, 0x1a, layer.done());
  return tile.done().slice();
}

test("vector tiles keep drivable roads, clipped to the tile", () => {
  const got: Lines[] = [];
  new TileStream().push(
    roadsFromMvt(mvt([
      { cls: "minor", pts: [-100, 50, 100, 50, 100, 5000] },
      { cls: "motorway", brunnel: "bridge", pts: [10, 10, 20, 20] },
      { cls: "path", pts: [1, 1, 9, 9] },
      { cls: "minor", pts: [-50, -50, -10, -10] },
    ])),
    (l) => got.push(l),
  );
  assert.deepEqual(got.map(asText), [["1:10,10,20,20"], ["0:0,50,100,50,100,4096"]]);
});

test("an empty upstream tile is an empty road tile", () => {
  new TileStream().push(roadsFromMvt(new Uint8Array(0)), () => assert.fail());
});
