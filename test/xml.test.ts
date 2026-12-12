import { describe, expect, it } from 'vitest';
import {
  formatVescNumber,
  getNumber,
  getText,
  numericMap,
  parseConfigXml,
  serializeConfigXml,
  withValues,
  XmlFormatError,
} from '../src/core/xml.js';
import { loadXmlConfigs } from '../src/core/index.js';
import { adv1AppXml, adv2RefloatXml, motorXml, refloatXml } from './helpers.js';

describe('config XML', () => {
  it('round-trips the motor fixture byte for byte', () => {
    expect(serializeConfigXml(parseConfigXml(motorXml))).toBe(motorXml);
  });

  it('round-trips the Refloat fixture byte for byte', () => {
    expect(serializeConfigXml(parseConfigXml(refloatXml))).toBe(refloatXml);
  });

  it('round-trips the ADV2 Refloat and ADV1 app config files byte for byte', () => {
    expect(serializeConfigXml(parseConfigXml(adv2RefloatXml))).toBe(adv2RefloatXml);
    expect(serializeConfigXml(parseConfigXml(adv1AppXml))).toBe(adv1AppXml);
  });

  it('round-trips CRLF line endings and self-closing tags', () => {
    const x = '<?xml version="1.0"?>\r\n<MCConfiguration>\r\n    <a>1</a>\r\n    <b/>\r\n</MCConfiguration>\r\n';
    expect(serializeConfigXml(parseConfigXml(x))).toBe(x);
  });

  it('parses every field of the fixtures in order', () => {
    const mc = parseConfigXml(motorXml);
    expect(mc.root).toBe('MCConfiguration');
    expect(mc.fields[0]!.name).toBe('ConfigVersion');
    expect(mc.fields).toHaveLength(212);
    expect(getNumber(mc, 'l_current_max')).toBe(100);
    expect(getNumber(mc, 'l_watt_max')).toBe(1.5e6);
    expect(getNumber(mc, 'bms.limit_mode')).toBe(0);
    expect(getText(mc, 'motor_brand')).toBe('');
    const rf = parseConfigXml(refloatXml);
    expect(rf.root).toBe('CustomConfiguration');
    expect(getText(rf, 'config_name')).toBe('RefloatConfig');
    expect(numericMap(rf).tiltback_hv).toBe(4.3);
  });

  it('changes only the edited values', () => {
    const mc = parseConfigXml(motorXml);
    const out = serializeConfigXml(withValues(mc, { l_abs_current_max: 142.5, si_wheel_diameter: 0.24 }));
    const before = motorXml.split('\n');
    const after = out.split('\n');
    const changed = before.map((l, i) => (l === after[i] ? null : [l.trim(), after[i]!.trim()])).filter(Boolean);
    expect(changed).toEqual([
      ['<l_abs_current_max>150</l_abs_current_max>', '<l_abs_current_max>142.5</l_abs_current_max>'],
      ['<si_wheel_diameter>0.254</si_wheel_diameter>', '<si_wheel_diameter>0.24</si_wheel_diameter>'],
    ]);
  });

  it('refuses to set unknown fields', () => {
    expect(() => withValues(parseConfigXml(motorXml), { not_a_field: 1 })).toThrow(/not in config/);
  });

  it('rejects nested elements, attributes, duplicates and unclosed roots', () => {
    expect(() => parseConfigXml('<R>\n<a><b>1</b></a>\n</R>\n')).toThrow(XmlFormatError);
    expect(() => parseConfigXml('<R>\n<a x="1">1</a>\n</R>\n')).toThrow(XmlFormatError);
    expect(() => parseConfigXml('<R>\n<a>1</a>\n<a>2</a>\n</R>\n')).toThrow(/Duplicate/);
    expect(() => parseConfigXml('<R>\n<a>1</a>\n')).toThrow(/not closed/);
  });

  it('checks the file kinds', () => {
    expect(() => loadXmlConfigs({ mcconf: refloatXml })).toThrow(/MCConfiguration/);
    expect(() => loadXmlConfigs({ refloat: motorXml })).toThrow(/CustomConfiguration/);
    expect(() => loadXmlConfigs({ appconf: motorXml })).toThrow(/APPConfiguration/);
    expect(loadXmlConfigs({ mcconf: motorXml, refloat: refloatXml }).refloat).not.toBeNull();
  });

  it('formats numbers like VESC Tool', () => {
    expect(formatVescNumber(95)).toBe('95');
    expect(formatVescNumber(-35)).toBe('-35');
    expect(formatVescNumber(142.5)).toBe('142.5');
    expect(formatVescNumber(0.24)).toBe('0.24');
    expect(formatVescNumber(0.9)).toBe('0.9');
    expect(formatVescNumber(1.5e6)).toBe('1.5e+06');
    expect(formatVescNumber(0.000289818)).toBe('0.000289818');
    expect(formatVescNumber(22 * 2.9)).toBe('63.8');
  });
});
