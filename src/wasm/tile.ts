/**
 * Turns an OpenMapTiles vector tile into a road tile (format: src/shared/roads.ts).
 *
 * This is AssemblyScript, compiled to src/shared/tile.wasm with `pnpm wasm`. An edge
 * isolate usually builds one tile and goes idle, so the code always runs cold, and cold
 * WebAssembly is about four times faster than cold JavaScript.
 *
 * Memory is laid out by hand after the input. Nothing is ever freed; each run starts over.
 */
const EXTENT = 4096;
const RANKS = 4;
const CELL = 6; // line ends are looked up on a grid of 64-unit cells
const SIDE = (EXTENT >> CELL) + 1;
const RINGS = 2;

const base: usize = (__heap_base + 15) & ~15;
let size: usize = 0;
let free: usize = 0; // start of unused memory
let p: usize = 0; // read cursor
let out: usize = 0; // write cursor
let result: usize = 0;

function take(bytes: usize): usize {
  const at = free;
  free = (free + bytes + 15) & ~15;
  const pages = <i32>((free + 0xffff) >> 16) - memory.size();
  if (pages > 0 && memory.grow(pages) < 0) unreachable();
  return at;
}

/** Address to copy a vector tile of this many bytes to. */
export function input(bytes: usize): usize {
  free = base;
  size = bytes;
  return take(bytes);
}

/** Address of the finished road tile. */
export function output(): usize {
  return result;
}

// --- varints ----------------------------------------------------------------------

@inline
function read(): u32 {
  let c: u32 = load<u8>(p++);
  if (c < 128) return c;
  let v = c & 127;
  let shift = 7;
  do {
    c = load<u8>(p++);
    if (shift < 32) v |= (c & 127) << shift;
    shift += 7;
  } while (c >= 128);
  return v;
}

@inline
function readSigned(): i32 {
  const v = read();
  return <i32>(v >>> 1) ^ -(<i32>(v & 1));
}

function write(v: u32): void {
  while (v > 127) {
    store<u8>(out++, (v & 127) | 128);
    v >>>= 7;
  }
  store<u8>(out++, v);
}

function skip(wire: u32): void {
  if (wire == 0) read();
  else if (wire == 2) {
    const n = read();
    p += n;
  } else p += wire == 5 ? 4 : 8;
}

// --- lines, collected per rank ------------------------------------------------------

@unmanaged
class Lines {
  xy: usize; // u16 x, u16 y per point
  start: usize; // u32 first point per line, plus a final sentinel
  elevated: usize; // u8 per line
  points: u32;
  count: u32;
}
const ranks: usize = memory.data(offsetof<Lines>() * RANKS);

@inline
function linesOf(rank: i32): Lines {
  return changetype<Lines>(ranks + rank * offsetof<Lines>());
}

let lastX = 0;
let lastY = 0;
let open = false;

/** Appends a clipped segment, extending the current line when it is continuous. */
@inline
function segment(l: Lines, ax: i32, ay: i32, bx: i32, by: i32, elevated: u32): void {
  if (ax == bx && ay == by) return;
  if (!open || ax != lastX || ay != lastY) {
    store<u32>(l.start + (l.count << 2), l.points);
    store<u8>(l.elevated + l.count++, elevated);
    store<u32>(l.xy + (l.points++ << 2), ax | (ay << 16));
    open = true;
  }
  store<u32>(l.xy + (l.points++ << 2), bx | (by << 16));
  lastX = bx;
  lastY = by;
}

@inline
function inside(x: i32, y: i32): bool {
  return x >= 0 && y >= 0 && x <= EXTENT && y <= EXTENT;
}

@inline
function round(v: f64): i32 {
  return <i32>Math.floor(v + 0.5);
}

/** Liang-Barsky clip to the tile square; neighbours meet exactly on the shared edge. */
function clip(l: Lines, ax: i32, ay: i32, bx: i32, by: i32, elevated: u32): void {
  const dx: f64 = bx - ax;
  const dy: f64 = by - ay;
  let t0: f64 = 0;
  let t1: f64 = 1;
  for (let side = 0; side < 4; side++) {
    const d = side == 0 ? -dx : side == 1 ? dx : side == 2 ? -dy : dy;
    const q: f64 = side == 0 ? ax : side == 1 ? EXTENT - ax : side == 2 ? ay : EXTENT - ay;
    if (d == 0) {
      if (q < 0) return;
      continue;
    }
    const t = q / d;
    if (d < 0) {
      if (t > t1) return;
      if (t > t0) t0 = t;
    } else {
      if (t < t0) return;
      if (t < t1) t1 = t;
    }
  }
  if (t0 >= t1) return;
  segment(l, round(ax + dx * t0), round(ay + dy * t0), round(ax + dx * t1), round(ay + dy * t1), elevated);
}

// --- vector tile ----------------------------------------------------------------------

function same(at: usize, n: u32, word: string): bool {
  if (n != word.length) return false;
  for (let i: u32 = 0; i < n; i++) if (load<u8>(at + i) != word.charCodeAt(i)) return false;
  return true;
}

function rankOf(at: usize, n: u32): i32 {
  if (same(at, n, "motorway") || same(at, n, "trunk")) return 0;
  if (same(at, n, "primary") || same(at, n, "secondary")) return 1;
  if (same(at, n, "tertiary")) return 2;
  return same(at, n, "minor") ? 3 : -1;
}

/** Converts the vector tile at input(). Returns the length of the road tile. */
export function transform(): i32 {
  // The smallest possible point, line, feature and tag value each take two bytes. A line
  // clipped at every step needs two points for each one read.
  const most = size / 2 + 1;
  for (let r = 0; r < RANKS; r++) {
    const l = linesOf(r);
    l.xy = take(most * 8);
    l.start = take(most * 4 + 4);
    l.elevated = take(most);
    l.points = l.count = 0;
  }
  const features = take(most * 8);
  const values = take(most * 2);
  p = base;
  const end = base + size;
  while (p < end) {
    const tag = read();
    if (tag != 0x1a) {
      skip(tag & 7);
      continue;
    }
    const n = read();
    const next = p + n;
    layer(next, features, values);
    p = next;
  }
  return encode();
}

function layer(end: usize, features: usize, values: usize): void {
  let count = 0;
  let keys: u32 = 0;
  let classKey: u32 = -1;
  let brunnelKey: u32 = -1;
  let kinds: u32 = 0;
  while (p < end) {
    const tag = read();
    if ((tag & 7) != 2) {
      skip(tag & 7);
      continue;
    }
    const n = read();
    const at = p;
    p += n;
    if (tag == 0x12) {
      store<u32>(features + (count << 3), at);
      store<u32>(features + (count++ << 3), p, 4);
    } else if (tag == 0x0a) {
      if (!same(at, n, "transportation")) return;
    } else if (tag == 0x1a) {
      if (same(at, n, "class")) classKey = keys;
      else if (same(at, n, "brunnel")) brunnelKey = keys;
      keys++;
    } else if (tag == 0x22) {
      // Words here are short: one byte of type, one of length, then the text.
      const word = load<u8>(at) == 0x0a;
      store<i8>(values + (kinds << 1), word ? rankOf(at + 2, n - 2) : -1);
      store<u8>(values + (kinds++ << 1), word && (same(at + 2, n - 2, "bridge") || same(at + 2, n - 2, "tunnel")), 1);
    }
  }
  for (let f = 0; f < count; f++) {
    p = load<u32>(features + (f << 3));
    feature(load<u32>(features + (f << 3), 4), classKey, brunnelKey, values, kinds);
  }
}

function feature(end: usize, classKey: u32, brunnelKey: u32, values: usize, kinds: u32): void {
  let rank = -1;
  let elevated: u32 = 0;
  let geometry: usize = 0;
  let geometryEnd: usize = 0;
  while (p < end) {
    const tag = read();
    if (tag == 0x12) {
      const n = read();
      const stop = p + n;
      while (p < stop) {
        const k = read();
        const v = read();
        if (v >= kinds) continue;
        if (k == classKey) rank = load<i8>(values + (v << 1));
        else if (k == brunnelKey) elevated = load<u8>(values + (v << 1), 1);
      }
    } else if (tag == 0x22) {
      const n = read();
      geometry = p;
      geometryEnd = p += n;
    } else skip(tag & 7);
  }
  if (rank < 0 || !geometry) return;
  const l = linesOf(rank);
  let x = 0;
  let y = 0;
  open = false;
  p = geometry;
  while (p < geometryEnd) {
    const command = read();
    const id = command & 7;
    if (id == 7) continue;
    if (id != 2) open = false;
    for (let n = command >>> 3; n > 0; n--) {
      const nx = x + readSigned();
      const ny = y + readSigned();
      if (id == 2) {
        if (!inside(x, y) || !inside(nx, ny)) clip(l, x, y, nx, ny, elevated);
        // Lines running along the far edges belong to the neighbouring tile.
        else if ((x < EXTENT || nx < EXTENT) && (y < EXTENT || ny < EXTENT)) segment(l, x, y, nx, ny, elevated);
      }
      x = nx;
      y = ny;
    }
  }
}

// --- road tile --------------------------------------------------------------------------

/** Steps of either sign as small positive numbers. */
@inline
function zigzag(v: i32): u32 {
  return (v << 1) ^ (v >> 31);
}

/** Packed x, y of a line end. End e belongs to line e >> 1. */
@inline
function tip(l: Lines, e: i32): u32 {
  const at = l.start + ((e >> 1) << 2);
  return load<u32>(l.xy + ((e & 1 ? load<u32>(at, 4) - 1 : load<u32>(at)) << 2));
}

function encode(): i32 {
  let points: u32 = 0;
  let lines: u32 = 0;
  for (let r = 0; r < RANKS; r++) {
    const l = linesOf(r);
    points = max(points, l.points);
    lines = max(lines, l.count);
  }
  const heads = take(SIDE * SIDE * 4);
  const nexts = take(lines * 8);
  const used = take(lines);
  const sizes = take(lines * 5);
  const dx = take(points);
  const dy = take(points);
  const wide = take(points * 4);
  let most: usize = 1;
  for (let r = 0; r < RANKS; r++) most += 32 + linesOf(r).count * 5 + linesOf(r).points * 6;
  result = out = take(most);
  store<u8>(out++, 0x61);
  for (let r = 0; r < RANKS; r++) if (linesOf(r).count) section(r, linesOf(r), heads, nexts, used, sizes, dx, dy, wide);
  return <i32>(out - result);
}

/**
 * Orders and joins lines like a pen that avoids lifting: from wherever it stops, it
 * continues with the closest line end nearby. Ends that touch become one longer line.
 */
function section(
  rank: i32, l: Lines,
  heads: usize, nexts: usize, used: usize, sizes: usize, dx: usize, dy: usize, wide: usize,
): void {
  const count = l.count;
  store<u32>(l.start + (count << 2), l.points);
  // Every line end sits in a linked list for its cell; -1 ends a list.
  memory.fill(heads, 0xff, SIDE * SIDE * 4);
  memory.fill(used, 0, count);
  for (let e: i32 = count * 2 - 1; e >= 0; e--) {
    const at = tip(l, e);
    const head = heads + (((at >>> 16) >> CELL) * SIDE + ((at & 0xffff) >> CELL)) * 4;
    store<i32>(nexts + (e << 2), load<i32>(head));
    store<i32>(head, e);
  }
  let written: u32 = 0;
  let lines = 0;
  let x = 0;
  let y = 0;
  let length: u32 = 0; // points in the line being drawn
  let up: u32 = 0;
  let scan = 0;
  let wideEnd = wide;
  const body = out;
  out = sizes;
  for (let left = count; left > 0; left--) {
    let best = i32.MAX_VALUE;
    let end = -1;
    const cx = x >> CELL;
    const cy = y >> CELL;
    for (let ring = 0; ring <= RINGS && end < 0; ring++) {
      for (let v = max(0, cy - ring); v <= cy + ring && v < SIDE; v++) {
        const step = ring && v != cy - ring && v != cy + ring ? ring * 2 : 1;
        for (let u = cx - ring; u <= cx + ring; u += step) {
          if (u < 0 || u >= SIDE) continue;
          let link = heads + (v * SIDE + u) * 4;
          for (let e = load<i32>(link); e >= 0; e = load<i32>(link)) {
            const next = nexts + (e << 2);
            if (load<u8>(used + (e >> 1))) {
              store<i32>(link, load<i32>(next));
              continue;
            }
            link = next;
            const at = tip(l, e);
            const d = abs(<i32>(at & 0xffff) - x) + abs(<i32>(at >>> 16) - y);
            if (d < best) {
              best = d;
              end = e;
            }
          }
        }
      }
    }
    if (end < 0) {
      while (load<u8>(used + scan)) scan++;
      end = scan * 2;
    }
    const i = end >> 1;
    store<u8>(used + i, 1);
    const a = load<u32>(l.start + (i << 2));
    const b = load<u32>(l.start + (i << 2), 4);
    const elevated: u32 = load<u8>(l.elevated + i);
    const step = end & 1 ? -4 : 4;
    let from = l.xy + ((end & 1 ? b - 1 : a) << 2);
    let todo = b - a;
    if (best == 0 && length && up == elevated) {
      from += step;
      todo--;
    } else {
      if (length) write(((length - 2) << 1) | up);
      lines++;
      length = 0;
      up = elevated;
    }
    length += todo;
    for (; todo > 0; todo--, from += step) {
      const nx: i32 = load<u16>(from);
      const ny: i32 = load<u16>(from, 2);
      const h = zigzag(nx - x);
      const v = zigzag(ny - y);
      x = nx;
      y = ny;
      store<u8>(dx + written, min(h, 255));
      store<u8>(dy + written++, min(v, 255));
      if (h >= 255) {
        store<u16>(wideEnd, h);
        wideEnd += 2;
      }
      if (v >= 255) {
        store<u16>(wideEnd, v);
        wideEnd += 2;
      }
    }
  }
  write(((length - 2) << 1) | up);
  const sizesEnd = out;
  out = body;
  write(rank);
  write(varintSize(lines) + varintSize(written) + <u32>(sizesEnd - sizes) + written * 2 + <u32>(wideEnd - wide));
  write(lines);
  write(written);
  append(sizes, sizesEnd - sizes);
  append(dx, written);
  append(dy, written);
  append(wide, wideEnd - wide);
}

function varintSize(v: u32): u32 {
  let n = 1;
  while ((v >>>= 7)) n++;
  return n;
}

function append(from: usize, bytes: usize): void {
  memory.copy(out, from, bytes);
  out += bytes;
}
