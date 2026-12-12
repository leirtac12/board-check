import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { deflateSync, inflateSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  computeSignature,
  mcconfDefsFor,
  parseParamsXml,
  SUPPORTED_FIRMWARE,
} from '../src/core/config/defs.js';
import { deserializeConfig, roundTripOk, serializeConfig, quantize, SignatureMismatchError } from '../src/core/config/codec.js';
import { configToXml } from '../src/core/config/xmlExport.js';
import { VescClient, TimeoutError } from '../src/core/device/client.js';
import { Vesc } from '../src/core/device/vesc.js';
import { buildMockBoard, valuesFromExport } from '../src/core/device/demo.js';
import {
  applyPlan,
  buildWritePlan,
  checkSafety,
  readSnapshot,
  restoreBackup,
  SafetyError,
  UnsupportedFirmwareError,
  IntegrityError,
  type Backup,
} from '../src/core/device/session.js';
import { BOARD_PRESETS, mergeProfile, runAudit, type Fix } from '../src/core/index.js';
import { numericValues } from '../src/core/config/codec.js';
import { parseConfigXml, serializeConfigXml } from '../src/core/xml.js';
import { adv2RefloatXml, motorXml, refloatXml } from './helpers.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const refloatParams = readFileSync(join(root, 'defs/refloat_1.3.1_settings.xml'), 'utf8');
const dadoParams = readFileSync(join(root, 'defs/refloat_dado-1.1.1-adv2_settings.xml'), 'utf8');
const deflate = async (b: Uint8Array) => new Uint8Array(deflateSync(b));
const inflate = async (b: Uint8Array) => new Uint8Array(inflateSync(b));
const mc700 = mcconfDefsFor(7, 0)!;

async function connect(extra = {}, src: Partial<Parameters<typeof buildMockBoard>[0]> = {}) {
  const board = await buildMockBoard({ motorXml, refloatXml, refloatParamsXml: refloatParams, ...src }, deflate, extra);
  const vesc = new Vesc(new VescClient(board));
  return { board, vesc };
}

function auditOf(snap: Awaited<ReturnType<typeof readSnapshot>>, profile = BOARD_PRESETS.atom) {
  return runAudit({
    mcconf: numericValues(snap.mcconf),
    refloat: snap.refloat ? numericValues(snap.refloat.decoded) : null,
    refloatVariant: snap.refloat?.variant ?? null,
    profile: mergeProfile({ device: { hwVinMax: snap.hwVinMax } }, profile),
  });
}

describe('config definitions', () => {
  it('bundled definitions reproduce the firmware signatures', () => {
    expect(SUPPORTED_FIRMWARE).toEqual(expect.arrayContaining(['6.05', '6.06', '7.00', '7.01']));
    expect(mcconfDefsFor(7, 0)!.signature).toBe(1470992211);
    expect(mcconfDefsFor(6, 6)!.signature).toBe(788332866);
    expect(mcconfDefsFor(6, 5)!.signature).toBe(1065524471);
    expect(mcconfDefsFor(7, 1)!.signature).toBe(471314414);
    expect(computeSignature(mc700.serOrder, mc700.params)).toBe(1470992211);
    expect(mcconfDefsFor(6, 2)).toBeNull();
  });

  it('parses Refloat params XML from source and identifies both builds', () => {
    const a = parseParamsXml(refloatParams, 'r', 's');
    const b = parseParamsXml(dadoParams, 'd', 's');
    expect(a.serOrder).toHaveLength(172);
    expect(b.serOrder).toHaveLength(157);
    expect(a.signature).not.toBe(b.signature);
  });
});

describe('binary codec', () => {
  const values = valuesFromExport(mc700, motorXml);

  it('round-trips the Atom motor config: serialize(parse(raw)) === raw', () => {
    const raw = serializeConfig(mc700, values);
    expect(roundTripOk(mc700, raw)).toBe(true);
    const d = deserializeConfig(mc700, raw);
    expect(d.values.l_current_max).toBe(100);
    expect(d.values.l_battery_cut_start).toBeCloseTo(59.4, 9);
    expect(d.values.si_wheel_diameter).toBeCloseTo(0.254, 6);
    expect(d.values['bms.limit_mode']).toBe(0);
  });

  it('round-trips the Refloat 1.3 and Dado ADV2 configs', () => {
    for (const [params, xml] of [[refloatParams, refloatXml], [dadoParams, adv2RefloatXml]] as const) {
      const defs = parseParamsXml(params, 'x', 'x');
      const raw = serializeConfig(defs, valuesFromExport(defs, xml));
      expect(roundTripOk(defs, raw)).toBe(true);
    }
  });

  it('rejects a wrong signature and a wrong length', () => {
    const raw = serializeConfig(mc700, values);
    const bad = raw.slice();
    bad[0] = bad[0]! ^ 1;
    expect(() => deserializeConfig(mc700, bad)).toThrow(SignatureMismatchError);
    expect(() => deserializeConfig(mc700, new Uint8Array([...raw, 0]))).toThrow(/describes/);
    expect(() => deserializeConfig(mcconfDefsFor(6, 6)!, raw)).toThrow(SignatureMismatchError);
  });

  it('quantizes to what the board stores', () => {
    expect(quantize(mc700.params.l_erpm_start!, 0.9)).toBe(0.9);
    expect(quantize(mc700.params.l_battery_cut_start!, 63.8)).toBeCloseTo(63.8, 9);
    expect(quantize(mc700.params.si_wheel_diameter!, 0.24)).toBe(Math.fround(0.24));
  });

  it('XML export reloads to the same values (VESC Tool format)', () => {
    const raw = serializeConfig(mc700, values);
    const d = deserializeConfig(mc700, raw);
    const xml = configToXml('MCConfiguration', mc700, d.values);
    expect(serializeConfigXml(parseConfigXml(xml))).toBe(xml);
    const again = valuesFromExport(mc700, xml);
    expect(serializeConfig(mc700, again)).toEqual(raw);
  });
});

describe('reading a board', () => {
  it('reads firmware, both configs and live values, and the audit matches the offline one', async () => {
    const { vesc } = await connect({ noisyPrints: true });
    const steps: string[] = [];
    const snap = await readSnapshot(vesc, inflate, (s) => s.state === 'done' && steps.push(s.id));
    expect(steps).toEqual(['fw', 'mcconf', 'appconf', 'refloat', 'live']);
    expect(snap.firmware).toBe('7.00');
    expect(snap.fw.hwName).toBe('ADV200');
    expect(snap.hwVinMax).toBe(95);
    expect(snap.refloat?.variant?.id).toBe('refloat-1.3');
    expect(snap.refloat?.info).toMatchObject({ major: 1, minor: 3, patch: 1 });
    expect(snap.refloatRt?.state).toBe(11);
    const fixes = auditOf(snap).fixes.map((f) => f.field).sort();
    expect(fixes).toEqual([
      'foc_short_ls_on_zero_duty', 'foc_temp_comp', 'l_abs_current_max', 'l_current_max',
      'l_current_min', 'l_erpm_start', 'l_in_current_max', 'l_in_current_min', 'l_temp_fet_end',
      'l_temp_motor_end', 'l_temp_motor_start',
    ]);
    // ADV200 hardware is capped at 95 V, so l_max_vin is "ok", not "needs device".
    expect(auditOf(snap).findings.find((f) => f.rule.id === 'A.l_max_vin')!.status).toBe('ok');
  });

  it('refuses unsupported firmware before reading any config', async () => {
    const { vesc, board } = await connect({}, { fw: { major: 7, minor: 0, hwName: 'X' } });
    board.opts.fw.minor = 2;
    await expect(readSnapshot(vesc, inflate)).rejects.toThrow(UnsupportedFirmwareError);
    expect(board.received).toEqual([0]);
  });

  it('refuses a config whose signature does not match the firmware version', async () => {
    const { vesc, board } = await connect();
    board.opts.mcconf.defs = { ...mc700, signature: 123 }; // board now sends a foreign signature
    await expect(readSnapshot(vesc, inflate)).rejects.toThrow(SignatureMismatchError);
  });

  it('times out cleanly when a reply is lost', async () => {
    const { vesc } = await connect({ dropReplies: new Set([4]) });
    await expect(vesc.values()).rejects.toThrow(TimeoutError);
  }, 10000);
});

describe('safety gates', () => {
  it('passes on an idle, lifted board', async () => {
    const { vesc } = await connect();
    const items = await checkSafety(vesc, true, true);
    expect(items.every((i) => i.ok)).toBe(true);
  });

  for (const [name, setup, id] of [
    ['wheel spinning', (b: any) => (b.live.erpm = 120), 'wheel'],
    ['controller fault', (b: any) => (b.live.fault = 2), 'fault'],
    ['riding', (b: any) => (b.refloatState = 1), 'refloat'],
    ['hand test mode', (b: any) => (b.handtest = true), 'refloat'],
    ['footpad pressed', (b: any) => (b.footpad = 3), 'footpad'],
  ] as const) {
    it(`blocks writing when: ${name}`, async () => {
      const { vesc, board } = await connect();
      const snap = await readSnapshot(vesc, inflate);
      setup(board);
      const plan = buildWritePlan(snap, auditOf(snap).fixes);
      const saved: Backup[] = [];
      await expect(
        applyPlan(vesc, snap, plan, { profileId: 'atom', lifted: true, saveBackup: async (b) => void saved.push(b), settleMs: 0 }),
      ).rejects.toSatisfy((e: unknown) => e instanceof SafetyError && e.items.some((i) => i.id === id && !i.ok));
      expect(board.writes).toEqual({ mcconf: 0, refloat: 0 });
      expect(saved).toHaveLength(0);
    });
  }

  it('blocks writing unless the user confirms the board is lifted', async () => {
    const { vesc, board } = await connect();
    const snap = await readSnapshot(vesc, inflate);
    const plan = buildWritePlan(snap, auditOf(snap).fixes);
    await expect(applyPlan(vesc, snap, plan, { profileId: 'atom', lifted: false, saveBackup: async () => {}, settleMs: 0 })).rejects.toThrow(SafetyError);
    expect(board.writes.mcconf).toBe(0);
  });

  it('does not write if saving the backup fails', async () => {
    const { vesc, board } = await connect();
    const snap = await readSnapshot(vesc, inflate);
    const plan = buildWritePlan(snap, auditOf(snap).fixes);
    await expect(
      applyPlan(vesc, snap, plan, { profileId: 'atom', lifted: true, saveBackup: async () => { throw new Error('disk full'); }, settleMs: 0 }),
    ).rejects.toThrow('disk full');
    expect(board.writes.mcconf).toBe(0);
  });

  it('does not write if the settings changed after the check', async () => {
    const { vesc, board } = await connect();
    const snap = await readSnapshot(vesc, inflate);
    board.mc = { ...board.mc, l_current_max: 90 };
    const plan = buildWritePlan(snap, auditOf(snap).fixes);
    await expect(applyPlan(vesc, snap, plan, { profileId: 'atom', lifted: true, saveBackup: async () => {}, settleMs: 0 })).rejects.toThrow(IntegrityError);
    expect(board.writes.mcconf).toBe(0);
  });
});

describe('writing', () => {
  it('writes the selected fixes, verifies every field, and changes nothing else', async () => {
    const { vesc, board } = await connect();
    const snap = await readSnapshot(vesc, inflate);
    const plan = buildWritePlan(snap, auditOf(snap).fixes);
    expect(plan.changes).toHaveLength(11);
    const saved: Backup[] = [];
    const res = await applyPlan(vesc, snap, plan, { profileId: 'atom', lifted: true, saveBackup: async (b) => void saved.push(b), settleMs: 0 });
    expect(res.error).toBeUndefined();
    expect(res.ok).toBe(true);
    expect(res.fields.every((f) => f.ok)).toBe(true);
    expect(res.unexpected).toEqual([]);
    expect(board.writes).toEqual({ mcconf: 1, refloat: 0 });
    expect(saved).toHaveLength(1);
    expect(saved[0]!.mcconf.raw).toBeTruthy();
    // Re-reading now gives a clean audit.
    const after = await readSnapshot(vesc, inflate);
    expect(auditOf(after).fixes).toEqual([]);
  });

  it('only the selected fields change (per-field selection)', async () => {
    const { vesc, board } = await connect();
    const snap = await readSnapshot(vesc, inflate);
    const pick = auditOf(snap).fixes.filter((f) => f.field === 'l_temp_fet_end');
    const res = await applyPlan(vesc, snap, buildWritePlan(snap, pick), { profileId: 'atom', lifted: true, saveBackup: async () => {}, settleMs: 0 });
    expect(res.ok).toBe(true);
    expect(board.mc.l_temp_fet_end).toBe(80);
    expect(board.mc.l_current_max).toBe(100);
  });

  it('reports when the controller caps a value (l_max_vin 99 on 95 V hardware)', async () => {
    const { vesc } = await connect();
    const snap = await readSnapshot(vesc, inflate);
    const audit = runAudit({
      mcconf: numericValues(snap.mcconf), refloat: numericValues(snap.refloat!.decoded),
      profile: mergeProfile({ device: { hwVinMax: 99 } }, BOARD_PRESETS.atom), // pretend we did not know the limit
    });
    const fix = audit.fixes.filter((f) => f.field === 'l_max_vin');
    expect(fix).toHaveLength(1);
    const res = await applyPlan(vesc, snap, buildWritePlan(snap, fix), { profileId: 'atom', lifted: true, saveBackup: async () => {}, settleMs: 0 });
    expect(res.ok).toBe(false);
    expect(res.fields[0]).toMatchObject({ field: 'l_max_vin', expected: 99, actual: 95, ok: false });
    expect(res.fields[0]!.note).toMatch(/hardware limit/);
  });

  it('writes Refloat in its own unit and verifies it (meta.is_default reset is expected)', async () => {
    const { vesc, board } = await connect();
    board.rf = { ...board.rf!, tiltback_hv: 4.0 };
    const snap = await readSnapshot(vesc, inflate);
    const fixes = auditOf(snap).fixes.filter((f) => f.target === 'refloat');
    expect(fixes.map((f) => [f.field, f.to])).toEqual([['tiltback_hv', 4.3]]);
    const res = await applyPlan(vesc, snap, buildWritePlan(snap, fixes), { profileId: 'atom', lifted: true, saveBackup: async () => {}, settleMs: 0 });
    expect(res.ok).toBe(true);
    expect(res.unexpected).toEqual([]);
    expect(board.rf!.tiltback_hv).toBeCloseTo(4.3, 9);
  });

  it('detects a Refloat write that was acknowledged but not applied', async () => {
    const { vesc, board } = await connect();
    board.rf = { ...board.rf!, tiltback_hv: 4.0 };
    const snap = await readSnapshot(vesc, inflate);
    const plan = buildWritePlan(snap, auditOf(snap).fixes.filter((f) => f.target === 'refloat'));
    // Board switches to hand-test mode after the safety check would pass: simulate by
    // letting the write be ignored while state stays "ready".
    const origHandle = (board as any).handle.bind(board);
    (board as any).handle = (p: Uint8Array) => (p[0] === 95 ? (board as any).reply(Uint8Array.of(95)) : origHandle(p));
    const res = await applyPlan(vesc, snap, plan, { profileId: 'atom', lifted: true, saveBackup: async () => {}, settleMs: 0 });
    expect(res.ok).toBe(false);
    expect(res.fields[0]!.note).toMatch(/kept the old value/);
  });

  it('never writes protected fields, even if asked', async () => {
    const { vesc } = await connect();
    const snap = await readSnapshot(vesc, inflate);
    const evil = { target: 'mcconf' as const, field: 'foc_motor_r', from: 0.15, to: 0.1, ruleId: 'x', reason: '', source: '' };
    expect(() => buildWritePlan(snap, [evil])).toThrow(/not on the list/);
  });

  it('a failed write leaves the board unchanged when the signature is rejected', async () => {
    const { vesc, board } = await connect();
    const snap = await readSnapshot(vesc, inflate);
    const plan = buildWritePlan(snap, auditOf(snap).fixes);
    plan.mcconf!.payload[0] = plan.mcconf!.payload[0]! ^ 0xff; // corrupt the signature byte
    const before = { ...board.mc };
    const res = await applyPlan(vesc, snap, plan, { profileId: 'atom', lifted: true, saveBackup: async () => {}, settleMs: 0 });
    expect(res.ok).toBe(false);
    expect(board.mc).toEqual(before);
    expect(vesc.client.prints.some((p) => /wrong signature/.test(p))).toBe(true);
  }, 15000);
});

describe('restore', () => {
  it('restores a backup byte for byte after a write', async () => {
    const { vesc, board } = await connect();
    const snap = await readSnapshot(vesc, inflate);
    const saved: Backup[] = [];
    await applyPlan(vesc, snap, buildWritePlan(snap, auditOf(snap).fixes), {
      profileId: 'atom', lifted: true, saveBackup: async (b) => void saved.push(b), settleMs: 0,
    });
    expect(board.mc.l_current_max).toBe(95);
    const now = await readSnapshot(vesc, inflate);
    const res = await restoreBackup(vesc, now, saved[0]!, { profileId: 'atom', lifted: true, saveBackup: async (b) => void saved.push(b), settleMs: 0 });
    expect(res.ok).toBe(true);
    expect(res.restored).toEqual(['mcconf']);
    expect(board.mc.l_current_max).toBe(100);
    expect(saved).toHaveLength(2); // a safety backup of the state being replaced
    expect(serializeConfig(mc700, board.mc)).toEqual(snap.mcconf.raw);
  });

  it('refuses to restore another board\'s backup', async () => {
    const { vesc } = await connect();
    const snap = await readSnapshot(vesc, inflate);
    const { vesc: other } = await connect({}, { fw: { major: 7, minor: 0, hwName: 'ADV200', uuid: '000000000000000000000001' } });
    const otherSnap = await readSnapshot(other, inflate);
    const { makeBackup } = await import('../src/core/device/session.js');
    const foreign = makeBackup(otherSnap, 'atom', 'manual');
    await expect(restoreBackup(vesc, snap, foreign, { profileId: 'atom', lifted: true, saveBackup: async () => {} })).rejects.toThrow(/different controller/);
  });
});

describe('Dado ADV2 Refloat build over the wire', () => {
  it('is identified and its pack-volt tiltback is written in pack volts', async () => {
    const { vesc, board } = await connect({}, { refloatXml: adv2RefloatXml, refloatParamsXml: dadoParams });
    board.rf = { ...board.rf!, tiltback_hv: 80 }; // 4.0 V/cell on 20S: too low
    board.mc = { ...board.mc, si_battery_cells: 20 };
    const snap = await readSnapshot(vesc, inflate);
    expect(snap.refloat!.variant!.id).toBe('dado-1.1.1-adv2');
    const fixes = auditOf(snap, BOARD_PRESETS.adv2).fixes.filter((f) => f.target === 'refloat');
    expect(fixes.map((f) => [f.field, f.to])).toEqual([['tiltback_hv', 86]]);
    const res = await applyPlan(vesc, snap, buildWritePlan(snap, fixes), { profileId: 'adv2', lifted: true, saveBackup: async () => {}, settleMs: 0 });
    expect(res.ok).toBe(true);
    expect(board.rf!.tiltback_hv).toBe(86);
  });
});

describe('ADV2: Bluetooth through a VESC Express, controller on CAN', () => {
  const adv2 = (others: { canId: number; hwType: number; hwName: string }[] = [{ canId: 10, hwType: 1, hwName: 'BMS' }]) =>
    connect({ bridge: { hwName: 'Floatwheel Express', canId: 34, others } });

  it('without forwarding the module never answers GET_MCCONF (the field report)', async () => {
    const { vesc } = await adv2();
    vesc.fwVersion(); // the module answers this itself
    await expect(vesc.getMcconf()).rejects.toThrow(/No reply to command 14/);
  }, 20000);

  it('finds the controller behind the module, skips the BMS, and reads everything through it', async () => {
    const { vesc, board } = await adv2();
    const steps: string[] = [];
    const snap = await readSnapshot(vesc, inflate, (s) => s.state === 'done' && steps.push(s.id));
    expect(steps).toEqual(['fw', 'can', 'mcconf', 'appconf', 'refloat', 'live']);
    expect(vesc.canId).toBe(34);
    expect(snap.bridge).toMatchObject({ hwName: 'Floatwheel Express', canId: 34, canIds: [10, 34] });
    // Backups and restore are keyed by the controller, not the module.
    expect(snap.fw.hwName).toBe('ADV200');
    expect(snap.fw.uuid).toBe('3a0029000c51333233353436');
    expect(snap.refloat).not.toBeNull();
    expect(auditOf(snap).fixes.length).toBeGreaterThan(0);
    // Only FW_VERSION and the ping went to the module itself; the rest was forwarded.
    expect(new Set(board.bridgeReceived)).toEqual(new Set([0, 62, 34]));
  });

  it('writes, verifies and restores through the module', async () => {
    const { vesc, board } = await adv2();
    const snap = await readSnapshot(vesc, inflate);
    const saved: Backup[] = [];
    const opts = { profileId: 'atom', lifted: true, saveBackup: async (b: Backup) => void saved.push(b), settleMs: 0 };
    const res = await applyPlan(vesc, snap, buildWritePlan(snap, auditOf(snap).fixes), opts);
    expect(res.ok).toBe(true);
    expect(board.writes.mcconf).toBe(1);
    expect(saved[0]!.board.uuid).toBe(snap.fw.uuid);
    const now = await readSnapshot(vesc, inflate);
    expect(now.bridge?.canId).toBe(34); // re-reads keep the route without pinging again
    const back = await restoreBackup(vesc, now, saved[0]!, opts);
    expect(back.ok).toBe(true);
    expect(serializeConfig(mc700, board.mc)).toEqual(snap.mcconf.raw);
  });

  it('explains plainly when no motor controller is on the CAN bus', async () => {
    const { vesc } = await connect({ bridge: { hwName: 'Floatwheel Express', canId: 34, others: [] } });
    // Simulate a bus where only a BMS answers.
    (vesc as unknown as { pingCan: () => Promise<number[]> }).pingCan = async () => [10];
    await expect(readSnapshot(vesc, inflate)).rejects.toThrow(/none of the 1 device\(s\) on its CAN bus is a motor controller/);
  }, 20000);
});

describe('battery changes must fit the pack voltage', () => {
  const fix = (field: string, from: number, to: number): Fix => ({ target: 'mcconf', field, from, to, ruleId: 'test', reason: 'test', source: 'test' });

  it('refuses a cell count the pack voltage does not fit, and allows the right one', async () => {
    const { vesc } = await connect({ live: { vIn: 88.6 } }); // a 22S pack at 4.03 V per cell
    const snap = await readSnapshot(vesc, inflate);
    const cells = snap.mcconf.values.si_battery_cells as number;
    expect(cells).toBe(22);
    expect(() => buildWritePlan(snap, [fix('si_battery_cells', 22, 20)])).toThrow(SafetyError); // 4.43 V per cell
    expect(buildWritePlan(snap, [fix('si_battery_cells', 22, 21)]).changes).toHaveLength(1); // 4.22 V per cell: plausible
    // Only gross mismatches are caught: the per-cell range is wide because the charge level is unknown.
  });

  it('checks cutoff changes against the current cell count, and lets other settings through', async () => {
    const { vesc } = await connect({ live: { vIn: 120 } }); // 5.45 V per cell for 22S: the board isn't the battery we think
    const snap = await readSnapshot(vesc, inflate);
    const cut = snap.mcconf.values.l_battery_cut_start as number;
    expect(() => buildWritePlan(snap, [fix('l_battery_cut_start', cut, cut - 1)])).toThrow(SafetyError);
    const temp = snap.mcconf.values.l_temp_fet_start as number;
    expect(buildWritePlan(snap, [fix('l_temp_fet_start', temp, temp - 5)]).changes).toHaveLength(1);
  });

  it('refuses battery changes when the pack voltage is not read', async () => {
    const { vesc } = await connect({ live: { vIn: 0 } });
    const snap = await readSnapshot(vesc, inflate);
    expect(() => buildWritePlan(snap, [fix('si_battery_cells', 22, 21)])).toThrow(/pack voltage/);
  });

  it('checks the live voltage again right before writing', async () => {
    const { board, vesc } = await connect({ live: { vIn: 88.6 } });
    const snap = await readSnapshot(vesc, inflate);
    const cut = snap.mcconf.values.l_battery_cut_start as number;
    const plan = buildWritePlan(snap, [fix('l_battery_cut_start', cut, cut - 1)]);
    board.live.vIn = 140; // reads differently now
    const saved: Backup[] = [];
    await expect(applyPlan(vesc, snap, plan, { lifted: true, profileId: 'atom', saveBackup: async (b) => void saved.push(b), settleMs: 0 })).rejects.toThrow(SafetyError);
    expect(saved).toHaveLength(0); // refused before the backup and the write
  });
});
