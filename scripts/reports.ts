/**
 * List and download board reports stored by api/report.ts.
 *
 *   npm run reports                      # last 50 reports
 *   npm run reports -- --board 1a2b3c4d5e # every report for one Board ID, downloaded to reports/<id>/
 *   npm run reports -- --day 2026-11-12  # one day
 *
 * Needs BLOB_READ_WRITE_TOKEN (run `vercel env pull .env.local`, or copy it from the
 * project's Storage tab). Reads it from the environment or from .env.local.
 */
import { get, list, type ListBlobResultBlob } from '@vercel/blob';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

if (!process.env.BLOB_READ_WRITE_TOKEN && existsSync('.env.local')) {
  const m = /^BLOB_READ_WRITE_TOKEN="?([^"\n]+)"?/m.exec(readFileSync('.env.local', 'utf8'));
  if (m) process.env.BLOB_READ_WRITE_TOKEN = m[1];
}
if (!process.env.BLOB_READ_WRITE_TOKEN) {
  console.error('BLOB_READ_WRITE_TOKEN is not set. Run `vercel env pull .env.local` first.');
  process.exit(1);
}

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const board = arg('board');
const day = arg('day');

const all: ListBlobResultBlob[] = [];
let cursor: string | undefined;
do {
  const page = await list({ prefix: day ? `reports/${day}/` : 'reports/', cursor, limit: 1000 });
  all.push(...page.blobs);
  cursor = page.hasMore ? page.cursor : undefined;
} while (cursor);

const picked = all
  .filter((b) => !board || b.pathname.split('/')[2] === board)
  .sort((a, b) => +b.uploadedAt - +a.uploadedAt);

for (const b of (board ? picked : picked.slice(0, 50)).slice().reverse()) {
  const [, d, id, file] = b.pathname.split('/');
  console.log(`${d} ${file?.slice(0, 6)}  ${id?.padEnd(10)}  ${file?.split('-')[1]?.padEnd(8)}  ${(b.size / 1024).toFixed(0)} KB`);
}
console.log(`${picked.length} report(s)`);

if (board) {
  const dir = join('reports', board);
  mkdirSync(dir, { recursive: true });
  for (const b of picked) {
    const res = await get(b.pathname, { access: 'private' });
    if (!res || res.statusCode !== 200) continue;
    const text = await new Response(res.stream).text();
    writeFileSync(join(dir, b.pathname.split('/').slice(1).join('_')), text);
  }
  console.log(`Downloaded to ${dir}/`);
}
