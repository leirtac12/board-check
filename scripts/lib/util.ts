/** Helpers for the sync scripts. These run at build/CI time only; the app itself never fetches anything. */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const at = (...p: string[]) => join(ROOT, ...p);

const UA = 'board-check-sync (+https://github.com/leirtac12/board-check)';

export async function fetchText(url: string, tries = 4): Promise<string> {
  let last: unknown;
  for (let i = 0; i < tries; i++) {
    try {
      const headers: Record<string, string> = { 'user-agent': UA };
      if (url.startsWith('https://api.github.com/') && process.env.GITHUB_TOKEN) headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
      const r = await fetch(url, { headers });
      if (r.status === 404) throw Object.assign(new Error(`404 ${url}`), { notFound: true });
      if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`);
      return await r.text();
    } catch (e) {
      last = e;
      if ((e as { notFound?: boolean }).notFound) throw e;
      await new Promise((res) => setTimeout(res, 2000 * 2 ** i));
    }
  }
  throw last;
}

export async function fetchJson<T>(url: string): Promise<T> {
  return JSON.parse(await fetchText(url)) as T;
}

export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

export function readJson<T>(path: string): T | null {
  return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as T) : null;
}

/** Write only if the content changed, so unchanged runs leave git clean. Returns true if written. */
export function writeIfChanged(path: string, content: string): boolean {
  if (existsSync(path) && readFileSync(path, 'utf8') === content) return false;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return true;
}

export const stableJson = (v: unknown) => JSON.stringify(v, null, 1) + '\n';

/** Append a section to the sync report the CI job puts in the pull request. */
export function report(section: string, lines: string[]) {
  const path = at('sync-report.md');
  const prev = existsSync(path) ? readFileSync(path, 'utf8') : '';
  writeFileSync(path, `${prev}## ${section}\n\n${lines.length ? lines.join('\n') : '_No changes._'}\n\n`);
  console.log(`\n## ${section}\n${lines.join('\n') || 'No changes.'}`);
}
