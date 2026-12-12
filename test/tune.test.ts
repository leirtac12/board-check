import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { deflateSync, inflateSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { parseParamsXml } from '../src/core/config/defs.js';
import { VescClient } from '../src/core/device/client.js';
import { Vesc } from '../src/core/device/vesc.js';
import { buildMockBoard, valuesFromExport } from '../src/core/device/demo.js';
import {
  applyPlan,
  boardRefloatOf,
  buildRefloatPlan,
  carryOverCandidate,
  IntegrityError,
  makeBackup,
  oldRefloatFromBackup,
  readSnapshot,
} from '../src/core/device/session.js';
import {
  diagnose,
  identifyRefloatVariant,
  isTuneWritable,
  migrateSettings,
  parseTune,
  planCarryOver,
  planTune,
  refloatVersionWarnings,
  SYMPTOMS,
  torqueConstantRatio,
  tuneFromBoard,
  TuneFormatError,
  variantVersion,
  type BoardRefloat,
} from '../src/core/index.js';
import { adv2RefloatXml, motorXml, refloatXml } from './helpers.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const rf131 = parseParamsXml(readFileSync(join(root, 'defs/refloat_1.3.1_settings.xml'), 'utf8'), 'rf131', 'test');
const dadoXml = readFileSync(join(root, 'defs/refloat_dado-1.1.1-adv2_settings.xml'), 'utf8');
const dado = parseParamsXml(dadoXml, 'dado', 'test');
const deflate = async (b: Uint8Array) => new Uint8Array(deflateSync(b));
const inflate = async (b: Uint8Array) => new Uint8Array(inflateSync(b));

/** The Atom from the fixtures: FW 7.00, BabyCore 30 poles, 29.75 mWb, 22s, Refloat 1.3.1. */
const atomMotor = { fwMajor: 7, fwMinor: 0, poles: 30, flux: 0.0297542, cells: 22 };
const atom: BoardRefloat = {
  defs: rf131,
  values: valuesFromExport(rf131, refloatXml),
  version: [1, 3, 1],
  variant: identifyRefloatVariant(rf131.serOrder, rf131.signature),
  motor: atomMotor,
};
const tuneJson = (settings: unknown, version = '1.2.0') =>
  JSON.stringify({ version: '1.0', name: 'Hypercore carve', package: { name: 'Refloat', version }, settings });

describe('Refloat versions and units', () => {
  it('reads versions from bundled layouts', () => {
    // Major.minor only: one layout spans 1.3.0-beta1 to 1.3.1, so the patch is not known from it.
    expect(variantVersion(atom.variant)).toEqual([1, 3]);
    expect(variantVersion(identifyRefloatVariant(dado.serOrder, dado.signature))).toEqual([1, 1]);
  });

  it('torque ratio matches Refloat (reference 30 poles, 27 mWb) and is 0 before FW 6.06', () => {
    expect(torqueConstantRatio(atomMotor)).toBeCloseTo((30 * 0.0297542) / (30 * 0.027), 9);
    expect(torqueConstantRatio({ ...atomMotor, fwMajor: 6, fwMinor: 5 })).toBe(0);
    expect(torqueConstantRatio({ ...atomMotor, flux: 0 })).toBe(0);
  });

  it('migrates 1.1 pack volts to per cell and the 1.2 LED rename, only when the target is new enough', () => {
    const s = { tiltback_hv: 88, tiltback_lv: 66, 'leds.status.duty_threshold': 0.2 };
    const m = migrateSettings(s, [1, 1], [1, 3], atomMotor);
    expect(m.settings).toEqual({ tiltback_hv: 4, tiltback_lv: 3, 'leds.status.motor_utilization_threshold': 0.2 });
    // Never per-cell values for a build that reads pack volts, and nothing when a version is unknown.
    expect(migrateSettings(s, [1, 1], [1, 1], atomMotor).settings).toEqual(s);
    expect(migrateSettings(s, null, [1, 3], atomMotor).settings).toEqual(s);
    expect(migrateSettings(s, [1, 1], null, atomMotor).settings).toEqual(s);
  });

  it('warns about Refloat 1.3.0 and pre-1.3 builds', () => {
    expect(refloatVersionWarnings([1, 3, 0]).join()).toMatch(/1\.3\.1/);
    expect(refloatVersionWarnings([1, 3, 1])).toEqual([]);
    expect(refloatVersionWarnings([1, 2, 3]).join()).toMatch(/older than 1\.3/);
  });

  it('tune settings follow Refloat, minus fault, meta and hardware settings', () => {
    expect(isTuneWritable('mahony_kp', rf131)).toBe(true);
    expect(isTuneWritable('kp', rf131)).toBe(true);
    for (const f of ['fault_pitch', 'fault_moving_fault_disabled', 'tiltback_lv', 'tiltback_speed', 'hertz', 'meta.is_default', 'hardware.leds.mode', 'disabled']) {
      expect(isTuneWritable(f, rf131), f).toBe(false);
    }
  });
});

describe('tune import', () => {
  it('reads both Refloat tune JSON shapes and booleans', () => {
    const a = parseTune(tuneJson({ kp: 20, fault_darkride_enabled: true }));
    const b = parseTune(tuneJson([{ name: 'kp', value: 20, type: 1 }, { name: 'fault_darkride_enabled', value: true, type: 5 }]));
    expect(a.settings).toEqual({ kp: 20, fault_darkride_enabled: 1 });
    expect(b.settings).toEqual(a.settings);
    expect(a).toMatchObject({ name: 'Hypercore carve', version: [1, 2, 0], versionSource: 'file', format: 'refloat-json' });
  });

  it('reads a VESC Tool Refloat XML export and dates it from its fields', () => {
    const t = parseTune(adv2RefloatXml, 'ADV2 export');
    expect(t).toMatchObject({ format: 'refloat-xml', version: [1, 1], versionSource: 'fields' });
    expect(t.settings.mahony_kp).toBe(1.9);
  });

  it('rejects other packages and other files', () => {
    expect(() => parseTune(JSON.stringify({ package: { name: 'Balance' }, settings: {} }))).toThrow(TuneFormatError);
    expect(() => parseTune('hello')).toThrow(TuneFormatError);
    expect(() => parseTune(motorXml)).toThrow(TuneFormatError);
  });

  it('plans only tune settings, never faults, and offers the 1.3 torque conversion for older tunes', () => {
    const tune = parseTune(tuneJson({ kp: 22, mahony_kp: 1.5, fault_pitch: 70, hertz: 832, tiltback_lv: 66, gone_in_13: 1 }));
    const plan = planTune(atom, tune);
    expect(plan.changes.map((c) => c.field).sort()).toEqual(['kp', 'mahony_kp']);
    expect(plan.changes.find((c) => c.field === 'kp')!.to).toBe(22);
    expect(plan.skipped.find((s) => s.field === 'fault_pitch')!.reason).toMatch(/never changes/);
    expect(plan.skipped.some((s) => s.field === 'hertz' || s.field === 'tiltback_lv')).toBe(false);
    expect(plan.conversion).toMatchObject({ available: true, applied: false });
    expect(plan.warnings.join()).toMatch(/1\.3 conversion/);

    const converted = planTune(atom, tune, { convertTorque: true });
    const ratio = torqueConstantRatio(atomMotor);
    expect(converted.changes.find((c) => c.field === 'kp')!.to).toBeCloseTo(22 * ratio, 3);
    expect(converted.changes.find((c) => c.field === 'kp')!.why).toMatch(/torque normalization/);
  });

  it('does not convert a 1.3 tune, and refuses out-of-range values', () => {
    const plan = planTune(atom, parseTune(tuneJson({ kp: 20, mahony_kp: 9 }, '1.3.1')));
    expect(plan.conversion.available).toBe(false);
    expect(plan.skipped.find((s) => s.field === 'mahony_kp')!.reason).toMatch(/outside the new range/);
  });

  it('does not offer the torque conversion when the board\'s Refloat version is unknown', () => {
    // e.g. a testing build without an INFO reply: it may be older than 1.3.
    const plan = planTune({ ...atom, version: null }, parseTune(tuneJson({ kp: 22 }, '1.2.0')));
    expect(plan.conversion.available).toBe(false);
    expect(plan.warnings.join()).not.toMatch(/1\.3 conversion/);
  });

  it('exports the board\'s tune in Refloat\'s format and reads it back', () => {
    const file = tuneFromBoard(atom, 'My Atom', new Date('2026-12-12T00:00:00Z'));
    expect(file).toMatchObject({ version: '1.0', name: 'My Atom', package: { name: 'Refloat', version: '1.3.1' } });
    expect(file.settings.mahony_kp).toBe(2);
    for (const f of ['tiltback_lv', 'hertz', 'disabled', 'meta.is_default']) expect(file.settings[f], f).toBeUndefined();
    expect(Object.keys(file.settings).some((k) => k.startsWith('hardware.'))).toBe(false);
    expect(Object.values(file.settings).some((v) => typeof v === 'boolean')).toBe(true);
    const back = planTune(atom, parseTune(JSON.stringify(file)));
    expect(back.changes).toEqual([]);
    expect(back.skipped.filter((s) => !s.field.startsWith('fault_'))).toEqual([]);
  });
});

describe('settings carry-over (ADV2 Dado 1.1.1 -> Refloat 1.3.1)', () => {
  const old = { defs: dado, values: valuesFromExport(dado, adv2RefloatXml), version: [1, 1] as [number, number], controllerUuid: 'x', backupId: 'b', createdAt: '2026-12-01T00:00:00Z' };

  it('carries values by name with Refloat\'s migrations and reports what could not move', () => {
    const plan = planCarryOver(old, atom);
    const by = Object.fromEntries(plan.changes.map((c) => [c.field, c.to]));
    // ADV2 export: HV 85 V and LV 60 V pack volts on 22s... the test board is 22s, so per cell.
    expect(by.tiltback_hv).toBeCloseTo(85 / 22, 2);
    expect(by.tiltback_lv).toBeCloseTo(60 / 22, 2);
    expect(by.mahony_kp).toBe(1.9);
    expect(by.kp).toBe(27);
    expect(plan.migrations.map((m) => m.field)).toContain('leds.status.motor_utilization_threshold');
    expect(plan.dropped.find((d) => d.field === 'hardware.leds.type')!.reason).toMatch(/removed/);
    expect(plan.added.length).toBeGreaterThan(0);
    expect(plan.conversion.available).toBe(true);
    expect(plan.changes.some((c) => c.field.startsWith('meta.'))).toBe(false);
  });

  it('never writes per-cell voltages to a build that may read pack volts', () => {
    const packVoltsBoard = { ...atom, variant: { ...atom.variant!, voltageMode: 'total' as const } };
    const plan = planCarryOver({ ...old, values: { ...old.values, tiltback_lv: 3 } }, packVoltsBoard);
    expect(plan.changes.find((c) => c.field === 'tiltback_lv')).toBeUndefined();
    expect(plan.dropped.find((d) => d.field === 'tiltback_lv')!.reason).toMatch(/pack volts/);
  });

  it('never carries "Disable Package" over', () => {
    const plan = planCarryOver({ ...old, values: { ...old.values, disabled: 1 } }, { ...atom, values: { ...atom.values, disabled: 0 } });
    expect(plan.changes.find((c) => c.field === 'disabled')).toBeUndefined();
    expect(plan.dropped.find((d) => d.field === 'disabled')!.reason).toMatch(/Refloat/);
  });
});

describe('symptoms', () => {
  it('every symptom names a source, and its checks name real settings', () => {
    for (const s of SYMPTOMS) {
      expect(s.source, s.id).toBeTruthy();
      for (const c of s.checks.filter((x) => x.target === 'refloat')) expect(rf131.params[c.field] ?? dado.params[c.field], `${s.id}:${c.field}`).toBeDefined();
    }
  });

  it('tail drag offers mahony KP 1.5 as an optional tune change', () => {
    const r = diagnose('tail-drag', { refloat: { defs: rf131, values: atom.values } });
    expect(r.rows[0]).toMatchObject({ field: 'mahony_kp', current: 2, flagged: true });
    expect(r.changes).toEqual([expect.objectContaining({ field: 'mahony_kp', from: 2, to: 1.5 })]);
  });

  it('never offers a change for fault or motor settings', () => {
    const values = { ...atom.values, fault_moving_fault_disabled: 0 };
    for (const s of SYMPTOMS) {
      const r = diagnose(s.id, { refloat: { defs: rf131, values }, mcconf: {}, appconf: {} });
      for (const c of r.changes) expect(isTuneWritable(c.field, rf131), `${s.id}:${c.field}`).toBe(true);
    }
  });
});

describe('writing tunes and carry-over to a board', () => {
  const opts = { profileId: 'atom', lifted: true, saveBackup: async () => {}, settleMs: 0 };
  const connect = async (refloat = refloatXml, params = readFileSync(join(root, 'defs/refloat_1.3.1_settings.xml'), 'utf8'), uuid?: string) => {
    const board = await buildMockBoard(
      { motorXml, refloatXml: refloat, refloatParamsXml: params, ...(uuid ? { fw: { major: 7, minor: 0, hwName: 'ADV200', uuid } } : {}) },
      deflate,
    );
    return { board, vesc: new Vesc(new VescClient(board)) };
  };

  it('writes a tune change and verifies it, changing nothing else', async () => {
    const { vesc, board } = await connect();
    const snap = await readSnapshot(vesc, inflate);
    const b = boardRefloatOf(snap)!;
    expect(b.version).toEqual([1, 3, 1]);
    const plan = planTune(b, parseTune(tuneJson({ mahony_kp: 1.5 }, '1.3.1')));
    const res = await applyPlan(vesc, snap, buildRefloatPlan(snap, plan.changes, 'tune', 'test tune'), opts);
    expect(res.error).toBeUndefined();
    expect(res.ok).toBe(true);
    expect(res.unexpected).toEqual([]);
    expect(board.rf!.mahony_kp).toBe(1.5);
    expect(board.writes).toEqual({ mcconf: 0, refloat: 1 });
  });

  it('refuses fault settings in a tune plan even if a caller adds them', async () => {
    const { vesc } = await connect();
    const snap = await readSnapshot(vesc, inflate);
    expect(() => buildRefloatPlan(snap, [{ field: 'fault_pitch', label: '', from: 80, to: 60, why: '' }], 'tune', 'x')).toThrow(IntegrityError);
    expect(() => buildRefloatPlan(snap, [{ field: 'mahony_kp', label: '', from: 2, to: 50, why: '' }], 'tune', 'x')).toThrow(/range/);
  });

  it('carries an ADV2 (Dado 1.1.1) backup over to Refloat 1.3.1 on the same controller', async () => {
    const before = await connect(adv2RefloatXml, dadoXml);
    const backup = makeBackup(await readSnapshot(before.vesc, inflate), 'adv2', 'manual');

    const after = await connect();
    const snap = await readSnapshot(after.vesc, inflate);
    const old = await oldRefloatFromBackup(snap, backup, inflate);
    expect(old.version).toEqual([1, 1]);
    const plan = planCarryOver(old, boardRefloatOf(snap)!);
    const res = await applyPlan(after.vesc, snap, buildRefloatPlan(snap, plan.changes, 'carry-over', `backup ${backup.id}`, { carryFrom: old }), opts);
    expect(res.error).toBeUndefined();
    expect(res.ok).toBe(true);
    expect(after.board.rf!.mahony_kp).toBe(1.9);
    expect(after.board.rf!.tiltback_lv).toBeCloseTo(60 / 22, 2);
  });

  it('blocks carrying over another controller\'s backup', async () => {
    const before = await connect(adv2RefloatXml, dadoXml, '0000000000000000000000aa');
    const backup = makeBackup(await readSnapshot(before.vesc, inflate), 'adv2', 'manual');
    const after = await connect();
    const snap = await readSnapshot(after.vesc, inflate);
    await expect(oldRefloatFromBackup(snap, backup, inflate)).rejects.toThrow(/different controller/);
  });

  it('refuses carry-over values that did not come from the backup, at write time', async () => {
    const before = await connect(adv2RefloatXml, dadoXml);
    const snapBefore = await readSnapshot(before.vesc, inflate);
    const backup = makeBackup(snapBefore, 'adv2', 'manual');
    const after = await connect();
    const snap = await readSnapshot(after.vesc, inflate);
    const old = await oldRefloatFromBackup(snap, backup, inflate);
    const plan = planCarryOver(old, boardRefloatOf(snap)!);
    // No backup given, a value the backup does not hold, another controller, a per-cell voltage the planner dropped.
    expect(() => buildRefloatPlan(snap, plan.changes, 'carry-over', 'x')).toThrow(/needs the backup/);
    expect(() => buildRefloatPlan(snap, [{ field: 'fault_pitch', label: '', from: 0, to: 45, why: '' }], 'carry-over', 'x', { carryFrom: old })).toThrow(/not the value carried over/);
    expect(() => buildRefloatPlan(snap, plan.changes, 'carry-over', 'x', { carryFrom: { ...old, controllerUuid: 'other' } })).toThrow(/different controller/);
    expect(() => buildRefloatPlan(snap, [{ field: 'disabled', label: '', from: 0, to: 1, why: '' }], 'carry-over', 'x', { carryFrom: { ...old, values: { ...old.values, disabled: 1 } } })).toThrow(IntegrityError);
    // The torque-converted values are accepted too, since Refloat offers that conversion.
    const converted = planCarryOver(old, boardRefloatOf(snap)!, { convertTorque: true });
    expect(buildRefloatPlan(snap, converted.changes, 'carry-over', 'x', { carryFrom: old }).changes.length).toBeGreaterThan(0);
  });

  it('offers carry-over from the newest backup of this controller with another Refloat layout', async () => {
    const before = await connect(adv2RefloatXml, dadoXml);
    const oldBackup = { ...makeBackup(await readSnapshot(before.vesc, inflate), 'adv2', 'manual'), createdAt: '2026-12-01T00:00:00.000Z' };
    const after = await connect();
    const snap = await readSnapshot(after.vesc, inflate);
    expect(carryOverCandidate(snap, [oldBackup])?.id).toBe(oldBackup.id);
    const newer = { ...makeBackup(snap, 'atom', 'before-write'), createdAt: '2026-12-02T00:00:00.000Z' };
    // A backup taken since the update (same layout) does not hide the offer.
    expect(carryOverCandidate(snap, [oldBackup, newer])?.id).toBe(oldBackup.id);
    expect(carryOverCandidate(snap, [newer])).toBeNull();
    expect(carryOverCandidate(snap, [{ ...oldBackup, board: { ...oldBackup.board, uuid: 'other' } }])).toBeNull();
  });
});
