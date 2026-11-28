import { randomUUID } from 'node:crypto';
import { Platform } from 'react-native';
import { isRunningInExpoGo } from 'expo';
import Constants from 'expo-constants';
import * as Notifications from 'expo-notifications';
import { putPushToken } from '@/utils/scan-api';
import {
  dismissScanNotifications,
  parseScanResult,
  pushAvailable,
  registerPushToken,
} from '@/utils/scan-notifications';

jest.mock('expo', () => ({
  ...jest.requireActual<typeof import('expo')>('expo'),
  isRunningInExpoGo: jest.fn(),
}));
jest.mock('expo-constants', () => ({ __esModule: true, default: {} }));
jest.mock('expo-notifications', () => ({
  getExpoPushTokenAsync: jest.fn(),
  getPresentedNotificationsAsync: jest.fn(),
  dismissNotificationAsync: jest.fn(),
}));
jest.mock('@/utils/scan-api', () => ({ putPushToken: jest.fn() }));

const project = randomUUID();
const originalOS = Platform.OS;
beforeEach(() => {
  Platform.OS = 'ios';
  jest.mocked(isRunningInExpoGo).mockReturnValue(true);
  Constants.easConfig = { projectId: project };
});
afterEach(() => {
  Platform.OS = originalOS;
  jest.restoreAllMocks();
});

const scanId = randomUUID();
const presented = (identifier: string, data: Record<string, string>) =>
  ({ request: { identifier, content: { data } } }) as unknown as Notifications.Notification;

test('a scan-result push names its scan and outcome', () => {
  expect(
    parseScanResult({ type: 'scan-result', scanId: scanId.toUpperCase(), status: 'needs_review' }),
  ).toEqual({ type: 'scan-result', scanId, status: 'needs_review' });
  for (const data of [
    null,
    { type: 'receipt-reminder', draftIds: '[]' },
    { type: 'scan-result', scanId: '../draft', status: 'ready' },
    { type: 'scan-result', scanId, status: 'queued' },
  ]) {
    expect(parseScanResult(data)).toBeNull();
  }
});

test.each([
  ['ios', true, true],
  ['ios', false, false],
  ['android', true, false],
  ['android', false, false],
] as const)('push on %s (Expo Go: %s) is available: %s', (os, expoGo, available) => {
  Platform.OS = os;
  jest.mocked(isRunningInExpoGo).mockReturnValue(expoGo);
  expect(pushAvailable()).toBe(available);
});

test('the push token goes to the backend under the EAS project', async () => {
  jest
    .mocked(Notifications.getExpoPushTokenAsync)
    .mockResolvedValue({ type: 'expo', data: 'ExponentPushToken[abc]' });
  jest.mocked(putPushToken).mockResolvedValue(true);
  expect(await registerPushToken()).toBe(true);
  expect(Notifications.getExpoPushTokenAsync).toHaveBeenCalledWith({ projectId: project });
  expect(putPushToken).toHaveBeenCalledWith('ExponentPushToken[abc]');

  jest.mocked(putPushToken).mockResolvedValue(false);
  expect(await registerPushToken()).toBe(false);

  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.mocked(Notifications.getExpoPushTokenAsync).mockRejectedValue(new Error('No APNs token'));
  expect(await registerPushToken()).toBe(false);
  expect(warn).toHaveBeenCalledTimes(1);

  jest.mocked(isRunningInExpoGo).mockReturnValue(false);
  jest.mocked(Notifications.getExpoPushTokenAsync).mockClear();
  expect(await registerPushToken()).toBe(false);
  expect(Notifications.getExpoPushTokenAsync).not.toHaveBeenCalled();
});

test('only the named scans’ notifications are dismissed', async () => {
  const other = randomUUID();
  jest
    .mocked(Notifications.getPresentedNotificationsAsync)
    .mockResolvedValue([
      presented('mine', { type: 'scan-result', scanId, status: 'ready' }),
      presented('other', { type: 'scan-result', scanId: other, status: 'failed' }),
      presented('reminder', { type: 'receipt-reminder', draftIds: JSON.stringify([scanId]) }),
    ]);
  await dismissScanNotifications([scanId.toUpperCase()]);
  expect(jest.mocked(Notifications.dismissNotificationAsync).mock.calls).toEqual([['mine']]);

  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.mocked(Notifications.getPresentedNotificationsAsync).mockRejectedValue(new Error('Denied'));
  await dismissScanNotifications([scanId]);
  expect(warn).toHaveBeenCalledTimes(1);

  Platform.OS = 'web';
  jest.mocked(Notifications.getPresentedNotificationsAsync).mockClear();
  await dismissScanNotifications([scanId]);
  expect(Notifications.getPresentedNotificationsAsync).not.toHaveBeenCalled();
});
