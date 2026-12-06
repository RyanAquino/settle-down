import { isRunningInExpoGo, PermissionStatus, requireOptionalNativeModule } from 'expo';
import Constants from 'expo-constants';
import { File, Paths } from 'expo-file-system';
import * as Notifications from 'expo-notifications';
import { AndroidImportance, IosAuthorizationStatus } from 'expo-notifications';
import { AppState, Platform } from 'react-native';
import { z } from 'zod';
import { easProjectId } from '@/utils/eas-project';
import { listDrafts, readDraft, type ReceiptDraft } from '@/utils/receipt-inbox';
import { nextMorningDate } from '@/utils/receipt-morning';
import { readSnapshot, writeSnapshot } from '@/utils/snapshot';

const channelId = 'receipt-reminders';
const threeHours = 3 * 60 * 60 * 1000;
const native = () => Platform.OS === 'ios' || Platform.OS === 'android';
const promptMarker = () => new File(Paths.document, 'receipt-reminder-permission-requested');

async function createChannel() {
  if (Platform.OS === 'android') {
    await Notifications.setNotificationChannelAsync(channelId, {
      name: 'Receipt reminders',
      importance: AndroidImportance.DEFAULT,
    });
  }
}

export async function getReceiptReminderPermission(): Promise<
  'enabled' | 'denied' | 'undetermined'
> {
  if (!native()) return 'undetermined';
  const permission = await Notifications.getPermissionsAsync();
  if (
    permission.status === PermissionStatus.GRANTED ||
    permission.ios?.status === IosAuthorizationStatus.PROVISIONAL ||
    permission.ios?.status === IosAuthorizationStatus.EPHEMERAL
  ) {
    if (Platform.OS === 'android') {
      const channel = await Notifications.getNotificationChannelAsync(channelId);
      if (channel?.importance === AndroidImportance.NONE) return 'denied';
    }
    return 'enabled';
  }
  if (promptMarker().exists) return 'denied';
  // On Android 13+ Expo reports DENIED before the first prompt because OS notifications are off.
  if (Platform.OS === 'android' && !permission.granted && permission.canAskAgain)
    return 'undetermined';
  if (permission.status === PermissionStatus.DENIED) return 'denied';
  return 'undetermined';
}

// Shows the notification prompt if this install was never asked. Only the
// first-launch request (utils/permissions.ts), which runs once per launch, calls
// it; nothing else prompts.
export async function requestNotificationPermission() {
  if (!native()) return;
  const permission = await getReceiptReminderPermission();
  if (permission !== 'undetermined') {
    if (permission === 'enabled' && !promptMarker().exists) promptMarker().writeSync('1');
    return;
  }
  // Android 13+ needs a channel before the runtime permission dialog can appear.
  await createChannel();
  await Notifications.requestPermissionsAsync({
    ios: { allowAlert: true, allowSound: true, allowBadge: false },
  });
  promptMarker().writeSync('1');
}

const payload = z.object({ type: z.literal('receipt-reminder'), draftIds: z.string() });
const ids = z.array(z.uuid()).min(1);

export function parseReceiptReminder(data: unknown): { draftIds: string[] } | null {
  const result = payload.safeParse(data);
  if (!result.success) return null;
  try {
    // Keep Expo notification data scalar across Android Bundles and iOS userInfo.
    const parsed = ids.safeParse(JSON.parse(result.data.draftIds));
    return parsed.success ? { draftIds: parsed.data } : null;
  } catch {
    return null;
  }
}

// A reminder is delivered hours after it is scheduled, from what the phone knew
// then. A photo the backend has accepted may be finished, and announced by push,
// by the time it shows, so its copy names no result.
function photoReminder(scan: ReceiptDraft['scan']) {
  switch (scan?.status) {
    case 'uploading':
      return 'Your saved receipt will be scanned when you next open the app.';
    case 'queued':
    case 'processing':
      return 'Your saved receipt was sent for scanning. Check your inbox for the result.';
    case 'unreadable':
      return 'Couldn’t read your saved receipt. Retake the photo?';
    case 'failed':
      return 'Couldn’t finish scanning your saved receipt. Try again?';
    case 'rejected':
      // The backend will not take this photo, so only another one moves the receipt on.
      return 'Couldn’t use your saved receipt’s photo. Use another one?';
    case undefined:
      // Kept off the network until it is opened, or saved before background scans.
      return 'Ready to scan your saved receipt?';
  }
}

function reminderContent(drafts: ReceiptDraft[], morningDate?: string, scheduledZone?: string) {
  let body: string;
  if (drafts.length > 1) {
    body = `${drafts.length} saved receipts are waiting in your inbox.`;
  } else {
    const { receipt, edits, scan } = drafts[0];
    if (!receipt) {
      body = photoReminder(scan);
    } else {
      const count = receipt.receipt_items.filter(
        (item) => !edits?.assignments[item.item_order],
      ).length;
      body = count
        ? `${count} ${count === 1 ? 'item' : 'items'} left to assign on your saved receipt.`
        : 'Your saved split is ready to review.';
    }
  }
  return {
    title: 'Receipt reminder',
    body,
    sound: 'default',
    data: {
      type: 'receipt-reminder',
      draftIds: JSON.stringify(drafts.map((draft) => draft.id)),
      ...(morningDate && { morningDate }),
      ...(scheduledZone && { scheduledZone }),
    },
  };
}

export function receiptReminderForPresentation(
  data: unknown,
  activeId: string | null,
): Notifications.NotificationContentInput | null {
  const reminder = parseReceiptReminder(data);
  if (!reminder) return null;
  const drafts = reminder.draftIds
    .filter((id) => id !== activeId)
    .map(readDraft)
    .filter((draft) => draft !== null);
  return drafts.length ? reminderContent(drafts) : null;
}

export function presentReceiptReminder(content: Notifications.NotificationContentInput) {
  return Notifications.scheduleNotificationAsync({
    content,
    trigger: Platform.OS === 'android' ? { channelId } : null,
  });
}

// Exercise the normal device delivery and tap handler in PR simulator builds.
// A tap leaves 20 seconds to open a receipt before the reminder arrives: Maestro
// waits for the inbox to settle after each tap, which takes up to 8 seconds while
// a status dot pulses.
export async function scheduleVerificationReceiptReminder(
  when: 'in-twenty-seconds' | 'after-background' = 'in-twenty-seconds',
) {
  if (!native() || Constants.expoConfig?.extra?.verifyReceiptReminders !== true) return;
  const drafts = listDrafts();
  if (!drafts.length) return;
  const content = reminderContent(drafts);
  await createChannel();
  if (when === 'after-background') {
    // Keep the captured IDs even if the user discards the draft before pressing Home.
    await new Promise<void>((resolve) => {
      const subscription = AppState.addEventListener('change', (state) => {
        if (state === 'background') {
          subscription.remove();
          resolve();
        }
      });
    });
  }
  await Notifications.scheduleNotificationAsync({
    content,
    trigger: {
      type: Notifications.SchedulableTriggerInputTypes.DATE,
      date: Date.now() + (when === 'after-background' ? 2000 : 20_000),
      channelId,
    },
  });
}

const morningState = z.record(
  z.string(),
  z.object({ date: z.iso.date(), status: z.enum(['pending', 'armed', 'finished']) }),
);
type MorningState = z.infer<typeof morningState>;
const morningFiles = {
  current: 'receipt-reminder-mornings.json',
  previous: 'receipt-reminder-mornings-previous.json',
  next: 'receipt-reminder-mornings-next.json',
};

const readMorningState = (): MorningState =>
  readSnapshot(Paths.document, morningFiles, (stored) => morningState.parse(stored)) ?? {};

type Reminder = {
  identifier: string;
  dueAt: number;
  drafts: ReceiptDraft[];
  morningDate?: string;
};

function scheduledReminders(
  prefix: string,
  drafts: ReceiptDraft[],
  previous: MorningState,
  requests: Map<string, Notifications.NotificationRequest>,
  enabled: boolean,
  now: number,
) {
  const upcoming = new Map<string, Reminder>();
  const state: MorningState = {};
  for (const draft of drafts) {
    const dueAt = draft.createdAt + threeHours;
    if (enabled && dueAt > now) {
      const identifier = prefix + 'elapsed:' + draft.id;
      upcoming.set(identifier, { identifier, dueAt, drafts: [draft] });
    }

    // Older drafts lack a creation-time local date. Keep their first inferred date across travel.
    const prior = previous[draft.id];
    const morningDate = draft.morningDate ?? prior?.date ?? nextMorningDate(draft.createdAt);
    const morningAt = new Date(morningDate + 'T09:00:00').getTime();
    const identifier = prefix + 'morning:' + morningDate;
    // A disappeared, previously armed one-shot has fired (or the native time-zone receiver
    // skipped it). Flying west across 9 AM must never create a second morning alert.
    if (
      morningAt <= now ||
      prior?.status === 'finished' ||
      (enabled && prior?.status === 'armed' && !requests.has(identifier))
    ) {
      state[draft.id] = { date: morningDate, status: 'finished' };
      continue;
    }
    state[draft.id] = { date: morningDate, status: enabled ? 'armed' : 'pending' };
    if (!enabled) continue;
    const group = upcoming.get(identifier);
    if (group) group.drafts.push(draft);
    else upcoming.set(identifier, { identifier, dueAt: morningAt, drafts: [draft], morningDate });
  }
  return { upcoming, state };
}

function triggerFor(reminder: Reminder): Notifications.NotificationTriggerInput {
  if (reminder.morningDate && Platform.OS === 'ios') {
    const [year, month, day] = reminder.morningDate.split('-').map(Number);
    // Calendar passes these values directly to Foundation (January is 1). Omit the time zone.
    return {
      type: Notifications.SchedulableTriggerInputTypes.CALENDAR,
      year,
      month,
      day,
      hour: 9,
      minute: 0,
      second: 0,
    };
  }
  return { type: Notifications.SchedulableTriggerInputTypes.DATE, date: reminder.dueAt, channelId };
}

type ReceiptReminderCalendar = {
  schedule(
    identifier: string,
    calendarDate: string,
    title: string,
    body: string,
    data: Record<string, string>,
  ): Promise<void>;
};

async function reconcile() {
  // Expo Go shares a notification center between the personal and organization projects.
  const expoGo = isRunningInExpoGo();
  let prefix = 'receipt-reminder:';
  if (expoGo) prefix += easProjectId() + ':';
  const enabled = (await getReceiptReminderPermission()) === 'enabled';
  const pending = (await Notifications.getAllScheduledNotificationsAsync()).filter((request) =>
    request.identifier.startsWith(prefix),
  );
  const requests = new Map(pending.map((request) => [request.identifier, request]));
  const drafts = listDrafts();
  const previous = readMorningState();
  const { upcoming, state } = scheduledReminders(
    prefix,
    drafts,
    previous,
    requests,
    enabled,
    Date.now(),
  );
  if (upcoming.size) await createChannel();
  for (const request of pending) {
    if (!upcoming.has(request.identifier)) {
      await Notifications.cancelScheduledNotificationAsync(request.identifier);
    }
  }
  // Expo Go lacks both the iOS floating calendar module and the Android time-zone receiver.
  // Refresh its pending morning trigger on resume if the device's time zone changed.
  const appleCalendar =
    Platform.OS === 'ios'
      ? requireOptionalNativeModule<ReceiptReminderCalendar>('ReceiptReminderCalendar')
      : null;
  const fallbackZone =
    expoGo || (Platform.OS === 'ios' && !appleCalendar)
      ? Intl.DateTimeFormat().resolvedOptions().timeZone
      : undefined;
  for (const reminder of upcoming.values()) {
    if (reminder.dueAt <= Date.now()) continue;
    const content = reminderContent(
      reminder.drafts,
      reminder.morningDate,
      reminder.morningDate ? fallbackZone : undefined,
    );
    const request = requests.get(reminder.identifier);
    if (
      !request ||
      request.content.body !== content.body ||
      request.content.data?.draftIds !== content.data.draftIds ||
      request.content.data?.scheduledZone !== content.data.scheduledZone
    ) {
      if (appleCalendar && reminder.morningDate) {
        await appleCalendar.schedule(
          reminder.identifier,
          reminder.morningDate,
          content.title,
          content.body,
          content.data,
        );
      } else {
        await Notifications.scheduleNotificationAsync({
          identifier: reminder.identifier,
          // iOS stores a remaining interval. Keep its registration time in the simulator
          // fixture so the verifier can compare the real interval to the draft's creation.
          content:
            Constants.expoConfig?.extra?.verifyReceiptReminders === true &&
            Platform.OS === 'ios' &&
            !reminder.morningDate
              ? { ...content, data: { ...content.data, verifySubmittedAt: Date.now() } }
              : content,
          trigger: triggerFor(reminder),
        });
      }
    }
  }
  if (JSON.stringify(previous) !== JSON.stringify(state)) {
    writeSnapshot(Paths.document, morningFiles, state);
  }
}

let revision = 0;
let queue = Promise.resolve();
export function syncReceiptReminders(): Promise<void> {
  if (!native()) return Promise.resolve();
  const current = ++revision;
  // Always read the latest durable inbox inside the queue. Older writes cannot undo a discard.
  const work = queue.then(async () => {
    if (current === revision) await reconcile();
  });
  queue = work.catch(() => {});
  return work;
}
