/**
 * VESC commands used by the tool. Layouts verified against bldc
 * comm/commands.c (release_6_05 .. release_7_00), conf_custom.c and
 * Refloat src/main.c. See docs/RESEARCH.md.
 */
import { ByteReader, ByteWriter, toHex } from '../protocol/buffer.js';
import { COMM, REFLOAT } from '../protocol/commands.js';
import type { VescClient } from './client.js';

export interface FwVersion {
  major: number;
  minor: number;
  hwName: string;
  uuid: string;
  pairingDone: boolean;
  testVersion: number;
  hwType: number;
  customConfigCount: number;
}

/** The Bluetooth module the app talks through, when it is not the motor controller itself. */
export interface BridgeInfo {
  hwName: string;
  firmware: string;
  /** CAN id of the motor controller every request is forwarded to. */
  canId: number;
  /** Everything that answered the CAN ping. */
  canIds: number[];
}

export interface LiveValues {
  tempFet: number;
  tempMotor: number;
  currentMotor: number;
  currentIn: number;
  duty: number;
  erpm: number;
  vIn: number;
  fault: number;
}

export interface RefloatInfo {
  major: number;
  minor: number;
  patch?: number;
  suffix?: string;
  name?: string;
}

export interface RefloatRt {
  /** state_compat(): 0 startup, 1-5 running, 6-13 ready/stopped reasons, 14 charging, 15 disabled. */
  state: number;
  sat: number;
  /** footpad_sensor_state_to_switch_compat(): 0 none, 1/2 one side, 3 both. */
  footpad: number;
  handtest: boolean;
  pitch: number;
  roll: number;
}

/** Decompress Qt's qCompress format: 4-byte big-endian length + zlib stream. */
export type Inflate = (zlibStream: Uint8Array) => Promise<Uint8Array>;

export async function qUncompress(data: Uint8Array, inflate: Inflate): Promise<Uint8Array> {
  if (data.length < 4) throw new Error('compressed data too short');
  const expected = ((data[0]! << 24) | (data[1]! << 16) | (data[2]! << 8) | data[3]!) >>> 0;
  const out = await inflate(data.subarray(4));
  if (out.length !== expected) throw new Error(`decompressed ${out.length} bytes, expected ${expected}`);
  return out;
}

type RequestOpts = Parameters<VescClient['request']>[1];

export class Vesc {
  /**
   * When set, every request is wrapped in COMM_FORWARD_CAN ([34][id][payload])
   * and goes to this CAN id. Needed when Bluetooth is a separate VESC Express
   * module (as on the ADV2) and the motor controller sits behind it on the CAN
   * bus. The module sends the controller's reply back unwrapped
   * (vesc_express main/commands.c, COMM_FORWARD_CAN / send_func_can_fwd).
   */
  canId: number | null = null;
  /** Set together with canId: the Bluetooth module in between. */
  bridge: BridgeInfo | null = null;

  constructor(readonly client: VescClient) {}

  private req(payload: Uint8Array, opts: RequestOpts, canId: number | null = this.canId) {
    if (canId === null) return this.client.request(payload, opts);
    const fwd = new Uint8Array(payload.length + 2);
    fwd[0] = COMM.FORWARD_CAN;
    fwd[1] = canId;
    fwd.set(payload, 2);
    return this.client.request(fwd, opts);
  }

  /**
   * Ask the Bluetooth module which devices are on its CAN bus (never forwarded).
   * The module pings ids 0-254 with a 10 ms wait each, so this takes up to ~3 s.
   */
  async pingCan(): Promise<number[]> {
    const p = await this.client.request(Uint8Array.of(COMM.PING_CAN), { replyCmd: COMM.PING_CAN, timeoutMs: 8000, retries: 1 });
    return [...p.subarray(1)];
  }

  async fwVersion(canId: number | null = this.canId, opts: Partial<RequestOpts> = {}): Promise<FwVersion> {
    const p = await this.req(Uint8Array.of(COMM.FW_VERSION), { replyCmd: COMM.FW_VERSION, retries: 3, ...opts }, canId);
    const r = new ByteReader(p, 1);
    const major = r.u8();
    const minor = r.u8();
    const hwName = r.str();
    const uuid = toHex(r.bytes(12));
    const pairingDone = r.u8() !== 0;
    const testVersion = r.u8();
    const hwType = r.remaining ? r.u8() : 0;
    const customConfigCount = r.remaining ? r.u8() : 0;
    return { major, minor, hwName, uuid, pairingDone, testVersion, hwType, customConfigCount };
  }

  async values(): Promise<LiveValues> {
    const p = await this.req(Uint8Array.of(COMM.GET_VALUES), { replyCmd: COMM.GET_VALUES, retries: 2 });
    const r = new ByteReader(p, 1);
    const tempFet = r.f16(10);
    const tempMotor = r.f16(10);
    const currentMotor = r.f32(100);
    const currentIn = r.f32(100);
    r.f32(100); // id
    r.f32(100); // iq
    const duty = r.f16(1000);
    const erpm = r.f32(1);
    const vIn = r.f16(10);
    r.f32(1e4); r.f32(1e4); r.f32(1e4); r.f32(1e4); // Ah, Ah charged, Wh, Wh charged
    r.i32(); r.i32(); // tachometer, tachometer abs
    const fault = r.u8();
    return { tempFet, tempMotor, currentMotor, currentIn, duty, erpm, vIn, fault };
  }

  async getMcconf(): Promise<Uint8Array> {
    const p = await this.req(Uint8Array.of(COMM.GET_MCCONF), { replyCmd: COMM.GET_MCCONF, retries: 3, timeoutMs: 3000 });
    return p.slice(1);
  }

  /** Write the motor config. The firmware stores it to flash and replies with the bare command id. */
  async setMcconf(raw: Uint8Array): Promise<void> {
    const payload = new ByteWriter().u8(COMM.SET_MCCONF).bytes(raw).toBytes();
    await this.req(payload, { replyCmd: COMM.SET_MCCONF, timeoutMs: 6000 });
  }

  async getAppconf(): Promise<Uint8Array> {
    const p = await this.req(Uint8Array.of(COMM.GET_APPCONF), { replyCmd: COMM.GET_APPCONF, retries: 1, timeoutMs: 2500 });
    return p.slice(1);
  }

  /** Download the compressed params XML of custom config `ind` (Refloat = 0), 400 bytes at a time like VESC Tool. */
  async getCustomConfigXmlCompressed(ind = 0, onProgress?: (done: number, total: number) => void): Promise<Uint8Array> {
    const chunkReq = (len: number, ofs: number) =>
      this.req(new ByteWriter().u8(COMM.GET_CUSTOM_CONFIG_XML).u8(ind).i32(len).i32(ofs).toBytes(), {
        replyCmd: COMM.GET_CUSTOM_CONFIG_XML,
        extra: (p) => p[1] === ind && new ByteReader(p, 6).i32() === ofs,
        retries: 4,
        timeoutMs: 1500,
      });
    const parse = (p: Uint8Array) => {
      const r = new ByteReader(p, 2);
      const total = r.i32();
      r.i32();
      return { total, data: r.rest() };
    };
    const first = parse(await chunkReq(10, 0));
    const total = first.total;
    if (total <= 0 || total > 4_000_000) throw new Error(`implausible custom config size ${total}`);
    const out = new Uint8Array(total);
    out.set(first.data.subarray(0, Math.min(first.data.length, total)), 0);
    let have = first.data.length;
    onProgress?.(have, total);
    while (have < total) {
      const len = Math.min(400, total - have);
      const { data } = parse(await chunkReq(len, have));
      if (data.length === 0) throw new Error('empty chunk while reading custom config');
      out.set(data.subarray(0, Math.min(data.length, total - have)), have);
      have += data.length;
      onProgress?.(have, total);
    }
    return out;
  }

  async getCustomConfig(ind = 0): Promise<Uint8Array> {
    const p = await this.req(Uint8Array.of(COMM.GET_CUSTOM_CONFIG, ind), {
      replyCmd: COMM.GET_CUSTOM_CONFIG,
      extra: (p) => p[1] === ind,
      retries: 3,
      timeoutMs: 3000,
    });
    return p.slice(2);
  }

  /** The firmware always acknowledges this, even if the package rejected the data: verify by reading back. */
  async setCustomConfig(raw: Uint8Array, ind = 0): Promise<void> {
    const payload = new ByteWriter().u8(COMM.SET_CUSTOM_CONFIG).u8(ind).bytes(raw).toBytes();
    await this.req(payload, { replyCmd: COMM.SET_CUSTOM_CONFIG, timeoutMs: 6000 });
  }

  private refloat(cmd: number, args: number[] = [], timeoutMs = 1500) {
    return this.req(Uint8Array.of(COMM.CUSTOM_APP_DATA, REFLOAT.PACKAGE_ID, cmd, ...args), {
      replyCmd: COMM.CUSTOM_APP_DATA,
      extra: (p) => p[1] === REFLOAT.PACKAGE_ID && p[2] === cmd,
      retries: 2,
      timeoutMs,
    });
  }

  async refloatInfo(): Promise<RefloatInfo> {
    const p = await this.refloat(REFLOAT.INFO, [2, 0]);
    const r = new ByteReader(p, 3);
    const v = r.u8();
    if (v === 2 && p.length >= 3 + 2 + 20 + 3) {
      r.u8(); // flags
      const name = new TextDecoder().decode(r.bytes(20)).replace(/\0.*$/, '');
      const major = r.u8();
      const minor = r.u8();
      const patch = r.u8();
      const suffix = r.remaining >= 20 ? new TextDecoder().decode(r.bytes(20)).replace(/\0.*$/, '') : '';
      return { name, major, minor, patch, suffix };
    }
    // Version 1 reply: MAJOR*10+MINOR
    return { major: Math.floor(v / 10), minor: v % 10 };
  }

  async refloatRt(): Promise<RefloatRt> {
    const p = await this.refloat(REFLOAT.GET_RTDATA);
    const r = new ByteReader(p, 3);
    r.f32auto(); // balance current
    const pitch = r.f32auto();
    const roll = r.f32auto();
    const s = r.u8();
    const f = r.u8();
    return { state: s & 0xf, sat: s >> 4, footpad: f & 0x7, handtest: (f & 0x8) !== 0, pitch, roll };
  }
}
