/**
 * When this version of the app was made, for the About page and the footer.
 * Runs at build time only. Uses the commit date when git is available (local and
 * Vercel builds), and the build time otherwise.
 */
import { execSync } from 'node:child_process';

function git(args: string): string | null {
  try {
    return execSync(`git ${args}`, { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim() || null;
  } catch {
    return null;
  }
}

const commit = process.env.VERCEL_GIT_COMMIT_SHA || git('rev-parse HEAD');
const date = new Date(git('log -1 --format=%cI') ?? Date.now());

export const BUILD = {
  /** Short commit id, or null when unknown. */
  commit: commit ? commit.slice(0, 7) : null,
  /** e.g. "12 December 2026" (UTC). */
  updated: date.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }),
  updatedIso: date.toISOString(),
};

/** Float Hub writes its "LAST UPDATED" stamp US-style (10/26/26). Spelled out so it reads the same everywhere. */
export function dataDate(stamp: string | null): string {
  const m = stamp?.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/);
  if (!stamp || !m) return stamp ?? 'unknown';
  const [, mo = '', day = '', yr = ''] = m;
  const d = new Date(Date.UTC(yr.length === 2 ? 2000 + Number(yr) : Number(yr), Number(mo) - 1, Number(day)));
  if (d.getUTCMonth() !== Number(mo) - 1) return stamp;
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
}
