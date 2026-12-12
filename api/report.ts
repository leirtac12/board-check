/**
 * Receives a board report from the app and stores it in Vercel Blob (private).
 *
 * Stored at reports/<YYYY-MM-DD>/<boardId>/<time>-<kind>-<rand>.json so one
 * board's history can be listed by its Board ID (shown in the app). Needs the
 * BLOB_READ_WRITE_TOKEN env var that Vercel adds when a Blob store is connected.
 */
import { put } from '@vercel/blob';

/** A real read report is about 30-80 KB (demo board: ~30 KB, see test/report.test.ts). */
export const MAX_BYTES = 300_000;
// 'tune': a Refloat tune, symptom fix or settings carry-over write (writeKind says which).
const KINDS = new Set(['read', 'files', 'apply', 'tune', 'restore', 'error']);

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** True when the request comes from a page on this site. Browsers always send Origin on a POST; scripts usually don't. */
export function sameSite(origin: string | null, host: string | null): boolean {
  if (!origin || !host) return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false; // "null" (sandboxed pages, file://) and anything else that isn't a URL
  }
}

/**
 * Anyone can call this, so everything in a report is untrusted: it is only stored,
 * never acted on. The origin check stops casual use from other sites and scripts,
 * not a determined sender; the Vercel Firewall rate-limits /api/report per IP.
 */
export async function POST(request: Request): Promise<Response> {
  if (!sameSite(request.headers.get('origin'), request.headers.get('host'))) return json(403, { error: 'origin' });
  if (!/^application\/json\b/i.test(request.headers.get('content-type') ?? '')) return json(415, { error: 'json only' });
  const declared = Number(request.headers.get('content-length'));
  if (declared > MAX_BYTES) return json(413, { error: 'too large' });

  const text = await request.text();
  if (text.length > MAX_BYTES) return json(413, { error: 'too large' });

  let report: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return json(400, { error: 'not an object' });
    report = parsed as Record<string, unknown>;
  } catch {
    return json(400, { error: 'not json' });
  }
  const kind = String(report.kind ?? '');
  const boardId = String(report.boardId ?? 'unknown');
  if (report.format !== 'board-check-report' || !KINDS.has(kind) || !/^[a-z0-9-]{1,40}$/.test(boardId)) {
    return json(400, { error: 'bad report' });
  }

  const now = new Date();
  const stored = {
    ...report,
    receivedAt: now.toISOString(),
    appCommit: process.env.VERCEL_GIT_COMMIT_SHA ?? null,
  };
  const day = now.toISOString().slice(0, 10);
  const time = now.toISOString().slice(11, 19).replace(/:/g, '');
  const path = `reports/${day}/${boardId}/${time}-${kind}.json`;
  try {
    await put(path, JSON.stringify(stored, null, 1), {
      access: 'private',
      contentType: 'application/json',
      addRandomSuffix: true,
    });
  } catch (e) {
    console.error('report store failed', e);
    return json(500, { error: 'store failed' });
  }
  return json(200, { ok: true });
}
