import {
  View,
  Text,
  StyleSheet,
  Image,
  Animated,
  Easing,
  Alert,
  useWindowDimensions,
} from 'react-native';
import { useLocalSearchParams, router, useFocusEffect } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import * as Haptics from 'expo-haptics';
import Constants from 'expo-constants';
import NetInfo from '@react-native-community/netinfo';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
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
import { confirmDiscardDraft } from '@/utils/discard-draft';
import { dismissScanNotifications } from '@/utils/scan-notifications';
import { retakeScan, retryScan, syncScans, uploadScan } from '@/utils/scan-sync';
import { useActiveReceiptDraft } from '@/utils/use-active-receipt-draft';
import { useLeaveHistory } from '@/utils/use-leave-history';
import { useLeaveWhenReopened } from '@/utils/use-leave-when-reopened';
import { pendingScan, releaseScan } from '@/utils/scan-request';

const scanSteps = [
  { label: 'Capture', state: 'done' },
  { label: 'Read', state: 'active' },
  { label: 'Assign', state: 'pending' },
] as const;

type StepState = (typeof scanSteps)[number]['state'];
// How a scan ends without a receipt: the photo could not be read, the scan could not
// finish, or the backend will not take the photo at all.
type Result = 'unreadable' | 'failed' | 'rejected';
type Phase = 'uploading' | 'reading' | Result;
type Leaving = { title: string; note?: string };

// What each of them says under the photo, and its way forward. A scan that failed runs
// again on the same photo. The other two need another photo in its place, and open the
// camera for it. A rejected photo was never read, so its screen says nothing about how
// the receipt was framed: all the backend said is that no upload of it gets through,
// which is its size or, more rarely, an image its photo host cannot read.
const results: Record<
  Result,
  { title: string; detail: string; action: string; testID: string; anotherPhoto: boolean }
> = {
  unreadable: {
    title: 'Couldn’t read the receipt',
    detail: 'Retake the photo with every item, the tax, and the total visible.',
    action: 'Retake photo',
    testID: 'retake-receipt-photo',
    anotherPhoto: true,
  },
  failed: {
    title: 'Couldn’t finish scanning',
    detail: 'Your photo is still saved. Try scanning it again.',
    action: 'Try again',
    testID: 'retry-receipt-scan',
    anotherPhoto: false,
  },
  rejected: {
    title: 'Couldn’t use this photo',
    detail: 'It’s too large or the wrong format. Take a new photo or choose another.',
    action: 'Use another photo',
    testID: 'replace-receipt-photo',
    anotherPhoto: true,
  },
};

// A camera photo is 3:4, so it fills the frame; any other photo is letterboxed.
const PHOTO_W = 195;
const PHOTO_H = 260;
// The text under the title has room for two of these in every state; see Detail.
const DETAIL_LINE_HEIGHT = 20;
// The footer's parts, which useFooterRoom adds up: a step's dot, the gap under it and room for
// its label's one line (12 points, whose line is under 16), then Scan another below the steps.
const STEP_DOT = 8;
const STEP_GAP = 8;
const STEP_LABEL_ROOM = 16;
const ACTIONS_GAP = 36;
const BUTTON_HEIGHT = 50;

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
    case 'rejected':
      return 'rejected';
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
  const leaveHistory = useLeaveHistory();
  const insets = useSafeAreaInsets();
  const importing = useRef<Promise<ReceiptDraft> | null>(null);
  // Set once this screen has moved on to the result or the inbox for good.
  const exited = useRef(false);
  const mounted = useRef(true);
  const onTop = useRef(false);
  // An upload that ended while another screen covered this one, handled once it is back.
  const whenBack = useRef<(() => void) | null>(null);

  useActiveReceiptDraft(draftId || undefined);
  useLeaveWhenReopened(draftId || undefined);
  useFocusEffect(
    useCallback(() => {
      setFocused(true);
      onTop.current = true;
      const handle = whenBack.current;
      whenBack.current = null;
      handle?.();
      return () => {
        setFocused(false);
        onTop.current = false;
      };
    }, []),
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
      leaveHistory();
    }
  }, [missing, leaving, focused, draftId, leaveHistory]);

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
    (offline: boolean) => {
      const title = offline ? 'You’re offline' : 'Couldn’t upload receipt';
      setLeaving(offline ? { title, note: 'Saving offline' } : { title });
      if (saved && !reminder && router.canGoBack()) router.back();
      else router.replace('/inbox');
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
    (target: string, offline: boolean) => {
      if (onTop.current) {
        exitToInbox(offline);
        return;
      }
      setSending(false);
      whenBack.current = () => {
        const current = readDraft(target);
        if (current && phaseOf(current) === 'uploading') exitToInbox(offline);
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
        leave(target.id, true);
        return;
      }
      const outcome = await uploadScan(target.id, 3);
      if (!mounted.current) return;
      // Gone: removed, or given a new scan by another screen, which this one then follows.
      const next = readDraft(target.id);
      if (next) setDraft(next);
      else setMissing(true);
      setSending(false);
      if (outcome === 'busy' || outcome === 'error') leave(target.id, false);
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
        case 'rejected':
          // Nothing to send: a rejected photo would only be refused again.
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

  // Leaves the photo where it is, in the inbox, for the screen this one came from.
  const goBack = () => {
    if (router.canGoBack()) router.back();
    else router.replace('/inbox');
  };

  function discard() {
    if (!draft) return;
    confirmDiscardDraft(draft, () => {
      // Discarded here, so this screen leaves without the inbox's "already discarded" notice.
      exited.current = true;
      // A tap can open another receipt over this screen while the alert is still up, and
      // `router` would then close that receipt and leave this screen behind.
      if (onTop.current) goBack();
      else leaveHistory();
    });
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
  const result = !leaving && phase !== 'uploading' && phase !== 'reading' ? phase : null;

  // The photo keeps its frame and place in every state; only what is below it changes.
  return (
    <View style={styles.container}>
      {result && (
        <Entrance distance={0} style={[styles.backOverlay, { top: insets.top + 14 }]}>
          <PressableScale
            accessibilityLabel="Back"
            testID="scan-result-back"
            style={styles.back}
            haptic="light"
            onPress={goBack}
          >
            <Text style={styles.backText}>←</Text>
          </PressableScale>
        </Entrance>
      )}
      <View style={styles.content}>
        <ScanPhoto photoUri={photoUri} scanning={!leaving && !result} />
        {result ? (
          <ScanResult
            key={result}
            result={result}
            onRetake={() => setCamera(true)}
            onTryAgain={tryAgain}
            onDiscard={discard}
          />
        ) : (
          <ScanProgress reading={phase === 'reading'} leaving={leaving} />
        )}
      </View>
    </View>
  );
}

// A polaroid of the photo being scanned, with a beam sweeping it while it is read.
// The whole photo shows, letterboxed, so the same frame works to judge a retake.
function ScanPhoto({ photoUri, scanning }: { photoUri: string; scanning: boolean }) {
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

  return (
    <Entrance distance={18} style={styles.photoCard}>
      {photoUri ? (
        <Image
          testID="receipt-photo"
          accessibilityLabel="Receipt photo"
          source={{ uri: photoUri }}
          style={styles.photo}
          resizeMode="contain"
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
  );
}

function ScanProgress({ reading, leaving }: { reading: boolean; leaving: Leaving | null }) {
  const scanning = !leaving;
  const title = leaving?.title ?? (reading ? 'Reading receipt' : 'Uploading receipt');
  const detail = leaving
    ? 'Saving your receipt for later.'
    : reading
      ? 'You can lock your phone or scan another.'
      : 'Sending your photo.';
  const room = useFooterRoom();

  return (
    <>
      <Entrance delay={120}>
        <Text style={styles.title}>{title}</Text>
      </Entrance>
      <Detail text={detail} delay={180} />

      <View style={[styles.footer, room]}>
        {/* 3-step progress */}
        <Entrance delay={240} style={styles.steps}>
          {scanSteps.map((s) => (
            <StepItem key={s.label} label={s.label} state={scanning ? s.state : 'pending'} />
          ))}
        </Entrance>

        {/* Room for the button is kept from the start, so nothing moves when it appears. */}
        <View style={styles.waitingActions}>
          {leaving?.note ? (
            <Text style={styles.offlineNote}>{leaving.note}</Text>
          ) : reading && !leaving ? (
            <Entrance distance={8}>
              <PressableScale
                style={styles.primaryButton}
                haptic="light"
                testID="scan-another-receipt"
                onPress={() => router.dismissTo('/')}
              >
                <Text style={styles.primaryButtonText}>Scan another</Text>
              </PressableScale>
            </Entrance>
          ) : null}
        </View>
      </View>
    </>
  );
}

function ScanResult({
  result,
  onRetake,
  onTryAgain,
  onDiscard,
}: {
  result: Result;
  onRetake: () => void;
  onTryAgain: () => void;
  onDiscard: () => void;
}) {
  const { title, detail, action, testID, anotherPhoto } = results[result];
  const room = useFooterRoom();
  return (
    <>
      <Entrance delay={60}>
        <Text style={styles.title}>{title}</Text>
      </Entrance>
      <Detail text={detail} delay={120} />
      <Entrance delay={180} style={[styles.footer, room]}>
        <PressableScale
          style={styles.primaryButton}
          haptic="medium"
          testID={testID}
          onPress={anotherPhoto ? onRetake : onTryAgain}
        >
          <Text style={styles.primaryButtonText}>{action}</Text>
        </PressableScale>
        <PressableScale
          style={styles.secondaryButton}
          haptic="light"
          testID="discard-scanned-receipt"
          onPress={onDiscard}
        >
          <Text style={styles.secondaryButtonText}>Discard receipt</Text>
        </PressableScale>
      </Entrance>
    </>
  );
}

// The text under the title, in a box two lines tall in every state, so the photo above never
// moves when the text changes. The box counts the text's lines instead of taking its measured
// height: iOS measures a two-line detail a pixel taller than two line heights (40.33 points), and
// the centred block above would pass that pixel on to the photo. The lines grow with the text
// size, and a detail that needs a third line at a large size still gets one.
function Detail({ text, delay }: { text: string; delay: number }) {
  const { fontScale } = useWindowDimensions();
  const [lines, setLines] = useState(2);
  return (
    <Entrance
      delay={delay}
      style={[styles.detail, { height: Math.max(lines, 2) * DETAIL_LINE_HEIGHT * fontScale }]}
    >
      <Text
        style={styles.subtitle}
        onTextLayout={(event) => setLines(event.nativeEvent.lines.length)}
      >
        {text}
      </Text>
    </Entrance>
  );
}

// The steps and Scan another, or the result's two actions: the same room for both, so the photo
// above stays put when a scan ends. It is the steps' own height, since of everything in either
// footer only the step labels grow with the text size, short of the largest sizes. A fixed room
// was outgrown by the labels at large sizes, and the photo sat higher while reading.
function useFooterRoom() {
  const { fontScale } = useWindowDimensions();
  return {
    minHeight: STEP_DOT + STEP_GAP + STEP_LABEL_ROOM * fontScale + ACTIONS_GAP + BUTTON_HEIGHT,
  };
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
  backOverlay: { position: 'absolute', left: 18, zIndex: 1 },
  // The same round back button as the inbox and the receipt details.
  back: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: theme.surface,
    alignItems: 'center',
    justifyContent: 'center',
  },
  backText: { ...type.title, color: theme.ink },
  photoCard: {
    width: PHOTO_W,
    height: PHOTO_H,
    // The letterbox, and the hairline, keep a white receipt's edge visible.
    backgroundColor: theme.bg,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: theme.borderStrong,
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
  detail: { marginBottom: 28 },
  subtitle: {
    fontSize: 14,
    color: theme.inkMuted,
    textAlign: 'center',
    lineHeight: DETAIL_LINE_HEIGHT,
  },
  footer: { alignSelf: 'stretch' },

  // 3-dot horizontal stepper
  steps: {
    flexDirection: 'row',
    justifyContent: 'center',
    alignItems: 'flex-start',
    gap: 36,
  },
  stepItem: {
    alignItems: 'center',
    gap: STEP_GAP,
    minWidth: 56,
  },
  stepDot: {
    width: STEP_DOT,
    height: STEP_DOT,
    borderRadius: STEP_DOT / 2,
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

  // One button's height, the tallest thing shown here.
  waitingActions: { alignSelf: 'stretch', marginTop: ACTIONS_GAP, minHeight: BUTTON_HEIGHT },
  primaryButton: {
    minHeight: BUTTON_HEIGHT,
    paddingHorizontal: 24,
    borderRadius: theme.radius,
    backgroundColor: theme.ink,
    alignItems: 'center',
    justifyContent: 'center',
  },
  primaryButtonText: { ...type.body, color: theme.surface },
  secondaryButton: { minHeight: 44, marginTop: 8, alignItems: 'center', justifyContent: 'center' },
  secondaryButtonText: { ...type.label, color: theme.inkMuted },
  offlineNote: {
    fontSize: 13,
    color: theme.warnText,
    fontWeight: '500',
    textAlign: 'center',
  },
});
