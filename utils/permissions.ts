import { useSyncExternalStore } from 'react';
import { Platform } from 'react-native';
import { PermissionStatus } from 'expo';
import { Camera } from 'expo-camera';
import { File, Paths } from 'expo-file-system';
import { requestNotificationPermission } from '@/utils/receipt-reminders';

// The app asks for every permission it needs once, as soon as it first opens:
// the camera, then notifications, back to back with no screen in between. An
// install from before this request gets it once too, for what it was never asked.
// Nothing else in the app asks for a permission.

const native = () => Platform.OS === 'ios' || Platform.OS === 'android';
// Written once both answers are in. A request cut short by the app being killed
// runs again on the next launch; a finished one never does.
const marker = () => new File(Paths.document, 'permissions-requested');

let settled: boolean | null = null;
let request: Promise<void> | null = null;
const listeners = new Set<() => void>();

function permissionRequestSettled() {
  settled ??= !native() || marker().exists;
  return settled;
}

// Called once, when this launch's request has its answers.
export function subscribeToPermissionRequest(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

// The home screen waits for the answers: nothing behind the prompts can be pressed,
// and the camera reads its permission once it is answered instead of before.
export function usePermissionRequestSettled() {
  return useSyncExternalStore(
    subscribeToPermissionRequest,
    permissionRequestSettled,
    permissionRequestSettled,
  );
}

async function askForEverything() {
  // Only what was never answered: a choice already made stays, and is changed in Settings.
  const camera = await Camera.getCameraPermissionsAsync();
  if (camera.status === PermissionStatus.UNDETERMINED) {
    await Camera.requestCameraPermissionsAsync();
  }
  await requestNotificationPermission();
  marker().writeSync('1');
}

// Runs once per launch however often it is called (a remounted layout, Strict Mode),
// and asks nothing once an earlier launch has finished it.
export function requestPermissionsOnce(): Promise<void> {
  if (permissionRequestSettled()) return Promise.resolve();
  request ??= askForEverything()
    .catch((error: unknown) => {
      // Unanswered, so the next launch asks again; this one carries on without.
      console.warn('[permissions] Could not ask for permissions', error);
    })
    .finally(() => {
      settled = true;
      for (const listener of listeners) listener();
    });
  return request;
}
