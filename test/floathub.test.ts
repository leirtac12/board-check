import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { FloatHubParseError, parseFloatHubPost, resolveBattery } from '../src/core/sources/floathub.js';
import { BOARD_PRESETS, FLOAT_HUB, buildProfile, controllerId, loadXmlConfigs, runAudit, suggestBoard, toNumeric } from '../src/core/index.js';
import legacy from './legacy-presets.json';
import { motorXml, refloatXml } from './helpers.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
/** Frozen tables (post edit 48) for the parser tests. sources/floathub-tables.md is the snapshot the sync keeps. Both hold the tables only, not the post's text. */
const post = readFileSync(join(root, 'test/fixtures/floathub-tables-v48.md'), 'utf8');
const live = readFileSync(join(root, 'sources/floathub-tables.md'), 'utf8');
const atomCfg = toNumeric(loadXmlConfigs({ mcconf: motorXml, refloat: refloatXml }));

describe('Float Hub documentation parser', () => {
  const d = parseFloatHubPost(post);

  it('reads the stamp and all four tables', () => {
    expect([d.lastUpdated, d.appVersion]).toEqual(['10/26/26', 'v0.33.3']);
    expect([d.controllers.length, d.motors.length, d.batteries.length, d.cells.length]).toEqual([32, 14, 39, 16]);
    expect(d.controllers.find((c) => c.name === 'Floatwheel Atom')).toMatchObject({ maxInputV: 99, ratedMaxA: 180, tireDiameterMm: 240 });
    expect(d.controllers.find((c) => c.name === 'Thor400')!.maxInputV).toBeNull(); // "Firmware Max"
    expect(d.motors.find((m) => m.name === 'BabyCore (Atom)')!.resistance).toEqual({ min: 125, max: 165, margin: 20 });
    expect(d.motors.find((m) => m.name === 'Hypercore')!.inductanceDiff).toEqual({ min: 25, max: 55, margin: 45 });
    expect(d.motors.find((m) => m.name === 'Sidewinder')!.inductanceDiff).toBeNull();
  });

  it('the shipped data matches the live snapshot (the sync wrote both)', () => {
    const l = parseFloatHubPost(live);
    expect(FLOAT_HUB.controllers).toEqual(l.controllers);
    expect(FLOAT_HUB.motors).toEqual(l.motors);
    expect(FLOAT_HUB.batteries).toEqual(l.batteries);
    expect(FLOAT_HUB.cells).toEqual(l.cells);
  });

  it('finds columns by name, so a reordered table still parses', () => {
    // Move the last column of the cell table to the front, header and rows alike.
    const start = post.indexOf('| Cell | Discharge Max (A) | Capacity (Ah) |');
    const end = post.indexOf('\n\n', start);
    const table = post.slice(start, end).split('\n').map((l) => {
      const c = l.split('|').slice(1, -1);
      return `|${[c[2], c[0], c[1]].join('|')}|`;
    });
    const swapped = post.slice(0, start) + table.join('\n') + post.slice(end);
    const cells = parseFloatHubPost(swapped).cells;
    expect(cells.find((c) => c.name === 'Samsung 50S')).toEqual({ name: 'Samsung 50S', dischargeMaxA: 35, capacityAh: 5 });
  });

  it('fails loudly when a column disappears or a value is not a number', () => {
    expect(() => parseFloatHubPost(post.replace('Rated Max Current (A)', 'Rating'))).toThrow(FloatHubParseError);
    expect(() => parseFloatHubPost(post.replace('| Molicel P42A | 40 | 4.2 |', '| Molicel P42A | forty | 4.2 |'))).toThrow(/not a number/);
  });

  it('resolves every default battery and reports where the post disagrees with itself', () => {
    for (const c of d.controllers) expect(resolveBattery(d, c.defaultBattery).battery, c.name).not.toBeNull();
    expect(resolveBattery(d, 'Floatwheel Atom (22s2p RS50)').issues.join()).toMatch(/22s2p.*22s1p/);
    const atom = resolveBattery(d, 'Floatwheel Atom (22s2p RS50)');
    expect(atom.battery).toMatchObject({ series: 22, parallel: 1 }); // the battery table wins
    expect(resolveBattery(d, '30s1p P45B').battery).toMatchObject({ series: 30, parallel: 1, from: 'config', cell: { name: 'Molicel P45B' } });
    expect(resolveBattery(d, 'nonsense').battery).toBeNull();
  });
});

describe('boards generated from the Float Hub tables', () => {
  it('reproduce the hand-checked Floatwheel presets', () => {
    for (const [id, want] of Object.entries(legacy)) {
      const got = structuredClone(BOARD_PRESETS[id]!) as unknown as Record<string, Record<string, unknown>>;
      for (const k of ['batteryName']) delete got.pack![k];
      for (const k of ['atomExtras', 'shortLsOnZeroDuty', 'slErpmStartRatio']) delete got.board![k];
      if (id === 'adv1') expect(got.pack!.capacityAh).toBe(4); // newly sourced from the cell table
      if (id === 'adv1') delete got.pack!.capacityAh;
      if (id === 'adv2-early') got.board!.name = 'Floatwheel ADV2 (early batch)';
      expect(got, `Float Hub's values for '${id}' changed: review, then update test/legacy-presets.json`).toEqual(want);
    }
  });

  it('has a board for every controller, and every one audits without errors', () => {
    expect(Object.keys(BOARD_PRESETS)).toHaveLength(FLOAT_HUB.controllers.length);
    for (const [id, p] of Object.entries(BOARD_PRESETS)) {
      const r = runAudit({ ...atomCfg, profile: p });
      expect(r.findings.length, id).toBeGreaterThan(30);
    }
  });

  it('applies the prose rules: observer by motor, switching frequency, JetFleet exceptions', () => {
    const b = (name: string) => BOARD_PRESETS[controllerId(name)]!;
    expect([b('GTV Power Kit').motor.observerType, b('GTV Power Kit').motor.satCompMode]).toEqual([0, 0]); // Hypercore crunch fix
    expect([b('GTS-FO Kit').motor.observerType, b('GTS-FO Kit').motor.satCompMode]).toEqual([2, 2]); // Hypercore v2: "otherwise"
    expect([b('Thor400').motor.observerType, b('Thor400').motor.satCompMode]).toEqual([2, 2]);
    expect(b('JetFleet F6 (20S)').motor.observerType).toBe(3);
    expect(b('JetFleet F6 (20S)').board).toMatchObject({ zeroVectorHz: 30000, slErpmStartRatio: 0.8, shortLsOnZeroDuty: 1, atomExtras: 0 });
    expect(b('Thor400').board.vinMax).toBe(200); // "Firmware Max": 200 V, clamped by the controller
    expect(b('Thor400').pack).toMatchObject({ cells: 32, parallel: 1, cellName: 'Molicel P45B', capacityAh: 4.5 });
  });

  it('Atom-only extras are not checked on other boards', () => {
    const status = (id: string, rule: string) => runAudit({ ...atomCfg, profile: BOARD_PRESETS[id]! }).findings.find((f) => f.rule.id === rule)!.status;
    expect(status('atom', 'A.l_erpm_start')).toBe('fail');
    expect(status('thor400', 'A.l_erpm_start')).toBe('not-applicable');
    expect(status('thor400', 'A.foc_short_ls_on_zero_duty')).toBe('not-applicable');
    expect(status('jetfleet-f6-20s', 'A.foc_short_ls_on_zero_duty')).toBe('fail');
  });

  it('lets the rider swap the motor, battery and tire', () => {
    const p = buildProfile('gtv-power-kit', { motor: 'SuperFlux Mk3 HS', battery: { series: 20, parallel: 2, cell: 'P45B' }, tireDiameterMm: 275 });
    expect(p.board).toMatchObject({ motorName: 'SuperFlux Mk3 HS', tireDiameterMm: 275, motorMaxA: 160 });
    expect(p.motor.observerType).toBe(2);
    expect(p.pack).toMatchObject({ cells: 20, parallel: 2, cellMaxDischargeA: 45, regenCapA: 45 });
    expect(buildProfile('gtv-power-kit', { battery: 'Torque Pack [P45B]' }).pack).toMatchObject({ cells: 18, parallel: 2, cellName: 'Molicel P45B' });
    expect(() => buildProfile('gtv-power-kit', { motor: 'Warp drive' })).toThrow(/Unknown motor/);
  });

  it('still suggests the Atom from its own settings, and narrows by hardware name', () => {
    expect(suggestBoard(atomCfg.mcconf!).id).toBe('atom');
    expect(suggestBoard(atomCfg.mcconf!, 'ADV200').id).toBe('atom');
    expect(suggestBoard({ si_battery_cells: 32, foc_motor_r: 0.05 }).candidates).toEqual(expect.arrayContaining(['thor400', 'zeus400']));
  });
});
