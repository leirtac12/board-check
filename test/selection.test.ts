import { describe, expect, it } from 'vitest';
import { deflateSync } from 'node:zlib';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { BOARD_PRESETS, DEFAULT_RULES, loadXmlConfigs, runAudit, toNumeric, type RuleSet } from '../src/core/index.js';
import { fixKey, selectedFixes, toggleSelection } from '../src/web/selection.js';
import { buildMockBoard } from '../src/core/device/demo.js';
import { VescClient } from '../src/core/device/client.js';
import { Vesc } from '../src/core/device/vesc.js';
import { buildWritePlan, readSnapshot } from '../src/core/device/session.js';
import { numericValues } from '../src/core/config/codec.js';
import { inflateSync } from 'node:zlib';
import { motorXml, refloatXml } from './helpers.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const refloatParams = readFileSync(join(root, 'defs/refloat_1.3.1_settings.xml'), 'utf8');

// Reproduces the field report ("two changes for tiltback_hv"): two rules suggest
// different values for one setting. The shipped rules no longer do this, so a test
// rule (off by default) provides the second suggestion; the guard must still hold.
const cfg = toNumeric(loadXmlConfigs({ mcconf: motorXml, refloat: refloatXml }));
const rules: RuleSet = structuredClone(DEFAULT_RULES);
const hvRule = rules.rules.find((r) => r.id === 'R.tiltback_hv')!;
rules.rules.push({ ...hvRule, id: 'T.tiltback_hv', expected: 4.28, acceptMin: undefined, acceptMax: undefined, fixTo: undefined, enabledByDefault: false, source: 'refloat' });
const audit = runAudit({ ...cfg, refloat: { ...cfg.refloat!, tiltback_hv: 4.0 }, profile: BOARD_PRESETS.atom, rules });
const all = [...audit.fixes, ...audit.optionalFixes];
const hv = all.filter((f) => f.field === 'tiltback_hv');

describe('change selection', () => {
  it('two suggestions for one setting have different keys', () => {
    expect(hv.map((f) => f.ruleId).sort()).toEqual(['R.tiltback_hv', 'T.tiltback_hv']);
    expect(new Set(hv.map(fixKey)).size).toBe(2);
  });

  it('default selection holds one value per setting', () => {
    const sel = new Set(audit.fixes.map(fixKey));
    const picked = selectedFixes(sel, all).filter((f) => f.field === 'tiltback_hv');
    expect(picked.map((f) => [f.ruleId, f.to])).toEqual([['R.tiltback_hv', 4.3]]);
  });

  it('ticking the alternative unticks the other one', () => {
    let sel = new Set(audit.fixes.map(fixKey));
    sel = toggleSelection(sel, all, 'T.tiltback_hv', true);
    expect(sel.has('T.tiltback_hv')).toBe(true);
    expect(sel.has('R.tiltback_hv')).toBe(false);
    sel = toggleSelection(sel, all, 'R.tiltback_hv', true);
    expect(sel.has('T.tiltback_hv')).toBe(false);
    sel = toggleSelection(sel, all, 'R.tiltback_hv', false);
    expect(selectedFixes(sel, all).some((f) => f.field === 'tiltback_hv')).toBe(false);
  });

  it('the default selection builds a write plan on a board in this state', async () => {
    const board = await buildMockBoard({ motorXml, refloatXml, refloatParamsXml: refloatParams }, async (b) => new Uint8Array(deflateSync(b)));
    board.rf = { ...board.rf!, tiltback_hv: 4.0 };
    const vesc = new Vesc(new VescClient(board));
    const snap = await readSnapshot(vesc, async (b) => new Uint8Array(inflateSync(b)));
    const a = runAudit({
      mcconf: numericValues(snap.mcconf), refloat: numericValues(snap.refloat!.decoded),
      refloatVariant: snap.refloat!.variant, profile: BOARD_PRESETS.atom,
    });
    const everything = [...a.fixes, ...a.optionalFixes];
    const plan = buildWritePlan(snap, selectedFixes(new Set(a.fixes.map(fixKey)), everything));
    expect(plan.changes.filter((c) => c.field === 'tiltback_hv')).toHaveLength(1);
  });
});
