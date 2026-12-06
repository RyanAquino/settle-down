import { installationId } from '@/utils/installation';

// Expo embeds the configured backend URL when it builds the client.
export const apiBaseUrl = process.env.EXPO_PUBLIC_API_BASE_URL?.trim();

// The headers of every backend request: the ngrok bypass, the optional public
// bearer token, and the installation that owns this phone's scans and push token.
export function apiHeaders(extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = {
    'ngrok-skip-browser-warning': 'true',
    'X-Installation-Id': installationId(),
    ...extra,
  };
  const authToken = process.env.EXPO_PUBLIC_AUTH_TOKEN;
  if (authToken) headers.Authorization = `Bearer ${authToken}`;
  return headers;
}

// A whole answer: by the time a caller reads it, none of it is still on its way.
export type ApiAnswer = {
  status: number;
  // Whether the status is a 2xx.
  ok: boolean;
  headers: Headers;
  // The body as JSON, or null when it is empty or not JSON.
  body: unknown;
};

async function exchange(url: string, init: RequestInit): Promise<ApiAnswer> {
  const response = await fetch(url, init);
  const body: unknown = await response.json().catch(() => null);
  return { status: response.status, ok: response.ok, headers: response.headers, body };
}

// Sends one request and reads its whole answer within one time limit, or throws.
// `fetch` resolves at the response headers, so a limit that ends there leaves the body
// without one, and Android's HTTP client has no timeout of its own: an answer that
// stalled after its headers would be waited on for good. When the time is up the
// request is cancelled, and the wait ends here even if the cancelled read never settles.
export async function apiRequest(
  url: string,
  init: RequestInit,
  timeout: number,
): Promise<ApiAnswer> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`No answer within ${timeout} ms`));
    }, timeout);
  });
  try {
    return await Promise.race([exchange(url, { ...init, signal: controller.signal }), expired]);
  } finally {
    clearTimeout(timer);
  }
}
