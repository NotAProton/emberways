/**
 * The road tile format shared by the edge Worker (encoder) and the browser (decoder).
 *
 * One tile covers one z12 web-mercator tile on a 4096-unit grid. It is a list of
 * sections ordered from most to least important road, so a partially received tile
 * already draws the city's skeleton:
 *
 *   u8 magic, then per section: varint rank, varint byteLength, payload
 *   payload: varint lineCount, varint pointCount,
 *            per line: varint (points - 2) << 1 | elevated,
 *            per point: u8 dx, then per point: u8 dy, then the u16 values that did not fit
 *
 * Each dx, dy is a zigzag step from the previous point written, also between lines; 255
 * stands for the next u16. Like values sit together because that compresses better.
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

const CELL = 6; // ends are looked up on a grid of 64-unit cells
const SIDE = (EXTENT >> CELL) + 1;
const RINGS = 2;

/** Steps of either sign as small positive numbers. */
const zigzag = (v: number): number => (v << 1) ^ (v >> 31);

/**
 * Orders and joins lines like a pen that avoids lifting: from wherever it stops, it
 * continues with the closest line end nearby. Ends that touch become one longer line.
 */
export function encodeTile(sections: Lines[]): Uint8Array<ArrayBuffer> {
  const out = new Writer(1 << 16);
  out.u(MAGIC & 127);
  for (const { rank, xy, start, elevated } of sections) {
    const n = elevated.length;
    if (!n) continue;
    /** Index of the point at a line end. End e belongs to line e >> 1. */
    const tip = (e: number) => (e & 1 ? start[(e >> 1) + 1]! - 1 : start[e >> 1]!) * 2;
    // Every line end sits in a linked list for its cell.
    const head = new Int32Array(SIDE * SIDE).fill(-1);
    const next = new Int32Array(n * 2);
    for (let e = n * 2 - 1; e >= 0; e--) {
      const q = tip(e);
      const c = (xy[q + 1]! >> CELL) * SIDE + (xy[q]! >> CELL);
      next[e] = head[c]!;
      head[c] = e;
    }
    const used = new Uint8Array(n);
    const points = xy.length >> 1;
    const dx = new Uint8Array(points);
    const dy = new Uint8Array(points);
    const heads = new Writer(n * 2);
    const wide = new Writer(points);
    let written = 0;
    let lines = 0;
    let x = 0;
    let y = 0;
    let size = 0; // points in the line being drawn
    let up = 0;
    let scan = 0;
    for (let left = n; left > 0; left--) {
      let best = Infinity;
      let end = -1;
      const cx = x >> CELL;
      const cy = y >> CELL;
      for (let ring = 0; ring <= RINGS && end < 0; ring++) {
        for (let v = Math.max(0, cy - ring); v <= cy + ring && v < SIDE; v++) {
          const step = ring && v !== cy - ring && v !== cy + ring ? ring * 2 : 1;
          for (let u = cx - ring; u <= cx + ring; u += step) {
            if (u < 0 || u >= SIDE) continue;
            const c = v * SIDE + u;
            for (let e = head[c]!, prev = -1; e >= 0; e = next[e]!) {
              if (used[e >> 1]) {
                if (prev < 0) head[c] = next[e]!;
                else next[prev] = next[e]!;
                continue;
              }
              prev = e;
              const q = tip(e);
              const d = Math.abs(xy[q]! - x) + Math.abs(xy[q + 1]! - y);
              if (d < best) {
                best = d;
                end = e;
              }
            }
          }
        }
      }
      if (end < 0) {
        while (used[scan]) scan++;
        end = scan * 2;
      }
      const i = end >> 1;
      used[i] = 1;
      const a = start[i]!;
      const b = start[i + 1]!;
      const step = end & 1 ? -1 : 1;
      let j = end & 1 ? b - 1 : a;
      let todo = b - a;
      if (best === 0 && size && up === elevated[i]) {
        j += step;
        todo--;
      } else {
        if (size) heads.u(((size - 2) << 1) | up);
        lines++;
        size = 0;
        up = elevated[i]!;
      }
      size += todo;
      for (; todo > 0; todo--, j += step) {
        const h = zigzag(xy[j * 2]! - x);
        const v = zigzag(xy[j * 2 + 1]! - y);
        x = xy[j * 2]!;
        y = xy[j * 2 + 1]!;
        dx[written] = h < 255 ? h : 255;
        dy[written++] = v < 255 ? v : 255;
        if (h >= 255) wide.short(h);
        if (v >= 255) wide.short(v);
      }
    }
    heads.u(((size - 2) << 1) | up);
    const body = new Writer(16 + heads.p + written * 2 + wide.p);
    body.u(lines);
    body.u(written);
    body.bytes(heads.done());
    body.bytes(dx.subarray(0, written));
    body.bytes(dy.subarray(0, written));
    body.bytes(wide.done());
    out.u(rank);
    out.u(body.p);
    out.bytes(body.done());
  }
  return out.done();
}

export function decodeSection(rank: number, body: Uint8Array): Lines {
  const r = new Reader(body);
  const lines = r.u();
  const points = r.u();
  const xy = new Uint16Array(points * 2);
  const start = new Uint32Array(lines + 1);
  const elevated = new Uint8Array(lines);
  for (let i = 0; i < lines; i++) {
    const h = r.u();
    elevated[i] = h & 1;
    start[i + 1] = start[i]! + (h >>> 1) + 2;
  }
  const at = r.p;
  let wide = at + points * 2;
  let x = 0;
  let y = 0;
  for (let i = 0; i < points; i++) {
    let h = body[at + i]!;
    let v = body[at + points + i]!;
    if (h === 255) h = body[wide++]! | (body[wide++]! << 8);
    if (v === 255) v = body[wide++]! | (body[wide++]! << 8);
    xy[i * 2] = x += (h >>> 1) ^ -(h & 1);
    xy[i * 2 + 1] = y += (v >>> 1) ^ -(v & 1);
  }
  return { rank, xy, start, elevated };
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
