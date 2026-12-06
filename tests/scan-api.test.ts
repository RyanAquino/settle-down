import { uuid } from 'expo';
import { randomUUID } from 'node:crypto';
import { Platform, Settings } from 'react-native';
import * as api from '@/utils/api';
import {
  captureTimeLabel,
  deleteScan,
  getScan,
  putPushToken,
  putScan,
  type DeleteResponse,
  type ScanResponse,
} from '@/utils/scan-api';
import { File, setupInboxFiles } from './support/inbox-files';

jest.mock('expo-file-system', () =>
  jest.requireActual<typeof import('./support/inbox-files')>('./support/inbox-files'),
);
// The iOS user defaults, as React Native's Settings reads them when the app starts.
const mockDefaults: Record<string, unknown> = {};
jest.mock('react-native/Libraries/Settings/NativeSettingsManager', () => ({
  __esModule: true,
  default: {
    getConstants: () => ({ settings: mockDefaults }),
    setValues: jest.fn(),
    deleteValues: jest.fn(),
  },
}));

const scanId = randomUUID();
const capturedAt = '2026-11-28T14:05:09+09:00';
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
const scanOut = (status: string, extra: object = {}) => ({
  scan_id: scanId,
  status,
  captured_at: capturedAt,
  receipt: null,
  ...extra,
});
// What the app keeps of an unfinished scan.
const unfinished = (status: string) => ({ scan_id: scanId, status, captured_at: capturedAt });
const answer = (status: number, body?: unknown, headers: Record<string, string> = {}) =>
  new Response(body === undefined ? null : JSON.stringify(body), { status, headers });

// The backend's refusals carry a `detail`. What else answers for its URL does not.
const unknown = { detail: 'No scan has this ID, or it expired.' };
const deleted = { detail: 'This scan was deleted.' };
const djangoPage = () =>
  new Response('<!doctype html><title>Not Found</title><h1>Not Found</h1>', {
    status: 404,
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
  });
const emptyHost = { status: 'error', code: 404, message: 'Application not found' };

type Init = RequestInit & { headers: Record<string, string> };
const calls = (fetch: jest.SpiedFunction<typeof globalThis.fetch>) =>
  fetch.mock.calls.map(([url, init]) => ({ url: url as string, ...(init as Init) }));

setupInboxFiles();
const originalToken = process.env.EXPO_PUBLIC_AUTH_TOKEN;
beforeEach(() => {
  jest.spyOn(uuid, 'v4').mockImplementation(randomUUID);
  process.env.EXPO_PUBLIC_AUTH_TOKEN = 'public-token';
});
afterEach(() => {
  for (const key of Object.keys(mockDefaults)) delete mockDefaults[key];
  process.env.EXPO_PUBLIC_AUTH_TOKEN = originalToken;
  jest.useRealTimers();
  jest.restoreAllMocks();
});

test('every scan and push-token request names this installation the same way', async () => {
  const fetch = jest
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(answer(202, scanOut('queued')))
    .mockResolvedValueOnce(answer(200, scanOut('processing')))
    .mockResolvedValueOnce(answer(204))
    .mockResolvedValueOnce(answer(204));
  // The test environment's FormData flattens files to text, so read what was appended.
  const append = jest.spyOn(FormData.prototype, 'append');

  expect(await putScan(scanId, 'file:///inbox/photo.jpg', capturedAt)).toEqual({
    kind: 'scan',
    scan: unfinished('queued'),
  });
  expect(await getScan(scanId)).toEqual({ kind: 'scan', scan: unfinished('processing') });
  expect(await deleteScan(scanId)).toEqual({ kind: 'done' });
  expect(await putPushToken('ExponentPushToken[abc]')).toEqual({ kind: 'registered' });

  const [put, get, remove, token] = calls(fetch);
  const scanUrl = `https://test.invalid/api/v1/receipts/scans/${scanId}`;
  expect([put, get, remove, token].map(({ url, method }) => [method ?? 'GET', url])).toEqual([
    ['PUT', scanUrl],
    ['GET', scanUrl],
    ['DELETE', scanUrl],
    ['PUT', 'https://test.invalid/api/v1/receipts/push-token'],
  ]);
  const installation = put.headers['X-Installation-Id'];
  expect(installation).toMatch(/^[0-9a-f-]{36}$/);
  for (const { headers } of [put, get, remove, token]) {
    expect(headers).toMatchObject({
      'X-Installation-Id': installation,
      'ngrok-skip-browser-warning': 'true',
      Authorization: 'Bearer public-token',
    });
  }

  // fetch sets the multipart boundary itself.
  expect(put.headers['Content-Type']).toBeUndefined();
  expect(put.body).toBeInstanceOf(FormData);
  const [[field, file], captured, label] = append.mock.calls;
  expect(field).toBe('file');
  expect(file).toBeInstanceOf(File);
  expect((file as unknown as File).uri).toBe('file:///inbox/photo.jpg');
  expect(captured).toEqual(['captured_at', capturedAt]);
  expect(label).toEqual(['captured_label', captureTimeLabel(capturedAt)]);

  expect(token.headers['Content-Type']).toBe('application/json');
  expect(JSON.parse(token.body as string)).toEqual({ expo_push_token: 'ExponentPushToken[abc]' });
});

test('a finished scan carries the receipt as the details screen reads it', async () => {
  jest
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(answer(200, scanOut('needs_review', { receipt })))
    .mockResolvedValueOnce(answer(200, scanOut('ready', { receipt: { total_amount: 'x' } })))
    .mockResolvedValueOnce(answer(200, scanOut('ready')));
  const result = await getScan(scanId);
  expect(result).toMatchObject({ kind: 'scan', scan: { status: 'needs_review' } });
  if (result.kind !== 'scan' || !('receipt' in result.scan)) throw new Error('No receipt');
  expect(result.scan.receipt.receipt_date).toEqual(new Date('2026-11-28T05:05:09Z'));
  expect(result.scan.receipt.receipt_items[0].discount).toBe(0);
  expect(await getScan(scanId)).toEqual({ kind: 'error' });
  expect(await getScan(scanId)).toEqual({ kind: 'error' });
});

test.each<[string, Response, ScanResponse]>([
  ['404', answer(404, unknown), { kind: 'missing' }],
  [
    '409',
    answer(409, { detail: 'A different photo was uploaded under this scan ID.' }),
    { kind: 'conflict' },
  ],
  ['410', answer(410, deleted), { kind: 'deleted' }],
  // Only the backend knows its scans: a 404, 409 or 410 without its `detail` is not its answer.
  ['404 with Django’s page for a path it does not route', djangoPage(), { kind: 'error' }],
  ['404 by a host with no app behind the URL', answer(404, emptyHost), { kind: 'error' }],
  ['409 without the backend’s detail', answer(409), { kind: 'error' }],
  ['410 without the backend’s detail', answer(410, { detail: 404 }), { kind: 'error' }],
  // Final whoever says it, and whatever it says: the backend's own size limit, its
  // photo host's refusal, or a proxy on the way with no words of the backend's at all.
  [
    '413 over the backend’s size limit',
    answer(413, { detail: 'The receipt photo is larger than 20971520 bytes.' }),
    { kind: 'rejected' },
  ],
  [
    '413 for a photo the photo host refused',
    answer(413, { detail: 'The photo host refused this photo.' }),
    { kind: 'rejected' },
  ],
  ['413 by anything on the way', answer(413), { kind: 'rejected' }],
  [
    '503 after 30 s',
    answer(503, null, { 'Retry-After': '30' }),
    { kind: 'busy', retryAfterMs: 30_000 },
  ],
  ['503 without a delay', answer(503), { kind: 'busy', retryAfterMs: 10_000 }],
  ['429 at once', answer(429, null, { 'Retry-After': '0' }), { kind: 'busy', retryAfterMs: 1000 }],
  [
    '503 after a day',
    answer(503, null, { 'Retry-After': '86400' }),
    { kind: 'busy', retryAfterMs: 600_000 },
  ],
  [
    '503 after "soon"',
    answer(503, null, { 'Retry-After': 'soon' }),
    { kind: 'busy', retryAfterMs: 10_000 },
  ],
  ['500', answer(500, scanOut('queued')), { kind: 'error' }],
  ['401', answer(401), { kind: 'error' }],
  ['202 without JSON', new Response('not json', { status: 202 }), { kind: 'error' }],
  [
    '202 for another scan',
    answer(202, scanOut('queued', { scan_id: randomUUID() })),
    { kind: 'error' },
  ],
  ['202 with an unknown status', answer(202, scanOut('archived')), { kind: 'error' }],
])('an upload answered %s is understood', async (_, response, expected) => {
  jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(response);
  expect(await putScan(scanId, 'file:///inbox/photo.jpg', capturedAt)).toEqual(expected);
});

// The backend answers a delete 204, even for a scan it never had, or 503.
test.each<[string, Response, DeleteResponse]>([
  ['204', answer(204), { kind: 'done' }],
  ['the backend’s own 404', answer(404, unknown), { kind: 'done' }],
  ['the backend’s own 410', answer(410, deleted), { kind: 'done' }],
  ['404 with Django’s page for a path it does not route', djangoPage(), { kind: 'error' }],
  ['404 by a host with no app behind the URL', answer(404, emptyHost), { kind: 'error' }],
  ['410 without the backend’s detail', answer(410), { kind: 'error' }],
  ['200, which is not the backend’s answer', answer(200, {}), { kind: 'error' }],
  [
    '503 after 5 s',
    answer(503, { detail: 'Scans cannot be deleted right now.' }, { 'Retry-After': '5' }),
    { kind: 'busy', retryAfterMs: 5000 },
  ],
  ['429 without a delay', answer(429), { kind: 'busy', retryAfterMs: 10_000 }],
  ['500', answer(500), { kind: 'error' }],
  ['401', answer(401, { detail: 'Unauthorized' }), { kind: 'error' }],
])('a delete answered %s is understood', async (_, response, expected) => {
  jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(response);
  expect(await deleteScan(scanId)).toEqual(expected);
});

test('Retry-After may be an HTTP date', async () => {
  jest.useFakeTimers({ now: new Date('2026-11-28T05:00:00Z') });
  jest
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(answer(429, null, { 'Retry-After': 'Sat, 28 Nov 2026 05:01:30 GMT' }));
  expect(await getScan(scanId)).toEqual({ kind: 'busy', retryAfterMs: 90_000 });
});

test('the server ID may differ in case only', async () => {
  jest
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(answer(200, scanOut('queued', { scan_id: scanId.toUpperCase() })));
  expect(await getScan(scanId)).toMatchObject({ kind: 'scan' });
});

test('a request with no answer gives up after its timeout', async () => {
  jest.useFakeTimers();
  const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(
    (_, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      }),
  );
  const check = getScan(scanId);
  const upload = putScan(scanId, 'file:///inbox/photo.jpg', capturedAt);
  await jest.advanceTimersByTimeAsync(15_000);
  expect(await check).toEqual({ kind: 'error' });
  await jest.advanceTimersByTimeAsync(45_000);
  expect(await upload).toEqual({ kind: 'error' });
  expect(fetch).toHaveBeenCalledTimes(2);
});

test('an answer that stalls after its headers is given up on at the same time limit', async () => {
  jest.useFakeTimers();
  // fetch resolves when the headers arrive. This body never does, and its read
  // never settles either, not even once the request is cancelled.
  const signals: AbortSignal[] = [];
  jest.spyOn(globalThis, 'fetch').mockImplementation((_, init) => {
    signals.push(init!.signal!);
    return Promise.resolve({
      status: 200,
      ok: true,
      headers: new Headers(),
      json: () => new Promise(() => {}),
    } as Response);
  });
  let check: unknown = 'waiting';
  let upload: unknown = 'waiting';
  void getScan(scanId).then((answer) => (check = answer));
  void putScan(scanId, 'file:///inbox/photo.jpg', capturedAt).then((answer) => (upload = answer));
  await jest.advanceTimersByTimeAsync(14_999);
  expect([check, upload]).toEqual(['waiting', 'waiting']);

  await jest.advanceTimersByTimeAsync(1);
  expect([check, upload]).toEqual([{ kind: 'error' }, 'waiting']);
  // The request is cancelled too, so no connection is left waiting for that body.
  expect(signals.map((signal) => signal.aborted)).toEqual([true, false]);

  await jest.advanceTimersByTimeAsync(45_000);
  expect(upload).toEqual({ kind: 'error' });
  expect(signals[1].aborted).toBe(true);
});

test('an answer that arrives in time leaves no time limit running', async () => {
  jest.useFakeTimers();
  jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(answer(200, scanOut('queued')));
  expect(await getScan(scanId)).toMatchObject({ kind: 'scan' });
  expect(jest.getTimerCount()).toBe(0);
});

test('a large photo gets as long as a slow uplink needs before its upload gives up', async () => {
  jest.useFakeTimers();
  // A full-quality 8 MiB photo needs 128 seconds at 64 KiB a second, plus 60 for the answer.
  jest.spyOn(File.prototype, 'size', 'get').mockReturnValue(8 * 1024 * 1024);
  let aborted = false;
  jest.spyOn(globalThis, 'fetch').mockImplementation(
    (_, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          aborted = true;
          reject(new Error('aborted'));
        });
      }),
  );
  const upload = putScan(scanId, 'file:///inbox/photo.jpg', capturedAt);
  await jest.advanceTimersByTimeAsync(187_999);
  expect(aborted).toBe(false);
  await jest.advanceTimersByTimeAsync(1);
  expect(await upload).toEqual({ kind: 'error' });
});

// The backend has the photo only once the phone has sent all of it, which takes a
// 6 MiB photo 96 seconds at 64 KiB a second, and answers after hosting it.
test.each([
  ['could not reach Cloudinary in four tries of 5 seconds', 20],
  ['then waited 30 seconds for Cloudinary to answer', 50],
  ['then waited 5 more for Redis', 55],
])('a slow upload still gets the 503 of a backend that %s', async (_, seconds) => {
  jest.useFakeTimers();
  jest.spyOn(File.prototype, 'size', 'get').mockReturnValue(6 * 1024 * 1024);
  const answered = (96 + seconds) * 1000;
  jest.spyOn(globalThis, 'fetch').mockImplementation(
    (_url, init) =>
      new Promise((resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        setTimeout(() => resolve(answer(503, null, { 'Retry-After': '30' })), answered);
      }),
  );
  const upload = putScan(scanId, 'file:///inbox/photo.jpg', capturedAt);
  await jest.advanceTimersByTimeAsync(answered);
  // Told to wait, the app sends the photo again after 30 seconds, not after 2.
  expect(await upload).toEqual({ kind: 'busy', retryAfterMs: 30_000 });
});

test('network failures and refusals leave deletes and tokens for later', async () => {
  jest
    .spyOn(globalThis, 'fetch')
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(answer(422))
    .mockRejectedValueOnce(new Error('offline'))
    .mockRejectedValueOnce(new Error('offline'));
  expect(await deleteScan(scanId)).toEqual({ kind: 'error' });
  expect(await putPushToken('ExponentPushToken[abc]')).toEqual({ kind: 'error' });
  expect(await putPushToken('ExponentPushToken[abc]')).toEqual({ kind: 'error' });
  expect(await getScan(scanId)).toEqual({ kind: 'error' });
});

test.each([503, 429])(
  'a push token answered %i is to be sent again after its Retry-After',
  async (status) => {
    jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        answer(status, { detail: 'Try again shortly.' }, { 'Retry-After': '5' }),
      )
      .mockResolvedValueOnce(answer(status));
    expect(await putPushToken('ExponentPushToken[abc]')).toEqual({
      kind: 'busy',
      retryAfterMs: 5000,
    });
    // With no Retry-After, ten seconds, as for a scan.
    expect(await putPushToken('ExponentPushToken[abc]')).toEqual({
      kind: 'busy',
      retryAfterMs: 10_000,
    });
  },
);

test('a build without a backend URL makes no requests', async () => {
  jest.replaceProperty(api, 'apiBaseUrl', undefined);
  const fetch = jest.spyOn(globalThis, 'fetch');
  expect(await putScan(scanId, 'file:///inbox/photo.jpg', capturedAt)).toEqual({ kind: 'error' });
  expect(await getScan(scanId)).toEqual({ kind: 'error' });
  expect(await deleteScan(scanId)).toEqual({ kind: 'error' });
  expect(await putPushToken('ExponentPushToken[abc]')).toEqual({ kind: 'error' });
  expect(fetch).not.toHaveBeenCalled();
});

test('the capture time label follows the phone’s own clock, as the push shows it', () => {
  const format = jest
    .spyOn(Date.prototype, 'toLocaleTimeString')
    .mockReturnValueOnce(' 2:05\u202fPM ')
    .mockReturnValueOnce('14:05')
    .mockReturnValueOnce('2:05\nPM' + 'x'.repeat(40));
  expect(captureTimeLabel(capturedAt)).toBe('2:05\u202fPM');
  expect(captureTimeLabel(capturedAt)).toBe('14:05');
  // Never more than the one short line the backend accepts.
  expect(captureTimeLabel(capturedAt)).toBe('2:05PM' + 'x'.repeat(26));
  // The phone's locale and clock, hours and minutes only.
  expect(format).toHaveBeenCalledWith(undefined, { hour: 'numeric', minute: '2-digit' });
  expect(format.mock.contexts[0]).toEqual(new Date(capturedAt));
});

test.each([
  ['AppleICUForce24HourTime', false],
  ['AppleICUForce12HourTime', true],
])('an iPhone’s 24-Hour Time switch (%s) sets the label’s clock over its locale', (key, hour12) => {
  // Hermes reads the clock from the locale alone, so en-US with the switch on would
  // still say 1:44 AM while the phone shows 01:44.
  mockDefaults[key] = true;
  const format = jest.spyOn(Date.prototype, 'toLocaleTimeString');
  captureTimeLabel(capturedAt);
  expect(format).toHaveBeenCalledWith(undefined, { hour: 'numeric', minute: '2-digit', hour12 });
});

test('without an override, or off iOS, the label follows the locale’s own clock', () => {
  const format = jest.spyOn(Date.prototype, 'toLocaleTimeString');
  captureTimeLabel(capturedAt);
  expect(format.mock.lastCall?.[1]).toStrictEqual({ hour: 'numeric', minute: '2-digit' });
  // Settings is iOS only, and warns when read anywhere else.
  mockDefaults.AppleICUForce24HourTime = true;
  const warn = jest.spyOn(console, 'warn');
  jest.replaceProperty(Platform, 'OS', 'android');
  captureTimeLabel(capturedAt);
  expect(format.mock.lastCall?.[1]).toStrictEqual({ hour: 'numeric', minute: '2-digit' });
  expect(warn).not.toHaveBeenCalled();
});

test('a binary without the settings module still gets a label in the locale’s clock', () => {
  jest.spyOn(Settings, 'get').mockImplementation(() => {
    throw new Error('SettingsManager could not be found');
  });
  const format = jest.spyOn(Date.prototype, 'toLocaleTimeString').mockReturnValue('1:44 AM');
  expect(captureTimeLabel(capturedAt)).toBe('1:44 AM');
  expect(format.mock.lastCall?.[1]).toStrictEqual({ hour: 'numeric', minute: '2-digit' });
});

test('without a label it can show, an upload leaves it to the backend’s HH:MM', async () => {
  jest.spyOn(Date.prototype, 'toLocaleTimeString').mockImplementation(() => {
    throw new RangeError('no locale data');
  });
  expect(captureTimeLabel(capturedAt)).toBeUndefined();
  expect(captureTimeLabel('not a time')).toBeUndefined();
  jest.spyOn(globalThis, 'fetch').mockResolvedValue(answer(202, scanOut('queued')));
  const append = jest.spyOn(FormData.prototype, 'append');
  await putScan(scanId, 'file:///inbox/photo.jpg', capturedAt);
  expect(append.mock.calls.map(([field]) => field)).toEqual(['file', 'captured_at']);
});
