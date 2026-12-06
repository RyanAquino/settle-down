import { AppState, Linking, Platform } from 'react-native';
import { isRunningInExpoGo } from 'expo';
import * as Notifications from 'expo-notifications';
import Constants from 'expo-constants';
import type { Href } from 'expo-router';
import NetInfo from '@react-native-community/netinfo';
import { apiBaseUrl } from '@/utils/api';
import { observeReminderPresentation } from '@/utils/verify-reminder-presentation';
import { listDrafts, readDraft, subscribeToInbox } from '@/utils/receipt-inbox';
import { subscribeToPermissionRequest } from '@/utils/permissions';
import {
  dismissScanNotifications,
  parseScanResult,
  pushAvailable,
  registerPushToken,
  type ScanResult,
} from '@/utils/scan-notifications';
import { prepareScan } from '@/utils/scan-request';
import { syncScans } from '@/utils/scan-sync';
import {
  getReceiptReminderPermission,
  parseReceiptReminder,
  presentReceiptReminder,
  receiptReminderForPresentation,
  syncReceiptReminders,
} from '@/utils/receipt-reminders';

const native = Platform.OS === 'android' || Platform.OS === 'ios';
type Permission = Awaited<ReturnType<typeof getReceiptReminderPermission>>;
let permission: Permission = 'undetermined';
let focused: { id: string } | null = null;
// Between `startReceiptReminders` and its cleanup. Stopped, nothing registers the push
// token or waits to: a registration or a permission check still under way when the
// lifecycle stops ends there, where its answer would have started the tries again.
let started = false;
let pushRegistered = false;
let registering: Promise<void> | null = null;
// The wait before a failed registration is tried again: 5 seconds, then twice as long
// each time, up to 5 minutes.
const firstRetry = 5000;
const lastRetry = 5 * 60_000;
let failedRegistrations = 0;
// Until when the backend asked to wait (the Retry-After of its 503 or 429). Nothing
// sends the token before then, whatever else is due.
let registrationBlockedUntil = 0;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let offline = false;
const listeners = new Set<() => void>();

export function subscribeReminderPermission(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getReminderPermissionSnapshot() {
  return permission;
}

// The receipt on screen, on its waiting screen or on its details, while that screen is on top.
export function setActiveReceiptDraft(id: string) {
  const screen = { id };
  focused = screen;
  return () => {
    if (focused === screen) focused = null;
  };
}

function cancelRetry() {
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
}

// Registers the push token whenever notifications are allowed, however they were
// allowed (the first-launch prompt or Settings): once per launch, and again after
// they are turned off and on. A scan finished while the app is away can then say so.
// It never asks for the permission, and a build without a backend registers nowhere.
// `afresh` is a launch, a return to the app, an answered prompt or a reconnect: any of
// them registers now, whatever wait of its own was running, and starts those waits over.
// Only a wait the backend asked for is kept: the token then goes out when it is over.
function registerForScanResults(afresh: boolean) {
  if (!started || pushRegistered || registering || offline || permission !== 'enabled') return;
  if (!apiBaseUrl || !pushAvailable()) return;
  cancelRetry();
  if (afresh) failedRegistrations = 0;
  const asked = registrationBlockedUntil - Date.now();
  if (asked > 0) {
    registerAfter(asked);
    return;
  }
  registering = registerPushToken()
    .then((answer) => {
      // Turned off meanwhile: register again once they are back on.
      pushRegistered = answer.kind === 'registered' && permission === 'enabled';
      // Stopped meanwhile: the next start registers, with waits of its own.
      if (answer.kind === 'registered' || !started) return;
      if (answer.kind === 'busy') registrationBlockedUntil = Date.now() + answer.retryAfterMs;
      retryRegistration();
    })
    .finally(() => {
      registering = null;
    });
}

function registerAfter(wait: number) {
  retryTimer = setTimeout(() => {
    retryTimer = null;
    registerForScanResults(false);
  }, wait);
}

// Until the server has the token, every scan it finishes ends without a push, so a
// registration that failed (no network, a timeout, a 503) is tried again by itself.
// Offline or in the background it waits instead: the way back registers at once.
function retryRegistration() {
  if (offline || AppState.currentState === 'background') return;
  const wait = Math.min(firstRetry * 2 ** failedRegistrations, lastRetry);
  failedRegistrations++;
  registerAfter(wait);
}

async function refreshPermission() {
  const next = await getReceiptReminderPermission();
  if (permission !== next) {
    permission = next;
    if (next !== 'enabled') pushRegistered = false;
    for (const listener of listeners) listener();
  }
  registerForScanResults(true);
}

function reportReminderError(error: unknown) {
  console.warn('[receipt-reminders]', error);
}

function synchronize() {
  void syncReceiptReminders().catch(reportReminderError);
}

export async function openReminderSettings() {
  try {
    if (Platform.OS === 'ios') {
      await Linking.openURL('app-settings:notifications');
    } else if (Platform.OS === 'android') {
      await Linking.sendIntent('android.settings.APP_NOTIFICATION_SETTINGS', [
        {
          key: 'android.provider.extra.APP_PACKAGE',
          value: isRunningInExpoGo()
            ? 'host.exp.exponent'
            : (Constants.expoConfig?.android?.package ?? 'com.ryan.aquino.settledown'),
        },
      ]);
    }
  } catch {
    await Linking.openSettings();
  }
}

const visibility = (show: boolean): Notifications.NotificationBehavior => ({
  shouldShowBanner: show,
  shouldShowList: show,
  shouldPlaySound: show,
  shouldSetBadge: false,
});

// Native schedules stay armed even while editing. If the app is suspended or killed,
// delivery does not depend on JavaScript running a background transition.
function currentDraft() {
  return AppState.currentState === 'active' ? (focused?.id ?? null) : null;
}

// The scan a receipt's own screen answers for: its waiting screen shows the result as
// soon as it is saved, and its details are that result.
const scanOf = (draftId: string | null) => (draftId ? readDraft(draftId)?.scan?.id : undefined);

// The phone showed this receipt's push while the app was away. Back in the app with the
// receipt still on screen, the push has nothing left to say.
function dismissScanOnScreen() {
  const scanId = scanOf(focused?.id ?? null);
  if (scanId) void dismissScanNotifications([scanId]);
}

function presentation({ request }: Notifications.Notification) {
  const scan = parseScanResult(request.content.data);
  if (scan) {
    void syncScans().catch(reportReminderError);
    // Hidden, and so never listed, while its receipt is on screen.
    return visibility(scan.scanId !== scanOf(currentDraft()));
  }
  const original = parseReceiptReminder(request.content.data);
  if (!original) return visibility(false);
  const updated = receiptReminderForPresentation(request.content.data, currentDraft());
  if (!updated) return visibility(false);
  const remaining = parseReceiptReminder(updated.data);
  if (
    original.draftIds.length !== remaining?.draftIds.length ||
    request.content.title !== updated.title ||
    request.content.body !== updated.body
  ) {
    void presentReceiptReminder(updated).catch(reportReminderError);
    return visibility(false);
  }
  return visibility(true);
}

// How a notification tap opens its screen: `push` puts it over the one on top, and
// `navigate` reuses the top screen when it is the same route.
type TapRouter = { navigate: (href: Href) => void; push: (href: Href) => void };

export function startReceiptReminders(router: TapRouter) {
  if (!native) return;
  started = true;
  const handler: Notifications.NotificationHandler = {
    handleNotification: (notification) => Promise.resolve(presentation(notification)),
  };
  Notifications.setNotificationHandler(
    Platform.OS === 'ios' && Constants.expoConfig?.extra?.verifyReceiptReminders === true
      ? observeReminderPresentation(handler, currentDraft)
      : handler,
  );
  const unsubscribe = subscribeToInbox(synchronize);
  function resume() {
    void refreshPermission().catch(reportReminderError);
    synchronize();
  }
  const state = AppState.addEventListener('change', (next) => {
    if (next === 'background') cancelRetry();
    if (next !== 'active') return;
    resume();
    dismissScanOnScreen();
  });
  // Only an explicit false is offline, as for uploads.
  const network = NetInfo.addEventListener(({ isConnected }) => {
    const wasOffline = offline;
    offline = isConnected === false;
    if (offline) cancelRetry();
    else if (wasOffline) registerForScanResults(true);
  });
  // The first-launch request has its answers, which may have allowed notifications.
  const answered = subscribeToPermissionRequest(resume);
  let lastTap = '';
  // A receipt opens over whatever is on screen, so Back returns there. Only its own
  // screen is reused: on any other screen of the same route, `navigate` would turn
  // another receipt's screen into this one's and drop that receipt from the history.
  function openReceipt(draftId: string, href: Href) {
    if (focused?.id === draftId) router.navigate(href);
    else router.push(href);
  }
  function openReminder(draftIds: string[], token: string) {
    if (draftIds.length > 1) {
      router.navigate('/inbox');
      return;
    }
    const draft = readDraft(draftIds[0]);
    if (!draft) {
      router.navigate({ pathname: '/inbox', params: { missingReceipt: token } });
    } else if (draft.receipt) {
      openReceipt(draft.id, {
        pathname: '/receipt-details',
        params: { draftId: draft.id, reminder: token },
      });
    } else {
      openReceipt(draft.id, prepareScan({ draftId: draft.id, reminder: token }));
    }
  }
  // A scan result opens the draft still waiting on that scan. A retake or a
  // retry gives a draft a new scan, so an older push finds no draft.
  function openScanResult({ scanId, status }: ScanResult, token: string) {
    const draft = listDrafts().find((candidate) => candidate.scan?.id === scanId);
    if (!draft) {
      router.navigate({ pathname: '/inbox', params: { staleScan: token } });
    } else if (draft.receipt) {
      openReceipt(draft.id, { pathname: '/receipt-details', params: { draftId: draft.id } });
    } else {
      switch (status) {
        case 'ready':
        case 'needs_review':
          // The loading screen fetches and saves the result, then opens the details.
          openReceipt(draft.id, prepareScan({ draftId: draft.id }));
          break;
        case 'unreadable':
          openReceipt(draft.id, prepareScan({ draftId: draft.id, retake: true }));
          break;
        case 'failed':
          openReceipt(draft.id, prepareScan({ draftId: draft.id, retry: scanId }));
          break;
      }
    }
  }
  function respond(response: Notifications.NotificationResponse | null) {
    if (response?.actionIdentifier !== Notifications.DEFAULT_ACTION_IDENTIFIER) return;
    const { request, date } = response.notification;
    const reminder = parseReceiptReminder(request.content.data);
    const scan = reminder ? null : parseScanResult(request.content.data);
    if (!reminder && !scan) return;
    const token = request.identifier + '-' + date;
    if (token === lastTap) return;
    lastTap = token;
    if (reminder) openReminder(reminder.draftIds, token);
    else if (scan) openScanResult(scan, token);
    Notifications.clearLastNotificationResponse();
  }
  const taps = Notifications.addNotificationResponseReceivedListener(respond);
  respond(Notifications.getLastNotificationResponse());
  resume();
  return () => {
    started = false;
    taps.remove();
    state.remove();
    network();
    cancelRetry();
    offline = false;
    registrationBlockedUntil = 0;
    answered();
    unsubscribe();
    Notifications.setNotificationHandler(null);
  };
}
