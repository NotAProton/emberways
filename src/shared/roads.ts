/**
 * The road tile format shared by the edge Worker (encoder) and the browser (decoder).
 *
 * One tile covers one z12 web-mercator tile on a 4096-unit grid. It is a list of
 * sections ordered from most to least important road, so a partially received tile
 * already draws the city's skeleton:
 *
 *   u8 magic, then per section: varint rank, varint byteLength, payload
 *   payload: per line: varint (pointCount - 2) << 1 | elevated,
 *            then zigzag dx, dy per point, relative to the previous point written
 *
 * Lines are sorted along a Morton curve so deltas between neighbours stay small.
 */
import { Reader, Writer } from "./varint.ts";

export const ZOOM = 12;
export const EXTENT = 4096;
export const MAGIC = 0xe1;
/** 0 motorway/trunk, 1 primary/secondary, 2 tertiary, 3 minor. */
export const RANKS = 4;

export interface Lines {
  rank: number;
  /** Interleaved x, y in tile units. */
  xy: Uint16Array<ArrayBuffer>;
  /** Start index (in points) of each line, plus a final sentinel. */
  start: Uint32Array<ArrayBuffer>;
  /** 1 when the line is a bridge or tunnel and must not join streets it crosses. */
  elevated: Uint8Array<ArrayBuffer>;
}

function spread(v: number): number {
  v = (v | (v << 8)) & 0x00ff00ff;
  v = (v | (v << 4)) & 0x0f0f0f0f;
  v = (v | (v << 2)) & 0x33333333;
  return (v | (v << 1)) & 0x55555555;
}

export function encodeTile(sections: Lines[]): Uint8Array<ArrayBuffer> {
  const out = new Writer(1 << 16);
  out.u(MAGIC & 127);
  for (const { rank, xy, start, elevated } of sections) {
    const n = elevated.length;
    if (!n) continue;
    // Sort numerically on (morton, index) packed into a double.
    const order = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const q = start[i]! * 2;
      order[i] = (spread(xy[q]!) | (spread(xy[q + 1]!) << 1)) * 65536 + i;
    }
    order.sort();
    const body = new Writer(xy.length * 2 + n);
    let px = 0;
    let py = 0;
    for (let k = 0; k < n; k++) {
      const i = order[k]! % 65536;
      const a = start[i]!;
      const b = start[i + 1]!;
      body.u(((b - a - 2) << 1) | elevated[i]!);
      for (let j = a; j < b; j++) {
        const x = xy[j * 2]!;
        const y = xy[j * 2 + 1]!;
        body.s(x - px);
        body.s(y - py);
        px = x;
        py = y;
      }
    }
    out.u(rank);
    out.u(body.p);
    out.bytes(body.done());
  }
  return out.done();
}

export function decodeSection(rank: number, body: Uint8Array): Lines {
  const r = new Reader(body);
  const xy = new Uint16Array(body.length);
  const start = new Uint32Array((body.length >> 1) + 2);
  const elevated = new Uint8Array((body.length >> 1) + 1);
  let lines = 0;
  let points = 0;
  let x = 0;
  let y = 0;
  while (r.p < body.length) {
    const h = r.u();
    elevated[lines] = h & 1;
    start[lines++] = points;
    for (let n = (h >>> 1) + 2; n > 0; n--) {
      x += r.s();
      y += r.s();
      xy[points * 2] = x;
      xy[points * 2 + 1] = y;
      points++;
    }
  }
  start[lines] = points;
  return {
    rank,
    xy: xy.slice(0, points * 2),
    start: start.slice(0, lines + 1),
    elevated: elevated.slice(0, lines),
  };
}

/** Feeds network chunks in, hands complete sections out as soon as they arrive. */
export class TileStream {
  private buf = new Uint8Array(0);
  private started = false;

  push(chunk: Uint8Array, emit: (lines: Lines) => void): void {
    if (this.buf.length) {
      const joined = new Uint8Array(this.buf.length + chunk.length);
      joined.set(this.buf);
      joined.set(chunk, this.buf.length);
      this.buf = joined;
    } else {
      this.buf = new Uint8Array(chunk);
    }
    let p = 0;
    if (!this.started) {
      if (!this.buf.length) return;
      if (this.buf[0] !== (MAGIC & 127)) throw new Error("Not a road tile");
      this.started = true;
      p = 1;
    }
    for (;;) {
      const r = new Reader(this.buf, p);
      // A header is at most 1 + 5 bytes; wait for it unless the varint already ends.
      if (p + 2 > this.buf.length) break;
      let q = p + 1;
      while (q < this.buf.length && this.buf[q]! >= 128) q++;
      if (q >= this.buf.length) break;
      const rank = r.u();
      const len = r.u();
      if (r.p + len > this.buf.length) break;
      emit(decodeSection(rank, this.buf.subarray(r.p, r.p + len)));
      p = r.p + len;
    }
    this.buf = this.buf.subarray(p);
  }
}
