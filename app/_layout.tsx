import { useEffect } from 'react';
import { router, Stack, useRootNavigationState } from 'expo-router';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { requestPermissionsOnce } from '@/utils/permissions';
import { startReceiptReminders } from '@/utils/receipt-reminder-lifecycle';
import { startScanSync } from '@/utils/scan-sync';
import { screenStatusBar } from '@/utils/screen-status-bar';

export default function RootLayout() {
  const ready = Boolean(useRootNavigationState()?.key);
  useEffect(() => {
    if (ready) return startReceiptReminders(router);
  }, [ready]);
  // The first launch asks for the camera and notifications, back to back, once.
  useEffect(() => {
    if (ready) void requestPermissionsOnce();
  }, [ready]);
  // Uploads waiting photos and picks up finished scans from launch on.
  useEffect(() => startScanSync(), []);

  return (
    <SafeAreaProvider>
      <Stack
        screenOptions={{
          headerShown: false,
          contentStyle: { backgroundColor: '#F5F5F7' },
          animation: 'slide_from_right',
          statusBarStyle: screenStatusBar,
        }}
      />
    </SafeAreaProvider>
  );
}
