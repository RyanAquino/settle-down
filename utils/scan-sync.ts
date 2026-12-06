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

// Keeps every draft's background scan moving, in two lanes that never wait on each other.
// The store lane asks about scans the server already has: it deletes the ones this phone
// is done with, checks the ones still being read and saves finished results into their
// draft. Each of its requests is short. The upload lane sends the photos the server does
// not have yet, one at a time, and a single photo can take minutes on a slow uplink.
// So a receipt that is ready is picked up while a photo goes up, or keeps being refused.
// A lane runs one pass at a time; a pass asked for meanwhile runs once after it.

const firstPoll = 2000;
const lastPoll = 10_000;
const inboxDebounce = 300;

type ScanDraft = ReceiptDraft & { scan: DraftScan };
// A full pass of the store lane sends the queued deletes and checks every scan being
// read. A deletes pass only sends the deletes.
type StorePass = 'full' | 'deletes';
// sent: the draft now reflects the server's answer (queued, already finished, or rejected).
// gone: the draft was removed, or its scan replaced by a retake or a retry, meanwhile.
export type UploadOutcome = 'sent' | 'busy' | 'error' | 'gone';

let timer: ReturnType<typeof setTimeout> | null = null;
// When the timer fires, while it is set.
let timerDue = 0;
let pollDelay = firstPoll;
// Until when the server asked to wait: for every request, and for uploads alone, which
// is never the earlier of the two.
let blockedUntil = 0;
let uploadsBlockedUntil = 0;
// Fires when the wait for uploads is over.
let pauseOver: ReturnType<typeof setTimeout> | undefined;
let offline = false;
let foreground = AppState.currentState !== 'background';
let ownWrites = 0;
// The photos going up now, by scan ID.
const uploads = new Map<string, Promise<UploadOutcome>>();
const failedUploads = new Map<string, { failures: number; retryAt: number }>();
// Told whenever a photo starts or stops waiting to be uploaded.
const waitListeners = new Set<() => void>();
let waitVersion = 0;

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const blocked = () => Date.now() < blockedUntil;
const uploadsBlocked = () => Date.now() < uploadsBlockedUntil;
// Verification builds keep a simulated offline photo in the inbox until it is opened.
const holdsOfflinePhotos = () => Constants.expoConfig?.extra?.verifyOfflineImport === true;

// A lane runs one pass at a time. A pass asked for while one runs is run once after it,
// as wide as the widest asked for, and everyone who asked gets the same promise, which
// ends when the lane has nothing left to do.
function lane<Kind>(
  pass: (kind: Kind) => Promise<void>,
  wider: (asked: Kind, kind: Kind) => Kind = (asked) => asked,
) {
  let asked: { kind: Kind } | null = null;
  let idle: Promise<void> | null = null;
  async function drain() {
    // Starts after the step that asked for it: what is asked for in one step shares a
    // pass, and the lane already counts as busy when its first pass begins.
    await Promise.resolve();
    while (asked) {
      const { kind } = asked;
      asked = null;
      try {
        await pass(kind);
      } catch (error) {
        console.warn('[scan-sync]', error);
      }
    }
    idle = null;
    schedule();
  }
  return {
    busy: () => idle !== null,
    ask(kind: Kind) {
      asked = { kind: asked ? wider(asked.kind, kind) : kind };
      idle ??= drain();
      return idle;
    },
    // Forgets a pass that was asked for and has not started.
    drop() {
      asked = null;
    },
  };
}

const store = lane<StorePass>(storePass, (asked, kind) => (asked === 'full' ? asked : kind));
const sender = lane<void>(sendPhotos);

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

// Whether a photo not uploaded yet is waiting rather than going up. It waits while
// nothing is sending it and something holds it back: its last upload failed and has
// not been tried again yet, the server asked to wait (Retry-After), the phone is
// offline, or this build has no backend to send it to.
export function uploadWaiting(scanId: string | undefined) {
  if (scanId !== undefined && uploads.has(scanId)) return false;
  return (
    !apiBaseUrl ||
    offline ||
    uploadsBlocked() ||
    (scanId !== undefined && failedUploads.has(scanId))
  );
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

// When the receipt was first photographed, which every scan of it carries, a retake's
// and a retry's too. The inbox lists the receipt under that time, so a push that names
// it ("Your receipt from 12:10 PM") points at an entry there, and the backend dates a
// receipt that prints no date by it.
const captureTime = (draft: ReceiptDraft) =>
  draft.scan?.capturedAt ?? localTimestamp(draft.createdAt);

// A new scan ID for the same photo. Used when the server no longer has the
// current scan (expired or deleted) or holds different bytes under its ID.
function replace(draftId: string, scanId: string, deleteOld: boolean): ScanDraft | null {
  const draft = current(draftId, scanId);
  if (!draft) return null;
  const next = { ...draft, scan: newDraftScan(captureTime(draft)) };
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

// The server will never take this photo. The draft says so from here on, which keeps
// the photo out of the upload lane: only another photo, under a new scan, goes up.
function markRejected(draftId: string, scanId: string) {
  const draft = current(draftId, scanId);
  if (draft) write({ ...draft, scan: { ...draft.scan, status: 'rejected' } });
}

// Honours a Retry-After. A status check or a delete told to wait means the scan store is
// down, so every request waits. An upload told to wait holds back the uploads alone: a
// photo host that is down refuses each new photo for as long as that lasts, while the
// scans the server already has can still be checked and deleted.
function block(ms: number, what: 'everything' | 'uploads') {
  const until = Date.now() + ms;
  uploadsBlockedUntil = Math.max(uploadsBlockedUntil, until);
  if (what === 'everything') blockedUntil = Math.max(blockedUntil, until);
  // The photos stop waiting the moment the wait is over, whether or not a request
  // follows, so that moment has to be told too.
  clearTimeout(pauseOver);
  pauseOver = setTimeout(waitsChanged, uploadsBlockedUntil - Date.now());
  waitsChanged();
}

function noteFailedUpload(scanId: string) {
  const failures = (failedUploads.get(scanId)?.failures ?? 0) + 1;
  const backoff = Math.min(firstPoll * 2 ** (failures - 1), 60_000);
  failedUploads.set(scanId, { failures, retryAt: Date.now() + backoff });
}

// Why an answer no longer applies: the draft has its result already, or it was
// removed or given a new scan by a retake or a retry.
const overtaken = (draftId: string): UploadOutcome =>
  readDraft(draftId)?.receipt ? 'sent' : 'gone';

// Sends one photo and acts on the answer.
async function sendPhoto(draft: ScanDraft, replaced: boolean): Promise<UploadOutcome> {
  const draftId = draft.id;
  const scanId = draft.scan.id;
  const response = await putScan(scanId, draftPhotoUri(draft), draft.scan.capturedAt);
  switch (response.kind) {
    case 'scan':
      failedUploads.delete(scanId);
      if (!apply(draftId, scanId, response.scan)) return overtaken(draftId);
      pollDelay = firstPoll;
      // Uploaded before and read since: its result is saved, so the server copy can go.
      if ('receipt' in response.scan) void store.ask('deletes');
      // The server is reading it from here on, so its first check is timed from now,
      // not from the end of an upload lane that may have more photos to send first.
      schedule();
      return 'sent';
    case 'busy':
      block(response.retryAfterMs, 'uploads');
      return 'busy';
    case 'rejected':
      // No upload of this photo gets through, so it is not one to try again: it is too
      // large, or not an image the photo host reads. Another photo is the way forward.
      markRejected(draftId, scanId);
      return 'sent';
    case 'deleted':
    case 'conflict': {
      // Restored from a backup of a phone that deleted this scan, or another photo
      // under this ID. Try once more under a fresh scan ID.
      if (replaced) break;
      const next = replace(draftId, scanId, response.kind === 'conflict');
      if (!next) return overtaken(draftId);
      // The scan that holds another photo under the old ID is the store lane's to delete.
      if (response.kind === 'conflict') void store.ask('deletes');
      return upload(draftId, next.scan.id, true);
    }
    case 'missing':
    case 'error':
      break;
  }
  noteFailedUpload(scanId);
  return 'error';
}

// One upload per scan at a time; a second caller shares the first one's answer.
// A photo counts as going up exactly while it is being sent: whoever shows that it
// waits is told when the sending starts, and again when it ends, however it ends.
function upload(draftId: string, scanId: string, replaced = false): Promise<UploadOutcome> {
  const sending = uploads.get(scanId);
  if (sending) return sending;
  if (uploadsBlocked()) return Promise.resolve('busy');
  const draft = current(draftId, scanId);
  if (!draft) return Promise.resolve(overtaken(draftId));
  if (draft.scan.status !== 'uploading') return Promise.resolve('sent');
  const work = sendPhoto(draft, replaced).finally(() => {
    uploads.delete(scanId);
    waitsChanged();
  });
  uploads.set(scanId, work);
  waitsChanged();
  return work;
}

// Gives a photo-only draft its first scan, keeping the photo's original time.
function adopt(draft: ReceiptDraft): ScanDraft {
  if (draft.scan) return draft as ScanDraft;
  const next = { ...draft, scan: newDraftScan(captureTime(draft)) };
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
    case 'deleted':
      // Expired after 7 days, or deleted by the phone a backup came from, on the
      // backend's own word: a 404 from anything else is an error, and keeps the scan.
      // A 410 for a scan that is no longer this draft's current one changes nothing.
      // The photo goes up again in the upload lane, which this check does not wait for.
      if (replace(draft.id, draft.scan.id, false)) void sender.ask();
      return;
    case 'busy':
      block(response.retryAfterMs, 'everything');
      return;
    case 'conflict':
    case 'rejected':
    case 'error':
      return;
  }
}

// True when every queued delete reached the server.
async function flushDeletes() {
  for (const scanId of pendingScanDeletes()) {
    if (offline || blocked()) return false;
    const response = await deleteScan(scanId);
    if (response.kind === 'busy') block(response.retryAfterMs, 'everything');
    if (response.kind !== 'done') return false;
    settleScanDelete(scanId);
  }
  return true;
}

function uploadDue(scanId: string) {
  return (failedUploads.get(scanId)?.retryAt ?? 0) <= Date.now();
}

const beingRead = (draft: ReceiptDraft): draft is ScanDraft =>
  !draft.receipt && (draft.scan?.status === 'queued' || draft.scan?.status === 'processing');

// The store lane's pass. A status check here never waits for a photo to go up.
async function storePass(kind: StorePass) {
  if (!apiBaseUrl || offline || blocked()) return;
  // The scans being read as the pass starts. One accepted during it is checked a poll later.
  const reading = kind === 'full' ? listDrafts().filter(beingRead) : [];
  const deleting = await flushDeletes();
  for (const draft of reading) {
    if (offline || blocked()) return;
    await check(draft);
  }
  // Results saved in this pass free their scans; a failed delete waits for the next sync.
  if (deleting && reading.length) await flushDeletes();
}

// The upload lane's pass: every photo the server does not have yet, newest first and one
// at a time. An upload cannot resume, and photos sharing a slow uplink would each run
// into their time limit.
async function sendPhotos() {
  for (const draft of listDrafts()) {
    if (!apiBaseUrl || offline || uploadsBlocked()) return;
    if (draft.receipt) continue;
    if (!draft.scan) {
      if (!holdsOfflinePhotos()) await uploadScan(draft.id);
    } else if (draft.scan.status === 'uploading' && uploadDue(draft.scan.id)) {
      await upload(draft.id, draft.scan.id);
    }
  }
}

// A pass of each lane, which is all the loop does. The promise ends when the store lane
// is done: every scan being read has been checked, and no photo has been waited for.
function sync() {
  // This does all the timer would, and the next pass is timed from its end, so a timer
  // left to fire before it starts would only slow the polling down.
  clearTimer();
  const checked = store.ask('full');
  void sender.ask();
  return checked;
}

// The next timed sync: soon while the server is reading a receipt, backing off from 2 to
// 10 seconds, and for a photo still to send, once its backoff is over. Never before a
// Retry-After the server asked for, which holds back only the photos when it answered
// an upload, and those go up again the moment it is over.
// A timer already set stays unless the next sync is due sooner or it would fire while
// all it is for has to wait, so a pass that checks no scans never puts off one that does.
function schedule() {
  // The store lane's pass schedules the next sync when it ends.
  if (store.busy()) return;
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
  // When a photo with no backoff to wait for is sent.
  const nextSend = uploadsBlockedUntil > now ? uploadsBlockedUntil : now + pollDelay;
  let checks = Infinity;
  let sends = Infinity;
  for (const draft of drafts) {
    const { receipt, scan } = draft;
    if (receipt) continue;
    if (beingRead(draft)) {
      checks = Math.max(now + pollDelay, blockedUntil);
    } else if (scan?.status === 'uploading') {
      // A photo going up needs no timer: whoever sends it schedules again when it ends.
      if (uploads.has(scan.id)) continue;
      sends = Math.min(sends, Math.max(failedUploads.get(scan.id)?.retryAt ?? 0, nextSend));
    } else if (!scan && !holdsOfflinePhotos()) {
      sends = Math.min(sends, nextSend);
    }
  }
  // So does the upload lane, for every photo it has yet to reach.
  if (sender.busy()) sends = Infinity;
  const due = Math.min(checks, sends);
  if (due === Infinity) {
    clearTimer();
    return;
  }
  // The earliest the timer is of any use: a check waits for the scan store, a photo for
  // as long or longer.
  const useful = checks === Infinity ? uploadsBlockedUntil : blockedUntil;
  if (timer && timerDue <= due && timerDue >= useful) return;
  clearTimer();
  timerDue = due;
  timer = setTimeout(() => {
    timer = null;
    pollDelay = Math.min(pollDelay * 1.5, lastPoll);
    void sync();
  }, due - now);
}

// Checks every scan now and polls from 2 seconds again. Used when someone is
// waiting on a result, and when a scan-result push arrives. The promise ends once the
// scans are checked; photos still to send go up meanwhile and are not waited for.
export function syncScans() {
  pollDelay = firstPoll;
  return sync();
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

// Puts a retaken photo in the same draft under a new scan ID. It is still the receipt
// the inbox lists at its first photo's time, so the new scan keeps that time.
export async function retakeScan(draftId: string, photoUri: string) {
  const previous = readDraft(draftId);
  if (!previous || previous.receipt) return null;
  const draft = await replaceDraftPhoto(draftId, photoUri, newDraftScan(captureTime(previous)));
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
      // Scans left behind are deleted and new photos sent. Neither checks a scan, and
      // the timer is left alone, so inbox changes never put off a check.
      void store.ask('deletes');
      void sender.ask();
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
    clearTimeout(pauseOver);
    clearTimer();
    store.drop();
    sender.drop();
    pollDelay = firstPoll;
    blockedUntil = 0;
    uploadsBlockedUntil = 0;
    offline = false;
    failedUploads.clear();
    waitsChanged();
    unsubscribeInbox();
    appState.remove();
    unsubscribeNetwork();
  };
}
