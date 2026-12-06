import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { act, renderHook } from '@testing-library/react-native';
import { Platform } from 'react-native';
import { requestPermissionsOnce, usePermissionRequestSettled } from '@/utils/permissions';
import { File, Paths, setupInboxFiles } from './support/inbox-files';

// One phone across launches: what the OS remembers, and how the person answers
// each prompt. Every launch loads the app's modules afresh and keeps only the disk.
type Answer = 'granted' | 'denied';
type Prompt = 'camera' | 'notifications';
const mockDevice = {
  os: 'ios',
  camera: 'undetermined' as Answer | 'undetermined',
  notifications: 'undetermined' as Answer | 'undetermined',
  // null leaves the prompt open, as when the app is killed before it is answered.
  answers: {} as Record<Prompt, Answer | null>,
  failCameraCheck: false,
  // The prompts in the order they were shown, and the Android channel created before one.
  log: [] as string[],
};
function mockPrompt(prompt: Prompt) {
  mockDevice.log.push(prompt);
  const answer = mockDevice.answers[prompt];
  if (!answer) return new Promise<never>(() => {});
  mockDevice[prompt] = answer;
  return Promise.resolve({ status: answer, granted: answer === 'granted' });
}
function mockNotificationPermission() {
  const status = mockDevice.notifications;
  // Android 13+ reports a permission it never asked for as denied, and lets it be asked
  // again after one denial, so the two look the same there.
  if (mockDevice.os === 'android' && status !== 'granted') {
    return { status: 'denied', granted: false, canAskAgain: true };
  }
  return { status, granted: status === 'granted', canAskAgain: status === 'undetermined' };
}

jest.mock('expo-file-system', () =>
  jest.requireActual<typeof import('./support/inbox-files')>('./support/inbox-files'),
);
jest.mock('expo-camera', () => ({
  Camera: {
    getCameraPermissionsAsync: () =>
      mockDevice.failCameraCheck
        ? Promise.reject(new Error('Camera unavailable'))
        : Promise.resolve({ status: mockDevice.camera, granted: mockDevice.camera === 'granted' }),
    requestCameraPermissionsAsync: () => mockPrompt('camera'),
  },
}));
jest.mock('expo-notifications', () => ({
  IosAuthorizationStatus: { PROVISIONAL: 3, EPHEMERAL: 4 },
  AndroidImportance: { DEFAULT: 3, NONE: 0 },
  getPermissionsAsync: () => Promise.resolve(mockNotificationPermission()),
  requestPermissionsAsync: () => mockPrompt('notifications'),
  setNotificationChannelAsync: () => {
    mockDevice.log.push('channel');
    return Promise.resolve(null);
  },
  getNotificationChannelAsync: () => Promise.resolve(null),
}));

// A launch: the app's modules loaded afresh on this phone.
function launch() {
  let permissions!: typeof import('@/utils/permissions');
  let reminders!: typeof import('@/utils/receipt-reminders');
  // React Native resolves Platform lazily, from the shared registry, so set it there.
  Platform.OS = mockDevice.os as typeof Platform.OS;
  jest.isolateModules(() => {
    const files = jest.requireMock<typeof import('./support/inbox-files')>('expo-file-system');
    // The fresh file-system mock must use this test's directory, never the working directory.
    files.Paths.document = Paths.document;
    permissions = jest.requireActual('@/utils/permissions');
    reminders = jest.requireActual('@/utils/receipt-reminders');
  });
  const answered = jest.fn();
  permissions.subscribeToPermissionRequest(answered);
  return {
    request: () => permissions.requestPermissionsOnce(),
    answered,
    notifications: () => reminders.getReceiptReminderPermission(),
  };
}
const flush = () => new Promise((resolve) => setImmediate(resolve));
const marker = () => new File(Paths.document, 'permissions-requested');

const originalOS = Platform.OS;
setupInboxFiles();
beforeEach(() => {
  Platform.OS = 'ios';
  Object.assign(mockDevice, {
    os: 'ios',
    camera: 'undetermined',
    notifications: 'undetermined',
    answers: { camera: 'granted', notifications: 'granted' },
    failCameraCheck: false,
    log: [],
  });
});
afterEach(() => jest.restoreAllMocks());
afterAll(() => {
  Platform.OS = originalOS;
});

test('a new install asks for the camera, then notifications, back to back, and never again', async () => {
  const first = launch();
  await first.request();
  expect(mockDevice.log).toEqual(['camera', 'notifications']);
  expect(first.answered).toHaveBeenCalledTimes(1);
  expect(await first.notifications()).toBe('enabled');
  expect(marker().exists).toBe(true);

  const next = launch();
  await next.request();
  expect(mockDevice.log).toEqual(['camera', 'notifications']);
  // Finished before this launch, so nothing waits on it.
  expect(next.answered).not.toHaveBeenCalled();
});

test('Android creates the notification channel before its prompt can appear', async () => {
  mockDevice.os = 'android';
  const app = launch();
  expect(await app.notifications()).toBe('undetermined');
  await app.request();
  expect(mockDevice.log).toEqual(['camera', 'channel', 'notifications']);
  expect(await app.notifications()).toBe('enabled');
});

test.each([
  ['granted', 'undetermined', ['notifications']],
  ['denied', 'undetermined', ['notifications']],
  ['undetermined', 'granted', ['camera']],
  ['undetermined', 'denied', ['camera']],
  ['granted', 'denied', []],
] as const)(
  'an install from before this update (camera %s, notifications %s) is asked only what it never answered',
  async (camera, notifications, asked) => {
    Object.assign(mockDevice, { camera, notifications });
    await launch().request();
    expect(mockDevice.log).toEqual(asked);
    expect(marker().exists).toBe(true);
    await launch().request();
    expect(mockDevice.log).toEqual(asked);
  },
);

test('on Android, a notification prompt the old reminder flow already showed is not shown again', async () => {
  Object.assign(mockDevice, { os: 'android', camera: 'granted', notifications: 'denied' });
  // Written by the prompt the app used to show when a receipt was left for later.
  new File(Paths.document, 'receipt-reminder-permission-requested').writeSync('1');
  const app = launch();
  await app.request();
  expect(mockDevice.log).toEqual([]);
  expect(await app.notifications()).toBe('denied');
});

test('denied answers finish the request: the app goes on without them and never asks again', async () => {
  mockDevice.answers = { camera: 'denied', notifications: 'denied' };
  const app = launch();
  await app.request();
  expect(mockDevice.log).toEqual(['camera', 'notifications']);
  expect(app.answered).toHaveBeenCalledTimes(1);
  expect(mockDevice.camera).toBe('denied');
  expect(await app.notifications()).toBe('denied');
  await launch().request();
  expect(mockDevice.log).toEqual(['camera', 'notifications']);
});

test('a launch killed with a prompt open asks again next time, only for what is still unanswered', async () => {
  mockDevice.answers.notifications = null;
  const killed = launch();
  void killed.request();
  await flush();
  expect(mockDevice.log).toEqual(['camera', 'notifications']);
  expect(killed.answered).not.toHaveBeenCalled();
  expect(marker().exists).toBe(false);

  mockDevice.answers.notifications = 'granted';
  await launch().request();
  expect(mockDevice.log).toEqual(['camera', 'notifications', 'notifications']);
  await launch().request();
  expect(mockDevice.log).toHaveLength(3);
});

test('one launch asks once however often the request starts (a remounted layout, Strict Mode)', async () => {
  const app = launch();
  await Promise.all([app.request(), app.request(), app.request()]);
  expect(mockDevice.log).toEqual(['camera', 'notifications']);
  expect(app.answered).toHaveBeenCalledTimes(1);
  await app.request();
  expect(mockDevice.log).toEqual(['camera', 'notifications']);
});

test('a request that fails lets this launch carry on and runs again on the next', async () => {
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  mockDevice.failCameraCheck = true;
  const failed = launch();
  await failed.request();
  expect(warn).toHaveBeenCalledTimes(1);
  expect(failed.answered).toHaveBeenCalledTimes(1);
  expect(mockDevice.log).toEqual([]);
  expect(marker().exists).toBe(false);

  mockDevice.failCameraCheck = false;
  await launch().request();
  expect(mockDevice.log).toEqual(['camera', 'notifications']);
});

test('outside iOS and Android nothing is asked', async () => {
  mockDevice.os = 'web';
  const app = launch();
  await app.request();
  expect(mockDevice.log).toEqual([]);
  expect(app.answered).not.toHaveBeenCalled();
});

test('screens wait until this launch’s request has its answers', async () => {
  const { result } = await renderHook(() => usePermissionRequestSettled());
  expect(result.current).toBe(false);
  await act(() => requestPermissionsOnce());
  expect(result.current).toBe(true);
  expect(mockDevice.log).toEqual(['camera', 'notifications']);
});

test('nothing else in the app asks for a permission', () => {
  const root = path.resolve(__dirname, '..');
  const asks: Record<string, string[]> = {};
  for (const folder of ['app', 'components', 'utils']) {
    const files = readdirSync(path.join(root, folder), { recursive: true, encoding: 'utf8' });
    for (const file of files.filter((name) => /\.tsx?$/.test(name))) {
      const source = readFileSync(path.join(root, folder, file), 'utf8');
      // Every way Expo asks: requestPermissionsAsync, request…PermissionsAsync, a permission
      // hook's requestPermission, and this app's own request functions.
      const found = new Set(source.match(/\brequest\w*Permission\w*/g));
      if (found.size) asks[path.join(folder, file)] = [...found].sort();
    }
  }
  expect(asks).toEqual({
    [path.join('app', '_layout.tsx')]: ['requestPermissionsOnce'],
    [path.join('utils', 'permissions.ts')]: [
      'requestCameraPermissionsAsync',
      'requestNotificationPermission',
      'requestPermissionsOnce',
    ],
    [path.join('utils', 'receipt-reminders.ts')]: [
      'requestNotificationPermission',
      'requestPermissionsAsync',
    ],
  });
});
