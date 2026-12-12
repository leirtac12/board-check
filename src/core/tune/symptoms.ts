/**
 * "My board does X": ride symptoms mapped to the settings that usually cause
 * them. Each entry names its source. Suggestions with a value are offered as an
 * optional tune change (Refloat tune settings only, through planTune's limits);
 * everything else is shown as information, never written.
 */
import type { ConfigValue } from '../config/codec.js';
import type { ConfigDefs } from '../config/defs.js';
import { isTuneWritable } from './refloat.js';
import type { ProposedChange } from './plan.js';

export type SymptomTarget = 'refloat' | 'mcconf' | 'appconf';

export interface SymptomCheck {
  target: SymptomTarget;
  field: string;
  /** What to look for, in plain words. */
  advice: string;
  /** A value to offer as a change (Refloat tune settings only). */
  suggest?: number;
  /** Only flag when the current value is above/below `suggest`, or differs from it. */
  when?: 'above' | 'below' | 'differs';
}

export interface Symptom {
  id: string;
  title: string;
  /** Plain explanation shown before the checks. */
  plain: string;
  checks: SymptomCheck[];
  /** Advice that is not a setting (hardware, technique). */
  tips: string[];
  source: string;
}

const ATOM = 'Floatwheel Atom Technical Reference Manual v2 (community-compiled from the Floatwheel Atom Discord)';
const REFLOAT = 'Refloat 1.3.1 parameter help and package UI (lukash/refloat)';

export const SYMPTOMS: Symptom[] = [
  {
    id: 'tail-drag',
    title: 'Tail drags or the board sits tail-low',
    plain: 'The balance filter is correcting the nose angle too loosely. A lower Mahony pitch KP makes the board snappier and holds the nose up.',
    checks: [{ target: 'refloat', field: 'mahony_kp', advice: 'Try 1.5 (surfdado, Nico Aleman). Lower is snappier, higher is looser.', suggest: 1.5, when: 'above' }],
    tips: [],
    source: `${ATOM}, section 2; ${REFLOAT}`,
  },
  {
    id: 'chatter',
    title: 'Motor buzz, chatter or vibration while riding or carving',
    plain: 'Most often the motion sensor and balance loop rates do not match the sensor, or a tune made for another motor or Refloat version.',
    checks: [
      { target: 'appconf', field: 'imu_conf.sample_rate_hz', advice: 'Must match the motion sensor: 800 Hz on BMI160 boards (Atom, ADV1), 832 Hz on LSM6DS3. Beta Atoms shipped at 832 Hz.' },
      { target: 'refloat', field: 'hertz', advice: 'Older Refloat only: the loop rate should equal the sensor rate.' },
      { target: 'refloat', field: 'mahony_kp', advice: 'A very loose filter (high KP) can feel like wobble in carves; 1.5 to 2 is the usual range.' },
    ],
    tips: [
      'A tune from Refloat 1.2 or older needs the 1.3 torque conversion (Tunes > Import offers it).',
      'Check tire pressure: soft sidewalls squirm in hard carves (the manual mentions bulging below about 11.5 PSI on the TFL 555).',
      'Grinding or rumble after wet rides is usually bearings (stock 6812), not the tune.',
    ],
    source: `${ATOM}, sections 2 to 5`,
  },
  {
    id: 'cutouts',
    title: 'Cutouts at low speed or when one foot lifts',
    plain: 'A footpad zone briefly reads empty (stiff soles bridging the concave, water, or a pressed pad). Disable Moving Faults keeps the board running while moving forward.',
    checks: [
      { target: 'refloat', field: 'fault_moving_fault_disabled', advice: 'On (1) is the manual\'s fix. Needs correct speed calibration and a tail-heavy board. Set it in Refloat > Faults; Board Check does not change fault settings.' },
      { target: 'refloat', field: 'fault_adc_half_erpm', advice: 'Below this speed a half-pressed pad can disengage the board.' },
    ],
    tips: [
      'Add grip tape, Gripples or felt so your sole presses both sensor zones.',
      'If the sensor light stays on after stepping off, check the live footpad voltage: about 2.7 to 3.1 V with nobody on the board is real ghosting; reboot to rule out LED lag.',
      'Long TFL BANG bumper screws can press into the front pad and cause ghosting.',
    ],
    source: `${ATOM}, Deep Dive #5`,
  },
  {
    id: 'early-pushback',
    title: 'Nose lifts (pushback) well before top speed',
    plain: 'A speed pushback is set. Production Atoms ship with 35 km/h, which triggers around 58% duty: a set limit, not the motor running out.',
    checks: [
      { target: 'refloat', field: 'tiltback_speed', advice: 'Speed pushback in km/h. 0 turns it off. Set it in Refloat > Pushback.' },
      { target: 'refloat', field: 'tiltback_duty', advice: 'Duty pushback: the real "motor running out" warning. Leave it on.' },
    ],
    tips: [],
    source: `${ATOM}, Deep Dive #3`,
  },
  {
    id: 'jerky-dismount',
    title: 'Jerky or grabby dismounts',
    plain: 'The parking brake or the brake current when disengaged is strong.',
    checks: [
      { target: 'refloat', field: 'parking_brake_mode', advice: '"Idle" applies the parking brake only once the wheel stops.' },
      { target: 'refloat', field: 'brake_current', advice: 'Braking applied while disengaged and the wheel is still turning. The manual suggests about 1 A or off.' },
    ],
    tips: [],
    source: `${ATOM}, section 2; ${REFLOAT}`,
  },
  {
    id: 'curb-nudge-faults',
    title: 'Overcurrent faults on curb nudges or hard hits',
    plain: 'Short current spikes trip the controller\'s absolute current limit.',
    checks: [{ target: 'mcconf', field: 'l_abs_current_max', advice: 'The trip point. Board Check checks it against Float Hub; do not raise it to hide faults.' }],
    tips: [
      'Nico Aleman\'s fix is in the motor observer settings (full observer gain, lower time constant). Board Check never writes motor observer settings: change them in VESC Tool after a motor detection.',
      'Log rides (Float Control or similar) so the fault code is captured.',
    ],
    source: `${ATOM}, section 2`,
  },
];

export interface SymptomRow extends SymptomCheck {
  current?: ConfigValue;
  /** The check's condition holds (worth changing), or false when it already looks right. */
  flagged: boolean | null;
}

export interface SymptomReport {
  symptom: Symptom;
  rows: SymptomRow[];
  /** Optional tune changes from rows with a suggested value. */
  changes: ProposedChange[];
}

export interface SymptomInput {
  refloat?: { defs: ConfigDefs; values: Record<string, ConfigValue> } | null;
  mcconf?: Record<string, ConfigValue> | null;
  appconf?: Record<string, ConfigValue> | null;
}

export function diagnose(id: string, input: SymptomInput): SymptomReport {
  const symptom = SYMPTOMS.find((s) => s.id === id);
  if (!symptom) throw new Error(`Unknown symptom ${id}`);
  const rows: SymptomRow[] = [];
  const changes: ProposedChange[] = [];
  for (const c of symptom.checks) {
    const src = c.target === 'refloat' ? input.refloat?.values : c.target === 'mcconf' ? input.mcconf : input.appconf;
    const current = src?.[c.field];
    let flagged: boolean | null = null;
    if (typeof current === 'number' && c.suggest !== undefined) {
      const w = c.when ?? 'differs';
      flagged = w === 'above' ? current > c.suggest : w === 'below' ? current < c.suggest : Math.abs(current - c.suggest) > 1e-6;
    }
    rows.push({ ...c, ...(current !== undefined ? { current } : {}), flagged });
    const rf = input.refloat;
    if (flagged && c.target === 'refloat' && rf && isTuneWritable(c.field, rf.defs) && typeof current === 'number') {
      changes.push({ field: c.field, label: rf.defs.params[c.field]?.longName ?? c.field, from: current, to: c.suggest!, why: `${symptom.title}: ${c.advice}` });
    }
  }
  return { symptom, rows, changes };
}
