import { uuid } from 'expo';
import { randomUUID } from 'node:crypto';
import { AppState, type AppStateStatus } from 'react-native';
import NetInfo, { type NetInfoState } from '@react-native-community/netinfo';
import {
  createPhotoDraft,
  draftPhotoUri,
  listDrafts,
  localTimestamp,
  readDraft,
  removeDraft,
  saveDraft,
  type ReceiptDraft,
} from '@/utils/receipt-inbox';
import { receiptSchema } from '@/utils/receipt';
import { captureTimeLabel } from '@/utils/scan-api';
import { pendingScanDeletes } from '@/utils/scan-deletes';
import { dismissScanNotifications } from '@/utils/scan-notifications';
import {
  retakeScan,
  retryScan,
  startScanSync,
  subscribeToUploadWaits,
  syncScans,
  uploadScan,
  uploadWaiting,
  uploadWaitsVersion,
} from '@/utils/scan-sync';
import { File, Paths, samplePhoto, setupInboxFiles } from './support/inbox-files';

const mockExtra: { verifyOfflineImport?: boolean } = {};
jest.mock('expo-constants', () => ({
  __esModule: true,
  default: {
    get expoConfig() {
      return { extra: mockExtra };
    },
  },
}));
jest.mock('expo-file-system', () =>
  jest.requireActual<typeof import('./support/inbox-files')>('./support/inbox-files'),
);
jest.mock('@react-native-community/netinfo', () => ({
  __esModule: true,
  default: { addEventListener: jest.fn(), fetch: jest.fn() },
}));
jest.mock('@/utils/scan-notifications', () => ({ dismissScanNotifications: jest.fn() }));

const receipt = {
  receipt_items: [
    { english_name: 'Tea', japanese_name: '茶', item_order: 1, cost: 100, quantity: 1 },
  ],
  en_shop_name: 'Market',
  jp_shop_name: '市場',
  tax_percentage: 0,
  total_amount: 100,
  receipt_date: '2026-11-28T05:05:09Z',
};

// A backend that keeps scans the way the real one does, answering each route
// unless a test scripts its next answer or holds it.
type Scan = { status: string; capturedAt: string; photo: string; label?: unknown };
type Answer = { status: number; body?: unknown; headers?: Record<string, string> };
// Scripted as a body: the headers arrive, and the body never does.
const stalled = Symbol('stalled');
type Route = 'PUT' | 'GET' | 'DELETE';
const server = {
  scans: new Map<string, Scan>(),
  deleted: new Set<string>(),
  log: [] as string[],
  scripted: [] as { route: Route; answer: Answer | Promise<Answer> }[],
  times: [] as number[],
  // The photo host is down: a new photo is refused, and scans can still be asked about.
  hostDown: false,
};
// The backend's refusals, in its own words. Every one of them carries a `detail`.
const unknown: Answer = { status: 404, body: { detail: 'No scan has this ID, or it expired.' } };
const gone: Answer = { status: 410, body: { detail: 'This scan was deleted.' } };
const conflict: Answer = {
  status: 409,
  body: { detail: 'A different photo was uploaded under this scan ID.' },
};
const hostRefusal: Answer = {
  status: 503,
  headers: { 'Retry-After': '30' },
  body: { detail: 'The photo cannot be stored right now.' },
};
// What answers 404 for the backend's URL when the backend is not the one answering.
const strangers = {
  'Django’s page for a path it does not route':
    '<!doctype html><title>Not Found</title><h1>Not Found</h1>' +
    '<p>The requested resource was not found on this server.</p>',
  'an offline tunnel': 'Tunnel settle-down.ngrok-free.app not found\r\n\r\nERR_NGROK_3200\r\n',
  'a host with no app behind the URL': {
    status: 'error',
    code: 404,
    message: 'Application not found',
  },
};
const scanOut = (id: string, scan: Scan) => ({
  scan_id: id,
  status: scan.status,
  captured_at: scan.capturedAt,
  receipt: scan.status === 'ready' || scan.status === 'needs_review' ? receipt : null,
});
function answerRoute(
  route: Route,
  id: string,
  { photo, capturedAt, label }: { photo: string; capturedAt: string; label?: unknown },
): Answer {
  const scan = server.scans.get(id);
  if (route === 'DELETE') {
    server.scans.delete(id);
    server.deleted.add(id);
    return { status: 204 };
  }
  if (server.deleted.has(id)) return gone;
  if (route === 'GET') return scan ? { status: 200, body: scanOut(id, scan) } : unknown;
  if (scan) return scan.photo === photo ? { status: 200, body: scanOut(id, scan) } : conflict;
  if (server.hostDown) return hostRefusal;
  const created = { status: 'queued', capturedAt, photo, label };
  server.scans.set(id, created);
  return { status: 202, body: scanOut(id, created) };
}
// The backend takes a draft's photo: it has the scan from here on, and this is its answer.
function accept(draft: ReceiptDraft): Answer {
  const { id, capturedAt } = draft.scan!;
  const scan = { status: 'queued', capturedAt, photo: draftPhotoUri(draft) };
  server.scans.set(id, scan);
  return { status: 202, body: scanOut(id, scan) };
}
function script(route: Route, answer: Answer | Promise<Answer>) {
  server.scripted.push({ route, answer });
}
const held = new Set<(answer: Answer) => void>();
function hold(route: Route) {
  let release!: (answer: Answer) => void;
  script(route, new Promise<Answer>((resolve) => (release = resolve)));
  held.add(release);
  return release;
}
const finish = (id: string, status: string) => {
  const scan = server.scans.get(id);
  if (!scan) throw new Error(`No scan ${id}`);
  scan.status = status;
};
const requests = (route?: Route) =>
  server.log.filter((entry) => !route || entry.startsWith(route + ' '));

let appStateListener: (state: AppStateStatus) => void = () => {};
let networkListener: (state: NetInfoState) => void = () => {};
let stop: () => void = () => {};
const goOnline = (isConnected: boolean | null) => networkListener({ isConnected } as NetInfoState);
const settle = () => jest.advanceTimersByTimeAsync(0);

setupInboxFiles();
beforeEach(() => {
  jest.useFakeTimers({ now: new Date('2026-11-28T05:00:00Z') });
  jest.spyOn(uuid, 'v4').mockImplementation(randomUUID);
  delete mockExtra.verifyOfflineImport;
  server.scans.clear();
  server.deleted.clear();
  server.log.length = 0;
  server.scripted.length = 0;
  server.times.length = 0;
  server.hostDown = false;
  AppState.currentState = 'active';
  jest.spyOn(AppState, 'addEventListener').mockImplementation((_, listener) => {
    appStateListener = listener;
    return { remove: jest.fn() };
  });
  jest.mocked(NetInfo.addEventListener).mockImplementation((listener) => {
    networkListener = listener;
    return jest.fn();
  });
  // The test environment's FormData flattens files to text, so read what was appended.
  const append = jest.spyOn(FormData.prototype, 'append');
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const route = (init?.method ?? 'GET') as Route;
    const id = (input as string).split('/scans/')[1];
    server.log.push(`${route} ${id}`);
    server.times.push(Date.now());
    const upload: Parameters<typeof answerRoute>[2] = { photo: '', capturedAt: '' };
    if (init?.body instanceof FormData) {
      // This upload's fields: the last file appended, and the fields after it.
      const calls = append.mock.calls;
      const start = calls.findLastIndex(([field]) => field === 'file');
      const fields = new Map(calls.slice(start).map(([field, value]) => [field, value]));
      upload.photo = (fields.get('file') as unknown as File).uri;
      const captured = fields.get('captured_at');
      upload.capturedAt = typeof captured === 'string' ? captured : '';
      upload.label = fields.get('captured_label');
    }
    const index = server.scripted.findIndex((entry) => entry.route === route);
    const answer =
      index >= 0
        ? await server.scripted.splice(index, 1)[0].answer
        : answerRoute(route, id, upload);
    return {
      status: answer.status,
      ok: answer.status >= 200 && answer.status < 300,
      headers: { get: (name: string) => answer.headers?.[name] ?? null },
      json: () =>
        answer.body === stalled
          ? new Promise(() => {})
          : answer.body === undefined || typeof answer.body === 'string'
            ? Promise.reject(new Error('No JSON body'))
            : Promise.resolve(answer.body),
    } as unknown as Response;
  });
});
afterEach(async () => {
  stop();
  stop = () => {};
  // A test that fails before it answers a request it held would leave that lane busy,
  // and fail every test after it.
  for (const release of held) release({ status: 500 });
  held.clear();
  await settle();
  jest.useRealTimers();
  jest.restoreAllMocks();
});

async function startWith(...drafts: ReceiptDraft[]) {
  stop = startScanSync();
  await settle();
  return drafts.map((draft) => readDraft(draft.id));
}

test('a new photo uploads under its own scan ID, is polled, and its result replaces the scan', async () => {
  const draft = await createPhotoDraft(samplePhoto().uri);
  const scanId = draft.scan!.id;
  await startWith();

  expect(requests()).toEqual([`PUT ${scanId}`]);
  expect(server.scans.get(scanId)).toMatchObject({
    photo: draftPhotoUri(draft),
    capturedAt: draft.scan!.capturedAt,
  });
  expect(readDraft(draft.id)?.scan?.status).toBe('queued');

  await jest.advanceTimersByTimeAsync(1999);
  expect(requests('GET')).toEqual([]);
  finish(scanId, 'processing');
  await jest.advanceTimersByTimeAsync(1);
  expect(requests('GET')).toEqual([`GET ${scanId}`]);
  expect(readDraft(draft.id)?.scan?.status).toBe('processing');

  finish(scanId, 'ready');
  await jest.advanceTimersByTimeAsync(3000);
  const saved = readDraft(draft.id);
  expect(saved?.receipt?.en_shop_name).toBe('Market');
  expect(saved?.scan?.id).toBe(scanId);
  expect(requests('DELETE')).toEqual([`DELETE ${scanId}`]);
  expect(pendingScanDeletes()).toEqual([]);

  // Nothing is left to poll.
  await jest.advanceTimersByTimeAsync(60_000);
  expect(requests()).toHaveLength(4);
});

test('polling backs off from 2 to 10 seconds while the server reads', async () => {
  const draft = await createPhotoDraft(samplePhoto().uri);
  await startWith();
  finish(draft.scan!.id, 'processing');
  await jest.advanceTimersByTimeAsync(60_000);
  const gets = server.times.slice(1);
  const gaps = gets.map((time, index) => time - (index ? gets[index - 1] : server.times[0]));
  expect(gaps.slice(0, 6)).toEqual([2000, 3000, 4500, 6750, 10_000, 10_000]);

  // Someone waiting on the result starts again from 2 seconds.
  const before = requests('GET').length;
  await syncScans();
  await jest.advanceTimersByTimeAsync(2000);
  expect(requests('GET')).toHaveLength(before + 2);
});

test('a needs_review result is saved like a ready one; unreadable and failed scans wait for a person', async () => {
  const [review, unreadable, failed] = [
    await createPhotoDraft(samplePhoto().uri),
    await createPhotoDraft(samplePhoto().uri),
    await createPhotoDraft(samplePhoto().uri),
  ];
  await startWith();
  finish(review.scan!.id, 'needs_review');
  finish(unreadable.scan!.id, 'unreadable');
  finish(failed.scan!.id, 'failed');
  await jest.advanceTimersByTimeAsync(2000);

  expect(readDraft(review.id)?.receipt?.total_amount).toBe(100);
  expect(readDraft(unreadable.id)?.scan?.status).toBe('unreadable');
  expect(readDraft(failed.id)?.scan?.status).toBe('failed');
  expect(requests('DELETE')).toEqual([`DELETE ${review.scan!.id}`]);
  const count = requests().length;
  await jest.advanceTimersByTimeAsync(60_000);
  expect(requests()).toHaveLength(count);
});

test('a photo saved before background scans gets a scan on its first sync, with its original time', async () => {
  const draft = await createPhotoDraft(samplePhoto().uri, { scan: false });
  await startWith();
  const adopted = readDraft(draft.id);
  expect(adopted?.scan).toMatchObject({
    capturedAt: localTimestamp(draft.createdAt),
    status: 'queued',
  });
  expect(requests()).toEqual([`PUT ${adopted?.scan?.id}`]);
});

test('verification builds keep a simulated offline photo until it is opened', async () => {
  mockExtra.verifyOfflineImport = true;
  const draft = await createPhotoDraft(samplePhoto().uri, { scan: false });
  await startWith();
  await jest.advanceTimersByTimeAsync(60_000);
  expect(requests()).toEqual([]);
  expect(readDraft(draft.id)?.scan).toBeUndefined();

  expect(await uploadScan(draft.id)).toBe('sent');
  expect(readDraft(draft.id)?.scan?.status).toBe('queued');
});

test('an expired scan is uploaded again under a new ID with the same capture time', async () => {
  const draft = await createPhotoDraft(samplePhoto().uri);
  const scanId = draft.scan!.id;
  await startWith();
  server.scans.delete(scanId);
  await jest.advanceTimersByTimeAsync(2000);

  const replaced = readDraft(draft.id)?.scan;
  expect(replaced?.id).not.toBe(scanId);
  expect(replaced).toMatchObject({ capturedAt: draft.scan!.capturedAt, status: 'queued' });
  expect(requests()).toEqual([`PUT ${scanId}`, `GET ${scanId}`, `PUT ${replaced?.id}`]);
  expect(pendingScanDeletes()).toEqual([]);
  expect(dismissScanNotifications).toHaveBeenCalledWith([scanId]);
});

test.each(Object.entries(strangers))(
  'a 404 from %s keeps the scan, which is checked again',
  async (_, body) => {
    const draft = await createPhotoDraft(samplePhoto().uri);
    const scanId = draft.scan!.id;
    await startWith();
    script('GET', { status: 404, body });
    await jest.advanceTimersByTimeAsync(2000);
    // Only the backend knows whether it has the scan. It does, and is still reading it.
    expect(readDraft(draft.id)?.scan).toEqual(draft.scan && { ...draft.scan, status: 'queued' });
    expect(requests()).toEqual([`PUT ${scanId}`, `GET ${scanId}`]);
    expect(dismissScanNotifications).not.toHaveBeenCalled();

    finish(scanId, 'ready');
    await jest.advanceTimersByTimeAsync(3000);
    expect(readDraft(draft.id)?.receipt?.en_shop_name).toBe('Market');
    expect(requests().slice(2)).toEqual([`GET ${scanId}`, `DELETE ${scanId}`]);
  },
);

test('a 410 for the current scan starts a new one; for a replaced scan it changes nothing', async () => {
  const restored = await createPhotoDraft(samplePhoto().uri);
  await startWith();
  // Restored from a backup of a phone that deleted this scan.
  server.deleted.add(restored.scan!.id);
  await jest.advanceTimersByTimeAsync(2000);
  const fresh = readDraft(restored.id)?.scan;
  expect(fresh?.id).not.toBe(restored.scan!.id);
  expect(fresh?.status).toBe('queued');

  finish(fresh!.id, 'failed');
  const release = hold('GET');
  await jest.advanceTimersByTimeAsync(2000);
  expect(requests('GET').at(-1)).toBe(`GET ${fresh!.id}`);
  // Try again while that check is still in flight.
  const retried = retryScan(restored.id, fresh!.id);
  expect(retried?.scan.id).not.toBe(fresh!.id);
  release(gone);
  await settle();
  expect(readDraft(restored.id)?.scan).toEqual(retried?.scan);
  expect(pendingScanDeletes()).toEqual([]);
  expect(requests('DELETE')).toEqual([`DELETE ${fresh!.id}`]);
});

test('a status check that fails keeps the scan and checks it again, never uploading it twice', async () => {
  const draft = await createPhotoDraft(samplePhoto().uri);
  const scanId = draft.scan!.id;
  await startWith();
  script('GET', { status: 500 });
  // The test's fetch ignores the abort signal, so a failed request stands in for a timeout.
  const timedOut = Promise.reject(new TypeError('Network request failed'));
  timedOut.catch(() => {});
  script('GET', timedOut);
  await jest.advanceTimersByTimeAsync(2000 + 3000);
  expect(requests()).toEqual([`PUT ${scanId}`, `GET ${scanId}`, `GET ${scanId}`]);
  expect(readDraft(draft.id)?.scan).toMatchObject({ id: scanId, status: 'queued' });
  expect(pendingScanDeletes()).toEqual([]);

  finish(scanId, 'ready');
  await jest.advanceTimersByTimeAsync(4500);
  expect(readDraft(draft.id)?.receipt?.en_shop_name).toBe('Market');
  expect(requests().slice(3)).toEqual([`GET ${scanId}`, `DELETE ${scanId}`]);
});

test('an answer that stalls after its headers is given up on, and the loop carries on', async () => {
  const draft = await createPhotoDraft(samplePhoto().uri);
  const scanId = draft.scan!.id;
  await startWith();
  finish(scanId, 'ready');
  // The headers arrive, then the connection goes quiet before the receipt does.
  script('GET', { status: 200, body: stalled });
  await jest.advanceTimersByTimeAsync(2000);
  expect(requests()).toEqual([`PUT ${scanId}`, `GET ${scanId}`]);

  // Everything that asks for a check meanwhile joins the pass waiting on that answer:
  // someone waiting on the result, a return to the app, a reconnect. A new photo goes
  // up all the same, since no photo waits for a check.
  let synced = false;
  void syncScans().then(() => (synced = true));
  appStateListener('background');
  appStateListener('active');
  goOnline(false);
  goOnline(true);
  const added = await createPhotoDraft(samplePhoto().uri);
  await jest.advanceTimersByTimeAsync(14_999);
  expect(synced).toBe(false);
  expect(requests().slice(2)).toEqual([`PUT ${added.scan!.id}`]);

  // The wait ends with the request's time limit, and the next pass does all of it.
  await jest.advanceTimersByTimeAsync(1);
  expect(synced).toBe(true);
  expect(requests().slice(3)).toEqual([
    `GET ${added.scan!.id}`,
    `GET ${scanId}`,
    `DELETE ${scanId}`,
  ]);
  expect(readDraft(draft.id)?.receipt?.en_shop_name).toBe('Market');
  expect(readDraft(added.id)?.scan?.status).toBe('queued');
});

test('a draft discarded while its scan is checked is never brought back', async () => {
  const draft = await createPhotoDraft(samplePhoto().uri);
  const scanId = draft.scan!.id;
  await startWith();
  finish(scanId, 'ready');
  const release = hold('GET');
  await jest.advanceTimersByTimeAsync(2000);
  removeDraft(draft.id);
  release({ status: 200, body: scanOut(scanId, server.scans.get(scanId)!) });
  await jest.advanceTimersByTimeAsync(1000);

  expect(readDraft(draft.id)).toBeNull();
  expect(listDrafts()).toEqual([]);
  expect(requests('DELETE')).toEqual([`DELETE ${scanId}`]);
});

test('a retake during an upload ignores the old photo’s answer', async () => {
  const draft = await createPhotoDraft(samplePhoto().uri);
  stop = startScanSync();
  const release = hold('PUT');
  await settle();
  const oldScan = draft.scan!.id;
  expect(requests()).toEqual([`PUT ${oldScan}`]);

  const retaken = new File(Paths.document, 'retake.jpg');
  retaken.writeSync('second photo');
  const next = await retakeScan(draft.id, retaken.uri);
  expect(next?.photoName).toBe(`photo-${next?.scan?.id}.jpg`);
  release({ status: 202, body: scanOut(oldScan, { status: 'queued', capturedAt: '', photo: '' }) });
  await jest.advanceTimersByTimeAsync(1000);

  const current = readDraft(draft.id);
  expect(current?.scan?.id).toBe(next?.scan?.id);
  expect(requests()).toEqual([`PUT ${oldScan}`, `DELETE ${oldScan}`, `PUT ${next?.scan?.id}`]);
  expect(current?.scan?.status).toBe('queued');
  expect(server.scans.get(next!.scan!.id)?.photo).toBe(draftPhotoUri(current!));
  // A push for the old photo would now open the inbox's “already submitted or discarded”.
  expect(dismissScanNotifications).toHaveBeenCalledWith([oldScan]);
});

test('an upload told to wait holds every photo back until its Retry-After', async () => {
  const first = await createPhotoDraft(samplePhoto().uri);
  script('PUT', { status: 503, headers: { 'Retry-After': '30' } });
  await startWith();
  expect(requests()).toEqual([`PUT ${first.scan!.id}`]);

  // No other photo is sent meanwhile, by the loop or for a screen.
  const second = await createPhotoDraft(samplePhoto().uri);
  await syncScans();
  expect(await uploadScan(second.id, 3)).toBe('busy');
  await jest.advanceTimersByTimeAsync(29_999);
  expect(requests()).toHaveLength(1);
  await jest.advanceTimersByTimeAsync(1);
  expect(requests('PUT').sort()).toEqual(
    [`PUT ${first.scan!.id}`, `PUT ${first.scan!.id}`, `PUT ${second.scan!.id}`].sort(),
  );
});

test('a status check told to wait pauses every request until its Retry-After', async () => {
  const reading = await createPhotoDraft(samplePhoto().uri);
  const discarded = await createPhotoDraft(samplePhoto().uri);
  await startWith();
  script('GET', { status: 429, headers: { 'Retry-After': '20' } });
  await jest.advanceTimersByTimeAsync(2000);
  // The scan store is not answering, so the other scan is not asked about either.
  expect(requests('GET')).toHaveLength(1);
  const before = requests().length;

  // Nor is a new photo sent, or a discarded receipt's scan deleted, until the wait is over.
  removeDraft(discarded.id);
  const added = await createPhotoDraft(samplePhoto().uri);
  expect(await uploadScan(added.id, 3)).toBe('busy');
  await syncScans();
  await jest.advanceTimersByTimeAsync(19_999);
  expect(requests()).toHaveLength(before);
  await jest.advanceTimersByTimeAsync(1);
  expect(requests().slice(before).sort()).toEqual(
    [`DELETE ${discarded.scan!.id}`, `GET ${reading.scan!.id}`, `PUT ${added.scan!.id}`].sort(),
  );
});

// The backend answers a delete 204 whatever it knew of the scan, so a 404 is someone else's.
test.each<[string, Answer]>([
  ['fails', { status: 500 }],
  ...Object.entries(strangers).map(([who, body]): [string, Answer] => [
    `is answered 404 by ${who}`,
    { status: 404, body },
  ]),
])('a delete that %s is kept and sent on the next sync', async (_, answer) => {
  const draft = await createPhotoDraft(samplePhoto().uri);
  await startWith();
  script('DELETE', answer);
  removeDraft(draft.id);
  await jest.advanceTimersByTimeAsync(300);
  expect(requests('DELETE')).toEqual([`DELETE ${draft.scan!.id}`]);
  expect(pendingScanDeletes()).toEqual([draft.scan!.id]);
  expect(server.scans.has(draft.scan!.id)).toBe(true);
  appStateListener('active');
  await settle();
  expect(requests('DELETE')).toHaveLength(2);
  expect(pendingScanDeletes()).toEqual([]);
  expect(server.scans.has(draft.scan!.id)).toBe(false);
});

test('a delete told to wait pauses every request until its Retry-After', async () => {
  const removed = await createPhotoDraft(samplePhoto().uri);
  const waiting = await createPhotoDraft(samplePhoto().uri);
  await startWith();
  const before = requests().length;
  script('DELETE', { status: 503, headers: { 'Retry-After': '30' } });
  removeDraft(removed.id);
  await syncScans();
  // The scan still being read is not checked in the same pass, nor before the wait is over.
  expect(requests().slice(before)).toEqual([`DELETE ${removed.scan!.id}`]);
  await jest.advanceTimersByTimeAsync(29_999);
  expect(requests()).toHaveLength(before + 1);
  await jest.advanceTimersByTimeAsync(1);
  expect(requests().slice(before + 1)).toEqual([
    `DELETE ${removed.scan!.id}`,
    `GET ${waiting.scan!.id}`,
  ]);
  expect(pendingScanDeletes()).toEqual([]);
});

test('a request made during a pass runs one more pass after it, not two at once', async () => {
  const draft = await createPhotoDraft(samplePhoto().uri);
  await startWith();
  const release = hold('GET');
  const first = syncScans();
  await settle();
  expect(requests('GET')).toHaveLength(1);
  // Asked for again, twice, while that check is unanswered.
  const second = syncScans();
  const third = syncScans();
  expect(second).toBe(first);
  expect(third).toBe(first);
  await settle();
  expect(requests('GET')).toHaveLength(1);
  release({ status: 200, body: scanOut(draft.scan!.id, server.scans.get(draft.scan!.id)!) });
  await first;
  expect(requests('GET')).toHaveLength(2);
});

test('an upload that fails backs off, and returning to the app retries it at once', async () => {
  const draft = await createPhotoDraft(samplePhoto().uri);
  script('PUT', { status: 500 });
  script('PUT', { status: 500 });
  await startWith();
  expect(requests()).toHaveLength(1);
  await jest.advanceTimersByTimeAsync(2000);
  expect(requests()).toHaveLength(2);
  // The second failure waits 4 seconds.
  await jest.advanceTimersByTimeAsync(3999);
  expect(requests()).toHaveLength(2);
  script('PUT', { status: 500 });
  appStateListener('background');
  appStateListener('active');
  await settle();
  expect(requests()).toHaveLength(3);
  expect(readDraft(draft.id)?.scan?.status).toBe('uploading');
});

// The third failure backs off 8 seconds; a refusal waits for its Retry-After.
test.each([
  ['fails', [{ status: 500 }, { status: 500 }, { status: 500 }], 'error', 11_000],
  ['is refused', [{ status: 503, headers: { 'Retry-After': '5' } }], 'busy', 5000],
] as const)(
  'a Try again whose upload %s is retried by itself while the app stays open',
  async (_, answers, outcome, due) => {
    const draft = await createPhotoDraft(samplePhoto().uri);
    const failed = draft.scan!.id;
    await startWith();
    finish(failed, 'failed');
    await jest.advanceTimersByTimeAsync(2000);
    expect(readDraft(draft.id)?.scan?.status).toBe('failed');
    // Nothing is left to poll, so the loop is idle.
    await jest.advanceTimersByTimeAsync(60_000);
    const before = requests().length;

    const next = retryScan(draft.id, failed)!;
    for (const answer of answers) script('PUT', answer);
    const upload = uploadScan(draft.id, 3);
    await jest.advanceTimersByTimeAsync(3000);
    expect(await upload).toBe(outcome);
    expect(requests().slice(before)).toEqual(answers.map(() => `PUT ${next.scan.id}`));

    await jest.advanceTimersByTimeAsync(due - 3001);
    expect(requests()).toHaveLength(before + answers.length);
    await jest.advanceTimersByTimeAsync(1);
    expect(requests().slice(before + answers.length)).toEqual([
      `DELETE ${failed}`,
      `PUT ${next.scan.id}`,
    ]);
    expect(readDraft(draft.id)?.scan).toMatchObject({ id: next.scan.id, status: 'queued' });
    expect(pendingScanDeletes()).toEqual([]);
  },
);

test('a photo waits to be uploaded after a failure, a Retry-After or while offline, and says so', async () => {
  const draft = await createPhotoDraft(samplePhoto().uri);
  const scanId = draft.scan!.id;
  const listener = jest.fn();
  const unsubscribe = subscribeToUploadWaits(listener);
  script('PUT', { status: 500 });
  await startWith();
  expect(uploadWaiting(scanId)).toBe(true);
  expect(listener).toHaveBeenCalled();

  // The retry goes up, so the photo no longer waits.
  let version = uploadWaitsVersion();
  await jest.advanceTimersByTimeAsync(2000);
  expect(readDraft(draft.id)?.scan?.status).toBe('queued');
  expect(uploadWaiting(scanId)).toBe(false);
  expect(uploadWaitsVersion()).toBeGreaterThan(version);

  // A Retry-After holds every photo back until it passes.
  const second = await createPhotoDraft(samplePhoto().uri);
  script('PUT', { status: 503, headers: { 'Retry-After': '30' } });
  version = uploadWaitsVersion();
  expect(await uploadScan(second.id)).toBe('busy');
  expect(uploadWaiting(second.scan!.id)).toBe(true);
  expect(uploadWaitsVersion()).toBeGreaterThan(version);
  await jest.advanceTimersByTimeAsync(30_000);
  expect(readDraft(second.id)?.scan?.status).toBe('queued');
  expect(uploadWaiting(second.scan!.id)).toBe(false);

  // Offline, every photo waits for a connection.
  version = uploadWaitsVersion();
  goOnline(false);
  expect(uploadWaiting(undefined)).toBe(true);
  expect(uploadWaitsVersion()).toBe(version + 1);
  goOnline(false);
  expect(uploadWaitsVersion()).toBe(version + 1);
  goOnline(true);
  expect(uploadWaiting(undefined)).toBe(false);

  unsubscribe();
  listener.mockClear();
  goOnline(false);
  expect(listener).not.toHaveBeenCalled();
});

test('a photo being sent again is not waiting, and says so when it starts and when it ends', async () => {
  const draft = await createPhotoDraft(samplePhoto().uri);
  const scanId = draft.scan!.id;
  script('PUT', { status: 500 });
  await startWith();
  expect(uploadWaiting(scanId)).toBe(true);

  // The retry starts: the photo is going up, for as long as that takes.
  const release = hold('PUT');
  let version = uploadWaitsVersion();
  await jest.advanceTimersByTimeAsync(2000);
  expect(requests()).toHaveLength(2);
  expect(uploadWaiting(scanId)).toBe(false);
  expect(uploadWaitsVersion()).toBeGreaterThan(version);
  await jest.advanceTimersByTimeAsync(30_000);
  expect(uploadWaiting(scanId)).toBe(false);

  // It fails again, so the photo waits again.
  version = uploadWaitsVersion();
  release({ status: 500 });
  await settle();
  expect(uploadWaiting(scanId)).toBe(true);
  expect(uploadWaitsVersion()).toBeGreaterThan(version);
});

test('a wait that ends with no request to mark it is told all the same', async () => {
  const first = await createPhotoDraft(samplePhoto().uri);
  const release = hold('PUT');
  await startWith();
  await jest.advanceTimersByTimeAsync(500);
  // While the first photo goes up, a second is refused and told to wait 5 seconds.
  const second = await createPhotoDraft(samplePhoto().uri);
  script('PUT', { status: 503, headers: { 'Retry-After': '5' } });
  expect(await uploadScan(second.id)).toBe('busy');
  expect(uploadWaiting(second.scan!.id)).toBe(true);
  expect(uploadWaiting(first.scan!.id)).toBe(false);
  const listener = jest.fn();
  const unsubscribe = subscribeToUploadWaits(listener);
  const version = uploadWaitsVersion();
  await jest.advanceTimersByTimeAsync(4999);
  expect(uploadWaiting(second.scan!.id)).toBe(true);
  expect(listener).not.toHaveBeenCalled();

  // The wait is over. The second photo is next in line behind the first, which is
  // still going up, so nothing is sent at this moment.
  await jest.advanceTimersByTimeAsync(1);
  expect(requests()).toHaveLength(2);
  expect(uploadWaiting(second.scan!.id)).toBe(false);
  expect(listener).toHaveBeenCalledTimes(1);
  expect(uploadWaitsVersion()).toBe(version + 1);
  unsubscribe();

  release({ status: 500 });
  await settle();
  expect(requests().at(-1)).toBe(`PUT ${second.scan!.id}`);
  expect(readDraft(second.id)?.scan?.status).toBe('queued');
});

test('a wait made longer is over only when the longer one is', async () => {
  const reading = await createPhotoDraft(samplePhoto().uri);
  await startWith();
  await jest.advanceTimersByTimeAsync(500);
  // A photo is told to wait 5 seconds, then a status check to wait 20.
  const photo = await createPhotoDraft(samplePhoto().uri);
  script('PUT', { status: 503, headers: { 'Retry-After': '5' } });
  expect(await uploadScan(photo.id)).toBe('busy');
  script('GET', { status: 429, headers: { 'Retry-After': '20' } });
  await jest.advanceTimersByTimeAsync(1500);
  expect(requests().at(-1)).toBe(`GET ${reading.scan!.id}`);
  const before = requests().length;
  const version = uploadWaitsVersion();

  await jest.advanceTimersByTimeAsync(19_999);
  expect(requests()).toHaveLength(before);
  expect(uploadWaiting(photo.scan!.id)).toBe(true);
  expect(uploadWaitsVersion()).toBe(version);
  await jest.advanceTimersByTimeAsync(1);
  expect(uploadWaitsVersion()).toBeGreaterThan(version);
  expect(readDraft(photo.id)?.scan?.status).toBe('queued');
});

test('a photo discarded while another goes up is never sent', async () => {
  const older = await createPhotoDraft(samplePhoto().uri);
  await jest.advanceTimersByTimeAsync(1);
  const newer = await createPhotoDraft(samplePhoto().uri);
  const release = hold('PUT');
  await startWith();
  expect(requests()).toEqual([`PUT ${newer.scan!.id}`]);
  // The older photo is next in line when its receipt is discarded.
  removeDraft(older.id);
  release({ status: 500 });
  await jest.advanceTimersByTimeAsync(300);
  expect(requests().slice(1)).toEqual([`DELETE ${older.scan!.id}`]);
});

test('an explicit upload retries network failures and shares an upload already running', async () => {
  const draft = await createPhotoDraft(samplePhoto().uri);
  stop = startScanSync();
  script('PUT', { status: 500 });
  script('PUT', { status: 500 });
  const background = uploadScan(draft.id);
  const screen = uploadScan(draft.id, 3);
  await settle();
  expect(requests()).toHaveLength(1);
  expect(await background).toBe('error');
  await jest.advanceTimersByTimeAsync(1000);
  expect(requests()).toHaveLength(2);
  await jest.advanceTimersByTimeAsync(2000);
  expect(await screen).toBe('sent');
  expect(requests()).toHaveLength(3);
  expect(await uploadScan(draft.id)).toBe('sent');
  expect(requests()).toHaveLength(3);
  removeDraft(draft.id);
  expect(await uploadScan(draft.id)).toBe('gone');
});

test('nothing is sent while offline, and reconnecting syncs at once', async () => {
  const draft = await createPhotoDraft(samplePhoto().uri);
  stop = startScanSync();
  goOnline(false);
  await settle();
  // The first pass had already started; the next one waits for a connection.
  const sent = requests().length;
  saveDraft({ ...draft, scan: { ...draft.scan!, status: 'uploading' } });
  await jest.advanceTimersByTimeAsync(60_000);
  expect(requests()).toHaveLength(sent);
  goOnline(null);
  await settle();
  expect(requests().length).toBeGreaterThan(sent);
  expect(readDraft(draft.id)?.scan?.status).toBe('queued');
});

test('a new photo is uploaded shortly after it reaches the inbox, and the loop’s own saves trigger nothing', async () => {
  await startWith();
  const draft = await createPhotoDraft(samplePhoto().uri);
  await jest.advanceTimersByTimeAsync(299);
  expect(requests()).toEqual([]);
  await jest.advanceTimersByTimeAsync(1);
  expect(requests()).toEqual([`PUT ${draft.scan!.id}`]);
  await jest.advanceTimersByTimeAsync(1000);
  expect(requests()).toHaveLength(1);
});

test('edits to one receipt and new photos never put off the next check of another scan', async () => {
  const edited = await createPhotoDraft(samplePhoto().uri);
  const waiting = await createPhotoDraft(samplePhoto().uri);
  await startWith();
  finish(edited.scan!.id, 'ready');
  await jest.advanceTimersByTimeAsync(2000);
  expect(readDraft(edited.id)?.receipt).not.toBeNull();
  // The next check is due 3 seconds after this one. Meanwhile someone assigns items
  // on the receipt that is in, which saves it at every change, and adds a photo.
  finish(waiting.scan!.id, 'ready');
  saveDraft(readDraft(edited.id)!);
  await jest.advanceTimersByTimeAsync(1500);
  const added = await createPhotoDraft(samplePhoto().uri);
  await jest.advanceTimersByTimeAsync(300);
  expect(requests().at(-1)).toBe(`PUT ${added.scan!.id}`);
  saveDraft(readDraft(edited.id)!);
  await jest.advanceTimersByTimeAsync(1199);
  expect(readDraft(waiting.id)?.receipt).toBeNull();
  await jest.advanceTimersByTimeAsync(1);
  expect(readDraft(waiting.id)?.receipt?.en_shop_name).toBe('Market');
  expect(requests('GET').slice(-2).sort()).toEqual(
    [`GET ${waiting.scan!.id}`, `GET ${added.scan!.id}`].sort(),
  );
});

test('a sync asked for while a photo goes up checks at once and polls from 2 seconds again', async () => {
  const waiting = await createPhotoDraft(samplePhoto().uri);
  await startWith();
  finish(waiting.scan!.id, 'processing');
  // Checked at 2 and 5 seconds, so the next check is due at 9.5 seconds.
  await jest.advanceTimersByTimeAsync(5000);
  expect(requests('GET')).toHaveLength(2);
  const release = hold('PUT');
  const added = await createPhotoDraft(samplePhoto().uri);
  await jest.advanceTimersByTimeAsync(300);
  expect(requests().at(-1)).toBe(`PUT ${added.scan!.id}`);
  // A result push arrives while that photo is still going up.
  await syncScans();
  expect(requests('GET')).toHaveLength(3);
  await jest.advanceTimersByTimeAsync(1999);
  expect(requests('GET')).toHaveLength(3);
  await jest.advanceTimersByTimeAsync(1);
  expect(requests('GET')).toEqual(Array<string>(4).fill(`GET ${waiting.scan!.id}`));
  release({ status: 500 });
  await settle();
});

test('a sync asked for during a slow delete polls from 2 seconds again after its check', async () => {
  const waiting = await createPhotoDraft(samplePhoto().uri);
  const discarded = await createPhotoDraft(samplePhoto().uri);
  await startWith();
  finish(waiting.scan!.id, 'processing');
  finish(discarded.scan!.id, 'failed');
  const checks = () => requests('GET').filter((entry) => entry === `GET ${waiting.scan!.id}`);
  // Checked at 2 and 5 seconds, so the next check is due at 9.5 seconds.
  await jest.advanceTimersByTimeAsync(5000);
  expect(checks()).toHaveLength(2);
  const release = hold('DELETE');
  removeDraft(discarded.id);
  await jest.advanceTimersByTimeAsync(300);
  expect(requests().at(-1)).toBe(`DELETE ${discarded.scan!.id}`);
  // An edit asks for one more pass of deletes, and then a result push arrives, all while
  // that delete is still unanswered and past the old check's time.
  saveDraft(readDraft(waiting.id)!);
  await jest.advanceTimersByTimeAsync(300);
  const synced = syncScans();
  await jest.advanceTimersByTimeAsync(4200);
  expect(checks()).toHaveLength(2);
  release({ status: 204 });
  await synced;
  expect(checks()).toHaveLength(3);
  await jest.advanceTimersByTimeAsync(1999);
  expect(checks()).toHaveLength(3);
  await jest.advanceTimersByTimeAsync(1);
  expect(checks()).toHaveLength(4);
});

test('a photo that keeps being refused never holds back another receipt’s result', async () => {
  const older = await createPhotoDraft(samplePhoto().uri);
  await startWith();
  finish(older.scan!.id, 'processing');
  // Drafts are visited newest first, and two made in the same millisecond have no order.
  await jest.advanceTimersByTimeAsync(500);
  server.hostDown = true;
  const newer = await createPhotoDraft(samplePhoto().uri);
  expect(await uploadScan(newer.id, 3)).toBe('busy');

  // The scan being read is still checked at its own pace, 2 seconds after its upload
  // and then never more than 10 seconds apart, through one Retry-After after another.
  await jest.advanceTimersByTimeAsync(1500);
  expect(requests('GET')).toEqual([`GET ${older.scan!.id}`]);
  expect(readDraft(older.id)?.scan?.status).toBe('processing');
  await jest.advanceTimersByTimeAsync(90_000);
  const checks = server.times.filter((_, index) => server.log[index] === `GET ${older.scan!.id}`);
  const apart = checks.slice(1).map((time, index) => time - checks[index]);
  expect(apart.slice(0, 4)).toEqual([3000, 4500, 6750, 10_000]);
  expect(Math.max(...apart)).toBe(10_000);

  // It is read, and the next of those checks picks it up: no push asks for one.
  finish(older.scan!.id, 'ready');
  await jest.advanceTimersByTimeAsync(10_000);
  expect(readDraft(older.id)?.receipt?.en_shop_name).toBe('Market');
  expect(requests('DELETE')).toEqual([`DELETE ${older.scan!.id}`]);

  // The refused photo goes up again only when each Retry-After is over.
  await jest.advanceTimersByTimeAsync(5 * 60_000);
  const sent = server.times.filter((_, index) => server.log[index] === `PUT ${newer.scan!.id}`);
  expect(sent.length).toBeGreaterThan(5);
  expect(new Set(sent.slice(1).map((time, index) => time - sent[index]))).toEqual(
    new Set([30_000]),
  );
  server.hostDown = false;
  await jest.advanceTimersByTimeAsync(30_000);
  expect(readDraft(newer.id)?.scan?.status).toBe('queued');
});

test.each(['a screen', 'the loop'])(
  'a photo %s is still sending never holds back another receipt’s result',
  async (sender) => {
    const older = await createPhotoDraft(samplePhoto().uri);
    await startWith();
    finish(older.scan!.id, 'processing');
    await jest.advanceTimersByTimeAsync(500);
    const release = hold('PUT');
    const newer = await createPhotoDraft(samplePhoto().uri);
    const sent = sender === 'a screen' ? uploadScan(newer.id, 3) : undefined;
    await jest.advanceTimersByTimeAsync(300);
    expect(requests().at(-1)).toBe(`PUT ${newer.scan!.id}`);

    // The scan being read is still checked at its own pace.
    await jest.advanceTimersByTimeAsync(1200);
    expect(requests('GET')).toEqual([`GET ${older.scan!.id}`]);
    expect(readDraft(older.id)?.scan?.status).toBe('processing');

    // It is read, and its push arrives: whoever waits on the sync has the result at once.
    finish(older.scan!.id, 'ready');
    let synced = false;
    void syncScans().then(() => (synced = true));
    await settle();
    expect(synced).toBe(true);
    expect(readDraft(older.id)?.receipt?.en_shop_name).toBe('Market');
    expect(requests().slice(-2)).toEqual([`GET ${older.scan!.id}`, `DELETE ${older.scan!.id}`]);
    expect(requests('PUT')).toHaveLength(2);

    release(accept(newer));
    await settle();
    if (sent) expect(await sent).toBe('sent');
    expect(readDraft(newer.id)?.scan?.status).toBe('queued');
  },
);

test('a scan the server no longer has never makes a check wait for the photo going up', async () => {
  const reading = await createPhotoDraft(samplePhoto().uri);
  await jest.advanceTimersByTimeAsync(1);
  const expired = await createPhotoDraft(samplePhoto().uri);
  await startWith();
  // A third photo takes minutes to go up, and meanwhile the server loses the newer scan.
  const release = hold('PUT');
  await jest.advanceTimersByTimeAsync(1);
  const slow = await createPhotoDraft(samplePhoto().uri);
  await jest.advanceTimersByTimeAsync(300);
  expect(requests().at(-1)).toBe(`PUT ${slow.scan!.id}`);
  server.scans.delete(expired.scan!.id);
  await jest.advanceTimersByTimeAsync(2000);

  // The photo has its new scan, which waits its turn to go up, and the pass that found
  // out went on to the other scan being read.
  const replaced = readDraft(expired.id)?.scan;
  expect(replaced?.id).not.toBe(expired.scan!.id);
  expect(replaced).toMatchObject({ capturedAt: expired.scan!.capturedAt, status: 'uploading' });
  expect(requests().slice(3)).toEqual([`GET ${expired.scan!.id}`, `GET ${reading.scan!.id}`]);

  // That scan is read, and its push arrives: whoever waits on the sync has the result
  // at once, with the third photo still going up.
  finish(reading.scan!.id, 'ready');
  let synced = false;
  void syncScans().then(() => (synced = true));
  await settle();
  expect(synced).toBe(true);
  expect(readDraft(reading.id)?.receipt?.en_shop_name).toBe('Market');
  expect(requests().slice(5)).toEqual([`GET ${reading.scan!.id}`, `DELETE ${reading.scan!.id}`]);

  // The lost photo goes up again when the upload lane is free.
  release(accept(slow));
  await settle();
  expect(requests().slice(7)).toEqual([`PUT ${replaced?.id}`]);
  expect(readDraft(expired.id)?.scan).toMatchObject({ id: replaced?.id, status: 'queued' });
});

test('photos go up one at a time, newest first', async () => {
  const older = await createPhotoDraft(samplePhoto().uri);
  await jest.advanceTimersByTimeAsync(1);
  const newer = await createPhotoDraft(samplePhoto().uri);
  const release = hold('PUT');
  await startWith();
  await jest.advanceTimersByTimeAsync(30_000);
  expect(requests()).toEqual([`PUT ${newer.scan!.id}`]);
  release({ status: 500 });
  await settle();
  expect(requests()).toEqual([`PUT ${newer.scan!.id}`, `PUT ${older.scan!.id}`]);
  expect(readDraft(older.id)?.scan?.status).toBe('queued');
});

test('a scan the loop just had accepted is checked while its next photo is still going up', async () => {
  const older = await createPhotoDraft(samplePhoto().uri);
  await jest.advanceTimersByTimeAsync(1);
  const newer = await createPhotoDraft(samplePhoto().uri);
  // Two photos wait, taken offline, say. The newer one is accepted at once, and the
  // older one takes minutes to go up.
  script('PUT', accept(newer));
  const release = hold('PUT');
  await startWith();
  expect(requests()).toEqual([`PUT ${newer.scan!.id}`, `PUT ${older.scan!.id}`]);
  expect(readDraft(newer.id)?.scan?.status).toBe('queued');

  // The newer receipt is read meanwhile, and its first check comes 2 seconds after it
  // was accepted, not when the loop has sent every other photo.
  finish(newer.scan!.id, 'ready');
  await jest.advanceTimersByTimeAsync(1999);
  expect(requests()).toHaveLength(2);
  await jest.advanceTimersByTimeAsync(1);
  expect(requests().slice(2)).toEqual([`GET ${newer.scan!.id}`, `DELETE ${newer.scan!.id}`]);
  expect(readDraft(newer.id)?.receipt?.en_shop_name).toBe('Market');
  expect(readDraft(older.id)?.scan?.status).toBe('uploading');

  release(accept(older));
  await settle();
  expect(readDraft(older.id)?.scan?.status).toBe('queued');
});

test.each(['the loop', 'a screen'])(
  'a photo already read when %s sends it again is saved from that answer, and its scan deleted',
  async (sender) => {
    await startWith();
    const draft = await createPhotoDraft(samplePhoto().uri);
    const scanId = draft.scan!.id;
    // Its first upload was accepted, with an answer that never reached the phone.
    const { capturedAt } = draft.scan!;
    server.scans.set(scanId, { status: 'ready', capturedAt, photo: draftPhotoUri(draft) });
    if (sender === 'a screen') expect(await uploadScan(draft.id, 3)).toBe('sent');
    else await jest.advanceTimersByTimeAsync(300);
    await settle();
    expect(readDraft(draft.id)?.receipt?.en_shop_name).toBe('Market');
    expect(requests()).toEqual([`PUT ${scanId}`, `DELETE ${scanId}`]);
    expect(pendingScanDeletes()).toEqual([]);
  },
);

test('polling stops in the background and resumes in the foreground', async () => {
  const draft = await createPhotoDraft(samplePhoto().uri);
  await startWith();
  appStateListener('background');
  await jest.advanceTimersByTimeAsync(60_000);
  expect(requests()).toEqual([`PUT ${draft.scan!.id}`]);
  finish(draft.scan!.id, 'ready');
  appStateListener('active');
  await settle();
  expect(readDraft(draft.id)?.receipt).not.toBeNull();
});

test('different bytes under a scan ID move the photo to a new scan and delete the old one', async () => {
  const draft = await createPhotoDraft(samplePhoto().uri);
  const oldScan = draft.scan!.id;
  server.scans.set(oldScan, { status: 'queued', capturedAt: '', photo: 'another photo' });
  await startWith();
  const next = readDraft(draft.id)?.scan;
  expect(next?.id).not.toBe(oldScan);
  expect(requests()).toEqual([`PUT ${oldScan}`, `PUT ${next?.id}`, `DELETE ${oldScan}`]);
  expect(dismissScanNotifications).toHaveBeenCalledWith([oldScan]);
});

test('an upload answered 410 moves the photo to a new scan without deleting the old one', async () => {
  const draft = await createPhotoDraft(samplePhoto().uri);
  const oldScan = draft.scan!.id;
  // Restored from a backup of a phone that deleted this scan.
  server.deleted.add(oldScan);
  await startWith();
  const next = readDraft(draft.id)?.scan;
  expect(next?.id).not.toBe(oldScan);
  expect(next).toMatchObject({ capturedAt: draft.scan!.capturedAt, status: 'queued' });
  expect(requests()).toEqual([`PUT ${oldScan}`, `PUT ${next?.id}`]);
  expect(pendingScanDeletes()).toEqual([]);
});

test('a conflict under the fresh scan ID is not moved again, and its upload backs off', async () => {
  const draft = await createPhotoDraft(samplePhoto().uri);
  const oldScan = draft.scan!.id;
  script('PUT', conflict);
  script('PUT', conflict);
  await startWith();
  const next = readDraft(draft.id)?.scan;
  expect(next?.id).not.toBe(oldScan);
  expect(next).toMatchObject({ capturedAt: draft.scan!.capturedAt, status: 'uploading' });
  expect(requests()).toEqual([`PUT ${oldScan}`, `PUT ${next?.id}`, `DELETE ${oldScan}`]);

  // Tried again under the same ID once its backoff is over.
  await jest.advanceTimersByTimeAsync(1999);
  expect(requests()).toHaveLength(3);
  await jest.advanceTimersByTimeAsync(1);
  expect(requests().slice(3)).toEqual([`PUT ${next?.id}`]);
  expect(readDraft(draft.id)?.scan).toMatchObject({ id: next?.id, status: 'queued' });
});

// The backend's 413: the photo is over its size limit, or its photo host refused it
// (over the plan's limit, or not an image it reads). No upload of it gets through.
test.each<[string, Answer]>([
  [
    'its photo host refused',
    { status: 413, body: { detail: 'The photo host refused this photo.' } },
  ],
  [
    'is over its size limit',
    { status: 413, body: { detail: 'The receipt photo is larger than 20971520 bytes.' } },
  ],
  ['something on the way refused', { status: 413 }],
])(
  'a photo the backend says %s is rejected, not unreadable, and never sent again',
  async (_, rejection) => {
    const draft = await createPhotoDraft(samplePhoto().uri);
    const scanId = draft.scan!.id;
    script('PUT', rejection);
    await startWith();
    // Nothing was read, so it is not a receipt that could not be read.
    expect(readDraft(draft.id)?.scan).toEqual({ ...draft.scan, status: 'rejected' });
    expect(requests()).toEqual([`PUT ${scanId}`]);

    // Nothing sends the same photo again: not the timer, a return to the app, a
    // reconnect, an inbox change, nor a screen that opens the receipt.
    await jest.advanceTimersByTimeAsync(120_000);
    appStateListener('background');
    appStateListener('active');
    goOnline(false);
    goOnline(true);
    saveDraft(readDraft(draft.id)!);
    expect(await uploadScan(draft.id, 3)).toBe('sent');
    await jest.advanceTimersByTimeAsync(120_000);
    expect(requests()).toEqual([`PUT ${scanId}`]);
    expect(readDraft(draft.id)?.scan).toEqual({ ...draft.scan, status: 'rejected' });
  },
);

test('another photo takes a rejected one’s place under a new scan, and goes up', async () => {
  const draft = await createPhotoDraft(samplePhoto().uri);
  const rejected = draft.scan!.id;
  script('PUT', { status: 413, body: { detail: 'The photo host refused this photo.' } });
  await startWith();
  expect(readDraft(draft.id)?.scan?.status).toBe('rejected');

  const smaller = new File(Paths.document, 'smaller.jpg');
  smaller.writeSync('a photo the backend takes');
  const next = await retakeScan(draft.id, smaller.uri);
  expect(next?.scan).toMatchObject({ capturedAt: draft.scan!.capturedAt, status: 'uploading' });
  expect(next?.scan?.id).not.toBe(rejected);
  await jest.advanceTimersByTimeAsync(300);
  expect(readDraft(draft.id)?.scan).toEqual({ ...next!.scan, status: 'queued' });
  expect(server.scans.get(next!.scan!.id)?.photo).toBe(draftPhotoUri(next!));
  // The backend never stored the rejected scan, and is told to forget it like any other left behind.
  expect(requests().slice(1).sort()).toEqual(
    [`DELETE ${rejected}`, `PUT ${next!.scan!.id}`].sort(),
  );
  expect(pendingScanDeletes()).toEqual([]);
});

test('Try again keeps the photo and its capture time under a new scan', async () => {
  const draft = await createPhotoDraft(samplePhoto().uri);
  const failed = { ...draft.scan!, status: 'failed' as const };
  saveDraft({ ...draft, scan: failed });
  expect(retryScan(draft.id, randomUUID())).toBeNull();
  const next = retryScan(draft.id, failed.id);
  expect(next?.scan).toMatchObject({ capturedAt: failed.capturedAt, status: 'uploading' });
  expect(next?.scan.id).not.toBe(failed.id);
  expect(pendingScanDeletes()).toEqual([failed.id]);
  expect(dismissScanNotifications).toHaveBeenCalledWith([failed.id]);
  expect(dismissScanNotifications).toHaveBeenCalledTimes(1);
  // A scan that already has its result is not tried again.
  saveDraft({ ...next!, receipt: receiptSchema.parse(receipt) });
  expect(retryScan(draft.id, next!.scan.id)).toBeNull();
});

test.each(['uploaded', 'saved before background scans'])(
  'a retake of a photo %s keeps the time the receipt was first photographed',
  async (kind) => {
    const draft = await createPhotoDraft(samplePhoto().uri, { scan: kind === 'uploaded' });
    mockExtra.verifyOfflineImport = kind !== 'uploaded';
    await startWith();
    const first = localTimestamp(draft.createdAt);
    expect(draft.scan?.capturedAt).toBe(kind === 'uploaded' ? first : undefined);

    // Retaken six hours later, in another hour of the phone's clock.
    await jest.advanceTimersByTimeAsync(6 * 60 * 60_000);
    const retaken = new File(Paths.document, 'retake.jpg');
    retaken.writeSync('second photo');
    const next = await retakeScan(draft.id, retaken.uri);
    // The inbox still lists the receipt at its first photo's time, and so does its scan.
    expect(next?.createdAt).toBe(draft.createdAt);
    expect(next?.scan?.capturedAt).toBe(first);

    // So the push, which names the time the phone sent, names the one the inbox shows,
    // and a receipt that prints no date is dated when it was first photographed.
    expect(await uploadScan(draft.id)).toBe('sent');
    expect(server.scans.get(next!.scan!.id)).toMatchObject({
      capturedAt: first,
      label: captureTimeLabel(first),
    });
    expect(captureTimeLabel(first)).not.toBe(captureTimeLabel(localTimestamp(Date.now())));
  },
);

test('a retake of a submitted or discarded receipt is refused', async () => {
  const draft = await createPhotoDraft(samplePhoto().uri);
  removeDraft(draft.id);
  expect(await retakeScan(draft.id, samplePhoto().uri)).toBeNull();
});
