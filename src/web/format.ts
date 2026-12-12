import type { Finding, Rule } from '../core/rules/types.js';

export function esc(s: unknown): string {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

function trim(n: number, sig = 4): string {
  if (Number.isInteger(n)) return String(n);
  return String(Number(n.toPrecision(sig)));
}

/** A setting's value the way a rider reads it: units, On/Off, percentages, enum names. */
export function fmt(rule: Rule | undefined, v: number | undefined): string {
  if (v === undefined || Number.isNaN(v)) return '—';
  const d = rule?.display;
  if (d?.labels && d.labels[String(v)] !== undefined) return d.labels[String(v)]!;
  if (rule?.enumNames && Number.isInteger(v) && rule.enumNames[v]) return rule.enumNames[v]!;
  if (d?.percent) return `${trim(v * 100, 3)}%`;
  const scaled = v * (d?.scale ?? 1);
  const s = d?.decimals !== undefined ? scaled.toFixed(d.decimals) : trim(scaled, 5);
  if (rule?.transform) return s; // handled by fmtRefloatVolt
  if (!d?.unit) return s;
  if (d.unit === 'deg') return `${s}°`;
  const unit = d.unit.replace('mOhm', 'mΩ').replace('uH', 'µH').replace(/^C$/, '°C').replace('deg/s', '°/s');
  return `${s} ${unit}`;
}

/** Refloat tiltback values: stored as V/cell (<10) or pack volts. */
function fmtRefloatVolt(stored: number, perCell: number): string {
  return stored >= 10 ? `${trim(stored, 4)} V (${trim(perCell, 3)} V/cell)` : `${trim(perCell, 3)} V/cell`;
}

export function fmtCurrent(f: Finding): string {
  if (f.compared && f.current !== undefined) return fmtRefloatVolt(f.current, f.compared.current);
  if (f.rule.kind === 'bitClear' && f.current !== undefined) return ((f.current >> (f.rule.bit ?? 0)) & 1) === 1 ? 'On' : 'Off';
  return fmt(f.rule, f.current);
}

export function fmtExpected(f: Finding): string {
  const r = f.rule;
  if (f.compared && f.expected !== undefined) {
    const e = fmtRefloatVolt(f.expected, f.compared.expected);
    return r.acceptMin !== undefined && r.acceptMax !== r.acceptMin ? `${e} (${r.acceptMin}–${r.acceptMax} V/cell is fine)` : e;
  }
  if (r.kind === 'equals' && f.status === 'ok' && typeof r.acceptMin === 'number' && typeof r.acceptMax === 'number') {
    return `${fmt(r, r.acceptMin)} to ${fmt(r, r.acceptMax)}`;
  }
  if (r.kind === 'equals' && f.status === 'ok' && r.limit) return limitText(r, f.expected);
  if (r.kind === 'equals') return fmt(r, f.expected);
  if (r.kind === 'range' && f.min !== undefined && f.max !== undefined) {
    return f.min === f.max ? fmt(r, f.min) : `${fmt(r, f.min)} to ${fmt(r, f.max)}`;
  }
  if (r.kind === 'bitClear') return 'Off';
  return '';
}

/** "60 A or less", "59.4 V or more", "-35 A or gentler". */
export function limitText(r: Rule, v: number | undefined): string {
  const s = fmt(r, v);
  if (r.limit === 'max') return `${s} or less`;
  if (r.limit === 'min') return `${s} or more`;
  if (r.limit === 'absMax') return `${s} or gentler`;
  return s;
}

export const SOURCE_LINKS: Record<string, { label: string; url?: string }> = {
  floathub: { label: 'Float Hub docs', url: 'https://pev.dev/t/float-hub-documentation/2406' },
  refloat: { label: 'Refloat', url: 'https://github.com/lukash/refloat' },
  vesc_fw: { label: 'VESC firmware source code', url: 'https://github.com/vedderb/bldc' },
  imu_datasheet: { label: 'Motion sensor datasheets (Bosch BMI160, ST LSM6DS3)' },
  floatwheel: { label: 'Floatwheel product pages', url: 'https://floatwheel.co' },
  rider: { label: 'The tire size you entered' },
  consistency: { label: 'Board Check safety check (compares your own settings with each other)' },
  observation: { label: 'Refloat defaults', url: 'https://github.com/lukash/refloat' },
};

export function relTime(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}
