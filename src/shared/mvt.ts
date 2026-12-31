/**
 * Turns an OpenMapTiles vector tile into a road tile.
 *
 * Runs at the edge on a small CPU budget, so it never builds feature objects: other
 * layers are skipped by length, and geometry is clipped as it is decoded.
 */
import { EXTENT, RANKS, encodeTile, type Lines } from "./roads.ts";
import { Reader } from "./varint.ts";

const RANK: Record<string, number> = {
  motorway: 0,
  trunk: 0,
  primary: 1,
  secondary: 1,
  tertiary: 2,
  minor: 3,
};

const text = new TextDecoder();

class Sink {
  xy: number[] = [];
  start: number[] = [];
  elevated: number[] = [];
  private lx = -1;
  private ly = -1;
  private open = false;

  /** Appends a clipped segment, extending the current line when it is continuous. */
  segment(ax: number, ay: number, bx: number, by: number, elevated: number): void {
    if (ax === bx && ay === by) return;
    if (!this.open || ax !== this.lx || ay !== this.ly) {
      this.start.push(this.xy.length >> 1);
      this.elevated.push(elevated);
      this.xy.push(ax, ay);
      this.open = true;
    }
    this.xy.push(bx, by);
    this.lx = bx;
    this.ly = by;
  }
  end(): void {
    this.open = false;
  }
  lines(rank: number): Lines {
    this.start.push(this.xy.length >> 1);
    return {
      rank,
      xy: Uint16Array.from(this.xy),
      start: Uint32Array.from(this.start),
      elevated: Uint8Array.from(this.elevated),
    };
  }
}

/** Liang-Barsky clip to the tile square; neighbours meet exactly on the shared edge. */
function clip(sink: Sink, ax: number, ay: number, bx: number, by: number, e: number): void {
  if (
    ax >= 0 && ay >= 0 && bx >= 0 && by >= 0 &&
    ax <= EXTENT && ay <= EXTENT && bx <= EXTENT && by <= EXTENT
  ) {
    // Lines running along the far edges belong to the neighbouring tile.
    if ((ax === EXTENT && bx === EXTENT) || (ay === EXTENT && by === EXTENT)) return;
    sink.segment(ax, ay, bx, by, e);
    return;
  }
  const dx = bx - ax;
  const dy = by - ay;
  let t0 = 0;
  let t1 = 1;
  for (let side = 0; side < 4; side++) {
    const p = side === 0 ? -dx : side === 1 ? dx : side === 2 ? -dy : dy;
    const q = side === 0 ? ax : side === 1 ? EXTENT - ax : side === 2 ? ay : EXTENT - ay;
    if (p === 0) {
      if (q < 0) return;
    } else {
      const t = q / p;
      if (p < 0) {
        if (t > t1) return;
        if (t > t0) t0 = t;
      } else {
        if (t < t0) return;
        if (t < t1) t1 = t;
      }
    }
  }
  if (t0 >= t1) return;
  sink.segment(
    Math.round(ax + dx * t0),
    Math.round(ay + dy * t0),
    Math.round(ax + dx * t1),
    Math.round(ay + dy * t1),
    e,
  );
}

function skip(r: Reader, wire: number): void {
  if (wire === 0) r.u();
  else if (wire === 2) {
    const n = r.u();
    r.p += n;
  } else r.p += wire === 5 ? 4 : 8;
}

export function roadsFromMvt(tile: Uint8Array): Uint8Array<ArrayBuffer> {
  const sinks = Array.from({ length: RANKS }, () => new Sink());
  const r = new Reader(tile);
  while (r.p < tile.length) {
    const tag = r.u();
    if (tag !== 0x1a) {
      skip(r, tag & 7);
      continue;
    }
    const end = r.u() + r.p;
    transportation(r, end, sinks);
    r.p = end;
  }
  return encodeTile(sinks.map((s, rank) => s.lines(rank)));
}

function transportation(r: Reader, end: number, sinks: Sink[]): void {
  const b = r.b;
  const features: number[] = [];
  const values: string[] = [];
  let keys = 0;
  let classKey = -1;
  let brunnelKey = -1;
  while (r.p < end) {
    const tag = r.u();
    if (tag === 0x0a) {
      const n = r.u();
      if (text.decode(b.subarray(r.p, r.p + n)) !== "transportation") return;
      r.p += n;
    } else if (tag === 0x12) {
      const n = r.u();
      features.push(r.p, r.p + n);
      r.p += n;
    } else if (tag === 0x1a) {
      const n = r.u();
      const key = text.decode(b.subarray(r.p, r.p + n));
      if (key === "class") classKey = keys;
      else if (key === "brunnel") brunnelKey = keys;
      keys++;
      r.p += n;
    } else if (tag === 0x22) {
      const n = r.u();
      const stop = r.p + n;
      // Only string values matter here.
      if (b[r.p] === 0x0a) {
        r.p++;
        const len = r.u();
        values.push(text.decode(b.subarray(r.p, r.p + len)));
      } else values.push("");
      r.p = stop;
    } else skip(r, tag & 7);
  }

  const rankOf = values.map((v) => RANK[v] ?? -1);
  const lifted = values.map((v) => (v === "bridge" || v === "tunnel" ? 1 : 0));

  for (let f = 0; f < features.length; f += 2) {
    r.p = features[f]!;
    const stop = features[f + 1]!;
    let rank = -1;
    let elevated = 0;
    let geom = -1;
    let geomEnd = 0;
    while (r.p < stop) {
      const tag = r.u();
      if (tag === 0x12) {
        const e = r.u() + r.p;
        while (r.p < e) {
          const k = r.u();
          const v = r.u();
          if (k === classKey) rank = rankOf[v]!;
          else if (k === brunnelKey) elevated = lifted[v]!;
        }
      } else if (tag === 0x22) {
        const n = r.u();
        geom = r.p;
        geomEnd = r.p + n;
        r.p = geomEnd;
      } else skip(r, tag & 7);
    }
    if (rank < 0 || geom < 0) continue;
    const sink = sinks[rank]!;
    r.p = geom;
    let x = 0;
    let y = 0;
    while (r.p < geomEnd) {
      const cmd = r.u();
      const id = cmd & 7;
      if (id === 7) continue;
      for (let n = cmd >>> 3; n > 0; n--) {
        const nx = x + r.s();
        const ny = y + r.s();
        if (id === 2) clip(sink, x, y, nx, ny, elevated);
        else sink.end();
        x = nx;
        y = ny;
      }
    }
    sink.end();
  }
}
