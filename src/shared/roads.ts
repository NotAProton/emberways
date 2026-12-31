/**
 * The road tile format, written by src/wasm/tile.ts and read here.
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
import { Reader } from "./varint.ts";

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
