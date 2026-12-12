/**
 * Refresh src/core/data/hardware.json: the limits the VESC firmware applies to
 * each controller (bldc hwconf/**.h: HW_NAME, HW_LIM_VIN, HW_LIM_CURRENT,
 * HW_LIM_CURRENT_IN, HW_LIM_CURRENT_ABS). The firmware truncates the motor
 * config to these on every write (commands.c / conf_general.c), so they tell
 * us in advance what a controller will accept.
 *
 *   npm run sync:hardware
 *
 * Builds made with DISABLE_HW_LIMITS ("no_hw_limits") skip the clamp but report
 * the same HW_NAME. We still use the normal build's limit: it is the
 * manufacturer's rating, and Board Check never proposes going past it.
 */
import { preprocess, parsePair, CppError } from './lib/cpp.js';
import { at, fetchJson, fetchText, readJson, report, stableJson, writeIfChanged } from './lib/util.js';

const REPO = 'vedderb/bldc';
const OUT = at('src/core/data/hardware.json');

type Pair = [number, number];
export interface HardwareEntry {
  vin?: Pair;
  current?: Pair;
  currentIn?: Pair;
  currentAbs?: Pair;
  /** Headers that define this HW_NAME. */
  files: string[];
}
export interface HardwareFile {
  source: { repo: string; commit: string; committedAt: string };
  hardware: Record<string, HardwareEntry>;
  /** Hardware names whose headers disagree, or could not be read: treated as unknown by the app. */
  uncertain: Record<string, string>;
}

const posix = (p: string) => p.replace(/\\/g, '/');
const dirOf = (p: string) => p.slice(0, p.lastIndexOf('/'));

async function main() {
  const head = await fetchJson<{ sha: string; commit: { committer: { date: string } } }>(`https://api.github.com/repos/${REPO}/commits/master`);
  const prev = readJson<HardwareFile>(OUT);
  if (prev?.source.commit === head.sha) {
    report('Controller hardware limits (bldc hwconf)', []);
    return;
  }
  const tree = await fetchJson<{ tree: { path: string; type: string }[]; truncated: boolean }>(`https://api.github.com/repos/${REPO}/git/trees/${head.sha}?recursive=1`);
  if (tree.truncated) throw new Error('bldc tree listing was truncated');
  const paths = tree.tree.filter((e) => e.type === 'blob' && /^hwconf\/.*\.h$/.test(e.path)).map((e) => e.path);

  const files = new Map<string, string>();
  const queue = [...paths];
  await Promise.all(Array.from({ length: 12 }, async () => {
    while (queue.length) {
      const p = queue.pop()!;
      files.set(p, await fetchText(`https://raw.githubusercontent.com/${REPO}/${head.sha}/${p}`));
    }
  }));

  const read = (p: string) => files.get(p) ?? null;
  const resolve = (from: string, name: string) => {
    for (const cand of [`${dirOf(from)}/${name}`, `hwconf/${name}`]) if (files.has(posix(cand))) return posix(cand);
    return null;
  };

  const found = new Map<string, { entry: HardwareEntry; key: string }[]>();
  const uncertain: Record<string, string> = {};
  for (const p of paths) {
    if (/_core\.h$/.test(p) || dirOf(p) === 'hwconf') continue; // shared bodies and generic headers, not boards
    let r;
    try {
      r = preprocess(p, read, resolve);
    } catch (e) {
      if (e instanceof CppError) {
        uncertain[p] = e.message;
        continue;
      }
      throw e;
    }
    const nameBody = r.macros.get('HW_NAME');
    const name = nameBody && /^"([^"]+)"$/.exec(nameBody)?.[1];
    if (!name) continue;
    if (r.macros.has('DISABLE_HW_LIMITS')) continue; // same name as the limited build; see header comment
    try {
      const entry: HardwareEntry = { files: [p] };
      const set = (k: 'vin' | 'current' | 'currentIn' | 'currentAbs', macro: string) => {
        const v = parsePair(r.macros.get(macro), r.macros);
        if (v) entry[k] = v;
      };
      set('vin', 'HW_LIM_VIN');
      set('current', 'HW_LIM_CURRENT');
      set('currentIn', 'HW_LIM_CURRENT_IN');
      set('currentAbs', 'HW_LIM_CURRENT_ABS');
      const key = JSON.stringify([entry.vin, entry.current, entry.currentIn, entry.currentAbs]);
      found.set(name, [...(found.get(name) ?? []), { entry, key }]);
    } catch (e) {
      uncertain[name] = `${p}: ${(e as Error).message}`;
    }
  }

  const hardware: Record<string, HardwareEntry> = {};
  for (const [name, list] of [...found].sort(([a], [b]) => a.localeCompare(b))) {
    const keys = new Set(list.map((x) => x.key));
    if (keys.size > 1) {
      uncertain[name] = `headers disagree: ${list.map((x) => `${x.entry.files[0]} ${x.key}`).join(' / ')}`;
      continue;
    }
    hardware[name] = { ...list[0]!.entry, files: list.flatMap((x) => x.entry.files).sort() };
  }

  const next: HardwareFile = { source: { repo: REPO, commit: head.sha, committedAt: head.commit.committer.date }, hardware, uncertain };
  const lines: string[] = [`bldc ${prev?.source.commit.slice(0, 7) ?? '—'} → ${head.sha.slice(0, 7)}: ${Object.keys(hardware).length} controllers with known limits, ${Object.keys(uncertain).length} uncertain.`];
  if (prev) {
    for (const [n, e] of Object.entries(hardware)) {
      const o = prev.hardware[n];
      const show = (x?: HardwareEntry) => JSON.stringify(x && { vin: x.vin, current: x.current, currentIn: x.currentIn, currentAbs: x.currentAbs });
      if (!o) lines.push(`- **New** ${n}: ${show(e)}`);
      else if (show(o) !== show(e)) lines.push(`- **Changed** ${n}: ${show(o)} → ${show(e)}`);
    }
    for (const n of Object.keys(prev.hardware)) if (!hardware[n]) lines.push(`- **No longer known** ${n}${uncertain[n] ? ` (${uncertain[n]})` : ''}`);
  }
  // Only the hardware Board Check has boards for is worth a person's attention.
  if (writeIfChanged(OUT, stableJson(next)) || !prev) report('Controller hardware limits (bldc hwconf)', lines);
  else report('Controller hardware limits (bldc hwconf)', []);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
