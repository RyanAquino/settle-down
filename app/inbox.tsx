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
  removeDraft,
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
import { dismissScanNotifications } from '@/utils/scan-notifications';
import { prepareScan } from '@/utils/scan-request';
import { theme, type } from '@/utils/theme';

// Where each receipt stands. The dot breathes while the backend still has work to do.
// The label uses a text shade where the dot's color is too light for small text.
const statuses: Record<
  DraftStatus,
  { label: string; color: string; textColor?: string; busy?: boolean }
> = {
  uploading: { label: 'Uploading', color: theme.inkMuted, busy: true },
  reading: { label: 'Reading', color: theme.accent, busy: true },
  ready: { label: 'Ready', color: theme.success, textColor: theme.successText },
  needs_review: { label: 'Needs review', color: theme.warn, textColor: theme.warnText },
  unreadable: { label: 'Couldn’t read', color: theme.danger },
  failed: { label: 'Try again', color: theme.danger },
};

function DraftStatusLabel({ status }: { status: DraftStatus }) {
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
  const noticeKey = notice?.key;
  useEffect(() => {
    if (!noticeKey) return;
    const timeout = setTimeout(() => setDismissedNotice(noticeKey), 4500);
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

  function discard(draft: ReceiptDraft) {
    Alert.alert(
      'Discard this receipt?',
      'This removes the draft and its inbox photo from this device.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Discard',
          style: 'destructive',
          onPress: () => {
            try {
              removeDraft(draft.id);
              if (draft.scan) void dismissScanNotifications([draft.scan.id]);
              reload();
            } catch {
              Alert.alert('Couldn’t discard receipt', 'Please try again.');
            }
          },
        },
      ],
    );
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
            <Text style={styles.action}>Enable reminders</Text>
          </PressableScale>
        )}
      </View>
      {Constants.expoConfig?.extra?.verifyReceiptReminders === true &&
        drafts.length > 0 &&
        permission === 'enabled' && (
          <PressableScale
            testID="verify-receipt-reminder"
            style={styles.notice}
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
            <Text style={styles.action}>Test reminder in 8 seconds</Text>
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
      {notice && notice.key !== dismissedNotice && (
        <Text accessibilityRole="alert" style={styles.missingNotice}>
          {notice.text}
        </Text>
      )}
      <FlatList
        contentContainerStyle={[styles.list, { paddingBottom: 16 + insets.bottom }]}
        data={drafts}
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
          const name = item.receipt?.en_shop_name || item.receipt?.jp_shop_name || 'Receipt photo';
          const status = draftStatus(item);
          return (
            <View style={styles.card}>
              <PressableScale
                style={styles.open}
                accessibilityLabel={`${statuses[status].label}, ${name}`}
                onPress={() => open(item)}
              >
                <Image source={{ uri: draftPhotoUri(item) }} style={styles.photo} />
                <View style={styles.details}>
                  <Text style={styles.name} numberOfLines={2}>
                    {name}
                  </Text>
                  <Text style={styles.meta}>{new Date(item.createdAt).toLocaleString()}</Text>
                  <DraftStatusLabel status={status} />
                </View>
              </PressableScale>
              <PressableScale
                style={styles.discard}
                accessibilityLabel={`Discard ${name}`}
                onPress={() => discard(item)}
              >
                <Text style={styles.discardText}>Discard</Text>
              </PressableScale>
            </View>
          );
        }}
      />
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
  missingNotice: { ...type.body, color: theme.ink, marginHorizontal: 16, marginBottom: 8 },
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
  photo: { width: 48, height: 64, borderRadius: theme.radiusSm, backgroundColor: theme.bg },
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
