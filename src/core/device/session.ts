/**
 * Everything between "connected" and "done": read the board, plan a write,
 * check it is safe, back up, write, read back and verify, restore.
 *
 * Safety rules (from the spec, enforced here, not in the UI):
 *  - unknown firmware or config signature: no audit-based writes at all
 *  - serialize(parse(raw)) must equal raw for every config we write
 *  - only whitelisted fields change; the new payload may differ from the old
 *    one only in the bytes of those fields
 *  - wheel stopped (ERPM 0), no fault, Refloat not riding/engaged, no footpad
 *    pressed, user confirmed the board is lifted, all re-checked right before writing
 *  - configs re-read right before writing must match what was audited
 *  - a backup is saved before anything is written; if saving fails we stop
 *  - after writing we read back and compare every field
 */
import { bytesEqual, toBase64, fromBase64 } from '../protocol/buffer.js';
import { FAULT_NAMES, HW_TYPE } from '../protocol/commands.js';
import {
  changedFields,
  deserializeConfig,
  describeValue,
  quantize,
  roundTripOk,
  serializeConfig,
  type ConfigValue,
  type DecodedConfig,
} from '../config/codec.js';
import { appconfDefsFor, firmwareKey, mcconfDefsFor, parseParamsXml, payloadSignature, SUPPORTED_FIRMWARE, type ConfigDefs } from '../config/defs.js';
import { configToXml } from '../config/xmlExport.js';
import { identifyRefloatVariant, isWritable } from '../rules/engine.js';
import type { Fix, RefloatVariant, WritableTarget } from '../rules/types.js';
import { KNOWN_HARDWARE } from '../profile.js';
import { inRange, isTuneWritable, parseVersion, variantVersion, type Version } from '../tune/refloat.js';
import { planCarryOver, type BoardRefloat, type OldRefloat, type ProposedChange } from '../tune/plan.js';
import { qUncompress, type BridgeInfo, type FwVersion, type Inflate, type LiveValues, type RefloatInfo, type RefloatRt, type Vesc } from './vesc.js';

/** What a Refloat write (buildRefloatPlan) comes from. */
export type RefloatWriteKind = 'tune' | 'carry-over' | 'symptom';

export class UnsupportedFirmwareError extends Error {}
export class SafetyError extends Error {
  constructor(message: string, public items: SafetyItem[] = []) {
    super(message);
  }
}
export class IntegrityError extends Error {}

export interface RefloatSnapshot {
  defs: ConfigDefs;
  decoded: DecodedConfig;
  variant: RefloatVariant | null;
  info: RefloatInfo | null;
  xmlCompressed: Uint8Array;
}

export interface Snapshot {
  /** The motor controller (behind the bridge, if there is one). */
  fw: FwVersion;
  bridge?: BridgeInfo;
  firmware: string;
  mcconf: DecodedConfig;
  appconf: DecodedConfig | null;
  appconfError?: string;
  refloat: RefloatSnapshot | null;
  refloatError?: string;
  live: LiveValues;
  refloatRt: RefloatRt | null;
  /** Hardware max input voltage, if the hardware name is known. */
  hwVinMax?: number;
  readAt: string;
}

export type Step = { id: string; label: string; state: 'running' | 'done' | 'failed' | 'skipped'; detail?: string };
type OnStep = (s: Step) => void;

async function step<T>(onStep: OnStep | undefined, id: string, label: string, fn: () => Promise<T>): Promise<T> {
  onStep?.({ id, label, state: 'running' });
  try {
    const v = await fn();
    onStep?.({ id, label, state: 'done' });
    return v;
  } catch (e) {
    onStep?.({ id, label, state: 'failed', detail: (e as Error).message });
    throw e;
  }
}

function decodeExact(defs: ConfigDefs, raw: Uint8Array, what: string): DecodedConfig {
  const d = deserializeConfig(defs, raw);
  if (!roundTripOk(defs, raw)) throw new IntegrityError(`${what}: re-encoding does not reproduce the board's data exactly`);
  return d;
}

/** Read everything the audit and a later write need. */
export async function readSnapshot(vesc: Vesc, inflate: Inflate, onStep?: OnStep): Promise<Snapshot> {
  let fw = await step(onStep, 'fw', 'Firmware version', () => vesc.fwVersion());
  if (vesc.canId === null && fw.hwType !== HW_TYPE.VESC) {
    // Bluetooth is a separate module (VESC Express on the ADV2). The motor
    // controller and Refloat are behind it on the CAN bus.
    const module = fw;
    const found = await step(onStep, 'can', 'Finding the motor controller', () => findMotorController(vesc));
    vesc.canId = found.canId;
    fw = found.fw;
    vesc.bridge = { hwName: module.hwName, firmware: firmwareKey(module.major, module.minor), canId: found.canId, canIds: found.canIds };
  }
  const bridge = vesc.bridge ?? undefined;
  const firmware = firmwareKey(fw.major, fw.minor);
  const mcDefs = mcconfDefsFor(fw.major, fw.minor);
  if (!mcDefs) {
    throw new UnsupportedFirmwareError(
      `Firmware ${firmware} is not supported. Supported: ${SUPPORTED_FIRMWARE.join(', ')}. Nothing was changed.`,
    );
  }
  const mcconf = await step(onStep, 'mcconf', 'Motor settings', async () => {
    const raw = await vesc.getMcconf();
    // A version can have several bundled layouts; use the one whose signature the board sent.
    return decodeExact(mcconfDefsFor(fw.major, fw.minor, payloadSignature(raw)) ?? mcDefs, raw, 'Motor settings');
  });

  let appconf: DecodedConfig | null = null;
  let appconfError: string | undefined;
  const appDefs = appconfDefsFor(fw.major, fw.minor);
  try {
    appconf = await step(onStep, 'appconf', 'IMU and app settings', async () => {
      if (!appDefs) throw new Error('no definitions for this firmware');
      const raw = await vesc.getAppconf();
      return decodeExact(appconfDefsFor(fw.major, fw.minor, payloadSignature(raw)) ?? appDefs, raw, 'App settings');
    });
  } catch (e) {
    appconfError = (e as Error).message;
  }

  let refloat: RefloatSnapshot | null = null;
  let refloatError: string | undefined;
  if (fw.customConfigCount > 0) {
    try {
      refloat = await step(onStep, 'refloat', 'Refloat settings', async () => {
        const xmlCompressed = await vesc.getCustomConfigXmlCompressed(0);
        const xml = new TextDecoder().decode(await qUncompress(xmlCompressed, inflate));
        const defs = parseParamsXml(xml, 'refloat-device', 'Refloat package on the board (COMM_GET_CUSTOM_CONFIG_XML)');
        const decoded = decodeExact(defs, await vesc.getCustomConfig(0), 'Refloat settings');
        const variant = identifyRefloatVariant(defs.serOrder, defs.signature);
        let info: RefloatInfo | null = null;
        try {
          info = await vesc.refloatInfo();
        } catch {
          info = null;
        }
        return { defs, decoded, variant, info, xmlCompressed };
      });
    } catch (e) {
      refloatError = (e as Error).message;
    }
  } else {
    onStep?.({ id: 'refloat', label: 'Refloat settings', state: 'skipped', detail: 'No package installed' });
    refloatError = 'No Refloat package found on the board';
  }

  const live = await step(onStep, 'live', 'Live status', () => vesc.values());
  let refloatRt: RefloatRt | null = null;
  if (refloat) {
    try {
      refloatRt = await vesc.refloatRt();
    } catch {
      refloatRt = null;
    }
  }
  const hw = KNOWN_HARDWARE[fw.hwName];
  return {
    fw, bridge, firmware, mcconf, appconf, appconfError, refloat, refloatError, live, refloatRt,
    hwVinMax: hw?.vinMax, readAt: new Date().toISOString(),
  };
}

export class NoControllerError extends Error {}

/**
 * Ping the CAN bus through the Bluetooth module and pick the motor controller:
 * the device that reports HW_TYPE_VESC, preferring one with a package
 * (Refloat) installed. A BMS or another module on the bus is skipped.
 */
export async function findMotorController(vesc: Vesc): Promise<{ canId: number; fw: FwVersion; canIds: number[] }> {
  const canIds = await vesc.pingCan();
  const controllers: { canId: number; fw: FwVersion }[] = [];
  for (const id of canIds) {
    try {
      const fw = await vesc.fwVersion(id, { retries: 1, timeoutMs: 1500 });
      if (fw.hwType === HW_TYPE.VESC) controllers.push({ canId: id, fw });
    } catch {
      /* not answering: not ours */
    }
  }
  const pick = controllers.find((c) => c.fw.customConfigCount > 0) ?? controllers[0];
  if (!pick) {
    throw new NoControllerError(
      canIds.length
        ? `The Bluetooth module answered, but none of the ${canIds.length} device(s) on its CAN bus is a motor controller. Nothing was changed.`
        : 'The Bluetooth module answered, but it cannot see the motor controller on its CAN bus. Turn the board off and on, then try again. Nothing was changed.',
    );
  }
  return { ...pick, canIds };
}

// ---------------------------------------------------------------- safety

export interface SafetyItem {
  id: 'wheel' | 'fault' | 'refloat' | 'footpad' | 'lifted';
  ok: boolean;
  label: string;
  detail: string;
}

const RUNNING = new Set([1, 2, 3, 4, 5]);
const REFLOAT_STATE: Record<number, string> = {
  0: 'starting up', 1: 'riding', 2: 'riding (pushback)', 3: 'riding (wheelslip)', 4: 'riding (upside down)',
  5: 'flywheel mode', 6: 'stopped (pitch)', 7: 'stopped (roll)', 8: 'stopped (half footpad)', 9: 'stopped (footpad)',
  10: 'stopped', 11: 'ready', 12: 'stopped (reverse stop)', 13: 'stopped (quickstop)', 14: 'charging', 15: 'disabled',
};

export function describeRefloatState(s: number): string {
  return REFLOAT_STATE[s] ?? `state ${s}`;
}

/** Live checks. `lifted` is the user's confirmation. */
export async function checkSafety(vesc: Vesc, hasRefloat: boolean, lifted: boolean): Promise<SafetyItem[]> {
  const items: SafetyItem[] = [];
  let live: LiveValues | null = null;
  try {
    live = await vesc.values();
  } catch (e) {
    items.push({ id: 'wheel', ok: false, label: 'Wheel is not spinning', detail: `Could not read: ${(e as Error).message}` });
  }
  if (live) {
    items.push({ id: 'wheel', ok: live.erpm === 0, label: 'Wheel is not spinning', detail: live.erpm === 0 ? 'Stopped' : `Moving (${live.erpm} ERPM)` });
    items.push({
      id: 'fault', ok: live.fault === 0, label: 'No controller fault',
      detail: live.fault === 0 ? 'No fault' : `Fault: ${FAULT_NAMES[live.fault] ?? live.fault}`,
    });
  }
  if (hasRefloat) {
    try {
      const rt = await vesc.refloatRt();
      const engaged = RUNNING.has(rt.state) || rt.state === 0 || rt.state === 14 || rt.handtest;
      items.push({
        id: 'refloat', ok: !engaged, label: 'Board is not engaged',
        detail: rt.handtest ? 'Refloat is in hand-test mode' : `Refloat: ${describeRefloatState(rt.state)}`,
      });
      items.push({
        id: 'footpad', ok: rt.footpad === 0, label: 'Nothing on the footpad',
        detail: rt.footpad === 0 ? 'Footpad free' : 'Footpad sensor is pressed',
      });
    } catch (e) {
      items.push({ id: 'refloat', ok: false, label: 'Board is not engaged', detail: `Could not read Refloat status: ${(e as Error).message}` });
    }
  }
  items.push({ id: 'lifted', ok: lifted, label: 'Board is lifted off the ground', detail: lifted ? 'Confirmed' : 'Please confirm' });
  return items;
}

// ---------------------------------------------------------------- plan

export interface PlannedChange {
  target: WritableTarget;
  field: string;
  label: string;
  from: number;
  /** The value the board will store (after encoding/rounding). */
  to: number;
  ruleId: string;
  reason: string;
  source: string;
}

export interface WritePlan {
  changes: PlannedChange[];
  mcconf?: { before: DecodedConfig; payload: Uint8Array };
  refloat?: { before: DecodedConfig; payload: Uint8Array };
}

function buildPayload(before: DecodedConfig, changes: PlannedChange[]): Uint8Array {
  const values: Record<string, ConfigValue> = { ...before.values };
  for (const c of changes) values[c.field] = c.to;
  const payload = serializeConfig(before.defs, values);
  const diff = changedFields(before, payload).sort();
  const want = changes.map((c) => c.field).sort();
  if (diff.join(',') !== want.join(',')) {
    throw new IntegrityError(`New data would change [${diff.join(', ')}] but only [${want.join(', ')}] were selected`);
  }
  return payload;
}

/** Settings whose meaning depends on the cell count: wrong if the chosen battery isn't the one fitted. */
export const PACK_FIELDS = new Set([
  'mcconf:si_battery_cells', 'mcconf:l_battery_cut_start', 'mcconf:l_battery_cut_end',
  'mcconf:l_battery_regen_cut_start', 'mcconf:l_battery_regen_cut_end', 'mcconf:l_max_vin', 'mcconf:l_min_vin',
  'refloat:tiltback_hv', 'refloat:tiltback_lv',
]);
/** Any Li-ion pack in use sits inside this range per cell; outside it, the cell count is wrong. */
export const CELL_V_MIN = 2.5;
export const CELL_V_MAX = 4.35;

/**
 * Refuses battery changes when the pack voltage the board reads doesn't fit the cell
 * count they assume (e.g. a 20S battery chosen for a 22S pack would put the cutoffs
 * about 10% too low).
 */
export function assertPackMatches(changes: Pick<PlannedChange, 'target' | 'field' | 'to'>[], currentCells: number, vIn: number): void {
  if (!changes.some((c) => PACK_FIELDS.has(`${c.target}:${c.field}`))) return;
  const cells = changes.find((c) => c.target === 'mcconf' && c.field === 'si_battery_cells')?.to ?? currentCells;
  if (!(cells > 0) || !(vIn > 0)) {
    throw new SafetyError('Battery settings can only be changed when the board reads its pack voltage and cell count. Power the board from its battery and check again.');
  }
  const perCell = vIn / cells;
  if (perCell < CELL_V_MIN || perCell > CELL_V_MAX) {
    throw new SafetyError(
      `The pack reads ${vIn.toFixed(1)} V, which is ${perCell.toFixed(2)} V per cell for ${cells} cells. ` +
        `That doesn't fit a Li-ion pack (${CELL_V_MIN}-${CELL_V_MAX} V per cell), so the battery chosen is probably not the one fitted. ` +
        'Battery settings were not changed. Check the battery choice (cell count) and try again.',
    );
  }
}

const cellsOf = (snap: Snapshot) => {
  const v = snap.mcconf.values.si_battery_cells;
  return typeof v === 'number' ? v : 0;
};

export function buildWritePlan(snap: Snapshot, fixes: Fix[], labelFor: (f: Fix) => string = (f) => f.field): WritePlan {
  const changes: PlannedChange[] = [];
  const seen = new Set<string>();
  for (const f of fixes) {
    const key = `${f.target}:${f.field}`;
    if (seen.has(key)) throw new IntegrityError(`Two changes for ${f.field}`);
    seen.add(key);
    if (!isWritable(f.target, f.field)) throw new IntegrityError(`${f.field} is not on the list of settings this tool may change`);
    const cfg = f.target === 'mcconf' ? snap.mcconf : snap.refloat?.decoded;
    if (!cfg) throw new IntegrityError(`${f.target} settings were not read`);
    if (f.target === 'refloat' && !snap.refloat?.variant) throw new IntegrityError('Unknown Refloat build: Refloat settings are read-only');
    const def = cfg.defs.params[f.field];
    const current = cfg.values[f.field];
    if (!def || typeof current !== 'number') throw new IntegrityError(`${f.field} is not a number on this board`);
    const to = quantize(def, f.to);
    if (to === current) continue;
    changes.push({ target: f.target, field: f.field, label: labelFor(f), from: current, to, ruleId: f.ruleId, reason: f.reason, source: f.source });
  }
  assertPackMatches(changes, cellsOf(snap), snap.live.vIn);
  const plan: WritePlan = { changes };
  const mc = changes.filter((c) => c.target === 'mcconf');
  const rf = changes.filter((c) => c.target === 'refloat');
  if (mc.length) plan.mcconf = { before: snap.mcconf, payload: buildPayload(snap.mcconf, mc) };
  if (rf.length) plan.refloat = { before: snap.refloat!.decoded, payload: buildPayload(snap.refloat!.decoded, rf) };
  return plan;
}

// ---------------------------------------------------------------- tunes and carry-over

/** The board's Refloat, as the tune and carry-over planners need it. */
export function boardRefloatOf(snap: Snapshot): BoardRefloat | null {
  const r = snap.refloat;
  if (!r) return null;
  const info = r.info;
  const version: Version | null =
    info && info.major ? [info.major, info.minor, ...(info.patch !== undefined ? [info.patch] : [])] as Version : variantVersion(r.variant);
  const mc = snap.mcconf.values;
  const num = (k: string) => (typeof mc[k] === 'number' ? (mc[k] as number) : 0);
  return {
    defs: r.defs,
    values: r.decoded.values,
    version,
    variant: r.variant,
    motor: { fwMajor: snap.fw.major, fwMinor: snap.fw.minor, poles: num('si_motor_poles'), flux: num('foc_motor_flux_linkage'), cells: num('si_battery_cells') },
  };
}

/**
 * The Refloat settings stored in a backup, for carrying over to a newer Refloat on
 * the same controller. Blocked for another controller's backup.
 */
export async function oldRefloatFromBackup(snap: Snapshot, backup: Backup, inflate: Inflate): Promise<OldRefloat> {
  if (backup.board.uuid !== snap.fw.uuid) {
    throw new IntegrityError('This backup is from a different controller. Carrying its settings over is blocked.');
  }
  if (!backup.refloat?.defsXmlCompressed) throw new IntegrityError('This backup has no Refloat settings');
  const xml = new TextDecoder().decode(await qUncompress(fromBase64(backup.refloat.defsXmlCompressed), inflate));
  const defs = parseParamsXml(xml, 'refloat-backup', `Refloat layout from backup ${backup.id}`);
  const decoded = decodeExact(defs, fromBase64(backup.refloat.raw), 'Backup Refloat settings');
  const variant = identifyRefloatVariant(defs.serOrder, defs.signature);
  return {
    defs,
    values: decoded.values,
    version: variantVersion(variant) ?? parseVersion(backup.refloat.variant),
    controllerUuid: backup.board.uuid,
    backupId: backup.id,
    createdAt: backup.createdAt,
  };
}

/**
 * The newest backup of this controller whose Refloat layout differs from the
 * board's: the settings from before the last Refloat update. Backups taken since
 * the update (same layout, e.g. before an audit fix) do not hide it; the app lets
 * the rider dismiss the offer instead. null when there is none.
 */
export function carryOverCandidate(snap: Snapshot, backups: Backup[]): Backup | null {
  const r = snap.refloat;
  if (!r?.variant) return null;
  return (
    backups
      .filter((b) => b.board.uuid === snap.fw.uuid && b.refloat?.defsXmlCompressed && b.refloat.signature !== r.decoded.signature)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0] ?? null
  );
}

const sameValue = (a: number, b: number) => Math.abs(a - b) <= 1e-6 * Math.max(1, Math.abs(a), Math.abs(b));

/**
 * Carry-over values may only be what planCarryOver derives from this controller's
 * backup (with or without the torque conversion), so the write gate does not trust
 * the caller: fault settings are the rider's own old values, per-cell voltages are
 * never sent to a pack-volt build, and excluded settings are refused.
 */
function assertCarriedFromBackup(snap: Snapshot, carryFrom: OldRefloat | undefined, proposed: ProposedChange[]) {
  if (!carryFrom) throw new IntegrityError('Carry-over needs the backup it comes from');
  if (carryFrom.controllerUuid !== snap.fw.uuid) {
    throw new IntegrityError('This backup is from a different controller. Carrying its settings over is blocked.');
  }
  const board = boardRefloatOf(snap)!;
  const allowed = [planCarryOver(carryFrom, board), planCarryOver(carryFrom, board, { convertTorque: true })];
  for (const c of proposed) {
    const ok = allowed.some((p) => p.changes.some((x) => x.field === c.field && typeof x.to === 'number' && typeof c.to === 'number' && sameValue(x.to, c.to)));
    if (!ok) throw new IntegrityError(`${c.field}: ${c.to} is not the value carried over from backup ${carryFrom.backupId}`);
  }
}

/**
 * Turn planned Refloat changes (a tune, a carry-over or a symptom fix) into a write
 * plan. The gates differ from the audit whitelist on purpose:
 *  - tune / symptom: only Refloat tune settings, never fault, meta or hardware ones
 *  - carry-over: the rider's own previous values on the same controller, like Refloat's
 *    own restore (fault settings included, "Disable Package" never). Each value must be
 *    exactly what planCarryOver derives from `opts.carryFrom` (assertCarriedFromBackup).
 * All: numbers only, inside the installed version's range, unknown builds read-only,
 * and the payload may differ only in the selected fields (buildPayload).
 */
export function buildRefloatPlan(
  snap: Snapshot,
  proposed: ProposedChange[],
  kind: RefloatWriteKind,
  source: string,
  opts: { carryFrom?: OldRefloat } = {},
): WritePlan {
  const r = snap.refloat;
  if (!r) throw new IntegrityError('Refloat settings were not read');
  if (!r.variant) throw new IntegrityError('Unknown Refloat build: Refloat settings are read-only');
  if (kind === 'carry-over') assertCarriedFromBackup(snap, opts.carryFrom, proposed);
  const changes: PlannedChange[] = [];
  const seen = new Set<string>();
  for (const c of proposed) {
    if (seen.has(c.field)) throw new IntegrityError(`Two changes for ${c.field}`);
    seen.add(c.field);
    const def = r.defs.params[c.field];
    const current = r.decoded.values[c.field];
    if (!def || !r.defs.serOrder.includes(c.field)) throw new IntegrityError(`${c.field} is not a Refloat setting on this board`);
    if (c.field.startsWith('meta.')) throw new IntegrityError(`${c.field} is managed by Refloat itself`);
    if (kind !== 'carry-over' && !isTuneWritable(c.field, r.defs)) throw new IntegrityError(`${c.field} is not a tune setting this tool may change`);
    if (typeof current !== 'number' || typeof c.to !== 'number') throw new IntegrityError(`${c.field} is not a number on this board`);
    if (!inRange(def, c.to)) throw new IntegrityError(`${c.field}: ${c.to} is outside the allowed range`);
    const to = quantize(def, c.to);
    if (to === current) continue;
    changes.push({ target: 'refloat', field: c.field, label: c.label, from: current, to, ruleId: kind, reason: c.why, source });
  }
  const plan: WritePlan = { changes };
  if (changes.length) plan.refloat = { before: r.decoded, payload: buildPayload(r.decoded, changes) };
  return plan;
}

// ---------------------------------------------------------------- backup

export interface Backup {
  format: 'board-check-backup';
  version: 1;
  id: string;
  createdAt: string;
  reason: 'before-write' | 'before-restore' | 'manual';
  board: { profileId: string; hwName: string; uuid: string; firmware: string };
  mcconf: { defsId: string; signature: number; raw: string; xml: string };
  refloat?: { variant: string | null; signature: number; raw: string; xml: string; defsXmlCompressed: string };
  appconf?: { defsId: string; signature: number; raw: string; xml: string };
}

export function makeBackup(snap: Snapshot, profileId: string, reason: Backup['reason']): Backup {
  const createdAt = new Date().toISOString();
  const b: Backup = {
    format: 'board-check-backup',
    version: 1,
    id: `${createdAt.replace(/[-:.TZ]/g, '').slice(0, 14)}-${snap.fw.uuid.slice(-6)}`,
    createdAt,
    reason,
    board: { profileId, hwName: snap.fw.hwName, uuid: snap.fw.uuid, firmware: snap.firmware },
    mcconf: {
      defsId: snap.mcconf.defs.id, signature: snap.mcconf.signature, raw: toBase64(snap.mcconf.raw),
      xml: configToXml('MCConfiguration', snap.mcconf.defs, snap.mcconf.values),
    },
  };
  if (snap.refloat) {
    const r = snap.refloat;
    b.refloat = {
      variant: r.variant?.id ?? null, signature: r.decoded.signature, raw: toBase64(r.decoded.raw),
      xml: configToXml('CustomConfiguration', r.defs, r.decoded.values), defsXmlCompressed: toBase64(r.xmlCompressed),
    };
  }
  if (snap.appconf) {
    b.appconf = {
      defsId: snap.appconf.defs.id, signature: snap.appconf.signature, raw: toBase64(snap.appconf.raw),
      xml: configToXml('APPConfiguration', snap.appconf.defs, snap.appconf.values),
    };
  }
  return b;
}

export function parseBackup(json: string): Backup {
  const b = JSON.parse(json) as Backup;
  if (b?.format !== 'board-check-backup' || b.version !== 1 || !b.mcconf?.raw) throw new Error('Not a Board Check backup file');
  return b;
}

// ---------------------------------------------------------------- apply

export interface FieldResult {
  target: WritableTarget;
  field: string;
  label: string;
  expected: number;
  actual: number | null;
  ok: boolean;
  note?: string;
}

export interface ApplyResult {
  ok: boolean;
  fields: FieldResult[];
  /** Fields that changed although we did not ask for it (e.g. firmware limits). */
  unexpected: { target: WritableTarget; field: string; before: string; after: string }[];
  written: WritableTarget[];
  backup: Backup;
  error?: string;
}

/** Fields the package itself changes on every write (Refloat resets meta.is_default). */
const EXPECTED_SIDE_EFFECTS: Record<WritableTarget, Set<string>> = {
  mcconf: new Set(),
  refloat: new Set(['meta.is_default']),
};

interface ApplyOpts {
  profileId: string;
  lifted: boolean;
  saveBackup: (b: Backup) => Promise<void>;
  onStep?: OnStep;
  /** Delay before reading back, to let the board finish writing flash. */
  settleMs?: number;
}

async function assertSafe(vesc: Vesc, snap: Snapshot, lifted: boolean) {
  const items = await checkSafety(vesc, !!snap.refloat, lifted);
  const bad = items.filter((i) => !i.ok);
  if (bad.length) throw new SafetyError(`Not safe to write: ${bad.map((b) => `${b.label} (${b.detail})`).join('; ')}`, items);
}

async function assertUnchanged(vesc: Vesc, snap: Snapshot, which: { mc: boolean; rf: boolean }) {
  if (which.mc && !bytesEqual(await vesc.getMcconf(), snap.mcconf.raw)) {
    throw new IntegrityError('Motor settings changed since the check. Run the check again.');
  }
  if (which.rf && snap.refloat && !bytesEqual(await vesc.getCustomConfig(0), snap.refloat.decoded.raw)) {
    throw new IntegrityError('Refloat settings changed since the check. Run the check again.');
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function writeAndVerify(
  vesc: Vesc,
  target: WritableTarget,
  before: DecodedConfig,
  payload: Uint8Array,
  changes: { field: string; label: string; to: number }[],
  settleMs: number,
): Promise<{ fields: FieldResult[]; unexpected: ApplyResult['unexpected'] }> {
  let ackError: Error | null = null;
  try {
    if (target === 'mcconf') await vesc.setMcconf(payload);
    else await vesc.setCustomConfig(payload, 0);
  } catch (e) {
    ackError = e as Error; // Still read back: the write may have landed.
  }
  if (settleMs) await sleep(settleMs);
  const rawAfter = target === 'mcconf' ? await vesc.getMcconf() : await vesc.getCustomConfig(0);
  const after = deserializeConfig(before.defs, rawAfter);
  const fields: FieldResult[] = changes.map((c) => {
    const actual = after.values[c.field];
    const ok = typeof actual === 'number' && actual === c.to;
    let note: string | undefined;
    if (!ok && typeof actual === 'number') {
      note =
        actual === before.values[c.field]
          ? 'The board kept the old value. It either refused the change or capped it at its hardware limit.'
          : `The board saved ${describeValue(before.defs.params[c.field], actual)} instead. Controllers cap some settings at their hardware limits.`;
    }
    return { target, field: c.field, label: c.label, expected: c.to, actual: typeof actual === 'number' ? actual : null, ok, note };
  });
  const asked = new Set(changes.map((c) => c.field));
  const unexpected = before.defs.serOrder
    .filter((n) => !asked.has(n) && !EXPECTED_SIDE_EFFECTS[target].has(n))
    .filter((n) => before.values[n] !== after.values[n])
    .map((n) => ({
      target, field: n,
      before: describeValue(before.defs.params[n], before.values[n]!),
      after: describeValue(before.defs.params[n], after.values[n]!),
    }));
  if (ackError && fields.some((f) => !f.ok)) throw new Error(`Write failed: ${ackError.message}`);
  return { fields, unexpected };
}

export async function applyPlan(vesc: Vesc, snap: Snapshot, plan: WritePlan, opts: ApplyOpts): Promise<ApplyResult> {
  if (!plan.changes.length) throw new Error('Nothing selected to change');
  if (!opts.lifted) throw new SafetyError('Please confirm the board is lifted off the ground');
  const settle = opts.settleMs ?? 300;

  await step(opts.onStep, 'safety', 'Checking the board is safe to write', () => assertSafe(vesc, snap, opts.lifted));
  if (plan.changes.some((c) => PACK_FIELDS.has(`${c.target}:${c.field}`))) {
    await step(opts.onStep, 'pack', 'Checking the battery matches its cell count', async () =>
      assertPackMatches(plan.changes, cellsOf(snap), (await vesc.values()).vIn),
    );
  }
  await step(opts.onStep, 'unchanged', 'Checking nothing changed since the check', () =>
    assertUnchanged(vesc, snap, { mc: !!plan.mcconf, rf: !!plan.refloat }),
  );
  await step(opts.onStep, 'integrity', 'Verifying the data can be written back exactly', async () => {
    if (plan.mcconf && !roundTripOk(snap.mcconf.defs, snap.mcconf.raw)) throw new IntegrityError('Motor settings do not round-trip');
    if (plan.refloat && !roundTripOk(snap.refloat!.defs, snap.refloat!.decoded.raw)) throw new IntegrityError('Refloat settings do not round-trip');
  });
  const backup = makeBackup(snap, opts.profileId, 'before-write');
  await step(opts.onStep, 'backup', 'Saving a backup', () => opts.saveBackup(backup));

  const result: ApplyResult = { ok: false, fields: [], unexpected: [], written: [], backup };
  try {
    if (plan.mcconf) {
      const changes = plan.changes.filter((c) => c.target === 'mcconf');
      const r = await step(opts.onStep, 'write-mcconf', 'Writing motor settings', () =>
        writeAndVerify(vesc, 'mcconf', plan.mcconf!.before, plan.mcconf!.payload, changes, settle),
      );
      result.fields.push(...r.fields);
      result.unexpected.push(...r.unexpected);
      result.written.push('mcconf');
    }
    if (plan.refloat) {
      await step(opts.onStep, 'safety2', 'Re-checking the board before Refloat', () => assertSafe(vesc, snap, opts.lifted));
      const changes = plan.changes.filter((c) => c.target === 'refloat');
      const r = await step(opts.onStep, 'write-refloat', 'Writing Refloat settings', () =>
        writeAndVerify(vesc, 'refloat', plan.refloat!.before, plan.refloat!.payload, changes, settle),
      );
      result.fields.push(...r.fields);
      result.unexpected.push(...r.unexpected);
      result.written.push('refloat');
    }
    result.ok = result.fields.every((f) => f.ok);
  } catch (e) {
    result.error = (e as Error).message;
  }
  return result;
}

// ---------------------------------------------------------------- restore

export interface RestoreResult {
  ok: boolean;
  restored: WritableTarget[];
  mismatches: string[];
  safetyBackup: Backup;
  error?: string;
}

/** Write a backup's raw configs back to the same board, then verify byte for byte. */
export async function restoreBackup(
  vesc: Vesc,
  snap: Snapshot,
  backup: Backup,
  opts: Omit<ApplyOpts, 'profileId'> & { profileId: string },
): Promise<RestoreResult> {
  if (backup.board.uuid !== snap.fw.uuid) {
    throw new IntegrityError('This backup is from a different controller. Restoring it would copy another board\'s calibration, so it is blocked.');
  }
  if (backup.mcconf.signature !== snap.mcconf.signature) {
    throw new IntegrityError(`This backup is from firmware ${backup.board.firmware}; the board now runs ${snap.firmware}. Restore is blocked.`);
  }
  const mcRaw = fromBase64(backup.mcconf.raw);
  if (!roundTripOk(snap.mcconf.defs, mcRaw)) throw new IntegrityError('Backup motor settings are damaged');
  let rfRaw: Uint8Array | null = null;
  if (backup.refloat && snap.refloat) {
    if (backup.refloat.signature !== snap.refloat.decoded.signature) {
      throw new IntegrityError('The Refloat version on the board differs from the backup. Restore is blocked.');
    }
    rfRaw = fromBase64(backup.refloat.raw);
    if (!roundTripOk(snap.refloat.defs, rfRaw)) throw new IntegrityError('Backup Refloat settings are damaged');
  }
  if (!opts.lifted) throw new SafetyError('Please confirm the board is lifted off the ground');
  await step(opts.onStep, 'safety', 'Checking the board is safe to write', () => assertSafe(vesc, snap, opts.lifted));
  const safetyBackup = makeBackup(snap, opts.profileId, 'before-restore');
  await step(opts.onStep, 'backup', 'Backing up the current settings first', () => opts.saveBackup(safetyBackup));

  const res: RestoreResult = { ok: false, restored: [], mismatches: [], safetyBackup };
  const settle = opts.settleMs ?? 300;
  try {
    if (!bytesEqual(mcRaw, snap.mcconf.raw)) {
      await step(opts.onStep, 'write-mcconf', 'Restoring motor settings', async () => {
        try { await vesc.setMcconf(mcRaw); } catch { /* verify below */ }
        if (settle) await sleep(settle);
        const after = deserializeConfig(snap.mcconf.defs, await vesc.getMcconf());
        const want = deserializeConfig(snap.mcconf.defs, mcRaw);
        for (const n of snap.mcconf.defs.serOrder) if (after.values[n] !== want.values[n]) res.mismatches.push(n);
      });
      res.restored.push('mcconf');
    }
    if (rfRaw && snap.refloat && !bytesEqual(rfRaw, snap.refloat.decoded.raw)) {
      await step(opts.onStep, 'write-refloat', 'Restoring Refloat settings', async () => {
        try { await vesc.setCustomConfig(rfRaw!, 0); } catch { /* verify below */ }
        if (settle) await sleep(settle);
        const defs = snap.refloat!.defs;
        const after = deserializeConfig(defs, await vesc.getCustomConfig(0));
        const want = deserializeConfig(defs, rfRaw!);
        for (const n of defs.serOrder) {
          if (!EXPECTED_SIDE_EFFECTS.refloat.has(n) && after.values[n] !== want.values[n]) res.mismatches.push(`refloat.${n}`);
        }
      });
      res.restored.push('refloat');
    }
    res.ok = res.mismatches.length === 0;
  } catch (e) {
    res.error = (e as Error).message;
  }
  return res;
}
