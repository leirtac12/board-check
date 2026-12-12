/**
 * Binary config codec, a port of VESC Tool's ConfigParams::serialize /
 * deSerialize (getParamSerial / setParamSerial):
 *   [signature u32] then each field of serOrder, encoded by type and vTx.
 */
import { ByteReader, ByteWriter, bytesEqual } from '../protocol/buffer.js';
import { CFG, TX, type ConfigDefs, type ParamDef } from './defs.js';

export type ConfigValue = number | string;

export interface FieldSpan {
  name: string;
  offset: number;
  size: number;
}

export interface DecodedConfig {
  defs: ConfigDefs;
  signature: number;
  values: Record<string, ConfigValue>;
  raw: Uint8Array;
  spans: FieldSpan[];
}

export class SignatureMismatchError extends Error {
  constructor(public got: number, public expected: number, defsId: string) {
    super(`Config signature ${got} does not match ${defsId} (${expected}). Unknown or different firmware/package build.`);
  }
}

function readParam(r: ByteReader, p: ParamDef, name: string): ConfigValue {
  switch (p.type) {
    case CFG.DOUBLE:
      if (p.vTx === TX.DOUBLE16) return r.f16(p.scale ?? 1);
      if (p.vTx === TX.DOUBLE32) return r.f32(p.scale ?? 1);
      if (p.vTx === TX.DOUBLE32_AUTO) return r.f32auto();
      break;
    case CFG.INT:
    case CFG.BITFIELD:
      if (p.vTx === TX.UINT8 || p.type === CFG.BITFIELD) return r.u8();
      if (p.vTx === TX.INT8) return r.i8();
      if (p.vTx === TX.UINT16) return r.u16();
      if (p.vTx === TX.INT16) return r.i16();
      if (p.vTx === TX.UINT32) return r.u32();
      if (p.vTx === TX.INT32) return r.i32();
      break;
    case CFG.QSTRING:
      return r.str();
    case CFG.ENUM:
    case CFG.BOOL:
      return r.i8();
  }
  throw new Error(`${name}: unsupported type ${p.type}/vTx ${p.vTx}`);
}

function writeParam(w: ByteWriter, p: ParamDef, name: string, v: ConfigValue): void {
  if (p.type === CFG.QSTRING) {
    if (typeof v !== 'string') throw new Error(`${name}: expected text`);
    w.str(v);
    return;
  }
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`${name}: expected a number, got ${String(v)}`);
  switch (p.type) {
    case CFG.DOUBLE:
      if (p.vTx === TX.DOUBLE16) { w.f16(v, p.scale ?? 1); return; }
      if (p.vTx === TX.DOUBLE32) { w.f32(v, p.scale ?? 1); return; }
      if (p.vTx === TX.DOUBLE32_AUTO) { w.f32auto(v); return; }
      break;
    case CFG.INT:
      if (p.vTx === TX.UINT8 || p.vTx === TX.INT8) { w.u8(v); return; }
      if (p.vTx === TX.UINT16 || p.vTx === TX.INT16) { w.u16(v); return; }
      if (p.vTx === TX.UINT32 || p.vTx === TX.INT32) { w.u32(v >>> 0); return; }
      break;
    case CFG.ENUM:
    case CFG.BOOL:
    case CFG.BITFIELD:
      w.i8(v);
      return;
  }
  throw new Error(`${name}: unsupported type ${p.type}/vTx ${p.vTx}`);
}

/** Decode a full config payload (signature first). Throws on signature or length mismatch. */
export function deserializeConfig(defs: ConfigDefs, raw: Uint8Array): DecodedConfig {
  const r = new ByteReader(raw);
  const signature = r.u32();
  if (signature !== defs.signature) throw new SignatureMismatchError(signature, defs.signature, defs.id);
  const values: Record<string, ConfigValue> = {};
  const spans: FieldSpan[] = [];
  for (const name of defs.serOrder) {
    const p = defs.params[name];
    if (!p) throw new Error(`No definition for ${name}`);
    const offset = r.pos;
    values[name] = readParam(r, p, name);
    spans.push({ name, offset, size: r.pos - offset });
  }
  if (r.remaining !== 0) throw new Error(`Config is ${raw.length} bytes but ${defs.id} only describes ${r.pos}`);
  return { defs, signature, values, raw, spans };
}

export function serializeConfig(defs: ConfigDefs, values: Record<string, ConfigValue>): Uint8Array {
  const w = new ByteWriter();
  w.u32(defs.signature);
  for (const name of defs.serOrder) {
    const p = defs.params[name]!;
    if (!(name in values)) throw new Error(`Missing value for ${name}`);
    writeParam(w, p, name, values[name]!);
  }
  return w.toBytes();
}

/** serialize(parse(raw)) must reproduce raw exactly, or we refuse to write. */
export function roundTripOk(defs: ConfigDefs, raw: Uint8Array): boolean {
  try {
    return bytesEqual(serializeConfig(defs, deserializeConfig(defs, raw).values), raw);
  } catch {
    return false;
  }
}

/** The value the board will actually store for `v` (after the encoding's rounding). */
export function quantize(p: ParamDef, v: number): number {
  const w = new ByteWriter();
  writeParam(w, p, 'value', v);
  return readParam(new ByteReader(w.toBytes()), p, 'value') as number;
}

/** Byte offsets that differ between two payloads of equal length. */
export function changedFields(a: DecodedConfig, b: Uint8Array): string[] {
  if (a.raw.length !== b.length) throw new Error('payload length changed');
  return a.spans.filter((s) => !bytesEqual(a.raw.subarray(s.offset, s.offset + s.size), b.subarray(s.offset, s.offset + s.size))).map((s) => s.name);
}

/** Numbers only, for the rule engine. */
export function numericValues(c: DecodedConfig): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(c.values)) if (typeof v === 'number') out[k] = v;
  return out;
}

/** Display string for a value: enum name if any, else a VESC-Tool-like number. */
export function describeValue(p: ParamDef | undefined, v: ConfigValue): string {
  if (typeof v === 'string') return v;
  if (p?.enumNames && p.type === CFG.ENUM && p.enumNames[v]) return p.enumNames[v]!;
  if (p?.type === CFG.BOOL) return v ? 'On' : 'Off';
  return String(Number(v.toPrecision(6)));
}
