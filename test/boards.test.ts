import { describe, expect, it } from 'vitest';
import {
  BOARD_PRESETS,
  identifyRefloatVariant,
  loadXmlConfigs,
  presetProfile,
  REFLOAT_VARIANTS,
  runAudit,
  toNumeric,
  withValues,
  parseConfigXml,
  serializeConfigXml,
  type Profile,
  buildProfile,
  STOCK_TIRES,
  MM_PER_INCH,
} from '../src/core/index.js';
import { adv1AppXml, adv2RefloatXml, motorXml, refloatXml } from './helpers.js';

const atomCfg = toNumeric(loadXmlConfigs({ mcconf: motorXml, refloat: refloatXml }));
const adv2Rf = toNumeric(loadXmlConfigs({ refloat: adv2RefloatXml }));
const adv1App = toNumeric(loadXmlConfigs({ appconf: adv1AppXml }));

const find = (r: ReturnType<typeof runAudit>, id: string) => r.findings.find((f) => f.rule.id === id)!;
/** Expected value a rule computes for a profile (using the Atom MCCONF only as a carrier). */
const expectedFor = (profile: Profile, id: string) => find(runAudit({ ...atomCfg, profile }), id).expected;

describe('board presets (Float Hub tables + Floatwheel product pages)', () => {
  it('ADV2 April 25+ (270 A): 20S2P Samsung 50S, CannonCore V3 180 A', () => {
    const p = BOARD_PRESETS.adv2;
    expect(expectedFor(p, 'A.l_in_current_max')).toBe(70);
    expect(expectedFor(p, 'A.l_in_current_min')).toBe(-45);
    expect(expectedFor(p, 'A.l_current_max')).toBe(180);
    expect(expectedFor(p, 'A.l_current_min')).toBe(-180);
    expect(expectedFor(p, 'A.l_abs_current_max')).toBe(270);
    expect(expectedFor(p, 'A.foc_fw_current_max')).toBe(40);
    expect(expectedFor(p, 'A.l_battery_cut_start')).toBeCloseTo(54, 9);
    expect(expectedFor(p, 'A.l_battery_cut_end')).toBeCloseTo(50, 9);
    expect(p.board.tireDiameterMm).toBe(290);
    expect(expectedFor(p, 'A.si_battery_ah')).toBe(10);
  });

  it('ADV2 early batch (225 A): Float Hub scales motor current to rating / 1.5', () => {
    const p = BOARD_PRESETS['adv2-early'];
    expect(expectedFor(p, 'A.l_abs_current_max')).toBe(225);
    expect(expectedFor(p, 'A.l_current_max')).toBe(150);
    expect(expectedFor(p, 'A.l_current_min')).toBe(-150);
  });

  it('ADV2 motor ranges are CannonCore V3, not BabyCore', () => {
    const r = runAudit({ ...atomCfg, profile: BOARD_PRESETS.adv2 });
    // The Atom's BabyCore detection is far outside CannonCore V3 ranges: proves ranges follow the board.
    expect(find(r, 'A.motor_r').status).toBe('fail');
    expect(find(r, 'A.motor_r').min).toBeCloseTo(0.055, 9);
    expect(find(r, 'A.motor_l').status).toBe('fail');
  });

  it('ADV2 expects a CAN BMS; the Atom does not; ADV1 is unknown', () => {
    expect(find(runAudit({ ...atomCfg, profile: BOARD_PRESETS.adv2 }), 'A.bms_type').status).toBe('ok');
    expect(find(runAudit({ ...atomCfg, profile: BOARD_PRESETS.atom }), 'A.bms_type').status).toBe('fail');
    expect(find(runAudit({ ...atomCfg, profile: BOARD_PRESETS.adv1 }), 'A.bms_type').status).toBe('not-applicable');
  });

  it("ADV1 cell capacity comes from Float Hub's cell table (LR2170LA / DG40, 4.0 Ah): 20S2P = 8 Ah", () => {
    expect(expectedFor(BOARD_PRESETS.adv1, 'A.si_battery_ah')).toBe(8);
  });

  it('rejects unknown boards', () => {
    expect(() => presetProfile('gt' as never)).toThrow(/Unknown board/);
  });
});

describe('Refloat builds', () => {
  it('identifies the Atom export as Refloat 1.3 and the ADV2 file as Dado\'s 1.1.1-adv2 build', () => {
    expect(identifyRefloatVariant(Object.keys(atomCfg.refloat!))?.id).toBe('refloat-1.3');
    expect(identifyRefloatVariant(Object.keys(adv2Rf.refloat!))?.id).toBe('dado-1.1.1-adv2');
    expect(identifyRefloatVariant(['kp', 'ki'])).toBeNull();
    const mode = (id: string) => REFLOAT_VARIANTS.find((v) => v.id === id)?.voltageMode;
    expect([mode('refloat-1.3'), mode('dado-1.1.1-adv2')]).toEqual(['perCellBelow10', 'total']);
  });

  it("Dado's ADV2 defaults pass every Refloat check on an ADV2", () => {
    const r = runAudit({ ...adv2Rf, profile: BOARD_PRESETS.adv2 });
    for (const id of ['R.tiltback_hv', 'R.tiltback_lv', 'R.voltage_units', 'R.hertz', 'I.fault_pitch', 'I.fault_roll']) {
      expect(find(r, id).status, id).toBe('ok');
    }
    expect(find(r, 'R.tiltback_hv').compared?.current).toBeCloseTo(4.25, 9);
    expect(r.fixes).toEqual([]);
  });

  it('the same ADV2 file on an Atom profile is caught (wrong loop rate for the Atom IMU)', () => {
    const r = runAudit({ ...adv2Rf, profile: BOARD_PRESETS.atom });
    expect(find(r, 'R.hertz').status).toBe('fail');
  });

  it('a per-cell value in the pack-volts ADV2 build is an error, and the fix is written in pack volts', () => {
    const bad = parseConfigXml(adv2RefloatXml);
    const rf = toNumeric({ mcconf: null, appconf: null, refloat: withValues(bad, { tiltback_hv: 4.3 }) }).refloat;
    const r = runAudit({ mcconf: null, refloat: rf, profile: BOARD_PRESETS.adv2 });
    expect(find(r, 'R.voltage_units').status).toBe('fail');
    expect(find(r, 'R.voltage_units').rule.severity).toBe('error');
    const fix = r.fixes.find((f) => f.field === 'tiltback_hv')!;
    expect(fix.to).toBe(86); // 4.3 V/cell x 20S, in pack volts as this build reads it
  });

  it('Refloat 1.3 accepts either unit and the fix keeps whichever unit the board uses', () => {
    const mc = { ...atomCfg.mcconf! };
    const asTotal = { ...atomCfg.refloat!, tiltback_hv: 92, tiltback_lv: 66 }; // 4.18 V/cell HV: too low
    const r = runAudit({ mcconf: mc, refloat: asTotal, profile: BOARD_PRESETS.atom });
    expect(find(r, 'R.voltage_units').status).toBe('ok');
    expect(r.fixes.find((f) => f.field === 'tiltback_hv')!.to).toBeCloseTo(94.6, 9);
    expect(find(r, 'R.tiltback_lv').status).toBe('ok');
  });

  it('never proposes a Refloat write when the build is unknown', () => {
    const r = runAudit({ ...atomCfg, refloatVariant: null, refloat: { ...atomCfg.refloat!, tiltback_hv: 4.0 }, profile: BOARD_PRESETS.atom });
    expect(r.fixes.filter((f) => f.target === 'refloat')).toEqual([]);
    expect(find(r, 'R.tiltback_hv').status).toBe('missing');
  });
});

describe('board-specific calibration values', () => {
  it('the Atom fixture: hall table valid, current offsets in range, all listed as board-specific', () => {
    const r = runAudit({ ...atomCfg, profile: BOARD_PRESETS.atom });
    expect(find(r, 'F.hall_table').status).toBe('ok');
    for (const i of [0, 1, 2]) expect(find(r, `F.offset_current_${i}`).status).toBe('ok');
    const fields = r.boardUnique.map((b) => b.field);
    for (const f of ['foc_motor_r', 'foc_motor_l', 'foc_motor_flux_linkage', 'foc_observer_gain', 'foc_hall_table__1', 'foc_offsets_current__0', 'm_invert_direction']) {
      expect(fields, f).toContain(f);
    }
  });

  it('a bad hall table asks for hall detection; sensorless mode skips the check', () => {
    const mc = { ...atomCfg.mcconf!, foc_hall_table__3: 255 };
    const r = runAudit({ mcconf: mc, profile: BOARD_PRESETS.atom });
    expect(find(r, 'F.hall_table').status).toBe('fail');
    expect(find(r, 'F.hall_table').rule.procedure).toBe('motorWizard');
    const sensorless = runAudit({ mcconf: { ...mc, foc_sensor_mode: 0 }, profile: BOARD_PRESETS.atom });
    expect(find(sensorless, 'F.hall_table').status).toBe('not-applicable');
  });

  it('a current offset beyond the firmware fault limit asks for offset calibration', () => {
    const r = runAudit({ mcconf: { ...atomCfg.mcconf!, foc_offsets_current__1: 2048 + 700 }, profile: BOARD_PRESETS.atom });
    expect(find(r, 'F.offset_current_1').status).toBe('fail');
    expect(find(r, 'F.offset_current_1').rule.procedure).toBe('offsets');
  });

  it('out-of-range motor detection asks for the FOC setup wizard and is never fixed', () => {
    const r = runAudit({ mcconf: { ...atomCfg.mcconf!, foc_motor_r: 0.2 }, profile: BOARD_PRESETS.atom });
    const f = find(r, 'A.motor_r');
    expect(f.status).toBe('fail');
    expect(f.fix).toBeUndefined();
    expect(f.rule.procedure).toBe('motorWizard');
  });
});

describe("app config / IMU (Dado's ADV1 file)", () => {
  it('is calibrated and plausible on an ADV1, and its IMU values are flagged as board-specific', () => {
    const r = runAudit({ ...adv1App, profile: BOARD_PRESETS.adv1 });
    for (const id of ['I.imu_sample_rate', 'I.imu_gyro_calibrated', 'I.imu_gyro_offset_0', 'I.imu_accel_offset_2']) {
      expect(find(r, id).status, id).toBe('ok');
    }
    const unique = r.boardUnique.map((b) => b.field);
    expect(unique).toEqual(expect.arrayContaining(['imu_conf.rot_roll', 'imu_conf.rot_pitch', 'imu_conf.gyro_offsets__0', 'controller_id']));
    expect(r.fixes).toEqual([]);
  });

  it('on an ADV2 the 800 Hz sample rate is wrong (ADV2 IMU runs at 832 Hz)', () => {
    const r = runAudit({ ...adv1App, profile: BOARD_PRESETS.adv2 });
    expect(find(r, 'I.imu_sample_rate').status).toBe('fail');
  });

  it('never-calibrated or implausible IMU offsets ask for the IMU Wizard', () => {
    const zero = { ...adv1App.appconf!, 'imu_conf.gyro_offsets__0': 0, 'imu_conf.gyro_offsets__1': 0, 'imu_conf.gyro_offsets__2': 0 };
    expect(find(runAudit({ mcconf: null, appconf: zero, profile: BOARD_PRESETS.adv1 }), 'I.imu_gyro_calibrated').status).toBe('fail');
    const wild = { ...adv1App.appconf!, 'imu_conf.accel_offsets__1': 0.4 };
    const f = find(runAudit({ mcconf: null, appconf: wild, profile: BOARD_PRESETS.adv1 }), 'I.imu_accel_offset_1');
    expect(f.status).toBe('fail');
    expect(f.rule.procedure).toBe('imuWizard');
  });

  it('app config is never writable', () => {
    const r = runAudit({ ...adv1App, profile: BOARD_PRESETS.adv2 });
    expect([...r.fixes, ...r.optionalFixes].filter((f) => (f.target as string) === 'appconf')).toEqual([]);
  });
});

describe('fixtures stay byte-identical when untouched', () => {
  it('ADV2 Refloat file', () => {
    expect(serializeConfigXml(parseConfigXml(adv2RefloatXml))).toBe(adv2RefloatXml);
  });
});

describe('wheel size (checked against the tire the rider enters)', () => {
  const wheel = (tireMm?: number) => find(runAudit({ ...atomCfg, profile: buildProfile('atom', tireMm ? { tireDiameterMm: tireMm } : {}) }), 'A.si_wheel_diameter');

  it('uses Floatwheel’s production tire for the Atom (10×6-5), not Float Hub’s beta-board 240 mm', () => {
    expect(STOCK_TIRES.atom!.mm).toBe(254);
    expect(BOARD_PRESETS.atom.board.tireDiameterMm).toBe(254);
  });

  it('is not checked until the rider enters a tire size', () => {
    expect(wheel().status).toBe('not-applicable');
    expect(wheel().fix).toBeUndefined();
  });

  it('passes when the setting matches the tire (the fixture is 0.254 m, a 10-inch tire)', () => {
    expect(wheel(10 * MM_PER_INCH).status).toBe('ok');
    // Within a quarter inch: a measured rolling diameter is fine.
    expect(wheel(258).status).toBe('ok');
  });

  it('suggests the tire’s size when the setting is for a different tire', () => {
    const f = wheel(11 * MM_PER_INCH);
    expect(f.status).toBe('fail');
    expect(f.fix!.to).toBeCloseTo(0.2794, 6);
    expect(f.rule.severity).toBe('info');
  });
});
