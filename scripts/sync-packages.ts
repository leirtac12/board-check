/**
 * Refresh src/core/data/packages.json: every known Refloat build's config
 * layout and how it reads the HV/LV tiltback voltages.
 *
 *   npm run sync:packages
 *
 * Layout: src/conf/settings.xml at each release tag (VESC Tool params XML),
 * identified on the board by its signature (the board sends the same XML).
 *
 * Voltage unit: Refloat 1.2+ treats tiltback_hv/lv below 10 as volts per cell
 * (src/motor_data.c motor_data_refresh_motor_config: `if (hv_threshold < 10)
 * hv_threshold *= battery_cells`). Builds without that code read pack volts.
 * We only mark a build per-cell when that code is found. "Pack volts" is the
 * safe default: those builds accept pack volts too, while the reverse mistake
 * would put the LV pushback at a few volts, where it never triggers.
 */
import { parseParamsXml } from '../src/core/config/defs.js';
import { at, fetchJson, fetchText, readJson, report, stableJson, writeIfChanged } from './lib/util.js';

interface SourceSpec {
  repo: string;
  /** Tags matching this are included. */
  tags?: RegExp;
  /** Branches tracked by commit. */
  branches?: string[];
  label: (ref: string) => string;
}

const SOURCES: SourceSpec[] = [
  { repo: 'lukash/refloat', tags: /^(v\d+\.\d+(\.\d+)?(-[\w.]+)?|testing-\d{4}-\d{2}-\d{2})$/, label: (r) => (r.startsWith('testing-') ? `Refloat testing build ${r.slice(8)}` : `Refloat ${r.replace(/^v/, '')}`) },
  { repo: 'surfdado/refloat', branches: ['adv2_bms'], label: (r) => `Refloat ADV2 build by Dado (${r})` },
];

const SETTINGS_PATHS = ['src/conf/settings.xml', 'conf/settings.xml', 'settings.xml'];
const UNIT_FILES = ['src/motor_data.c', 'src/main.c'];
const PER_CELL = /(hv|lv)_threshold\s*<\s*10[\s\S]{0,200}battery_cells|battery_cells[\s\S]{0,300}(hv|lv)_threshold\s*<\s*10/;

/** Kept stable for the two builds that existed before the data was generated. */
const LEGACY_IDS: Record<number, string> = {};

export interface PackageBuild {
  repo: string;
  ref: string;
  commit: string;
  label: string;
  signature: number;
  voltageMode: 'total' | 'perCellBelow10';
  /** Where the voltage unit was decided from. */
  unitEvidence: string;
}

export interface PackageVariant {
  id: string;
  label: string;
  signature: number;
  voltageMode: 'total' | 'perCellBelow10';
  source: string;
  fields: string[];
  /** Where VESC Tool shows each field (Refloat Cfg page): [group, tab, section, label]. */
  nav: Record<string, [string, string, string, string]>;
  builds: string[];
}

export interface PackagesFile {
  builds: PackageBuild[];
  /** VESC Tool location of each Refloat field in the newest layout that has it. */
  nav: Record<string, [string, string, string, string]>;
  /** Per layout, nav holds only the fields whose location differs from the shared one. */
  variants: PackageVariant[];
}

async function refsFor(s: SourceSpec): Promise<{ ref: string; commit: string }[]> {
  const out: { ref: string; commit: string }[] = [];
  if (s.tags) {
    for (let page = 1; page < 10; page++) {
      const tags = await fetchJson<{ name: string; commit: { sha: string } }[]>(`https://api.github.com/repos/${s.repo}/tags?per_page=100&page=${page}`);
      for (const t of tags) if (s.tags.test(t.name)) out.push({ ref: t.name, commit: t.commit.sha });
      if (tags.length < 100) break;
    }
  }
  for (const b of s.branches ?? []) {
    const br = await fetchJson<{ commit: { sha: string } }>(`https://api.github.com/repos/${s.repo}/branches/${b}`);
    out.push({ ref: b, commit: br.commit.sha });
  }
  return out;
}

async function firstFound(repo: string, commit: string, paths: string[]): Promise<{ path: string; text: string } | null> {
  for (const p of paths) {
    try {
      return { path: p, text: await fetchText(`https://raw.githubusercontent.com/${repo}/${commit}/${p}`) };
    } catch (e) {
      if (!(e as { notFound?: boolean }).notFound) throw e;
    }
  }
  return null;
}

const versionKey = (ref: string) => {
  const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(ref);
  const t = /testing-(\d{4})-(\d{2})-(\d{2})/.exec(ref);
  if (t) return [9000 + Number(t[1]), Number(t[2]), Number(t[3])];
  return m ? [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)] : [0, 0, 0];
};
const byVersion = (a: string, b: string) => {
  const x = versionKey(a), y = versionKey(b);
  // A pre-release ("v1.3.1-beta3") comes before its release ("v1.3.1").
  const pre = (r: string) => (/\d-[a-z]/i.test(r) ? 0 : 1);
  return x[0]! - y[0]! || x[1]! - y[1]! || x[2]! - y[2]! || pre(a) - pre(b) || a.localeCompare(b);
};

async function main() {
  const out = at('src/core/data/packages.json');
  const prev = readJson<PackagesFile>(out);
  const known = new Map((prev?.builds ?? []).map((b) => [`${b.repo}@${b.ref}`, b]));
  const fieldsBySig = new Map<number, string[]>((prev?.variants ?? []).map((v) => [v.signature, v.fields]));
  // Stored as shared nav + per-layout differences; expand back to full maps for the cache.
  const navBySig = new Map<number, PackageVariant['nav']>((prev?.variants ?? []).filter((v) => v.nav).map((v) => [v.signature, Object.fromEntries(v.fields.filter((f) => v.nav[f] ?? prev!.nav?.[f]).map((f) => [f, v.nav[f] ?? prev!.nav![f]!]))]));
  const cached = (sig: number) => fieldsBySig.has(sig) && navBySig.has(sig);
  for (const v of prev?.variants ?? []) LEGACY_IDS[v.signature] = v.id;
  // First run: take ids from the hand-made variants file, matched by field set.
  const legacy = readJson<{ variants: { id: string; fields: string[] }[] }>(at('src/core/rules/refloat-variants.json'))?.variants ?? [];
  const legacyId = (fields: string[]) => legacy.find((l) => l.fields.length === fields.length && l.fields.every((f) => fields.includes(f)))?.id;

  const builds: PackageBuild[] = [];
  const skipped: string[] = [];
  for (const s of SOURCES) {
    for (const { ref, commit } of await refsFor(s)) {
      const k = `${s.repo}@${ref}`;
      const old = known.get(k);
      // Earlier builds of a branch that has since moved: boards flashed with them still exist.
      for (const [key, b] of known) if (key.startsWith(`${k}@`) && cached(b.signature)) builds.push(b);
      if (old && old.commit === commit && cached(old.signature)) {
        builds.push(old);
        continue;
      }
      if (old && cached(old.signature)) builds.push({ ...old, ref: `${old.ref}@${old.commit.slice(0, 7)}` });
      const settings = await firstFound(s.repo, commit, SETTINGS_PATHS);
      if (!settings) {
        skipped.push(`${k}: no settings.xml`);
        continue;
      }
      let defs;
      try {
        defs = parseParamsXml(settings.text, k, `${s.repo} ${ref} ${settings.path}`);
      } catch (e) {
        skipped.push(`${k}: ${(e as Error).message}`);
        continue;
      }
      let voltageMode: PackageBuild['voltageMode'] = 'total';
      let unitEvidence = 'no per-cell conversion found: pack volts (safe default)';
      for (const f of UNIT_FILES) {
        const src = await firstFound(s.repo, commit, [f]);
        if (src && PER_CELL.test(src.text)) {
          voltageMode = 'perCellBelow10';
          unitEvidence = `${f}: values below 10 are multiplied by battery_cells`;
          break;
        }
      }
      fieldsBySig.set(defs.signature, defs.serOrder);
      navBySig.set(defs.signature, Object.fromEntries(
        Object.entries(defs.nav ?? {}).map(([f, [g, t, sec]]) => [f, [g, t, sec, defs.params[f]?.longName ?? f]]),
      ));
      builds.push({ repo: s.repo, ref, commit, label: s.label(ref), signature: defs.signature, voltageMode, unitEvidence });
    }
  }

  // One variant per layout signature. If builds sharing a layout disagree on the unit, use pack volts.
  const groups = new Map<number, PackageBuild[]>();
  for (const b of builds) groups.set(b.signature, [...(groups.get(b.signature) ?? []), b]);
  const variants: PackageVariant[] = [];
  for (const [sig, list] of groups) {
    list.sort((a, b) => byVersion(a.ref, b.ref));
    const modes = new Set(list.map((b) => b.voltageMode));
    const voltageMode = modes.size === 1 ? list[0]!.voltageMode : 'total';
    const first = list[0]!, last = list[list.length - 1]!;
    const repo = first.repo;
    const label = list.length === 1 ? first.label : `${first.label} to ${last.label.replace(/^Refloat /, '')}`;
    variants.push({
      id: LEGACY_IDS[sig] ?? legacyId(fieldsBySig.get(sig)!) ?? `${repo.split('/')[0]}-${first.ref}`.toLowerCase().replace(/[^a-z0-9.]+/g, '-'),
      label: `${label} (${repo})`,
      signature: sig,
      voltageMode,
      source: `${repo} ${list.map((b) => b.ref).join(', ')}: src/conf/settings.xml; unit: ${modes.size === 1 ? first.unitEvidence : 'builds disagree, pack volts (safe default)'}`,
      fields: fieldsBySig.get(sig)!,
      nav: navBySig.get(sig) ?? {},
      builds: list.map((b) => `${b.repo}@${b.ref}`),
    });
  }
  variants.sort((a, b) => byVersion(a.builds[0]!.split('@')[1]!, b.builds[0]!.split('@')[1]!));
  builds.sort((a, b) => a.repo.localeCompare(b.repo) || byVersion(a.ref, b.ref));

  // Shared locations: the newest layout wins; each layout keeps only its differences.
  const sharedNav: PackagesFile['nav'] = {};
  for (const v of variants) Object.assign(sharedNav, v.nav);
  for (const v of variants) {
    v.nav = Object.fromEntries(Object.entries(v.nav).filter(([f, n]) => JSON.stringify(sharedNav[f]) !== JSON.stringify(n)));
  }
  const next: PackagesFile = { builds, nav: sharedNav, variants };
  const lines: string[] = [];
  const prevIds = new Map((prev?.variants ?? []).map((v) => [v.signature, v]));
  for (const v of variants) {
    const o = prevIds.get(v.signature);
    if (!o) lines.push(`- **New Refloat layout** ${v.label}: ${v.fields.length} fields, ${v.voltageMode === 'total' ? 'pack volts' : 'V/cell below 10'}.`);
    else if (o.voltageMode !== v.voltageMode) lines.push(`- **Voltage unit changed** for ${v.label}: ${o.voltageMode} → ${v.voltageMode}.`);
    else if (o.builds.join() !== v.builds.join()) lines.push(`- ${v.label}: now also covers ${v.builds.filter((b) => !o.builds.includes(b)).join(', ')}.`);
  }
  for (const s of skipped) lines.push(`- Skipped ${s}`);
  writeIfChanged(out, stableJson(next));
  report('Refloat package layouts', lines);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
