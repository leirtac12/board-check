/**
 * Parser/serializer for the flat config XML that VESC Tool exports
 * (<MCConfiguration> and <CustomConfiguration>).
 *
 * The format is one root element containing one flat element per parameter.
 * We keep the original bytes of every line so that serialize(parse(x)) === x
 * exactly, and only rewrite the value text of fields we change.
 */

export interface XmlField {
  name: string;
  /** Raw text between the tags, still XML-escaped. */
  raw: string;
}

export interface XmlConfig {
  root: string;
  fields: XmlField[];
  /** Internal: original text split into segments for exact round trip. */
  layout: LayoutItem[];
}

type LayoutItem =
  | { kind: 'text'; text: string }
  | { kind: 'field'; index: number; prefix: string; suffix: string };

const FIELD_RE = /^(\s*<([A-Za-z_][\w.\-]*)>)([^<]*)(<\/\2>\s*)$|^(\s*<([A-Za-z_][\w.\-]*)\s*\/>\s*)$/;

export class XmlFormatError extends Error {}

export function parseConfigXml(text: string): XmlConfig {
  const lines = text.split(/(?<=\n)/); // keep line terminators
  const layout: LayoutItem[] = [];
  const fields: XmlField[] = [];
  let root: string | null = null;
  let closed = false;
  const seen = new Set<string>();

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('<?xml')) {
      layout.push({ kind: 'text', text: line });
      continue;
    }
    if (root === null) {
      const m = /^<([A-Za-z_][\w]*)>$/.exec(trimmed);
      if (!m) throw new XmlFormatError(`Expected root element, got: ${trimmed.slice(0, 60)}`);
      root = m[1]!;
      layout.push({ kind: 'text', text: line });
      continue;
    }
    if (trimmed === `</${root}>`) {
      if (closed) throw new XmlFormatError('Root closed twice');
      closed = true;
      layout.push({ kind: 'text', text: line });
      continue;
    }
    if (closed) throw new XmlFormatError(`Content after root end: ${trimmed.slice(0, 60)}`);

    const m = FIELD_RE.exec(line);
    if (!m) throw new XmlFormatError(`Unsupported XML line (nested or attributes?): ${trimmed.slice(0, 80)}`);
    let name: string;
    let raw: string;
    let prefix: string;
    let suffix: string;
    if (m[2] !== undefined) {
      name = m[2];
      prefix = m[1]!;
      raw = m[3]!;
      suffix = m[4]!;
    } else {
      // <name/> — keep the whole line as prefix, value empty; re-serialized
      // identically unless the value is changed.
      name = m[6]!;
      raw = '';
      prefix = m[5]!;
      suffix = '';
    }
    if (seen.has(name)) throw new XmlFormatError(`Duplicate field: ${name}`);
    seen.add(name);
    layout.push({ kind: 'field', index: fields.length, prefix, suffix });
    fields.push({ name, raw });
  }
  if (root === null) throw new XmlFormatError('No root element');
  if (!closed) throw new XmlFormatError(`Root <${root}> not closed`);
  return { root, fields, layout };
}

export function serializeConfigXml(cfg: XmlConfig): string {
  let out = '';
  for (const item of cfg.layout) {
    if (item.kind === 'text') {
      out += item.text;
      continue;
    }
    const f = cfg.fields[item.index]!;
    if (item.suffix === '' && /\/>\s*$/.test(item.prefix)) {
      // self-closing original
      if (f.raw === '') {
        out += item.prefix;
      } else {
        const indent = /^\s*/.exec(item.prefix)![0];
        const eol = /\s*$/.exec(item.prefix)![0].replace(/^[ \t]+/, '');
        out += `${indent}<${f.name}>${f.raw}</${f.name}>${eol}`;
      }
      continue;
    }
    out += item.prefix + f.raw + item.suffix;
  }
  return out;
}

export function xmlUnescape(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&amp;/g, '&');
}

export function xmlEscape(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Look up a field's decoded text value. */
export function getText(cfg: XmlConfig, name: string): string | undefined {
  const f = cfg.fields.find((x) => x.name === name);
  return f === undefined ? undefined : xmlUnescape(f.raw);
}

/** Numeric value of a field, or undefined if absent / not numeric. */
export function getNumber(cfg: XmlConfig, name: string): number | undefined {
  const t = getText(cfg, name);
  if (t === undefined || t.trim() === '') return undefined;
  const n = Number(t);
  return Number.isFinite(n) ? n : undefined;
}

/** Map of field name -> number for every numeric field. */
export function numericMap(cfg: XmlConfig): Record<string, number> {
  const out: Record<string, number> = {};
  for (const f of cfg.fields) {
    const n = Number(xmlUnescape(f.raw));
    if (f.raw.trim() !== '' && Number.isFinite(n)) out[f.name] = n;
  }
  return out;
}

/**
 * Format a number the way VESC Tool writes it (QString::number(double),
 * i.e. %g with 6 significant digits).
 */
export function formatVescNumber(n: number): string {
  if (Number.isInteger(n) && Math.abs(n) < 1e6) return String(n);
  let s = n.toPrecision(6);
  if (s.includes('e')) {
    let [mant, exp] = s.split('e') as [string, string];
    if (mant.includes('.')) mant = mant.replace(/0+$/, '').replace(/\.$/, '');
    const sign = exp.startsWith('-') ? '-' : '+';
    const digits = exp.replace(/^[+-]/, '').padStart(2, '0');
    return `${mant}e${sign}${digits}`;
  }
  if (s.includes('.')) s = s.replace(/0+$/, '').replace(/\.$/, '');
  return s;
}

/** Return a copy of cfg with the given numeric fields replaced. Throws on unknown fields. */
export function withValues(cfg: XmlConfig, values: Record<string, number>): XmlConfig {
  const fields = cfg.fields.map((f) => ({ ...f }));
  for (const [name, value] of Object.entries(values)) {
    const f = fields.find((x) => x.name === name);
    if (!f) throw new Error(`Field not in config: ${name}`);
    f.raw = formatVescNumber(value);
  }
  return { root: cfg.root, fields, layout: cfg.layout };
}
