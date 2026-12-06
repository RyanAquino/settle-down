import { act, fireEvent, render, screen, userEvent } from '@testing-library/react-native';
import type { CameraViewProps } from 'expo-camera';
import { CameraSession } from '@/components/camera-session';

const mockTakePicture = jest.fn();
jest.mock('expo-camera', () => {
  const { useImperativeHandle } = jest.requireActual<typeof import('react')>('react');
  const { View } = jest.requireActual<typeof import('react-native')>('react-native');
  return {
    CameraView: ({
      ref,
      ...props
    }: CameraViewProps & { ref?: import('react').Ref<{ takePictureAsync: jest.Mock }> }) => {
      useImperativeHandle(ref, () => ({ takePictureAsync: mockTakePicture }));
      return <View {...props} testID="mock-camera" />;
    },
  };
});
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
// The session sets its screen's status bar, which needs a screen under the router; the
// router-level test (screen-status-bar.test.tsx) covers it.
jest.mock('@/utils/screen-status-bar', () => ({ useScreenStatusBar: () => {} }));

test('the flash button cycles through all three capture modes', async () => {
  const user = userEvent.setup();
  await render(<CameraSession onPickFromLibrary={jest.fn()} onCapture={jest.fn()} />);
  const camera = screen.getByTestId('mock-camera');
  expect(camera).toHaveProp('flash', 'off');
  for (const [current, next] of [
    ['off', 'auto'],
    ['auto', 'on'],
    ['on', 'off'],
  ]) {
    await user.press(screen.getByRole('button', { name: `Flash ${current}` }));
    expect(camera).toHaveProp('flash', next);
    expect(screen.getByRole('button', { name: `Flash ${next}` })).toBeOnTheScreen();
  }
});

function pinchEvent(distance: number, timeStamp: number) {
  const touches = [
    { pageX: 0, pageY: 0 },
    { pageX: distance, pageY: 0 },
  ];
  return {
    nativeEvent: { touches },
    touchHistory: { numberActiveTouches: 2, mostRecentTimeStamp: timeStamp, touchBank: [] },
  };
}

test('the preview still zooms in and out with a pinch', async () => {
  await render(<CameraSession onPickFromLibrary={jest.fn()} onCapture={jest.fn()} />);
  expect(screen.getByText('Pinch to zoom')).toBeOnTheScreen();
  expect(screen.queryByRole('button', { name: /zoom/i })).toBeNull();
  const camera = screen.getByTestId('mock-camera');
  const preview = screen.getByTestId('camera-preview').props as Record<
    'onResponderGrant' | 'onResponderMove' | 'onResponderRelease',
    (event: ReturnType<typeof pinchEvent>) => void
  >;
  await fireEvent(camera, 'cameraReady');
  await act(() => {
    preview.onResponderGrant(pinchEvent(50, 1));
    preview.onResponderMove(pinchEvent(100, 2));
  });
  expect(camera.props.zoom).toBeGreaterThan(0);
  await act(() => {
    preview.onResponderMove(pinchEvent(50, 3));
    preview.onResponderRelease(pinchEvent(50, 4));
  });
  expect(camera).toHaveProp('zoom', 0);
});

test('a capture hands the photo to the screen that opened the camera', async () => {
  mockTakePicture.mockResolvedValue({ uri: 'file:///capture.jpg' });
  const onCapture = jest.fn();
  await render(<CameraSession onPickFromLibrary={jest.fn()} onCapture={onCapture} />);
  await fireEvent(screen.getByTestId('mock-camera'), 'cameraReady');
  await userEvent.setup().press(screen.getByRole('button', { name: 'Capture receipt' }));
  expect(onCapture).toHaveBeenCalledWith('file:///capture.jpg');
  expect(screen.getByRole('button', { name: 'Capture receipt' })).toBeDisabled();
});

test('without live, the same controls show with no camera and nothing to press or focus', async () => {
  const onCapture = jest.fn();
  const onPickFromLibrary = jest.fn();
  await render(
    <CameraSession live={false} onPickFromLibrary={onPickFromLibrary} onCapture={onCapture} />,
  );
  expect(screen.queryByTestId('mock-camera')).toBeNull();
  // The layout is all there, so nothing moves once the camera comes in.
  for (const label of ['Point at a receipt', 'Pinch to zoom', 'Library', 'Flash']) {
    expect(screen.getByText(label, { includeHiddenElements: true })).toBeTruthy();
  }
  // Hidden from VoiceOver, and no button to find or press behind the prompts.
  expect(screen.queryAllByRole('button')).toEqual([]);
  const shutter = screen.getByTestId('capture-receipt', { includeHiddenElements: true });
  expect(shutter).toBeDisabled();
  const root = screen.getByTestId('camera-preview', { includeHiddenElements: true }).parent;
  expect(root).toHaveProp('pointerEvents', 'none');
  await fireEvent.press(screen.getByTestId('pick-receipt', { includeHiddenElements: true }));
  expect(onPickFromLibrary).not.toHaveBeenCalled();
  expect(onCapture).not.toHaveBeenCalled();
});
