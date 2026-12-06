import { userEvent } from '@testing-library/react-native';
import { act, renderRouter, screen, type RenderRouterResult } from 'expo-router/testing-library';
import { router } from 'expo-router';
import { useCameraPermissions, type PermissionResponse } from 'expo-camera';
import { AppState, Text } from 'react-native';
import { createPhotoDraft, saveDraft } from '@/utils/receipt-inbox';
import { prepareScan } from '@/utils/scan-request';
import RootLayout from '../app/_layout';
import HomeScreen from '../app/index';
import LoadingScreen from '../app/loading';
import { samplePhoto, setupInboxFiles } from './support/inbox-files';

// The status bar each screen asks for, under the real root layout and router, with the
// real home screen, camera and waiting screen. On iOS the top screen of the native stack
// decides the status bar, whatever a `StatusBar` component says, so the style a screen hands
// react-native-screens is the one the phone shows: light over the camera's black, dark over
// every other screen's light background, in both system appearances.

jest.mock('expo-camera', () => {
  const { View } = jest.requireActual<typeof import('react-native')>('react-native');
  return { useCameraPermissions: jest.fn(), CameraView: () => <View testID="camera-feed" /> };
});
jest.mock('expo-image-picker', () => ({ launchImageLibraryAsync: jest.fn() }));
jest.mock('expo-constants', () => ({
  get expoConfig() {
    return { extra: {} };
  },
}));
jest.mock('expo-file-system', () =>
  jest.requireActual<typeof import('./support/inbox-files')>('./support/inbox-files'),
);
// The first-launch prompts, open until a test answers them.
const mockLaunchRequest = { settled: true, listeners: new Set<() => void>() };
jest.mock('@/utils/permissions', () => {
  const { useSyncExternalStore } = jest.requireActual<typeof import('react')>('react');
  const subscribe = (listener: () => void) => {
    mockLaunchRequest.listeners.add(listener);
    return () => mockLaunchRequest.listeners.delete(listener);
  };
  return {
    requestPermissionsOnce: () => Promise.resolve(),
    usePermissionRequestSettled: () =>
      useSyncExternalStore(subscribe, () => mockLaunchRequest.settled),
  };
});
jest.mock('@/utils/receipt-reminder-lifecycle', () => ({
  startReceiptReminders: () => () => {},
  setActiveReceiptDraft: () => () => {},
}));
jest.mock('@/utils/scan-notifications', () => ({ dismissScanNotifications: jest.fn() }));
jest.mock('@/utils/scan-sync', () => ({
  startScanSync: () => () => {},
  uploadScan: jest.fn(),
  syncScans: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('@react-native-community/netinfo', () => ({
  __esModule: true,
  default: { fetch: jest.fn(), addEventListener: jest.fn() },
}));

const routes = {
  _layout: RootLayout,
  index: HomeScreen,
  loading: LoadingScreen,
  inbox: () => <Text>Inbox</Text>,
};
let view: RenderRouterResult;
const user = userEvent.setup();

// The style each screen of the stack asks for, bottom first: the last one is on top.
function statusBars() {
  type Node = { type: string; props: Record<string, unknown>; children: Node[] | null };
  const styles: unknown[] = [];
  const visit = (node: Node | Node[] | string | null) => {
    if (Array.isArray(node)) node.forEach(visit);
    else if (node && typeof node === 'object') {
      if (node.type === 'RNSScreen') styles.push(node.props.statusBarStyle);
      node.children?.forEach(visit);
    }
  };
  visit(view.toJSON() as Node | Node[] | null);
  return styles;
}

const cameraAccess = (granted: boolean) =>
  jest
    .mocked(useCameraPermissions)
    .mockReturnValue([
      { granted, canAskAgain: false } as PermissionResponse,
      jest.fn(),
      jest.fn().mockResolvedValue({}),
    ]);

setupInboxFiles();
const previousState = AppState.currentState;
beforeEach(() => {
  // The camera runs only while the app is active.
  AppState.currentState = 'active';
  mockLaunchRequest.settled = true;
  cameraAccess(true);
});
afterAll(() => {
  AppState.currentState = previousState;
});

test('the home screen’s camera has a light status bar, behind the first-launch prompts and after them', async () => {
  mockLaunchRequest.settled = false;
  view = await renderRouter(routes, { initialUrl: '/' });
  expect(statusBars()).toEqual(['light']);

  await act(() => {
    mockLaunchRequest.settled = true;
    for (const listener of mockLaunchRequest.listeners) listener();
  });
  expect(screen.getByTestId('camera-feed')).toBeOnTheScreen();
  expect(statusBars()).toEqual(['light']);
});

test('a screen over the camera has a dark status bar, and going back gives the camera its light one', async () => {
  view = await renderRouter(routes, { initialUrl: '/' });
  await act(() => router.push('/inbox'));
  expect(statusBars().at(-1)).toBe('dark');
  // The camera is released while it is covered, and asks for nothing light.
  expect(statusBars()).toEqual(['dark', 'dark']);

  await act(() => router.back());
  expect(screen.getByTestId('camera-feed')).toBeOnTheScreen();
  expect(statusBars()).toEqual(['light']);
});

test('the camera access page, drawn on a light background, keeps the dark status bar', async () => {
  cameraAccess(false);
  view = await renderRouter(routes, { initialUrl: '/' });
  expect(screen.getByText('Camera access')).toBeOnTheScreen();
  expect(statusBars()).toEqual(['dark']);
});

test('the waiting screen has a light status bar only while its camera is open', async () => {
  const draft = await createPhotoDraft(samplePhoto().uri);
  saveDraft({ ...draft, scan: { ...draft.scan!, status: 'unreadable' } });
  view = await renderRouter(routes, { initialUrl: '/' });
  await act(() => router.push(prepareScan({ draftId: draft.id })));
  expect(screen.getByText('Couldn’t read the receipt')).toBeOnTheScreen();
  expect(statusBars().at(-1)).toBe('dark');

  await user.press(screen.getByText('Retake photo'));
  expect(screen.getByTestId('camera-feed')).toBeOnTheScreen();
  expect(statusBars().at(-1)).toBe('light');

  await user.press(screen.getByText('Close'));
  expect(screen.getByText('Couldn’t read the receipt')).toBeOnTheScreen();
  expect(statusBars().at(-1)).toBe('dark');
});
