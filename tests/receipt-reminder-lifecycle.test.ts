import { AppState, Linking, Platform } from 'react-native';
import type { Href } from 'expo-router';
import { isRunningInExpoGo } from 'expo';
import * as Notifications from 'expo-notifications';
import NetInfo from '@react-native-community/netinfo';
import {
  observeReminderPresentation,
  subscribeToVerifiedDeliveries,
} from '@/utils/verify-reminder-presentation';
import { subscribeToPermissionRequest } from '@/utils/permissions';
import { listDrafts, readDraft, subscribeToInbox, type ReceiptDraft } from '@/utils/receipt-inbox';
import {
  dismissScanNotifications,
  pushAvailable,
  registerPushToken,
} from '@/utils/scan-notifications';
import { pendingScan } from '@/utils/scan-request';
import { syncScans } from '@/utils/scan-sync';
import {
  getReceiptReminderPermission,
  parseReceiptReminder,
  presentReceiptReminder,
  receiptReminderForPresentation,
  requestNotificationPermission,
  syncReceiptReminders,
} from '@/utils/receipt-reminders';
import {
  getReminderPermissionSnapshot,
  openReminderSettings,
  setActiveReceiptDraft,
  startReceiptReminders,
} from '@/utils/receipt-reminder-lifecycle';

jest.mock('expo', () => ({
  ...jest.requireActual<typeof import('expo')>('expo'),
  isRunningInExpoGo: jest.fn(),
}));
jest.mock('expo-notifications', () => ({
  DEFAULT_ACTION_IDENTIFIER: 'open',
  addNotificationResponseReceivedListener: jest.fn(() => ({ remove: jest.fn() })),
  getLastNotificationResponse: jest.fn(),
  clearLastNotificationResponse: jest.fn(),
  setNotificationHandler: jest.fn(),
}));
jest.mock('@react-native-community/netinfo', () => ({
  __esModule: true,
  default: { addEventListener: jest.fn(() => jest.fn()) },
}));
const mockBackend = { url: 'https://test.invalid' as string | undefined };
jest.mock('@/utils/api', () => ({
  get apiBaseUrl() {
    return mockBackend.url;
  },
}));
jest.mock('@/utils/receipt-inbox', () => ({
  readDraft: jest.fn(),
  listDrafts: jest.fn(() => []),
  subscribeToInbox: jest.fn(() => jest.fn()),
}));
jest.mock('@/utils/scan-sync', () => ({ syncScans: jest.fn().mockResolvedValue(undefined) }));
jest.mock('@/utils/permissions', () => ({
  subscribeToPermissionRequest: jest.fn(() => jest.fn()),
}));
jest.mock('@/utils/scan-notifications', () => ({
  ...jest.requireActual<typeof import('@/utils/scan-notifications')>('@/utils/scan-notifications'),
  pushAvailable: jest.fn(() => false),
  registerPushToken: jest.fn(),
  dismissScanNotifications: jest.fn(),
}));
jest.mock('@/utils/receipt-reminders', () => ({
  requestNotificationPermission: jest.fn(async () => {}),
  getReceiptReminderPermission: jest.fn().mockResolvedValue('enabled'),
  syncReceiptReminders: jest.fn(async () => {}),
  parseReceiptReminder: jest.fn(),
  presentReceiptReminder: jest.fn().mockResolvedValue('updated'),
  receiptReminderForPresentation: jest.fn(),
}));

// How a push token registration ends: the backend has the token, or it does not.
const registered = { kind: 'registered' } as const;
const notRegistered = { kind: 'error' } as const;

const source = { type: 'receipt-reminder', draftIds: '["a","b"]' };
const updated = {
  title: 'Receipt reminder',
  body: 'Ready to scan?',
  data: { ...source, draftIds: '["b"]' },
};
const notification: Notifications.Notification = {
  request: {
    identifier: 'morning',
    trigger: null,
    content: {
      title: 'Receipt reminder',
      body: '2 receipts',
      data: source,
      subtitle: null,
      categoryIdentifier: null,
      threadIdentifier: null,
      sound: 'default',
    },
  },
  date: 123,
};
const response = { notification, actionIdentifier: 'open' } as Notifications.NotificationResponse;
const getLast = jest.mocked(Notifications.getLastNotificationResponse);
const parse = jest.mocked(parseReceiptReminder);
// What the root layout hands over: the router a tap opens its screen with.
const tapRouter = () => ({ navigate: jest.fn<void, [Href]>(), push: jest.fn<void, [Href]>() });

const flush = () => new Promise((resolve) => setImmediate(resolve));

// The tests share one lifecycle, which keeps what it learned for the whole launch: whether
// notifications are allowed, and whether the push token is registered. The mocks keep
// their last answers too. So every test starts from the same launch, whatever ran before
// it: no token registered (a start with notifications turned off forgets it), on a phone
// where push cannot arrive, with notifications allowed.
beforeEach(async () => {
  getLast.mockReturnValue(null);
  parse.mockReturnValue({ draftIds: ['a', 'b'] });
  jest.mocked(getReceiptReminderPermission).mockResolvedValue('denied');
  startReceiptReminders(tapRouter())?.();
  await flush();
  jest.mocked(getReceiptReminderPermission).mockResolvedValue('enabled');
  jest.mocked(pushAvailable).mockReturnValue(false);
  jest.mocked(registerPushToken).mockReset();
  jest.clearAllMocks();
});

test.each([
  [true, 'host.exp.exponent'],
  [false, 'com.ryan.aquino.settledown'],
] as const)(
  'opens notification settings for the Android app hosting the receipt (Expo Go: %s)',
  async (expoGo, appPackage) => {
    const previousOS = Platform.OS;
    Platform.OS = 'android';
    const intent = jest.spyOn(Linking, 'sendIntent').mockResolvedValue(undefined);
    try {
      jest.mocked(isRunningInExpoGo).mockReturnValue(expoGo);
      await openReminderSettings();
      expect(intent).toHaveBeenCalledWith('android.settings.APP_NOTIFICATION_SETTINGS', [
        { key: 'android.provider.extra.APP_PACKAGE', value: appPackage },
      ]);
    } finally {
      Platform.OS = previousOS;
      intent.mockRestore();
    }
  },
);

test('cold and live delivery of the same tap navigates once and clears native state', () => {
  getLast.mockReturnValue(response);
  const router = tapRouter();
  const stop = startReceiptReminders(router);
  const listener = jest.mocked(Notifications.addNotificationResponseReceivedListener).mock
    .calls[0][0];
  listener(response);
  expect(router.navigate.mock.calls).toEqual([['/inbox']]);
  expect(router.push).not.toHaveBeenCalled();
  expect(Notifications.clearLastNotificationResponse).toHaveBeenCalledTimes(1);
  stop?.();
});

test.each([
  [true, '/receipt-details'],
  [false, '/loading'],
] as const)('single tap opens the current draft (scanned: %s)', (scanned, pathname) => {
  parse.mockReturnValue({ draftIds: ['a'] });
  jest
    .mocked(readDraft)
    .mockReturnValue({ id: 'a', receipt: scanned ? {} : null } as NonNullable<
      ReturnType<typeof readDraft>
    >);
  getLast.mockReturnValue(response);
  const router = tapRouter();
  startReceiptReminders(router)?.();
  expect(router.navigate).not.toHaveBeenCalled();
  if (scanned) {
    expect(router.push).toHaveBeenCalledWith({
      pathname,
      params: { draftId: 'a', reminder: 'morning-123' },
    });
  } else {
    const [target] = router.push.mock.calls[0];
    if (typeof target === 'string') throw new Error('Expected a route with a scan ID');
    const request = target.params?.request;
    expect(target).toEqual({ pathname, params: { request } });
    expect(pendingScan(String(request))).toEqual({ draftId: 'a', reminder: 'morning-123' });
  }
});

test('a stale single tap opens the inbox with a new notice', () => {
  parse.mockReturnValue({ draftIds: ['a'] });
  jest.mocked(readDraft).mockReturnValue(null);
  getLast.mockReturnValue(response);
  const router = tapRouter();
  startReceiptReminders(router)?.();
  expect(router.navigate).toHaveBeenCalledWith({
    pathname: '/inbox',
    params: { missingReceipt: 'morning-123' },
  });
  expect(router.push).not.toHaveBeenCalled();
});

test('delivery replaces a group with the remaining receipt and presents the replacement once', async () => {
  const previousState = AppState.currentState;
  AppState.currentState = 'active';
  const stop = startReceiptReminders(tapRouter());
  const previousScreen = setActiveReceiptDraft('b');
  const currentScreen = setActiveReceiptDraft('a');
  previousScreen();
  try {
    const handle = jest.mocked(Notifications.setNotificationHandler).mock.calls[0][0]!
      .handleNotification;
    jest.mocked(receiptReminderForPresentation).mockReturnValue(updated);
    parse.mockImplementation((data) => ({ draftIds: data === source ? ['a', 'b'] : ['b'] }));
    expect((await handle(notification)).shouldShowBanner).toBe(false);
    expect(receiptReminderForPresentation).toHaveBeenCalledWith(source, 'a');
    expect(presentReceiptReminder).toHaveBeenCalledWith(updated);
    const replacement = {
      ...notification,
      request: {
        ...notification.request,
        content: { ...notification.request.content, ...updated },
      },
    };
    expect((await handle(replacement)).shouldShowBanner).toBe(true);
    expect(presentReceiptReminder).toHaveBeenCalledTimes(1);
    jest.mocked(receiptReminderForPresentation).mockReturnValue(null);
    expect((await handle(notification)).shouldShowBanner).toBe(false);
    AppState.currentState = 'background';
    await handle(notification);
    expect(receiptReminderForPresentation).toHaveBeenLastCalledWith(source, null);
  } finally {
    AppState.currentState = previousState;
    currentScreen();
    stop?.();
  }
});

test('simulator evidence records suppression and replacement only after native acknowledgement', async () => {
  const record = jest.fn();
  const unsubscribe = subscribeToVerifiedDeliveries(record);
  const handleNotification = jest.fn().mockResolvedValue({ shouldShowBanner: false });
  const observer = observeReminderPresentation({ handleNotification }, () => 'a');
  try {
    await observer.handleNotification(notification);
    expect(record).not.toHaveBeenCalled();
    observer.handleError?.('morning', new Error('Native handler timed out'));
    observer.handleSuccess?.('morning');
    expect(record).not.toHaveBeenCalled();

    await observer.handleNotification(notification);
    observer.handleSuccess?.('morning');
    expect(record).toHaveBeenLastCalledWith({
      identifier: 'morning',
      openDraftId: 'a',
      description: 'Suppressed 2 receipts including this receipt',
    });
    handleNotification.mockResolvedValue({ shouldShowBanner: true });
    parse.mockReturnValue({ draftIds: ['b'] });
    const replacement = {
      ...notification,
      request: { ...notification.request, identifier: 'replacement' },
    };
    await observer.handleNotification(replacement);
    observer.handleSuccess?.('replacement');
    expect(record).toHaveBeenLastCalledWith({
      identifier: 'replacement',
      openDraftId: 'a',
      description: 'Presented 1 receipt excluding this receipt',
    });
  } finally {
    unsubscribe();
  }
});

const scanId = '6f0a1c55-7b1e-4a6e-9d43-3d2c4e0d1f22';
const otherScanId = '0d9e8f7a-2222-4b6e-9d43-3d2c4e0d1f22';
const scanDraft = (scan: Partial<NonNullable<ReceiptDraft['scan']>>, receipt = false) =>
  ({
    id: 'draft-1',
    receipt: receipt ? {} : null,
    scan: { id: scanId, capturedAt: '2026-11-28T14:05:09+09:00', status: 'processing', ...scan },
  }) as ReceiptDraft;
const scanPush = (status: string, identifier = 'push-1') =>
  ({
    actionIdentifier: 'open',
    notification: {
      date: 456,
      request: {
        identifier,
        trigger: { type: 'push' },
        content: {
          title: 'Receipt ready',
          body: '',
          data: { type: 'scan-result', scanId, status },
        },
      },
    },
  }) as unknown as Notifications.NotificationResponse;
// The loading request a navigation carries, with its pending input.
const loadingInput = (href: Href) => {
  if (typeof href === 'string' || href.pathname !== '/loading') return href;
  return pendingScan(String(href.params?.request));
};

test.each([
  ['ready', { draftId: 'draft-1' }],
  ['needs_review', { draftId: 'draft-1' }],
  ['unreadable', { draftId: 'draft-1', retake: true }],
  ['failed', { draftId: 'draft-1', retry: scanId }],
] as const)(
  'a %s push opens its receipt from a cold start and from a running app',
  (status, input) => {
    parse.mockReturnValue(null);
    jest
      .mocked(listDrafts)
      .mockReturnValue([{ ...scanDraft({ id: otherScanId }), id: 'other' }, scanDraft({})]);
    getLast.mockReturnValue(scanPush(status, 'cold'));
    const router = tapRouter();
    const stop = startReceiptReminders(router);
    const listener = jest.mocked(Notifications.addNotificationResponseReceivedListener).mock
      .lastCall![0];
    listener(scanPush(status, 'cold'));
    listener(scanPush(status, 'live'));
    expect(router.push.mock.calls.map(([href]) => loadingInput(href))).toEqual([input, input]);
    expect(router.navigate).not.toHaveBeenCalled();
    expect(Notifications.clearLastNotificationResponse).toHaveBeenCalledTimes(2);
    stop?.();
  },
);

test('a push for a receipt already scanned opens its details, and a stale one says so', () => {
  parse.mockReturnValue(null);
  jest.mocked(listDrafts).mockReturnValue([scanDraft({}, true)]);
  getLast.mockReturnValue(scanPush('ready'));
  const router = tapRouter();
  startReceiptReminders(router)?.();
  expect(router.push.mock.calls).toEqual([
    [{ pathname: '/receipt-details', params: { draftId: 'draft-1' } }],
  ]);

  // Submitted, discarded, or retaken under a new scan since.
  jest.mocked(listDrafts).mockReturnValue([scanDraft({ id: otherScanId })]);
  getLast.mockReturnValue(scanPush('ready', 'later'));
  startReceiptReminders(router)?.();
  expect(router.navigate.mock.calls).toEqual([
    [{ pathname: '/inbox', params: { staleScan: 'later-456' } }],
  ]);
  expect(router.push).toHaveBeenCalledTimes(1);
});

test('a tap opens its receipt over another receipt’s screen, and reuses only its own', () => {
  jest.mocked(listDrafts).mockReturnValue([scanDraft({}, true)]);
  jest.mocked(readDraft).mockReturnValue(scanDraft({}, true));
  const router = tapRouter();
  const stop = startReceiptReminders(router);
  const tap = jest.mocked(Notifications.addNotificationResponseReceivedListener).mock.lastCall![0];
  const details = { pathname: '/receipt-details', params: { draftId: 'draft-1' } };

  // Navigating would turn the other receipt's details into this one's, in place.
  parse.mockReturnValue(null);
  const other = setActiveReceiptDraft('other');
  tap(scanPush('ready', 'over-another'));
  expect(router.push.mock.calls).toEqual([[details]]);
  expect(router.navigate).not.toHaveBeenCalled();
  other();

  const own = setActiveReceiptDraft('draft-1');
  tap(scanPush('ready', 'on-its-own'));
  expect(router.navigate.mock.calls).toEqual([[details]]);
  parse.mockReturnValue({ draftIds: ['draft-1'] });
  tap({ ...response, notification: { ...notification, date: 789 } });
  expect(router.navigate).toHaveBeenLastCalledWith({
    pathname: '/receipt-details',
    params: { draftId: 'draft-1', reminder: 'morning-789' },
  });
  expect(router.push).toHaveBeenCalledTimes(1);
  own();
  stop?.();
});

test('a scan result shows unless its receipt is on screen, and checks scans at once', async () => {
  parse.mockReturnValue(null);
  const previousState = AppState.currentState;
  AppState.currentState = 'active';
  const stop = startReceiptReminders(tapRouter());
  const handle = jest.mocked(Notifications.setNotificationHandler).mock.lastCall![0]!
    .handleNotification;
  const push = scanPush('ready').notification;
  const hidden = { shouldShowBanner: false, shouldShowList: false, shouldPlaySound: false };
  try {
    jest.mocked(readDraft).mockReturnValue(scanDraft({}));
    expect((await handle(push)).shouldShowBanner).toBe(true);
    expect(syncScans).toHaveBeenCalledTimes(1);

    // Its waiting screen shows the result itself.
    const leave = setActiveReceiptDraft('draft-1');
    expect(await handle(push)).toMatchObject(hidden);
    expect(readDraft).toHaveBeenLastCalledWith('draft-1');
    // The poll saved the result first and the details are open: the push has nothing to add.
    jest.mocked(readDraft).mockReturnValue(scanDraft({}, true));
    expect(await handle(push)).toMatchObject(hidden);
    // The open receipt was retaken, so this push is about a photo it no longer shows.
    jest.mocked(readDraft).mockReturnValue(scanDraft({ id: otherScanId }));
    expect((await handle(push)).shouldShowBanner).toBe(true);
    jest.mocked(readDraft).mockReturnValue(scanDraft({}));
    AppState.currentState = 'background';
    expect((await handle(push)).shouldShowBanner).toBe(true);
    AppState.currentState = 'active';
    leave();
    expect((await handle(push)).shouldShowBanner).toBe(true);
    expect(syncScans).toHaveBeenCalledTimes(6);
  } finally {
    AppState.currentState = previousState;
    stop?.();
  }
});

test('coming back to the app clears the push of the receipt on screen, and no other', () => {
  const listen = jest.spyOn(AppState, 'addEventListener');
  const stop = startReceiptReminders(tapRouter());
  const comeBack = () => listen.mock.lastCall![1]('active');
  comeBack();
  expect(dismissScanNotifications).not.toHaveBeenCalled();

  // The phone showed the push while the app was away, with this receipt left open.
  jest.mocked(readDraft).mockReturnValue(scanDraft({}, true));
  const leave = setActiveReceiptDraft('draft-1');
  listen.mock.lastCall![1]('background');
  expect(dismissScanNotifications).not.toHaveBeenCalled();
  comeBack();
  expect(readDraft).toHaveBeenLastCalledWith('draft-1');
  expect(jest.mocked(dismissScanNotifications).mock.calls).toEqual([[[scanId]]]);

  // A receipt saved before background scans has no scan, and so no push.
  jest.mocked(readDraft).mockReturnValue({ id: 'draft-1', receipt: {} } as ReceiptDraft);
  comeBack();
  leave();
  comeBack();
  expect(dismissScanNotifications).toHaveBeenCalledTimes(1);
  stop?.();
});

test('push tokens register once per launch where push can arrive, after permission is granted', async () => {
  const listen = jest.spyOn(AppState, 'addEventListener');
  jest.mocked(pushAvailable).mockReturnValue(false);
  let stop = startReceiptReminders(tapRouter());
  await flush();
  expect(getReminderPermissionSnapshot()).toBe('enabled');
  expect(registerPushToken).not.toHaveBeenCalled();
  stop?.();

  jest.mocked(pushAvailable).mockReturnValue(true);
  jest.mocked(registerPushToken).mockResolvedValueOnce(notRegistered).mockResolvedValue(registered);
  stop = startReceiptReminders(tapRouter());
  await flush();
  expect(registerPushToken).toHaveBeenCalledTimes(1);
  // A failed registration is tried again the next time the app comes forward.
  const resume = listen.mock.lastCall![1];
  resume('active');
  await flush();
  expect(registerPushToken).toHaveBeenCalledTimes(2);
  resume('active');
  await flush();
  expect(registerPushToken).toHaveBeenCalledTimes(2);
  stop?.();
});

test('a receipt saved or left for later keeps its reminders in step through the inbox, and asks for nothing', async () => {
  const stop = startReceiptReminders(tapRouter());
  await flush();
  jest.mocked(syncReceiptReminders).mockClear();
  const [inboxChanged] = jest.mocked(subscribeToInbox).mock.lastCall!;
  inboxChanged();
  expect(syncReceiptReminders).toHaveBeenCalledTimes(1);
  expect(requestNotificationPermission).not.toHaveBeenCalled();
  stop?.();
});

test('notifications allowed at the first-launch prompt register the push token once, with no resume needed', async () => {
  const listen = jest.spyOn(AppState, 'addEventListener');
  jest.mocked(pushAvailable).mockReturnValue(true);
  jest.mocked(registerPushToken).mockResolvedValue(registered);
  jest.mocked(getReceiptReminderPermission).mockResolvedValue('undetermined');
  const stop = startReceiptReminders(tapRouter());
  await flush();
  expect(getReminderPermissionSnapshot()).toBe('undetermined');
  expect(registerPushToken).not.toHaveBeenCalled();

  jest.mocked(getReceiptReminderPermission).mockResolvedValue('enabled');
  const [answered] = jest.mocked(subscribeToPermissionRequest).mock.lastCall!;
  answered();
  await flush();
  expect(getReminderPermissionSnapshot()).toBe('enabled');
  expect(registerPushToken).toHaveBeenCalledTimes(1);
  // iOS also reports the app active again once the prompt closes.
  listen.mock.lastCall![1]('active');
  await flush();
  expect(registerPushToken).toHaveBeenCalledTimes(1);

  stop?.();
  expect(jest.mocked(subscribeToPermissionRequest).mock.results.at(-1)?.value).toHaveBeenCalled();
});

test('notifications turned on in Settings register on return to the app, and again after being turned off and on', async () => {
  const listen = jest.spyOn(AppState, 'addEventListener');
  jest.mocked(pushAvailable).mockReturnValue(true);
  jest.mocked(registerPushToken).mockResolvedValue(registered);
  jest.mocked(getReceiptReminderPermission).mockResolvedValue('denied');
  const stop = startReceiptReminders(tapRouter());
  await flush();
  const resume = async (permission: 'enabled' | 'denied') => {
    jest.mocked(getReceiptReminderPermission).mockResolvedValue(permission);
    listen.mock.lastCall![1]('active');
    await flush();
  };
  expect(registerPushToken).not.toHaveBeenCalled();
  await resume('enabled');
  expect(registerPushToken).toHaveBeenCalledTimes(1);
  await resume('enabled');
  expect(registerPushToken).toHaveBeenCalledTimes(1);
  await resume('denied');
  expect(registerPushToken).toHaveBeenCalledTimes(1);
  await resume('enabled');
  expect(registerPushToken).toHaveBeenCalledTimes(2);
  stop?.();
});

test('a registration that finishes after notifications were turned off registers again once they are back on', async () => {
  const listen = jest.spyOn(AppState, 'addEventListener');
  jest.mocked(pushAvailable).mockReturnValue(true);
  let finish!: () => void;
  jest
    .mocked(registerPushToken)
    .mockImplementationOnce(() => new Promise((resolve) => (finish = () => resolve(registered))))
    .mockResolvedValue(registered);
  jest.mocked(getReceiptReminderPermission).mockResolvedValue('denied');
  const stop = startReceiptReminders(tapRouter());
  await flush();
  const resume = async (permission: 'enabled' | 'denied') => {
    jest.mocked(getReceiptReminderPermission).mockResolvedValue(permission);
    listen.mock.lastCall![1]('active');
    await flush();
  };
  await resume('enabled');
  expect(registerPushToken).toHaveBeenCalledTimes(1);
  await resume('denied');
  finish();
  await flush();
  await resume('enabled');
  expect(registerPushToken).toHaveBeenCalledTimes(2);
  stop?.();
});

// A launch on a phone where push can arrive, with every registration failing.
async function launchUnregistered() {
  jest.useFakeTimers();
  jest.mocked(pushAvailable).mockReturnValue(true);
  jest.mocked(registerPushToken).mockResolvedValue(notRegistered);
  const listen = jest.spyOn(AppState, 'addEventListener');
  const stop = startReceiptReminders(tapRouter());
  await jest.advanceTimersByTimeAsync(0);
  const [connection] = jest.mocked(NetInfo.addEventListener).mock.lastCall!;
  return {
    stop,
    appState: async (next: 'active' | 'background') => {
      AppState.currentState = next;
      listen.mock.lastCall![1](next);
      await jest.advanceTimersByTimeAsync(0);
    },
    connection: async (isConnected: boolean | null) => {
      connection({ isConnected } as Parameters<typeof connection>[0]);
      await jest.advanceTimersByTimeAsync(0);
    },
  };
}
// A registration that stays under way until the test ends it, as failed unless told otherwise.
function holdRegistration() {
  type Answer = Awaited<ReturnType<typeof registerPushToken>>;
  let end!: (answer: Answer) => void;
  jest
    .mocked(registerPushToken)
    .mockImplementationOnce(() => new Promise((resolve) => (end = resolve)));
  return (answer: Answer = notRegistered) => end(answer);
}
// Whether the next registration goes out exactly this long after the last one failed.
async function expectNextAfter(seconds: number) {
  const sent = jest.mocked(registerPushToken).mock.calls.length;
  await jest.advanceTimersByTimeAsync(seconds * 1000 - 1);
  expect(registerPushToken).toHaveBeenCalledTimes(sent);
  await jest.advanceTimersByTimeAsync(1);
  expect(registerPushToken).toHaveBeenCalledTimes(sent + 1);
}

describe('a push token registration that fails', () => {
  const previousState = AppState.currentState;
  afterEach(() => {
    AppState.currentState = previousState;
    mockBackend.url = 'https://test.invalid';
    jest.useRealTimers();
  });

  test('is tried again by itself, waiting twice as long each time up to five minutes, until it succeeds', async () => {
    const app = await launchUnregistered();
    expect(registerPushToken).toHaveBeenCalledTimes(1);
    for (const seconds of [5, 10, 20, 40, 80, 160, 300, 300]) await expectNextAfter(seconds);

    jest.mocked(registerPushToken).mockResolvedValue(registered);
    await expectNextAfter(300);
    await jest.advanceTimersByTimeAsync(24 * 60 * 60_000);
    await app.appState('active');
    await app.connection(true);
    expect(registerPushToken).toHaveBeenCalledTimes(10);
    app.stop?.();
  });

  test('waits in the background, and coming back tries at once and starts the waits over', async () => {
    const app = await launchUnregistered();
    await expectNextAfter(5);
    await app.appState('background');
    await jest.advanceTimersByTimeAsync(60 * 60_000);
    expect(registerPushToken).toHaveBeenCalledTimes(2);

    await app.appState('active');
    expect(registerPushToken).toHaveBeenCalledTimes(3);
    // A try still under way when the app is left waits for the way back too.
    const fail = holdRegistration();
    await expectNextAfter(5);
    await app.appState('background');
    fail();
    await jest.advanceTimersByTimeAsync(60 * 60_000);
    expect(registerPushToken).toHaveBeenCalledTimes(4);
    await app.appState('active');
    expect(registerPushToken).toHaveBeenCalledTimes(5);
    app.stop?.();
  });

  test('waits offline, and a reconnect tries at once and starts the waits over', async () => {
    const app = await launchUnregistered();
    await expectNextAfter(5);
    await app.connection(false);
    await jest.advanceTimersByTimeAsync(60 * 60_000);
    // Coming back to the app while still offline tries nothing either.
    await app.appState('active');
    expect(registerPushToken).toHaveBeenCalledTimes(2);

    await app.connection(true);
    expect(registerPushToken).toHaveBeenCalledTimes(3);
    await expectNextAfter(5);
    // An unknown connection is worth trying, and a second report of it changes nothing.
    await app.connection(null);
    await app.connection(true);
    expect(registerPushToken).toHaveBeenCalledTimes(4);
    // A try still under way when the connection drops waits for the reconnect too.
    const fail = holdRegistration();
    await expectNextAfter(10);
    await app.connection(false);
    fail();
    await jest.advanceTimersByTimeAsync(60 * 60_000);
    expect(registerPushToken).toHaveBeenCalledTimes(5);
    await app.connection(true);
    expect(registerPushToken).toHaveBeenCalledTimes(6);
    app.stop?.();
  });

  test('is not tried again once notifications are turned off, or after the lifecycle stops', async () => {
    const app = await launchUnregistered();
    jest.mocked(getReceiptReminderPermission).mockResolvedValue('denied');
    await app.appState('active');
    await jest.advanceTimersByTimeAsync(60 * 60_000);
    expect(registerPushToken).toHaveBeenCalledTimes(1);

    jest.mocked(getReceiptReminderPermission).mockResolvedValue('enabled');
    await app.appState('active');
    expect(registerPushToken).toHaveBeenCalledTimes(2);
    app.stop?.();
    expect(jest.mocked(NetInfo.addEventListener).mock.results.at(-1)?.value).toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(60 * 60_000);
    expect(registerPushToken).toHaveBeenCalledTimes(2);
  });

  test.each([
    ['fails', notRegistered],
    ['is told to wait', { kind: 'busy', retryAfterMs: 2 * 60 * 60_000 }],
  ] as const)(
    'stopped while a registration is under way, is not tried again when that one %s',
    async (_, answer) => {
      const app = await launchUnregistered();
      const end = holdRegistration();
      await expectNextAfter(5);
      app.stop?.();
      end(answer);
      await jest.advanceTimersByTimeAsync(60 * 60_000);
      expect(registerPushToken).toHaveBeenCalledTimes(2);

      // The next start registers at once, whatever the stopped one was told to wait.
      const next = startReceiptReminders(tapRouter());
      await jest.advanceTimersByTimeAsync(0);
      expect(registerPushToken).toHaveBeenCalledTimes(3);
      next?.();
    },
  );

  test('stopped while it asks whether notifications are allowed, registers nothing when the answer comes', async () => {
    const app = await launchUnregistered();
    app.stop?.();
    jest.mocked(registerPushToken).mockClear();
    let answer!: (permission: 'enabled') => void;
    jest
      .mocked(getReceiptReminderPermission)
      .mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    const stop = startReceiptReminders(tapRouter());
    await jest.advanceTimersByTimeAsync(0);
    stop?.();
    answer('enabled');
    await jest.advanceTimersByTimeAsync(60 * 60_000);
    expect(registerPushToken).not.toHaveBeenCalled();
  });

  test('keeps the wait the backend asked for, through its own waits, a return to the app and a reconnect', async () => {
    const busy = (seconds: number) => ({ kind: 'busy', retryAfterMs: seconds * 1000 }) as const;
    const app = await launchUnregistered();
    // Asked to wait longer than the 5 seconds it would wait by itself.
    jest.mocked(registerPushToken).mockResolvedValueOnce(busy(60));
    await expectNextAfter(5);
    await jest.advanceTimersByTimeAsync(20_000);
    await app.appState('background');
    await app.appState('active');
    await app.connection(false);
    await app.connection(true);
    expect(registerPushToken).toHaveBeenCalledTimes(2);
    await expectNextAfter(40);

    // The way back started its own waits over, and a shorter wait asked for changes none.
    jest.mocked(registerPushToken).mockResolvedValueOnce(busy(1));
    await expectNextAfter(5);
    await expectNextAfter(10);

    // A wait still running when the lifecycle stops is not carried into the next start.
    jest.mocked(registerPushToken).mockResolvedValueOnce(busy(600));
    await expectNextAfter(20);
    app.stop?.();
    const sent = jest.mocked(registerPushToken).mock.calls.length;
    const next = startReceiptReminders(tapRouter());
    await jest.advanceTimersByTimeAsync(0);
    expect(registerPushToken).toHaveBeenCalledTimes(sent + 1);
    next?.();
  });

  test('never starts in a build without a backend', async () => {
    mockBackend.url = undefined;
    const app = await launchUnregistered();
    await jest.advanceTimersByTimeAsync(60 * 60_000);
    await app.appState('active');
    await app.connection(true);
    expect(registerPushToken).not.toHaveBeenCalled();
    app.stop?.();
  });
});
