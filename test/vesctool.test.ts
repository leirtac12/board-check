import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { APPCONF_DEFS, MCCONF_DEFS } from '../src/core/defs/index.js';
import { parseParamsXml } from '../src/core/config/defs.js';
import { DEFAULT_RULES, locateSetting, REFLOAT_VARIANTS, PROCEDURES } from '../src/core/index.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

describe('VESC Tool locations (from the config XML grouping)', () => {
  it('gives the computer and phone path with VESC Tool’s own label', () => {
    expect(locateSetting('mcconf', 'l_in_current_max')).toEqual({
      label: 'Battery Current Max',
      desktop: 'Motor Settings › General › Current tab › Battery Current Max (under “Battery”)',
      phone: 'Motor Cfg tab › General › Current › Battery Current Max (under “Battery”)',
    });
    expect(locateSetting('mcconf', 'si_wheel_diameter')!.desktop).toBe('Motor Settings › Additional Info › Setup tab › Wheel Diameter');
    // App Settings › IMU has a single tab, so no tab is named.
    expect(locateSetting('appconf', 'imu_conf.sample_rate_hz')!.desktop).toBe('App Settings › IMU › Sample Rate');
  });

  it('follows the board’s firmware layout', () => {
    const d605 = MCCONF_DEFS.find((d) => d.id === 'mcconf-6.05')!;
    expect(locateSetting('mcconf', 'foc_offsets_cal_on_boot', { mcconf: d605 })!.desktop).toMatch(/^Motor Settings › FOC › Offsets tab › /);
  });

  it('finds Refloat settings on the Refloat Cfg page, from the board or the known layouts', () => {
    expect(locateSetting('refloat', 'tiltback_hv')).toEqual({
      label: 'High Voltage Threshold',
      desktop: 'Refloat Cfg (left menu) › Specs tab › High Voltage Threshold (under “Voltage Pushbacks”)',
      phone: 'Refloat Cfg tab › Specs › High Voltage Threshold (under “Voltage Pushbacks”)',
    });
    const fromBoard = parseParamsXml(readFileSync(join(root, 'defs/refloat_dado-1.1.1-adv2_settings.xml'), 'utf8'), 'd', 's');
    expect(locateSetting('refloat', 'hertz', { refloat: fromBoard })!.desktop).toBe('Refloat Cfg (left menu) › Specs tab › Loop Hertz (under “Balance Loop”)');
  });

  it('every setting a rule checks has a location in every supported firmware', () => {
    const missing: string[] = [];
    for (const r of DEFAULT_RULES.rules) {
      if (r.kind === 'chain' || r.kind === 'refloatUnits') continue;
      const fields = r.kind === 'hallTable' || r.kind === 'anyNonZero' ? [`${r.field}__0`] : [r.field];
      if (r.target === 'refloat') {
        for (const f of fields) if (!locateSetting('refloat', f) && !r.ifPresent) missing.push(`${r.id} refloat`);
        continue;
      }
      for (const d of r.target === 'mcconf' ? MCCONF_DEFS : APPCONF_DEFS) {
        if (r.ifPresent && !d.params[fields[0]!]) continue;
        for (const f of fields) {
          if (!locateSetting(r.target as 'mcconf' | 'appconf', f, { mcconf: d, appconf: d })) missing.push(`${r.id} ${d.id}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });

  it('every known Refloat layout can locate the voltage pushbacks', () => {
    for (const v of REFLOAT_VARIANTS) {
      for (const f of ['tiltback_hv', 'tiltback_lv']) expect(locateSetting('refloat', f, { variant: v }), `${v.id} ${f}`).not.toBeNull();
    }
  });

  it('names the setup procedures as VESC Tool does', () => {
    expect(PROCEDURES.motorWizard.desktop).toBe('Welcome & Wizards › Setup Motors FOC');
    expect(PROCEDURES.imuWizard.phone).toBe('Start tab › Setup IMU');
    expect(PROCEDURES.offsets.phone).toBe('Motor Cfg tab › ⋯ menu › Measure FOC Offsets');
  });
});
