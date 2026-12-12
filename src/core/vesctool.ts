/**
 * Where a setting lives in VESC Tool, so the app can say exactly where to go.
 *
 * Sources (vedderb/vesc_tool master, checked 2026-11-11):
 * - Every settings page is built from the config XML's <Grouping>: desktop
 *   mainwindow.cpp adds a sidebar page per group under "Motor Settings" /
 *   "App Settings"; pages/pagemotor.cpp, pagefoc.cpp add one tab per subgroup
 *   (addParamSubgroup); mobile ConfigPageMotor.qml / ConfigPageApp.qml show
 *   two drop-downs (group, then subgroup) under the "Motor Cfg" / "App Cfg" tabs.
 * - Package settings (Refloat): desktop pagecustomconfig.cpp shows the subgroups
 *   of group "General" as tabs; the sidebar entry and the phone tab are named
 *   after the package's hw_name ("Refloat Cfg").
 * - Wizards: desktop pagewelcome.ui "Setup Motors FOC", "Setup IMU" on
 *   "Welcome & Wizards"; mobile StartPage.qml "Setup Motors", "Setup IMU" on
 *   the "Start" tab. Offsets: desktop FOC > Offsets "Measure Offsets"; mobile
 *   Motor Cfg "..." menu "Measure FOC Offsets".
 */
import type { ConfigDefs } from './config/defs.js';
import { mcconfDefsFor, appconfDefsFor } from './config/defs.js';
import packagesJson from './data/packages.json';
import type { RefloatVariant } from './rules/types.js';

export interface SettingLocation {
  /** VESC Tool's own label for the setting, e.g. "Battery Current Max". */
  label: string;
  /** "Motor Settings › General › Current tab › Battery Current Max (under Battery)" */
  desktop: string;
  /** "Motor Cfg tab › General › Current › Battery Current Max" */
  phone: string;
}

type Nav = [string, string, string, string?];
const REFLOAT_NAV = (packagesJson as unknown as { nav: Record<string, Nav> }).nav;

/** The newest bundled firmware layout, used when the board's firmware is unknown (exported files). */
const fallbackDefs = (kind: 'mcconf' | 'appconf'): ConfigDefs | null =>
  (kind === 'mcconf' ? mcconfDefsFor : appconfDefsFor)(7, 1) ?? (kind === 'mcconf' ? mcconfDefsFor : appconfDefsFor)(7, 0);

const SEP = ' › ';

function build(top: { desktop: string; phone: string }, nav: Nav, label: string, multiTab: boolean): SettingLocation {
  const [group, tab, section] = nav;
  const where = section ? `${label} (under “${section}”)` : label;
  const desk = [top.desktop, group, ...(multiTab ? [`${tab} tab`] : []), where].filter(Boolean).join(SEP);
  const phone = [top.phone, group, ...(multiTab ? [tab] : []), where].filter(Boolean).join(SEP);
  return { label, desktop: desk, phone };
}

/** Groups with a single tab (e.g. App Settings › IMU) show no tab bar on desktop. */
function multiTab(defs: ConfigDefs, group: string): boolean {
  return (defs.tabs?.[group]?.length ?? 1) > 1;
}

export function locateSetting(
  target: 'mcconf' | 'appconf' | 'refloat',
  field: string,
  ctx: { mcconf?: ConfigDefs | null; appconf?: ConfigDefs | null; refloat?: ConfigDefs | null; variant?: RefloatVariant | null } = {},
): SettingLocation | null {
  if (target === 'refloat') {
    const fromBoard = ctx.refloat?.nav?.[field];
    const fromVariant = (ctx.variant as (RefloatVariant & { nav?: Record<string, Nav> }) | null | undefined)?.nav?.[field];
    const nav: Nav | undefined = fromBoard ? [...fromBoard, ctx.refloat!.params[field]?.longName] : fromVariant ?? REFLOAT_NAV[field];
    if (!nav) return null;
    const label = nav[3] ?? ctx.refloat?.params[field]?.longName ?? field;
    // Package pages show the "General" group's subgroups as tabs; the page is named after the package.
    return build({ desktop: 'Refloat Cfg (left menu)', phone: 'Refloat Cfg tab' }, ['', nav[1], nav[2]], label, true);
  }
  const defs = (target === 'mcconf' ? ctx.mcconf : ctx.appconf) ?? fallbackDefs(target);
  const nav = defs?.nav?.[field];
  if (!defs || !nav) return null;
  const label = defs.params[field]?.longName ?? field;
  const top = target === 'mcconf' ? { desktop: 'Motor Settings', phone: 'Motor Cfg tab' } : { desktop: 'App Settings', phone: 'App Cfg tab' };
  return build(top, [nav[0], nav[1], nav[2]], label, multiTab(defs, nav[0]));
}

/** Setup procedures, by the names VESC Tool gives them. */
export const PROCEDURES = {
  motorWizard: {
    desktop: 'Welcome & Wizards › Setup Motors FOC',
    phone: 'Start tab › Setup Motors',
  },
  imuWizard: {
    desktop: 'Welcome & Wizards › Setup IMU',
    phone: 'Start tab › Setup IMU',
  },
  offsets: {
    desktop: 'Motor Settings › FOC › Offsets tab › Measure Offsets',
    phone: 'Motor Cfg tab › ⋯ menu › Measure FOC Offsets',
  },
} as const;
export type ProcedureId = keyof typeof PROCEDURES;
