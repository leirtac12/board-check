/**
 * Builds a simulated board from VESC Tool XML exports. Used by the tests and
 * by the app's "Try with a demo board" mode (which uses the Atom fixtures).
 */
import { CFG, mcconfDefsFor, appconfDefsFor, parseParamsXml, type ConfigDefs } from '../config/defs.js';
import type { ConfigValue } from '../config/codec.js';
import { getText, parseConfigXml } from '../xml.js';
import { MockBoard, qCompressWith, type MockBoardOptions } from './mock.js';

export type Deflate = (data: Uint8Array) => Promise<Uint8Array>;

/** Pull every serialized field of `defs` out of an exported XML. */
export function valuesFromExport(defs: ConfigDefs, exportXml: string): Record<string, ConfigValue> {
  const cfg = parseConfigXml(exportXml);
  const out: Record<string, ConfigValue> = {};
  for (const name of defs.serOrder) {
    const t = getText(cfg, name);
    if (t === undefined) throw new Error(`Export has no ${name}`);
    out[name] = defs.params[name]!.type === CFG.QSTRING ? t : Number(t);
  }
  return out;
}

export interface DemoSources {
  motorXml: string;
  refloatXml?: string;
  /** Refloat params XML (the package's settings definition). */
  refloatParamsXml?: string;
  appXml?: string;
  fw?: MockBoardOptions['fw'];
}

export async function buildMockBoard(src: DemoSources, deflate: Deflate, extra: Partial<MockBoardOptions> = {}): Promise<MockBoard> {
  const fw = src.fw ?? { major: 7, minor: 0, hwName: 'ADV200' };
  const mcDefs = mcconfDefsFor(fw.major, fw.minor);
  if (!mcDefs) throw new Error('no defs');
  const opts: MockBoardOptions = {
    fw,
    hwVinMax: 95,
    mcconf: { defs: mcDefs, values: valuesFromExport(mcDefs, src.motorXml) },
    ...extra,
  };
  const appDefs = appconfDefsFor(fw.major, fw.minor)!;
  if (src.appXml) {
    opts.appconf = { defs: appDefs, values: valuesFromExport(appDefs, src.appXml) };
  } else {
    // Firmware defaults, with a plausible IMU calibration so the demo looks like a real board.
    const values: Record<string, ConfigValue> = {};
    for (const n of appDefs.serOrder) values[n] = appDefs.params[n]!.def ?? 0;
    Object.assign(values, {
      'imu_conf.sample_rate_hz': 800,
      'imu_conf.gyro_offsets__0': 0.31, 'imu_conf.gyro_offsets__1': -0.12, 'imu_conf.gyro_offsets__2': 0.07,
      'imu_conf.accel_offsets__0': 0.012, 'imu_conf.accel_offsets__1': -0.006, 'imu_conf.accel_offsets__2': 0.021,
    });
    opts.appconf = { defs: appDefs, values };
  }
  if (src.refloatXml && src.refloatParamsXml) {
    const defs = parseParamsXml(src.refloatParamsXml, 'refloat-demo', 'demo');
    const raw = new TextEncoder().encode(src.refloatParamsXml);
    opts.refloat = {
      defs,
      values: valuesFromExport(defs, src.refloatXml),
      xmlCompressed: qCompressWith(await deflate(raw), raw.length),
    };
  }
  return new MockBoard(opts);
}
