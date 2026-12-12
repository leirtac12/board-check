/**
 * App state for Refloat tunes, the symptom guide and settings carry-over: each
 * turns into a "job" (proposed changes plus the rider's selection) that the review
 * sheet writes with buildRefloatPlan and applyPlan, like the audit's fixes.
 */
import { describeValue, type ConfigValue } from '../core/config/codec.js';
import { CFG, type ConfigDefs } from '../core/config/defs.js';
import type { RefloatWriteKind } from '../core/device/session.js';
import type { OldRefloat, ProposedChange, Version } from '../core/index.js';

export type JobKey = 'tune' | 'symptom' | 'carry';

export interface RefloatJob {
  key: JobKey;
  kind: RefloatWriteKind;
  /** What the rider is applying, e.g. 'Tune "Hypercore carve"'. */
  title: string;
  /** Stored with each planned change and in reports. */
  source: string;
  changes: ProposedChange[];
  /** Selected fields. */
  selected: Set<string>;
  carryFrom?: OldRefloat;
  conversion?: boolean;
}

export function newJob(key: JobKey, kind: RefloatWriteKind, title: string, source: string, changes: ProposedChange[], extra: Partial<RefloatJob> = {}): RefloatJob {
  return { key, kind, title, source, changes, selected: new Set(changes.map((c) => c.field)), ...extra };
}

/** Keep the rider's unticks when a plan is rebuilt (e.g. the torque conversion toggled). */
export function keepSelection(prev: RefloatJob | undefined, next: RefloatJob): RefloatJob {
  if (!prev) return next;
  const unticked = new Set(prev.changes.map((c) => c.field).filter((f) => !prev.selected.has(f)));
  next.selected = new Set(next.changes.map((c) => c.field).filter((f) => !unticked.has(f)));
  return next;
}

export const selectedChanges = (job: RefloatJob) => job.changes.filter((c) => job.selected.has(c.field));

export const versionText = (v: Version | null | undefined) => (v ? v.join('.') : 'unknown version');

/** A Refloat value the way a rider reads it: On/Off, option names, units. */
export function fmtRefloat(defs: ConfigDefs | undefined, field: string, v: ConfigValue | undefined): string {
  if (v === undefined || v === '') return '—';
  const p = defs?.params[field];
  const s = describeValue(p, v);
  const unit = p?.suffix && typeof v === 'number' && p.type !== CFG.ENUM && p.type !== CFG.BOOL ? p.suffix.trim() : '';
  return unit ? `${s} ${unit}` : s;
}

// Carry-over offers the rider has dismissed or already applied, per backup.
const DISMISSED = 'board-check.carry-done.';

export function carryDismissed(backupId: string): boolean {
  try {
    return localStorage.getItem(DISMISSED + backupId) === '1';
  } catch {
    return false;
  }
}

export function dismissCarry(backupId: string) {
  try {
    localStorage.setItem(DISMISSED + backupId, '1');
  } catch {
    /* private mode: it shows again next visit */
  }
}

/** A file name without its extension, for an imported tune's fallback name. */
export const baseName = (name: string) => name.replace(/\.[^.]+$/, '') || 'Imported tune';

/** A file name for an exported tune. */
export const tuneFileName = (name: string) => `${name.replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '') || 'tune'}.json`;
