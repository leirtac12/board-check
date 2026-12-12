/**
 * Refloat tune and settings logic, ported from Refloat's own package UI
 * (lukash/refloat v1.3.1 `ui.qml.in`: paramIsTune, tuneManager.migrations,
 * torqueConversionMultiply/Divide, torqueConstantRatio) so Board Check treats
 * tunes the way the package does. See docs/RESEARCH.md "Tunes and settings
 * carry-over".
 */
import { CFG, type ConfigDefs, type ParamDef } from '../config/defs.js';
import type { ConfigValue } from '../config/codec.js';
import type { RefloatVariant } from '../rules/types.js';

export type Version = [major: number, minor: number, patch?: number];

/** Settings Refloat's tune manager leaves out of a tune (`paramIsTune` blacklist). */
export const REFLOAT_TUNE_BLACKLIST = [
  'tiltback_return_speed', 'tiltback_duty', 'tiltback_duty_angle', 'tiltback_duty_speed', 'is_dutybeep_enabled',
  'tiltback_hv_angle', 'tiltback_hv_speed', 'tiltback_lv_angle', 'tiltback_lv_speed', 'persistent_fatal_error',
  'disabled', 'fault_adc1', 'fault_adc2', 'hertz', 'inputtilt_remote_type', 'inputtilt_deadband',
  'is_footbeep_enabled', 'is_beeper_enabled', 'tiltback_hv', 'tiltback_lv', 'tiltback_speed',
];

/**
 * Refloat 1.3 made current-based options torque-based, against a reference motor
 * (30 poles, 27 mWb). Older tunes keep their feel when these are scaled by the
 * motor's torque constant ratio.
 */
export const TORQUE_MULTIPLY = [
  'kp', 'kp2', 'ki', 'ki_limit', 'booster_current', 'brkbooster_current', 'torquetilt_start_current',
  'atr_amps_accel_ratio', 'atr_amps_decel_ratio',
];
export const TORQUE_DIVIDE = ['torquetilt_strength', 'torquetilt_strength_regen'];

/** Refloat's own definition of a tune setting: in the General group, not haptic/hardware, not blacklisted. */
export function isRefloatTuneParam(name: string, defs?: ConfigDefs): boolean {
  if (name.startsWith('haptic.') || name.startsWith('hardware.') || REFLOAT_TUNE_BLACKLIST.includes(name)) return false;
  const nav = defs?.nav?.[name];
  return !nav || nav[0] === 'General';
}

/**
 * Board Check's own limit on top of Refloat's: tune imports never change fault
 * (disengage) settings, the same rule as the audit whitelist's `^fault_`. The rider
 * changes those in Refloat, knowingly.
 */
export function isTuneWritable(name: string, defs: ConfigDefs): boolean {
  if (!defs.params[name] || !defs.serOrder.includes(name)) return false;
  if (name.startsWith('fault_') || name.startsWith('meta.')) return false;
  return isRefloatTuneParam(name, defs);
}

export function compareVersion(a: Version, b: Version): number {
  return a[0] - b[0] || a[1] - b[1] || (a[2] ?? 0) - (b[2] ?? 0);
}

export function parseVersion(s: string | undefined | null): Version | null {
  const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(s ?? '');
  return m ? [Number(m[1]), Number(m[2]), ...(m[3] !== undefined ? [Number(m[3])] : [])] as Version : null;
}

/**
 * Release version of a bundled layout, when its builds name one (testing builds have none).
 * Major and minor only: one layout spans several releases (1.3.0-beta1 to 1.3.1 share one),
 * so the patch is not known from the layout. The board's INFO reply gives the exact version.
 */
export function variantVersion(v: RefloatVariant | null | undefined): Version | null {
  if (!v) return null;
  const mm = (ver: Version | null): Version | null => (ver ? [ver[0], ver[1]] : null);
  for (const b of v.builds ?? []) {
    const ver = parseVersion(/@v(\d+\.\d+(?:\.\d+)?)/.exec(b)?.[1]);
    if (ver) return mm(ver);
  }
  if (/^testing|testing build/i.test(v.label)) return null;
  return mm(parseVersion(v.id));
}

export interface MotorFacts {
  fwMajor: number;
  fwMinor: number;
  poles: number;
  /** Flux linkage in Wb (mcconf foc_motor_flux_linkage). */
  flux: number;
  cells: number;
}

/** Refloat's torqueConstantRatio(): 0 when no conversion should happen (FW < 6.06 or motor not detected). */
export function torqueConstantRatio(m: MotorFacts): number {
  if (m.fwMajor < 6 || (m.fwMajor === 6 && m.fwMinor < 6)) return 0;
  if (!(m.flux > 0.001) || !(m.poles > 0)) return 0;
  return (m.poles * m.flux) / (30 * 0.027);
}

export interface ValueChange {
  field: string;
  from: ConfigValue;
  to: ConfigValue;
  why: string;
}

const round = (v: number, decimals = 4) => Number(v.toFixed(decimals));

/**
 * Apply Refloat's tune migrations to settings written by `from` so they mean the
 * same thing on `to`: 1.1 voltages to V/cell (1.2+), LED rename (1.3+). Torque
 * conversion is separate (opt-in), as in Refloat.
 */
export function migrateSettings(
  settings: Record<string, ConfigValue>,
  from: Version | null,
  to: Version | null,
  m: Pick<MotorFacts, 'fwMajor' | 'fwMinor' | 'cells'>,
): { settings: Record<string, ConfigValue>; changes: ValueChange[] } {
  const out = { ...settings };
  const changes: ValueChange[] = [];
  // Unknown versions: change nothing. Pack volts stay valid on per-cell builds (values >= 10 are read as pack volts).
  if (!from || !to) return { settings: out, changes };
  if (compareVersion(from, [1, 2]) < 0 && compareVersion(to, [1, 2]) >= 0) {
    const fw605 = m.fwMajor > 6 || (m.fwMajor === 6 && m.fwMinor >= 5);
    if (fw605 && m.cells > 0) {
      for (const k of ['tiltback_hv', 'tiltback_lv']) {
        const v = out[k];
        if (typeof v === 'number' && v > 10) {
          out[k] = round(v / m.cells, 2);
          changes.push({ field: k, from: v, to: out[k]!, why: `Refloat 1.2 reads this per cell: ${v} V / ${m.cells} cells` });
        }
      }
    }
  }
  if (compareVersion(from, [1, 3]) < 0 && compareVersion(to, [1, 3]) >= 0 && 'leds.status.duty_threshold' in out) {
    const v = out['leds.status.duty_threshold']!;
    delete out['leds.status.duty_threshold'];
    out['leds.status.motor_utilization_threshold'] = v;
    changes.push({ field: 'leds.status.motor_utilization_threshold', from: v, to: v, why: 'Renamed in Refloat 1.3 (was leds.status.duty_threshold)' });
  }
  return { settings: out, changes };
}

/** Refloat's torqueConversionDiff(): the scaled values for a pre-1.3 tune on this motor. */
export function torqueConversion(settings: Record<string, ConfigValue>, ratio: number): ValueChange[] {
  if (!(ratio > 0)) return [];
  const why = `Refloat 1.3 torque normalization: motor ratio ${round(ratio, 3)}`;
  const out: ValueChange[] = [];
  for (const k of TORQUE_MULTIPLY) {
    const v = settings[k];
    if (typeof v === 'number') out.push({ field: k, from: v, to: round(v * ratio), why });
  }
  for (const k of TORQUE_DIVIDE) {
    const v = settings[k];
    if (typeof v === 'number') out.push({ field: k, from: v, to: round(v / ratio), why });
  }
  return out;
}

/** Allowed range of a numeric setting, from its definition. */
export function paramRange(p: ParamDef): { min?: number; max?: number } {
  if (p.type === CFG.DOUBLE) return { min: p.minDouble, max: p.maxDouble };
  if (p.type === CFG.INT) return { min: p.minInt, max: p.maxInt };
  if (p.type === CFG.ENUM) return { min: 0, max: (p.enumNames?.length ?? 1) - 1 };
  if (p.type === CFG.BOOL) return { min: 0, max: 1 };
  return {};
}

export function inRange(p: ParamDef, v: number): boolean {
  const { min, max } = paramRange(p);
  const eps = 1e-9 * Math.max(1, Math.abs(v));
  return (min === undefined || v >= min - eps) && (max === undefined || v <= max + eps);
}

/**
 * Translate one value from an old layout's definition to a new one: same type,
 * enums matched by name, numbers inside the new range. Returns a reason when it
 * cannot be carried.
 */
export function translateValue(oldP: ParamDef | undefined, newP: ParamDef, v: ConfigValue): { ok: true; value: ConfigValue } | { ok: false; reason: string } {
  const numeric = (t: number) => t !== CFG.QSTRING;
  if (oldP && numeric(oldP.type) !== numeric(newP.type)) return { ok: false, reason: 'its type changed' };
  if (typeof v === 'string') return newP.type === CFG.QSTRING ? { ok: true, value: v } : { ok: false, reason: 'its type changed' };
  if (newP.type === CFG.ENUM) {
    const name = oldP?.enumNames?.[v];
    if (oldP?.enumNames && name !== undefined) {
      const i = newP.enumNames?.indexOf(name) ?? -1;
      if (i < 0) return { ok: false, reason: `option "${name}" no longer exists` };
      return { ok: true, value: i };
    }
  }
  if (!inRange(newP, v)) {
    const { min, max } = paramRange(newP);
    return { ok: false, reason: `${v} is outside the new range ${min ?? '-inf'} to ${max ?? 'inf'}` };
  }
  return { ok: true, value: v };
}

/** Known problems with specific Refloat releases, for the board's installed version. */
export function refloatVersionWarnings(v: Version | null): string[] {
  if (!v) return [];
  const w: string[] = [];
  // Only with a known patch: older INFO replies give major.minor alone.
  if (v[0] === 1 && v[1] === 3 && v[2] === 0) {
    w.push('Refloat 1.3.0 broke Reverse Stop and Simple Stop. Update to 1.3.1, which fixes them and adds a tune converter.');
  }
  if (compareVersion(v, [1, 3]) < 0) {
    w.push('This Refloat is older than 1.3. Tunes made for 1.3 feel different here (1.3 scales PIDs by the motor), so check a tune\'s version before applying it.');
  }
  return w;
}
