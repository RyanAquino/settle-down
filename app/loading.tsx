import { View, Text, StyleSheet, Image, Animated, Easing, Alert } from 'react-native';
import { useLocalSearchParams, router, useFocusEffect, useNavigation } from 'expo-router';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import * as Haptics from 'expo-haptics';
import Constants from 'expo-constants';
import NetInfo from '@react-native-community/netinfo';
import { theme, type } from '@/utils/theme';
import { Entrance, PressableScale, useBreathing } from '@/components/motion';
import CameraScreen from './camera';
import {
  createPhotoDraft,
  draftPhotoUri,
  readDraft,
  subscribeToInbox,
  type ReceiptDraft,
} from '@/utils/receipt-inbox';
import {
  getReminderPermissionSnapshot,
  receiptLeftForLater,
  setScanWaitingScreen,
  subscribeReminderPermission,
} from '@/utils/receipt-reminder-lifecycle';
import { dismissScanNotifications, pushAvailable } from '@/utils/scan-notifications';
import { retakeScan, retryScan, syncScans, uploadScan } from '@/utils/scan-sync';
import { useActiveReceiptDraft } from '@/utils/use-active-receipt-draft';
import { pendingScan, releaseScan } from '@/utils/scan-request';

const scanSteps = [
  { label: 'Capture', state: 'done' },
  { label: 'Read', state: 'active' },
  { label: 'Assign', state: 'pending' },
] as const;

type StepState = (typeof scanSteps)[number]['state'];
type Phase = 'uploading' | 'reading' | 'unreadable' | 'failed';
type Leaving = { title: string; note?: string };

const PHOTO_H = 260;

export default function LoadingScreen() {
  const { request } = useLocalSearchParams();
  const id = typeof request === 'string' ? request : '';
  return <ScanReceipt key={id} id={id} />;
}

function phaseOf(draft: ReceiptDraft | null): Phase {
  // A saved result opens the details screen; until then it reads as before.
  if (draft?.receipt) return 'reading';
  switch (draft?.scan?.status) {
    case 'queued':
    case 'processing':
      return 'reading';
    case 'unreadable':
      return 'unreadable';
    case 'failed':
      return 'failed';
    case 'uploading':
    case undefined:
      return 'uploading';
  }
}

function ScanReceipt({ id }: { id: string }) {
  const [input] = useState(() => pendingScan(id));
  useEffect(() => releaseScan(id), [id]);

  const selection = input && 'photoUri' in input ? input : null;
  const saved = input && 'draftId' in input ? input : null;
  const reminder = saved?.reminder;
  const verifyOfflineImport =
    Constants.expoConfig?.extra?.verifyOfflineImport === true &&
    selection?.verifyOfflineImport === true;

  const [draftId, setDraftId] = useState(saved?.draftId ?? '');
  const [draft, setDraft] = useState<ReceiptDraft | null>(() =>
    saved ? readDraft(saved.draftId) : null,
  );
  // Set while this screen sends a photo, so the state it replaces stays hidden.
  const [sending, setSending] = useState(false);
  const [camera, setCamera] = useState(saved?.retake === true);
  // A retaken photo, shown from the camera's copy while it is saved into the draft.
  const [retaken, setRetaken] = useState<string>();
  const [leaving, setLeaving] = useState<Leaving | null>(null);
  const [focused, setFocused] = useState(false);
  // The draft was submitted or discarded on another screen, so there is nothing left to wait on.
  const [missing, setMissing] = useState(false);
  const navigation = useNavigation();
  const importing = useRef<Promise<ReceiptDraft> | null>(null);
  // Set once this screen has moved on to the result or the inbox for good.
  const exited = useRef(false);
  const mounted = useRef(true);
  const onTop = useRef(false);
  // An upload that ended while another screen covered this one, handled once it is back.
  const whenBack = useRef<(() => void) | null>(null);

  useActiveReceiptDraft(draftId || undefined);
  useFocusEffect(
    useCallback(() => {
      setFocused(true);
      onTop.current = true;
      const stopWaiting = draftId ? setScanWaitingScreen(draftId) : undefined;
      const handle = whenBack.current;
      whenBack.current = null;
      handle?.();
      return () => {
        setFocused(false);
        onTop.current = false;
        stopWaiting?.();
      };
    }, [draftId]),
  );
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // Follow the draft as the background scan saves each answer into it.
  useEffect(() => {
    if (!draftId) return;
    const unsubscribe = subscribeToInbox(() => {
      const next = readDraft(draftId);
      if (next) setDraft(next);
      else setMissing(true);
    });
    return () => {
      unsubscribe();
    };
  }, [draftId]);

  // Only another screen can submit or discard the draft. Covered by that screen, this one
  // leaves the history, so going back skips it; on top, it explains in the inbox.
  useEffect(() => {
    if (!missing || leaving || exited.current) return;
    exited.current = true;
    if (focused) {
      router.replace({ pathname: '/inbox', params: { staleScan: draftId } });
    } else {
      // The screen's own navigation adds it as the source, so this pops it, not the top screen.
      navigation.dispatch({
        type: 'POP',
        payload: { count: 1 },
        target: navigation.getState()?.key,
      });
    }
  }, [missing, leaving, focused, draftId, navigation]);

  // This screen answers its scan's result push: when it opens, and when a result
  // the push already announced (with the phone locked) shows here.
  const scanId = draft?.scan?.id;
  const scanStatus = draft?.scan?.status;
  useEffect(() => {
    if (focused && scanId) void dismissScanNotifications([scanId]);
  }, [focused, scanId, scanStatus]);

  // The result is in and someone is still here, so open it as before.
  const hasReceipt = Boolean(draft?.receipt);
  useEffect(() => {
    if (!focused || !hasReceipt || !draftId || exited.current) return;
    exited.current = true;
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
    router.replace({
      pathname: '/receipt-details',
      params: { draftId, ...(reminder && { reminder }) },
    });
  }, [focused, hasReceipt, draftId, reminder]);

  const exitToInbox = useCallback(
    async (offline: boolean) => {
      const title = offline ? 'You’re offline' : 'Couldn’t upload receipt';
      setLeaving(offline ? { title, note: 'Saving offline' } : { title });
      if (saved && !reminder && router.canGoBack()) router.back();
      else router.replace('/inbox');
      await receiptLeftForLater();
      // The sync loop uploads it by itself: once a connection is back, or after a short wait.
      Alert.alert(
        title,
        offline
          ? 'Your receipt is saved and will be scanned once your phone is back online.'
          : 'Your receipt is saved in your inbox and will be scanned automatically.',
      );
    },
    [saved, reminder],
  );

  // Leaves the photo in the inbox to upload by itself. Navigating now while another
  // screen covers this one would replace or close that screen instead, so this waits
  // until it is back on top, and stays if the photo has gone up by then.
  const leave = useCallback(
    async (target: string, offline: boolean) => {
      if (onTop.current) {
        await exitToInbox(offline);
        return;
      }
      setSending(false);
      whenBack.current = () => {
        const current = readDraft(target);
        if (current && phaseOf(current) === 'uploading') void exitToInbox(offline);
      };
    },
    [exitToInbox],
  );

  // Uploads the draft's photo, or leaves it in the inbox to upload once back online.
  const send = useCallback(
    async (target: ReceiptDraft, offline = false) => {
      setSending(true);
      const network = offline ? { isConnected: false } : await NetInfo.fetch().catch(() => null);
      if (!mounted.current) return;
      if (network?.isConnected === false) {
        await leave(target.id, true);
        return;
      }
      const outcome = await uploadScan(target.id, 3);
      if (!mounted.current) return;
      // Gone: removed, or given a new scan by another screen, which this one then follows.
      const next = readDraft(target.id);
      if (next) setDraft(next);
      else setMissing(true);
      setSending(false);
      if (outcome === 'busy' || outcome === 'error') await leave(target.id, false);
    },
    [leave],
  );

  useEffect(() => {
    let cancelled = false;
    async function start() {
      if (selection) {
        // Keep the same import across effect replay while the large photo is copying.
        importing.current ??= createPhotoDraft(selection.photoUri, { scan: !verifyOfflineImport });
        let created: ReceiptDraft;
        try {
          created = await importing.current;
        } catch {
          if (cancelled) return;
          const message = selection.fromLibrary
            ? 'The photo is in your photo library. Select it again to scan.'
            : 'Couldn’t save the receipt to your inbox. Please retake the photo.';
          router.replace({ pathname: '/', params: { error: message } });
          return;
        }
        if (cancelled) return;
        setDraftId(created.id);
        setDraft(created);
        await send(created, verifyOfflineImport);
        return;
      }
      if (!saved) {
        router.replace('/inbox');
        return;
      }
      let current = readDraft(saved.draftId);
      if (!current) {
        router.replace(
          reminder ? { pathname: '/inbox', params: { missingReceipt: reminder } } : '/inbox',
        );
        return;
      }
      // A tapped failed-scan notification starts that scan again under a new ID.
      if (saved.retry && current.scan?.id === saved.retry) {
        current = retryScan(current.id, saved.retry) ?? current;
      }
      if (current.receipt) return;
      switch (current.scan?.status) {
        case 'queued':
        case 'processing':
          await syncScans();
          return;
        case 'unreadable':
        case 'failed':
          return;
        case 'uploading':
        case undefined:
          // A retake replaces this photo; the camera is already open for it.
          if (!saved.retake) await send(current);
      }
    }
    void start().catch((error: unknown) => {
      if (cancelled) return;
      console.warn('[loading] Could not open receipt', error);
      Alert.alert('Couldn’t open receipt', 'Please try again.');
      if (router.canGoBack()) router.back();
      else router.replace('/');
    });
    return () => {
      cancelled = true;
    };
  }, [selection, saved, reminder, verifyOfflineImport, send]);

  async function retake(photoUri: string) {
    if (!draft) return;
    setCamera(false);
    setSending(true);
    setRetaken(photoUri);
    let next: ReceiptDraft | null;
    try {
      next = await retakeScan(draft.id, photoUri);
    } catch {
      if (!mounted.current) return;
      setSending(false);
      setRetaken(undefined);
      Alert.alert('Couldn’t save the new photo', 'Please try again.');
      return;
    }
    if (!mounted.current) return;
    setRetaken(undefined);
    if (!next) {
      // Submitted or discarded meanwhile, or its result came in; following the draft handles both.
      setSending(false);
      if (!readDraft(draft.id)) setMissing(true);
      return;
    }
    setDraft(next);
    await send(next);
  }

  function tryAgain() {
    if (!draft?.scan) return;
    const next = retryScan(draft.id, draft.scan.id);
    if (next) void send(next);
  }

  if (camera) {
    return (
      <CameraScreen
        onPhoto={(photoUri) => void retake(photoUri)}
        onClose={() => setCamera(false)}
      />
    );
  }

  const phase = sending && !leaving ? 'uploading' : phaseOf(draft);
  const photoUri = retaken ?? (draft ? draftPhotoUri(draft) : (selection?.photoUri ?? ''));

  if (!leaving && (phase === 'unreadable' || phase === 'failed')) {
    const unreadable = phase === 'unreadable';
    return (
      <View style={styles.container}>
        <View style={[styles.content, styles.resultContent]}>
          <Entrance distance={18} style={styles.resultPhotoWrap}>
            <Image
              accessibilityLabel="Original receipt photo"
              source={{ uri: photoUri }}
              style={styles.resultPhoto}
              resizeMode="contain"
            />
          </Entrance>
          <Entrance delay={120}>
            <Text style={styles.title}>
              {unreadable ? 'Couldn’t read the receipt' : 'Couldn’t finish scanning'}
            </Text>
          </Entrance>
          <Entrance delay={180}>
            <Text style={styles.subtitle}>
              {unreadable
                ? 'Retake the photo with every item, the tax, and the total visible.'
                : 'Your photo is still saved. Try scanning it again.'}
            </Text>
          </Entrance>
          <Entrance delay={240} style={styles.resultActions}>
            <PressableScale
              style={styles.primaryButton}
              haptic="medium"
              testID={unreadable ? 'retake-receipt-photo' : 'retry-receipt-scan'}
              onPress={unreadable ? () => setCamera(true) : tryAgain}
            >
              <Text style={styles.primaryButtonText}>
                {unreadable ? 'Retake photo' : 'Try again'}
              </Text>
            </PressableScale>
          </Entrance>
        </View>
      </View>
    );
  }

  return <ScanProgress reading={phase === 'reading'} photoUri={photoUri} leaving={leaving} />;
}

function ScanProgress({
  reading,
  photoUri,
  leaving,
}: {
  reading: boolean;
  photoUri: string;
  leaving: Leaving | null;
}) {
  const scanning = !leaving;
  const permission = useSyncExternalStore(
    subscribeReminderPermission,
    getReminderPermissionSnapshot,
    getReminderPermissionSnapshot,
  );
  const [askedToNotify, setAskedToNotify] = useState(false);

  // scanning beam animation - sweeps top to bottom and back
  const [beam] = useState(() => new Animated.Value(0));
  useEffect(() => {
    if (!scanning) return;
    const sweep = (toValue: number) =>
      Animated.timing(beam, {
        toValue,
        duration: 1600,
        easing: Easing.inOut((t) => Easing.ease(t)),
        useNativeDriver: true,
      });
    const loop = Animated.loop(Animated.sequence([sweep(1), sweep(0)]));
    loop.start();
    return () => loop.stop();
  }, [beam, scanning]);

  // beam translateY: 0 → photoHeight, within the card
  const beamY = beam.interpolate({ inputRange: [0, 1], outputRange: [0, PHOTO_H - 2] });
  const beamOpacity = scanning ? 1 : 0;
  const title = leaving?.title ?? (reading ? 'Reading receipt' : 'Uploading receipt');
  const detail = leaving
    ? 'Saving your receipt for later.'
    : reading
      ? 'You can lock your phone or scan another'
      : 'Sending your photo';
  // Push reaches only some installations, and only once notifications are allowed.
  const offerNotify = pushAvailable() && permission === 'undetermined' && !askedToNotify;

  return (
    <View style={styles.container}>
      <View style={styles.content}>
        {/* Photo card — polaroid style with scan beam */}
        <Entrance distance={18} style={[styles.photoCard, { height: PHOTO_H }]}>
          {photoUri ? (
            <Image
              testID="receipt-photo"
              source={{ uri: photoUri }}
              style={styles.photo}
              resizeMode="cover"
            />
          ) : (
            <View style={[styles.photo, styles.photoPlaceholder]} />
          )}
          {/* scan beam overlay */}
          <Animated.View
            pointerEvents="none"
            style={[styles.beam, { opacity: beamOpacity, transform: [{ translateY: beamY }] }]}
          />
          {/* subtle top tint that follows the beam */}
          <Animated.View
            pointerEvents="none"
            style={[styles.beamTint, { opacity: beamOpacity, transform: [{ translateY: beamY }] }]}
          />
        </Entrance>

        <Entrance delay={120}>
          <Text style={styles.title}>{title}</Text>
        </Entrance>
        <Entrance delay={180}>
          <Text style={styles.subtitle}>{detail}</Text>
        </Entrance>

        {/* 3-step progress */}
        <Entrance delay={240} style={styles.steps}>
          {scanSteps.map((s) => (
            <StepItem key={s.label} label={s.label} state={scanning ? s.state : 'pending'} />
          ))}
        </Entrance>

        {/* Room for the actions is kept from the start, so nothing moves when they appear. */}
        <View style={styles.waitingActions}>
          {leaving?.note ? (
            <Text style={styles.offlineNote}>{leaving.note}</Text>
          ) : reading && !leaving ? (
            <Entrance distance={8} style={styles.actionStack}>
              <PressableScale
                style={styles.primaryButton}
                haptic="light"
                testID="scan-another-receipt"
                onPress={() => router.dismissTo('/')}
              >
                <Text style={styles.primaryButtonText}>Scan another</Text>
              </PressableScale>
              {offerNotify ? (
                <PressableScale
                  style={styles.secondaryButton}
                  testID="notify-when-ready"
                  onPress={() => {
                    setAskedToNotify(true);
                    void receiptLeftForLater();
                  }}
                >
                  <Text style={styles.secondaryButtonText}>Notify me when it’s ready</Text>
                </PressableScale>
              ) : askedToNotify && permission === 'enabled' ? (
                <View style={styles.notice}>
                  <Text style={styles.noticeText}>We’ll notify you when it’s ready.</Text>
                </View>
              ) : null}
            </Entrance>
          ) : null}
        </View>
      </View>
    </View>
  );
}

function StepItem({ label, state }: { label: string; state: StepState }) {
  // The active step breathes so the user's eye lands on "what's happening now".
  const pulse = useBreathing(state === 'active');
  return (
    <View style={styles.stepItem}>
      <Animated.View
        style={[
          styles.stepDot,
          state === 'done' && styles.stepDotDone,
          state === 'active' && styles.stepDotActive,
          state === 'active' && { transform: [{ scale: pulse }] },
        ]}
      />
      <Text
        style={[
          styles.stepLabel,
          state === 'pending' && styles.stepLabelPending,
          state === 'active' && styles.stepLabelActive,
        ]}
      >
        {label}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: theme.bg,
    justifyContent: 'center',
    alignItems: 'center',
  },
  content: {
    alignItems: 'center',
    paddingHorizontal: 40,
    width: '100%',
    maxWidth: 420,
  },
  resultContent: { flex: 1, justifyContent: 'center' },
  resultPhotoWrap: { width: '100%', height: '48%', marginBottom: 24 },
  resultPhoto: {
    width: '100%',
    height: '100%',
    borderRadius: theme.radiusSm,
    backgroundColor: theme.surface,
  },
  resultActions: { alignSelf: 'stretch' },
  photoCard: {
    width: 200,
    backgroundColor: '#fff',
    borderRadius: 4,
    overflow: 'hidden',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 20 },
    shadowOpacity: 0.12,
    shadowRadius: 28,
    elevation: 10,
    marginBottom: 36,
  },
  photo: {
    width: '100%',
    height: '100%',
  },
  photoPlaceholder: {
    backgroundColor: theme.surfaceAlt,
  },
  beam: {
    position: 'absolute',
    left: 0,
    right: 0,
    top: 0,
    height: 2,
    backgroundColor: theme.accent,
    shadowColor: theme.accent,
    shadowOffset: { width: 0, height: 0 },
    shadowOpacity: 1,
    shadowRadius: 12,
    elevation: 6,
  },
  beamTint: {
    position: 'absolute',
    left: 0,
    right: 0,
    top: -60,
    height: 60,
    backgroundColor: 'rgba(59,59,232,0.10)',
  },
  title: {
    ...type.title,
    color: theme.ink,
    textAlign: 'center',
    marginBottom: 6,
  },
  subtitle: {
    fontSize: 14,
    color: theme.inkMuted,
    textAlign: 'center',
    marginBottom: 28,
    lineHeight: 20,
  },

  // 3-dot horizontal stepper
  steps: {
    flexDirection: 'row',
    justifyContent: 'center',
    alignItems: 'flex-start',
    gap: 36,
  },
  stepItem: {
    alignItems: 'center',
    gap: 8,
    minWidth: 56,
  },
  stepDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: theme.border,
  },
  stepDotDone: {
    backgroundColor: theme.ink,
  },
  stepDotActive: {
    backgroundColor: theme.accent,
    shadowColor: theme.accent,
    shadowOffset: { width: 0, height: 0 },
    shadowOpacity: 0.35,
    shadowRadius: 6,
  },
  stepLabel: {
    fontSize: 12,
    color: theme.ink,
    fontWeight: '600',
    letterSpacing: -0.1,
  },
  stepLabelPending: {
    color: theme.inkFaint,
    fontWeight: '500',
  },
  stepLabelActive: {
    color: theme.ink,
    fontWeight: '600',
  },

  // Two buttons and the gap between them.
  waitingActions: { alignSelf: 'stretch', alignItems: 'stretch', marginTop: 36, minHeight: 110 },
  actionStack: { gap: 10 },
  primaryButton: {
    minHeight: 50,
    paddingHorizontal: 24,
    borderRadius: theme.radius,
    backgroundColor: theme.ink,
    alignItems: 'center',
    justifyContent: 'center',
  },
  primaryButtonText: { ...type.body, color: theme.surface },
  secondaryButton: {
    minHeight: 50,
    paddingHorizontal: 24,
    borderRadius: theme.radius,
    backgroundColor: theme.surface,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: theme.borderStrong,
    alignItems: 'center',
    justifyContent: 'center',
  },
  secondaryButtonText: { ...type.body, color: theme.ink },
  notice: { minHeight: 50, alignItems: 'center', justifyContent: 'center' },
  noticeText: { ...type.label, color: theme.inkMuted, textAlign: 'center' },
  offlineNote: {
    fontSize: 13,
    color: theme.warnText,
    fontWeight: '500',
    textAlign: 'center',
  },
});
