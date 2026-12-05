import { AppState } from 'react-native';
import Constants from 'expo-constants';
import NetInfo from '@react-native-community/netinfo';
import { apiBaseUrl } from '@/utils/api';
import {
  draftPhotoUri,
  listDrafts,
  localTimestamp,
  newDraftScan,
  readDraft,
  replaceDraftPhoto,
  saveDraft,
  subscribeToInbox,
  type DraftScan,
  type ReceiptDraft,
} from '@/utils/receipt-inbox';
import { deleteScan, getScan, putScan, type ScanOut } from '@/utils/scan-api';
import { pendingScanDeletes, queueScanDelete, settleScanDelete } from '@/utils/scan-deletes';
import { dismissScanNotifications } from '@/utils/scan-notifications';

// Keeps every draft's background scan moving: photos without an accepted scan
// are uploaded, scans the server is still reading are checked, and finished
// results are saved into their draft before the server copy is deleted.
// One pass runs at a time; a request made meanwhile runs one more pass after it.

const firstPoll = 2000;
const lastPoll = 10_000;
const inboxDebounce = 300;

type ScanDraft = ReceiptDraft & { scan: DraftScan };
type PassKind = 'full' | 'uploads';
// sent: the draft now reflects the server's answer (queued, or already finished).
// gone: the draft was removed, or its scan replaced by a retake or a retry, meanwhile.
export type UploadOutcome = 'sent' | 'busy' | 'error' | 'gone';

let pending: PassKind | null = null;
let draining: Promise<void> | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
// When the timer fires, while it is set.
let timerDue = 0;
let pollDelay = firstPoll;
let blockedUntil = 0;
let offline = false;
let foreground = AppState.currentState !== 'background';
let ownWrites = 0;
const uploads = new Map<string, Promise<UploadOutcome>>();
const failedUploads = new Map<string, { failures: number; retryAt: number }>();
// Told whenever a photo starts or stops waiting to be uploaded again.
const waitListeners = new Set<() => void>();
let waitVersion = 0;

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const blocked = () => Date.now() < blockedUntil;
// Verification builds keep a simulated offline photo in the inbox until it is opened.
const holdsOfflinePhotos = () => Constants.expoConfig?.extra?.verifyOfflineImport === true;

function waitsChanged() {
  waitVersion++;
  for (const listener of waitListeners) listener();
}

export function subscribeToUploadWaits(listener: () => void) {
  waitListeners.add(listener);
  return () => {
    waitListeners.delete(listener);
  };
}

// Changes whenever `uploadWaiting` may answer differently, for `useSyncExternalStore`.
export const uploadWaitsVersion = () => waitVersion;

// Whether a photo not uploaded yet is waiting rather than going up: its last upload
// failed or was refused and is tried again after a backoff or Retry-After, the phone
// is offline, or this build has no backend to send it to.
export function uploadWaiting(scanId: string | undefined) {
  return !apiBaseUrl || offline || blocked() || (scanId !== undefined && failedUploads.has(scanId));
}

function clearTimer() {
  if (timer) clearTimeout(timer);
  timer = null;
}

function write(draft: ReceiptDraft) {
  ownWrites++;
  try {
    saveDraft(draft);
  } finally {
    ownWrites--;
  }
}

// The draft as it is now, if it still waits on this scan. Everything that saves a
// server answer reads it first in the same synchronous step, so a late answer can
// never bring back a discarded draft or overwrite a retake.
function current(draftId: string, scanId: string): ScanDraft | null {
  const draft = readDraft(draftId);
  if (!draft || draft.receipt || draft.scan?.id !== scanId) return null;
  return draft as ScanDraft;
}

function apply(draftId: string, scanId: string, scan: ScanOut) {
  const draft = current(draftId, scanId);
  if (!draft) return false;
  if (scan.status === 'ready' || scan.status === 'needs_review') {
    write({ ...draft, receipt: scan.receipt });
    // The result is on this phone now, so the server copy can go.
    queueScanDelete(scanId);
  } else if (draft.scan.status !== scan.status) {
    write({ ...draft, scan: { ...draft.scan, status: scan.status } });
  }
  return true;
}

// A new scan ID for the same photo. Used when the server no longer has the
// current scan (expired or deleted) or holds different bytes under its ID.
function replace(draftId: string, scanId: string, deleteOld: boolean): ScanDraft | null {
  const draft = current(draftId, scanId);
  if (!draft) return null;
  const next = { ...draft, scan: newDraftScan(draft.scan.capturedAt) };
  write(next);
  if (deleteOld) queueScanDelete(scanId);
  leftBehind(scanId);
  return next;
}

// A delivered push for a scan its draft has left names no draft any more, and a
// tap on it would say the receipt was submitted or discarded.
function leftBehind(scanId: string) {
  void dismissScanNotifications([scanId]);
}

function markUnreadable(draftId: string, scanId: string) {
  const draft = current(draftId, scanId);
  if (draft) write({ ...draft, scan: { ...draft.scan, status: 'unreadable' } });
}

function block(ms: number) {
  blockedUntil = Math.max(blockedUntil, Date.now() + ms);
  waitsChanged();
}

function noteFailedUpload(scanId: string) {
  const failures = (failedUploads.get(scanId)?.failures ?? 0) + 1;
  const backoff = Math.min(firstPoll * 2 ** (failures - 1), 60_000);
  failedUploads.set(scanId, { failures, retryAt: Date.now() + backoff });
  waitsChanged();
}

// Why an answer no longer applies: the draft has its result already, or it was
// removed or given a new scan by a retake or a retry.
const overtaken = (draftId: string): UploadOutcome =>
  readDraft(draftId)?.receipt ? 'sent' : 'gone';

async function sendPhoto(
  draftId: string,
  scanId: string,
  replaced: boolean,
): Promise<UploadOutcome> {
  if (blocked()) return 'busy';
  const draft = current(draftId, scanId);
  if (!draft) return overtaken(draftId);
  if (draft.scan.status !== 'uploading') return 'sent';
  const response = await putScan(scanId, draftPhotoUri(draft), draft.scan.capturedAt);
  switch (response.kind) {
    case 'scan':
      if (failedUploads.delete(scanId)) waitsChanged();
      if (!apply(draftId, scanId, response.scan)) return overtaken(draftId);
      pollDelay = firstPoll;
      return 'sent';
    case 'busy':
      block(response.retryAfterMs);
      return 'busy';
    case 'too-large':
      // No upload of this photo can succeed. A retake is the way forward.
      markUnreadable(draftId, scanId);
      return 'sent';
    case 'deleted':
    case 'conflict': {
      // Restored from a backup of a phone that deleted this scan, or another photo
      // under this ID. Try once more under a fresh scan ID.
      if (replaced) break;
      const next = replace(draftId, scanId, response.kind === 'conflict');
      return next ? upload(draftId, next.scan.id, true) : overtaken(draftId);
    }
    case 'missing':
    case 'error':
      break;
  }
  noteFailedUpload(scanId);
  return 'error';
}

// One upload per scan at a time; a second caller shares the first one's answer.
function upload(draftId: string, scanId: string, replaced = false) {
  let work = uploads.get(scanId);
  if (!work) {
    work = sendPhoto(draftId, scanId, replaced).finally(() => uploads.delete(scanId));
    uploads.set(scanId, work);
  }
  return work;
}

// Gives a photo-only draft its first scan, keeping the photo's original time.
function adopt(draft: ReceiptDraft): ScanDraft {
  if (draft.scan) return draft as ScanDraft;
  const next = { ...draft, scan: newDraftScan(localTimestamp(draft.createdAt)) };
  write(next);
  return next;
}

// Uploads the draft's photo now, retrying network failures with a short backoff.
export async function uploadScan(draftId: string, attempts = 1): Promise<UploadOutcome> {
  for (let attempt = 1; ; attempt++) {
    const draft = readDraft(draftId);
    if (!draft) return 'gone';
    if (draft.receipt) return 'sent';
    const outcome = await upload(draftId, adopt(draft).scan.id);
    if (outcome !== 'error' || attempt >= attempts) {
      // The loop takes over from here: it polls an accepted scan, and tries a
      // failed or refused upload again after its backoff or Retry-After.
      schedule();
      return outcome;
    }
    await wait(1000 * 2 ** (attempt - 1));
  }
}

async function check(draft: ScanDraft) {
  const response = await getScan(draft.scan.id);
  switch (response.kind) {
    case 'scan':
      apply(draft.id, draft.scan.id, response.scan);
      return;
    case 'missing':
    case 'deleted': {
      // Expired after 7 days, or deleted by the phone a backup came from, on the
      // backend's own word: a 404 from anything else is an error, and keeps the scan.
      // A 410 for a scan that is no longer this draft's current one changes nothing.
      const next = replace(draft.id, draft.scan.id, false);
      if (next) await upload(next.id, next.scan.id, true);
      return;
    }
    case 'busy':
      block(response.retryAfterMs);
      return;
    case 'conflict':
    case 'too-large':
    case 'error':
      return;
  }
}

// True when every queued delete reached the server.
async function flushDeletes() {
  for (const scanId of pendingScanDeletes()) {
    if (offline || blocked()) return false;
    const response = await deleteScan(scanId);
    if (response.kind === 'busy') block(response.retryAfterMs);
    if (response.kind !== 'done') return false;
    settleScanDelete(scanId);
  }
  return true;
}

function uploadDue(scanId: string) {
  return (failedUploads.get(scanId)?.retryAt ?? 0) <= Date.now();
}

async function runPass(kind: PassKind) {
  if (!apiBaseUrl || offline || blocked()) return;
  const deleting = await flushDeletes();
  for (const draft of listDrafts()) {
    if (offline || blocked()) return;
    if (draft.receipt) continue;
    if (!draft.scan) {
      if (!holdsOfflinePhotos()) await uploadScan(draft.id);
    } else if (draft.scan.status === 'uploading') {
      if (uploadDue(draft.scan.id)) await upload(draft.id, draft.scan.id);
    } else if (
      kind === 'full' &&
      (draft.scan.status === 'queued' || draft.scan.status === 'processing')
    ) {
      await check(draft as ScanDraft);
    }
  }
  // Results saved in this pass free their scans; a failed delete waits for the next sync.
  if (deleting) await flushDeletes();
}

async function drain() {
  while (pending) {
    const kind = pending;
    pending = null;
    try {
      await runPass(kind);
    } catch (error) {
      console.warn('[scan-sync]', error);
    }
  }
  draining = null;
  schedule();
}

function request(kind: PassKind) {
  // A full pass does all the timer would, and the next one is timed from its end,
  // so a timer left to fire before it starts would only slow the polling down.
  // An uploads pass leaves the timer alone, so inbox changes never put off a check.
  if (kind === 'full') clearTimer();
  pending = kind === 'full' || pending === 'full' ? 'full' : 'uploads';
  draining ??= drain();
  return draining;
}

// The next timed pass: soon while the server is reading a receipt, backing off
// from 2 to 10 seconds, and never before a Retry-After the server asked for.
// A timer already set stays unless the next pass is due sooner or it would fire
// during a Retry-After, so a pass that checks no scans never puts off one that does.
function schedule() {
  // The pass running now schedules the next one when it ends.
  if (draining) return;
  if (!foreground || offline || !apiBaseUrl) {
    clearTimer();
    return;
  }
  let drafts: ReceiptDraft[];
  try {
    drafts = listDrafts();
  } catch {
    clearTimer();
    return;
  }
  const now = Date.now();
  let next = Infinity;
  for (const { receipt, scan } of drafts) {
    if (receipt) continue;
    if (scan?.status === 'queued' || scan?.status === 'processing') {
      next = Math.min(next, now + pollDelay);
    } else if (scan?.status === 'uploading') {
      next = Math.min(next, Math.max(failedUploads.get(scan.id)?.retryAt ?? 0, now + pollDelay));
    } else if (!scan && !holdsOfflinePhotos()) {
      next = Math.min(next, now + pollDelay);
    }
  }
  if (next === Infinity) {
    clearTimer();
    return;
  }
  const due = Math.max(next, blockedUntil);
  if (timer && timerDue <= due && timerDue >= blockedUntil) return;
  clearTimer();
  timerDue = due;
  timer = setTimeout(() => {
    timer = null;
    pollDelay = Math.min(pollDelay * 1.5, lastPoll);
    void request('full');
  }, due - now);
}

// Checks every scan now and polls from 2 seconds again. Used when someone is
// waiting on a result, and when a scan-result push arrives.
export function syncScans() {
  pollDelay = firstPoll;
  return request('full');
}

function resume() {
  failedUploads.clear();
  waitsChanged();
  return syncScans();
}

// Retries a failed scan under a new scan ID. Returns null unless the draft is
// still waiting on that scan.
export function retryScan(draftId: string, scanId: string) {
  return replace(draftId, scanId, true);
}

// Puts a retaken photo in the same draft under a new scan ID.
export async function retakeScan(draftId: string, photoUri: string) {
  const previous = readDraft(draftId);
  if (!previous || previous.receipt) return null;
  const draft = await replaceDraftPhoto(
    draftId,
    photoUri,
    newDraftScan(localTimestamp(Date.now())),
  );
  if (draft && previous.scan && previous.scan.id !== draft.scan?.id) {
    queueScanDelete(previous.scan.id);
    leftBehind(previous.scan.id);
  }
  return draft;
}

export function startScanSync() {
  foreground = AppState.currentState !== 'background';
  let debounce: ReturnType<typeof setTimeout> | null = null;
  const unsubscribeInbox = subscribeToInbox(() => {
    // A new photo, retake or removal. The loop's own saves need no extra pass.
    if (ownWrites) return;
    if (debounce) clearTimeout(debounce);
    debounce = setTimeout(() => {
      debounce = null;
      void request('uploads');
    }, inboxDebounce);
  });
  const appState = AppState.addEventListener('change', (state) => {
    if (state === 'active') {
      foreground = true;
      void resume();
    } else if (state === 'background') {
      foreground = false;
      clearTimer();
    }
  });
  // Only an explicit false is offline; an unknown connection is worth trying.
  const unsubscribeNetwork = NetInfo.addEventListener(({ isConnected }) => {
    const wasOffline = offline;
    offline = isConnected === false;
    if (offline !== wasOffline) waitsChanged();
    if (offline) {
      clearTimer();
    } else if (wasOffline && !offline) {
      void resume();
    }
  });
  void resume();
  return () => {
    if (debounce) clearTimeout(debounce);
    clearTimer();
    pending = null;
    pollDelay = firstPoll;
    blockedUntil = 0;
    offline = false;
    failedUploads.clear();
    waitsChanged();
    unsubscribeInbox();
    appState.remove();
    unsubscribeNetwork();
  };
}
