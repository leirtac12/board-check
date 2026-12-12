import type { Profile } from './profile.js';
import type { AuditResult, Finding, Fix, Rule } from './rules/types.js';
import { DEFAULT_RULES } from './rules/engine.js';

export interface ReportContext {
  title: string;
  /** e.g. "offline: fixtures/atom_motor.xml" or "BLE: VESC 7.00, hw ADV200". */
  origin: string;
  profile: Profile;
  sources?: Record<string, string>;
}

function num(n: number | undefined, rule?: Rule): string {
  if (n === undefined) return '-';
  const d = rule?.display;
  const scaled = n * (d?.scale ?? 1);
  let s: string;
  if (d?.decimals !== undefined) s = scaled.toFixed(d.decimals);
  else s = Number(scaled.toPrecision(6)).toString();
  if (rule?.enumNames && Number.isInteger(n) && rule.enumNames[n]) s += ` (${rule.enumNames[n]})`;
  return d?.unit && !rule?.transform ? `${s} ${d.unit}` : s;
}

/** Value as stored, plus the per-cell view for transformed Refloat voltages. */
function shown(n: number | undefined, f: Finding, which: 'current' | 'expected'): string {
  const base = num(n, f.rule);
  if (!f.compared) return base;
  const pc = f.compared[which];
  return n !== undefined && Math.abs(pc - n) > 1e-9 ? `${base} (${Number(pc.toPrecision(4))} ${f.compared.unit})` : `${base} ${f.compared.unit}`;
}

function table(rows: string[][], header: string[]): string {
  const all = [header, ...rows];
  const widths = header.map((_, i) => Math.max(...all.map((r) => (r[i] ?? '').length)));
  const line = (r: string[]) => r.map((c, i) => (i === r.length - 1 ? c : c.padEnd(widths[i]!))).join('  ').trimEnd();
  return [line(header), widths.map((w) => '-'.repeat(w)).join('  '), ...rows.map(line)].join('\n');
}

const SEV_ORDER = { error: 0, warn: 1, info: 2 } as const;
const TAG = { error: 'ERROR', warn: 'WARN ', info: 'INFO ' } as const;
const PROBLEM = ['fail', 'conflict', 'missing'];

function fixRows(res: AuditResult, fixes: Fix[]): string[][] {
  return fixes.map((fx) => {
    const f = res.findings.find((x) => x.rule.id === fx.ruleId)!;
    const field = fx.target === 'mcconf' ? fx.field : `refloat.${fx.field}`;
    return [field, shown(fx.from, f, 'current'), shown(fx.to, f, 'expected'), f.rule.source, fx.ruleId];
  });
}

function expectation(f: Finding): string {
  const r = f.rule;
  switch (r.kind) {
    case 'equals': {
      let e = f.expected !== undefined ? shown(f.expected, f, 'expected') : '?';
      if (r.limit === 'max') e += ' or less';
      else if (r.limit === 'min') e += ' or more';
      else if (r.limit === 'absMax') e += ' or gentler';
      return r.acceptMin !== undefined ? `${e}, accepted ${r.acceptMin}..${r.acceptMax}${f.compared ? ' ' + f.compared.unit : ''}` : e;
    }
    case 'range':
      if (f.min !== undefined && f.min === f.max) return num(f.min, r);
      return `${num(f.min, r)} .. ${num(f.max, r)}`;
    case 'bitClear':
      return `bit ${r.bit} clear`;
    case 'note':
      return `noted at >= ${r.atLeast}`;
    default:
      return '';
  }
}

function findingLine(f: Finding): string[] {
  const sev = f.status === 'caution' || f.status === 'note' ? 'info' : f.rule.severity;
  const label =
    f.status === 'caution' ? 'CAUTION' : f.status === 'note' ? 'NOTE' : f.fix ? 'FIX' : f.status === 'fail' ? 'CHECK' : f.status.toUpperCase();
  const head = `[${TAG[sev]}] ${label.padEnd(7)}`;
  const lines: string[] = [];
  if (['chain', 'hallTable', 'anyNonZero', 'refloatUnits'].includes(f.rule.kind) || f.current === undefined) {
    lines.push(`${head} ${f.rule.field}: ${f.message}  [${f.rule.id}]`);
  } else {
    lines.push(`${head} ${f.rule.field} = ${shown(f.current, f, 'current')}  (expected ${expectation(f)})  [${f.rule.id}]`);
  }
  lines.push(`        ${f.rule.rationale}`);
  if (f.rule.setup && (f.status === 'fail' || f.status === 'caution')) lines.push(`        -> Setup to run: ${f.rule.setup}`);
  return lines;
}

export function formatReport(res: AuditResult, ctx: ReportContext): string {
  const out: string[] = [];
  const p = ctx.profile;
  const enabledFindings = res.findings.filter((f) => f.enabled);
  const problems = enabledFindings.filter((f) => PROBLEM.includes(f.status));
  const count = (sev: string) => problems.filter((f) => f.rule.severity === sev).length;
  const loaded = new Set(enabledFindings.filter((f) => f.status !== 'not-loaded').map((f) => f.rule.target));

  out.push(`== ${ctx.title} ==`);
  out.push(`Source:  ${ctx.origin}`);
  out.push(
    `Profile: ${p.board.name}; ${p.board.motorName} motor (max ${p.board.motorMaxA} A); controller rated ${p.board.controllerRatedA} A; ` +
      `pack ${p.pack.cells}S${p.pack.parallel}P ${p.pack.cellName} (${p.pack.cellMaxDischargeA} A/cell` +
      `${p.pack.capacityAh !== undefined ? `, ${p.pack.capacityAh * p.pack.parallel} Ah` : ''}); tire ${p.board.tireDiameterMm} mm`,
  );
  out.push(
    `Configs: motor ${loaded.has('mcconf') ? 'yes' : 'no'}, Refloat ${
      loaded.has('refloat') ? (res.refloatVariant ? res.refloatVariant.label : 'UNKNOWN BUILD (check only, no writes)') : 'no'
    }, app/IMU ${loaded.has('appconf') ? 'yes' : 'no'}`,
  );
  out.push('');
  out.push(
    `Summary: ${count('error')} error, ${count('warn')} warn, ${count('info')} info; ` +
      `${res.fixes.length} change(s) proposed; ` +
      `${enabledFindings.filter((f) => f.status === 'needs-device').length} check(s) need the connected board.`,
  );

  out.push('');
  out.push('-- Proposed changes (enabled rules) --');
  out.push(res.fixes.length ? table(fixRows(res, res.fixes), ['field', 'current', 'new', 'source', 'rule']) : '(none)');

  const listed = [...problems, ...enabledFindings.filter((f) => f.status === 'caution' || f.status === 'note')].sort(
    (a, b) => SEV_ORDER[a.rule.severity] - SEV_ORDER[b.rule.severity],
  );
  out.push('');
  out.push('-- Findings --');
  if (!listed.length) out.push('(none)');
  for (const f of listed) out.push(...findingLine(f));

  const needs = enabledFindings.filter((f) => f.status === 'needs-device');
  out.push('');
  out.push('-- Needs the connected board (phase 2) --');
  out.push(needs.length ? needs.map((f) => `${f.rule.field}: ${f.message}. ${f.rule.rationale}`).join('\n') : '(none)');

  out.push('');
  out.push('-- Consistency --');
  for (const f of enabledFindings.filter((x) => x.rule.kind === 'chain')) {
    const after = res.consistencyAfter.find((x) => x.rule.id === f.rule.id);
    out.push(`${f.rule.id}`);
    for (const c of f.chain ?? []) {
      out.push(`  ${c.label.padEnd(44)} ${c.value !== undefined ? num(c.value) + ' V' : ''}${c.skipped ? `  (${c.skipped}, skipped)` : ''}`);
    }
    out.push(`  current config:  ${f.status.toUpperCase()} - ${f.message}`);
    if (after) out.push(`  after changes:   ${after.status.toUpperCase()} - ${after.message}`);
  }

  out.push('');
  out.push('-- Board-specific values (belong to this board only; never copy them to or from another board) --');
  if (!res.boardUnique.length) out.push('(none loaded)');
  const groups = [...new Set(res.boardUnique.map((b) => b.group))];
  for (const g of groups) {
    const vals = res.boardUnique.filter((b) => b.group === g);
    out.push(`${g.label}: ${vals.map((b) => `${b.field}=${b.value}`).join(', ')}`);
    out.push(`        If wrong: ${g.setup}`);
  }

  out.push('');
  out.push('-- Optional rules (off by default) that would change something --');
  const opt = res.findings.filter((f) => !f.enabled && f.status === 'fail');
  if (!opt.length) out.push('(none)');
  for (const f of opt) {
    out.push(`${f.rule.id.padEnd(30)} ${f.rule.field} ${shown(f.current, f, 'current')} -> ${expectation(f)}`);
    out.push(`        ${f.rule.rationale}`);
  }

  const ok = enabledFindings.filter((f) => f.status === 'ok' && f.rule.kind !== 'chain');
  out.push('');
  out.push(`-- Passing checks (${ok.length}) --`);
  out.push(ok.map((f) => (f.current !== undefined ? `${f.rule.field} = ${shown(f.current, f, 'current')}` : `${f.rule.field}: ${f.message}`)).join('\n'));

  out.push('');
  out.push('-- Sources --');
  const used = new Set(res.findings.filter((f) => f.status !== 'not-loaded').map((f) => f.rule.source));
  for (const [k, v] of Object.entries(ctx.sources ?? DEFAULT_RULES.sources)) if (used.has(k)) out.push(`${k}: ${v}`);
  return out.join('\n');
}
