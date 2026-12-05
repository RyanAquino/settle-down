import { Platform } from 'react-native';
import { isRunningInExpoGo } from 'expo';
import * as Notifications from 'expo-notifications';
import { z } from 'zod';
import { easProjectId } from '@/utils/eas-project';
import { putPushToken, type PushTokenResponse } from '@/utils/scan-api';

// What the backend puts in a scan-result push. Expo keeps data scalar strings.
const scanResultSchema = z.object({
  type: z.literal('scan-result'),
  scanId: z.uuid().transform((id) => id.toLowerCase()),
  status: z.enum(['ready', 'needs_review', 'unreadable', 'failed']),
});
export type ScanResult = z.output<typeof scanResultSchema>;

export function parseScanResult(data: unknown): ScanResult | null {
  const result = scanResultSchema.safeParse(data);
  return result.success ? result.data : null;
}

// Remote push reaches only Expo Go on iOS, through Expo Go's own credentials.
// Native builds turn remote notifications off and have no FCM configuration,
// and Expo Go for Android has no remote push at all.
export function pushAvailable() {
  return Platform.OS === 'ios' && isRunningInExpoGo();
}

// Tells the backend where to send this installation's scan results. A phone that
// push cannot reach, or that gets no token from Expo, has nothing to register.
export async function registerPushToken(): Promise<PushTokenResponse> {
  if (!pushAvailable()) return { kind: 'error' };
  try {
    const { data } = await Notifications.getExpoPushTokenAsync({ projectId: easProjectId() });
    return await putPushToken(data);
  } catch (error) {
    console.warn('[scan-notifications] Could not register for scan results', error);
    return { kind: 'error' };
  }
}

// Removes the delivered scan-result notifications of these scans, and no others.
export async function dismissScanNotifications(scanIds: string[]) {
  if (Platform.OS !== 'ios' && Platform.OS !== 'android') return;
  const ids = new Set(scanIds.map((id) => id.toLowerCase()));
  try {
    const presented = await Notifications.getPresentedNotificationsAsync();
    await Promise.all(
      presented
        .filter(({ request }) => {
          const result = parseScanResult(request.content.data);
          return result !== null && ids.has(result.scanId);
        })
        .map(({ request }) => Notifications.dismissNotificationAsync(request.identifier)),
    );
  } catch (error) {
    console.warn('[scan-notifications] Could not dismiss scan notifications', error);
  }
}
