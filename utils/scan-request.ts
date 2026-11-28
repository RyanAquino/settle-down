import { uuid } from 'expo';

type ScanInput =
  | { photoUri: string; fromLibrary?: boolean; verifyOfflineImport?: boolean }
  // retake opens the camera for an unreadable photo; retry starts a failed scan again.
  | { draftId: string; reminder?: string; retake?: boolean; retry?: string };

const pending = new Map<string, ScanInput>();

// Public routes carry only the request ID. In-app selections and notification taps supply the input.
export function prepareScan(input: ScanInput) {
  const id = uuid.v4();
  pending.set(id, input);
  return { pathname: '/loading' as const, params: { request: id } };
}

export function pendingScan(id: string) {
  return pending.get(id);
}

export function releaseScan(id: string) {
  pending.delete(id);
}
