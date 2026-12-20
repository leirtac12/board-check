import { VescClient, type Transport } from '../core/device/client.js';
import { Vesc } from '../core/device/vesc.js';
import {
  applyPlan,
  boardRefloatOf,
  buildRefloatPlan,
  buildWritePlan,
  carryOverCandidate,
  checkSafety,
  describeRefloatState,
  readSnapshot,
  oldRefloatFromBackup,
  restoreBackup,
  SafetyError,
  type ApplyResult,
  type Backup,
  type RestoreResult,
  type SafetyItem,
  type Snapshot,
  type Step,
  type WritePlan,
} from '../core/device/session.js';
import { describeValue, numericValues } from '../core/config/codec.js';
import type { ConfigDefs } from '../core/config/defs.js';
import type { MockBoard } from '../core/device/mock.js';
import {
  BATTERY_CHOICES,
  BOARD_LABELS,
  BOARD_PRESETS,
  buildProfile,
  loadXmlConfigs,
  mergeProfile,
  MOTOR_NAMES,
  runAudit,
  suggestBoard,
  toNumeric,
  identifyRefloatVariant,
  locateSetting,
  PROCEDURES,
  MM_PER_INCH,
  refloatVersionWarnings,
  diagnose,
  parseTune,
  planCarryOver,
  planTune,
  SYMPTOMS,
  tuneFromBoard,
  type AuditResult,
  type CarryOverPlan,
  type ParsedTune,
  type Skipped,
  type SymptomReport,
  type TunePlan,
  type BoardId,
  type PartChoice,
  type Finding,
  type Fix,
  type RefloatVariant,
} from '../core/index.js';
import { bluetoothSupport, WebBluetoothTransport } from './ble.js';
import { backupFileBase, deleteBackup, download, downloadBackupJson, listBackups, saveBackup } from './backups.js';
import { esc, fmt, fmtCurrent, fmtExpected, relTime, SOURCE_LINKS } from './format.js';
import { inflate } from './zlib.js';
import { fixKey, selectedFixes as pickSelected, toggleSelection } from './selection.js';
import { markReportNoticeSeen, reportNoticeSeen } from './sharing.js';
import { boardIdFor, reportApply, reportError, reportFiles, reportRead, reportRefloatWrite, reportRestore, setSharing, sharingOn, type ReportContext } from './telemetry.js';
import {
  baseName,
  carryDismissed,
  dismissCarry,
  fmtRefloat,
  keepSelection,
  newJob,
  selectedChanges,
  tuneFileName,
  versionText,
  type JobKey,
  type RefloatJob,
} from './tunes.js';

type Mode = 'start' | 'reading' | 'results' | 'writing' | 'error';
type Source = 'ble' | 'demo' | 'files';

interface FilesData {
  mcconf: Record<string, number> | null;
  refloat: Record<string, number> | null;
  appconf: Record<string, number> | null;
  variant: RefloatVariant | null;
  names: string[];
}

const S = {
  mode: 'start' as Mode,
  source: null as Source | null,
  steps: [] as Step[],
  vesc: null as Vesc | null,
  demo: null as MockBoard | null,
  connected: false,
  label: '',
  snap: null as Snapshot | null,
  files: null as FilesData | null,
  board: 'atom' as BoardId,
  /** The rider's own motor or battery, when different from the board's defaults. */
  parts: {} as PartChoice,
  /** The rider's tire, mm. undefined = not asked yet, null = skipped (wheel size not checked). */
  tireMm: undefined as number | null | undefined,
  /** Inches picked in the tire sheet, before saving. */
  tireDraft: 10,
  boardReason: '',
  audit: null as AuditResult | null,
  selected: new Set<string>(),
  sheet: null as null | 'review' | 'restore' | 'tire' | 'ios' | 'reports',
  restoreFrom: null as Backup | null,
  safety: [] as SafetyItem[],
  lifted: false,
  plan: null as WritePlan | null,
  planError: '',
  lastApply: null as ApplyResult | null,
  lastRestore: null as RestoreResult | null,
  error: { title: '', body: '', detail: '' },
  backups: [] as Backup[],
  btSupport: 'ok' as 'ok' | 'no-api' | 'off',
  /** iPhone or iPad in a browser without Web Bluetooth (Safari, Chrome for iOS…): Bluefy is needed. */
  iosNoBt: false,
  linkCopied: false,
  busy: false,
  /** Short ID of the connected controller, for support (hash of its UUID). */
  boardId: '',
  /** A finished read waiting for the tire answer before it is reported. */
  pendingRead: null as null | { ms: number },
  sharing: sharingOn(),
  /** An imported tune and its plan for this board. */
  tune: null as null | { parsed: ParsedTune; convert: boolean; plan: TunePlan; job: RefloatJob },
  /** The "something feels off" guide's chosen symptom. */
  symptom: null as null | { report: SymptomReport; job: RefloatJob },
  /** Settings from before a Refloat update, offered for carrying over. */
  carry: null as null | { backup: Backup; convert: boolean; plan: CarryOverPlan; job: RefloatJob },
  /** The Refloat job being reviewed in the sheet; null when reviewing the audit's fixes. */
  job: null as RefloatJob | null,
  /** Change lists the rider unfolded ("Show all"), kept open across re-renders. */
  expanded: new Set<JobKey>(),
};

const app = document.getElementById('app')!;
const key = (f: Fix) => fixKey(f);

// ------------------------------------------------------------------ audit

function profile() {
  return mergeProfile({ device: { hwVinMax: S.snap?.hwVinMax } }, buildProfile(S.board, S.tireMm ? { ...S.parts, tireDiameterMm: S.tireMm } : S.parts));
}

function recompute(resetSelection = true) {
  if (S.snap) {
    S.audit = runAudit({
      mcconf: numericValues(S.snap.mcconf),
      refloat: S.snap.refloat ? numericValues(S.snap.refloat.decoded) : null,
      appconf: S.snap.appconf ? numericValues(S.snap.appconf) : null,
      refloatVariant: S.snap.refloat?.variant ?? null,
      profile: profile(),
    });
  } else if (S.files) {
    S.audit = runAudit({ ...S.files, refloatVariant: S.files.variant, profile: profile() });
  }
  if (resetSelection && S.audit) S.selected = new Set(S.audit.fixes.map(key));
}

function allFixes(): Fix[] {
  return S.audit ? [...S.audit.fixes, ...S.audit.optionalFixes] : [];
}

function selectedFixes(): Fix[] {
  return pickSelected(S.selected, allFixes());
}

function findingFor(f: Fix): Finding | undefined {
  return S.audit?.findings.find((x) => x.rule.id === f.ruleId);
}

function pickBoard(mc: Record<string, number> | null) {
  if (!mc) {
    S.board = 'atom';
    S.parts = {};
    S.boardReason = 'No motor settings loaded, so please pick your board.';
    return;
  }
  const s = suggestBoard(mc, S.snap?.fw.hwName);
  S.board = s.id ?? 'atom';
  S.parts = {};
  S.boardReason = s.id ? `Detected from the settings: ${s.reason}.` : `Could not tell the model (${s.reason}). Please pick it.`;
}

// ------------------------------------------------------------------ iPhone

/** Bluefy – Web BLE Browser (PNN Soft), a free iOS browser with Web Bluetooth. */
const BLUEFY_URL = 'https://apps.apple.com/app/bluefy-web-ble-browser/id1492822055';
const IOS_SEEN = 'board-check.ios-sheet-seen';

/** iPhone, iPod or iPad. iPadOS asks for desktop sites and reports a Mac, so check for touch too. */
function isIos() {
  const ua = navigator.userAgent;
  return /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
}

async function copyLink() {
  const url = location.origin + location.pathname;
  try {
    await navigator.clipboard.writeText(url);
    S.linkCopied = true;
  } catch {
    prompt('Copy this link, then paste it into Bluefy:', url);
  }
  renderSheet(true);
}

function viewIosSheet() {
  return `
  <div class="scrim" data-act="close-sheet"></div>
  <div class="sheet ios" role="dialog" aria-modal="true" aria-labelledby="sheet-title" data-kind="ios">
    <header><h2 id="sheet-title">On iPhone, open this in Bluefy</h2><button class="icon-btn" data-act="close-sheet" aria-label="Close">${I.x}</button></header>
    <div class="sheet-body">
      <p>Apple doesn’t let Safari or any other iPhone browser use Bluetooth, so this browser can’t reach your board. <b>Bluefy</b> is a free browser that can.</p>
      <a class="app-card" href="${BLUEFY_URL}" target="_blank" rel="noopener noreferrer">
        <span class="app-icon">${I.bt}</span>
        <span class="app-name"><b>Bluefy – Web BLE Browser</b><small>Free · App Store</small></span>
        <span class="app-get">Get</span>
      </a>
      <ol class="ios-steps">
        <li><span>1</span><div><p><b>Install Bluefy</b> from the App Store.</p></div></li>
        <li><span>2</span><div><p><b>Copy this page’s link.</b></p><button class="btn ghost sm" data-act="copy-link">${S.linkCopied ? `${I.ok} Copied` : 'Copy link'}</button></div></li>
        <li><span>3</span><div><p><b>Open Bluefy</b>, paste the link in the address bar and connect to your board.</p></div></li>
      </ol>
      <p class="muted small">You can still try the demo board or open exported settings files here. Board Check isn’t affiliated with Bluefy.</p>
    </div>
    <footer><a class="btn primary lg" href="${BLUEFY_URL}" target="_blank" rel="noopener noreferrer">Get Bluefy on the App Store</a><button class="btn ghost" data-act="close-sheet">Not now</button></footer>
  </div>`;
}

// ------------------------------------------------------------------ board reports notice

/** Shown once, before the first real connection, so riders know about board reports before any is sent. */
function viewReportsSheet() {
  return `
  <div class="scrim" data-act="close-sheet"></div>
  <div class="sheet reports" role="dialog" aria-modal="true" aria-labelledby="sheet-title" data-kind="reports">
    <header><h2 id="sheet-title">Before you connect: board reports</h2><button class="icon-btn" data-act="close-sheet" aria-label="Close">${I.x}</button></header>
    <div class="sheet-body">
      <p>To help find and fix problems, Board Check saves a copy of each check: your board’s settings and live readings, what it suggested, what you applied and whether it worked.</p>
      <p>It never includes your name, where you are or the controller’s serial number. Boards are identified by a short Board ID instead. Reports are kept privately and only the developer can read them.</p>
      <section class="card sharing">
        <label class="switch-row">
          <span><b>Send board reports</b><small>You can change this any time on the main page or the About page. The app works the same either way.</small></span>
          <input type="checkbox" data-act="sharing" ${S.sharing ? 'checked' : ''}>
        </label>
      </section>
      <p class="muted small"><a href="/about" target="_blank" rel="noopener">Exactly what a report contains</a></p>
    </div>
    <footer><button class="btn primary lg" data-act="reports-ok">${I.bt} Continue to connect</button><button class="btn ghost" data-act="close-sheet">Not now</button></footer>
  </div>`;
}

// ------------------------------------------------------------------ tire

/** Common tire diameters, inches. */
const TIRE_CHOICES = [10, 10.5, 11, 11.5, 12];
/** Sidewall sizes riders will recognise (sources: floatwheel.co, onewheel.com). */
const TIRE_EXAMPLES: [string, string][] = [
  ['10×6-5', 'Floatwheel Atom stock tire'],
  ['10.5×4.5-6', 'Onewheel Pint stock tire'],
  ['11×5-5', 'Burris, listed by Floatwheel as fitting the Atom'],
  ['11.5×6.5-6', 'Onewheel XR stock tire'],
];
const toInches = (mm: number) => Math.round((mm / MM_PER_INCH) * 10) / 10;
const toMm = (inches: number) => Math.round(inches * MM_PER_INCH * 10) / 10;
const validInches = (n: number) => Number.isFinite(n) && n >= 6 && n <= 16;

function tireStoreKey() {
  return S.snap?.fw.uuid ? `board-check.tire.${S.snap.fw.uuid}` : null;
}

function storedTire(): number | null {
  try {
    const k = tireStoreKey();
    const v = k ? Number(localStorage.getItem(k)) : 0;
    return v >= 150 && v <= 400 ? v : null;
  } catch {
    return null;
  }
}

function rememberTire(mm: number) {
  try {
    const k = tireStoreKey();
    if (k) localStorage.setItem(k, String(mm));
  } catch {
    /* private mode: just ask again next time */
  }
}

/** Open the tire sheet, starting from the rider's tire or the board's stock tire (to the nearest half inch). */
function askTire() {
  S.tireDraft = S.tireMm ? toInches(S.tireMm) : Math.round((profile().board.tireDiameterMm / MM_PER_INCH) * 2) / 2;
  S.sheet = 'tire';
}

/** First read of a board: use the tire saved for it, or ask. */
function tireOnFirstRead() {
  if (S.tireMm !== undefined) return;
  const saved = storedTire();
  if (saved) S.tireMm = saved;
  else askTire();
}

function saveTire() {
  if (!validInches(S.tireDraft)) return;
  S.tireMm = toMm(S.tireDraft);
  rememberTire(S.tireMm);
  S.sheet = null;
  recompute(false);
  // A new wheel size fix is ticked like the others.
  for (const f of S.audit?.fixes ?? []) if (f.field === 'si_wheel_diameter') S.selected.add(key(f));
  flushRead();
  render();
}

// ------------------------------------------------------------------ reports

function reportCtx(): ReportContext {
  return { source: S.source === 'files' ? 'files' : 'ble', board: S.board, boardReason: S.boardReason, parts: S.parts, tireMm: S.tireMm, steps: S.steps };
}

/** Send a finished read once the tire question is answered (demo boards are never reported). */
function flushRead() {
  if (!S.pendingRead || S.sheet === 'tire') return;
  const { ms } = S.pendingRead;
  S.pendingRead = null;
  if (S.source === 'ble' && S.snap) void reportRead(S.snap, S.audit, reportCtx(), ms);
  else if (S.source === 'files' && S.files) void reportFiles(S.files, S.audit, reportCtx());
}

// ------------------------------------------------------------------ Refloat tunes, symptoms, carry-over

function boardRefloat() {
  return S.snap ? boardRefloatOf(S.snap) : null;
}

/** Refloat settings can be written to this board: read over Bluetooth (or the demo) from a known build. */
function refloatWritable() {
  return !!S.snap?.refloat?.variant && S.source !== 'files';
}

function planImportedTune(parsed: ParsedTune, convert: boolean) {
  const b = boardRefloat();
  if (!b) return;
  const plan = planTune(b, parsed, { convertTorque: convert });
  const job = newJob('tune', 'tune', `Tune “${parsed.name}”`, `Tune file "${parsed.name}" (${parsed.format}, Refloat ${versionText(parsed.version)})`, plan.changes, {
    conversion: plan.conversion.applied,
  });
  S.tune = { parsed, convert, plan, job: keepSelection(S.tune?.parsed === parsed ? S.tune.job : undefined, job) };
}

function runSymptom(id: string) {
  const r = S.snap?.refloat;
  const report = diagnose(id, {
    refloat: r ? { defs: r.defs, values: r.decoded.values } : null,
    mcconf: S.snap?.mcconf.values ?? null,
    appconf: S.snap?.appconf?.values ?? null,
  });
  const job = newJob('symptom', 'symptom', report.symptom.title, `Symptom guide: ${report.symptom.title}`, report.changes);
  S.symptom = { report, job: keepSelection(S.symptom?.report.symptom.id === id ? S.symptom.job : undefined, job) };
}

function planCarry(backup: Backup, old: NonNullable<RefloatJob['carryFrom']>, convert: boolean, prev?: RefloatJob) {
  const b = boardRefloat();
  if (!b) return;
  const plan = planCarryOver(old, b, { convertTorque: convert });
  if (!plan.changes.length) {
    S.carry = null; // nothing differs from the backup any more
    return;
  }
  const job = newJob('carry', 'carry-over', `Your settings from ${relTime(backup.createdAt)}`, `Backup ${backup.id} (Refloat ${versionText(plan.from)})`, plan.changes, {
    carryFrom: old,
    conversion: plan.conversion.applied,
  });
  S.carry = { backup, convert, plan, job: keepSelection(prev, job) };
}

/** After a Refloat update: the backup from before it, if the rider has not dismissed it. */
async function findCarryOver() {
  S.carry = null;
  const snap = S.snap;
  if (!snap?.refloat || S.source === 'files') return;
  const backup = carryOverCandidate(snap, S.backups);
  if (!backup || carryDismissed(backup.id)) return;
  try {
    planCarry(backup, await oldRefloatFromBackup(snap, backup, inflate), false);
  } catch {
    S.carry = null; // a damaged or foreign backup is simply not offered
  }
}

/** Re-plan tunes, symptoms and carry-over against a fresh read of the board. */
async function refreshRefloatPanels() {
  if (!S.snap?.refloat) {
    S.tune = S.symptom = S.carry = null;
    return;
  }
  if (S.tune) planImportedTune(S.tune.parsed, S.tune.convert);
  if (S.symptom) runSymptom(S.symptom.report.symptom.id);
  await findCarryOver();
}

async function importTune(file: File) {
  try {
    const parsed = parseTune(await file.text(), baseName(file.name));
    S.tune = null;
    planImportedTune(parsed, false);
  } catch (e) {
    toast(`${file.name}: ${(e as Error).message}`, true);
  }
  render();
}

function exportTune() {
  const b = boardRefloat();
  if (!b) return;
  const name = `${S.source === 'demo' ? 'Demo board' : S.label || 'My board'} ${new Date().toISOString().slice(0, 10)}`;
  download(tuneFileName(name), JSON.stringify(tuneFromBoard(b, name), null, 2));
}

function jobFor(key: JobKey | undefined): RefloatJob | undefined {
  return key === 'tune' ? S.tune?.job : key === 'symptom' ? S.symptom?.job : key === 'carry' ? S.carry?.job : undefined;
}

function openJobReview(key: JobKey) {
  const job = jobFor(key);
  if (!job || !S.snap) return;
  S.job = job;
  openSheet('review');
}

// ------------------------------------------------------------------ actions

async function connect(source: 'ble' | 'demo', showAll = false) {
  let transport: Transport;
  try {
    if (source === 'demo') {
      const { createDemoBoard } = await import('./demo.js');
      S.demo = await createDemoBoard();
      transport = S.demo;
    } else {
      transport = await WebBluetoothTransport.connect(showAll);
    }
  } catch (e) {
    const msg = (e as Error).message || String(e);
    if (/cancel|chosen|User/i.test(msg)) return; // user closed the picker
    if (source === 'ble') void reportError('connect-failed', msg, null, { ...reportCtx(), source: 'ble' });
    return fail('Could not connect', 'Make sure the board is on, close VESC Tool and Float Hub, and try again.', msg);
  }
  const client = new VescClient(transport);
  transport.onDisconnect(() => {
    S.connected = false;
    if (S.mode === 'writing') return; // the write flow reports this itself
    toast('The board disconnected. Reconnect to apply changes.');
    render();
  });
  S.vesc = new Vesc(client);
  S.connected = true;
  S.source = source;
  S.label = transport.label;
  S.files = null;
  await readBoard();
}

async function readBoard() {
  if (!S.vesc) return;
  S.mode = 'reading';
  S.steps = [];
  render();
  const t0 = performance.now();
  try {
    S.snap = await readSnapshot(S.vesc, inflate, (s) => {
      const i = S.steps.findIndex((x) => x.id === s.id);
      if (i >= 0) S.steps[i] = s;
      else S.steps.push(s);
      render();
    });
    if (!S.lastApply && !S.lastRestore) pickBoard(numericValues(S.snap.mcconf));
    tireOnFirstRead();
    recompute();
    await refreshRefloatPanels();
    S.mode = 'results';
    S.boardId = await boardIdFor(S.snap.fw.uuid).catch(() => '');
    S.pendingRead = { ms: Math.round(performance.now() - t0) };
    flushRead();
  } catch (e) {
    const err = e as Error;
    if (S.source === 'ble') void reportError(err.name === 'UnsupportedFirmwareError' ? 'unsupported-firmware' : 'read-failed', `${err.name}: ${err.message}`, S.snap, reportCtx());
    fail(
      err.name === 'UnsupportedFirmwareError' ? 'This firmware is not supported yet' : 'Could not read the board',
      err.name === 'UnsupportedFirmwareError'
        ? 'To stay safe, Board Check only works with firmware it can decode exactly. Nothing was changed.'
        : 'Nothing was changed. Check the board is on and close to your phone, then try again.',
      err.message,
    );
    return;
  }
  render();
}

async function loadFiles(list: FileList) {
  const texts: Record<string, string> = {};
  const names: string[] = [];
  for (const file of Array.from(list)) {
    const text = await file.text();
    const root = /<(MCConfiguration|CustomConfiguration|APPConfiguration)>/.exec(text)?.[1];
    if (root === 'MCConfiguration') texts.mcconf = text;
    else if (root === 'CustomConfiguration') texts.refloat = text;
    else if (root === 'APPConfiguration') texts.appconf = text;
    else return fail('Unrecognised file', `${file.name} is not a VESC Tool settings export.`, '');
    names.push(file.name);
  }
  try {
    const n = toNumeric(loadXmlConfigs(texts));
    S.files = { ...n, variant: n.refloat ? identifyRefloatVariant(Object.keys(n.refloat)) : null, names };
  } catch (e) {
    return fail('Could not read the files', 'The files are not in the format VESC Tool exports.', (e as Error).message);
  }
  S.snap = null;
  S.source = 'files';
  pickBoard(S.files.mcconf);
  S.tireMm = undefined;
  S.boardId = '';
  tireOnFirstRead();
  recompute();
  S.mode = 'results';
  S.pendingRead = { ms: 0 };
  flushRead();
  render();
}

async function disconnect() {
  try {
    await S.vesc?.client.close();
  } catch {
    /* ignore */
  }
  Object.assign(S, { vesc: null, demo: null, connected: false, snap: null, files: null, audit: null, mode: 'start', lastApply: null, lastRestore: null, sheet: null, tireMm: undefined, boardId: '', pendingRead: null, tune: null, symptom: null, carry: null, job: null });
  render();
}

function fail(title: string, body: string, detail: string) {
  S.error = { title, body, detail };
  S.mode = 'error';
  S.sheet = null;
  render();
}

let safetyTimer: number | undefined;

async function refreshSafety() {
  if (!S.vesc || !S.connected || !S.sheet || S.sheet === 'tire' || S.sheet === 'ios' || S.sheet === 'reports') return;
  try {
    S.safety = await checkSafety(S.vesc, !!S.snap?.refloat, S.lifted);
  } catch {
    /* keep last */
  }
  renderSheet();
}

function openSheet(kind: 'review' | 'restore', backup?: Backup) {
  S.sheet = kind;
  S.lifted = false;
  S.safety = [];
  S.restoreFrom = backup ?? null;
  if (kind === 'review') rebuildPlan();
  render();
  refreshSafety();
  clearInterval(safetyTimer);
  safetyTimer = window.setInterval(refreshSafety, 1500);
}

function closeSheet() {
  if (S.sheet === 'tire' && S.tireMm === undefined) S.tireMm = null; // skipped
  S.sheet = null;
  S.job = null;
  flushRead();
  clearInterval(safetyTimer);
  render();
}

async function withWakeLock<T>(fn: () => Promise<T>): Promise<T> {
  let lock: { release(): Promise<void> } | null = null;
  try {
    lock = await (navigator as unknown as { wakeLock?: { request(t: string): Promise<{ release(): Promise<void> }> } }).wakeLock?.request('screen') ?? null;
  } catch {
    lock = null;
  }
  const guard = (e: BeforeUnloadEvent) => { e.preventDefault(); };
  window.addEventListener('beforeunload', guard);
  try {
    return await fn();
  } finally {
    window.removeEventListener('beforeunload', guard);
    await lock?.release().catch(() => undefined);
  }
}

async function storeBackup(b: Backup) {
  await saveBackup(b);
  downloadBackupJson(b);
  S.backups = await listBackups();
}

async function apply() {
  if (!S.vesc || !S.snap || !S.plan) return;
  clearInterval(safetyTimer);
  S.sheet = null;
  S.mode = 'writing';
  S.steps = [];
  render();
  const onStep = (s: Step) => {
    const i = S.steps.findIndex((x) => x.id === s.id);
    if (i >= 0) S.steps[i] = s;
    else S.steps.push(s);
    render();
  };
  const before = S.snap;
  const chosen = selectedFixes();
  const job = S.job;
  S.job = null;
  const report = (res: ApplyResult | null, error: string | null) => {
    if (S.source !== 'ble') return;
    if (job) {
      const info = { kind: job.kind, source: job.source, selected: selectedChanges(job), conversion: job.conversion };
      void reportRefloatWrite(before, info, res, error, S.lifted, reportCtx());
    } else void reportApply(before, chosen, res, error, S.lifted, reportCtx());
  };
  try {
    const res = await withWakeLock(() =>
      applyPlan(S.vesc!, S.snap!, S.plan!, { profileId: S.board, lifted: S.lifted, saveBackup: storeBackup, onStep }),
    );
    S.lastApply = res;
    S.lastRestore = null;
    report(res, null);
    // Carried over and verified: stop offering that backup.
    if (job?.carryFrom && res.ok) dismissCarry(job.carryFrom.backupId);
  } catch (e) {
    const err = e as Error;
    report(null, `${err.name}: ${err.message}`);
    S.mode = 'results';
    toast(err instanceof SafetyError ? 'Stopped before writing: a safety check failed. Nothing was changed.' : `Stopped: ${err.message}`, true);
    render();
    return;
  }
  await afterWrite();
}

async function restore() {
  if (!S.vesc || !S.snap || !S.restoreFrom) return;
  clearInterval(safetyTimer);
  const backup = S.restoreFrom;
  S.sheet = null;
  S.mode = 'writing';
  S.steps = [];
  render();
  const onStep = (s: Step) => {
    const i = S.steps.findIndex((x) => x.id === s.id);
    if (i >= 0) S.steps[i] = s;
    else S.steps.push(s);
    render();
  };
  const before = S.snap;
  try {
    S.lastRestore = await withWakeLock(() =>
      restoreBackup(S.vesc!, S.snap!, backup, { profileId: S.board, lifted: S.lifted, saveBackup: storeBackup, onStep }),
    );
    S.lastApply = null;
    if (S.source === 'ble') void reportRestore(before, backup.id, S.lastRestore, null, reportCtx());
  } catch (e) {
    if (S.source === 'ble') void reportRestore(before, backup.id, null, (e as Error).message, reportCtx());
    S.mode = 'results';
    toast(`Restore stopped: ${(e as Error).message}`, true);
    render();
    return;
  }
  await afterWrite();
}

async function afterWrite() {
  if (S.connected) {
    S.steps.push({ id: 'reread', label: 'Reading the board again', state: 'running' });
    render();
    await readBoard();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  } else {
    S.mode = 'results';
    render();
  }
}

let toastTimer: number | undefined;
function toast(text: string, bad = false) {
  const el = document.getElementById('toast')!;
  el.textContent = text;
  el.className = `toast show${bad ? ' bad' : ''}`;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (el.className = 'toast'), 6000);
}

// ------------------------------------------------------------------ icons

const I = {
  bt: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 7l10 10-5 5V2l5 5L7 17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  ok: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  x: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/></svg>',
  dash: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 12h10" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/></svg>',
  arrow: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h13m-5-5l5 5-5 5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  shield: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3l7 3v6c0 4.5-3 7.6-7 9-4-1.4-7-4.5-7-9V6l7-3z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><path d="M9 12l2 2 4-4" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  phone: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="7" y="2.5" width="10" height="19" rx="2.5" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M11 18.5h2" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>',
  save: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12m0 0l-4.5-4.5M12 15l4.5-4.5M4 17v2.5A1.5 1.5 0 005.5 21h13a1.5 1.5 0 001.5-1.5V17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  book: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5.5A2.5 2.5 0 016.5 3H20v15H6.5A2.5 2.5 0 004 20.5v-15zM4 20.5A2.5 2.5 0 006.5 23H20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg>',
  read: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2.5 12S6 5 12 5s9.5 7 9.5 7-3.5 7-9.5 7-9.5-7-9.5-7z" fill="none" stroke="currentColor" stroke-width="1.8"/><circle cx="12" cy="12" r="3" fill="none" stroke="currentColor" stroke-width="1.8"/></svg>',
  tool: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14.5 6.5a4 4 0 00-5.4 5L3.5 17.1a1.7 1.7 0 002.4 2.4l5.6-5.6a4 4 0 005-5.4l-2.5 2.5-2.4-.6-.6-2.4 2.5-2.5z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg>',
};

// ------------------------------------------------------------------ views

function stepList(steps: Step[]) {
  return `<ol class="steps">${steps
    .map((s) => {
      const icon = s.state === 'done' ? I.ok : s.state === 'failed' ? I.x : s.state === 'skipped' ? I.dash : '<span class="spin"></span>';
      return `<li class="${s.state}"><span class="st">${icon}</span><span>${esc(s.label)}${s.detail ? `<small>${esc(s.detail)}</small>` : ''}</span></li>`;
    })
    .join('')}</ol>`;
}

function viewStart() {
  const bt = S.iosNoBt
    ? `<div class="notice warn ios-note"><p><b>On iPhone, use the free Bluefy browser.</b> Apple blocks Bluetooth in Safari and other iPhone browsers.</p><button class="btn ghost sm" data-act="ios-help">How to open it in Bluefy</button></div>`
    : S.btSupport === 'no-api'
      ? `<p class="notice warn">This browser can't use Bluetooth. Open this page in <b>Chrome on Android</b> or on a computer. On iPhone, no browser supports it yet.</p>`
      : S.btSupport === 'off'
        ? `<p class="notice warn">Bluetooth looks switched off on this device. Turn it on, then connect.</p>`
        : '';
  return `
  <section class="hero">
    <p class="eyebrow">For VESC onewheels</p>
    <h1>Check your board’s settings. <span>Fix them safely.</span></h1>
    <p class="lede">Board Check reads your controller over Bluetooth, compares every setting with tested values and explains anything that’s off in plain words. Nothing on the board changes until you approve it.</p>
    <div class="actions">
      <button class="btn primary lg" data-act="connect" ${S.btSupport === 'no-api' ? 'disabled' : ''}>${I.bt}<span>Connect to my board</span></button>
      <button class="btn ghost lg" data-act="demo">Try a demo board</button>
    </div>
    ${bt}
  </section>

  <section class="card">
    <h2>Before you connect</h2>
    <ol class="prep">
      <li><b>Turn the board on.</b> To apply changes later, lift it so the wheel is off the ground.</li>
      <li><b>Close VESC Tool and Float Hub.</b> Only one app can talk to the board at a time.</li>
      <li><b>Stay close.</b> Keep your phone within a couple of metres of the board.</li>
    </ol>
  </section>

  <section class="trust" aria-label="Why you can trust it">
    <div>${I.phone}<h3>No account needed</h3><p>Nothing to sign up for. To help find and fix problems, the app saves a copy of your board’s settings and the results, without your name or the controller’s serial number. <a href="#sharing">You can turn this off.</a></p></div>
    <div>${I.save}<h3>Backup first</h3><p>All current settings are saved on your phone, and offered as a download, before anything is written.</p></div>
    <div>${I.book}<h3>Every number has a source</h3><p>Each suggestion shows where it comes from: Float Hub, Refloat or the VESC firmware itself.</p></div>
    <div>${I.shield}<h3>Checked twice</h3><p>It only writes when the wheel is still and the board isn’t engaged, then reads every value back.</p></div>
  </section>

  <section class="card row-card">
    <div>
      <h2>No board nearby?</h2>
      <p class="muted">Check settings exported from VESC Tool (.xml). Read-only.</p>
    </div>
    <label class="btn ghost">Choose files<input type="file" accept=".xml,text/xml" multiple hidden data-act="files"></label>
  </section>
  ${viewBackups()}
  ${viewHow()}
  ${viewSharing()}`;
}

function viewSharing() {
  return `
  <section class="card sharing" id="sharing">
    <label class="switch-row">
      <span><b>Help improve Board Check</b><small>When you connect a board, a copy of its settings, the suggestions and whether changes worked is saved for troubleshooting. It never includes your name, where you are or the controller’s serial number; boards are identified by a short Board ID instead. Visits are counted anonymously, without cookies.</small></span>
      <input type="checkbox" data-act="sharing" ${S.sharing ? 'checked' : ''}>
    </label>
  </section>`;
}

function viewHow() {
  return `
  <details class="card how" id="how">
    <summary><h2>How Board Check keeps your board safe</h2></summary>
    <ul class="ticks">
      <li>It only works with firmware it can decode exactly (6.05, 6.06, 7.00, 7.01). Anything else is refused before reading settings.</li>
      <li>Every settings block is checked with the firmware’s own signature, and must re-encode to the identical bytes before a write is allowed.</li>
      <li>Its suggestions only change battery, current, speed-limit and pushback settings, and tunes only change Refloat tune settings. Motor detection, sensor calibration and IMU calibration are never written. Disengage (fault) settings are only ever set back to your own values from a backup of this board, after a Refloat update.</li>
      <li>Before writing it checks again: wheel stopped, no fault, board not engaged, footpad free, and you confirm the board is lifted.</li>
      <li>If the settings changed since the check, it stops and asks you to check again.</li>
      <li>Battery changes are refused if the pack voltage the board reads doesn’t fit the cell count they assume.</li>
      <li>A full backup is saved on your phone first and offered as a download. If saving it fails, nothing is written.</li>
      <li>After writing, it reads the board back and compares every value. Anything the board didn’t accept is reported.</li>
      <li>Restoring only works on the same controller the backup came from.</li>
    </ul>
    <p class="muted small">Suggested values come from the community Float Hub documentation, Refloat’s own recommendations and the VESC firmware source. Board Check is an independent tool and is not affiliated with Floatwheel, Float Hub or the VESC project.</p>
  </details>`;
}

function viewError() {
  return `
  <section class="card error-card">
    <h1>${esc(S.error.title)}</h1>
    <p>${esc(S.error.body)}</p>
    ${S.error.detail ? `<details><summary>Technical detail</summary><pre>${esc(S.error.detail)}</pre></details>` : ''}
    <div class="actions"><button class="btn primary" data-act="home">Back</button></div>
  </section>`;
}

function viewReading() {
  return `
  <section class="card center-card">
    <div class="pulse">${I.bt}</div>
    <h1>Reading your board</h1>
    <p class="muted">This takes a few seconds. Nothing is being changed.</p>
    ${stepList(S.steps)}
  </section>`;
}

function viewWriting() {
  return `
  <section class="card center-card">
    <div class="pulse writing">${I.save}</div>
    <h1>Applying changes</h1>
    <p class="muted"><b>Keep this page open</b> and leave the board on until it finishes.</p>
    ${stepList(S.steps)}
  </section>`;
}

function boardFacts() {
  if (S.snap) {
    const s = S.snap;
    const rf = s.refloat?.info
      ? `Refloat ${s.refloat.info.major}.${s.refloat.info.minor}${s.refloat.info.patch !== undefined ? '.' + s.refloat.info.patch : ''}${s.refloat.info.suffix ? '-' + s.refloat.info.suffix : ''}`
      : s.refloat ? 'Refloat' : 'No Refloat';
    const facts = [
      ['Firmware', s.firmware],
      ['Controller', s.fw.hwName || '—'],
      ['Package', rf],
      ...(s.bridge ? [['Bluetooth', `${s.bridge.hwName || 'VESC Express'} (via CAN)`]] : []),
      ['Battery', `${s.live.vIn.toFixed(1)} V`],
      ['Controller temp', `${s.live.tempFet.toFixed(0)} °C`],
      ['Status', s.refloatRt ? describeRefloatState(s.refloatRt.state) : '—'],
      ...(S.boardId && S.source === 'ble' ? [['Board ID', S.boardId]] : []),
    ];
    return `<dl class="facts">${facts.map(([k, v]) => `<div><dt>${k}</dt><dd>${esc(v)}</dd></div>`).join('')}</dl>`;
  }
  if (S.files) return `<p class="muted small">Files: ${S.files.names.map(esc).join(', ')}</p>`;
  return '';
}

function viewBoardCard() {
  const title = S.source === 'files' ? 'Exported settings' : S.source === 'demo' ? 'Demo board' : esc(S.label);
  const status =
    S.source === 'files'
      ? '<span class="pill">Read-only</span>'
      : S.connected
        ? '<span class="pill ok"><i></i>Connected</span>'
        : '<span class="pill bad"><i></i>Disconnected</span>';
  const opts = boardOptions();
  const warnings = [
    S.snap?.refloatError && S.snap.refloat == null ? `Refloat settings: ${S.snap.refloatError}` : '',
    S.snap?.refloat && !S.snap.refloat.variant ? 'This Refloat version is not one Board Check knows, so Refloat settings are read-only.' : '',
    S.files?.refloat && !S.files.variant ? 'This Refloat version is not one Board Check knows, so Refloat checks are limited.' : '',
    ...refloatVersionWarnings(boardRefloat()?.version ?? null),
  ].filter(Boolean);
  return `
  <section class="card board">
    <div class="board-head">
      <div><p class="eyebrow">${status}</p><h1>${title}</h1></div>
      <div class="head-actions">
        ${S.source !== 'files' && S.connected ? `<button class="btn ghost sm" data-act="reread">Check again</button>` : ''}
        ${S.source === 'ble' && !S.connected ? `<button class="btn primary sm" data-act="connect">Reconnect</button>` : ''}
        <button class="btn ghost sm" data-act="disconnect">${S.source === 'files' ? 'Close' : 'Disconnect'}</button>
      </div>
    </div>
    ${boardFacts()}
    <label class="field">
      <span>Board model</span>
      <select data-act="board">${opts}</select>
      <small>${esc(S.boardReason)} Suggestions are based on this model.</small>
    </label>
    ${viewParts()}
    ${warnings.map((w) => `<p class="notice warn">${esc(w)}</p>`).join('')}
    ${S.source === 'demo' ? viewDemoControls() : ''}
  </section>`;
}

const GROUPS = ['Floatwheel', 'Onewheel conversion kits', 'Other controllers'] as const;
const groupOf = (name: string) => (/^Floatwheel/i.test(name) ? GROUPS[0] : /kit$/i.test(name) ? GROUPS[1] : GROUPS[2]);

function boardOptions() {
  const ids = Object.keys(BOARD_LABELS) as BoardId[];
  return GROUPS.map((g) => {
    const opts = ids
      .filter((id) => groupOf(BOARD_PRESETS[id]!.board.name) === g)
      .map((id) => `<option value="${esc(id)}" ${id === S.board ? 'selected' : ''}>${esc(BOARD_LABELS[id]!)}</option>`)
      .join('');
    return `<optgroup label="${g}">${opts}</optgroup>`;
  }).join('');
}

/** Motor, battery and tire: the board's defaults, which the rider can change. */
function viewParts() {
  const base = BOARD_PRESETS[S.board]!;
  const now = profile();
  const changed = !!(S.parts.motor || S.parts.battery);
  const tire = S.tireMm ? `${toInches(S.tireMm)}″ tire` : 'tire size not set';
  const motorOpts = ['', ...MOTOR_NAMES].map((m) => `<option value="${esc(m)}" ${(S.parts.motor ?? '') === m ? 'selected' : ''}>${m ? esc(m) : `Standard: ${esc(base.board.motorName)}`}</option>`).join('');
  const packText = `${base.pack.cells}s${base.pack.parallel}p ${base.pack.cellName}`;
  const named = base.pack.batteryName && !/^\d+s\d+p/i.test(base.pack.batteryName);
  const batOpts = [{ name: '', label: `Standard: ${named ? `${base.pack.batteryName} (${packText})` : packText}` }, ...BATTERY_CHOICES]
    .map((b) => `<option value="${esc(b.name)}" ${(typeof S.parts.battery === 'string' ? S.parts.battery : '') === b.name ? 'selected' : ''}>${esc(b.label)}</option>`).join('');
  return `
  <details class="parts" ${changed ? 'open' : ''}>
    <summary>
      <span>${esc(now.board.motorName)} motor · ${now.pack.cells}s${now.pack.parallel}p ${esc(now.pack.cellName)} · ${tire}</span>
      <b>${changed ? 'Changed' : 'Different parts?'}</b>
    </summary>
    <p class="muted small">Only change these if your board has upgraded parts. The checks use them for current limits and battery cutoffs.</p>
    <label class="field"><span>Motor</span><select data-act="part-motor">${motorOpts}</select></label>
    <label class="field"><span>Battery</span><select data-act="part-battery">${batOpts}</select></label>
    <div class="field tire-row"><span>Tire</span><p>${S.tireMm ? `${toInches(S.tireMm)}″ (${Math.round(S.tireMm)} mm)` : 'Not set, so the wheel size setting isn’t checked.'}<button class="btn ghost xs" data-act="tire">${S.tireMm ? 'Change' : 'Set tire size'}</button></p></div>
  </details>`;
}

function viewDemoControls() {
  const d = S.demo;
  if (!d) return '';
  return `
  <div class="demo">
    <p><b>Demo controls.</b> Try the safety checks: these block writing.</p>
    <label class="switch"><input type="checkbox" data-act="demo-spin" ${d.live.erpm ? 'checked' : ''}><span>Wheel spinning</span></label>
    <label class="switch"><input type="checkbox" data-act="demo-pad" ${d.footpad ? 'checked' : ''}><span>Foot on the pad</span></label>
  </div>`;
}

/** Priority, in words a rider understands. */
const PRIORITY = {
  error: { tag: '<span class="tag bad">Safety</span>', rank: 0 },
  warn: { tag: '<span class="tag warn">Recommended</span>', rank: 1 },
  info: { tag: '<span class="tag">Minor</span>', rank: 2 },
} as const;

function sevTag(f: Finding) {
  if (f.rule.kind === 'regenHeadroom') return '<span class="tag warn">Warning</span>';
  return PRIORITY[f.rule.severity].tag;
}

function sourceLine(f: Finding) {
  const s = SOURCE_LINKS[f.rule.source] ?? { label: f.rule.source };
  const src = s.url ? `<a href="${s.url}" target="_blank" rel="noopener noreferrer">${esc(s.label)}</a>` : esc(s.label);
  return `<p class="meta">Source: ${src}</p>`;
}

/** Where the setting is in VESC Tool, on a computer and in the phone app. */
function whereBlock(f: Finding, lead: string) {
  if (f.rule.kind === 'regenHeadroom' || f.rule.kind === 'chain' || f.rule.kind === 'refloatUnits') return '';
  const target = f.rule.target as 'mcconf' | 'appconf' | 'refloat';
  const field = f.rule.kind === 'anyNonZero' || f.rule.kind === 'hallTable' ? `${f.rule.field}__0` : f.rule.field;
  const loc = locateSetting(target, field, {
    mcconf: S.snap?.mcconf.defs,
    appconf: S.snap?.appconf?.defs,
    refloat: S.snap?.refloat?.defs,
    variant: S.snap?.refloat?.variant ?? S.files?.variant,
  });
  if (!loc) return '';
  return `<div class="where"><p class="where-lead">${lead}</p>
    <p><span>VESC Tool on a computer</span>${esc(loc.desktop)}</p>
    <p><span>VESC Tool app on a phone</span>${esc(loc.phone)}</p></div>`;
}

function procedureBlock(f: Finding, lead = 'What to do:') {
  const id = f.rule.procedure;
  if (!id) return '';
  const p = PROCEDURES[id];
  return `<div class="todo">${I.tool}<div><p><b>${lead}</b> ${esc(f.rule.setup ?? '')}</p>
    <p class="small"><span class="muted">Computer:</span> ${esc(p.desktop)}<br><span class="muted">Phone:</span> ${esc(p.phone)}</p></div></div>`;
}

function details(f: Finding, extra = '') {
  return `<details class="more"><summary>Why, and the source</summary><p>${esc(f.rule.rationale)}</p>${extra}${sourceLine(f)}</details>`;
}

function fixCard(f: Finding) {
  const fix = f.fix!;
  const k = key(fix);
  const canSelect = S.source !== 'files';
  const checked = S.selected.has(k);
  return `
  <article class="item sev-${f.rule.severity} ${checked ? 'is-on' : ''}">
    ${canSelect ? `<label class="check" aria-label="Change ${esc(f.rule.title)}"><input type="checkbox" data-act="toggle" data-key="${esc(k)}" ${checked ? 'checked' : ''}><span></span></label>` : ''}
    <div class="body">
      <div class="title-row"><h3>${esc(f.rule.title)}</h3>${sevTag(f)}</div>
      <div class="change"><span class="from"><small>Now</small> ${esc(fmtCurrent(f))}</span>${I.arrow}<span class="to"><small>Change to</small> ${esc(fmtExpected(f))}</span></div>
      <p>${esc(f.rule.plain)}</p>
      ${details(f, whereBlock(f, 'To change it yourself instead:'))}
    </div>
  </article>`;
}

/** Something Board Check does not write: what is wrong, and where to fix it in VESC Tool. */
function manualCard(f: Finding) {
  const exp = fmtExpected(f);
  const current =
    f.rule.kind === 'chain'
      ? `<p class="chain">${(f.chain ?? []).filter((c) => !c.skipped).map((c) => `<span>${esc(c.label)} <b>${esc(Number(c.value!.toPrecision(4)))} V</b></span>`).join('')}</p>`
      : f.current !== undefined
        ? `<div class="change"><span class="from"><small>Now</small> ${esc(fmtCurrent(f))}</span>${exp ? `<span class="muted">·</span><span class="expect"><small>Expected</small> ${esc(exp)}</span>` : ''}</div>`
        : `<p class="muted small">${esc(f.message)}</p>`;
  const fixHow =
    f.status === 'needs-device'
      ? `<p class="muted small">Connect to your board to check this: it depends on the controller's hardware.</p>`
      : f.rule.procedure
        ? procedureBlock(f)
        : f.rule.kind === 'chain'
          ? `<p class="small">${esc(f.message)}</p>`
          : whereBlock(f, 'Board Check doesn’t change this setting. To change it, go to:');
  const tag = f.status === 'caution' ? '<span class="tag">Slightly off</span>' : f.status === 'needs-device' ? '<span class="tag">Needs the board</span>' : sevTag(f);
  return `
  <article class="item manual sev-${f.status === 'caution' ? 'info' : f.rule.severity}">
    <div class="body">
      <div class="title-row"><h3>${esc(f.rule.title)}</h3>${tag}</div>
      ${current}
      <p>${esc(f.rule.plain)}</p>
      ${fixHow}
      ${details(f)}
    </div>
  </article>`;
}

function infoCard(f: Finding) {
  const exp = fmtExpected(f);
  return `
  <article class="item info">
    <div class="body">
      <div class="title-row"><h3>${esc(f.rule.title)}</h3>${f.status === 'caution' ? '<span class="tag">Slightly off</span>' : ''}</div>
      ${f.current !== undefined ? `<div class="change"><span class="from"><small>Now</small> ${esc(fmtCurrent(f))}</span>${exp ? `<span class="muted">·</span><span class="expect"><small>${f.rule.kind === 'range' && f.min !== f.max ? 'Expected range' : f.rule.source === 'floathub' ? 'Float Hub setup' : f.rule.source === 'observation' || f.rule.source === 'refloat' ? 'Refloat default' : 'Expected'}</small> ${esc(exp)}</span>` : ''}</div>` : ''}
      <p>${esc(f.rule.plain)}</p>
      ${f.status === 'caution' ? `<p class="small">Just outside the expected range, but within the source's caution margin. No action needed unless the board behaves oddly.</p>` : ''}
      ${details(f, f.rule.procedure ? procedureBlock(f, 'If you want to redo it:') : whereBlock(f, 'If you want to change it:'))}
    </div>
  </article>`;
}

function group(title: string, sub: string, body: string, id = '') {
  return `<section class="group" ${id ? `id="${id}"` : ''}><div class="group-head"><h2>${title}</h2>${sub ? `<p class="muted">${sub}</p>` : ''}</div>${body}</section>`;
}

function viewApplyResult() {
  const r = S.lastApply;
  const rr = S.lastRestore;
  if (!r && !rr) return '';
  if (rr) {
    return `<section class="card result ${rr.ok ? 'good' : 'bad'}">
      <h2>${rr.ok ? 'Backup restored and verified' : 'Restore finished with problems'}</h2>
      <p>${rr.ok ? 'The board now has exactly the settings from the backup.' : esc(rr.error ?? `These settings differ: ${rr.mismatches.join(', ')}`)}</p>
    </section>`;
  }
  const okCount = r!.fields.filter((f) => f.ok).length;
  const rows = r!.fields
    .map((f) => {
      const fi = S.audit?.findings.find((x) => x.rule.field === f.field && x.rule.target === f.target);
      const value = !fi && f.target === 'refloat' ? fmtRefloat(S.snap?.refloat?.defs, f.field, f.expected) : fmt(fi?.rule, f.expected);
      return `<li class="${f.ok ? 'ok' : 'bad'}"><span class="st">${f.ok ? I.ok : I.x}</span><span><b>${esc(f.label)}</b> ${esc(value)}${f.ok ? ' · saved and verified' : `<small>${esc(f.note ?? '')}</small>`}</span></li>`;
    })
    .join('');
  const unexpected = r!.unexpected.length
    ? `<p class="notice warn">The board also changed: ${r!.unexpected.map((u) => `${esc(vescLabel(u.target ?? 'mcconf', u.field))} ${esc(u.before)} → ${esc(u.after)}`).join(', ')}. This is the firmware applying its own limits.</p>`
    : '';
  return `
  <section class="card result ${r!.ok ? 'good' : 'bad'}">
    <h2>${r!.ok ? `All ${okCount} changes saved and verified` : r!.error ? 'Writing stopped' : `${okCount} of ${r!.fields.length} changes verified`}</h2>
    ${r!.error ? `<p class="notice bad">${esc(r!.error)}</p>` : ''}
    <ul class="steps">${rows}</ul>
    ${unexpected}
    <div class="actions">
      <button class="btn ghost sm" data-act="dl-backup" data-id="${esc(r!.backup.id)}">Download the backup again</button>
      ${S.connected ? `<button class="btn ghost sm" data-act="restore" data-id="${esc(r!.backup.id)}">Undo: restore previous settings</button>` : ''}
    </div>
  </section>`;
}

// ------------------------------------------------------------------ views: Refloat tunes

const refloatLabel = (defs: ConfigDefs | undefined, f: string) => defs?.params[f]?.longName ?? f;

/** Proposed Refloat changes, each with a tick box (when the board can be written). */
function jobRows(job: RefloatJob, defs: ConfigDefs | undefined, changes = job.changes) {
  const canSelect = refloatWritable();
  return changes
    .map((c) => {
      const on = job.selected.has(c.field);
      const fault = c.field.startsWith('fault_') ? ' <span class="tag warn">Disengage setting</span>' : '';
      return `<li class="${on ? '' : 'off'}">
        ${canSelect ? `<label class="check" aria-label="Change ${esc(c.label)}"><input type="checkbox" data-act="job-toggle" data-job="${job.key}" data-field="${esc(c.field)}" ${on ? 'checked' : ''}><span></span></label>` : ''}
        <div><b>${esc(c.label)}</b>${fault}<span class="ft">${esc(fmtRefloat(defs, c.field, c.from))} → <b>${esc(fmtRefloat(defs, c.field, c.to))}</b></span><small>${esc(c.why)}</small></div>
      </li>`;
    })
    .join('');
}

/** Long lists (a carry-over can be 70+ settings) show the first few; the rest fold away. */
function jobList(job: RefloatJob, defs: ConfigDefs | undefined) {
  const SHOW = 6;
  if (job.changes.length <= SHOW + 2) return `<ul class="review">${jobRows(job, defs)}</ul>`;
  const rest = job.changes.slice(SHOW);
  return `<ul class="review">${jobRows(job, defs, job.changes.slice(0, SHOW))}</ul>
    <details class="more" ${S.expanded.has(job.key) ? 'open' : ''}><summary>Show ${rest.length} more</summary><ul class="review">${jobRows(job, defs, rest)}</ul></details>`;
}

function skippedList(items: Skipped[], defs: ConfigDefs | undefined, title: string) {
  if (!items.length) return '';
  return `<details class="more"><summary>${items.length} ${esc(title)}</summary><ul class="skipped">${items
    .map((d) => `<li><b>${esc(refloatLabel(defs, d.field))}</b> ${esc(fmtRefloat(defs, d.field, d.value))}<small>${esc(d.reason)}</small></li>`)
    .join('')}</ul></details>`;
}

/** Refloat 1.3's torque conversion for older settings, offered like Refloat offers it. */
function conversionSwitch(conv: TunePlan['conversion'], on: boolean, act: string) {
  if (!conv.available) return '';
  return `<label class="switch-row conv"><span><b>Keep the old feel on Refloat 1.3</b><small>Refloat 1.3 scales balance strength by the motor. This converts ${conv.changes.length} settings for your motor (×${conv.ratio.toFixed(3)}), the same conversion Refloat itself offers.</small></span><input type="checkbox" data-act="${act}" ${on ? 'checked' : ''}></label>`;
}

const applyButton = (key: JobKey, job: RefloatJob) => {
  const n = job.selected.size;
  const can = refloatWritable() && S.connected && n > 0;
  return `<button class="btn primary" data-act="job-review" data-job="${key}" ${can ? '' : 'disabled'}>Review and apply ${n} ${n === 1 ? 'change' : 'changes'}</button>`;
};

function viewCarry() {
  const c = S.carry;
  if (!c) return '';
  const defs = S.snap?.refloat?.defs;
  const p = c.plan;
  return `
  <section class="card carry" id="carry">
    <p class="eyebrow">After a Refloat update</p>
    <h2>Bring your settings over</h2>
    <p>This board now runs Refloat ${esc(versionText(p.to))}. Your backup from <b>${esc(relTime(c.backup.createdAt))}</b> has your Refloat ${esc(versionText(p.from))} settings. A Refloat update starts from its defaults, so ${p.changes.length} of your settings are different now.</p>
    ${p.warnings.map((w) => `<p class="notice warn">${esc(w)}</p>`).join('')}
    ${conversionSwitch(p.conversion, c.convert, 'carry-convert')}
    ${jobList(c.job, defs)}
    ${skippedList(p.dropped, defs, 'not carried over')}
    ${p.added.length ? `<details class="more"><summary>${p.added.length} new in this version</summary><p class="small muted">These keep Refloat’s defaults: ${p.added.map((f) => esc(refloatLabel(defs, f))).join(', ')}.</p></details>` : ''}
    <div class="actions">${applyButton('carry', c.job)}<button class="btn ghost" data-act="carry-dismiss">Not needed</button></div>
  </section>`;
}

function tuneCard(defs: ConfigDefs) {
  const t = S.tune;
  const head = `<div class="tune-head"><div><h3>Tunes</h3><p class="muted small">Open a Refloat tune (.json) from another rider or from Refloat, or a Refloat settings export from VESC Tool (.xml).</p></div>
    <div class="head-actions"><label class="btn ghost sm">Open a tune<input type="file" accept=".json,.xml,application/json,text/xml" hidden data-act="tune-file"></label><button class="btn ghost sm" data-act="tune-export">Save my tune</button></div></div>`;
  if (!t) return `<article class="card tune">${head}</article>`;
  const p = t.plan;
  const ver =
    t.parsed.versionSource === 'file'
      ? `made with Refloat ${versionText(t.parsed.version)}`
      : t.parsed.versionSource === 'fields'
        ? `looks like Refloat ${versionText(t.parsed.version)} (from its settings)`
        : 'Refloat version unknown';
  return `<article class="card tune">${head}
    <div class="tune-loaded">
      <p class="tune-name"><b>${esc(t.parsed.name)}</b> <span class="muted small">${esc(ver)}</span></p>
      ${p.warnings.map((w) => `<p class="notice warn">${esc(w)}</p>`).join('')}
      ${conversionSwitch(p.conversion, t.convert, 'tune-convert')}
      ${p.changes.length ? jobList(t.job, defs) : `<div class="empty">${I.ok}<p>Your board already has every setting in this tune.</p></div>`}
      ${p.same ? `<p class="muted small">${p.same} other ${p.same === 1 ? 'setting already matches' : 'settings already match'}.</p>` : ''}
      ${skippedList(p.skipped, defs, 'not applied')}
      <div class="actions">${p.changes.length ? applyButton('tune', t.job) : ''}<button class="btn ghost" data-act="tune-clear">Close tune</button></div>
    </div>
  </article>`;
}

function symptomCard(defs: ConfigDefs) {
  const s = S.symptom;
  const opts = `<option value="">Pick what you notice…</option>${SYMPTOMS.map((x) => `<option value="${esc(x.id)}" ${s?.report.symptom.id === x.id ? 'selected' : ''}>${esc(x.title)}</option>`).join('')}`;
  let body = '';
  if (s) {
    const r = s.report;
    const rows = r.rows
      .map((row) => {
        const label = row.target === 'refloat' ? refloatLabel(defs, row.field) : vescLabel(row.target, row.field);
        const otherDefs = row.target === 'mcconf' ? S.snap?.mcconf.defs : S.snap?.appconf?.defs;
        const now =
          row.current === undefined ? 'not on this board' : row.target === 'refloat' ? fmtRefloat(defs, row.field, row.current) : describeValue(otherDefs?.params[row.field], row.current);
        const tag = row.flagged === true ? ' <span class="tag warn">Worth a look</span>' : row.flagged === false ? ' <span class="tag">Looks fine</span>' : '';
        return `<li><div><b>${esc(label)}</b>${tag}<span class="ft">Now: <b>${esc(now)}</b></span><small>${esc(row.advice)}</small></div></li>`;
      })
      .join('');
    body = `<p>${esc(r.symptom.plain)}</p>
      <ul class="review">${rows}</ul>
      ${r.changes.length ? `<h4>Suggested change</h4><ul class="review">${jobRows(s.job, defs)}</ul>` : ''}
      ${r.symptom.tips.length ? `<h4>Also check</h4><ul class="ticks">${r.symptom.tips.map((t) => `<li>${esc(t)}</li>`).join('')}</ul>` : ''}
      <p class="meta">Source: ${esc(r.symptom.source)}</p>
      ${r.changes.length ? `<div class="actions">${applyButton('symptom', s.job)}</div>` : ''}`;
  }
  return `<article class="card tune"><h3>Something feels off?</h3>
    <label class="field"><span>What do you notice?</span><select data-act="symptom">${opts}</select></label>${body}</article>`;
}

function viewTunes() {
  const r = S.snap?.refloat;
  if (!r || S.source === 'files') return '';
  const ro = r.variant ? '' : '<p class="notice warn">Board Check doesn’t know this Refloat version, so it can’t write tunes to it. You can still save your current tune.</p>';
  return group(
    'Refloat tune',
    'Load a tune, save yours, or get help when the board feels off. Changes here are tune settings only, never disengage (fault) settings, and go through the same safety checks and backup.',
    `${ro}${tuneCard(r.defs)}${symptomCard(r.defs)}`,
    'tune',
  );
}

function viewResults() {
  const a = S.audit!;
  const on = a.findings.filter((f) => f.enabled);
  const byPriority = (x: Finding, y: Finding) => PRIORITY[x.rule.severity].rank - PRIORITY[y.rule.severity].rank;
  const problem = (f: Finding) => ['fail', 'caution', 'conflict', 'needs-device'].includes(f.status);
  // 1. Board Check can write these. 2. Board Check never writes these: the rider fixes them in VESC Tool.
  // 3. Different from the documented setup, but not a problem.
  const fixes = on.filter((f) => f.fix).sort(byPriority);
  // A "caution" is within the source's own margin (Float Hub's yellow warning): information, not a to-do.
  const advisories = on.filter((f) => f.rule.kind === 'regenHeadroom' && problem(f));
  const manual = on.filter((f) => !advisories.includes(f) && !f.fix && problem(f) && f.status !== 'caution' && f.rule.severity !== 'info').sort(byPriority);
  const info = on.filter((f) => !f.fix && !manual.includes(f) && !advisories.includes(f) && (problem(f) || f.status === 'note'));
  const good = on.filter((f) => f.status === 'ok' && f.rule.kind !== 'chain');
  const nSel = selectedFixes().length;
  const files = S.source === 'files';

  const tile = (href: string, n: number, one: string, many: string, cls: string) =>
    `<a href="${href}" class="tile ${cls}"><b>${n}</b><span>${n === 1 ? one : many}</span></a>`;
  const summary = `
  <section class="summary">
    ${tile('#fix', fixes.length, 'to change', 'to change', fixes.length ? 'warn' : 'good')}
    ${tile('#manual', manual.length, 'to do in VESC Tool', 'to do in VESC Tool', manual.length ? 'warn' : 'good')}
    ${tile('#good', good.length, 'looks good', 'look good', 'good')}
  </section>
  <p class="legend"><span class="lg"><span class="tag bad">Safety</span> protects you or the hardware</span><span class="lg"><span class="tag warn">Recommended</span> the documented value for this board</span><span class="lg"><span class="tag">Minor</span> small difference</span></p>`;

  const fixBody = fixes.length
    ? fixes.map(fixCard).join('')
    : `<div class="empty">${I.ok}<p>Nothing to change. These settings match the documented values for this board.</p></div>`;

  const within = good.filter((f) => f.choice);
  const goodList = `<details class="card plain-list"><summary><h2>Looks good</h2><span class="muted">${good.length} checks passed</span></summary>
    ${within.length ? '<p class="muted small"><b>Within range</b> means the value differs from the documented one but is inside the range that is accepted, so it is left as it is.</p>' : ''}
    <ul>${good
    .map((f) => `<li>${I.ok}<span>${esc(f.rule.title)}${f.choice ? ` <span class="tag">Within range</span><small>Accepted: ${esc(fmtExpected(f))}</small>` : ''}</span><b>${esc(f.compared || f.current !== undefined ? fmtCurrent(f) : '')}</b></li>`)
    .join('')}</ul></details>`;

  const uniqueName = (b: (typeof a.boardUnique)[number]) =>
    locateSetting(b.group.target as 'mcconf' | 'appconf' | 'refloat', b.field, { mcconf: S.snap?.mcconf.defs, appconf: S.snap?.appconf?.defs, refloat: S.snap?.refloat?.defs, variant: S.snap?.refloat?.variant ?? S.files?.variant })?.label ?? b.field;
  const unique = a.boardUnique.length
    ? `<details class="card plain-list"><summary><h2>Measured on this board</h2><span class="muted">Never copy these</span></summary>
        <p class="muted">These values were measured on this exact board. Never copy them from someone else’s file. If one looks wrong, redo the setup step shown.</p>
        ${[...new Set(a.boardUnique.map((b) => b.group))]
          .map((g) => {
            const p = g.procedure ? PROCEDURES[g.procedure] : null;
            return `<div class="uniq"><h3>${esc(g.label)}</h3><p class="small muted">${esc(g.setup)}${p ? `<br>Computer: ${esc(p.desktop)}<br>Phone: ${esc(p.phone)}` : ''}</p><p class="mono small">${a.boardUnique.filter((b) => b.group === g).map((b) => `${esc(uniqueName(b))} = ${esc(b.value)}`).join('<br>')}</p></div>`;
          })
          .join('')}
      </details>`
    : '';

  return `
  ${viewApplyResult()}
  ${viewBoardCard()}
  ${viewCarry()}
  ${summary}
  ${advisories.map(manualCard).join('')}
  ${group('Changes Board Check can make', files ? 'Connect to your board to apply these. Opened from files, nothing can be written.' : 'Ticked changes are written to the board when you press <b>Review and apply</b>. Untick any you want to leave as they are.', fixBody, 'fix')}
  ${manual.length ? group('To do in VESC Tool', 'Board Check never writes these. Each one says what to do and where to find it.', manual.map(manualCard).join(''), 'manual') : '<span id="manual"></span>'}
  ${info.length ? group('For your information', 'Different from the documented setup, but not a problem. Board Check doesn’t change these.', info.map(infoCard).join('')) : ''}
  ${viewTunes()}
  <div id="good">${goodList}</div>
  ${unique}
  ${files ? '' : viewBackups()}
  ${viewHow()}
  ${
    files
      ? ''
      : `<div class="sticky"><div class="sticky-in"><span><b>${nSel}</b> ${nSel === 1 ? 'change' : 'changes'} ticked</span><button class="btn primary" data-act="review" ${nSel && S.connected ? '' : 'disabled'}>Review and apply</button></div></div>`
  }`;
}


function viewBackups() {
  if (!S.backups.length) return '';
  const sameBoard = (b: Backup) => S.snap && S.connected && b.board.uuid === S.snap.fw.uuid;
  return `
  <details class="card plain-list backups"><summary><h2>Your backups</h2><span class="muted">${S.backups.length} saved on this phone</span></summary>
    <ul>${S.backups
      .map(
        (b) => `<li class="bk">
        <div><b>${esc(relTime(b.createdAt))}</b><small>${esc(BOARD_LABELS[b.board.profileId as BoardId] ?? b.board.profileId)} · firmware ${esc(b.board.firmware)} · ${b.reason === 'before-write' ? 'before changes' : b.reason === 'before-restore' ? 'before a restore' : 'manual'}</small></div>
        <div class="bk-actions">
          <button class="btn ghost xs" data-act="dl-backup" data-id="${esc(b.id)}">Backup file</button>
          <button class="btn ghost xs" data-act="dl-xml" data-id="${esc(b.id)}" data-kind="mcconf">Motor XML</button>
          ${b.refloat ? `<button class="btn ghost xs" data-act="dl-xml" data-id="${esc(b.id)}" data-kind="refloat">Refloat XML</button>` : ''}
          ${sameBoard(b) ? `<button class="btn ghost xs" data-act="restore" data-id="${esc(b.id)}">Restore</button>` : ''}
          <button class="btn ghost xs danger" data-act="del-backup" data-id="${esc(b.id)}">Delete</button>
        </div></li>`,
      )
      .join('')}</ul>
    <p class="muted small">The XML files open in VESC Tool. Restore only works on the controller the backup came from.</p>
  </details>`;
}

function safetyListHtml() {
  const live = S.safety.filter((s) => s.id !== 'lifted');
  if (!live.length) return '<li class="running"><span class="st"><span class="spin"></span></span><span>Checking the board…</span></li>';
  return live
    .map((s) => `<li class="${s.ok ? 'ok' : 'bad'}"><span class="st">${s.ok ? I.ok : I.x}</span><span><b>${esc(s.label)}</b><small>${esc(s.detail)}</small></span></li>`)
    .join('');
}

function sheetActionHtml() {
  const safetyOk = S.safety.length > 0 && S.safety.every((s) => s.ok);
  if (S.sheet === 'review') {
    const count = S.plan?.changes.length ?? 0;
    if (!count) return '';
    return `<button class="btn primary lg" data-act="apply" ${safetyOk ? '' : 'disabled'}>Write ${count} ${count === 1 ? 'change' : 'changes'}</button>`;
  }
  return `<button class="btn primary lg" data-act="do-restore" ${safetyOk ? '' : 'disabled'}>Restore backup</button>`;
}

function sheetHint() {
  const bad = S.safety.filter((s) => !s.ok && s.id !== 'lifted');
  if (bad.length) return `Writing is blocked until every check is green.`;
  if (!S.lifted) return 'Tick the box above to confirm the board is lifted.';
  return '';
}

/** VESC Tool's own name for a setting, e.g. "Battery Current Max". */
function vescLabel(target: string, field: string): string {
  return (
    locateSetting(target as 'mcconf' | 'appconf' | 'refloat', field, {
      mcconf: S.snap?.mcconf.defs,
      appconf: S.snap?.appconf?.defs,
      refloat: S.snap?.refloat?.defs,
      variant: S.snap?.refloat?.variant ?? S.files?.variant,
    })?.label ?? field
  );
}

function reviewRows() {
  // Every candidate fix, ticked or not, so changes can be (de)selected right here.
  const rows = allFixes().filter((f) => S.selected.has(key(f)) || S.audit!.fixes.includes(f));
  return rows
    .map((fx) => {
      const f = findingFor(fx)!;
      const on = S.selected.has(key(fx));
      const planned = S.plan?.changes.find((c) => c.field === fx.field && c.target === fx.target);
      const src = SOURCE_LINKS[f.rule.source]?.label ?? f.rule.source;
      const fromTo = f.compared
        ? `${esc(fmtCurrent(f))} → <b>${esc(fmtExpected(f).replace(/ \(.*–.*\)$/, ''))}</b>`
        : `${esc(fmt(f.rule, fx.from))} → <b>${esc(fmt(f.rule, planned?.to ?? fx.to))}</b>`;
      return `<li class="${on ? '' : 'off'}">
        <label class="check"><input type="checkbox" data-act="toggle" data-key="${esc(key(fx))}" ${on ? 'checked' : ''}><span></span></label>
        <div><b>${esc(f.rule.title)}</b><span class="ft">${fromTo}</span><small>${esc(f.rule.plain)}</small><small class="meta">In VESC Tool: ${esc(vescLabel(fx.target, fx.field))} · Source: ${esc(src)}</small></div>
      </li>`;
    })
    .join('');
}

function viewTireSheet() {
  const d = S.tireDraft;
  const ok = validInches(d);
  const custom = !TIRE_CHOICES.includes(d);
  return `
  <div class="scrim" data-act="close-sheet"></div>
  <div class="sheet" role="dialog" aria-modal="true" aria-labelledby="sheet-title" data-kind="tire">
    <header><h2 id="sheet-title">What size is your tire?</h2><button class="icon-btn" data-act="close-sheet" aria-label="Close">${I.x}</button></header>
    <div class="sheet-body">
      <p class="small">VESC Tool uses the tire size to work out speed and distance. Board Check only suggests a change if your settings don’t match your tire.</p>
      <div class="chips" role="radiogroup" aria-label="Tire diameter in inches">
        ${TIRE_CHOICES.map((n) => `<button type="button" class="chip ${n === d ? 'on' : ''}" role="radio" aria-checked="${n === d}" data-act="tire-pick" data-in="${n}">${n}″</button>`).join('')}
        <label class="chip other ${custom ? 'on' : ''}"><span>Other</span><input type="number" inputmode="decimal" min="6" max="16" step="0.1" data-act="tire-other" value="${custom && ok ? d : ''}" aria-label="Other size, inches"><span>″</span></label>
      </div>
      <p class="muted small">It’s usually the first number on the side of the tire: <b>10</b>×6-5 is a 10-inch tire.</p>
      <ul class="tire-ex">${TIRE_EXAMPLES.map(([size, what]) => `<li><b>${size}</b><span>${what}</span></li>`).join('')}</ul>
    </div>
    <footer><button class="btn primary lg" data-act="tire-save" ${ok ? '' : 'disabled'}>${ok ? `Use ${d}″ (${Math.round(toMm(d))} mm)` : 'Pick a size'}</button><button class="btn ghost" data-act="close-sheet">${S.tireMm === undefined ? 'Skip' : 'Cancel'}</button></footer>
  </div>`;
}

function viewSheet() {
  if (!S.sheet) return '';
  if (S.sheet === 'tire') return viewTireSheet();
  if (S.sheet === 'ios') return viewIosSheet();
  if (S.sheet === 'reports') return viewReportsSheet();
  const safety = `
    <section class="safety">
      <h3>Safety checks <small>${S.connected ? 'updating live' : 'board disconnected'}</small></h3>
      <ul id="safety-list">${safetyListHtml()}</ul>
      <label class="confirm"><input type="checkbox" data-act="lifted" ${S.lifted ? 'checked' : ''}><span>The board is lifted and the wheel can’t touch anything.</span></label>
    </section>`;
  let body = '';
  if (S.sheet === 'review') {
    const err = S.planError ? `<p class="notice bad">${esc(S.planError)}</p>` : '';
    if (S.job) {
      const faults = selectedChanges(S.job).some((c) => c.field.startsWith('fault_'))
        ? '<p class="notice warn">This includes disengage (fault) settings. They are your own values from the backup, as Refloat’s own restore would write them.</p>'
        : '';
      body = `${err}<p class="muted small"><b>${esc(S.job.title)}</b>. Untick anything you want to keep as it is.</p><ul class="review">${jobRows(S.job, S.snap?.refloat?.defs)}</ul>${faults}`;
    } else {
      body = err || `<p class="muted small">Untick anything you want to keep as it is.</p><ul class="review">${reviewRows()}</ul>`;
    }
  } else if (S.restoreFrom) {
    body = `<p>Write the settings saved on <b>${esc(relTime(S.restoreFrom.createdAt))}</b> back to this board. Everything returns to how it was then. The current settings are backed up first.</p>`;
  }
  return `
  <div class="scrim" data-act="close-sheet"></div>
  <div class="sheet" role="dialog" aria-modal="true" aria-labelledby="sheet-title" data-kind="${S.sheet}">
    <header><h2 id="sheet-title">${S.sheet === 'review' ? 'Review changes' : 'Restore a backup'}</h2><button class="icon-btn" data-act="close-sheet" aria-label="Close">${I.x}</button></header>
    <div class="sheet-body">
      ${body}
      ${safety}
      <p class="note">${I.save}<span>Before writing, a full backup is saved on this phone and downloaded as a file. If that fails, nothing is written.</span></p>
    </div>
    <footer><p class="hint" id="sheet-hint">${esc(sheetHint())}</p><div id="sheet-action">${sheetActionHtml()}</div><button class="btn ghost" data-act="close-sheet">Cancel</button></footer>
  </div>`;
}

/** Full render when the sheet opens or its content changes; live updates only patch the safety list. */
function renderSheet(full = false) {
  const host = document.getElementById('sheet-host')!;
  const existing = host.querySelector<HTMLElement>('.sheet');
  document.body.classList.toggle('locked', !!S.sheet);
  if (!S.sheet) {
    host.innerHTML = '';
    return;
  }
  if (existing && existing.dataset.kind === S.sheet && !full && S.sheet !== 'tire' && S.sheet !== 'ios') {
    host.querySelector('#safety-list')!.innerHTML = safetyListHtml();
    host.querySelector('#sheet-action')!.innerHTML = sheetActionHtml();
    host.querySelector('#sheet-hint')!.textContent = sheetHint();
    return;
  }
  const scroll = existing?.querySelector('.sheet-body')?.scrollTop ?? 0;
  host.innerHTML = viewSheet();
  const body = host.querySelector('.sheet-body');
  if (body) body.scrollTop = scroll;
  if (existing) host.querySelectorAll<HTMLElement>('.sheet, .scrim').forEach((e) => (e.style.animation = 'none'));
}

function render() {
  const views: Record<Mode, () => string> = {
    start: viewStart,
    reading: viewReading,
    results: viewResults,
    writing: viewWriting,
    error: viewError,
  };
  app.innerHTML = views[S.mode]();
  app.dataset.mode = S.mode;
  renderSheet(true);
}

function rebuildPlan() {
  if (!S.snap) return;
  try {
    S.plan = S.job
      ? buildRefloatPlan(S.snap, selectedChanges(S.job), S.job.kind, S.job.source, { carryFrom: S.job.carryFrom })
      : buildWritePlan(S.snap, selectedFixes(), (f) => findingFor(f)?.rule.title ?? f.field);
    S.planError = '';
  } catch (e) {
    S.plan = null;
    S.planError = (e as Error).message;
  }
}

// ------------------------------------------------------------------ events

document.addEventListener('click', async (ev) => {
  const el = (ev.target as HTMLElement).closest<HTMLElement>('[data-act]');
  if (!el || el instanceof HTMLInputElement || el instanceof HTMLSelectElement) return;
  const act = el.dataset.act;
  const id = el.dataset.id;
  switch (act) {
    case 'connect':
      if (!reportNoticeSeen()) {
        S.sheet = 'reports';
        return render();
      }
      return connect('ble');
    case 'reports-ok':
      // Synchronous up to the Bluetooth picker, which needs this click as its user gesture.
      markReportNoticeSeen();
      S.sheet = null;
      render();
      return connect('ble');
    case 'demo':
      return connect('demo');
    case 'home':
      return disconnect();
    case 'disconnect':
      return disconnect();
    case 'reread':
      S.lastApply = null;
      S.lastRestore = null;
      return readBoard();
    case 'review':
      S.job = null;
      return openSheet('review');
    case 'job-review':
      return openJobReview(el.dataset.job as JobKey);
    case 'tune-export':
      return exportTune();
    case 'tune-clear':
      S.tune = null;
      return render();
    case 'carry-dismiss':
      if (S.carry) dismissCarry(S.carry.backup.id);
      S.carry = null;
      toast('OK. Your backup stays in “Your backups” if you need it later.');
      return render();
    case 'close-sheet':
      return closeSheet();
    case 'tire':
      askTire();
      return render();
    case 'tire-pick':
      S.tireDraft = Number(el.dataset.in);
      return renderSheet(true);
    case 'tire-save':
      return saveTire();
    case 'ios-help':
      S.sheet = 'ios';
      return render();
    case 'copy-link':
      return copyLink();
    case 'apply':
      return apply();
    case 'do-restore':
      return restore();
    case 'restore': {
      const b = S.backups.find((x) => x.id === id);
      if (b) openSheet('restore', b);
      return;
    }
    case 'dl-backup': {
      const last = S.lastApply?.backup;
      const b = S.backups.find((x) => x.id === id) ?? (last && last.id === id ? last : undefined);
      if (b) downloadBackupJson(b);
      return;
    }
    case 'dl-xml': {
      const b = S.backups.find((x) => x.id === id);
      if (!b) return;
      if (el.dataset.kind === 'refloat' && b.refloat) download(`${backupFileBase(b)}-refloat.xml`, b.refloat.xml, 'text/xml');
      else download(`${backupFileBase(b)}-motor.xml`, b.mcconf.xml, 'text/xml');
      return;
    }
    case 'del-backup': {
      if (!id || !confirm('Delete this backup from this phone? Downloaded copies are not affected.')) return;
      await deleteBackup(id);
      S.backups = await listBackups();
      render();
      return;
    }
  }
});

document.addEventListener('change', async (ev) => {
  const el = ev.target as HTMLInputElement | HTMLSelectElement;
  const act = el.dataset.act;
  if (act === 'toggle') {
    const k = el.dataset.key!;
    S.selected = toggleSelection(S.selected, allFixes(), k, (el as HTMLInputElement).checked);
    if (S.sheet === 'review') rebuildPlan();
    const scroll = window.scrollY;
    render();
    window.scrollTo(0, scroll);
  } else if (act === 'job-toggle') {
    const job = jobFor(el.dataset.job as JobKey);
    const field = el.dataset.field!;
    if (!job) return;
    if (el.closest('details')) S.expanded.add(job.key);
    if ((el as HTMLInputElement).checked) job.selected.add(field);
    else job.selected.delete(field);
    if (S.sheet === 'review' && S.job) rebuildPlan();
    const scroll = window.scrollY;
    render();
    window.scrollTo(0, scroll);
  } else if (act === 'tune-file') {
    const file = (el as HTMLInputElement).files?.[0];
    if (file) await importTune(file);
  } else if (act === 'tune-convert' && S.tune) {
    planImportedTune(S.tune.parsed, (el as HTMLInputElement).checked);
    render();
  } else if (act === 'carry-convert' && S.carry) {
    planCarry(S.carry.backup, S.carry.job.carryFrom!, (el as HTMLInputElement).checked, S.carry.job);
    render();
  } else if (act === 'symptom') {
    if (el.value) runSymptom(el.value);
    else S.symptom = null;
    render();
  } else if (act === 'board') {
    S.board = el.value as BoardId;
    S.parts = {};
    S.boardReason = 'Chosen by you.';
    recompute();
    render();
  } else if (act === 'part-motor' || act === 'part-battery') {
    const v = el.value;
    if (act === 'part-motor') S.parts = { ...S.parts, motor: v || undefined };
    if (act === 'part-battery') S.parts = { ...S.parts, battery: v || undefined };
    recompute();
    render();
  } else if (act === 'lifted') {
    S.lifted = (el as HTMLInputElement).checked;
    S.safety = S.safety.map((s) => (s.id === 'lifted' ? { ...s, ok: S.lifted } : s));
    renderSheet();
    refreshSafety();
  } else if (act === 'sharing') {
    S.sharing = (el as HTMLInputElement).checked;
    setSharing(S.sharing);
    toast(S.sharing ? 'Thanks! Board reports are on.' : 'Board reports are off on this device.');
  } else if (act === 'files') {
    const files = (el as HTMLInputElement).files;
    if (files?.length) await loadFiles(files);
  } else if (act === 'demo-spin' && S.demo) {
    S.demo.live.erpm = (el as HTMLInputElement).checked ? 1850 : 0;
  } else if (act === 'demo-pad' && S.demo) {
    S.demo.footpad = (el as HTMLInputElement).checked ? 3 : 0;
  }
});

// Typing an "other" tire size: update the sheet in place so the field keeps focus.
document.addEventListener('input', (ev) => {
  const el = ev.target as HTMLInputElement;
  if (el.dataset.act !== 'tire-other') return;
  S.tireDraft = el.value === '' ? NaN : Number(el.value);
  const ok = validInches(S.tireDraft);
  const host = document.getElementById('sheet-host')!;
  host.querySelectorAll<HTMLElement>('.chip').forEach((c) => {
    c.classList.toggle('on', c.classList.contains('other'));
    if (c.getAttribute('role') === 'radio') c.setAttribute('aria-checked', 'false');
  });
  const btn = host.querySelector<HTMLButtonElement>('[data-act="tire-save"]')!;
  btn.disabled = !ok;
  btn.textContent = ok ? `Use ${S.tireDraft}″ (${Math.round(toMm(S.tireDraft))} mm)` : 'Pick a size';
});

document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape' && S.sheet) closeSheet();
});

// ------------------------------------------------------------------ boot

(async () => {
  S.btSupport = await bluetoothSupport();
  S.iosNoBt = isIos() && S.btSupport === 'no-api';
  S.backups = await listBackups();
  // Show the Bluefy guide once per visit; inside Bluefy, Bluetooth works and it never shows.
  if (S.iosNoBt) {
    let seen = false;
    try {
      seen = sessionStorage.getItem(IOS_SEEN) === '1';
      sessionStorage.setItem(IOS_SEEN, '1');
    } catch {
      /* storage blocked: show it */
    }
    if (!seen) S.sheet = 'ios';
  }
  render();
})();
