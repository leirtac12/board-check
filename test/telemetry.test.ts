import { afterEach, describe, expect, it, vi } from 'vitest';
import { deflateSync, inflateSync } from 'node:zlib';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { VescClient } from '../src/core/device/client.js';
import { Vesc } from '../src/core/device/vesc.js';
import { buildMockBoard } from '../src/core/device/demo.js';
import { readSnapshot } from '../src/core/device/session.js';
import { BOARD_PRESETS, mergeProfile, runAudit } from '../src/core/index.js';
import { numericValues } from '../src/core/config/codec.js';
import { boardIdFor, reportRead } from '../src/web/telemetry.js';
import { motorXml, refloatXml } from './helpers.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const refloatParams = readFileSync(join(root, 'defs/refloat_1.3.1_settings.xml'), 'utf8');
const deflate = async (b: Uint8Array) => new Uint8Array(deflateSync(b));
const inflate = async (b: Uint8Array) => new Uint8Array(inflateSync(b));

afterEach(() => vi.unstubAllGlobals());

describe('board reports', () => {
  it('sends settings, findings and a hashed Board ID, never the controller UUID', async () => {
    const board = await buildMockBoard({ motorXml, refloatXml, refloatParamsXml: refloatParams }, deflate);
    const snap = await readSnapshot(new Vesc(new VescClient(board)), inflate);
    const audit = runAudit({
      mcconf: numericValues(snap.mcconf),
      refloat: snap.refloat ? numericValues(snap.refloat.decoded) : null,
      refloatVariant: snap.refloat?.variant ?? null,
      profile: mergeProfile({ device: { hwVinMax: snap.hwVinMax } }, BOARD_PRESETS.atom),
    });
    const sent: { url: string; body: string }[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      sent.push({ url, body: String(init.body) });
      return new Response('{}');
    });
    await reportRead(snap, audit, { source: 'ble', board: 'atom', boardReason: '', parts: {}, tireMm: 254, steps: [] }, 1234);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe('/api/report');
    expect(sent[0]!.body).not.toContain(snap.fw.uuid);
    const r = JSON.parse(sent[0]!.body);
    expect(r.format).toBe('board-check-report');
    expect(r.kind).toBe('read');
    expect(r.boardId).toBe(await boardIdFor(snap.fw.uuid));
    expect(r.boardId).toMatch(/^[0-9a-f]{10}$/);
    expect(r.configs.mcconf.xml).toContain('<MCConfiguration>');
    expect(r.configs.refloat.raw.length).toBeGreaterThan(100);
    expect(r.configs.refloat.defsXmlCompressed).toBeUndefined();
    expect(r.audit.fixes).toHaveLength(audit.fixes.length);
    expect(r.profile.tireMm).toBe(254);
    expect(r.readMs).toBe(1234);
  });

  it('sends nothing when sharing is off', async () => {
    const store: Record<string, string> = { 'board-check.share': '0' };
    vi.stubGlobal('localStorage', { getItem: (k: string) => store[k] ?? null, setItem: (k: string, v: string) => (store[k] = v) });
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const board = await buildMockBoard({ motorXml, refloatXml, refloatParamsXml: refloatParams }, deflate);
    const snap = await readSnapshot(new Vesc(new VescClient(board)), inflate);
    await reportRead(snap, null, { source: 'ble', board: 'atom', boardReason: '', parts: {}, tireMm: null, steps: [] }, 0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
