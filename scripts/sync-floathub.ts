/**
 * Refresh src/core/data/floathub.json from the Float Hub documentation post.
 *
 *   npm run sync:floathub            fetch, update if the post changed
 *   npm run sync:floathub -- --local re-parse sources/floathub-tables.md only
 *
 * The post's tables (controllers, motors, batteries, cells) become data.
 * Its prose (defaults such as observer type per motor, Atom extras, JetFleet
 * exceptions) is encoded by hand in src/core/profile.ts; each prose section
 * is fingerprinted so a change is flagged for a person to review.
 */
import { readFileSync } from 'node:fs';
import { parseFloatHubPost, resolveBattery, findMotor, tablesOnly, type FloatHubData } from '../src/core/sources/floathub.js';
import { at, fetchJson, fetchText, readJson, report, sha256, stableJson, writeIfChanged } from './lib/util.js';

const TOPIC = 2406;
const SITE = 'https://pev.dev';
const APP_STORE_ID = 6741880096;
const OUT = at('src/core/data/floathub.json');
/** Stamp, headings and tables only (tablesOnly): the post's prose is not copied into the repo. */
const SNAPSHOT = at('sources/floathub-tables.md');
/** Prose sections whose rules live in code. Changes to these need a person. */
const CODED_SECTIONS = ['Motor Setup', 'Battery Setup', 'Configure FOC Parameters', 'Misc Parameters', 'OTHER BEHAVIORS', 'FLOATWHEEL ATOM', 'CONTROLLERS w/o PHASE FILTERS', 'JETFLEET EXCEPTIONS'];

export interface FloatHubFile extends Omit<FloatHubData, 'sections'> {
  source: {
    url: string;
    postVersion: number | null;
    postUpdatedAt: string | null;
    contentSha256: string;
    appStoreVersion?: string;
    appStoreReleasedAt?: string;
  };
  sections: { title: string; sha256: string }[];
  /** Places where the post disagrees with itself, and how it was resolved. */
  issues: string[];
}

function build(md: string, meta: Partial<FloatHubFile['source']>): FloatHubFile {
  const d = parseFloatHubPost(md);
  const issues: string[] = [];
  for (const c of d.controllers) {
    if (!findMotor(d.motors, c.defaultMotor)) issues.push(`${c.name}: default motor '${c.defaultMotor}' is not in the motor table`);
    const r = resolveBattery(d, c.defaultBattery);
    for (const i of r.issues) issues.push(`${c.name}: ${i}`);
  }
  for (const b of d.batteries) {
    const r = resolveBattery(d, b.name);
    for (const i of r.issues) if (!issues.includes(i)) issues.push(i);
  }
  const { sections, ...rest } = d;
  return {
    source: { url: `${SITE}/t/${TOPIC}`, postVersion: null, postUpdatedAt: null, ...meta, contentSha256: sha256(md) },
    ...rest,
    sections: sections.map((s) => ({ title: s.title, sha256: sha256(s.text) })),
    issues,
  };
}

const rowKey = (o: { name: string; category?: string }) => (o.category ? `${o.category} / ${o.name}` : o.name);

function diffRows<T extends { name: string }>(label: string, a: T[], b: T[]): string[] {
  const out: string[] = [];
  const am = new Map(a.map((x) => [rowKey(x), x]));
  const bm = new Map(b.map((x) => [rowKey(x), x]));
  for (const [k, v] of bm) {
    const old = am.get(k);
    if (!old) out.push(`- ${label} **added**: ${k} \`${JSON.stringify(v)}\``);
    else if (JSON.stringify(old) !== JSON.stringify(v)) out.push(`- ${label} **changed**: ${k}\n  - was \`${JSON.stringify(old)}\`\n  - now \`${JSON.stringify(v)}\``);
  }
  for (const k of am.keys()) if (!bm.has(k)) out.push(`- ${label} **removed**: ${k}`);
  return out;
}

async function main() {
  const local = process.argv.includes('--local');
  const prev = readJson<FloatHubFile>(OUT);
  let md: string;
  const meta: Partial<FloatHubFile['source']> = { ...(prev?.source ?? {}) };

  if (local) {
    md = readFileSync(SNAPSHOT, 'utf8');
  } else {
    const topic = await fetchJson<{ post_stream: { posts: { post_number: number; version: number; updated_at: string }[] } }>(`${SITE}/t/${TOPIC}.json`);
    const first = topic.post_stream.posts.find((p) => p.post_number === 1);
    md = await fetchText(`${SITE}/raw/${TOPIC}/1`);
    meta.postVersion = first?.version ?? null;
    meta.postUpdatedAt = first?.updated_at ?? null;
    try {
      const app = await fetchJson<{ results: { version: string; currentVersionReleaseDate: string }[] }>(`https://itunes.apple.com/lookup?id=${APP_STORE_ID}`);
      if (app.results[0]) {
        meta.appStoreVersion = app.results[0].version;
        meta.appStoreReleasedAt = app.results[0].currentVersionReleaseDate;
      }
    } catch (e) {
      console.warn('App Store lookup failed (staleness check skipped):', (e as Error).message);
    }
  }

  const next = build(md, meta);
  // The local snapshot has no prose, so its hashes would differ from the live post's: keep the stored ones.
  if (local && prev) {
    next.source.contentSha256 = prev.source.contentSha256;
    next.sections = prev.sections;
  }
  const lines: string[] = [];
  const changed = !prev || prev.source.contentSha256 !== next.source.contentSha256;

  if (changed) {
    lines.push(`Post edit version ${prev?.source.postVersion ?? '—'} → **${next.source.postVersion ?? '—'}**, "LAST UPDATED" ${prev?.lastUpdated ?? '—'} ${prev?.appVersion ?? ''} → **${next.lastUpdated} ${next.appVersion}**.`, '');
    if (prev) {
      lines.push(...diffRows('Controller', prev.controllers, next.controllers));
      lines.push(...diffRows('Motor', prev.motors, next.motors));
      lines.push(...diffRows('Battery', prev.batteries, next.batteries));
      lines.push(...diffRows('Cell', prev.cells, next.cells));
      const oldSec = new Map(prev.sections.map((s) => [s.title, s.sha256]));
      const prose = next.sections.filter((s) => oldSec.get(s.title) !== s.sha256 && CODED_SECTIONS.includes(s.title)).map((s) => s.title);
      const gone = [...oldSec.keys()].filter((t) => CODED_SECTIONS.includes(t) && !next.sections.some((s) => s.title === t));
      if (prose.length || gone.length) {
        lines.push('', `> **Needs a person:** these prose sections changed: ${[...prose, ...gone.map((g) => `${g} (removed)`)].join(', ')}.`,
          '> Their rules are coded in `src/core/profile.ts` (`floatHubDefaults`, `CUTOFFS`, `floatHubRegenCap`). Read those sections in the live post (' + `${SITE}/t/${TOPIC}` + ') and update the code before merging.');
      }
    }
    const newSections = next.sections.filter((s) => !prev?.sections.some((p) => p.title === s.title)).map((s) => s.title);
    if (prev && newSections.length) lines.push('', `> **Needs a person:** new sections: ${newSections.join(', ')}.`);
  }

  if (next.issues.length) lines.push('', 'Disagreements inside the post (resolved as shown):', ...next.issues.map((i) => `- ${i}`));

  // Staleness: the app shipped a release well after the doc was last edited.
  if (next.source.appStoreReleasedAt && next.source.postUpdatedAt) {
    const gapDays = (Date.parse(next.source.appStoreReleasedAt) - Date.parse(next.source.postUpdatedAt)) / 86_400_000;
    if (gapDays > 30) {
      lines.push('', `> **Possibly stale:** Float Hub ${next.source.appStoreVersion} was released ${Math.round(gapDays)} days after the documentation was last edited. Its defaults may have changed without the post being updated.`);
    }
  }

  if (changed) {
    writeIfChanged(OUT, stableJson(next));
    writeIfChanged(SNAPSHOT, tablesOnly(md, next.source.url));
  } else if (prev && JSON.stringify(prev.source) !== JSON.stringify(next.source)) {
    // Same text; only metadata (e.g. App Store version) moved. Keep it current without noise in the tables.
    writeIfChanged(OUT, stableJson({ ...prev, source: next.source }));
  }
  report('Float Hub documentation', changed || lines.some((l) => l.includes('stale')) ? lines : []);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
