/** Cursor over a byte buffer. One instance is reused so hot loops never allocate. */
export class Reader {
  b: Uint8Array;
  p: number;
  constructor(b: Uint8Array, p = 0) {
    this.b = b;
    this.p = p;
  }
  /** Unsigned LEB128, up to 32 bits. */
  u(): number {
    const b = this.b;
    let c = b[this.p++]!;
    if (c < 128) return c;
    let v = c & 127;
    let s = 7;
    do {
      c = b[this.p++]!;
      if (s < 32) v |= (c & 127) << s;
      s += 7;
    } while (c >= 128);
    return v >>> 0;
  }
  /** Zigzag-encoded signed integer. */
  s(): number {
    const v = this.u();
    return (v >>> 1) ^ -(v & 1);
  }
}

/** Growable byte sink. */
export class Writer {
  b: Uint8Array<ArrayBuffer>;
  p = 0;
  constructor(cap = 1024) {
    this.b = new Uint8Array(cap);
  }
  private room(n: number): void {
    if (this.p + n <= this.b.length) return;
    const next = new Uint8Array(Math.max(this.b.length * 2, this.p + n));
    next.set(this.b);
    this.b = next;
  }
  u(v: number): void {
    this.room(5);
    while (v > 127) {
      this.b[this.p++] = (v & 127) | 128;
      v >>>= 7;
    }
    this.b[this.p++] = v;
  }
  s(v: number): void {
    this.u(((v << 1) ^ (v >> 31)) >>> 0);
  }
  /** Little-endian 16 bits. */
  short(v: number): void {
    this.room(2);
    this.b[this.p++] = v & 255;
    this.b[this.p++] = v >> 8;
  }
  bytes(src: Uint8Array): void {
    this.room(src.length);
    this.b.set(src, this.p);
    this.p += src.length;
  }
  done(): Uint8Array<ArrayBuffer> {
    return this.b.subarray(0, this.p);
  }
}
