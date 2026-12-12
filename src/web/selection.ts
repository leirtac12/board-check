import type { Fix } from '../core/rules/types.js';

/** One key per suggestion (rule), not per setting: two rules may suggest different values for one setting. */
export const fixKey = (f: Pick<Fix, 'ruleId'>) => f.ruleId;

const sameSetting = (a: Fix, b: Fix) => a.target === b.target && a.field === b.field;

/**
 * Tick or untick a suggestion. Ticking one alternative for a setting unticks
 * the others, so at most one value per setting is ever selected.
 */
export function toggleSelection(selected: Set<string>, all: Fix[], key: string, on: boolean): Set<string> {
  const next = new Set(selected);
  if (!on) {
    next.delete(key);
    return next;
  }
  const fix = all.find((f) => fixKey(f) === key);
  if (!fix) return next;
  for (const other of all) if (other !== fix && sameSetting(other, fix)) next.delete(fixKey(other));
  next.add(key);
  return next;
}

/** The selected fixes, guaranteed to contain at most one per setting. */
export function selectedFixes(selected: Set<string>, all: Fix[]): Fix[] {
  const out: Fix[] = [];
  for (const f of all) {
    if (!selected.has(fixKey(f))) continue;
    if (out.some((o) => sameSetting(o, f))) continue;
    out.push(f);
  }
  return out;
}
