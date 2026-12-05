import { randomUUID } from 'node:crypto';
import { AppState } from 'react-native';
import { File, Paths, setupInboxFiles } from './support/inbox-files';

// The app's real launch path, from the first-launch permission request through the
// lifecycle to PUT /push-token, with only the phone and the network faked: push
// needs no opt-in, however notifications were allowed.

type Answer = 'granted' | 'denied';
const mockDevice = {
  camera: 'undetermined' as Answer | 'undetermined',
  notifications: 'undetermined' as Answer | 'undetermined',
  answers: { camera: 'granted', notifications: 'granted' } as Record<string, Answer>,
};
const mockProject = randomUUID();
const token = 'ExponentPushToken[simulator]';

jest.mock('expo', () => ({
  ...jest.requireActual<typeof import('expo')>('expo'),
  isRunningInExpoGo: () => true,
}));
jest.mock('expo-constants', () => ({
  __esModule: true,
  default: { easConfig: { projectId: mockProject }, expoConfig: null },
}));
jest.mock('expo-file-system', () =>
  jest.requireActual<typeof import('./support/inbox-files')>('./support/inbox-files'),
);
jest.mock('expo-camera', () => ({
  Camera: {
    getCameraPermissionsAsync: () => Promise.resolve({ status: mockDevice.camera }),
    requestCameraPermissionsAsync: () => {
      mockDevice.camera = mockDevice.answers.camera;
      return Promise.resolve({ status: mockDevice.camera });
    },
  },
}));
jest.mock('expo-notifications', () => ({
  DEFAULT_ACTION_IDENTIFIER: 'open',
  IosAuthorizationStatus: { PROVISIONAL: 3, EPHEMERAL: 4 },
  AndroidImportance: { DEFAULT: 3, NONE: 0 },
  SchedulableTriggerInputTypes: { DATE: 'date', CALENDAR: 'calendar' },
  getPermissionsAsync: () =>
    Promise.resolve({
      status: mockDevice.notifications,
      granted: mockDevice.notifications === 'granted',
      canAskAgain: mockDevice.notifications === 'undetermined',
    }),
  requestPermissionsAsync: () => {
    mockDevice.notifications = mockDevice.answers.notifications;
    return Promise.resolve({});
  },
  getExpoPushTokenAsync: () =>
    Promise.resolve({ type: 'expo', data: 'ExponentPushToken[simulator]' }),
  setNotificationHandler: () => {},
  addNotificationResponseReceivedListener: () => ({ remove: () => {} }),
  getLastNotificationResponse: () => null,
  clearLastNotificationResponse: () => {},
  getAllScheduledNotificationsAsync: () => Promise.resolve([]),
}));
// Scan pickup has its own tests; here it would only reach for the network.
jest.mock('@/utils/scan-sync', () => ({ syncScans: () => Promise.resolve() }));

const requests: { url: string; method?: string; headers?: unknown; body?: unknown }[] = [];

// A launch: the app's modules loaded afresh, keeping only the disk and the OS state.
function launch() {
  let permissions!: typeof import('@/utils/permissions');
  let lifecycle!: typeof import('@/utils/receipt-reminder-lifecycle');
  jest.isolateModules(() => {
    const files = jest.requireMock<typeof import('./support/inbox-files')>('expo-file-system');
    // The fresh file-system mock must use this test's directory, never the working directory.
    files.Paths.document = Paths.document;
    permissions = jest.requireActual('@/utils/permissions');
    lifecycle = jest.requireActual('@/utils/receipt-reminder-lifecycle');
  });
  // Loading Expo installs its own fetch, so the network is faked after it.
  jest.spyOn(globalThis, 'fetch').mockImplementation((url, init) => {
    requests.push({
      url: url as string,
      method: init?.method,
      headers: init?.headers,
      body: init?.body,
    });
    return Promise.resolve(new Response(null, { status: 204 }));
  });
  // As the root layout starts them once navigation is ready.
  const stop = lifecycle.startReceiptReminders({ navigate: jest.fn(), push: jest.fn() });
  const request = permissions.requestPermissionsOnce();
  return { stop, request };
}
const flush = () => new Promise((resolve) => setImmediate(resolve));

let listen: jest.SpiedFunction<typeof AppState.addEventListener>;
const pushTokenPuts = () =>
  requests
    .filter(({ url }) => url.endsWith('/api/v1/receipts/push-token'))
    .map(({ method, body }) => ({ method, body: JSON.parse(String(body)) as unknown }));
const installation = () => new File(Paths.document, 'installation-id').textSync();
const comeBack = async () => {
  listen.mock.lastCall![1]('active');
  await flush();
};

setupInboxFiles();
beforeEach(() => {
  Object.assign(mockDevice, {
    camera: 'undetermined',
    notifications: 'undetermined',
    answers: { camera: 'granted', notifications: 'granted' },
  });
  requests.length = 0;
  listen = jest.spyOn(AppState, 'addEventListener');
});
afterEach(() => jest.restoreAllMocks());

test('allowing notifications at the first-launch prompt registers the push token exactly once', async () => {
  const first = launch();
  await first.request;
  await flush();
  expect(pushTokenPuts()).toEqual([{ method: 'PUT', body: { expo_push_token: token } }]);
  expect(requests[0].headers).toMatchObject({ 'X-Installation-Id': installation() });
  // iOS reports the app active again once the prompt closes.
  await comeBack();
  expect(pushTokenPuts()).toHaveLength(1);
  first.stop?.();

  // Every launch registers again, with no prompt.
  const next = launch();
  await next.request;
  await flush();
  expect(pushTokenPuts()).toHaveLength(2);
  next.stop?.();
});

test('notifications denied at the first-launch prompt and turned on in Settings register exactly once on return', async () => {
  mockDevice.answers.notifications = 'denied';
  const app = launch();
  await app.request;
  await flush();
  await comeBack();
  expect(pushTokenPuts()).toEqual([]);

  // Turned on in Settings, then back to the app.
  mockDevice.notifications = 'granted';
  await comeBack();
  expect(pushTokenPuts()).toEqual([{ method: 'PUT', body: { expo_push_token: token } }]);
  await comeBack();
  expect(pushTokenPuts()).toHaveLength(1);
  app.stop?.();
});
