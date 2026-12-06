import {
  act,
  renderRouter,
  screen,
  waitFor,
  type RenderRouterResult,
} from 'expo-router/testing-library';
import { userEvent } from '@testing-library/react-native';
import { router } from 'expo-router';
import { uuid } from 'expo';
import { randomUUID } from 'node:crypto';
import NetInfo from '@react-native-community/netinfo';
import { Alert, AppState, Text } from 'react-native';
import type * as Notifications from 'expo-notifications';
import { createPhotoDraft, listDrafts, readDraft, saveDraft } from '@/utils/receipt-inbox';
import { receiptSchema } from '@/utils/receipt';
import { prepareScan } from '@/utils/scan-request';
import { uploadScan } from '@/utils/scan-sync';
import RootLayout from '../app/_layout';
import LoadingScreen from '../app/loading';
import ReceiptDetailsScreen from '../app/receipt-details';
import { disk, samplePhoto, setupInboxFiles } from './support/inbox-files';

// Scan-result pushes against the app as it runs: the real root layout, notification
// lifecycle, waiting screen and details screen under the real router. Only the phone
// is faked (its notifications, files and network), and the sync loop, whose answers
// the tests save into the drafts themselves.

const mockPhone = {
  handler: null as Notifications.NotificationHandler | null,
  tapped: null as ((response: Notifications.NotificationResponse) => void) | null,
  // What Notification Center lists.
  delivered: [] as Notifications.Notification[],
  // The tap that started the app, until the app has taken it.
  launchedBy: null as Notifications.NotificationResponse | null,
};
jest.mock('expo-notifications', () => ({
  DEFAULT_ACTION_IDENTIFIER: 'open',
  IosAuthorizationStatus: { PROVISIONAL: 3, EPHEMERAL: 4 },
  AndroidImportance: { DEFAULT: 3, NONE: 0 },
  SchedulableTriggerInputTypes: { DATE: 'date', CALENDAR: 'calendar' },
  setNotificationHandler: (handler: Notifications.NotificationHandler | null) => {
    mockPhone.handler = handler;
  },
  addNotificationResponseReceivedListener: (
    listener: (response: Notifications.NotificationResponse) => void,
  ) => {
    mockPhone.tapped = listener;
    return { remove: () => {} };
  },
  getLastNotificationResponse: () => mockPhone.launchedBy,
  clearLastNotificationResponse: () => {
    mockPhone.launchedBy = null;
  },
  getPresentedNotificationsAsync: () => Promise.resolve([...mockPhone.delivered]),
  dismissNotificationAsync: (identifier: string) => {
    mockPhone.delivered = mockPhone.delivered.filter(
      ({ request }) => request.identifier !== identifier,
    );
    return Promise.resolve();
  },
}));
// Push tokens have their own launch test; a native build registers none.
jest.mock('expo', () => ({
  ...jest.requireActual<typeof import('expo')>('expo'),
  isRunningInExpoGo: () => false,
}));
jest.mock('expo-constants', () => ({
  get expoConfig() {
    return { extra: {} };
  },
}));
jest.mock('expo-file-system', () =>
  jest.requireActual<typeof import('./support/inbox-files')>('./support/inbox-files'),
);
jest.mock('@/utils/permissions', () => ({
  requestPermissionsOnce: () => Promise.resolve(),
  subscribeToPermissionRequest: () => () => {},
}));
jest.mock('@/utils/receipt-reminders', () => ({
  ...jest.requireActual<typeof import('@/utils/receipt-reminders')>('@/utils/receipt-reminders'),
  getReceiptReminderPermission: () => Promise.resolve('enabled'),
  syncReceiptReminders: () => Promise.resolve(),
}));
jest.mock('@/utils/scan-sync', () => ({
  ...jest.requireActual<typeof import('@/utils/scan-sync')>('@/utils/scan-sync'),
  startScanSync: () => () => {},
  uploadScan: jest.fn(),
  syncScans: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('@react-native-community/netinfo', () => ({
  __esModule: true,
  default: { fetch: jest.fn(), addEventListener: jest.fn(() => () => {}) },
}));
jest.mock('@react-native-community/datetimepicker', () => () => null);
jest.mock('../app/camera', () => {
  const { Text } = jest.requireActual<typeof import('react-native')>('react-native');
  return { __esModule: true, default: () => <Text>Camera</Text> };
});

const receipt = (shop: string) =>
  receiptSchema.parse({
    receipt_items: [
      { english_name: 'Tea', japanese_name: 'お茶', item_order: 1, cost: 100, quantity: 1 },
    ],
    en_shop_name: shop,
    jp_shop_name: '店',
    tax_percentage: 0,
    total_amount: 100,
    receipt_date: '2026-11-16T00:00:00Z',
  });

const routes = {
  _layout: RootLayout,
  index: () => <Text>Home</Text>,
  loading: LoadingScreen,
  inbox: () => <Text>Inbox</Text>,
  'receipt-details': ReceiptDetailsScreen,
};

const push = (scanId: string, status = 'ready') =>
  ({
    date: 456,
    request: {
      identifier: `push-${scanId}`,
      trigger: { type: 'push' },
      content: {
        title: 'Receipt ready',
        body: 'Your receipt is ready to split.',
        data: { type: 'scan-result', scanId, status },
      },
    },
  }) as unknown as Notifications.Notification;
const listed = () => mockPhone.delivered.map(({ request }) => request.identifier);
const tap = (notification: Notifications.Notification) =>
  act(() => mockPhone.tapped!({ actionIdentifier: 'open', notification }));

// A push arrives as on iOS: the app decides how it shows while it is in front, and the
// phone shows it by itself otherwise. Returns whether a banner dropped over the app.
async function arrive(notification: Notifications.Notification) {
  const behavior =
    AppState.currentState === 'active'
      ? await mockPhone.handler!.handleNotification(notification)
      : { shouldShowBanner: false, shouldShowList: true };
  if (behavior.shouldShowList) mockPhone.delivered.push(notification);
  await act(async () => {});
  return behavior.shouldShowBanner;
}

let appState: jest.SpiedFunction<typeof AppState.addEventListener>;
let alert: jest.SpiedFunction<typeof Alert.alert>;
async function leaveApp() {
  AppState.currentState = 'background';
  await act(() => appState.mock.lastCall![1]('background'));
}
async function comeBack() {
  AppState.currentState = 'active';
  await act(() => appState.mock.lastCall![1]('active'));
}

let view: RenderRouterResult;
// The root stack's screens, bottom first, each receipt's details by its draft.
function history() {
  type State = { routes: { name: string; params?: { draftId?: string }; state?: State }[] };
  let state = view.getRouterState() as State;
  while (state.routes.length === 1 && state.routes[0].state) state = state.routes[0].state;
  return state.routes.map(({ name, params }) =>
    name === 'receipt-details' ? `details ${params?.draftId}` : name,
  );
}

setupInboxFiles();
const previousState = AppState.currentState;
beforeEach(() => {
  AppState.currentState = 'active';
  appState = jest.spyOn(AppState, 'addEventListener');
  mockPhone.delivered = [];
  mockPhone.launchedBy = null;
  jest.spyOn(uuid, 'v4').mockImplementation(randomUUID);
  alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  // The details screen finds no Settle Up groups.
  jest
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue({ ok: true, json: () => Promise.resolve({ items: [] }) } as Response);
  jest
    .mocked(NetInfo.fetch)
    .mockResolvedValue({ isConnected: true } as Awaited<ReturnType<typeof NetInfo.fetch>>);
  jest.mocked(uploadScan).mockResolvedValue('sent');
});
afterEach(() => {
  AppState.currentState = previousState;
  jest.restoreAllMocks();
});

// Receipt A on its waiting screen, being read, with receipt B scanned earlier.
async function waitOnA() {
  const b = await createPhotoDraft(samplePhoto().uri);
  saveDraft({ ...b, receipt: receipt('Shop B') });
  view = await renderRouter(routes, { initialUrl: '/' });
  await act(() => router.push(prepareScan({ photoUri: samplePhoto().uri })));
  await waitFor(() => expect(uploadScan).toHaveBeenCalled());
  const a = listDrafts().find((draft) => draft.id !== b.id)!;
  await act(() => saveDraft({ ...a, scan: { ...a.scan!, status: 'queued' } }));
  expect(screen.getByText('Reading receipt')).toBeOnTheScreen();
  return { a: { id: a.id, scanId: a.scan!.id }, b: { id: b.id, scanId: b.scan!.id } };
}
// The sync loop saves a result into its draft.
const saveResult = (draftId: string, shop: string) =>
  act(() => saveDraft({ ...readDraft(draftId)!, receipt: receipt(shop) }));
const back = () => act(() => router.back());

test('a push for the receipt on screen is not shown or listed, on its waiting screen or on its details', async () => {
  const { a, b } = await waitOnA();
  expect(await arrive(push(a.scanId))).toBe(false);
  expect(listed()).toEqual([]);

  // A poll saves the result before the push arrives, so the details are already open.
  await saveResult(a.id, 'Shop A');
  await waitFor(() => expect(screen.getByText('Shop A')).toBeOnTheScreen());
  expect(history()).toEqual(['index', `details ${a.id}`]);
  expect(await arrive(push(a.scanId))).toBe(false);
  expect(listed()).toEqual([]);

  // Another receipt's push still shows over it.
  expect(await arrive(push(b.scanId))).toBe(true);
  expect(listed()).toEqual([`push-${b.scanId}`]);
});

// The poll is ahead of the push by a second or two, in which the phone can be locked.
test.each([
  [
    'waiting screen',
    'failed',
    async (draftId: string) => {
      const draft = readDraft(draftId)!;
      await act(() => saveDraft({ ...draft, scan: { ...draft.scan!, status: 'failed' } }));
      expect(screen.getByText('Couldn’t finish scanning')).toBeOnTheScreen();
    },
  ],
  [
    'details',
    'ready',
    async (draftId: string) => {
      await saveResult(draftId, 'Shop A');
      await waitFor(() => expect(screen.getByText('Shop A')).toBeOnTheScreen());
    },
  ],
] as const)(
  'a push shown while the app was away is cleared on return to its receipt’s %s',
  async (_, status, showResult) => {
    const { a, b } = await waitOnA();
    await showResult(a.id);
    await leaveApp();
    await arrive(push(a.scanId, status));
    await arrive(push(b.scanId));
    expect(listed()).toEqual([`push-${a.scanId}`, `push-${b.scanId}`]);
    await comeBack();
    expect(listed()).toEqual([`push-${b.scanId}`]);
  },
);

// A tap on B's push puts B's details over A's waiting screen. What A's own push, or
// the inbox, then does to the history, and where Back leads from A's details.
describe('a receipt opened while another screen covers its waiting screen', () => {
  async function coverWithB() {
    const drafts = await waitOnA();
    await tap(push(drafts.b.scanId));
    expect(history()).toEqual(['index', 'loading', `details ${drafts.b.id}`]);
    expect(screen.getByText('Shop B')).toBeOnTheScreen();
    return drafts;
  }
  // A's details show once: Back leads to B's details, then home, and never to A again.
  async function expectOnceThenBack({ a, b }: Awaited<ReturnType<typeof waitOnA>>) {
    await waitFor(() => expect(screen.getByText('Shop A')).toBeOnTheScreen());
    expect(history()).toEqual(['index', `details ${b.id}`, `details ${a.id}`]);
    await back();
    expect(history()).toEqual(['index', `details ${b.id}`]);
    expect(screen.getByText('Shop B')).toBeOnTheScreen();
    await back();
    expect(history()).toEqual(['index']);
    expect(screen.getByText('Home')).toBeOnTheScreen();
  }

  test('its push tapped before the result is saved shows its details once', async () => {
    const drafts = await coverWithB();
    await tap(push(drafts.a.scanId));
    // A second waiting screen fetches the result; the first is still under B's details.
    expect(history()).toEqual(['index', 'loading', `details ${drafts.b.id}`, 'loading']);
    await saveResult(drafts.a.id, 'Shop A');
    await expectOnceThenBack(drafts);
  });

  test('its push tapped after the result was saved opens over the other receipt, not in its place', async () => {
    const drafts = await coverWithB();
    await saveResult(drafts.a.id, 'Shop A');
    expect(history()).toEqual(['index', 'loading', `details ${drafts.b.id}`]);
    await tap(push(drafts.a.scanId));
    await expectOnceThenBack(drafts);
  });

  test('opening it from the inbox shows its details once too', async () => {
    const drafts = await coverWithB();
    await saveResult(drafts.a.id, 'Shop A');
    // As the inbox opens a scanned receipt.
    await act(() =>
      router.push({ pathname: '/receipt-details', params: { draftId: drafts.a.id } }),
    );
    await expectOnceThenBack(drafts);
  });

  test('a result nobody opened meanwhile still opens once its waiting screen is back', async () => {
    const { a } = await coverWithB();
    await saveResult(a.id, 'Shop A');
    await back();
    await waitFor(() => expect(screen.getByText('Shop A')).toBeOnTheScreen());
    expect(history()).toEqual(['index', `details ${a.id}`]);
  });
});

test('a tap for a receipt whose details are further down the history leaves it one details screen', async () => {
  const { a, b } = await waitOnA();
  await saveResult(a.id, 'Shop A');
  await waitFor(() => expect(screen.getByText('Shop A')).toBeOnTheScreen());
  await tap(push(b.scanId));
  expect(history()).toEqual(['index', `details ${a.id}`, `details ${b.id}`]);

  // Two details screens of one receipt would each edit it, and could each submit it.
  await tap(push(a.scanId));
  expect(history()).toEqual(['index', `details ${b.id}`, `details ${a.id}`]);
  expect(screen.getByText('Shop A')).toBeOnTheScreen();
  await back();
  expect(screen.getByText('Shop B')).toBeOnTheScreen();
  await back();
  expect(screen.getByText('Home')).toBeOnTheScreen();
});

// The phone hands a tap that started the app over at launch, before any screen is up.
describe('a tap that starts the app', () => {
  const launchBy = (notification: Notifications.Notification) => {
    mockPhone.launchedBy = { actionIdentifier: 'open', notification };
  };

  test('opens a scanned receipt’s details over the home screen', async () => {
    const draft = await createPhotoDraft(samplePhoto().uri);
    saveDraft({ ...draft, receipt: receipt('Shop B') });
    launchBy(push(draft.scan!.id));
    view = await renderRouter(routes, { initialUrl: '/' });
    await waitFor(() => expect(screen.getByText('Shop B')).toBeOnTheScreen());
    expect(history()).toEqual(['index', `details ${draft.id}`]);
    expect(mockPhone.launchedBy).toBeNull();
    await back();
    expect(history()).toEqual(['index']);
    expect(screen.getByText('Home')).toBeOnTheScreen();
  });

  test('opens the waiting screen of a receipt still being read, which shows the result once', async () => {
    const draft = await createPhotoDraft(samplePhoto().uri);
    saveDraft({ ...draft, scan: { ...draft.scan!, status: 'queued' } });
    launchBy(push(draft.scan!.id));
    view = await renderRouter(routes, { initialUrl: '/' });
    await waitFor(() => expect(screen.getByText('Reading receipt')).toBeOnTheScreen());
    expect(history()).toEqual(['index', 'loading']);
    await saveResult(draft.id, 'Shop C');
    await waitFor(() => expect(screen.getByText('Shop C')).toBeOnTheScreen());
    expect(history()).toEqual(['index', `details ${draft.id}`]);
  });
});

const group = { id: 'home', name: 'House', currency: 'JPY' };
const members = [
  { id: 'aya', name: 'Aya' },
  { id: 'ren', name: 'Ren' },
];
// A's details with a group, its members, a payer and every item assigned, so each sheet
// can open and the receipt can be synced.
async function openDetailsOfA() {
  jest.mocked(globalThis.fetch).mockImplementation((url) =>
    Promise.resolve({
      ok: true,
      json: () =>
        Promise.resolve({ items: (url as string).includes('/users/') ? members : [group] }),
    } as Response),
  );
  const drafts = await waitOnA();
  await act(() =>
    saveDraft({
      ...readDraft(drafts.a.id)!,
      receipt: {
        ...receipt('Shop A'),
        reconciliation: { status: 'reconciled', difference: 0 },
      },
      edits: {
        costs: {},
        tax: '0',
        date: '2026-11-16T00:00:00.000Z',
        group,
        members,
        payer: 'aya',
        assignments: { 1: 'shared' },
      },
    }),
  );
  await waitFor(() => expect(screen.getByTestId('show-my-share')).toBeEnabled());
  return drafts;
}

// A tap opens its receipt over the one on screen, whose details stay underneath with
// whatever sheet they had open. React Native keeps a modal up while its screen is only
// covered, so that sheet would show over the other receipt.
describe('a sheet left open on a receipt’s details', () => {
  // Mounted at all: a covered screen's sheet is still up on a phone.
  const mounted = { includeHiddenElements: true };

  // Every sheet the details have: what opens it, and something only it shows.
  test.each([
    [
      'photo',
      () => screen.getByText('View receipt'),
      () => screen.queryByText('Receipt photo', mounted),
    ],
    [
      'share preview',
      () => screen.getByTestId('show-my-share'),
      () => screen.queryByTestId('share-receipt-breakdown', mounted),
    ],
    [
      'group picker',
      () => screen.getByTestId('receipt-group'),
      () => screen.queryByText('Select group', mounted),
    ],
    [
      'date picker',
      () => screen.getByTestId('receipt-date'),
      () => screen.queryByText('Receipt date', mounted),
    ],
    [
      'item split',
      () => screen.getByTestId('item-1-split'),
      () => screen.queryByTestId('split-done', mounted),
    ],
    [
      'discount editor',
      () => screen.getByTestId('add-adjustment'),
      () => screen.queryByTestId('adjustment-done', mounted),
    ],
  ])('closes when a tap opens another receipt over it: the %s', async (_, opener, sheet) => {
    const { a, b } = await openDetailsOfA();
    await userEvent.setup().press(opener());
    expect(sheet()).toBeOnTheScreen();

    await tap(push(b.scanId));
    await waitFor(() => expect(screen.getByText('Shop B')).toBeOnTheScreen());
    expect(history()).toEqual(['index', `details ${a.id}`, `details ${b.id}`]);
    expect(sheet()).toBeNull();

    // Back on its own receipt, the sheet stays closed until it is opened again.
    await back();
    expect(screen.getByText('Shop A')).toBeOnTheScreen();
    expect(sheet()).toBeNull();
    await userEvent.setup().press(opener());
    expect(sheet()).toBeOnTheScreen();
  });
});

// Presses Sync on A's details, and returns what answers the transaction: the backend with
// a status, or the phone with an error for a request that got no answer.
async function syncA() {
  let answer!: (outcome: number | Error) => void;
  const lists = jest.mocked(globalThis.fetch).getMockImplementation()!;
  jest.mocked(globalThis.fetch).mockImplementation((url, init) =>
    (url as string).includes('/transactions/')
      ? new Promise((resolve, reject) => {
          answer = (outcome) =>
            outcome instanceof Error
              ? reject(outcome)
              : resolve(new Response(null, { status: outcome }));
        })
      : lists(url, init),
  );
  await waitFor(() => expect(screen.getByTestId('sync-transaction')).toBeEnabled());
  await userEvent.setup().press(screen.getByTestId('sync-transaction'));
  expect(screen.getByText('Syncing…')).toBeOnTheScreen();
  expect(screen.getByText('Sending to Settle Up…')).toBeOnTheScreen();
  return (outcome: number | Error = 204) => act(() => answer(outcome));
}
// The transactions sent to the backend.
const posted = () =>
  jest
    .mocked(globalThis.fetch)
    .mock.calls.filter(([url]) => (url as string).includes('/transactions/'));
// The alert that says Settle Up took the transaction, and its OK.
const synced = () => alert.mock.calls.find(([title]) => title === 'Synced');
const pressOk = () =>
  act(() => {
    synced()?.[2]?.[0].onPress?.();
  });

// A tap can open another receipt over the details while their transaction is being
// posted, and the answer's alert then comes up over that receipt. So it names its own: an
// unconfirmed try read as the other receipt's would leave this one ready to sync, and its
// retry would not be a knowing one.
test.each([
  [201, 'Synced'],
  [422, 'Sync failed'],
  [503, 'Couldn’t confirm sync'],
])('the alert for a %s says which receipt it is about', async (status, title) => {
  const { b } = await openDetailsOfA();
  const answer = await syncA();
  await tap(push(b.scanId));
  await waitFor(() => expect(screen.getByText('Shop B')).toBeOnTheScreen());
  await answer(status);
  await waitFor(() => expect(alert).toHaveBeenCalled());
  expect(alert.mock.calls[0].slice(0, 2)).toEqual([
    title,
    expect.stringMatching(/\byour Shop A receipt\b/i),
  ]);
});

// A sync answers with an alert, whose OK leaves the receipt's details. A tap can put
// another receipt over those details first: while the transaction is being posted, which
// can take seconds, or while the alert is up.
describe('the OK of a synced receipt’s alert', () => {
  test('goes back from its details to the screen they were opened over', async () => {
    const { a } = await openDetailsOfA();
    const answer = await syncA();
    await answer();
    await waitFor(() => expect(synced()).toBeDefined());
    expect(history()).toEqual(['index', `details ${a.id}`]);
    await pressOk();
    expect(history()).toEqual(['index']);
    expect(screen.getByText('Home')).toBeOnTheScreen();
  });

  test.each([
    ['before the backend answered', true],
    ['with the alert already up', false],
  ])('leaves another receipt on screen that a tap opened over them %s', async (_, tappedFirst) => {
    const { a, b } = await openDetailsOfA();
    const answer = await syncA();
    const tapB = async () => {
      await tap(push(b.scanId));
      await waitFor(() => expect(screen.getByText('Shop B')).toBeOnTheScreen());
      expect(history()).toEqual(['index', `details ${a.id}`, `details ${b.id}`]);
    };
    if (tappedFirst) await tapB();
    expect(synced()).toBeUndefined();
    await answer();
    await waitFor(() => expect(synced()).toBeDefined());
    if (!tappedFirst) await tapB();

    // Only the synced receipt's own details leave the history.
    await pressOk();
    expect(history()).toEqual(['index', `details ${b.id}`]);
    expect(screen.getByText('Shop B')).toBeOnTheScreen();
    await back();
    expect(history()).toEqual(['index']);
    expect(screen.getByText('Home')).toBeOnTheScreen();
  });
});

// The details cannot leave the history while they post their transaction, so a receipt
// opened again meanwhile, from the inbox or its reminder after a tap covered it, has a
// second details screen. Nothing stops a second transaction from being created, so that
// screen must not send one. Once the first screen has its answer, whatever it is, it
// leaves the history if the receipt's details are above it then, so going back never
// shows them a second time.
describe('a receipt opened again while its transaction is being posted', () => {
  // A's details post their transaction, and a tap covers them with B's.
  async function coverWhileSending() {
    const drafts = await openDetailsOfA();
    const answer = await syncA();
    await tap(push(drafts.b.scanId));
    await waitFor(() => expect(screen.getByText('Shop B')).toBeOnTheScreen());
    expect(history()).toEqual(['index', `details ${drafts.a.id}`, `details ${drafts.b.id}`]);
    return { ...drafts, answer };
  }
  async function openAgainWhileSending() {
    const covered = await coverWhileSending();
    // As the inbox opens a scanned receipt.
    await act(() =>
      router.push({ pathname: '/receipt-details', params: { draftId: covered.a.id } }),
    );
    await waitFor(() => expect(screen.getByText('Shop A')).toBeOnTheScreen());
    expect(history()).toEqual([
      'index',
      `details ${covered.a.id}`,
      `details ${covered.b.id}`,
      `details ${covered.a.id}`,
    ]);
    return covered;
  }
  const pressSync = () => userEvent.setup().press(screen.getByTestId('sync-transaction'));

  test('is being sent on its second details screen too, and is sent once', async () => {
    const { a, b, answer } = await openAgainWhileSending();
    expect(screen.getByText('Syncing…')).toBeOnTheScreen();
    expect(screen.getByText('Sending to Settle Up…')).toBeOnTheScreen();
    expect(screen.getByTestId('sync-transaction')).toBeDisabled();
    await pressSync();
    // Nor can it be edited there while it is on its way.
    await userEvent.setup().press(screen.getByTestId('item-1-assign-aya'));
    expect(readDraft(a.id)?.edits?.assignments).toEqual({ 1: 'shared' });

    await answer();
    await waitFor(() => expect(synced()).toBeDefined());
    // The details that sent it left the history with the answer.
    expect(history()).toEqual(['index', `details ${b.id}`, `details ${a.id}`]);
    expect(screen.getByText('Synced to Settle Up.')).toBeOnTheScreen();
    expect(screen.getByTestId('sync-transaction')).toBeDisabled();
    await pressSync();
    expect(posted()).toHaveLength(1);
    expect(alert).toHaveBeenCalledTimes(1);

    // So the OK of their alert takes no screen, and these stay as sent.
    const errors = jest.spyOn(console, 'error');
    await pressOk();
    expect(history()).toEqual(['index', `details ${b.id}`, `details ${a.id}`]);
    expect(errors).not.toHaveBeenCalled();
    expect(screen.getByText('Synced to Settle Up.')).toBeOnTheScreen();
    await back();
    expect(screen.getByText('Shop B')).toBeOnTheScreen();
    await back();
    expect(screen.getByText('Home')).toBeOnTheScreen();
  });

  test.each([
    ['refused', 422, 'Sync failed'],
    ['unconfirmed', 503, 'Couldn’t confirm sync'],
    ['unanswered', new TypeError('Network request failed'), 'Couldn’t confirm sync'],
  ])('has one details screen left once its first try is %s', async (_, outcome, title) => {
    const { a, b, answer } = await openAgainWhileSending();
    await answer(outcome);
    await waitFor(() =>
      expect(alert).toHaveBeenCalledWith(title, expect.stringMatching(/\byour Shop A receipt\b/)),
    );
    expect(history()).toEqual(['index', `details ${b.id}`, `details ${a.id}`]);
    expect(screen.getByText('Ready to sync.')).toBeOnTheScreen();
    await back();
    expect(history()).toEqual(['index', `details ${b.id}`]);
    expect(screen.getByText('Shop B')).toBeOnTheScreen();
    await back();
    expect(screen.getByText('Home')).toBeOnTheScreen();
    expect(posted()).toHaveLength(1);
    expect(alert).toHaveBeenCalledTimes(1);
  });

  // What the history holds when the answer arrives decides, not what happened while the
  // transaction was being posted: details that are the receipt's only ones by then stay.
  test.each([
    ['a tap only covered them', coverWhileSending],
    [
      'its second details screen was left',
      async () => {
        const drafts = await openAgainWhileSending();
        await userEvent.setup().press(screen.getByLabelText('Back'));
        return drafts;
      },
    ],
  ])('keeps the details posting it through a 503 when %s', async (_, setUp) => {
    const { a, b, answer } = await setUp();
    expect(history()).toEqual(['index', `details ${a.id}`, `details ${b.id}`]);
    await answer(503);
    await waitFor(() =>
      expect(alert).toHaveBeenCalledWith(
        'Couldn’t confirm sync',
        expect.stringMatching(/\byour Shop A receipt\b/),
      ),
    );
    expect(history()).toEqual(['index', `details ${a.id}`, `details ${b.id}`]);
    expect(screen.getByText('Shop B')).toBeOnTheScreen();
    await back();
    expect(history()).toEqual(['index', `details ${a.id}`]);
    expect(screen.getByText('Ready to sync.')).toBeOnTheScreen();
    expect(posted()).toHaveLength(1);
  });

  test.each([
    ['refused', 422, 'Sync failed'],
    ['unconfirmed', 503, 'Couldn’t confirm sync'],
  ])(
    'can be sent from its second details screen once the first try is %s',
    async (_, status, title) => {
      const { b, answer } = await openAgainWhileSending();
      await answer(status);
      await waitFor(() =>
        expect(alert).toHaveBeenCalledWith(title, expect.stringMatching(/\byour Shop A receipt\b/)),
      );
      expect(screen.getByText('Ready to sync.')).toBeOnTheScreen();
      await pressSync();
      expect(screen.getByText('Syncing…')).toBeOnTheScreen();
      expect(posted()).toHaveLength(2);
      await answer();
      await waitFor(() => expect(synced()).toBeDefined());
      expect(screen.getByText('Synced to Settle Up.')).toBeOnTheScreen();
      // Its OK takes the receipt's only details screen, and no other of them is left.
      await pressOk();
      expect(history()).toEqual(['index', `details ${b.id}`]);
      expect(screen.getByText('Shop B')).toBeOnTheScreen();
      expect(posted()).toHaveLength(2);
    },
  );

  test('can leave its second details screen, while the screen posting it stays until it is answered', async () => {
    const { a, b, answer } = await openAgainWhileSending();
    // The second screen holds no request, so going back leaves it.
    await userEvent.setup().press(screen.getByLabelText('Back'));
    expect(history()).toEqual(['index', `details ${a.id}`, `details ${b.id}`]);
    expect(screen.getByText('Shop B')).toBeOnTheScreen();

    await back();
    expect(screen.getByText('Syncing…')).toBeOnTheScreen();
    await userEvent.setup().press(screen.getByLabelText('Back'));
    expect(history()).toEqual(['index', `details ${a.id}`]);
    await answer();
    await waitFor(() => expect(synced()).toBeDefined());
    await pressOk();
    expect(history()).toEqual(['index']);
  });
});

// Settle Up took the transaction, but the phone could not remove the receipt's draft, so
// the inbox still lists it and opens it. Nothing stops a second transaction from being
// created, so the receipt stays sent for as long as the app runs.
test('a sent receipt whose draft could not be removed opens again as sent, and is not sent again', async () => {
  const { a } = await openDetailsOfA();
  const answer = await syncA();
  const full = jest.spyOn(disk, 'beforeChange').mockImplementation(() => {
    throw new Error('No space left on device');
  });
  await answer(201);
  await waitFor(() => expect(synced()).toBeDefined());
  full.mockRestore();
  expect(synced()?.[1]).toContain('Couldn’t remove the local draft. Discard it from the inbox.');
  expect(readDraft(a.id)).not.toBeNull();
  await pressOk();
  expect(history()).toEqual(['index']);

  // As the inbox opens a scanned receipt.
  await act(() => router.push({ pathname: '/receipt-details', params: { draftId: a.id } }));
  await waitFor(() => expect(screen.getByText('Shop A')).toBeOnTheScreen());
  expect(screen.getByText('Synced to Settle Up.')).toBeOnTheScreen();
  expect(screen.getByTestId('sync-transaction')).toBeDisabled();
  await userEvent.setup().press(screen.getByTestId('sync-transaction'));
  expect(posted()).toHaveLength(1);
});

test('a tap for the receipt on screen reuses its screen, and one for another receipt keeps it underneath', async () => {
  const { a, b } = await waitOnA();
  const c = await act(() => createPhotoDraft(samplePhoto().uri));
  // A's own push, for a photo that could not be read, opens the camera in its waiting screen.
  await tap(push(a.scanId, 'unreadable'));
  expect(history()).toEqual(['index', 'loading']);
  expect(screen.getByText('Camera')).toBeOnTheScreen();

  // Another receipt's waiting screen opens over it and leaves it there.
  await tap(push(c.scan!.id));
  expect(history()).toEqual(['index', 'loading', 'loading']);
  await tap(push(b.scanId));
  expect(history()).toEqual(['index', 'loading', 'loading', `details ${b.id}`]);
  // B's own push changes nothing while B is open.
  mockPhone.delivered = [];
  await tap({ ...push(b.scanId), date: 789 });
  expect(history()).toEqual(['index', 'loading', 'loading', `details ${b.id}`]);
  await back();
  await back();
  expect(screen.getByText('Camera')).toBeOnTheScreen();
});
