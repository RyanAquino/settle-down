import { act, render, screen } from '@testing-library/react-native';
import HomeScreen from '../app/index';

// The first-launch permission request, left open until a test answers it.
const mockLaunchRequest = { settled: false, listeners: new Set<() => void>() };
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
jest.mock('expo-constants', () => ({
  expoConfig: { extra: { verifyOfflineImport: true, verifyReceiptReminders: true } },
}));
jest.mock('expo-router', () => ({
  useFocusEffect: (effect: () => void) => {
    const { useEffect } = jest.requireActual<typeof import('react')>('react');
    useEffect(effect, [effect]);
  },
  router: { push: jest.fn() },
}));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock('../app/camera', () => {
  const { Text } = jest.requireActual<typeof import('react-native')>('react-native');
  return { __esModule: true, default: () => <Text>Camera</Text> };
});

test('the home screen shows behind the first-launch prompts, with nothing to press or focus', async () => {
  await render(<HomeScreen />);
  // The camera and the Inbox button are laid out already, so answering moves nothing.
  expect(screen.getByText('Camera', { includeHiddenElements: true })).toBeTruthy();
  expect(screen.getByText('Inbox', { includeHiddenElements: true })).toBeTruthy();
  expect(screen.queryAllByRole('button')).toEqual([]);
  const root = screen.getByText('Camera', { includeHiddenElements: true }).parent;
  expect(root).toHaveProp('pointerEvents', 'none');

  await act(() => {
    mockLaunchRequest.settled = true;
    for (const listener of mockLaunchRequest.listeners) listener();
  });
  expect(screen.getByText('Camera')).toBeOnTheScreen();
  expect(screen.getByRole('button', { name: 'Receipt inbox' })).toBeOnTheScreen();
  expect(screen.getByRole('button', { name: 'Save offline reminder photo' })).toBeOnTheScreen();
});
