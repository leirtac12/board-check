import { describe, expect, it, vi } from 'vitest';

const puts: { path: string; body: string; opts: Record<string, unknown> }[] = [];
vi.mock('@vercel/blob', () => ({
  put: async (path: string, body: string, opts: Record<string, unknown>) => {
    puts.push({ path, body, opts });
    return { url: 'x' };
  },
}));
const { POST, MAX_BYTES, sameSite } = await import('../api/report.js');

const req = (body: unknown, headers: Record<string, string> = {}) =>
  new Request('https://board-check.test/api/report', {
    method: 'POST',
    headers: { host: 'board-check.test', origin: 'https://board-check.test', 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

describe('POST /api/report', () => {
  it('stores a valid report privately under its Board ID', async () => {
    const res = await POST(req({ format: 'board-check-report', kind: 'read', boardId: 'a1b2c3d4e5' }));
    expect(res.status).toBe(200);
    expect(puts[0]!.path).toMatch(/^reports\/\d{4}-\d{2}-\d{2}\/a1b2c3d4e5\/\d{6}-read\.json$/);
    expect(puts[0]!.opts.access).toBe('private');
    expect(JSON.parse(puts[0]!.body).receivedAt).toBeTruthy();
  });

  it('rejects other sites, junk and bad IDs', async () => {
    expect((await POST(req({ format: 'board-check-report', kind: 'read', boardId: 'x' }, { origin: 'https://evil.example' }))).status).toBe(403);
    expect((await POST(req('nope'))).status).toBe(400);
    expect((await POST(req({ format: 'board-check-report', kind: 'read', boardId: '../../x' }))).status).toBe(400);
    expect((await POST(req({ format: 'other', kind: 'read', boardId: 'a' }))).status).toBe(400);
    expect(puts).toHaveLength(1);
  });

  it('refuses requests without a same-site Origin (scripts, sandboxed pages)', async () => {
    const good = { format: 'board-check-report', kind: 'read', boardId: 'a1b2c3d4e5' };
    const noOrigin = new Request('https://board-check.test/api/report', {
      method: 'POST', body: JSON.stringify(good), headers: { host: 'board-check.test', 'content-type': 'application/json' },
    });
    expect((await POST(noOrigin)).status).toBe(403);
    expect((await POST(req(good, { origin: 'null' }))).status).toBe(403);
    expect(sameSite('not a url', 'board-check.test')).toBe(false);
    expect(puts).toHaveLength(1);
  });

  it('rejects non-objects, non-JSON content types and oversized bodies without crashing', async () => {
    expect((await POST(req('null'))).status).toBe(400);
    expect((await POST(req('[]'))).status).toBe(400);
    expect((await POST(req({ format: 'board-check-report', kind: 'other', boardId: 'abc' }))).status).toBe(400);
    expect((await POST(req('{}', { 'content-type': 'text/plain' }))).status).toBe(415);
    expect((await POST(req(' '.repeat(MAX_BYTES + 1)))).status).toBe(413);
    expect(puts).toHaveLength(1);
  });
});
