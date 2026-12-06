import { act, render, screen, userEvent } from '@testing-library/react-native';
import { useCameraPermissions, type PermissionResponse } from 'expo-camera';
import * as ImagePicker from 'expo-image-picker';
import { router } from 'expo-router';
import { AppState, Linking } from 'react-native';
import { pendingScan } from '@/utils/scan-request';
import CameraScreen from '../app/camera';

// The camera as the home screen uses it, and as the waiting screen embeds it to
// retake an unreadable photo: there it hands every photo back, and offers Close.

jest.mock('expo-camera', () => ({ useCameraPermissions: jest.fn() }));
// The first-launch permission request, answered unless a test leaves it open.
const mockLaunchRequest = { settled: true, listeners: new Set<() => void>() };
jest.mock('@/utils/permissions', () => {
  const { useSyncExternalStore } = jest.requireActual<typeof import('react')>('react');
  const subscribe = (listener: () => void) => {
    mockLaunchRequest.listeners.add(listener);
    return () => mockLaunchRequest.listeners.delete(listener);
  };
  return {
    usePermissionRequestSettled: () =>
      useSyncExternalStore(subscribe, () => mockLaunchRequest.settled),
  };
});
jest.mock('expo-image-picker', () => ({ launchImageLibraryAsync: jest.fn() }));
jest.mock('expo-router', () => ({
  useFocusEffect: (effect: () => void) => {
    const { useEffect } = jest.requireActual<typeof import('react')>('react');
    useEffect(effect, [effect]);
  },
  useLocalSearchParams: () => ({}),
  router: { push: jest.fn() },
}));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock('@/components/camera-session', () => {
  const { Pressable, Text, View } =
    jest.requireActual<typeof import('react-native')>('react-native');
  return {
    CameraSession: ({
      onCapture,
      onPickFromLibrary,
      live = true,
    }: {
      onCapture: (uri: string) => void;
      onPickFromLibrary: () => Promise<void>;
      live?: boolean;
    }) =>
      // Its own tests cover the idle controls; here they stand for the screen behind.
      !live ? (
        <Text>Camera controls</Text>
      ) : (
        <View>
          <Pressable accessibilityRole="button" onPress={() => onCapture('file:///captured.jpg')}>
            <Text>Take photo</Text>
          </Pressable>
          <Pressable accessibilityRole="button" onPress={() => void onPickFromLibrary()}>
            <Text>Library</Text>
          </Pressable>
        </View>
      ),
  };
});

const requestCamera = jest.fn();
const permission = (granted: boolean | null) =>
  jest
    .mocked(useCameraPermissions)
    .mockReturnValue([
      granted === null ? null : ({ granted, canAskAgain: true } as PermissionResponse),
      requestCamera,
      jest.fn().mockResolvedValue({}),
    ]);

beforeEach(() => {
  mockLaunchRequest.settled = true;
  // The camera runs only while the app is active.
  AppState.currentState = 'active';
  permission(true);
  jest.mocked(ImagePicker.launchImageLibraryAsync).mockResolvedValue({
    canceled: false,
    assets: [{ uri: 'file:///picked.jpg' } as ImagePicker.ImagePickerAsset],
  });
});

test.each([true, false])(
  'a retake gets the photo back instead of starting a new scan (camera allowed: %s)',
  async (granted) => {
    permission(granted);
    const onPhoto = jest.fn();
    const onClose = jest.fn();
    const user = userEvent.setup();
    await render(<CameraScreen onPhoto={onPhoto} onClose={onClose} />);

    await user.press(
      screen.getByRole('button', { name: granted ? 'Library' : 'Pick from library' }),
    );
    expect(onPhoto).toHaveBeenCalledWith('file:///picked.jpg', true);
    if (granted) {
      await user.press(screen.getByRole('button', { name: 'Take photo' }));
      expect(onPhoto).toHaveBeenLastCalledWith('file:///captured.jpg', false);
    }
    expect(router.push).not.toHaveBeenCalled();

    await user.press(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  },
);

test('a retake can close the camera while its permission is still loading', async () => {
  permission(null);
  const onClose = jest.fn();
  await render(<CameraScreen onPhoto={jest.fn()} onClose={onClose} />);
  expect(screen.getByText('Camera controls')).toBeOnTheScreen();
  await userEvent.setup().press(screen.getByRole('button', { name: 'Close' }));
  expect(onClose).toHaveBeenCalledTimes(1);
});

test('the home screen scans each photo it takes or picks, with no Close', async () => {
  const user = userEvent.setup();
  await render(<CameraScreen />);
  expect(screen.queryByRole('button', { name: 'Close' })).toBeNull();

  await user.press(screen.getByRole('button', { name: 'Library' }));
  await user.press(screen.getByRole('button', { name: 'Take photo' }));
  const requests = jest
    .mocked(router.push)
    .mock.calls.map(([href]) =>
      pendingScan((href as unknown as { params: { request: string } }).params.request),
    );
  expect(requests).toEqual([
    { photoUri: 'file:///picked.jpg', fromLibrary: true },
    { photoUri: 'file:///captured.jpg' },
  ]);
});

test('while the first-launch prompts are open, the camera reads no permission and shows nothing to press', async () => {
  mockLaunchRequest.settled = false;
  const onClose = jest.fn();
  await render(<CameraScreen onPhoto={jest.fn()} onClose={onClose} />);
  expect(useCameraPermissions).not.toHaveBeenCalled();
  // Its controls show behind the prompts, idle, so answering them moves nothing.
  expect(screen.getByText('Camera controls')).toBeOnTheScreen();
  // Only a retake's Close, which the prompts cover anyway.
  const close = screen.getByRole('button', { name: 'Close' });
  expect(screen.getAllByRole('button')).toEqual([close]);
  expect(screen.queryByText('Camera access')).toBeNull();
  await userEvent.setup().press(close);
  expect(onClose).toHaveBeenCalledTimes(1);

  // Answered: the camera reads its permission now, so it never shows one from before the prompt.
  await act(() => {
    mockLaunchRequest.settled = true;
    for (const listener of mockLaunchRequest.listeners) listener();
  });
  expect(useCameraPermissions).toHaveBeenCalled();
  expect(screen.getByRole('button', { name: 'Take photo' })).toBeOnTheScreen();
});

test('without camera access the screen links to Settings and never asks, even where it could', async () => {
  permission(false);
  const openSettings = jest.spyOn(Linking, 'openSettings').mockResolvedValue(undefined);
  const user = userEvent.setup();
  await render(<CameraScreen />);
  expect(screen.getByText('Camera access')).toBeOnTheScreen();
  expect(screen.queryByText('Allow camera')).toBeNull();
  await user.press(screen.getByRole('button', { name: 'Open settings' }));
  expect(openSettings).toHaveBeenCalledTimes(1);
  expect(requestCamera).not.toHaveBeenCalled();

  // Library photos need no permission at all.
  await user.press(screen.getByRole('button', { name: 'Pick from library' }));
  expect(ImagePicker.launchImageLibraryAsync).toHaveBeenCalledTimes(1);
  expect(router.push).toHaveBeenCalledTimes(1);
  openSettings.mockRestore();
});
