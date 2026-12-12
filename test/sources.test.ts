import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { APPCONF_DEFS, MCCONF_DEFS } from '../src/core/defs/index.js';
import { computeSignature, mcconfDefsFor, parseParamsXml, payloadSignature, SUPPORTED_FIRMWARE } from '../src/core/config/defs.js';
import { deserializeConfig, serializeConfig, type ConfigValue } from '../src/core/config/codec.js';
import { identifyRefloatVariant, REFLOAT_VARIANTS } from '../src/core/rules/engine.js';
import { HARDWARE, KNOWN_HARDWARE, boardsForHardware, DEFAULT_RULES } from '../src/core/index.js';
import { evalCondition, parsePair, preprocess } from '../scripts/lib/cpp.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const xml = (f: string) => readFileSync(join(root, 'defs', f), 'utf8');

describe('firmware definitions (generated from VESC Tool)', () => {
  const all = [...MCCONF_DEFS, ...APPCONF_DEFS];

  it('every bundled layout carries its own correct signature', () => {
    for (const d of all) expect(computeSignature(d.serOrder, d.params), d.id).toBe(d.signature);
  });

  it('every bundled layout round-trips its firmware defaults exactly', () => {
    for (const d of all) {
      const values: Record<string, ConfigValue> = {};
      for (const k of d.serOrder) values[k] = d.params[k]!.def ?? 0;
      const raw = serializeConfig(d, values);
      expect(serializeConfig(d, deserializeConfig(d, raw).values), d.id).toEqual(raw);
    }
  });

  it('picks the layout matching the signature the board sent, and nothing else', () => {
    const d = mcconfDefsFor(7, 0)!;
    const raw = serializeConfig(d, Object.fromEntries(d.serOrder.map((k) => [k, d.params[k]!.def ?? 0])));
    expect(payloadSignature(raw)).toBe(1470992211);
    expect(mcconfDefsFor(7, 0, payloadSignature(raw))).toBe(d);
    expect(mcconfDefsFor(7, 0, 12345)).toBeNull();
    expect(SUPPORTED_FIRMWARE).toEqual(expect.arrayContaining(['6.05', '6.06', '7.00', '7.01']));
  });

  it('every rule field exists in every supported motor and app layout', () => {
    for (const r of DEFAULT_RULES.rules) {
      if ((r.target !== 'mcconf' && r.target !== 'appconf') || r.ifPresent || r.kind === 'hallTable') continue;
      for (const d of r.target === 'mcconf' ? MCCONF_DEFS : APPCONF_DEFS) {
        for (const f of r.fields ?? [r.field]) expect(d.params[f], `${r.id}: ${f} in ${d.id}`).toBeDefined();
      }
    }
  });
});

describe('controller hardware limits (generated from bldc hwconf)', () => {
  it('matches the limits checked by hand in the firmware source', () => {
    expect(HARDWARE.ADV200!.vin).toEqual([18, 95]); // hw_adv_core.h, ADV200 branch
    expect(HARDWARE.ADV200!.currentAbs).toEqual([0, 250]);
    expect(HARDWARE.ADV500!.currentAbs).toEqual([0, 320]); // the #else branch
    expect(KNOWN_HARDWARE.Thor400!.vinMax).toBe(147);
    expect(KNOWN_HARDWARE.JetFleetF6_20s!.vinMax).toBe(90);
  });

  it('maps hardware names to boards', () => {
    expect(boardsForHardware('ADV200')).toEqual(expect.arrayContaining(['atom', 'adv1', 'adv2']));
    expect(boardsForHardware('Thor400')).toEqual(['thor400']);
    expect(boardsForHardware('Little_FOCer_V3_1')).toEqual(['little-focer-v3-1']);
    expect(boardsForHardware('JetFleetF6_24s')).toEqual(['jetfleet-f6-24s']);
    expect(boardsForHardware('Nothing')).toEqual([]);
  });
});

describe('mini C preprocessor for hwconf headers', () => {
  const files: Record<string, string> = {
    'hw/a.h': '#ifndef A_H\n#define A_H\n#define BIG\n#define HW_NAME "A" // name\n#include "core.h"\n#endif',
    'hw/b.h': '#define HW_NAME "B"\n#include "core.h"',
    'hw/core.h': [
      '/* limits */',
      '#if defined(BIG) && !defined(SMALL)',
      '#define HW_LIM_VIN 18.0, 95.0',
      '#elif defined(SMALL)',
      '#define HW_LIM_VIN 6.0, 57.0',
      '#else',
      '#define HW_LIM_VIN \\',
      '   11.0, (VMAX)',
      '#define VMAX 72.0',
      '#endif',
    ].join('\n'),
  };
  const read = (p: string) => files[p] ?? null;
  const resolve = (from: string, name: string) => `${from.slice(0, from.lastIndexOf('/'))}/${name}`;

  it('follows defines, includes and #if/#elif/#else branches', () => {
    const a = preprocess('hw/a.h', read, resolve);
    expect(a.macros.get('HW_NAME')).toBe('"A"');
    expect(parsePair(a.macros.get('HW_LIM_VIN'), a.macros)).toEqual([18, 95]);
    const b = preprocess('hw/b.h', read, resolve);
    expect(parsePair(b.macros.get('HW_LIM_VIN'), b.macros)).toEqual([11, 72]);
  });

  it('evaluates conditions like C', () => {
    const m = new Map([['X', '3'], ['Y', '']]);
    expect(evalCondition('defined(X) && X > 2', m)).toBe(1);
    expect(evalCondition('!defined Y || Z', m)).toBe(0);
    expect(() => evalCondition('X ?', m)).toThrow();
  });
});

describe('Refloat layouts (generated from the Refloat repos)', () => {
  const lukash131 = parseParamsXml(xml('refloat_1.3.1_settings.xml'), 'r', 's');
  const dado = parseParamsXml(xml('refloat_dado-1.1.1-adv2_settings.xml'), 'd', 's');

  it('identifies a board by its exact layout signature', () => {
    expect(identifyRefloatVariant(lukash131.serOrder, lukash131.signature)?.id).toBe('refloat-1.3');
    expect(identifyRefloatVariant(dado.serOrder, dado.signature)?.id).toBe('dado-1.1.1-adv2');
  });

  it('reads the voltage unit from the source: per-cell from 1.2, pack volts before and in Dado\'s build', () => {
    const byBuild = (b: string) => REFLOAT_VARIANTS.find((v) => v.builds?.includes(b))?.voltageMode;
    expect(byBuild('lukash/refloat@v1.1.2')).toBe('total');
    expect(byBuild('lukash/refloat@v1.2.0')).toBe('perCellBelow10');
    expect(byBuild('lukash/refloat@v1.3.1')).toBe('perCellBelow10');
    expect(byBuild('surfdado/refloat@adv2_bms')).toBe('total');
  });

  it('an unknown layout is not identified, so Refloat stays read-only', () => {
    expect(identifyRefloatVariant(['kp', 'ki'], 1)).toBeNull();
  });

  it('every known layout has a unique signature', () => {
    const sigs = REFLOAT_VARIANTS.map((v) => v.signature);
    expect(new Set(sigs).size).toBe(sigs.length);
  });
});
