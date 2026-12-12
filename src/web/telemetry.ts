/**
 * Board reports: after each read, change, restore or error, the app sends the
 * board's settings and what Board Check suggested to /api/report, so problems
 * can be looked up later by Board ID. Off when the rider turns sharing off.
 * Demo boards are never reported. Never blocks or breaks the app.
 */
import { makeBackup, type ApplyResult, type RefloatWriteKind, type RestoreResult, type Snapshot, type Step } from '../core/device/session.js';
import { setSharing, sharingOn } from './sharing.js';
import type { AuditResult, Fix, ProposedChange } from '../core/index.js';

const SESSION = Math.random().toString(36).slice(2, 10);

export { setSharing, sharingOn };

/** Short, stable ID for a controller, from a hash of its UUID (the UUID itself is never sent). */
export async function boardIdFor(uuid: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`board-check:${uuid}`)));
  return Array.from(bytes.slice(0, 5), (b) => b.toString(16).padStart(2, '0')).join('');
}

export interface ReportContext {
  source: 'ble' | 'files';
  board: string;
  boardReason: string;
  parts: unknown;
  tireMm: number | null | undefined;
  steps: Step[];
}

function env() {
  try {
    const nav = navigator as Navigator & { standalone?: boolean };
    return {
      userAgent: nav.userAgent,
      language: nav.language,
      screen: typeof screen === 'undefined' ? null : `${screen.width}x${screen.height}@${devicePixelRatio}`,
      bluetoothApi: 'bluetooth' in nav,
      standalone: (typeof matchMedia !== 'undefined' && matchMedia('(display-mode: standalone)').matches) || !!nav.standalone,
    };
  } catch {
    return null;
  }
}

/**
 * Backup IDs end with the last characters of the controller's serial (session.ts makeBackup).
 * Reports keep only the timestamp part; the Board ID already says which board it is.
 */
export function redactBackupIds(s: string): string {
  return s.replace(/\b(\d{14})-[0-9a-z]+\b/gi, '$1');
}

const fixOut = (f: Fix) => ({ target: f.target, field: f.field, from: f.from, to: f.to, rule: f.ruleId });

export function auditSummary(a: AuditResult | null) {
  if (!a) return null;
  return {
    refloatVariant: a.refloatVariant?.id ?? null,
    findings: a.findings.map((f) => ({
      rule: f.rule.id,
      severity: f.rule.severity,
      enabled: f.enabled,
      status: f.status,
      current: f.current,
      expected: f.expected,
      min: f.min,
      max: f.max,
      choice: f.choice || undefined,
      message: f.message,
      fix: f.fix ? fixOut(f.fix) : undefined,
    })),
    fixes: a.fixes.map(fixOut),
    consistencyAfter: a.consistencyAfter.filter((f) => f.status !== 'ok').map((f) => ({ rule: f.rule.id, status: f.status })),
  };
}

/** The board's settings: raw bytes (exact) and VESC Tool XML (readable, loadable in VESC Tool). */
function snapshotOut(snap: Snapshot, boardId: string, profileId: string) {
  const b = makeBackup(snap, profileId, 'manual');
  if (b.refloat) delete (b.refloat as { defsXmlCompressed?: string }).defsXmlCompressed;
  b.board.uuid = boardId;
  return {
    device: {
      firmware: snap.firmware,
      fw: { ...snap.fw, uuid: boardId },
      bridge: snap.bridge ?? null,
      hwVinMax: snap.hwVinMax ?? null,
      refloat: snap.refloat ? { variant: snap.refloat.variant?.id ?? null, info: snap.refloat.info } : null,
      appconfError: snap.appconfError,
      refloatError: snap.refloatError,
      live: snap.live,
      refloatRt: snap.refloatRt,
      readAt: snap.readAt,
    },
    configs: { mcconf: b.mcconf, appconf: b.appconf ?? null, refloat: b.refloat ?? null },
  };
}

async function send(kind: string, boardId: string, ctx: ReportContext, body: Record<string, unknown>) {
  if (!sharingOn()) return;
  try {
    const report = {
      format: 'board-check-report',
      version: 1,
      kind,
      boardId,
      session: SESSION,
      at: new Date().toISOString(),
      source: ctx.source,
      env: env(),
      profile: { board: ctx.board, reason: ctx.boardReason, parts: ctx.parts, tireMm: ctx.tireMm ?? null },
      steps: ctx.steps,
      ...body,
    };
    await fetch('/api/report', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(report),
    });
  } catch {
    /* offline or blocked: the app works the same */
  }
}

export async function reportRead(snap: Snapshot, audit: AuditResult | null, ctx: ReportContext, readMs: number) {
  const id = await boardIdFor(snap.fw.uuid);
  return send('read', id, ctx, { readMs, ...snapshotOut(snap, id, ctx.board), audit: auditSummary(audit) });
}

export function reportFiles(files: { names: string[]; mcconf: unknown; appconf: unknown; refloat: unknown }, audit: AuditResult | null, ctx: ReportContext) {
  return send('files', 'files', ctx, {
    // How many files, not their names: file names can contain people's names.
    fileCount: files.names.length,
    configs: { mcconf: files.mcconf, appconf: files.appconf, refloat: files.refloat },
    audit: auditSummary(audit),
  });
}

export async function reportApply(snap: Snapshot, selected: Fix[], res: ApplyResult | null, error: string | null, lifted: boolean, ctx: ReportContext) {
  const id = await boardIdFor(snap.fw.uuid);
  return send('apply', id, ctx, {
    lifted,
    selected: selected.map(fixOut),
    result: res ? { ok: res.ok, fields: res.fields, unexpected: res.unexpected, written: res.written, error: res.error, backupId: redactBackupIds(res.backup.id) } : null,
    error,
  });
}

/** A Refloat tune, symptom fix or carry-over write: what was proposed, where it came from, and the result. */
export async function reportRefloatWrite(
  snap: Snapshot,
  job: { kind: RefloatWriteKind; source: string; selected: ProposedChange[]; conversion?: boolean },
  res: ApplyResult | null,
  error: string | null,
  lifted: boolean,
  ctx: ReportContext,
) {
  const id = await boardIdFor(snap.fw.uuid);
  return send('tune', id, ctx, {
    writeKind: job.kind,
    tuneSource: redactBackupIds(job.source),
    torqueConversion: job.conversion ?? false,
    lifted,
    selected: job.selected.map((c) => ({ field: c.field, from: c.from, to: c.to, why: c.why })),
    result: res ? { ok: res.ok, fields: res.fields, unexpected: res.unexpected, written: res.written, error: res.error, backupId: redactBackupIds(res.backup.id) } : null,
    error,
  });
}

export async function reportRestore(snap: Snapshot, backupId: string, res: RestoreResult | null, error: string | null, ctx: ReportContext) {
  const id = await boardIdFor(snap.fw.uuid);
  return send('restore', id, ctx, {
    backupId: redactBackupIds(backupId),
    result: res ? { ok: res.ok, restored: res.restored, mismatches: res.mismatches, error: res.error, safetyBackupId: redactBackupIds(res.safetyBackup.id) } : null,
    error,
  });
}

export async function reportError(title: string, detail: string, snap: Snapshot | null, ctx: ReportContext) {
  const id = snap ? await boardIdFor(snap.fw.uuid) : 'unknown';
  return send('error', id, ctx, { error: { title, detail }, firmware: snap?.firmware ?? null, hwName: snap?.fw.hwName ?? null });
}
