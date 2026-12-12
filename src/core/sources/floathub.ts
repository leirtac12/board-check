/**
 * Parser for the Float Hub documentation post (pev.dev/t/float-hub-documentation/2406),
 * which publishes the controller, motor, battery and cell tables Float Hub uses.
 * Pure: no network. scripts/sync-floathub.ts fetches the post and writes
 * src/core/data/floathub.json with the result.
 *
 * Columns are found by header text, not position, so a reordered or added
 * column does not shift values. A missing required column throws: the sync
 * then fails loudly instead of producing wrong data.
 */

export interface Range3 {
  min: number;
  max: number;
  margin: number;
}

export interface FhController {
  name: string;
  sampleRateHz: number;
  ratedMaxA: number;
  /** Suggested max input voltage; null = "Firmware Max". */
  maxInputV: number | null;
  defaultMotor: string;
  defaultBattery: string;
  tireDiameterMm: number;
}

export interface FhMotor {
  name: string;
  currentMaxA: number;
  poles: number;
  /** mΩ */
  resistance: Range3;
  /** µH */
  inductance: Range3;
  inductanceDiff: Range3 | null;
  /** mWb */
  fluxLinkage: Range3;
}

export interface FhBattery {
  category: string;
  name: string;
  cellType: string;
  series: number;
  parallel: number;
}

export interface FhCell {
  name: string;
  dischargeMaxA: number;
  capacityAh: number;
}

export interface FhSection {
  title: string;
  text: string;
}

export interface FloatHubData {
  /** "LAST UPDATED" line, e.g. "10/26/26". */
  lastUpdated: string | null;
  /** Float Hub app version in that line, e.g. "v0.33.3". */
  appVersion: string | null;
  controllers: FhController[];
  motors: FhMotor[];
  batteries: FhBattery[];
  cells: FhCell[];
  /** Everything between bold headings, for change detection of the prose rules. */
  sections: FhSection[];
}

export class FloatHubParseError extends Error {}

/** Markdown cell → plain text: drops bold/italic markers and backslash escapes. */
export function cleanCell(s: string): string {
  return s.replace(/\*+/g, '').replace(/\\([\-\[\]_*])/g, '$1').trim();
}

function num(s: string, what: string): number {
  const v = Number(cleanCell(s).replace(/,/g, ''));
  if (!Number.isFinite(v)) throw new FloatHubParseError(`${what}: '${s}' is not a number`);
  return v;
}

function range3(s: string, what: string): Range3 | null {
  const c = cleanCell(s);
  if (c === '-' || c === '') return null;
  const parts = c.split('/').map((x) => x.trim());
  if (parts.length !== 3) throw new FloatHubParseError(`${what}: '${s}' is not 'min / max / margin'`);
  const [min, max, margin] = parts.map((p) => num(p, what)) as [number, number, number];
  if (min > max) throw new FloatHubParseError(`${what}: min ${min} > max ${max}`);
  return { min, max, margin };
}

function parseConfig(s: string, what: string): { series: number; parallel: number } {
  const m = /^(\d+)\s*s\s*(\d+)\s*p$/i.exec(cleanCell(s));
  if (!m) throw new FloatHubParseError(`${what}: '${s}' is not like 20s2p`);
  return { series: Number(m[1]), parallel: Number(m[2]) };
}

interface Table {
  header: string[];
  rows: string[][];
}

function splitRow(line: string): string[] {
  const t = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  // Split on pipes that are not escaped.
  return t.split(/(?<!\\)\|/).map((c) => c.trim());
}

/** The first markdown table after the line matching `heading`. */
function tableAfter(lines: string[], heading: RegExp): Table {
  const start = lines.findIndex((l) => heading.test(l));
  if (start < 0) throw new FloatHubParseError(`heading ${heading} not found`);
  let i = start + 1;
  while (i < lines.length && !lines[i]!.trim().startsWith('|')) i++;
  const header = splitRow(lines[i] ?? '').map(cleanCell);
  const sep = lines[i + 1] ?? '';
  if (!/^\s*\|?\s*:?-{2,}/.test(sep)) throw new FloatHubParseError(`table after ${heading} has no separator row`);
  const rows: string[][] = [];
  for (i += 2; i < lines.length && lines[i]!.trim().startsWith('|'); i++) rows.push(splitRow(lines[i]!));
  if (!rows.length) throw new FloatHubParseError(`table after ${heading} is empty`);
  return { header, rows };
}

function columns<K extends string>(t: Table, want: Record<K, RegExp>, what: string): Record<K, number> {
  const out = {} as Record<K, number>;
  for (const [k, re] of Object.entries(want) as [K, RegExp][]) {
    const i = t.header.findIndex((h) => re.test(h));
    if (i < 0) throw new FloatHubParseError(`${what}: no column matching ${re} (columns: ${t.header.join(', ')})`);
    out[k] = i;
  }
  return out;
}

export function parseFloatHubPost(md: string): FloatHubData {
  const lines = md.replace(/\r\n/g, '\n').split('\n');
  const stamp = /LAST UPDATED:\s*([0-9/]+)\s*-\s*(v[\d.]+)/i.exec(md);

  const ct = tableAfter(lines, /^\*\*Controllers:?\*\*/i);
  const cc = columns(ct, {
    name: /^controller$/i, rate: /sample rate/i, rated: /rated max current/i, vin: /max input voltage/i,
    motor: /default motor/i, battery: /default battery/i, tire: /tire diameter/i,
  }, 'Controllers');
  const controllers = ct.rows.map((r): FhController => {
    const name = cleanCell(r[cc.name]!);
    const vinText = cleanCell(r[cc.vin]!);
    const vinNum = /^(\d+(?:\.\d+)?)/.exec(vinText);
    if (!vinNum && !/firmware max/i.test(vinText)) throw new FloatHubParseError(`Controllers/${name}: max input voltage '${vinText}'`);
    return {
      name,
      sampleRateHz: num(r[cc.rate]!, `${name} sample rate`),
      ratedMaxA: num(r[cc.rated]!, `${name} rated current`),
      maxInputV: vinNum ? Number(vinNum[1]) : null,
      defaultMotor: cleanCell(r[cc.motor]!),
      defaultBattery: cleanCell(r[cc.battery]!),
      tireDiameterMm: num(r[cc.tire]!, `${name} tire`),
    };
  });

  const mt = tableAfter(lines, /^\*\*Motors:?\*\*/i);
  const mc = columns(mt, {
    name: /^motor$/i, current: /current max/i, poles: /poles/i, r: /^resistance/i, l: /^inductance$/i,
    ld: /inductance diff/i, flux: /flux/i,
  }, 'Motors');
  const motors = mt.rows.map((r): FhMotor => {
    const name = cleanCell(r[mc.name]!);
    const need = (s: string, what: string) => {
      const v = range3(s, `${name} ${what}`);
      if (!v) throw new FloatHubParseError(`${name}: ${what} missing`);
      return v;
    };
    return {
      name,
      currentMaxA: num(r[mc.current]!, `${name} current`),
      poles: num(r[mc.poles]!, `${name} poles`),
      resistance: need(r[mc.r]!, 'resistance'),
      inductance: need(r[mc.l]!, 'inductance'),
      inductanceDiff: range3(r[mc.ld]!, `${name} inductance diff`),
      fluxLinkage: need(r[mc.flux]!, 'flux linkage'),
    };
  });

  const bt = tableAfter(lines, /^\*\*Batteries:?\*\*/i);
  const bc = columns(bt, { category: /category/i, name: /^battery$/i, cell: /cell type/i, config: /config/i }, 'Batteries');
  const batteries = bt.rows.map((r): FhBattery => {
    const name = cleanCell(r[bc.name]!);
    return { category: cleanCell(r[bc.category]!), name, cellType: cleanCell(r[bc.cell]!), ...parseConfig(r[bc.config]!, `Batteries/${name}`) };
  });

  const clt = tableAfter(lines, /^\*\*Cell Types:?\*\*/i);
  const clc = columns(clt, { name: /^cell$/i, discharge: /discharge max/i, cap: /capacity/i }, 'Cell Types');
  const cells = clt.rows.map((r): FhCell => {
    const name = cleanCell(r[clc.name]!);
    return { name, dischargeMaxA: num(r[clc.discharge]!, `${name} discharge`), capacityAh: num(r[clc.cap]!, `${name} capacity`) };
  });

  // Sections: split on bold-only heading lines ("**Battery Setup:**", "**- FLOATWHEEL ATOM -**").
  const sections: FhSection[] = [];
  let cur: FhSection = { title: '(intro)', text: '' };
  for (const l of lines) {
    const h = /^\*\*\*?([^*].*?)\*?\*\*\s*$/.exec(l.trim());
    if (h && !/LAST UPDATED/i.test(l)) {
      sections.push(cur);
      cur = { title: h[1]!.replace(/[:\-\s]+$/, '').replace(/^[-\s]+/, ''), text: '' };
    } else if (!/LAST UPDATED/i.test(l)) {
      cur.text += l + '\n';
    }
  }
  sections.push(cur);
  for (const s of sections) s.text = s.text.trim();

  return { lastUpdated: stamp?.[1] ?? null, appVersion: stamp?.[2] ?? null, controllers, motors, batteries, cells, sections };
}

// ------------------------------------------------------------------ resolve

export interface ResolvedBattery {
  label: string;
  series: number;
  parallel: number;
  cell: FhCell;
  /** Where it came from: a battery table row, or built from "20s2p P28A". */
  from: 'table' | 'config';
}

const baseName = (s: string) => s.replace(/\s*\([^)]*\)\s*$/, '').trim().toLowerCase();

/** Find a cell by the battery table's cell type, or by a short hint like "P45B" or "VTC6". */
export function findCell(cells: FhCell[], text: string): FhCell | null {
  const want = baseName(text);
  const exact = cells.find((c) => baseName(c.name) === want);
  if (exact) return exact;
  const token = text.trim().toLowerCase();
  const re = new RegExp(`(^|[\\s/(])${token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[\\s/)])`, 'i');
  const hits = cells.filter((c) => re.test(c.name));
  return hits.length === 1 ? hits[0]! : null;
}

export function findMotor(motors: FhMotor[], text: string): FhMotor | null {
  const t = text.trim().toLowerCase();
  return motors.find((m) => m.name.toLowerCase() === t) ?? motors.find((m) => baseName(m.name) === baseName(text)) ?? null;
}

/**
 * Resolve a controller's "Default Battery" text. Accepts a battery table name
 * ("GT S-Series"), a name with details ("GT (18s2p P42A)"), or a bare
 * configuration ("32s1p P45B"). When the details disagree with the battery
 * table, the table wins and the disagreement is reported.
 */
export function resolveBattery(
  d: Pick<FloatHubData, 'batteries' | 'cells'>,
  text: string,
): { battery: ResolvedBattery | null; issues: string[] } {
  const issues: string[] = [];
  const fromRow = (b: FhBattery): ResolvedBattery | null => {
    const cell = findCell(d.cells, b.cellType);
    if (!cell) {
      issues.push(`battery '${b.name}': cell '${b.cellType}' is not in the cell table`);
      return null;
    }
    return { label: b.name, series: b.series, parallel: b.parallel, cell, from: 'table' };
  };
  const byName = (n: string) => d.batteries.filter((b) => b.name.toLowerCase() === n.trim().toLowerCase());

  const exact = byName(text);
  if (exact.length === 1) return { battery: fromRow(exact[0]!), issues };

  const withDetails = /^(.*?)\s*\((\d+)s(\d+)p\s+([^)]+)\)$/i.exec(text.trim());
  if (withDetails) {
    const [, name, s, p, hint] = withDetails as unknown as [string, string, string, string, string];
    const rows = byName(name);
    if (rows.length === 1) {
      const row = rows[0]!;
      if (row.series !== Number(s) || row.parallel !== Number(p)) {
        issues.push(`'${text}' says ${s}s${p}p but the battery table says ${row.series}s${row.parallel}p for '${row.name}'; using the battery table`);
      }
      const hintCell = findCell(d.cells, hint);
      const rowCell = findCell(d.cells, row.cellType);
      if (hintCell && rowCell && hintCell !== rowCell) {
        issues.push(`'${text}' names cell ${hint} but the battery table says ${row.cellType}; using the battery table`);
      }
      return { battery: fromRow(row), issues };
    }
  }

  const bare = /^(\d+)s(\d+)p\s+(.+)$/i.exec(text.trim());
  if (bare) {
    const cell = findCell(d.cells, bare[3]!);
    if (cell) return { battery: { label: text.trim(), series: Number(bare[1]), parallel: Number(bare[2]), cell, from: 'config' }, issues };
  }
  issues.push(`cannot resolve battery '${text}'`);
  return { battery: null, issues };
}

// ------------------------------------------------------------------ snapshot

/**
 * The parts of the post the parser reads, without its prose: the "LAST UPDATED"
 * stamp, the bold headings and the four tables. This is what the repo keeps
 * (sources/floathub-tables.md); the post's text stays on pev.dev. Prose changes
 * are still caught by the section hashes the sync stores in floathub.json.
 */
export function tablesOnly(md: string, url: string): string {
  const out: string[] = [`<!-- Tables from the Float Hub documentation, ${url}. The post's text is not copied here. -->`];
  let prev: 'table' | 'other' | null = null;
  for (const raw of md.replace(/\r\n/g, '\n').split('\n')) {
    const l = raw.trim();
    const isTable = l.startsWith('|');
    const keep = isTable || /LAST UPDATED/i.test(l) || /^\*\*\*?([^*].*?)\*?\*\*\s*$/.test(l);
    if (!keep) continue;
    if (!(isTable && prev === 'table')) out.push('');
    out.push(raw);
    prev = isTable ? 'table' : 'other';
  }
  return out.join('\n') + '\n';
}
