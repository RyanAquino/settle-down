import { StrictMode } from 'react';
import { render } from '@testing-library/react-native';
import { router, useRootNavigationState } from 'expo-router';
import { requestPermissionsOnce } from '@/utils/permissions';
import { startReceiptReminders } from '@/utils/receipt-reminder-lifecycle';
import RootLayout from '../app/_layout';

jest.mock('expo-router', () => ({
  Stack: () => null,
  router: { navigate: jest.fn(), push: jest.fn() },
  useRootNavigationState: jest.fn(),
}));
jest.mock('@/utils/permissions', () => ({
  requestPermissionsOnce: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('@/utils/receipt-reminder-lifecycle', () => ({
  startReceiptReminders: jest.fn(() => jest.fn()),
}));
jest.mock('@/utils/scan-sync', () => ({ startScanSync: jest.fn(() => jest.fn()) }));

const navigation = (ready: boolean) =>
  jest
    .mocked(useRootNavigationState)
    .mockReturnValue(
      (ready ? { key: 'root' } : undefined) as ReturnType<typeof useRootNavigationState>,
    );

test('the first-launch permission request starts once navigation is ready, after the notification lifecycle', async () => {
  navigation(false);
  const screen = await render(
    <StrictMode>
      <RootLayout />
    </StrictMode>,
  );
  expect(requestPermissionsOnce).not.toHaveBeenCalled();

  navigation(true);
  await screen.rerender(
    <StrictMode>
      <RootLayout />
    </StrictMode>,
  );
  // Strict Mode runs the effect twice; the request itself asks once per launch.
  expect(requestPermissionsOnce).toHaveBeenCalled();
  // Notification taps open their screens with the app's router.
  expect(startReceiptReminders).toHaveBeenCalledWith(router);
  // The lifecycle is listening before the answers can come in.
  expect(jest.mocked(startReceiptReminders).mock.invocationCallOrder[0]).toBeLessThan(
    jest.mocked(requestPermissionsOnce).mock.invocationCallOrder[0],
  );
});
