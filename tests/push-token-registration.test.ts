import { randomUUID } from 'node:crypto';
import { AppState } from 'react-native';
import { File, Paths, setupInboxFiles } from './support/inbox-files';

// The app's real launch path, from the first-launch permission request through the
// lifecycle to PUT /push-token, with only the phone and the network faked: push
// needs no opt-in, however notifications were allowed.

type Answer = 'granted' | 'denied';
type Connection = (state: { isConnected: boolean | null }) => void;
const mockDevice = {
  camera: 'undetermined' as Answer | 'undetermined',
  notifications: 'undetermined' as Answer | 'undetermined',
  answers: { camera: 'granted', notifications: 'granted' } as Record<string, Answer>,
  // How many permission prompts the phone showed.
  prompts: 0,
  connection: new Set<Connection>(),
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
      mockDevice.prompts++;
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
    mockDevice.prompts++;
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
jest.mock('@react-native-community/netinfo', () => ({
  __esModule: true,
  default: {
    addEventListener: (listener: Connection) => {
      mockDevice.connection.add(listener);
      return () => mockDevice.connection.delete(listener);
    },
  },
}));
// Scan pickup has its own tests; here it would only reach for the network.
jest.mock('@/utils/scan-sync', () => ({ syncScans: () => Promise.resolve() }));

const requests: { url: string; method?: string; headers?: unknown; body?: unknown }[] = [];
// How the backend answers each PUT /push-token in turn; 204 once these run out.
let answers: (() => Promise<Response>)[] = [];
const refusal = (status: number, retryAfter: string) => () =>
  Promise.resolve(new Response(null, { status, headers: { 'Retry-After': retryAfter } }));
const unavailable = refusal(503, '5');
const unreachable = () => Promise.reject(new TypeError('Network request failed'));
const silent = () => new Promise<Response>(() => {});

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
    const answer = answers.shift() ?? (() => Promise.resolve(new Response(null, { status: 204 })));
    return new Promise<Response>((resolve, reject) => {
      // A request cut off at its time limit, as fetch reports it.
      init?.signal?.addEventListener('abort', () => reject(new Error('Aborted')));
      answer().then(resolve, reject);
    });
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

const connection = (isConnected: boolean) => {
  for (const listener of mockDevice.connection) listener({ isConnected });
};

setupInboxFiles();
beforeEach(() => {
  Object.assign(mockDevice, {
    camera: 'undetermined',
    notifications: 'undetermined',
    answers: { camera: 'granted', notifications: 'granted' },
    prompts: 0,
  });
  mockDevice.connection.clear();
  requests.length = 0;
  answers = [];
  listen = jest.spyOn(AppState, 'addEventListener');
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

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

// Until the server has the token, the scans it finishes end without a push.
describe('a registration the server did not take', () => {
  // Notifications were allowed on an earlier launch, so nothing is asked on this one.
  async function launchAllowed() {
    jest.useFakeTimers();
    Object.assign(mockDevice, { camera: 'granted', notifications: 'granted' });
    const app = launch();
    await app.request;
    await jest.advanceTimersByTimeAsync(0);
    return app;
  }

  test('is sent again by itself, after 5 seconds and then twice as long each time, until it is taken', async () => {
    answers = [unavailable, unreachable, silent];
    const app = await launchAllowed();
    expect(pushTokenPuts()).toHaveLength(1);

    // The 503 asked for 5 seconds.
    await jest.advanceTimersByTimeAsync(4999);
    expect(pushTokenPuts()).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(pushTokenPuts()).toHaveLength(2);
    await jest.advanceTimersByTimeAsync(10_000);
    expect(pushTokenPuts()).toHaveLength(3);
    // No answer: the request gives up after 15 seconds, and the next goes out 20 later.
    await jest.advanceTimersByTimeAsync(15_000 + 19_999);
    expect(pushTokenPuts()).toHaveLength(3);
    await jest.advanceTimersByTimeAsync(1);
    expect(pushTokenPuts()).toHaveLength(4);

    // The server has the token now, so that was the last one.
    await jest.advanceTimersByTimeAsync(60 * 60_000);
    listen.mock.lastCall![1]('active');
    await jest.advanceTimersByTimeAsync(0);
    expect(pushTokenPuts()).toEqual(
      Array.from({ length: 4 }, () => ({ method: 'PUT', body: { expo_push_token: token } })),
    );
    expect(mockDevice.prompts).toBe(0);
    app.stop?.();
  });

  test.each([503, 429])(
    'answered %i, is never sent again before the wait the server asked for is over',
    async (status) => {
      answers = [refusal(status, '60'), refusal(status, '120')];
      const app = await launchAllowed();
      expect(pushTokenPuts()).toHaveLength(1);

      // Left to its own waits, it would go out again after 5 seconds.
      await jest.advanceTimersByTimeAsync(30_000);
      expect(pushTokenPuts()).toHaveLength(1);
      // Coming back to the app, or back online, sends at once only when nothing was asked.
      listen.mock.lastCall![1]('active');
      await jest.advanceTimersByTimeAsync(0);
      connection(false);
      connection(true);
      await jest.advanceTimersByTimeAsync(29_999);
      expect(pushTokenPuts()).toHaveLength(1);
      await jest.advanceTimersByTimeAsync(1);
      expect(pushTokenPuts()).toHaveLength(2);

      // Asked to wait two minutes this time, and taken after them.
      await jest.advanceTimersByTimeAsync(119_999);
      expect(pushTokenPuts()).toHaveLength(2);
      await jest.advanceTimersByTimeAsync(1);
      expect(pushTokenPuts()).toHaveLength(3);
      await jest.advanceTimersByTimeAsync(60 * 60_000);
      expect(pushTokenPuts()).toHaveLength(3);
      expect(mockDevice.prompts).toBe(0);
      app.stop?.();
    },
  );

  test('waits while the phone is offline, and is sent as soon as it is back online', async () => {
    answers = [unreachable];
    const app = await launchAllowed();
    expect(pushTokenPuts()).toHaveLength(1);
    connection(false);
    await jest.advanceTimersByTimeAsync(60 * 60_000);
    expect(pushTokenPuts()).toHaveLength(1);

    connection(true);
    await jest.advanceTimersByTimeAsync(0);
    expect(pushTokenPuts()).toHaveLength(2);
    await jest.advanceTimersByTimeAsync(60 * 60_000);
    expect(pushTokenPuts()).toHaveLength(2);
    expect(mockDevice.prompts).toBe(0);
    app.stop?.();
  });
});
