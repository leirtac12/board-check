/**
 * Export decoded configs as VESC Tool compatible XML (the same flat format
 * VESC Tool writes, importable via its "Load XML" menus). VESC Tool matches
 * fields by name on import, so field order does not matter.
 */
import { formatVescNumber, xmlEscape } from '../xml.js';
import type { ConfigValue } from './codec.js';
import type { ConfigDefs } from './defs.js';

const VT_CONFIG_VERSION = 4;

export function configToXml(
  root: 'MCConfiguration' | 'CustomConfiguration' | 'APPConfiguration',
  defs: ConfigDefs,
  values: Record<string, ConfigValue>,
): string {
  const lines = ['<?xml version="1.0" encoding="UTF-8"?>', `<${root}>`, `    <ConfigVersion>${VT_CONFIG_VERSION}</ConfigVersion>`];
  if (root === 'CustomConfiguration') lines.push('    <config_name>RefloatConfig</config_name>');
  for (const name of defs.serOrder) {
    const v = values[name];
    if (v === undefined) continue;
    const text = typeof v === 'string' ? xmlEscape(v) : formatVescNumber(v);
    lines.push(`    <${name}>${text}</${name}>`);
  }
  lines.push(`</${root}>`, '');
  return lines.join('\n');
}
