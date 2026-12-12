/**
 * Tune import and settings carry-over, as pure functions: they say what would
 * change and why; src/core/device/session.ts turns the result into a write plan
 * with the usual safety gates.
 */
import { CFG, type ConfigDefs } from '../config/defs.js';
import type { ConfigValue } from '../config/codec.js';
import { identifyRefloatVariant } from '../rules/engine.js';
import type { RefloatVariant } from '../rules/types.js';
import { parseConfigXml } from '../xml.js';
import {
  compareVersion,
  isRefloatTuneParam,
  isTuneWritable,
  migrateSettings,
  parseVersion,
  torqueConstantRatio,
  torqueConversion,
  translateValue,
  variantVersion,
  type MotorFacts,
  type ValueChange,
  type Version,
} from './refloat.js';

export interface ParsedTune {
  name: string;
  /** Refloat version the tune was saved from, when known. */
  version: Version | null;
  /** Where the version came from: the tune file itself, or guessed from its field set. */
  versionSource: 'file' | 'fields' | 'unknown';
  settings: Record<string, ConfigValue>;
  format: 'refloat-json' | 'refloat-xml';
}

export class TuneFormatError extends Error {}

function fromJson(text: string, fallbackName: string): ParsedTune {
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    throw new TuneFormatError('Not a Refloat tune: the file is not JSON or XML');
  }
  const t = j as { name?: string; version?: string; package?: { name?: string; version?: string }; settings?: unknown };
  if (!t || typeof t !== 'object' || !t.settings) throw new TuneFormatError('Not a Refloat tune: no settings');
  const settings: Record<string, ConfigValue> = {};
  const put = (k: string, v: unknown) => {
    if (typeof v === 'boolean') settings[k] = v ? 1 : 0;
    else if (typeof v === 'number' || typeof v === 'string') settings[k] = v;
  };
  // Refloat stores tunes in two shapes: { name: value } (current) and [{ name, value, type }] (older).
  if (Array.isArray(t.settings)) for (const s of t.settings as { name?: string; value?: unknown }[]) { if (s?.name) put(s.name, s.value); }
  else for (const [k, v] of Object.entries(t.settings as Record<string, unknown>)) put(k, v);
  if (t.package?.name && !/float/i.test(t.package.name)) throw new TuneFormatError(`This tune is for the ${t.package.name} package, not Refloat`);
  const version = parseVersion(t.package?.version);
  return { name: t.name ?? fallbackName, version, versionSource: version ? 'file' : 'unknown', settings, format: 'refloat-json' };
}

function fromXml(text: string, fallbackName: string): ParsedTune {
  const cfg = parseConfigXml(text);
  if (cfg.root !== 'CustomConfiguration') throw new TuneFormatError(`Not a Refloat config export (root <${cfg.root}>)`);
  const configName = cfg.fields.find((f) => f.name === 'config_name')?.raw;
  if (configName && configName !== 'RefloatConfig') throw new TuneFormatError(`This export is '${configName}', not Refloat`);
  const settings: Record<string, ConfigValue> = {};
  for (const f of cfg.fields) {
    if (f.name === 'config_name') continue;
    const n = Number(f.raw);
    settings[f.name] = f.raw.trim() !== '' && Number.isFinite(n) ? n : f.raw;
  }
  const variant = identifyRefloatVariant(Object.keys(settings));
  const version = variantVersion(variant);
  return { name: fallbackName, version, versionSource: version ? 'fields' : 'unknown', settings, format: 'refloat-xml' };
}

/** Read a Refloat tune: Refloat's tune JSON (either shape) or a VESC Tool "Save XML" of the Refloat config. */
export function parseTune(text: string, fallbackName = 'Imported tune'): ParsedTune {
  const s = text.trimStart();
  if (s.startsWith('<')) return fromXml(s, fallbackName);
  return fromJson(s, fallbackName);
}

export interface BoardRefloat {
  defs: ConfigDefs;
  values: Record<string, ConfigValue>;
  /** Installed Refloat version (from the board's INFO reply, else its layout). */
  version: Version | null;
  /** The installed build's layout, for its voltage unit. */
  variant?: RefloatVariant | null;
  motor: MotorFacts;
}

export interface ProposedChange {
  field: string;
  label: string;
  from: ConfigValue;
  to: ConfigValue;
  why: string;
}

export interface Skipped {
  field: string;
  value: ConfigValue;
  reason: string;
}

export interface TunePlan {
  name: string;
  tuneVersion: Version | null;
  changes: ProposedChange[];
  /** Settings the tune has that already match the board. */
  same: number;
  skipped: Skipped[];
  /** Renames and unit changes applied so the tune means the same thing on this Refloat. */
  migrations: ValueChange[];
  /** Refloat 1.3's torque conversion for older tunes: offered, applied only when asked. */
  conversion: { available: boolean; applied: boolean; ratio: number; changes: ValueChange[] };
  warnings: string[];
}

const labelOf = (defs: ConfigDefs, f: string) => defs.params[f]?.longName ?? f;

function valuesEqual(a: ConfigValue, b: ConfigValue): boolean {
  if (typeof a === 'number' && typeof b === 'number') return Math.abs(a - b) <= 1e-6 * Math.max(1, Math.abs(a), Math.abs(b));
  return a === b;
}

function torqueStep(from: Version | null, board: BoardRefloat, settings: Record<string, ConfigValue>, apply: boolean) {
  const ratio = torqueConstantRatio(board.motor);
  // Both versions must be known, like the migrations: on a pre-1.3 build the scaled values would be wrong.
  const available = !!from && !!board.version && compareVersion(from, [1, 3]) < 0 && compareVersion(board.version, [1, 3]) >= 0 && ratio > 0;
  const changes = available ? torqueConversion(settings, ratio) : [];
  if (available && apply) for (const c of changes) settings[c.field] = c.to;
  return { available, applied: available && apply, ratio, changes };
}

/**
 * What applying `tune` would change on the board. Only Refloat tune settings are
 * considered (Refloat's own definition), never fault/disengage settings, and
 * every value must fit the installed version's range.
 */
export function planTune(board: BoardRefloat, tune: ParsedTune, opts: { convertTorque?: boolean } = {}): TunePlan {
  const warnings: string[] = [];
  if (!tune.version) warnings.push('The tune\'s Refloat version is unknown, so no version conversion was done. Check it feels right at low speed first.');
  const mig = migrateSettings(tune.settings, tune.version, board.version, board.motor);
  const settings = mig.settings;
  const conversion = torqueStep(tune.version, board, settings, !!opts.convertTorque);
  if (conversion.available && !conversion.applied) {
    warnings.push('This tune is from Refloat 1.2 or older. Turn on the 1.3 conversion to keep its feel on this motor.');
  }

  const changes: ProposedChange[] = [];
  const skipped: Skipped[] = [];
  let same = 0;
  for (const [field, value] of Object.entries(settings)) {
    if (field.startsWith('meta.')) continue;
    const p = board.defs.params[field];
    if (!p || !board.defs.serOrder.includes(field)) {
      if (isRefloatTuneParam(field)) skipped.push({ field, value, reason: 'not in the Refloat version on this board' });
      continue;
    }
    if (!isTuneWritable(field, board.defs)) {
      if (field.startsWith('fault_') && isRefloatTuneParam(field, board.defs)) {
        skipped.push({ field, value, reason: 'a disengage (fault) setting: Board Check never changes these, set it in Refloat if you want it' });
      }
      continue;
    }
    const t = translateValue(p, p, value);
    if (!t.ok) {
      skipped.push({ field, value, reason: t.reason });
      continue;
    }
    const current = board.values[field];
    if (current !== undefined && valuesEqual(current, t.value)) {
      same++;
      continue;
    }
    if (typeof t.value === 'string') {
      skipped.push({ field, value, reason: 'text settings are not applied' });
      continue;
    }
    const why = [...mig.changes, ...(conversion.applied ? conversion.changes : [])].find((c) => c.field === field)?.why ?? `From tune "${tune.name}"`;
    changes.push({ field, label: labelOf(board.defs, field), from: current ?? '', to: t.value, why });
  }
  return { name: tune.name, tuneVersion: tune.version, changes, same, skipped, migrations: mig.changes, conversion, warnings };
}

export interface OldRefloat {
  defs: ConfigDefs;
  values: Record<string, ConfigValue>;
  version: Version | null;
  /** The controller the backup was taken from; buildRefloatPlan checks it again before writing. */
  controllerUuid: string;
  backupId: string;
  createdAt: string;
}

/**
 * Never carried over: "Disable Package" would switch Refloat off, which the rider
 * does in Refloat itself, not as a side effect of restoring tuning.
 */
export const CARRY_OVER_EXCLUDED = ['disabled'];

export interface CarryOverPlan {
  from: Version | null;
  to: Version | null;
  changes: ProposedChange[];
  same: number;
  dropped: Skipped[];
  /** Settings that are new in this version: they keep the new defaults. */
  added: string[];
  migrations: ValueChange[];
  conversion: TunePlan['conversion'];
  warnings: string[];
}

/** Fields Refloat itself backs up and restores: the General group, minus meta. */
function restorable(defs: ConfigDefs, f: string): boolean {
  if (f.startsWith('meta.')) return false;
  const nav = defs.nav?.[f];
  return !nav || nav[0] === 'General';
}

/**
 * After a Refloat update the package starts from defaults. Carry the rider's old
 * settings over by name, with Refloat's own migrations, enums matched by name and
 * every value checked against the new range. Unlike a tune, this is the rider's
 * whole previous config on the same board, so fault and hardware (LED) settings
 * are carried too, like Refloat's own restore.
 */
export function planCarryOver(old: OldRefloat, board: BoardRefloat, opts: { convertTorque?: boolean } = {}): CarryOverPlan {
  const warnings: string[] = [];
  const mig = migrateSettings(old.values, old.version, board.version, board.motor);
  const settings = mig.settings;
  const conversion = torqueStep(old.version, board, settings, !!opts.convertTorque);
  if (conversion.available && !conversion.applied) {
    warnings.push('These settings are from Refloat 1.2 or older. Turn on the 1.3 conversion to keep the same feel.');
  }
  if (!old.version) warnings.push('The old Refloat version is unknown, so no version migration was done.');

  // Old field name -> new name, for renames done by the migrations.
  const renamedFrom: Record<string, string> = {};
  if ('leds.status.duty_threshold' in old.values && 'leds.status.motor_utilization_threshold' in settings) {
    renamedFrom['leds.status.motor_utilization_threshold'] = 'leds.status.duty_threshold';
  }

  const changes: ProposedChange[] = [];
  const dropped: Skipped[] = [];
  let same = 0;
  const carried = new Set<string>();
  for (const [field, value] of Object.entries(settings)) {
    const oldName = renamedFrom[field] ?? field;
    if (!old.defs.serOrder.includes(oldName) || !restorable(old.defs, oldName)) continue;
    const p = board.defs.params[field];
    if (!p || !board.defs.serOrder.includes(field)) {
      dropped.push({ field, value, reason: 'removed in this Refloat version' });
      continue;
    }
    if (!restorable(board.defs, field)) continue;
    carried.add(field);
    if (CARRY_OVER_EXCLUDED.includes(field)) {
      const current = board.values[field];
      if (current !== undefined && !valuesEqual(current, value)) {
        dropped.push({ field, value, reason: 'switching the package on or off is done in Refloat, not carried over' });
      }
      continue;
    }
    if ((field === 'tiltback_hv' || field === 'tiltback_lv') && typeof value === 'number' && value < 10 && board.variant?.voltageMode !== 'perCellBelow10') {
      // A per-cell value on a build that reads pack volts (or an unknown build) would put the pushback at a few volts.
      dropped.push({ field, value, reason: `${value} V per cell, but this Refloat build may read pack volts: set it by hand` });
      continue;
    }
    const t = translateValue(old.defs.params[oldName], p, value);
    if (!t.ok) {
      dropped.push({ field, value, reason: t.reason });
      continue;
    }
    const current = board.values[field];
    if (current !== undefined && valuesEqual(current, t.value)) {
      same++;
      continue;
    }
    if (typeof t.value === 'string') {
      dropped.push({ field, value, reason: 'text settings are not carried over' });
      continue;
    }
    const why = [...mig.changes, ...(conversion.applied ? conversion.changes : [])].find((c) => c.field === field)?.why ?? 'Your setting before the update';
    changes.push({ field, label: labelOf(board.defs, field), from: current ?? '', to: t.value, why });
  }
  const added = board.defs.serOrder.filter((f) => restorable(board.defs, f) && !carried.has(f) && !(f in settings));
  return { from: old.version, to: board.version, changes, same, dropped, added, migrations: mig.changes, conversion, warnings };
}

/** A Refloat tune file, in the shape Refloat's own tune manager saves and loads. */
export interface RefloatTuneFile {
  version: '1.0';
  name: string;
  date: string;
  package: { name: string; version: string };
  settings: Record<string, number | boolean | string>;
}

/**
 * The board's current tune as a Refloat tune file, to share or load in Refloat:
 * the same settings Refloat's own "save tune" keeps (fetchConfig(true)), booleans
 * as true/false like Refloat writes them.
 */
export function tuneFromBoard(board: BoardRefloat, name: string, date = new Date()): RefloatTuneFile {
  const settings: RefloatTuneFile['settings'] = {};
  for (const f of board.defs.serOrder) {
    // Refloat saves the General group only; a layout without grouping falls back to the name rules.
    if (f.startsWith('meta.') || (board.defs.nav && !board.defs.nav[f]) || !isRefloatTuneParam(f, board.defs)) continue;
    const v = board.values[f];
    if (v === undefined) continue;
    settings[f] = board.defs.params[f]?.type === CFG.BOOL ? v !== 0 : v;
  }
  return {
    version: '1.0',
    name,
    date: date.toISOString(),
    package: { name: 'Refloat', version: board.version ? board.version.join('.') : 'unknown' },
    settings,
  };
}

/** Numeric value of a setting for display, or the string itself. */
export function isNumericParam(defs: ConfigDefs, f: string): boolean {
  return defs.params[f]?.type !== CFG.QSTRING;
}
