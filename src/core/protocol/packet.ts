/**
 * VESC packet framing (bldc comm/packet.c):
 *   [2][len:1] | [3][len:2] | [4][len:3]   payload   [crc16 hi][crc16 lo][3]
 */
import { crc16 } from './crc.js';

/** Largest payload we accept from a device; real packets are far smaller. */
export const MAX_PAYLOAD = 1 << 20;

export function encodePacket(payload: Uint8Array): Uint8Array {
  const len = payload.length;
  if (len === 0) throw new Error('empty packet');
  if (len > 0xffffff) throw new Error('packet too large');
  const head = len <= 0xff ? [2, len] : len <= 0xffff ? [3, len >> 8, len & 0xff] : [4, len >> 16, (len >> 8) & 0xff, len & 0xff];
  const crc = crc16(payload);
  const out = new Uint8Array(head.length + len + 3);
  out.set(head, 0);
  out.set(payload, head.length);
  out[head.length + len] = crc >> 8;
  out[head.length + len + 1] = crc & 0xff;
  out[head.length + len + 2] = 3;
  return out;
}

type DecodeResult = { ok: true; payload: Uint8Array; used: number } | { ok: false; reason: 'need-more' | 'bad' };

function tryDecode(buf: Uint8Array, start: number, end: number): DecodeResult {
  const avail = end - start;
  if (avail < 1) return { ok: false, reason: 'need-more' };
  const type = buf[start]!;
  let lenBytes: number;
  if (type === 2) lenBytes = 1;
  else if (type === 3) lenBytes = 2;
  else if (type === 4) lenBytes = 3;
  else return { ok: false, reason: 'bad' };
  if (avail < 1 + lenBytes) return { ok: false, reason: 'need-more' };
  let len = 0;
  for (let i = 0; i < lenBytes; i++) len = (len << 8) | buf[start + 1 + i]!;
  // No empty packets, no absurdly large ones (a corrupted length would
  // otherwise make us wait forever for bytes that never come).
  if (len === 0 || len > MAX_PAYLOAD) return { ok: false, reason: 'bad' };
  const total = 1 + lenBytes + len + 3;
  if (avail < total) return { ok: false, reason: 'need-more' };
  const p0 = start + 1 + lenBytes;
  if (buf[p0 + len + 2] !== 3) return { ok: false, reason: 'bad' };
  const crc = (buf[p0 + len]! << 8) | buf[p0 + len + 1]!;
  if (crc16(buf, p0, p0 + len) !== crc) return { ok: false, reason: 'bad' };
  return { ok: true, payload: buf.slice(p0, p0 + len), used: total };
}

/**
 * Reassembles packets from arbitrary chunks (BLE notifications split packets
 * anywhere). On a framing or CRC error it skips one byte and resyncs, like
 * the firmware's packet_process_byte.
 */
export class PacketDecoder {
  private buf = new Uint8Array(0);
  /** Bytes dropped while resyncing; useful for diagnostics. */
  droppedBytes = 0;

  push(chunk: Uint8Array): Uint8Array[] {
    const merged = new Uint8Array(this.buf.length + chunk.length);
    merged.set(this.buf, 0);
    merged.set(chunk, this.buf.length);
    const out: Uint8Array[] = [];
    let pos = 0;
    while (pos < merged.length) {
      const r = tryDecode(merged, pos, merged.length);
      if (r.ok) {
        out.push(r.payload);
        pos += r.used;
      } else if (r.reason === 'bad') {
        pos++;
        this.droppedBytes++;
      } else {
        // The candidate at `pos` claims more bytes than we have. If a complete,
        // CRC-valid packet starts later in the buffer, the candidate was
        // garbage (e.g. a stray 0x03 read as a 2-byte length): skip to it
        // instead of waiting for bytes that will never come.
        const next = this.findCompleteLater(merged, pos + 1);
        if (next < 0) break;
        this.droppedBytes += next - pos;
        pos = next;
      }
    }
    this.buf = merged.slice(pos);
    return out;
  }

  private findCompleteLater(buf: Uint8Array, from: number): number {
    for (let i = from; i < buf.length; i++) {
      const t = buf[i];
      if ((t === 2 || t === 3 || t === 4) && tryDecode(buf, i, buf.length).ok) return i;
    }
    return -1;
  }

  reset() {
    this.buf = new Uint8Array(0);
  }
}

/** Split bytes into chunks of at most `size` (BLE write size). */
export function chunk(bytes: Uint8Array, size: number): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let i = 0; i < bytes.length; i += size) out.push(bytes.subarray(i, Math.min(bytes.length, i + size)));
  return out;
}
