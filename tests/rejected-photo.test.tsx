import { userEvent } from '@testing-library/react-native';
import {
  renderRouter,
  screen,
  waitFor,
  type RenderRouterResult,
} from 'expo-router/testing-library';
import { uuid } from 'expo';
import { randomUUID } from 'node:crypto';
import NetInfo from '@react-native-community/netinfo';
import { Alert, AppState } from 'react-native';
import * as ImagePicker from 'expo-image-picker';
import type { CameraViewProps } from 'expo-camera';
import { listDrafts } from '@/utils/receipt-inbox';
import RootLayout from '../app/_layout';
import HomeScreen from '../app/index';
import ReceiptInboxScreen from '../app/inbox';
import LoadingScreen from '../app/loading';
import { File, Paths, setupInboxFiles } from './support/inbox-files';

// A photo the backend will never take, in the app as it runs: the real root layout,
// home screen, camera, waiting screen and inbox under the real router, over the real
// sync loop, scan client and drafts. Only the phone is faked (its camera, photo
// library, files, notifications and connection) and the backend, which answers a
// photo over its photo host's size limit as the real one does: 413, in its own words.

const mockCamera = { photo: '' };
jest.mock('expo-camera', () => {
  const { useEffect, useImperativeHandle } = jest.requireActual<typeof import('react')>('react');
  const { View } = jest.requireActual<typeof import('react-native')>('react-native');
  return {
    useCameraPermissions: () => [{ granted: true }, jest.fn(), () => Promise.resolve({})],
    CameraView: ({
      ref,
      onCameraReady,
    }: CameraViewProps & { ref?: import('react').Ref<{ takePictureAsync: () => unknown }> }) => {
      useImperativeHandle(ref, () => ({
        takePictureAsync: () => Promise.resolve({ uri: mockCamera.photo }),
      }));
      useEffect(() => onCameraReady?.(), [onCameraReady]);
      return <View testID="camera-feed" />;
    },
  };
});
jest.mock('expo-image-picker', () => ({ launchImageLibraryAsync: jest.fn() }));
jest.mock('expo-notifications', () => ({
  DEFAULT_ACTION_IDENTIFIER: 'open',
  IosAuthorizationStatus: { PROVISIONAL: 3, EPHEMERAL: 4 },
  AndroidImportance: { DEFAULT: 3, NONE: 0 },
  SchedulableTriggerInputTypes: { DATE: 'date', CALENDAR: 'calendar' },
  setNotificationHandler: () => {},
  addNotificationResponseReceivedListener: () => ({ remove: () => {} }),
  getLastNotificationResponse: () => null,
  clearLastNotificationResponse: () => {},
  getPresentedNotificationsAsync: () => Promise.resolve([]),
  dismissNotificationAsync: () => Promise.resolve(),
}));
// A native build registers no push token.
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
// The first-launch prompts were answered on an earlier launch.
jest.mock('@/utils/permissions', () => ({
  requestPermissionsOnce: () => Promise.resolve(),
  subscribeToPermissionRequest: () => () => {},
  usePermissionRequestSettled: () => true,
}));
jest.mock('@/utils/receipt-reminders', () => ({
  ...jest.requireActual<typeof import('@/utils/receipt-reminders')>('@/utils/receipt-reminders'),
  getReceiptReminderPermission: () => Promise.resolve('enabled'),
  syncReceiptReminders: () => Promise.resolve(),
}));
jest.mock('@react-native-community/netinfo', () => ({
  __esModule: true,
  default: { fetch: jest.fn(), addEventListener: jest.fn(() => () => {}) },
}));

// The backend's photo host takes photos up to this size, like a Cloudinary plan's limit.
const hostLimit = 10 * 2 ** 20;
const backend = {
  // Every upload it was sent: the scan ID and the photo's size.
  uploads: [] as { scanId: string; bytes: number }[],
};
function photo(name: string, bytes: number) {
  const file = new File(Paths.document, name);
  file.writeSync('x'.repeat(bytes));
  return file.uri;
}
const libraryHolds = (uri: string) =>
  jest.mocked(ImagePicker.launchImageLibraryAsync).mockResolvedValue({
    canceled: false,
    assets: [{ uri } as ImagePicker.ImagePickerAsset],
  });

const routes = {
  _layout: RootLayout,
  index: HomeScreen,
  loading: LoadingScreen,
  inbox: ReceiptInboxScreen,
};
let view: RenderRouterResult;
const user = userEvent.setup();
const press = (name: string) => user.press(screen.getByRole('button', { name }));
// The inbox's rows as a screen reader says them.
const inboxRows = () =>
  screen
    .getAllByRole('button')
    .map((button) => button.props.accessibilityLabel as string)
    .filter((label) => label?.endsWith(', Receipt photo'));

const rejectedTitle = 'Couldn’t use this photo';
const rejectedDetail = 'It’s too large or the wrong format. Take a new photo or choose another.';

setupInboxFiles();
const previousState = AppState.currentState;
beforeEach(() => {
  AppState.currentState = 'active';
  backend.uploads = [];
  jest.spyOn(uuid, 'v4').mockImplementation(randomUUID);
  jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  jest
    .mocked(NetInfo.fetch)
    .mockResolvedValue({ isConnected: true } as Awaited<ReturnType<typeof NetInfo.fetch>>);
  // The test environment's FormData flattens files to text, so read what was appended.
  const photos = new WeakMap<FormData, File>();
  jest.spyOn(FormData.prototype, 'append').mockImplementation(function (
    this: FormData,
    name: string,
    value: unknown,
  ) {
    if (name === 'file') photos.set(this, value as File);
  });
  jest.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const scanId = (input as string).split('/scans/')[1];
    const answer = (status: number, body?: unknown) =>
      Promise.resolve(new Response(body === undefined ? null : JSON.stringify(body), { status }));
    if (init?.method === 'DELETE') return answer(204);
    const queued = { scan_id: scanId, status: 'queued', captured_at: '2026-11-28T14:00:00+09:00' };
    if (init?.method !== 'PUT') return answer(200, queued);
    const bytes = photos.get(init.body as FormData)!.size;
    backend.uploads.push({ scanId, bytes });
    return bytes > hostLimit
      ? answer(413, { detail: 'The photo host refused this photo.' })
      : answer(202, queued);
  });
});
afterEach(async () => {
  await view.unmount();
  AppState.currentState = previousState;
  jest.restoreAllMocks();
});

test('a photo the backend will never take says so, and another photo takes its place', async () => {
  const large = photo('IMG_0042.jpg', hostLimit + 1);
  libraryHolds(large);
  view = await renderRouter(routes, { initialUrl: '/' });
  await press('Pick from library');

  // Not the screen of a receipt that could not be read: nothing was wrong with the framing.
  expect(await screen.findByText(rejectedTitle)).toBeOnTheScreen();
  expect(screen.getByText(rejectedDetail)).toBeOnTheScreen();
  expect(screen.queryByText('Couldn’t read the receipt')).toBeNull();
  expect(
    screen.queryByText('Retake the photo with every item, the tax, and the total visible.'),
  ).toBeNull();
  expect(backend.uploads).toHaveLength(1);

  // The inbox names the same reason.
  await press('Back');
  await press('Receipt inbox');
  await waitFor(() => expect(inboxRows()).toEqual(['Couldn’t use photo, Receipt photo']));

  // Opened from there, the photo is not sent a second time: no upload of it gets through.
  await press('Couldn’t use photo, Receipt photo');
  expect(await screen.findByText(rejectedTitle)).toBeOnTheScreen();
  expect(backend.uploads).toHaveLength(1);

  // The same library photo again is refused again, and the screen still says why.
  await press('Use another photo');
  await press('Pick from library');
  await waitFor(() => expect(backend.uploads).toHaveLength(2));
  expect(await screen.findByText(rejectedTitle)).toBeOnTheScreen();
  expect(backend.uploads[1].scanId).not.toBe(backend.uploads[0].scanId);

  // A photo the host accepts, from the camera here, takes its place in the same receipt.
  mockCamera.photo = photo('capture.jpg', 2 * 2 ** 20);
  await press('Use another photo');
  await press('Capture receipt');
  expect(await screen.findByText('Reading receipt')).toBeOnTheScreen();
  expect(backend.uploads.map(({ bytes }) => bytes > hostLimit)).toEqual([true, true, false]);
  expect(listDrafts()).toHaveLength(1);
  expect(listDrafts()[0].scan).toMatchObject({ id: backend.uploads[2].scanId, status: 'queued' });
});
