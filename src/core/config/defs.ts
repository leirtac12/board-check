/**
 * Config definitions (one per firmware version / Refloat build) and a parser
 * for VESC Tool's "params XML" format, which is what Refloat sends from the
 * board. Signatures use VESC Tool's algorithm (ConfigParams::getSignature).
 */
import { crc32c } from '../protocol/crc.js';
import { APPCONF_DEFS, MCCONF_DEFS } from '../defs/index.js';

/** VESC Tool CFG_T_* */
export const CFG = { UNDEFINED: 0, DOUBLE: 1, INT: 2, QSTRING: 3, ENUM: 4, BOOL: 5, BITFIELD: 6 } as const;
/** VESC Tool VESC_TX_* */
export const TX = { UNDEFINED: 0, UINT8: 1, INT8: 2, UINT16: 3, INT16: 4, UINT32: 5, INT32: 6, DOUBLE16: 7, DOUBLE32: 8, DOUBLE32_AUTO: 9 } as const;

export interface ParamDef {
  type: number;
  vTx: number;
  scale?: number;
  enumNames?: string[];
  longName?: string;
  suffix?: string;
  minDouble?: number;
  maxDouble?: number;
  minInt?: number;
  maxInt?: number;
  /** Firmware default value (from the definitions). */
  def?: number | string;
}

export interface ConfigDefs {
  id: string;
  source: string;
  signature: number;
  serOrder: string[];
  params: Record<string, ParamDef>;
  /**
   * Where VESC Tool shows each field: [group, subgroup, section]. From the XML's
   * <Grouping>, which VESC Tool uses to build its pages (desktop: a sidebar page
   * per group, a tab per subgroup; phone app: two drop-downs). Section is the
   * "::sep::" heading inside the tab, or "" if none.
   */
  nav?: Record<string, [string, string, string]>;
  /** Tabs (subgroups) of each group, in VESC Tool's order. */
  tabs?: Record<string, string[]>;
}

const MCCONF: ConfigDefs[] = MCCONF_DEFS;
const APPCONF: ConfigDefs[] = APPCONF_DEFS;

export function firmwareKey(major: number, minor: number): string {
  return `${major}.${String(minor).padStart(2, '0')}`;
}

/**
 * Bundled definitions for a firmware version. A version can have more than one
 * layout (VESC Tool updated it during a beta): pass the signature the board
 * sent to get the matching one. Without a signature, the newest layout.
 */
function pick(list: ConfigDefs[], kind: string, major: number, minor: number, signature?: number): ConfigDefs | null {
  const id = `${kind}-${firmwareKey(major, minor)}`;
  const all = list.filter((d) => d.id === id);
  if (signature !== undefined) return all.find((d) => d.signature === signature) ?? null;
  // The index lists "mcconf-7.01.json" (current) before "mcconf-7.01@<sig>.json" (kept older layouts).
  return all[0] ?? null;
}

export function mcconfDefsFor(major: number, minor: number, signature?: number): ConfigDefs | null {
  return pick(MCCONF, 'mcconf', major, minor, signature);
}

export function appconfDefsFor(major: number, minor: number, signature?: number): ConfigDefs | null {
  return pick(APPCONF, 'appconf', major, minor, signature);
}

/** The signature at the start of a config payload. */
export function payloadSignature(raw: Uint8Array): number | undefined {
  return raw.length >= 4 ? ((raw[0]! << 24) | (raw[1]! << 16) | (raw[2]! << 8) | raw[3]!) >>> 0 : undefined;
}

export const SUPPORTED_FIRMWARE = [...new Set(MCCONF.map((d) => d.id.replace('mcconf-', '')))].sort();

/** Signature exactly as VESC Tool computes it. */
export function computeSignature(serOrder: string[], params: Record<string, ParamDef>): number {
  let s = '';
  for (const name of serOrder) {
    s += name;
    const p = params[name];
    if (p) {
      s += String(p.type) + String(p.vTx);
      for (const e of p.enumNames ?? []) s += e;
    }
  }
  return crc32c(new TextEncoder().encode(s));
}

// ---- Minimal XML reader for the params-XML format -------------------------

interface XNode {
  name: string;
  children: XNode[];
  text: string;
}

function decodeEntities(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&amp;/g, '&');
}

/** Parses element structure and text; ignores attributes, comments and processing instructions. */
function parseXmlTree(xml: string): XNode {
  const root: XNode = { name: '#root', children: [], text: '' };
  const stack: XNode[] = [root];
  const re = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[([\s\S]*?)\]\]>|<(\/?)([A-Za-z_][\w.:-]*)([^>]*?)(\/?)>|([^<]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml))) {
    const top = stack[stack.length - 1]!;
    if (m[1] !== undefined) {
      top.text += m[1];
    } else if (m[3] !== undefined) {
      if (m[2] === '/') {
        if (top.name !== m[3]) throw new Error(`XML: unexpected </${m[3]}> inside <${top.name}>`);
        stack.pop();
      } else {
        const node: XNode = { name: m[3], children: [], text: '' };
        top.children.push(node);
        if (m[5] !== '/') stack.push(node);
      }
    } else if (m[6] !== undefined) {
      top.text += decodeEntities(m[6]);
    }
  }
  if (stack.length !== 1) throw new Error(`XML: <${stack[stack.length - 1]!.name}> not closed`);
  return root;
}

const child = (n: XNode, name: string) => n.children.find((c) => c.name === name);

/** Parse a VESC Tool params XML (e.g. Refloat's settings, as sent by the board). */
export function parseParamsXml(xml: string, id: string, source: string): ConfigDefs {
  const tree = parseXmlTree(xml);
  const top = tree.children.find((c) => c.name === 'ConfigParams');
  if (!top) throw new Error('Not a VESC Tool params XML (no <ConfigParams>)');
  const paramsNode = child(top, 'Params');
  const serNode = child(top, 'SerOrder');
  if (!paramsNode || !serNode) throw new Error('Params XML is missing <Params> or <SerOrder>');
  const params: Record<string, ParamDef> = {};
  for (const p of paramsNode.children) {
    const get = (tag: string) => child(p, tag)?.text;
    const def: ParamDef = { type: Number(get('type') ?? 0), vTx: Number(get('vTx') ?? 0) };
    const scale = get('vTxDoubleScale');
    if (scale !== undefined) def.scale = Number(scale);
    const enums = p.children.filter((c) => c.name === 'enumNames').map((c) => c.text);
    if (enums.length) def.enumNames = enums;
    const ln = get('longName');
    if (ln) def.longName = ln.trim();
    const sf = get('suffix');
    if (sf) def.suffix = sf.trim();
    for (const k of ['minDouble', 'maxDouble', 'minInt', 'maxInt'] as const) {
      const v = get(k);
      if (v !== undefined) def[k] = Number(v);
    }
    const dv = def.type === CFG.DOUBLE ? get('valDouble') : def.type === CFG.QSTRING ? get('valString') : get('valInt');
    if (dv !== undefined) def.def = def.type === CFG.QSTRING ? dv : Number(dv);
    params[p.name] = def;
  }
  const serOrder = serNode.children.filter((c) => c.name === 'ser').map((c) => c.text);
  for (const s of serOrder) if (!params[s]) throw new Error(`Serialized field ${s} has no definition`);
  const g = parseGrouping(child(top, 'Grouping'));
  return { id, source, signature: computeSignature(serOrder, params), serOrder, params, ...(g ? { nav: g.nav, tabs: g.tabs } : {}) };
}

function parseGrouping(g: XNode | undefined): { nav: NonNullable<ConfigDefs['nav']>; tabs: NonNullable<ConfigDefs['tabs']> } | undefined {
  if (!g) return undefined;
  const nav: Record<string, [string, string, string]> = {};
  const tabs: Record<string, string[]> = {};
  for (const group of g.children.filter((c) => c.name === 'group')) {
    const gName = child(group, 'groupName')?.text.trim() ?? '';
    tabs[gName] = [];
    for (const sub of group.children.filter((c) => c.name === 'subgroup')) {
      const sName = child(sub, 'subgroupName')?.text.trim() ?? '';
      tabs[gName]!.push(sName);
      let section = '';
      for (const prm of child(sub, 'subgroupParams')?.children ?? []) {
        const t = prm.text.trim();
        if (t.startsWith('::sep::')) section = t.slice(7).trim();
        else if (t && !nav[t]) nav[t] = [gName, sName, section];
      }
    }
  }
  return Object.keys(nav).length ? { nav, tabs } : undefined;
}

/** Like parseParamsXml, keeping only serialized fields: the compact form bundled for firmware configs. */
export function compactDefs(xml: string, id: string, source: string): ConfigDefs {
  const d = parseParamsXml(xml, id, source);
  const nav = d.nav && Object.fromEntries(d.serOrder.filter((k) => d.nav![k]).map((k) => [k, d.nav![k]!]));
  return { ...d, params: Object.fromEntries(d.serOrder.map((k) => [k, d.params[k]!])), ...(nav ? { nav } : {}) };
}
