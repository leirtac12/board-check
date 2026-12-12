/**
 * Big-endian byte helpers matching bldc util/buffer.c and VESC Tool's VByteArray.
 */

/** Round half away from zero, like VESC Tool's roundDouble. */
function roundHalfAway(x: number): number {
  return x >= 0 ? Math.floor(x + 0.5) : Math.ceil(x - 0.5);
}

function frexp(x: number): [number, number] {
  if (x === 0 || !Number.isFinite(x)) return [x, 0];
  let e = Math.floor(Math.log2(Math.abs(x))) + 1;
  let m = x / 2 ** e;
  while (Math.abs(m) >= 1) { m /= 2; e++; }
  while (Math.abs(m) < 0.5) { m *= 2; e--; }
  return [m, e];
}

/** Encode like buffer_append_float32_auto / vbAppendDouble32Auto. */
export function float32AutoEncode(value: number): number {
  let n = Math.fround(value);
  if (Math.abs(n) < 1.5e-38) n = 0;
  const [sig, e0] = frexp(n);
  let e = e0;
  const sigAbs = Math.abs(sig);
  let sigI = 0;
  if (sigAbs >= 0.5) {
    sigI = Math.trunc((sigAbs - 0.5) * 2 * 8388608);
    e += 126;
  }
  let res = ((e & 0xff) << 23) | (sigI & 0x7fffff);
  if (sig < 0) res |= 0x80000000;
  return res >>> 0;
}

/** Decode like buffer_get_float32_auto. */
export function float32AutoDecode(res: number): number {
  let e = (res >>> 23) & 0xff;
  const sigI = res & 0x7fffff;
  const neg = (res & 0x80000000) !== 0;
  let sig = 0;
  if (e !== 0 || sigI !== 0) {
    sig = sigI / (8388608 * 2) + 0.5;
    e -= 126;
  }
  if (neg) sig = -sig;
  return sig * 2 ** e;
}

export class ByteWriter {
  private parts: number[] = [];

  u8(v: number) { this.parts.push(v & 0xff); return this; }
  i8(v: number) { return this.u8(v); }
  u16(v: number) { this.parts.push((v >> 8) & 0xff, v & 0xff); return this; }
  i16(v: number) { return this.u16(v); }
  u32(v: number) { this.parts.push((v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff); return this; }
  i32(v: number) { return this.u32(v >>> 0); }
  f16(v: number, scale: number) { return this.i16(clampInt(roundHalfAway(v * scale), -32768, 32767)); }
  f32(v: number, scale: number) { return this.i32(clampInt(roundHalfAway(v * scale), -2147483648, 2147483647)); }
  f32auto(v: number) { return this.u32(float32AutoEncode(v)); }
  /** Null-terminated string (VESC Tool vbAppendString). */
  str(s: string) { for (const b of new TextEncoder().encode(s)) this.parts.push(b); this.parts.push(0); return this; }
  bytes(b: ArrayLike<number>) { for (let i = 0; i < b.length; i++) this.parts.push(b[i]! & 0xff); return this; }
  get length() { return this.parts.length; }
  toBytes(): Uint8Array { return Uint8Array.from(this.parts); }
}

function clampInt(v: number, lo: number, hi: number) {
  return Math.min(hi, Math.max(lo, v));
}

export class ByteReader {
  pos: number;
  constructor(readonly buf: Uint8Array, offset = 0) { this.pos = offset; }

  get remaining() { return this.buf.length - this.pos; }
  private need(n: number) {
    if (this.pos + n > this.buf.length) throw new RangeError(`read past end (need ${n} at ${this.pos} of ${this.buf.length})`);
  }
  u8() { this.need(1); return this.buf[this.pos++]!; }
  i8() { const v = this.u8(); return v >= 0x80 ? v - 0x100 : v; }
  u16() { this.need(2); const v = (this.buf[this.pos]! << 8) | this.buf[this.pos + 1]!; this.pos += 2; return v; }
  i16() { const v = this.u16(); return v >= 0x8000 ? v - 0x10000 : v; }
  u32() {
    this.need(4);
    const b = this.buf;
    const v = ((b[this.pos]! << 24) | (b[this.pos + 1]! << 16) | (b[this.pos + 2]! << 8) | b[this.pos + 3]!) >>> 0;
    this.pos += 4;
    return v;
  }
  i32() { return this.u32() | 0; }
  f16(scale: number) { return this.i16() / scale; }
  f32(scale: number) { return this.i32() / scale; }
  f32auto() { return float32AutoDecode(this.u32()); }
  /** Null-terminated string. */
  str() {
    const start = this.pos;
    while (this.pos < this.buf.length && this.buf[this.pos] !== 0) this.pos++;
    const s = new TextDecoder().decode(this.buf.subarray(start, this.pos));
    if (this.pos < this.buf.length) this.pos++;
    return s;
  }
  bytes(n: number) { this.need(n); const v = this.buf.slice(this.pos, this.pos + n); this.pos += n; return v; }
  rest() { const v = this.buf.slice(this.pos); this.pos = this.buf.length; return v; }
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

export function toHex(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

export function toBase64(b: Uint8Array): string {
  let s = '';
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]!);
  return btoa(s);
}

export function fromBase64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
