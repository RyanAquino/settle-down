import { act, render, screen } from '@testing-library/react-native';
import { uuid } from 'expo';
import { randomUUID } from 'node:crypto';
import NetInfo from '@react-native-community/netinfo';
import { AppState } from 'react-native';
import ReceiptInboxScreen from '@/app/inbox';
import { createPhotoDraft } from '@/utils/receipt-inbox';
import { startScanSync, uploadScan } from '@/utils/scan-sync';
import { samplePhoto, setupInboxFiles } from './support/inbox-files';

// The inbox's Uploading and Waiting to upload labels with nothing faked between the
// screen and the sync loop: the real inbox, compiled as on a device, over the real loop,
// the real scan client and the real drafts. Whether a photo waits is in no draft, so
// the row changes only if the loop tells its listeners and the screen renders its rows
// again when told. Only the phone is faked: its files, its connection and the backend.

jest.mock('expo-constants', () => ({ __esModule: true, default: { expoConfig: null } }));
jest.mock('expo-file-system', () =>
  jest.requireActual<typeof import('./support/inbox-files')>('./support/inbox-files'),
);
jest.mock('@react-native-community/netinfo', () => ({
  __esModule: true,
  default: { addEventListener: jest.fn(), fetch: jest.fn() },
}));
jest.mock('@/utils/scan-notifications', () => ({ dismissScanNotifications: jest.fn() }));
jest.mock('@/utils/receipt-reminders', () => ({ scheduleVerificationReceiptReminder: jest.fn() }));
jest.mock('@/utils/receipt-reminder-lifecycle', () => ({
  subscribeReminderPermission: () => () => {},
  getReminderPermissionSnapshot: () => 'undetermined',
  openReminderSettings: jest.fn(),
}));
jest.mock('expo-router', () => ({
  useLocalSearchParams: () => ({}),
  router: { push: jest.fn() },
  useFocusEffect: (effect: () => void) => {
    const { useEffect } = jest.requireActual<typeof import('react')>('react');
    useEffect(effect, [effect]);
  },
}));
jest.mock('react-native-safe-area-context', () => ({
  SafeAreaView: jest.requireActual<typeof import('react-native')>('react-native').View,
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 34, left: 0 }),
}));

// A backend that accepts every photo unless a test scripts its answer or holds it.
type Answer = { status: number; retryAfter?: string };
const backend = {
  // The answers to the next uploads, in the order they are sent.
  answers: [] as (Answer | Promise<Answer>)[],
  uploads: 0,
};
const held = new Set<(answer: Answer) => void>();
// The next upload stays on its way until the test answers it.
function holdUpload() {
  let answer!: (answer: Answer) => void;
  backend.answers.push(new Promise<Answer>((resolve) => (answer = resolve)));
  held.add(answer);
  return answer;
}
const refused: Answer = { status: 503, retryAfter: '30' };

let stop: () => void = () => {};
const advance = (ms: number) => act(() => jest.advanceTimersByTimeAsync(ms));
const answer = (upload: (answer: Answer) => void, given: Answer) =>
  act(async () => {
    upload(given);
    await jest.advanceTimersByTimeAsync(0);
  });
// The app as it runs: the loop started at launch, and the inbox opened over it.
async function openInbox() {
  stop = startScanSync();
  await render(<ReceiptInboxScreen />);
  await advance(0);
}
// Where the inbox says each photo stands, in the order it lists them: newest first.
const labels = () =>
  screen
    .getAllByRole('button')
    .map((button) => button.props.accessibilityLabel as string)
    .filter((label) => label.endsWith(', Receipt photo'))
    .map((label) => label.replace(', Receipt photo', ''));

setupInboxFiles();
beforeEach(() => {
  jest.useFakeTimers({ now: new Date('2026-11-28T05:00:00Z') });
  jest.spyOn(uuid, 'v4').mockImplementation(randomUUID);
  backend.answers.length = 0;
  backend.uploads = 0;
  AppState.currentState = 'active';
  jest.spyOn(AppState, 'addEventListener').mockReturnValue({ remove: jest.fn() });
  jest.mocked(NetInfo.addEventListener).mockReturnValue(jest.fn());
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const scanId = (input as string).split('/scans/')[1];
    let given: Answer = { status: 200 };
    if (init?.method === 'PUT') {
      backend.uploads++;
      given = await (backend.answers.shift() ?? { status: 202 });
    }
    const body =
      given.status < 300
        ? { scan_id: scanId, status: 'queued', captured_at: '2026-11-28T14:00:00+09:00' }
        : { detail: 'The photo cannot be stored right now.' };
    return new Response(JSON.stringify(body), {
      status: given.status,
      headers: given.retryAfter ? { 'Retry-After': given.retryAfter } : undefined,
    });
  });
});
afterEach(async () => {
  stop();
  stop = () => {};
  // An upload a failed test left unanswered would keep the loop's upload lane busy,
  // and fail the tests after it.
  for (const upload of held) upload({ status: 500 });
  held.clear();
  await advance(0);
  jest.useRealTimers();
  jest.restoreAllMocks();
});

test('a failed upload reads Waiting to upload, then Uploading for as long as its retry takes', async () => {
  await createPhotoDraft(samplePhoto().uri);
  const first = holdUpload();
  await openInbox();
  expect(backend.uploads).toBe(1);
  expect(labels()).toEqual(['Uploading']);

  await answer(first, { status: 500 });
  expect(labels()).toEqual(['Waiting to upload']);

  // The retry goes up after its backoff, and takes a minute on a slow uplink.
  const retry = holdUpload();
  await advance(1999);
  expect(labels()).toEqual(['Waiting to upload']);
  await advance(1);
  expect(backend.uploads).toBe(2);
  expect(labels()).toEqual(['Uploading']);
  await advance(60_000);
  expect(labels()).toEqual(['Uploading']);

  await answer(retry, { status: 202 });
  expect(labels()).toEqual(['Reading']);
});

test('a refused upload reads Waiting to upload until its Retry-After is over, then Uploading as it is sent again', async () => {
  await createPhotoDraft(samplePhoto().uri);
  const first = holdUpload();
  await openInbox();
  expect(labels()).toEqual(['Uploading']);

  await answer(first, refused);
  expect(labels()).toEqual(['Waiting to upload']);
  await advance(29_999);
  expect(backend.uploads).toBe(1);
  expect(labels()).toEqual(['Waiting to upload']);

  const retry = holdUpload();
  await advance(1);
  expect(backend.uploads).toBe(2);
  expect(labels()).toEqual(['Uploading']);

  await answer(retry, { status: 202 });
  expect(labels()).toEqual(['Reading']);
});

test('a Retry-After that ends with no request to mark it still ends the wait on screen', async () => {
  const older = await createPhotoDraft(samplePhoto().uri);
  // Drafts are listed newest first, and two made in the same millisecond have no order.
  await jest.advanceTimersByTimeAsync(1);
  await createPhotoDraft(samplePhoto().uri);
  // The loop sends the newer photo first, which takes minutes on this uplink.
  const slow = holdUpload();
  await openInbox();
  expect(backend.uploads).toBe(1);
  expect(labels()).toEqual(['Uploading', 'Uploading']);

  // A screen sends the older photo meanwhile, and the backend refuses it.
  backend.answers.push(refused);
  await act(async () => {
    expect(await uploadScan(older.id)).toBe('busy');
  });
  expect(labels()).toEqual(['Uploading', 'Waiting to upload']);

  // The wait is over while the newer photo is still going up. Nothing is sent and no
  // draft is written at that moment, and the older photo is next in line again.
  await advance(29_999);
  expect(labels()).toEqual(['Uploading', 'Waiting to upload']);
  await advance(1);
  expect(backend.uploads).toBe(2);
  expect(labels()).toEqual(['Uploading', 'Uploading']);

  await answer(slow, { status: 202 });
  expect(backend.uploads).toBe(3);
  expect(labels()).toEqual(['Reading', 'Reading']);
});
