/**
 * Backups live in this browser's IndexedDB (on the phone, never uploaded)
 * and are also offered as downloads.
 */
import type { Backup } from '../core/device/session.js';

const DB = 'board-check';
const STORE = 'backups';

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'id' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('Could not open browser storage'));
  });
}

async function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await open();
  return new Promise<T>((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const req = fn(t.objectStore(STORE));
    t.oncomplete = () => { db.close(); resolve(req.result); };
    t.onerror = () => { db.close(); reject(t.error ?? new Error('Storage error')); };
    t.onabort = () => { db.close(); reject(t.error ?? new Error('Storage aborted')); };
  });
}

/** Saves and then reads back, so a "saved" backup is known to be stored. */
export async function saveBackup(b: Backup): Promise<void> {
  await tx('readwrite', (s) => s.put(b));
  const check = await tx<Backup | undefined>('readonly', (s) => s.get(b.id) as IDBRequest<Backup | undefined>);
  if (!check || check.mcconf.raw !== b.mcconf.raw) throw new Error('The backup could not be verified in browser storage');
}

export async function listBackups(): Promise<Backup[]> {
  try {
    const all = await tx<Backup[]>('readonly', (s) => s.getAll() as IDBRequest<Backup[]>);
    return all.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  } catch {
    return [];
  }
}

export async function deleteBackup(id: string): Promise<void> {
  await tx('readwrite', (s) => s.delete(id));
}

export function download(filename: string, text: string, type = 'application/json') {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

export function backupFileBase(b: Backup): string {
  const d = b.createdAt.replace(/[:]/g, '-').replace(/\..*$/, '');
  return `board-check-${b.board.profileId}-${d}`;
}

export function downloadBackupJson(b: Backup) {
  download(`${backupFileBase(b)}.json`, JSON.stringify(b, null, 2));
}
