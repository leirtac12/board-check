import { describe, expect, it } from 'vitest';
import { BOARD_PRESETS, loadXmlConfigs, runAudit, toNumeric } from '../src/core/index.js';
import { motorXml, refloatXml } from './helpers.js';

const base = toNumeric(loadXmlConfigs({ mcconf: motorXml, refloat: refloatXml }));
const audit = (mc: Record<string, number>, profile = BOARD_PRESETS.atom) =>
  runAudit({ mcconf: { ...base.mcconf!, ...mc }, refloat: base.refloat, profile });
const f = (r: ReturnType<typeof runAudit>, id: string) => r.findings.find((x) => x.rule.id === id)!;

describe('taste settings: anything inside the allowed range is the rider\'s choice', () => {
  it('field weakening current below the battery limit passes as a choice; above it is fixed to the limit', () => {
    const below = f(audit({ foc_fw_current_max: 15 }), 'A.foc_fw_current_max');
    expect(below).toMatchObject({ status: 'ok', choice: true });
    expect(below.fix).toBeUndefined();
    const at = f(audit({ foc_fw_current_max: 20 }), 'A.foc_fw_current_max');
    expect(at).toMatchObject({ status: 'ok', choice: false });
    const above = f(audit({ foc_fw_current_max: 30 }), 'A.foc_fw_current_max');
    expect(above.status).toBe('fail');
    expect(above.fix?.to).toBe(20);
  });

  it('field weakening start: 50-90% accepted, outside goes to the nearest edge', () => {
    expect(f(audit({ foc_fw_duty_start: 0.7 }), 'X.foc_fw_duty_start')).toMatchObject({ status: 'ok', choice: true });
    expect(f(audit({ foc_fw_duty_start: 0.6 }), 'X.foc_fw_duty_start')).toMatchObject({ status: 'ok', choice: false });
    expect(f(audit({ foc_fw_duty_start: 0.95 }), 'X.foc_fw_duty_start').fix?.to).toBe(0.9);
    expect(f(audit({ foc_fw_duty_start: 0.3 }), 'X.foc_fw_duty_start').fix?.to).toBe(0.5);
  });

  it('field weakening ramp: 300-800 ms accepted, outside goes to the nearest edge', () => {
    expect(f(audit({ foc_fw_ramp_time: 0.5 }), 'X.foc_fw_ramp_time')).toMatchObject({ status: 'ok', choice: true });
    expect(f(audit({ foc_fw_ramp_time: 1.0 }), 'X.foc_fw_ramp_time').fix?.to).toBe(0.8);
    expect(f(audit({ foc_fw_ramp_time: 0.1 }), 'X.foc_fw_ramp_time').fix?.to).toBe(0.3);
  });
});

describe('safety limits are one-sided', () => {
  it('current limits are ceilings: lower is fine, higher is fixed down', () => {
    const r = audit({ l_in_current_max: 50, l_current_max: 80, l_in_current_min: -25, l_current_min: -80 });
    for (const id of ['A.l_in_current_max', 'A.l_current_max', 'A.l_in_current_min', 'A.l_current_min']) {
      expect(f(r, id), id).toMatchObject({ status: 'ok', choice: true });
    }
    const hi = audit({ l_in_current_min: -50, l_current_min: -100 });
    expect(f(hi, 'A.l_in_current_min').fix?.to).toBe(-35);
    expect(f(hi, 'A.l_current_min').fix?.to).toBe(-95);
  });

  it('a braking limit with the wrong sign is not accepted', () => {
    expect(f(audit({ l_in_current_min: 10 }), 'A.l_in_current_min').status).toBe('fail');
  });

  it('battery cutoffs are floors: higher is fine (if still below pushback), lower is fixed up', () => {
    const r = audit({ l_battery_cut_start: 62, l_battery_cut_end: 58 });
    expect(f(r, 'A.l_battery_cut_start')).toMatchObject({ status: 'ok', choice: true });
    expect(f(r, 'C.low_voltage_order').status).toBe('ok');
    expect(f(audit({ l_battery_cut_start: 55 }), 'A.l_battery_cut_start').fix?.to).toBeCloseTo(59.4, 9);
    // Raised above the low-battery pushback (66 V): the cutoff itself is allowed, but the safety order check catches it.
    expect(f(audit({ l_battery_cut_start: 67 }), 'C.low_voltage_order').status).toBe('fail');
  });

  it('settings where both directions matter stay exact (emergency current cutoff, over-voltage)', () => {
    expect(f(audit({ l_abs_current_max: 120 }), 'A.l_abs_current_max').status).toBe('fail');
    expect(f(audit({ l_max_vin: 90 }), 'A.l_max_vin').status).not.toBe('ok');
  });
});
