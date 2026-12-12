/**
 * The rider's "board reports" switch, kept in this browser. On unless turned off.
 * Separate from telemetry.ts so the About page can show the switch without loading the app.
 */
const SHARE_KEY = 'board-check.share';

export function sharingOn(): boolean {
  try {
    return localStorage.getItem(SHARE_KEY) !== '0';
  } catch {
    return true;
  }
}

export function setSharing(on: boolean) {
  try {
    localStorage.setItem(SHARE_KEY, on ? '1' : '0');
  } catch {
    /* private mode: stays on for this visit */
  }
}

const NOTICE_KEY = 'board-check.report-notice-seen';

/** Whether the rider has seen the one-time notice about board reports (shown before the first connection). */
export function reportNoticeSeen(): boolean {
  try {
    return localStorage.getItem(NOTICE_KEY) === '1';
  } catch {
    return false;
  }
}

export function markReportNoticeSeen() {
  try {
    localStorage.setItem(NOTICE_KEY, '1');
  } catch {
    /* private mode: shown again next visit */
  }
}
