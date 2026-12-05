import { File } from 'expo-file-system';
import { z } from 'zod';
import { apiBaseUrl, apiHeaders, apiRequest, type ApiAnswer } from '@/utils/api';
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
  // The backend's 404: unknown to this installation, or expired after 7 days.
  | { kind: 'missing' }
  // The backend's 410: deleted, by this phone or by the copy it was restored from.
  | { kind: 'deleted' }
  // The backend's 409: different photo bytes under a known scan ID.
  | { kind: 'conflict' }
  // 413: no upload of this photo gets through. It is larger than the backend, its photo
  // host or anything on the way accepts, or the photo host cannot read it as an image.
  // The answer does not say which.
  | { kind: 'rejected' }
  // 503 or 429: the backend asked to wait before trying again.
  | { kind: 'busy'; retryAfterMs: number }
  // No usable answer: offline, a timeout, an unexpected status or body, or a 404, 409
  // or 410 that is not the backend's own.
  | { kind: 'error' };

export type DeleteResponse =
  // The backend has no scan under this ID any more.
  | { kind: 'done' }
  // 503 or 429: the backend asked to wait before trying again.
  | { kind: 'busy'; retryAfterMs: number }
  // Not known to have reached the backend: offline, a timeout, anyone else's answer.
  | { kind: 'error' };

export type PushTokenResponse =
  // The backend has this installation's token.
  | { kind: 'registered' }
  // 503 or 429: the backend asked to wait before trying again.
  | { kind: 'busy'; retryAfterMs: number }
  // Not known to have reached the backend: offline, a timeout, any other answer.
  | { kind: 'error' };

// How long a status check, a delete or a push-token registration may take, from
// sending it to the end of its answer.
const requestTimeout = 15_000;
const defaultRetryAfter = 10_000;

// Photos upload at full quality, often 5 to 12 MB, and an upload cannot resume.
// A fixed limit would cut a large photo on a slow uplink off at the same point on
// every try, so the limit grows with the photo: the time to send it at about
// 0.5 Mbps, plus the time the backend may then take to answer.
const slowestUplink = 64 * 1024;
// The backend has the photo only once all of it is sent, and answers after hosting it
// on Cloudinary and storing and queuing the scan. At its slowest the hosting takes 50
// seconds (four connection tries of 5 seconds, then one read of up to 30: its
// CLOUDINARY_CONNECT_TIMEOUT and UPSTREAM_HTTP_TIMEOUT) and a Redis or broker call
// that times out 5 more, which leaves 5 for the answer to travel. A shorter wait gives
// up on a photo the backend holds in full: its 503 and Retry-After never arrive, and
// the whole photo is sent again after a backoff of seconds.
const uploadAnswerTime = 60_000;
const uploadTimeout = (photo: File) =>
  uploadAnswerTime + Math.ceil((photo.size / slowestUplink) * 1000);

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

const busy = (answer: ApiAnswer) =>
  ({ kind: 'busy', retryAfterMs: retryAfterMs(answer.headers.get('Retry-After')) }) as const;

// Every refusal the backend itself makes carries a `detail` message. What else can
// answer for its URL does not: a host with no app behind it, an offline tunnel, a
// backend from before the scan routes (Django's page for a path it does not route).
// Only the backend knows which scans it has, so only its own word may give a photo a
// new scan ID or take a delete off the list. Anyone else's is an error to try again.
const refusalSchema = z.object({ detail: z.string() });
const backendRefused = (answer: ApiAnswer) => refusalSchema.safeParse(answer.body).success;

async function scanResponse(scanId: string, send: () => Promise<ApiAnswer>): Promise<ScanResponse> {
  if (!apiBaseUrl) return { kind: 'error' };
  let answer: ApiAnswer;
  try {
    answer = await send();
  } catch {
    return { kind: 'error' };
  }
  const aboutScan = (kind: 'missing' | 'conflict' | 'deleted'): ScanResponse =>
    backendRefused(answer) ? { kind } : { kind: 'error' };
  switch (answer.status) {
    case 404:
      return aboutScan('missing');
    case 409:
      return aboutScan('conflict');
    case 410:
      return aboutScan('deleted');
    case 413:
      // Final whoever says it: no upload of this photo gets through.
      return { kind: 'rejected' };
    case 429:
    case 503:
      return busy(answer);
  }
  if (answer.status !== 200 && answer.status !== 202) return { kind: 'error' };
  const parsed = scanOutSchema.safeParse(answer.body);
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
    return apiRequest(
      scanUrl(scanId),
      { method: 'PUT', headers: apiHeaders(), body },
      uploadTimeout(photo),
    );
  });
}

export function getScan(scanId: string) {
  return scanResponse(scanId, () =>
    apiRequest(scanUrl(scanId), { headers: apiHeaders() }, requestTimeout),
  );
}

// Done once the backend has no scan under this ID any more: it answers 204 even for a
// scan it never had, and its own word that a scan is unknown or deleted says the same.
export async function deleteScan(scanId: string): Promise<DeleteResponse> {
  if (!apiBaseUrl) return { kind: 'error' };
  let answer: ApiAnswer;
  try {
    answer = await apiRequest(
      scanUrl(scanId),
      { method: 'DELETE', headers: apiHeaders() },
      requestTimeout,
    );
  } catch {
    return { kind: 'error' };
  }
  switch (answer.status) {
    case 204:
      return { kind: 'done' };
    case 404:
    case 410:
      return backendRefused(answer) ? { kind: 'done' } : { kind: 'error' };
    case 429:
    case 503:
      return busy(answer);
  }
  return { kind: 'error' };
}

// Registers where this installation's scan results are pushed. Like the scan routes,
// the backend can ask to wait first, and says for how long.
export async function putPushToken(token: string): Promise<PushTokenResponse> {
  if (!apiBaseUrl) return { kind: 'error' };
  let answer: ApiAnswer;
  try {
    answer = await apiRequest(
      `${apiBaseUrl}/api/v1/receipts/push-token`,
      {
        method: 'PUT',
        headers: apiHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ expo_push_token: token }),
      },
      requestTimeout,
    );
  } catch {
    return { kind: 'error' };
  }
  if (answer.status === 429 || answer.status === 503) return busy(answer);
  return { kind: answer.ok ? 'registered' : 'error' };
}
