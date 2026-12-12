/**
 * A simulated VESC + Refloat board that speaks the real protocol over a
 * Transport. Used by the tests and by the app's demo mode. It mimics the
 * firmware behaviours that matter for safety:
 *  - replies split into 20-byte "BLE notifications"
 *  - SET_MCCONF with a wrong signature: no reply, a COMM_PRINT warning
 *  - SET_MCCONF clamps l_max_vin to the hardware limit, l_erpm_start to 0..1,
 *    foc_sl_erpm_start to 0.9 x foc_sl_erpm, keeps offsets unless write-enabled
 *  - SET_CUSTOM_CONFIG always acknowledged; Refloat ignores it in hand-test
 *    mode and resets meta.is_default
 */
import { ByteReader, ByteWriter } from '../protocol/buffer.js';
import { COMM, REFLOAT } from '../protocol/commands.js';
import { chunk, encodePacket, PacketDecoder } from '../protocol/packet.js';
import { deserializeConfig, serializeConfig, SignatureMismatchError, type ConfigValue } from '../config/codec.js';
import type { ConfigDefs } from '../config/defs.js';
import type { Transport } from './client.js';
import type { LiveValues } from './vesc.js';

export interface MockBoardOptions {
  fw: { major: number; minor: number; hwName: string; uuid?: string };
  mcconf: { defs: ConfigDefs; values: Record<string, ConfigValue> };
  appconf?: { defs: ConfigDefs; values: Record<string, ConfigValue> };
  refloat?: {
    defs: ConfigDefs;
    values: Record<string, ConfigValue>;
    /** qCompress()ed params XML, as stored in the package. */
    xmlCompressed: Uint8Array;
    version?: [number, number, number];
  };
  hwVinMax?: number;
  live?: Partial<LiveValues>;
  refloatState?: number;
  footpad?: number;
  handtest?: boolean;
  /** BLE notification size. */
  notifySize?: number;
  /** Simulated latency per reply, ms. */
  latencyMs?: number;
  /** Drop replies to these commands (simulate a lost packet). */
  dropReplies?: Set<number>;
  /** Interleave a COMM_PRINT before every reply (tests reassembly/filtering). */
  noisyPrints?: boolean;
  /**
   * Put a VESC Express Bluetooth module in front, like the ADV2: it answers
   * FW_VERSION itself (HW_TYPE_CUSTOM_MODULE), answers COMM_PING_CAN, and
   * forwards COMM_FORWARD_CAN to the controller at canId. Everything else
   * sent to it directly goes unanswered, as GET_MCCONF does on a real one.
   */
  bridge?: { hwName: string; canId: number; others?: { canId: number; hwType: number; hwName: string }[] };
}

export class MockBoard implements Transport {
  readonly label = 'Demo board (simulated)';
  private decoder = new PacketDecoder();
  private rx: ((b: Uint8Array) => void) | null = null;
  private onDisc: (() => void) | null = null;
  private closed = false;
  mc: Record<string, ConfigValue>;
  rf: Record<string, ConfigValue> | null;
  live: LiveValues;
  refloatState: number;
  footpad: number;
  handtest: boolean;
  /** Every command id received, for assertions. */
  readonly received: number[] = [];
  writes = { mcconf: 0, refloat: 0 };

  constructor(readonly opts: MockBoardOptions) {
    this.mc = { ...opts.mcconf.values };
    this.rf = opts.refloat ? { ...opts.refloat.values } : null;
    this.live = {
      tempFet: 28.4, tempMotor: 26.1, currentMotor: 0, currentIn: 0, duty: 0, erpm: 0, vIn: 84.7, fault: 0, ...opts.live,
    };
    this.refloatState = opts.refloatState ?? 11;
    this.footpad = opts.footpad ?? 0;
    this.handtest = opts.handtest ?? false;
  }

  onReceive(cb: (b: Uint8Array) => void) { this.rx = cb; }
  onDisconnect(cb: () => void) { this.onDisc = cb; }
  async close() { this.closed = true; this.onDisc?.(); }
  /** Simulate the board dropping the connection. */
  disconnect() { this.close(); }

  async send(bytes: Uint8Array): Promise<void> {
    if (this.closed) throw new Error('closed');
    // Arrive at the board in 20-byte writes, like Web Bluetooth.
    for (const c of chunk(bytes, 20)) for (const p of this.decoder.push(c)) this.handle(p);
  }

  private replyFw(major: number, minor: number, hwName: string, uuid: string, hwType: number, customConfigs: number) {
    const w = new ByteWriter().u8(COMM.FW_VERSION).u8(major).u8(minor).str(hwName);
    for (let i = 0; i < 12; i++) w.u8(parseInt(uuid.slice(i * 2, i * 2 + 2), 16));
    w.u8(0).u8(0).u8(hwType).u8(customConfigs).u8(0).u8(0).u8(0);
    this.reply(w.toBytes());
  }

  private reply(payload: Uint8Array) {
    const cmd = payload[0]!;
    if (this.opts.dropReplies?.has(cmd)) return;
    const frames: Uint8Array[] = [];
    if (this.opts.noisyPrints) frames.push(encodePacket(new ByteWriter().u8(COMM.PRINT).str('noise').toBytes()));
    frames.push(encodePacket(payload));
    const all = new Uint8Array(frames.reduce((n, f) => n + f.length, 0));
    let o = 0;
    for (const f of frames) { all.set(f, o); o += f.length; }
    const parts = chunk(all, this.opts.notifySize ?? 20);
    const deliver = () => { if (!this.closed) for (const part of parts) this.rx?.(part.slice()); };
    setTimeout(deliver, this.opts.latencyMs ?? 0);
  }

  private print(text: string) {
    const p = encodePacket(new ByteWriter().u8(COMM.PRINT).str(text).toBytes());
    setTimeout(() => this.rx?.(p), 0);
  }

  /** Commands the Bluetooth module itself received (bridge mode). */
  readonly bridgeReceived: number[] = [];

  private handle(p: Uint8Array) {
    const b = this.opts.bridge;
    if (!b) return this.handleController(p);
    const cmd = p[0]!;
    this.bridgeReceived.push(cmd);
    if (cmd === COMM.FW_VERSION) return this.replyFw(6, 5, b.hwName, '84f703c0ffee000000000000', 2, 1);
    if (cmd === COMM.PING_CAN) return this.reply(Uint8Array.of(COMM.PING_CAN, ...[b.canId, ...(b.others ?? []).map((x) => x.canId)].sort((x, y) => x - y)));
    if (cmd !== COMM.FORWARD_CAN) return;
    const id = p[1]!;
    const inner = p.subarray(2);
    if (id === b.canId) return this.handleController(inner);
    const other = b.others?.find((x) => x.canId === id);
    if (other && inner[0] === COMM.FW_VERSION) this.replyFw(6, 5, other.hwName, '0000000000000000000000' + id.toString(16).padStart(2, '0'), other.hwType, 0);
  }

  private handleController(p: Uint8Array) {
    const cmd = p[0]!;
    this.received.push(cmd);
    const o = this.opts;
    switch (cmd) {
      case COMM.FW_VERSION:
        this.replyFw(o.fw.major, o.fw.minor, o.fw.hwName, o.fw.uuid ?? '3a0029000c51333233353436', 0, o.refloat ? 1 : 0);
        return;
      case COMM.GET_VALUES: {
        const l = this.live;
        const w = new ByteWriter().u8(COMM.GET_VALUES)
          .f16(l.tempFet, 10).f16(l.tempMotor, 10).f32(l.currentMotor, 100).f32(l.currentIn, 100)
          .f32(0, 100).f32(0, 100).f16(l.duty, 1000).f32(l.erpm, 1).f16(l.vIn, 10)
          .f32(0, 1e4).f32(0, 1e4).f32(0, 1e4).f32(0, 1e4).i32(0).i32(0).u8(l.fault);
        this.reply(w.toBytes());
        return;
      }
      case COMM.GET_MCCONF:
        this.reply(new ByteWriter().u8(cmd).bytes(serializeConfig(o.mcconf.defs, this.mc)).toBytes());
        return;
      case COMM.SET_MCCONF: {
        let next: Record<string, ConfigValue>;
        try {
          next = { ...deserializeConfig(o.mcconf.defs, p.subarray(1)).values };
        } catch (e) {
          if (e instanceof SignatureMismatchError) this.print('Warning: Could not set mcconf due to wrong signature');
          return;
        }
        const n = (k: string) => next[k] as number;
        if (o.hwVinMax !== undefined && n('l_max_vin') > o.hwVinMax) next.l_max_vin = o.hwVinMax;
        next.l_erpm_start = Math.min(1, Math.max(0, n('l_erpm_start')));
        if (Math.abs(n('foc_sl_erpm_start')) > n('foc_sl_erpm') * 0.9) next.foc_sl_erpm_start = n('foc_sl_erpm') * 0.9;
        if (!((n('foc_offsets_cal_mode') >> 1) & 1)) {
          for (const k of Object.keys(next)) if (k.startsWith('foc_offsets_')) next[k] = this.mc[k]!;
        }
        // Store through the codec so values carry the board's own rounding.
        this.mc = { ...deserializeConfig(o.mcconf.defs, serializeConfig(o.mcconf.defs, next)).values };
        this.writes.mcconf++;
        this.reply(Uint8Array.of(COMM.SET_MCCONF));
        return;
      }
      case COMM.GET_APPCONF:
        if (o.appconf) this.reply(new ByteWriter().u8(cmd).bytes(serializeConfig(o.appconf.defs, o.appconf.values)).toBytes());
        return;
      case COMM.GET_CUSTOM_CONFIG_XML: {
        if (!o.refloat) return;
        const r = new ByteReader(p, 1);
        const ind = r.u8();
        const len = r.i32();
        const ofs = r.i32();
        const xml = o.refloat.xmlCompressed;
        if (ind !== 0 || len + ofs > xml.length || len > 502) return;
        this.reply(new ByteWriter().u8(cmd).u8(0).i32(xml.length).i32(ofs).bytes(xml.subarray(ofs, ofs + len)).toBytes());
        return;
      }
      case COMM.GET_CUSTOM_CONFIG:
        if (o.refloat && p[1] === 0) {
          this.reply(new ByteWriter().u8(cmd).u8(0).bytes(serializeConfig(o.refloat.defs, this.rf!)).toBytes());
        }
        return;
      case COMM.SET_CUSTOM_CONFIG: {
        if (!o.refloat || p[1] !== 0) return;
        if (!this.handtest) {
          try {
            const next = { ...deserializeConfig(o.refloat.defs, p.subarray(2)).values };
            if ('meta.is_default' in next) next['meta.is_default'] = 0;
            this.rf = next;
            this.writes.refloat++;
          } catch {
            /* package rejects silently */
          }
        }
        this.reply(Uint8Array.of(COMM.SET_CUSTOM_CONFIG));
        return;
      }
      case COMM.CUSTOM_APP_DATA: {
        if (!o.refloat || p[1] !== REFLOAT.PACKAGE_ID) return;
        if (p[2] === REFLOAT.INFO) {
          const [a, b, c] = o.refloat.version ?? [1, 3, 1];
          const w = new ByteWriter().u8(cmd).u8(101).u8(0).u8(2).u8(0);
          const name = new TextEncoder().encode('Refloat');
          for (let i = 0; i < 20; i++) w.u8(name[i] ?? 0);
          w.u8(a).u8(b).u8(c);
          for (let i = 0; i < 20; i++) w.u8(0);
          w.u32(0).u32(10000).u32(0).u8(0);
          this.reply(w.toBytes());
        } else if (p[2] === REFLOAT.GET_RTDATA) {
          const w = new ByteWriter().u8(cmd).u8(101).u8(1).f32auto(0).f32auto(0.3).f32auto(-0.2)
            .u8(this.refloatState & 0xf).u8((this.footpad & 0x7) | (this.handtest ? 8 : 0))
            .f32auto(0.1).f32auto(0.1);
          this.reply(w.toBytes());
        }
        return;
      }
    }
  }
}

/** Qt qCompress format: 4-byte big-endian length + zlib stream. */
export function qCompressWith(zlibCompressed: Uint8Array, originalLength: number): Uint8Array {
  const out = new Uint8Array(4 + zlibCompressed.length);
  out[0] = (originalLength >>> 24) & 0xff;
  out[1] = (originalLength >>> 16) & 0xff;
  out[2] = (originalLength >>> 8) & 0xff;
  out[3] = originalLength & 0xff;
  out.set(zlibCompressed, 4);
  return out;
}
