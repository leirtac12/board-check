import { describe, expect, it } from 'vitest';
import { crc16, crc32c } from '../src/core/protocol/crc.js';
import { ByteReader, ByteWriter, float32AutoDecode, float32AutoEncode } from '../src/core/protocol/buffer.js';
import { chunk, encodePacket, PacketDecoder } from '../src/core/protocol/packet.js';

const ascii = (s: string) => new TextEncoder().encode(s);

describe('CRC', () => {
  it('crc16 is CRC-16/XMODEM (check value 0x31C3)', () => {
    expect(crc16(ascii('123456789'))).toBe(0x31c3);
    expect(crc16(new Uint8Array(0))).toBe(0);
  });
  it('crc16 matches the firmware table on a real packet payload (COMM_FW_VERSION)', () => {
    // [0x00] -> table[0] = 0
    expect(crc16(Uint8Array.of(0))).toBe(0);
    expect(crc16(Uint8Array.of(4))).toBe(0x4084);
  });
  it('crc32c check value 0xE3069283', () => {
    expect(crc32c(ascii('123456789'))).toBe(0xe3069283);
  });
});

describe('framing', () => {
  it('uses start byte 2 / 3 / 4 by length, CRC hi-lo and end byte 3', () => {
    const p = encodePacket(Uint8Array.of(4));
    expect(Array.from(p)).toEqual([2, 1, 4, 0x40, 0x84, 3]);
    expect(encodePacket(new Uint8Array(300))[0]).toBe(3);
    expect(Array.from(encodePacket(new Uint8Array(300)).subarray(1, 3))).toEqual([1, 44]);
    expect(encodePacket(new Uint8Array(70000))[0]).toBe(4);
  });

  it('round-trips through the decoder', () => {
    const d = new PacketDecoder();
    const payload = Uint8Array.from({ length: 700 }, (_, i) => i & 0xff);
    expect(d.push(encodePacket(payload))).toEqual([payload]);
  });

  it('reassembles packets split across 20-byte and 1-byte notifications', () => {
    const a = Uint8Array.from({ length: 450 }, (_, i) => (i * 7) & 0xff);
    const b = Uint8Array.of(0, 1, 2);
    const stream = new Uint8Array([...encodePacket(a), ...encodePacket(b)]);
    for (const size of [1, 7, 20, 244]) {
      const d = new PacketDecoder();
      const got = chunk(stream, size).flatMap((c) => d.push(c));
      expect(got, `chunk ${size}`).toEqual([a, b]);
    }
  });

  it('resyncs after garbage and drops packets with a bad CRC or end byte', () => {
    const good = encodePacket(Uint8Array.of(9, 9, 9));
    const badCrc = encodePacket(Uint8Array.of(1, 2, 3));
    badCrc[badCrc.length - 2] = badCrc[badCrc.length - 2]! ^ 0xff;
    const badEnd = encodePacket(Uint8Array.of(5));
    badEnd[badEnd.length - 1] = 0;
    const d = new PacketDecoder();
    const got = d.push(new Uint8Array([0xff, 0x00, 0x13, ...badCrc, ...badEnd, ...good]));
    expect(got).toEqual([Uint8Array.of(9, 9, 9)]);
    expect(d.droppedBytes).toBeGreaterThan(0);
  });

  it('waits for the rest of a packet instead of failing', () => {
    const d = new PacketDecoder();
    const p = encodePacket(Uint8Array.of(1, 2, 3, 4));
    expect(d.push(p.subarray(0, 3))).toEqual([]);
    expect(d.push(p.subarray(3))).toEqual([Uint8Array.of(1, 2, 3, 4)]);
  });
});

describe('number encodings (bldc buffer.c / VESC Tool VByteArray)', () => {
  it('float32_auto round-trips representative values bit-exactly', () => {
    for (const v of [0, 1, -1, 0.24, 142.5, -95, 1.5e6, 0.000289818, 0.0297542, 550000, 3.4e38, -1e-30]) {
      const bits = float32AutoEncode(v);
      expect(float32AutoEncode(float32AutoDecode(bits))).toBe(bits);
      expect(float32AutoDecode(bits)).toBeCloseTo(Math.fround(v), 6);
    }
    expect(float32AutoDecode(float32AutoEncode(0.5))).toBe(0.5);
    expect(float32AutoEncode(1e-40)).toBe(0); // subnormals flushed to 0
  });

  it('float32_auto matches known encodings', () => {
    // 1.0 = 0.5 * 2^1 -> e = 1 + 126 = 127, sig 0
    expect(float32AutoEncode(1)).toBe(127 << 23);
    expect(float32AutoEncode(-1)).toBe(((127 << 23) | 0x80000000) >>> 0);
  });

  it('scaled float16/float32 round half away from zero, like VESC Tool', () => {
    const w = new ByteWriter().f16(59.4, 10).f16(-0.25, 10).f32(0.9, 10000);
    const r = new ByteReader(w.toBytes());
    expect(r.i16()).toBe(594);
    expect(r.i16()).toBe(-3);
    expect(r.i32()).toBe(9000);
  });

  it('reads signed and unsigned integers big-endian', () => {
    const r = new ByteReader(Uint8Array.of(0xff, 0xfe, 0x80, 0x00, 0x00, 0x01, 0xff, 0xff, 0xff, 0xff));
    expect(r.i16()).toBe(-2);
    expect(r.u32()).toBe(0x80000001);
    expect(r.i32()).toBe(-1);
    expect(() => r.u8()).toThrow(RangeError);
  });

  it('strings are null terminated', () => {
    const b = new ByteWriter().str('ADV200').u8(7).toBytes();
    const r = new ByteReader(b);
    expect(r.str()).toBe('ADV200');
    expect(r.u8()).toBe(7);
  });
});
