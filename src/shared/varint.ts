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
