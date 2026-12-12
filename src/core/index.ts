export * from './xml.js';
export * from './expr.js';
export * from './profile.js';
export * from './report.js';
export * from './vesctool.js';
export * from './tune/refloat.js';
export * from './tune/plan.js';
export * from './tune/symptoms.js';
export * from './rules/types.js';
export {
  runAudit,
  validateRuleSet,
  isWritable,
  approxEqual,
  identifyRefloatVariant,
  refloatPerCell,
  refloatNative,
  DEFAULT_RULES,
  WHITELIST,
  REFLOAT_VARIANTS,
  RuleSetError,
} from './rules/engine.js';

import { numericMap, parseConfigXml, type XmlConfig } from './xml.js';

export interface LoadedConfigs {
  mcconf: XmlConfig | null;
  refloat: XmlConfig | null;
  appconf: XmlConfig | null;
}

const ROOTS = { mcconf: 'MCConfiguration', refloat: 'CustomConfiguration', appconf: 'APPConfiguration' } as const;

function load(kind: keyof typeof ROOTS, xml: string | undefined): XmlConfig | null {
  if (xml === undefined) return null;
  const cfg = parseConfigXml(xml);
  if (cfg.root !== ROOTS[kind]) throw new Error(`${kind} XML root is <${cfg.root}>, expected <${ROOTS[kind]}>`);
  if (kind === 'refloat') {
    const name = cfg.fields.find((f) => f.name === 'config_name')?.raw;
    if (name !== 'RefloatConfig') throw new Error(`Custom config is '${name}', expected 'RefloatConfig'`);
  }
  return cfg;
}

/** Parse exported VESC Tool XMLs and check each is the expected kind. Any of them may be omitted. */
export function loadXmlConfigs(xml: { mcconf?: string; refloat?: string; appconf?: string }): LoadedConfigs {
  return { mcconf: load('mcconf', xml.mcconf), refloat: load('refloat', xml.refloat), appconf: load('appconf', xml.appconf) };
}

export function toNumeric(c: LoadedConfigs) {
  return {
    mcconf: c.mcconf ? numericMap(c.mcconf) : null,
    refloat: c.refloat ? numericMap(c.refloat) : null,
    appconf: c.appconf ? numericMap(c.appconf) : null,
  };
}
