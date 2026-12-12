/**
 * Pack, board and motor profile: the editable inputs the rules are computed from.
 * Presets come from the Float Hub docs' controller, motor and cell tables and from
 * Floatwheel's product pages; see docs/RESEARCH.md for every source.
 */
import floatHubJson from './data/floathub.json';
import hardwareJson from './data/hardware.json';
import { findCell, findMotor, resolveBattery, type FhCell, type FhController, type FhMotor, type FhBattery } from './sources/floathub.js';

/** Float Hub: regen capped at 35 A for 1P, 45 A for 2P, 20 A x P for 3P+. */
export function floatHubRegenCap(parallel: number): number {
  if (parallel <= 1) return 35;
  if (parallel === 2) return 45;
  return 20 * parallel;
}

export interface PackProfile {
  /** Cells in series. */
  cells: number;
  /** Cells in parallel. */
  parallel: number;
  /** Capacity of one cell, Ah. Omitted when no source was found. */
  capacityAh?: number;
  /** Cell "Discharge Max" from Float Hub's cell table, A. */
  cellMaxDischargeA: number;
  /** Float Hub cap on battery current max, A. */
  batteryCurrentCapA: number;
  /** Float Hub cap on battery regen current (positive number), A. Derived from P unless set. */
  regenCapA: number;
  /** VESC battery cutoff start / end, V per cell. */
  cellCutStartV: number;
  cellCutEndV: number;
  /** Text for the report only. */
  cellName: string;
  /** Battery name from Float Hub's battery table, or "20s2p Molicel P28A" for a custom pack. */
  batteryName?: string;
}

export interface BoardProfile {
  id: BoardId;
  name: string;
  /** Tire outer diameter, mm: the rider's tire when given, else the board's stock tire. */
  tireDiameterMm: number;
  /** The tire the rider told us they have, mm. The wheel size check runs only when this is known. */
  riderTireMm?: number;
  motorName: string;
  motorPoles: number;
  /** Motor current max from Float Hub's motor table, A. */
  motorMaxA: number;
  /** Controller rated max current from Float Hub's controller table, A. */
  controllerRatedA: number;
  /** Suggested l_max_vin before firmware clamping, V. */
  vinMax: number;
  /** Suggested l_min_vin, V. */
  vinMin: number;
  /** IMU sample rate (Float Hub "Sample Rate" column; 800 = BMI160, 832 = LSM6DS3). */
  imuSampleRateHz: number;
  /** 1 if the board has a smart BMS on CAN (VESC BMS protocol), 0 if not. Omitted when unknown. */
  hasCanBms?: number;
  /** Float Hub zero vector frequency, Hz. */
  zeroVectorHz: number;
  /** 1 = Float Hub's Atom-only extras apply (ERPM limit start 90%). */
  atomExtras?: number;
  /** 1 = Float Hub enables "short low-side FETs on zero duty" for this controller (Atom, JetFleet). */
  shortLsOnZeroDuty?: number;
  /** Sensored ERPM start as a fraction of sensorless ERPM (0.9; JetFleet 0.8). */
  slErpmStartRatio?: number;
}

export interface MotorProfile {
  /** Detection ranges from Float Hub's motor table (min / max / caution margin). */
  rMinMilliOhm: number;
  rMaxMilliOhm: number;
  rMarginMilliOhm: number;
  lMinMicroH: number;
  lMaxMicroH: number;
  lMarginMicroH: number;
  fluxMinMilliWb: number;
  fluxMaxMilliWb: number;
  fluxMarginMilliWb: number;
  /** Float Hub default observer (foc_observer_type enum) and saturation compensation mode. */
  observerType: number;
  satCompMode: number;
}

/** Facts only the connected controller can tell us. Unknown offline. */
export interface DeviceFacts {
  /** Hardware upper limit for l_max_vin (HW_LIM_VIN). */
  hwVinMax?: number;
}

export interface Profile {
  pack: PackProfile;
  board: BoardProfile;
  motor: MotorProfile;
  device: DeviceFacts;
}

export type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K] };

/** Deep-merge a partial profile (from a JSON file or the UI) over a base (default: Atom). */
export function mergeProfile(partial: DeepPartial<Profile> | undefined, base: Profile = DEFAULT_PROFILE): Profile {
  const pack = { ...base.pack, ...(partial?.pack ?? {}) } as PackProfile;
  // If P changed but the regen cap was not given explicitly, follow Float Hub's rule.
  if (partial?.pack?.parallel !== undefined && partial.pack.regenCapA === undefined) {
    pack.regenCapA = floatHubRegenCap(pack.parallel);
  }
  return {
    pack,
    board: { ...base.board, ...(partial?.board ?? {}) } as BoardProfile,
    motor: { ...base.motor, ...(partial?.motor ?? {}) } as MotorProfile,
    device: { ...base.device, ...(partial?.device ?? {}) } as DeviceFacts,
  };
}

export function presetProfile(id: BoardId, partial?: DeepPartial<Profile>): Profile {
  const base = BOARD_PRESETS[id];
  if (!base) throw new Error(`Unknown board '${id}'. Known: ${Object.keys(BOARD_PRESETS).join(', ')}`);
  return mergeProfile(partial, base);
}

/** Flatten a profile to dotted paths for the expression resolver (numbers only). */
export function profileValues(p: Profile): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [ns, obj] of Object.entries(p)) {
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      if (typeof v === 'number') out[`${ns}.${k}`] = v;
    }
  }
  return out;
}

// ---------------------------------------------------------------- boards from Float Hub data

/**
 * Board presets are generated from Float Hub's published tables
 * (src/core/data/floathub.json, refreshed by scripts/sync-floathub.ts) plus
 * the prose rules in floatHubDefaults() below. A board is a controller with
 * its default motor, battery and tire; the rider can swap any of those.
 */
export type BoardId = string;

export const FLOAT_HUB = floatHubJson as unknown as {
  source: { url: string; postVersion: number | null; postUpdatedAt: string | null; appStoreVersion?: string };
  lastUpdated: string | null;
  appVersion: string | null;
  controllers: FhController[];
  motors: FhMotor[];
  batteries: FhBattery[];
  cells: FhCell[];
  issues: string[];
};

/** Ids kept stable for the boards that existed before the data was generated (backups store them). */
const LEGACY_IDS: Record<string, string> = {
  'Floatwheel Atom': 'atom',
  'Floatwheel ADV': 'adv1',
  'Floatwheel ADV2 (Early Batch)': 'adv2-early',
  "Floatwheel ADV2 (April '25+)": 'adv2',
};

export function slugify(name: string): string {
  return name.toLowerCase().replace(/['’‘]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

export const controllerId = (name: string) => LEGACY_IDS[name] ?? slugify(name);

/** Friendlier names for a few Float Hub labels. */
const FRIENDLY: Record<string, string> = {
  adv1: 'Floatwheel ADV (first generation)',
  'adv2-early': 'Floatwheel ADV2 (bought before April 2025)',
  adv2: 'Floatwheel ADV2 (bought April 2025 or later)',
};

export interface FloatHubDefaults {
  zeroVectorHz: number;
  observerType: number;
  satCompMode: number;
  vinMax: number;
  atomExtras: number;
  shortLsOnZeroDuty: number;
  slErpmStartRatio: number;
  hasCanBms?: number;
}

/**
 * Float Hub's prose rules, coded by hand. The sync flags any change to these
 * sections of the post ("Needs a person") so this function is kept in step.
 * Enum values: foc_observer_type 0 Ortega Original, 2 Ortega Lambda Comp,
 * 3 MXLemming Lambda Comp; foc_sat_comp_mode 0 Disabled, 2 Lambda.
 */
export function floatHubDefaults(controller: FhController, motor: FhMotor): FloatHubDefaults {
  const c = controller.name;
  const isJetFleet = /^jetfleet/i.test(c);
  const isAtom = c === 'Floatwheel Atom';
  const isAdv2 = /^floatwheel adv2/i.test(c);
  const motorBase = motor.name.replace(/\s*\(.*$/, '');

  // Misc Parameters > Observer Defaults; JetFleet Exceptions > Observer Type.
  let observerType = 2;
  let satCompMode = 2;
  if (/^(CannonCore V3|BabyCore)$/i.test(motorBase)) [observerType, satCompMode] = [3, 0];
  else if (motorBase === 'Hypercore' && !isJetFleet) [observerType, satCompMode] = [0, 0]; // "Hypercore Crunch Fix", on by default
  if (isJetFleet) observerType = 3;

  return {
    // Advanced Defaults: 28 kHz, ADV2 25 kHz; JetFleet Exceptions: 30 kHz.
    zeroVectorHz: isJetFleet ? 30000 : isAdv2 ? 25000 : 28000,
    observerType,
    satCompMode,
    // Controllers table; "Firmware Max" = Other Behaviors: 200 V, truncated to the hardware limit.
    vinMax: controller.maxInputV ?? 200,
    // Floatwheel Atom section: ERPM Limit Start 90% and Short Low-Side FETs, Atom only.
    atomExtras: isAtom ? 1 : 0,
    // ... and JetFleet Exceptions: Short Fets on Zero Duty.
    shortLsOnZeroDuty: isAtom || isJetFleet ? 1 : 0,
    // Other Behaviors: Sensored ERPM Start 0.9 x Sensorless; JetFleet 0.8.
    slErpmStartRatio: isJetFleet ? 0.8 : 0.9,
    // Not in Float Hub: Floatwheel product pages (ADV2 smart BMS on CAN, Atom charge-only BMS).
    ...(isAtom ? { hasCanBms: 0 } : isAdv2 ? { hasCanBms: 1 } : {}),
  };
}

/**
 * Stock tires where the maker's own spec differs from Float Hub's table. Float Hub lists the
 * Atom at 240 mm, the smaller tire of the early beta boards; production Atoms ship with
 * Floatwheel's 10×6-5 slick on a 5-inch hub (floatwheel.co Atom product page, 2026-11-12).
 */
export const STOCK_TIRES: Record<string, { mm: number; size: string; source: string }> = {
  atom: { mm: 254, size: '10×6-5', source: 'Floatwheel Atom product page: "Production Atom comes with our 10×6-5 slick tire on a 5-inch hub."' },
};

/** Tire sizes read "diameter × width - rim", in inches (10×6-5 is a 10-inch tire). */
export const MM_PER_INCH = 25.4;

const CUTOFFS = { cellCutStartV: 2.7, cellCutEndV: 2.5, batteryCurrentCapA: 90 };

export interface PartChoice {
  /** Motor name from the motor table. */
  motor?: string;
  /** Battery: a battery table name, or a custom pack. */
  battery?: string | { series: number; parallel: number; cell: string };
  tireDiameterMm?: number;
}

export function motorProfile(m: FhMotor, d: Pick<FloatHubDefaults, 'observerType' | 'satCompMode'>): MotorProfile {
  return {
    rMinMilliOhm: m.resistance.min, rMaxMilliOhm: m.resistance.max, rMarginMilliOhm: m.resistance.margin,
    lMinMicroH: m.inductance.min, lMaxMicroH: m.inductance.max, lMarginMicroH: m.inductance.margin,
    fluxMinMilliWb: m.fluxLinkage.min, fluxMaxMilliWb: m.fluxLinkage.max, fluxMarginMilliWb: m.fluxLinkage.margin,
    observerType: d.observerType, satCompMode: d.satCompMode,
  };
}

function packFor(choice: PartChoice['battery'], fallback: string): PackProfile {
  let series: number, parallel: number, cell: FhCell | null, label: string;
  if (choice && typeof choice === 'object') {
    cell = findCell(FLOAT_HUB.cells, choice.cell);
    if (!cell) throw new Error(`Unknown cell '${choice.cell}'`);
    ({ series, parallel } = choice);
    label = `${series}s${parallel}p ${cell.name}`;
  } else {
    const r = resolveBattery(FLOAT_HUB, choice ?? fallback);
    if (!r.battery) throw new Error(`Unknown battery '${choice ?? fallback}'`);
    ({ series, parallel, cell } = r.battery);
    label = r.battery.label;
  }
  return {
    cells: series, parallel, capacityAh: cell.capacityAh, cellMaxDischargeA: cell.dischargeMaxA,
    regenCapA: floatHubRegenCap(parallel), cellName: cell.name.replace(/\s*\(.*\)$/, ''), batteryName: label, ...CUTOFFS,
  };
}

/** Build the profile for a controller with its default parts, or with the rider's own. */
export function buildProfile(id: BoardId, parts: PartChoice = {}): Profile {
  const controller = FLOAT_HUB.controllers.find((c) => controllerId(c.name) === id);
  if (!controller) throw new Error(`Unknown board '${id}'`);
  const motor = findMotor(FLOAT_HUB.motors, parts.motor ?? controller.defaultMotor);
  if (!motor) throw new Error(`Unknown motor '${parts.motor ?? controller.defaultMotor}'`);
  const d = floatHubDefaults(controller, motor);
  const { hasCanBms, ...flags } = d;
  return {
    pack: packFor(parts.battery, controller.defaultBattery),
    board: {
      id, name: controller.name, tireDiameterMm: parts.tireDiameterMm ?? STOCK_TIRES[id]?.mm ?? controller.tireDiameterMm,
      ...(parts.tireDiameterMm ? { riderTireMm: parts.tireDiameterMm } : {}),
      motorName: motor.name.replace(/\s*\(.*\)$/, ''), motorPoles: motor.poles, motorMaxA: motor.currentMaxA,
      controllerRatedA: controller.ratedMaxA, vinMin: 18, imuSampleRateHz: controller.sampleRateHz,
      ...(hasCanBms !== undefined ? { hasCanBms } : {}),
      zeroVectorHz: flags.zeroVectorHz, vinMax: flags.vinMax, atomExtras: flags.atomExtras,
      shortLsOnZeroDuty: flags.shortLsOnZeroDuty, slErpmStartRatio: flags.slErpmStartRatio,
    },
    motor: motorProfile(motor, d),
    device: {},
  };
}

/** The Floatwheel ids are always present (checked below), so they are typed as such. */
export type LegacyBoardId = 'atom' | 'adv1' | 'adv2-early' | 'adv2';
export const BOARD_PRESETS: Record<LegacyBoardId, Profile> & Record<BoardId, Profile> = Object.fromEntries(
  FLOAT_HUB.controllers.map((c) => [controllerId(c.name), buildProfile(controllerId(c.name))]),
) as Record<LegacyBoardId, Profile> & Record<BoardId, Profile>;
for (const id of ['atom', 'adv1', 'adv2-early', 'adv2'] as const) {
  if (!BOARD_PRESETS[id]) throw new Error(`Float Hub data no longer has the board '${id}': update LEGACY_IDS in profile.ts`);
}

export const BOARD_LABELS: Record<BoardId, string> = Object.fromEntries(
  FLOAT_HUB.controllers.map((c) => [controllerId(c.name), FRIENDLY[controllerId(c.name)] ?? c.name]),
);

/** Motors and batteries the rider can pick, for the UI. */
export const MOTOR_NAMES = FLOAT_HUB.motors.map((m) => m.name);
export const BATTERY_CHOICES = FLOAT_HUB.batteries.map((b) => ({ name: b.name, label: `${b.category === 'Stock' ? '' : b.category + ' '}${b.name} (${b.series}s${b.parallel}p ${b.cellType})`.trim() }));
export const CELL_NAMES = FLOAT_HUB.cells.map((c) => c.name);

export const DEFAULT_PROFILE: Profile = BOARD_PRESETS.atom;

/**
 * Limits the firmware applies per controller (HW_LIM_* in bldc hwconf), keyed by the
 * hardware name COMM_FW_VERSION reports. Generated by scripts/sync-hardware.ts.
 */
export const HARDWARE = (hardwareJson as unknown as {
  source: { repo: string; commit: string };
  hardware: Record<string, { vin?: [number, number]; current?: [number, number]; currentIn?: [number, number]; currentAbs?: [number, number]; files: string[] }>;
}).hardware;

export const KNOWN_HARDWARE: Record<string, { vinMax: number; currentAbsMax?: number; source: string }> = Object.fromEntries(
  Object.entries(HARDWARE)
    .filter(([, h]) => h.vin)
    .map(([name, h]) => [name, { vinMax: h.vin![1], currentAbsMax: h.currentAbs?.[1], source: `bldc ${h.files.join(', ')}: HW_LIM_VIN ${h.vin!.join(', ')}` }]),
);

const alnum = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/** Boards whose controller is this hardware name (exact name match, or the Floatwheel ADV family). */
export function boardsForHardware(hwName: string): BoardId[] {
  if (/^ADV/i.test(hwName)) return Object.keys(BOARD_PRESETS).filter((id) => /^Floatwheel/i.test(BOARD_PRESETS[id]!.board.name));
  return Object.keys(BOARD_PRESETS).filter((id) => alnum(BOARD_PRESETS[id]!.board.name) === alnum(hwName));
}

/** Tried first when several boards fit equally well. */
const PREFERRED: BoardId[] = ['atom', 'adv2', 'adv1'];

/**
 * Best guess of the board from its motor config: cell count plus which motor's
 * detection ranges the measured resistance falls in. Floatwheel hardware names
 * (ADV...) narrow it to Floatwheel boards. The user always confirms.
 */
export function suggestBoard(mc: Record<string, number>, hwName?: string): { id: BoardId | null; reason: string; candidates: BoardId[] } {
  const cells = mc.si_battery_cells;
  const rMilli = (mc.foc_motor_r ?? 0) * 1000;
  const ids = Object.keys(BOARD_PRESETS).sort((a, b) => {
    const ia = PREFERRED.indexOf(a), ib = PREFERRED.indexOf(b);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
  });
  const floatwheelHw = hwName ? /^ADV/i.test(hwName) : undefined;
  const byHw = hwName ? boardsForHardware(hwName) : [];
  const pool = byHw.length ? ids.filter((id) => byHw.includes(id)) : ids;
  const fits = (id: BoardId) => {
    const m = BOARD_PRESETS[id]!.motor;
    return rMilli >= m.rMinMilliOhm - m.rMarginMilliOhm && rMilli <= m.rMaxMilliOhm + m.rMarginMilliOhm;
  };
  const both = pool.filter((id) => BOARD_PRESETS[id]!.pack.cells === cells && fits(id));
  if (both.length) {
    const p = BOARD_PRESETS[both[0]!]!;
    return { id: both[0]!, candidates: both, reason: `${cells}-cell battery and a ${p.board.motorName}-sized motor${both.length > 1 ? ` (${both.length - 1} other board${both.length > 2 ? 's' : ''} also fit)` : ''}` };
  }
  const byCells = pool.filter((id) => BOARD_PRESETS[id]!.pack.cells === cells);
  if (byCells.length === 1 || (byCells.length && floatwheelHw)) return { id: byCells[0]!, candidates: byCells, reason: `${cells}-cell battery` };
  return { id: null, candidates: byCells, reason: `${cells ?? '?'}-cell battery and motor resistance ${rMilli.toFixed(0)} mΩ do not match one known board` };
}
