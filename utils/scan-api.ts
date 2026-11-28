import { File } from 'expo-file-system';
import { z } from 'zod';
import { apiBaseUrl, apiHeaders } from '@/utils/api';
import { phoneClock } from '@/utils/clock';
import { receiptSchema } from '@/utils/receipt';

// The backend's view of one background scan. `captured_at` is echoed as the
// phone sent it, and the receipt is today's scan response once it is finished.
const common = { scan_id: z.uuid(), captured_at: z.string() };
const scanOutSchema = z.discriminatedUnion('status', [
  z.object({ ...common, status: z.enum(['queued', 'processing', 'unreadable', 'failed']) }),
  z.object({ ...common, status: z.enum(['ready', 'needs_review']), receipt: receiptSchema }),
]);
export type ScanOut = z.output<typeof scanOutSchema>;

export type ScanResponse =
  | { kind: 'scan'; scan: ScanOut }
  // 404: unknown to this installation, or expired after 7 days.
  | { kind: 'missing' }
  // 410: deleted, by this phone or by the copy it was restored from.
  | { kind: 'deleted' }
  // 409: different photo bytes under a known scan ID.
  | { kind: 'conflict' }
  // 413: the photo is larger than the backend accepts.
  | { kind: 'too-large' }
  // 503 or 429: the backend asked to wait before trying again.
  | { kind: 'busy'; retryAfterMs: number }
  // No usable answer: offline, a timeout, an unexpected status or body.
  | { kind: 'error' };

const requestTimeout = 15_000;
const defaultRetryAfter = 10_000;

// Photos upload at full quality, often 5 to 12 MB, and an upload cannot resume.
// A fixed limit would cut a large photo on a slow uplink off at the same point on
// every try, so the limit grows with the photo: enough for about 0.5 Mbps, plus
// time for the answer, and never less than a minute.
const slowestUplink = 64 * 1024;
const uploadTimeout = (photo: File) =>
  Math.max(60_000, requestTimeout + Math.ceil((photo.size / slowestUplink) * 1000));

const scanUrl = (scanId: string) =>
  `${apiBaseUrl}/api/v1/receipts/scans/${encodeURIComponent(scanId)}`;

// Seconds or an HTTP date, kept between one second and ten minutes.
function retryAfterMs(header: string | null, now = Date.now()) {
  if (!header) return defaultRetryAfter;
  const seconds = Number(header);
  const ms = /^\d+$/.test(header.trim()) ? seconds * 1000 : Date.parse(header) - now;
  if (!Number.isFinite(ms)) return defaultRetryAfter;
  return Math.min(Math.max(ms, 1000), 10 * 60_000);
}

async function request(url: string, init: RequestInit, timeout: number) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function scanResponse(scanId: string, send: () => Promise<Response>): Promise<ScanResponse> {
  if (!apiBaseUrl) return { kind: 'error' };
  let response: Response;
  try {
    response = await send();
  } catch {
    return { kind: 'error' };
  }
  switch (response.status) {
    case 404:
      return { kind: 'missing' };
    case 409:
      return { kind: 'conflict' };
    case 410:
      return { kind: 'deleted' };
    case 413:
      return { kind: 'too-large' };
    case 429:
    case 503:
      return { kind: 'busy', retryAfterMs: retryAfterMs(response.headers.get('Retry-After')) };
  }
  if (response.status !== 200 && response.status !== 202) return { kind: 'error' };
  const body: unknown = await response.json().catch(() => null);
  const parsed = scanOutSchema.safeParse(body);
  if (!parsed.success || parsed.data.scan_id.toLowerCase() !== scanId.toLowerCase()) {
    return { kind: 'error' };
  }
  return { kind: 'scan', scan: parsed.data };
}

// The capture time as this phone shows it ("12:13 AM", or "00:13" on a 24-hour
// clock). The backend words the scan's push with it, since only the phone knows
// which clock it uses; without one, the push says HH:MM.
export function captureTimeLabel(capturedAt: string): string | undefined {
  const time = new Date(capturedAt);
  if (Number.isNaN(time.getTime())) return undefined;
  try {
    const shown = time.toLocaleTimeString(undefined, {
      hour: 'numeric',
      minute: '2-digit',
      ...phoneClock(),
    });
    // The backend takes one line of at most 32 characters, and refuses the upload otherwise.
    const label = [...shown]
      .filter((character) => character >= ' ' && character !== '\u007f')
      .slice(0, 32)
      .join('')
      .trim();
    return label || undefined;
  } catch {
    return undefined;
  }
}

// Uploads a photo under the scan ID the phone chose. Sending the same photo
// again is safe: the backend answers with the scan it already has.
export function putScan(scanId: string, photoUri: string, capturedAt: string) {
  return scanResponse(scanId, () => {
    const photo = new File(photoUri);
    const body = new FormData();
    body.append('file', photo);
    body.append('captured_at', capturedAt);
    const label = captureTimeLabel(capturedAt);
    if (label) body.append('captured_label', label);
    // fetch sets the multipart Content-Type with its boundary.
    return request(
      scanUrl(scanId),
      { method: 'PUT', headers: apiHeaders(), body },
      uploadTimeout(photo),
    );
  });
}

export function getScan(scanId: string) {
  return scanResponse(scanId, () =>
    request(scanUrl(scanId), { headers: apiHeaders() }, requestTimeout),
  );
}

// True once the server has no scan under this ID any more.
export async function deleteScan(scanId: string) {
  if (!apiBaseUrl) return false;
  try {
    const response = await request(
      scanUrl(scanId),
      { method: 'DELETE', headers: apiHeaders() },
      requestTimeout,
    );
    return response.ok || response.status === 404 || response.status === 410;
  } catch {
    return false;
  }
}

export async function putPushToken(token: string) {
  if (!apiBaseUrl) return false;
  try {
    const response = await request(
      `${apiBaseUrl}/api/v1/receipts/push-token`,
      {
        method: 'PUT',
        headers: apiHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ expo_push_token: token }),
      },
      requestTimeout,
    );
    return response.ok;
  } catch {
    return false;
  }
}
