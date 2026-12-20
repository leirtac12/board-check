import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PROFILE,
  DEFAULT_RULES,
  WHITELIST,
  formatReport,
  isWritable,
  loadXmlConfigs,
  mergeProfile,
  runAudit,
  toNumeric,
  validateRuleSet,
  type RuleSet,
} from '../src/core/index.js';
import { motorXml, refloatXml } from './helpers.js';

const cfg = toNumeric(loadXmlConfigs({ mcconf: motorXml, refloat: refloatXml }));
const audit = (opts: Partial<Parameters<typeof runAudit>[0]> = {}) =>
  runAudit({ ...cfg, profile: DEFAULT_PROFILE, ...opts });
const diffs = (r: ReturnType<typeof runAudit>) =>
  Object.fromEntries(r.fixes.map((f) => [f.field, [f.from, Number(f.to.toPrecision(6))]]));

/**
 * The diff list from the original spec, minus l_max_vin (needs the board) and foc_fw_current_max
 * (15 A is below the 20 A ceiling, so it passes), plus Float Hub's temperature cutoff defaults.
 */
const SPEC_DIFFS = {
  l_current_max: [100, 95],
  l_current_min: [-100, -95],
  l_abs_current_max: [150, 142.5],
  l_in_current_max: [70, 60],
  l_in_current_min: [-50, -35],
  l_erpm_start: [0.1, 0.9],
  foc_short_ls_on_zero_duty: [0, 1],
  foc_temp_comp: [0, 1],
  l_temp_fet_end: [85, 80],
  l_temp_motor_start: [85, 80],
  l_temp_motor_end: [100, 90],
};

describe('rule set', () => {
  it('is valid', () => {
    expect(() => validateRuleSet(DEFAULT_RULES)).not.toThrow();
  });

  it('only fixes whitelisted fields, and the whitelist never overlaps the deny list', () => {
    for (const [target, fields] of Object.entries(WHITELIST.writable)) {
      for (const f of fields) {
        expect(WHITELIST.neverWrite.some((p) => new RegExp(p).test(f)), `${target}.${f}`).toBe(false);
      }
    }
    for (const r of DEFAULT_RULES.rules.filter((x) => x.fix === 'set')) {
      expect(isWritable(r.target as 'mcconf' | 'refloat', r.field), r.id).toBe(true);
    }
  });

  it('never makes motor identity, sensor, offset or fault-angle fields writable', () => {
    for (const f of [
      'foc_motor_r', 'foc_motor_l', 'foc_motor_flux_linkage', 'foc_motor_ld_lq_diff', 'foc_observer_gain',
      'foc_observer_type', 'hall_table__0', 'foc_hall_table__3', 'foc_encoder_offset', 'm_encoder_counts',
      'foc_offsets_current__0', 'foc_offsets_voltage__1', 'foc_offsets_cal_mode', 'motor_type', 'si_motor_poles',
      'foc_sensor_mode', 'foc_sl_erpm', 'foc_current_kp', 'foc_sat_comp_mode',
    ]) {
      expect(isWritable('mcconf', f), f).toBe(false);
    }
    expect(isWritable('refloat', 'fault_pitch')).toBe(false);
    expect(isWritable('refloat', 'fault_roll')).toBe(false);
  });

  it('rejects a rule that tries to write a protected field', () => {
    const bad: RuleSet = structuredClone(DEFAULT_RULES);
    bad.rules.push({
      id: 'evil', source: 'opinion', enabledByDefault: true, severity: 'warn', target: 'mcconf',
      field: 'foc_motor_r', kind: 'equals', expected: 0.1, rationale: '', fix: 'set', title: '', plain: '', group: 'motor',
    });
    expect(() => validateRuleSet(bad)).toThrow(/not writable/);
  });
});

describe('audit of the attached fixtures (default profile)', () => {
  it('proposes exactly the expected diffs', () => {
    expect(diffs(audit())).toEqual(SPEC_DIFFS);
  });

  it('marks l_max_vin as needing the board, since the hardware limit is unknown offline', () => {
    const f = audit().findings.find((x) => x.rule.id === 'A.l_max_vin')!;
    expect(f.status).toBe('needs-device');
    expect(f.fix).toBeUndefined();
  });

  it('adds l_max_vin 95 -> 99 when the controller allows 99 V (the original 11-diff spec)', () => {
    const r = audit({ profile: mergeProfile({ device: { hwVinMax: 99 } }) });
    expect(diffs(r)).toEqual({ ...SPEC_DIFFS, l_max_vin: [95, 99] });
  });

  it('leaves l_max_vin alone on ADV-family firmware (hardware limit 95 V)', () => {
    const r = audit({ profile: mergeProfile({ device: { hwVinMax: 95 } }) });
    expect(diffs(r)).toEqual(SPEC_DIFFS);
    expect(r.findings.find((x) => x.rule.id === 'A.l_max_vin')!.status).toBe('ok');
  });

  it('warns separately about 22S braking headroom without a voltage fix', () => {
    const r = audit({ profile: mergeProfile({ device: { hwVinMax: 95 } }), refloat: null });
    const warning = r.findings.find((f) => f.rule.id === 'C.regen_headroom')!;
    expect(warning).toMatchObject({ enabled: true, status: 'fail', rule: { severity: 'warn' } });
    expect(warning.fix).toBeUndefined();
    expect(r.fixes.some((f) => f.field === 'l_max_vin')).toBe(false);
  });

  it.each([
    [20, 95, 95], [22, 99, 95], [22, undefined, 95], [22, 95, 94],
  ])('skips the advisory for %sS, ceiling %s, cutoff %s', (cells, hwVinMax, cutoff) => {
    const r = audit({
      profile: mergeProfile({ pack: { cells }, device: { hwVinMax } }),
      mcconf: { ...cfg.mcconf!, l_max_vin: cutoff },
    });
    expect(r.findings.find((f) => f.rule.id === 'C.regen_headroom')!.status).toBe('not-applicable');
  });

  it('flags motor detection: L is just under range (caution), R and flux are fine, never fixed', () => {
    const f = Object.fromEntries(audit().findings.map((x) => [x.rule.id, x]));
    expect(f['A.motor_l']!.status).toBe('caution');
    expect(f['A.motor_r']!.status).toBe('ok');
    expect(f['A.motor_flux']!.status).toBe('ok');
    expect(f['A.motor_poles']!.status).toBe('ok');
    for (const id of ['A.motor_l', 'A.motor_r', 'A.motor_flux', 'A.motor_poles']) expect(f[id]!.fix).toBeUndefined();
  });

  it('reports fault angles as info only', () => {
    const f = audit().findings.filter((x) => x.rule.field === 'fault_pitch' || x.rule.field === 'fault_roll');
    expect(f.map((x) => [x.status, x.rule.severity, x.fix])).toEqual([
      ['note', 'info', undefined],
      ['note', 'info', undefined],
    ]);
  });

  it('passes both consistency chains (regen cutoff is off and skipped)', () => {
    const r = audit();
    for (const id of ['C.low_voltage_order', 'C.high_voltage_order']) {
      expect(r.findings.find((x) => x.rule.id === id)!.status).toBe('ok');
      expect(r.consistencyAfter.find((x) => x.rule.id === id)!.status).toBe('ok');
    }
  });

  it('has no optional or opinion rules: every rule is from a documented source and on', () => {
    expect(audit().optionalFixes).toEqual([]);
    expect(DEFAULT_RULES.rules.every((r) => r.enabledByDefault)).toBe(true);
    expect(DEFAULT_RULES.rules.some((r) => r.source === 'opinion')).toBe(false);
  });
});

describe('Atom manual checks (Refloat)', () => {
  const find = (r: ReturnType<typeof runAudit>, id: string) => r.findings.find((x) => x.rule.id === id)!;

  it('flags DMF off on the Atom as info, and never proposes writing a fault setting', () => {
    const r = audit({ refloat: { ...cfg.refloat!, fault_moving_fault_disabled: 0 } });
    const f = find(r, 'R.fault_moving_fault_disabled');
    expect([f.status, f.rule.severity, f.fix]).toEqual(['fail', 'info', undefined]);
    expect(r.fixes.some((x) => x.field.startsWith('fault_'))).toBe(false);
    expect(isWritable('refloat', 'fault_moving_fault_disabled')).toBe(false);
  });

  it('passes DMF on the attached Atom fixture and skips it on other boards', () => {
    expect(find(audit(), 'R.fault_moving_fault_disabled').status).toBe('ok');
    const other = audit({ profile: mergeProfile({ board: { atomExtras: 0 } }) });
    expect(find(other, 'R.fault_moving_fault_disabled').status).toBe('not-applicable');
  });

  it('notes a speed pushback (production Atom 35 km/h) and stays quiet when it is off', () => {
    expect(find(audit(), 'R.tiltback_speed').status).toBe('ok');
    const f = find(audit({ refloat: { ...cfg.refloat!, tiltback_speed: 35 } }), 'R.tiltback_speed');
    expect([f.status, f.current, f.fix]).toEqual(['note', 35, undefined]);
  });
});

describe('rule interplay', () => {
  it('temperature limits are ceilings: a lower (more protective) value passes', () => {
    const r = audit({ mcconf: { ...cfg.mcconf!, l_temp_fet_end: 75, l_temp_motor_end: 85 } });
    expect(diffs(r).l_temp_fet_end).toBeUndefined();
    expect(diffs(r).l_temp_motor_end).toBeUndefined();
  });

  it('two enabled rules disagreeing on one field become a conflict, not a write', () => {
    const rs: RuleSet = structuredClone(DEFAULT_RULES);
    rs.rules.push({ ...rs.rules.find((x) => x.id === 'A.l_battery_cut_start')!, id: 'T.other_cutoff', expected: '2.9 * pack.cells' });
    const r = runAudit({ ...cfg, profile: DEFAULT_PROFILE, rules: rs });
    expect(r.fixes.find((f) => f.field === 'l_battery_cut_start')).toBeUndefined();
    expect(r.findings.find((x) => x.rule.id === 'T.other_cutoff')!.status).toBe('conflict');
  });
});

describe('profile is the input', () => {
  it('recomputes expected values for a different pack', () => {
    const p = mergeProfile({ pack: { cells: 20, parallel: 2, cellMaxDischargeA: 45 } });
    expect(p.pack.regenCapA).toBe(45);
    const r = runAudit({ ...cfg, profile: p });
    const want = (field: string) => r.findings.find((x) => x.rule.field === field && x.rule.kind === 'equals')!.expected;
    expect(want('l_in_current_max')).toBe(90);
    expect(want('l_in_current_min')).toBe(-45);
    expect(want('l_battery_cut_start')).toBeCloseTo(54, 9);
    expect(want('foc_fw_current_max')).toBe(45);
  });

  it('field-weakening tiers follow the Float Hub table', () => {
    const fw = (pack: Record<string, number>) =>
      runAudit({ ...cfg, profile: mergeProfile({ pack }) }).findings.find((x) => x.rule.id === 'A.foc_fw_current_max')!.expected;
    expect(fw({ cells: 30 })).toBe(0);
    expect(fw({ cells: 24, parallel: 1, cellMaxDischargeA: 45 })).toBe(15);
    expect(fw({ cells: 22, parallel: 1, cellMaxDischargeA: 60 })).toBe(20);
    expect(fw({ cells: 18, parallel: 1, cellMaxDischargeA: 60 })).toBe(40);
    expect(fw({ cells: 20, parallel: 2, cellMaxDischargeA: 25 })).toBe(35);
    expect(fw({ cells: 15, parallel: 1, cellMaxDischargeA: 25 })).toBe(25);
  });
});

describe('report', () => {
  it('renders the proposed changes table', () => {
    const text = formatReport(audit(), { title: 't', origin: 'test', profile: DEFAULT_PROFILE });
    expect(text).toMatch(/l_abs_current_max\s+150 A\s+142.5 A\s+floathub/);
    expect(text).toMatch(/11 change\(s\) proposed/);
    expect(text).toMatch(/Needs the connected board/);
  });
});
