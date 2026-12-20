import type { Expr } from '../expr.js';

export type Severity = 'error' | 'warn' | 'info';
/** Configs the tool can read. Only mcconf and refloat can ever be written. */
export type ConfigTarget = 'mcconf' | 'refloat' | 'appconf';
export type WritableTarget = 'mcconf' | 'refloat';
export type RuleKind = 'equals' | 'range' | 'bitClear' | 'chain' | 'note' | 'regenHeadroom' | 'hallTable' | 'anyNonZero' | 'refloatUnits';

export interface ChainLink {
  label: string;
  expr: Expr;
}

export interface Rule {
  id: string;
  /** Key into RuleSet.sources. */
  source: string;
  enabledByDefault: boolean;
  severity: Severity;
  target: ConfigTarget | 'cross';
  field: string;
  kind: RuleKind;
  /** Plain-language title and explanation for the app. */
  title: string;
  plain: string;
  group: 'battery' | 'motor' | 'safety' | 'ride' | 'calibration';
  /** Technical explanation (report, "details" in the app). */
  rationale: string;
  /** 'set' = the rule may propose writing `expected`; 'none' = check only. */
  fix: 'set' | 'none';
  /** The setup procedure to run when a board-specific value is out of range. */
  setup?: string;
  /** The VESC Tool procedure that fixes this (the app shows where to find it). */
  procedure?: 'motorWizard' | 'imuWizard' | 'offsets';
  /** Field exists only in some config layouts: absent = not applicable rather than missing. */
  ifPresent?: boolean;
  /** Only evaluate when expr evaluates to one of these values. */
  appliesWhen?: { expr: Expr; in: number[] };

  // equals
  expected?: Expr;
  expectedLookup?: string;
  /** equals: values within [acceptMin, acceptMax] pass without a fix. */
  acceptMin?: Expr;
  acceptMax?: Expr;
  /**
   * equals as a one-sided limit: 'max' passes at or below expected (ceilings such as
   * current limits), 'min' at or above (floors such as cutoffs), 'absMax' passes when
   * the magnitude is at or below expected's (negative braking limits).
   */
  limit?: 'max' | 'min' | 'absMax';
  /** With an accept window: when outside it, suggest the nearest edge instead of `expected`. */
  fixTo?: 'nearest';
  /** equals on a Refloat voltage: compare in V/cell, write back in the board's own unit. */
  transform?: 'refloatVoltsPerCell';
  // range
  min?: Expr;
  max?: Expr;
  /** Outside [min,max] but within margin = caution rather than failure. */
  margin?: Expr;
  enumNames?: string[];
  // bitClear
  bit?: number;
  // note
  atLeast?: number;
  // chain
  chain?: ChainLink[];
  order?: 'asc' | 'desc';
  /** Chain links whose value is >= this are treated as "feature off" and skipped. */
  disabledAtOrAbove?: number;
  // anyNonZero / refloatUnits
  fields?: string[];

  supersedes?: string[];
  display?: { unit?: string; scale?: number; decimals?: number; percent?: boolean; labels?: Record<string, string> };
}

export interface LookupRow {
  cellsMin?: number;
  parallelMax?: number;
  totalMin?: number;
  value: Expr;
}

export interface LookupTable {
  comment?: string;
  vars: Record<string, Expr>;
  rows: LookupRow[];
}

export interface BoardUniqueGroup {
  target: ConfigTarget;
  label: string;
  patterns: string[];
  setup: string;
  procedure?: 'motorWizard' | 'imuWizard' | 'offsets';
}

export interface RuleSet {
  version: number;
  sources: Record<string, string>;
  tables: Record<string, LookupTable>;
  boardUnique: BoardUniqueGroup[];
  rules: Rule[];
}

export interface Whitelist {
  writable: Record<WritableTarget, string[]>;
  neverWrite: string[];
}

export interface RefloatVariant {
  id: string;
  label: string;
  /** 'total': tiltback_hv/lv are pack volts. 'perCellBelow10': values < 10 are V/cell, else pack volts. */
  voltageMode: 'total' | 'perCellBelow10';
  source: string;
  fields: string[];
  /** Layout signature (VESC Tool algorithm) when generated from the package source. */
  signature?: number;
  /** Releases that share this layout, e.g. "lukash/refloat@v1.3.1". */
  builds?: string[];
}

export type Status =
  | 'ok'
  | 'fail'
  | 'caution'
  | 'needs-device'
  | 'missing'
  | 'not-loaded'
  | 'not-applicable'
  | 'note'
  | 'superseded'
  | 'conflict';

export interface Fix {
  target: WritableTarget;
  field: string;
  from: number;
  to: number;
  ruleId: string;
  reason: string;
  source: string;
}

export interface ChainValue {
  label: string;
  value?: number;
  skipped?: string;
}

export interface Finding {
  rule: Rule;
  enabled: boolean;
  status: Status;
  current?: number;
  expected?: number;
  min?: number;
  max?: number;
  /** For transformed values: what is shown/compared (e.g. V/cell) vs what is stored. */
  compared?: { current: number; expected: number; unit: string };
  /** Passes but differs from the suggested value: within the allowed range, the rider's choice. */
  choice?: boolean;
  message: string;
  fix?: Fix;
  chain?: ChainValue[];
}

export interface BoardUniqueValue {
  group: BoardUniqueGroup;
  field: string;
  value: string;
}

export interface AuditResult {
  findings: Finding[];
  /** Fixes from enabled rules: the diff that phase 3 would offer to write. */
  fixes: Fix[];
  /** Fixes that disabled (optional) rules would add if turned on. */
  optionalFixes: Fix[];
  /** Consistency checks re-run on the config with `fixes` applied. */
  consistencyAfter: Finding[];
  refloatVariant: RefloatVariant | null;
  /** Values that belong to this physical board and must never be copied to another. */
  boardUnique: BoardUniqueValue[];
}
