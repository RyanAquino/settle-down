import { render, screen, userEvent } from '@testing-library/react-native';
import { useCameraPermissions, type PermissionResponse } from 'expo-camera';
import * as ImagePicker from 'expo-image-picker';
import { router } from 'expo-router';
import { AppState } from 'react-native';
import { pendingScan } from '@/utils/scan-request';
import CameraScreen from '../app/camera';

// The camera as the home screen uses it, and as the waiting screen embeds it to
// retake an unreadable photo: there it hands every photo back, and offers Close.

jest.mock('expo-camera', () => ({ useCameraPermissions: jest.fn() }));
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
    }: {
      onCapture: (uri: string) => void;
      onPickFromLibrary: () => Promise<void>;
    }) => (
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

const permission = (granted: boolean | null) =>
  jest
    .mocked(useCameraPermissions)
    .mockReturnValue([
      granted === null ? null : ({ granted, canAskAgain: true } as PermissionResponse),
      jest.fn(),
      jest.fn(),
    ]);

beforeEach(() => {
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
