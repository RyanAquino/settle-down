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
