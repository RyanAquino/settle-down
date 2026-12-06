import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Alert, Animated, FlatList, Image, Platform, StyleSheet, Text, View } from 'react-native';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import Constants from 'expo-constants';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { PressableScale, useBreathing } from '@/components/motion';
import { ReminderScheduleInspector } from '@/components/reminder-schedule-inspector';
import { nextMorningDate } from '@/utils/receipt-morning';
import {
  draftPhotoUri,
  draftStatus,
  listDrafts,
  saveDraft,
  subscribeToInbox,
  type DraftStatus,
  type ReceiptDraft,
} from '@/utils/receipt-inbox';
import {
  getReminderPermissionSnapshot,
  openReminderSettings,
  subscribeReminderPermission,
} from '@/utils/receipt-reminder-lifecycle';
import { scheduleVerificationReceiptReminder } from '@/utils/receipt-reminders';
import { phoneClock } from '@/utils/clock';
import { confirmDiscardDraft } from '@/utils/discard-draft';
import { prepareScan } from '@/utils/scan-request';
import { subscribeToUploadWaits, uploadWaiting, uploadWaitsVersion } from '@/utils/scan-sync';
import { shadow, theme, type } from '@/utils/theme';

// Where each receipt stands. The dot breathes while a photo is going up or being read.
// The label uses a text shade where the dot's color is too light for small text, and
// ink for a photo still on the phone, so it never reads as more of the gray date above.
// `waiting` is a photo whose upload waits to be tried again, or for a connection.
type ShownStatus = DraftStatus | 'waiting';
const statuses: Record<
  ShownStatus,
  { label: string; color: string; textColor?: string; busy?: boolean }
> = {
  uploading: { label: 'Uploading', color: theme.inkMuted, textColor: theme.ink, busy: true },
  waiting: { label: 'Waiting to upload', color: theme.inkMuted, textColor: theme.ink },
  reading: { label: 'Reading', color: theme.accent, busy: true },
  ready: { label: 'Ready', color: theme.success, textColor: theme.successText },
  needs_review: { label: 'Needs review', color: theme.warn, textColor: theme.warnText },
  unreadable: { label: 'Couldn’t read', color: theme.danger },
  failed: { label: 'Couldn’t finish', color: theme.danger },
  // The backend will not take the photo: too large, or not an image its photo host reads.
  rejected: { label: 'Couldn’t use photo', color: theme.danger },
};

const NOTICE_MS = 4500;
const NOTICE_FADE_MS = 300;

// A brief note floating over the top of the list. It fades in and out, and never
// moves the receipts under it or takes their taps.
function InboxNotice({ text }: { text: string }) {
  const [opacity] = useState(() => new Animated.Value(0));
  useEffect(() => {
    const fade = (toValue: number, duration: number) =>
      Animated.timing(opacity, { toValue, duration, useNativeDriver: true });
    const animation = Animated.sequence([
      fade(1, 220),
      Animated.delay(NOTICE_MS - 220),
      fade(0, NOTICE_FADE_MS),
    ]);
    animation.start();
    return () => animation.stop();
  }, [opacity]);
  return (
    <Animated.View
      pointerEvents="none"
      accessible
      accessibilityRole="alert"
      accessibilityLiveRegion="polite"
      style={[styles.toast, { opacity }]}
    >
      <View style={styles.toastDot} />
      <Text style={styles.toastText}>{text}</Text>
    </Animated.View>
  );
}

function DraftStatusLabel({ status }: { status: ShownStatus }) {
  const { label, color, textColor = color, busy = false } = statuses[status];
  const pulse = useBreathing(busy, 1.6);
  return (
    <View style={styles.status}>
      <Animated.View
        style={[styles.statusDot, { backgroundColor: color, transform: [{ scale: pulse }] }]}
      />
      <Text style={[styles.statusText, { color: textColor }]}>{label}</Text>
    </View>
  );
}

export default function ReceiptInboxScreen() {
  const insets = useSafeAreaInsets();
  const [drafts, setDrafts] = useState<ReceiptDraft[]>([]);
  const [failed, setFailed] = useState(false);
  const { missingReceipt, staleScan } = useLocalSearchParams<{
    missingReceipt?: string;
    staleScan?: string;
  }>();
  const notice = missingReceipt
    ? { key: missingReceipt, text: 'This receipt is no longer in your inbox.' }
    : staleScan
      ? { key: staleScan, text: 'This receipt has already been submitted or discarded.' }
      : null;
  const [dismissedNotice, setDismissedNotice] = useState<string>();
  const permission = useSyncExternalStore(
    subscribeReminderPermission,
    getReminderPermissionSnapshot,
    getReminderPermissionSnapshot,
  );
  // A new value whenever a photo starts or stops waiting to be uploaded again.
  const uploadWaits = useSyncExternalStore(
    subscribeToUploadWaits,
    uploadWaitsVersion,
    uploadWaitsVersion,
  );
  const noticeKey = notice?.key;
  useEffect(() => {
    if (!noticeKey) return;
    const timeout = setTimeout(() => setDismissedNotice(noticeKey), NOTICE_MS + NOTICE_FADE_MS);
    return () => clearTimeout(timeout);
  }, [noticeKey]);

  const opening = useRef(false);
  const reload = useCallback(() => {
    try {
      setDrafts(listDrafts());
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, []);
  useFocusEffect(
    useCallback(() => {
      opening.current = false;
      reload();
      // Background scans update drafts while the inbox is on screen.
      const unsubscribe = subscribeToInbox(reload);
      return () => {
        unsubscribe();
      };
    }, [reload]),
  );

  function open(draft: ReceiptDraft) {
    if (opening.current) return;
    opening.current = true;
    if (draft.receipt) router.push({ pathname: '/receipt-details', params: { draftId: draft.id } });
    else router.push(prepareScan({ draftId: draft.id }));
  }

  return (
    // The list scrolls under the home indicator instead of ending above it.
    <SafeAreaView style={styles.root} edges={['top', 'left', 'right']}>
      <View style={styles.header}>
        <PressableScale
          accessibilityLabel="Back"
          style={styles.back}
          onPress={() => {
            if (router.canGoBack()) router.back();
            else router.replace('/');
          }}
        >
          <Text style={styles.backText}>←</Text>
        </PressableScale>
        <Text style={styles.title}>Receipt inbox</Text>
        {permission === 'denied' && (
          <PressableScale
            style={styles.settings}
            onPress={() => {
              void openReminderSettings().catch(() =>
                Alert.alert('Couldn’t open notification settings', 'Please try again.'),
              );
            }}
          >
            <Text style={styles.action}>Turn on notifications</Text>
          </PressableScale>
        )}
      </View>
      {Constants.expoConfig?.extra?.verifyReceiptReminders === true &&
        drafts.length > 0 &&
        permission === 'enabled' && (
          <PressableScale
            testID="verify-receipt-reminder"
            style={styles.fixtureControl}
            onLongPress={() => {
              void scheduleVerificationReceiptReminder('after-background').catch(() =>
                Alert.alert('Couldn’t schedule test reminder'),
              );
            }}
            onPress={() => {
              void scheduleVerificationReceiptReminder().catch(() =>
                Alert.alert('Couldn’t schedule test reminder'),
              );
            }}
          >
            <Text style={styles.action}>Test reminder in 20 seconds</Text>
          </PressableScale>
        )}
      {Platform.OS === 'ios' && Constants.expoConfig?.extra?.verifyReceiptReminders === true && (
        <>
          <ReminderScheduleInspector drafts={drafts} />
          {drafts.length === 1 && (
            <PressableScale
              testID="verify-age-receipt"
              onPress={() => {
                // Exercise missed deadlines through the normal inbox change listener.
                const createdAt = Date.now() - 48 * 60 * 60 * 1000;
                saveDraft({ ...drafts[0], createdAt, morningDate: nextMorningDate(createdAt) });
                reload();
              }}
              style={styles.fixtureControl}
            >
              <Text style={styles.action}>Move receipt to two days ago</Text>
            </PressableScale>
          )}
        </>
      )}
      <View style={styles.listArea}>
        <FlatList
          contentContainerStyle={[styles.list, { paddingBottom: 16 + insets.bottom }]}
          data={drafts}
          // Whether an upload waits is in no draft, so `data` cannot tell the list about it.
          // The React Compiler hands the list the same `renderItem` on every render, so only
          // this has it render its rows again.
          extraData={uploadWaits}
          keyExtractor={(draft) => draft.id}
          ListHeaderComponent={
            failed ? (
              <PressableScale style={styles.notice} onPress={reload}>
                <Text style={styles.action}>Couldn’t load the inbox. Tap to retry.</Text>
              </PressableScale>
            ) : undefined
          }
          ListEmptyComponent={
            failed ? undefined : (
              <View style={styles.notice}>
                <Text style={styles.name}>No saved receipts</Text>
                <Text style={styles.meta}>Your photos and unfinished splits will appear here.</Text>
              </View>
            )
          }
          renderItem={({ item }) => {
            const name =
              item.receipt?.en_shop_name || item.receipt?.jp_shop_name || 'Receipt photo';
            const scanned = draftStatus(item);
            const status =
              scanned === 'uploading' && uploadWaiting(item.scan?.id) ? 'waiting' : scanned;
            return (
              <View style={styles.card}>
                <PressableScale
                  style={styles.open}
                  accessibilityLabel={`${statuses[status].label}, ${name}`}
                  onPress={() => open(item)}
                >
                  <Image
                    testID={`receipt-thumbnail-${item.id}`}
                    source={{ uri: draftPhotoUri(item) }}
                    style={styles.photo}
                  />
                  <View style={styles.details}>
                    <Text style={styles.name} numberOfLines={2}>
                      {name}
                    </Text>
                    <Text style={styles.meta}>
                      {new Date(item.createdAt).toLocaleString(undefined, phoneClock())}
                    </Text>
                    <DraftStatusLabel status={status} />
                  </View>
                </PressableScale>
                <PressableScale
                  style={styles.discard}
                  accessibilityLabel={`Discard ${name}`}
                  onPress={() => confirmDiscardDraft(item, reload)}
                >
                  <Text style={styles.discardText}>Discard</Text>
                </PressableScale>
              </View>
            );
          }}
        />
        {notice && notice.key !== dismissedNotice && (
          <InboxNotice key={notice.key} text={notice.text} />
        )}
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: theme.bg },
  header: {
    paddingHorizontal: 18,
    paddingVertical: 14,
    flexDirection: 'row',
    gap: 14,
    alignItems: 'center',
  },
  title: { ...type.title, color: theme.ink, flexShrink: 1 },
  settings: { marginLeft: 'auto', minHeight: 44, justifyContent: 'center', flexShrink: 1 },
  listArea: { flex: 1 },
  toast: {
    position: 'absolute',
    top: 8,
    left: 16,
    right: 16,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 16,
    paddingVertical: 14,
    backgroundColor: theme.surface,
    borderRadius: theme.radius,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: theme.borderStrong,
    ...shadow.md,
  },
  toastDot: { width: 6, height: 6, borderRadius: 3, backgroundColor: theme.inkMuted },
  toastText: { ...type.label, color: theme.inkMuted, flexShrink: 1 },
  back: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: theme.surface,
    alignItems: 'center',
    justifyContent: 'center',
  },
  backText: { ...type.title, color: theme.ink },
  fixtureControl: { paddingHorizontal: 16, paddingVertical: 8 },
  list: { padding: 16, gap: 12 },
  card: {
    borderRadius: theme.radius,
    backgroundColor: theme.surface,
    paddingHorizontal: 12,
    flexDirection: 'row',
    alignItems: 'center',
  },
  open: { flex: 1, paddingVertical: 14, flexDirection: 'row', gap: 12, alignItems: 'center' },
  // The hairline keeps a white receipt's edge on the white card.
  photo: {
    width: 48,
    height: 64,
    borderRadius: theme.radiusSm,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: theme.borderStrong,
    overflow: 'hidden',
    backgroundColor: theme.bg,
  },
  details: { flex: 1, gap: 3 },
  name: { ...type.body, color: theme.ink },
  meta: { ...type.label, color: theme.inkMuted },
  action: { ...type.label, color: theme.accent },
  status: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  statusDot: { width: 6, height: 6, borderRadius: 3 },
  statusText: type.label,
  discard: { paddingVertical: 14, paddingHorizontal: 8 },
  discardText: { ...type.label, color: theme.danger },
  notice: { padding: 16, gap: 6, backgroundColor: theme.surface, borderRadius: theme.radius },
});
