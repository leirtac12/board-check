/**
 * Board reports: what leaves the phone. The endpoint itself is tested in api-report.test.ts.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { deflateSync, inflateSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { buildMockBoard } from '../src/core/device/demo.js';
import { VescClient } from '../src/core/device/client.js';
import { Vesc } from '../src/core/device/vesc.js';
import { makeBackup, readSnapshot } from '../src/core/device/session.js';
import { numericValues } from '../src/core/config/codec.js';
import { BOARD_PRESETS, mergeProfile, runAudit } from '../src/core/index.js';
import { redactBackupIds, reportRead, reportRestore, type ReportContext } from '../src/web/telemetry.js';
import { motorXml, refloatXml } from './helpers.js';

import { MAX_BYTES } from '../api/report.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const refloatParamsXml = readFileSync(join(root, 'defs/refloat_1.3.1_settings.xml'), 'utf8');
const ctx: ReportContext = { source: 'ble', board: 'atom', boardReason: 'test', parts: null, tireMm: null, steps: [] };

async function snapshot() {
  const board = await buildMockBoard({ motorXml, refloatXml, refloatParamsXml }, async (b) => new Uint8Array(deflateSync(b)));
  return readSnapshot(new Vesc(new VescClient(board)), async (b) => new Uint8Array(inflateSync(b)));
}

/** Runs a telemetry call and returns the JSON body it would POST. */
async function captured(run: () => Promise<unknown>): Promise<string> {
  let body = '';
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    body = String(init.body);
    return new Response('{}');
  });
  await run();
  return body;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('what a board report contains', () => {
  it('never includes any part of the controller serial', async () => {
    const snap = await snapshot();
    const uuid = snap.fw.uuid;
    expect(uuid.length).toBeGreaterThan(6);
    const audit = runAudit({
      mcconf: numericValues(snap.mcconf),
      refloat: snap.refloat ? numericValues(snap.refloat.decoded) : null,
      refloatVariant: snap.refloat?.variant ?? null,
      profile: mergeProfile({ device: { hwVinMax: snap.hwVinMax } }, BOARD_PRESETS.atom!),
    });
    const read = await captured(() => reportRead(snap, audit, ctx, 1234));
    expect(read).not.toBe('');
    expect(read).not.toContain(uuid);
    expect(read).not.toContain(uuid.slice(-6));

    const backup = makeBackup(snap, 'atom', 'manual');
    expect(backup.id).toContain(uuid.slice(-6)); // the reason redaction is needed
    const restore = await captured(() => reportRestore(snap, backup.id, null, 'test', ctx));
    expect(restore).not.toContain(uuid.slice(-6));
  });

  it('a real read report, audit included, is well under the size limit', async () => {
    const snap = await snapshot();
    const audit = runAudit({
      mcconf: numericValues(snap.mcconf),
      refloat: snap.refloat ? numericValues(snap.refloat.decoded) : null,
      refloatVariant: snap.refloat?.variant ?? null,
      profile: mergeProfile({ device: { hwVinMax: snap.hwVinMax } }, BOARD_PRESETS.atom!),
    });
    const body = await captured(() => reportRead(snap, audit, ctx, 1234));
    expect(body.length * 3).toBeLessThan(MAX_BYTES);
    expect(body.length).toBeGreaterThan(10_000);
    expect(body.length * 2).toBeLessThan(MAX_BYTES);
  });

  it('backup IDs keep their time and lose the serial part', () => {
    expect(redactBackupIds('20261212142233-a1b2c3')).toBe('20261212142233');
    expect(redactBackupIds('Backup 20261212142233-a1b2c3 (Refloat 1.1)')).toBe('Backup 20261212142233 (Refloat 1.1)');
  });
});
