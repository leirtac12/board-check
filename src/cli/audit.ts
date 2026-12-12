#!/usr/bin/env node
/**
 * Offline audit CLI.
 *
 *   npm run audit -- --motor fixtures/atom_motor.xml --refloat fixtures/atom_refloat.xml
 *   npm run audit -- --board adv2 --refloat fixtures/adv2_refloat_dado.xml
 *
 * Options:
 *   --board <id>            atom (default), adv1, adv2-early, adv2
 *   --motor / --refloat / --app <file.xml>   any combination of exported configs
 *   --profile <file.json>   partial profile to merge over the board preset
 *   --enable <id,...>       enable rules by id or 'source:<key>' (e.g. source:refloat)
 *   --disable <id,...>      disable rules
 *   --hw-vin-max <V>        tell the audit the controller's hardware max input voltage
 *   --tire <inches>         your tire's diameter (first sidewall number, e.g. 10 for 10x6-5); enables the wheel size check
 *   --json                  print the raw audit result as JSON
 */
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import {
  formatReport,
  loadXmlConfigs,
  MM_PER_INCH,
  presetProfile,
  runAudit,
  toNumeric,
  type BoardId,
  type DeepPartial,
  type Profile,
} from '../core/index.js';

const { values } = parseArgs({
  options: {
    board: { type: 'string', default: 'atom' },
    motor: { type: 'string' },
    refloat: { type: 'string' },
    app: { type: 'string' },
    profile: { type: 'string' },
    enable: { type: 'string' },
    disable: { type: 'string' },
    'hw-vin-max': { type: 'string' },
    tire: { type: 'string' },
    json: { type: 'boolean', default: false },
  },
});

if (!values.motor && !values.refloat && !values.app) {
  console.error('usage: audit [--board atom|adv1|adv2-early|adv2] [--motor mc.xml] [--refloat rf.xml] [--app app.xml] [--profile p.json] [--enable ids] [--disable ids] [--hw-vin-max V] [--tire inches] [--json]');
  process.exit(2);
}

const partial: DeepPartial<Profile> = values.profile ? JSON.parse(readFileSync(values.profile, 'utf8')) : {};
if (values['hw-vin-max']) partial.device = { ...(partial.device ?? {}), hwVinMax: Number(values['hw-vin-max']) };
if (values.tire) {
  const mm = Math.round(Number(values.tire) * MM_PER_INCH * 10) / 10;
  if (!(mm >= 150 && mm <= 400)) {
    console.error(`--tire ${values.tire}: give the diameter in inches, e.g. 10 or 11.5`);
    process.exit(2);
  }
  partial.board = { ...(partial.board ?? {}), tireDiameterMm: mm, riderTireMm: mm };
}
const profile = presetProfile(values.board as BoardId, partial);

const read = (f?: string) => (f ? readFileSync(f, 'utf8') : undefined);
const loaded = loadXmlConfigs({ mcconf: read(values.motor), refloat: read(values.refloat), appconf: read(values.app) });
const split = (s?: string) => (s ? s.split(',').map((x) => x.trim()).filter(Boolean) : undefined);
const result = runAudit({ ...toNumeric(loaded), profile, enable: split(values.enable), disable: split(values.disable) });

if (values.json) {
  console.log(JSON.stringify(result, (k, v) => (k === 'rule' || k === 'group' ? v.id ?? v.label : v), 2));
} else {
  const files = [values.motor, values.refloat, values.app].filter(Boolean).join(' + ');
  console.log(formatReport(result, { title: `${profile.board.name} config audit`, origin: `offline: ${files}`, profile }));
}
