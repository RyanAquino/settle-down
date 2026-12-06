import Constants from 'expo-constants';
import { apiBaseUrl as configuredApiBaseUrl, apiHeaders, apiRequest } from '@/utils/api';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  TextInput,
  ActivityIndicator,
  Image,
  Modal,
  FlatList,
  Alert,
  KeyboardAvoidingView,
  Platform,
  Animated,
  Easing,
} from 'react-native';
import { useFocusEffect, useLocalSearchParams, router } from 'expo-router';
import {
  useState,
  useEffect,
  useCallback,
  useId,
  useMemo,
  useRef,
  useSyncExternalStore,
  type ComponentRef,
} from 'react';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import DateTimePicker, { DateTimePickerAndroid } from '@react-native-community/datetimepicker';
import * as Haptics from 'expo-haptics';
import VerifyReminderDelivery from '@/components/verify-reminder-delivery';
import { theme, shadow, type, buildUserColorMap, initialFor } from '@/utils/theme';
import { Entrance, PressableScale } from '@/components/motion';
import { RetryBox } from '@/components/retry-box';
import ItemSplitEditor from '@/components/item-split-editor';
import ReceiptAdjustmentEditor from '@/components/receipt-adjustment-editor';
import ReceiptAdjustments from '@/components/receipt-adjustments';
import ReceiptSharePreview from '@/components/receipt-share-preview';

import {
  amountInput,
  applyAllocation,
  currencySymbol,
  formatMoney,
  groupsSchema,
  includedTax,
  moneyDigits,
  needsReview,
  usersSchema,
  parseReceiptAmount,
  printedPrice,
  receiptTotals,
  secondaryName,
  splitReceipt,
  type ItemAssignment,
  type ReceiptAdjustment,
  type ReceiptData,
  type SettleUpGroup,
} from '@/utils/receipt';
import {
  draftPhotoUri,
  readDraft,
  removeDraft,
  saveDraft,
  type ReceiptDraft,
  type ReceiptEdits,
} from '@/utils/receipt-inbox';
import {
  confirmSubmission,
  releaseSubmission,
  startSubmission,
  submissionOf,
  subscribeToSubmissions,
} from '@/utils/receipt-submissions';
import { dismissScanNotifications } from '@/utils/scan-notifications';
import { useActiveReceiptDraft } from '@/utils/use-active-receipt-draft';
import { useLeaveHistory } from '@/utils/use-leave-history';
import { useLeaveWhenReopened } from '@/utils/use-leave-when-reopened';
import { retryApiCall } from '@/utils/retry';
import { previewReceipt, reconcileReceipt } from '@/utils/receipt-preview';
import { recalculateReceipt } from '@/utils/receipt-recalculation';

// The backend reads Settle Up to answer these, and gives each call it makes there up
// to 30 seconds (its UPSTREAM_HTTP_TIMEOUT). A list that takes longer than this is
// asked for again, and finds what the backend has cached of it meanwhile.
const listTimeout = 15_000;
// A transaction is sent once, since nothing stops a second one from being created.
// Before it answers, the backend may sign in, read the group and its members and
// write the transaction: four calls to Settle Up, so only a longer wait than those
// says that no answer is coming.
const transactionTimeout = 130_000;

function sampleReceipt(): ReceiptData {
  return {
    receipt_items: [
      {
        english_name: 'Cranberry juice',
        japanese_name: 'クランベリー',
        item_order: 1,
        cost: 172,
        quantity: 1,
        discount: 0,
      },
      {
        english_name: 'MST shake',
        japanese_name: 'MSTシェイク',
        item_order: 2,
        cost: 159,
        quantity: 1,
        discount: 0,
      },
      {
        english_name: 'Cheese risotto',
        japanese_name: 'チーズリゾット',
        item_order: 3,
        cost: 129,
        quantity: 1,
        discount: 0,
      },
      {
        english_name: 'Onigiri',
        japanese_name: 'おにぎり',
        item_order: 4,
        cost: 240,
        quantity: 2,
        discount: 30,
      },
    ],
    en_shop_name: 'My Basket',
    jp_shop_name: 'ラドーム',
    tax_percentage: 8,
    total_amount: 756,
    receipt_date: new Date(),
    receipt_image_url: 'https://example.com/mock-receipt-image.jpg',
  };
}

export default function ReceiptDetailsScreen() {
  const params = useLocalSearchParams();
  const draftId = typeof params.draftId === 'string' ? params.draftId : '';
  const reminder = typeof params.reminder === 'string' ? params.reminder : '';
  const draft = useMemo(() => (draftId ? readDraft(draftId) : null), [draftId]);
  const receipt = useMemo(() => {
    if (params.useMockData === 'true') return sampleReceipt();
    return draft?.receipt ?? null;
  }, [draft, params.useMockData]);
  useEffect(() => {
    if (reminder && draftId && !draft) {
      router.replace({ pathname: '/inbox', params: { missingReceipt: reminder } });
    }
  }, [reminder, draftId, draft]);
  if (!receipt) {
    return (
      <View style={styles.errorContainer}>
        <Text style={styles.errorText}>Couldn’t load receipt data.</Text>
        <PressableScale
          style={styles.primaryBtn}
          haptic="light"
          onPress={() => {
            if (router.canGoBack()) router.back();
            else router.replace('/');
          }}
        >
          <Text style={styles.primaryBtnText}>Go back</Text>
        </PressableScale>
      </View>
    );
  }
  const photoUri = draft ? draftPhotoUri(draft) : '';
  return (
    <ReceiptEditor
      key={draftId || 'sample'}
      apiBaseUrl={
        Constants.expoConfig?.extra?.verifyMissingBackend === true &&
        params.verifyMissingBackend === 'true'
          ? undefined
          : configuredApiBaseUrl
      }
      receipt={receipt}
      draft={draft}
      photoUri={photoUri}
      reminder={reminder}
    />
  );
}

// The sheet open over a receipt's details, one at a time: the group picker, the date
// picker (iOS; Android shows its own dialogs), one item's split, one discount or points
// line, the share preview or the photo.
type Sheet =
  | { kind: 'groups' | 'shares' | 'photo' }
  | { kind: 'date'; value: Date }
  | { kind: 'split'; itemOrder: number }
  | { kind: 'adjustment'; index: number | 'new' };

function ReceiptEditor({
  apiBaseUrl,
  receipt,
  draft,
  photoUri,
  reminder,
}: {
  apiBaseUrl: string | undefined;
  receipt: ReceiptData;
  draft: ReceiptDraft | null;
  photoUri: string;
  reminder: string;
}) {
  useActiveReceiptDraft(draft?.id);
  const leaveHistory = useLeaveHistory();
  const insets = useSafeAreaInsets();
  // Opening a receipt clears its own scan-result notification, and no other.
  const scanId = draft?.scan?.id;
  useEffect(() => {
    if (scanId) void dismissScanNotifications([scanId]);
  }, [scanId]);
  // Hydrate before mounting the editor. The initial roster download must never reset
  // a saved payer or assignment while the receipt is reopening.
  const [edits, setEdits] = useState<ReceiptEdits>(
    () =>
      draft?.edits ?? {
        costs: {},
        tax: String(receipt.tax_percentage),
        date: receipt.receipt_date.toISOString(),
        group: null,
        members: [],
        payer: '',
        assignments: {},
      },
  );
  const latest = useRef(edits);
  const mounted = useRef(true);
  const [saveFailed, setSaveFailed] = useState(false);
  // A receipt can have a second details screen while the first still posts its
  // transaction, so what is known of its submission is shared by its draft. A sample
  // receipt has no draft, and its submission is this screen's alone.
  const ownSubmission = useId();
  const submissionId = draft?.id ?? ownSubmission;
  const submission = useSyncExternalStore(subscribeToSubmissions, () => submissionOf(submissionId));
  const isSyncing = submission === 'sending';
  const submitted = submission === 'sent';
  // Only the screen posting the transaction holds its place in the history until it is
  // answered. Another screen of the receipt holds no request, and can be left meanwhile.
  // Once it is answered, the screen leaves if the receipt's details are above it then.
  const [posting, setPosting] = useState(false);
  useLeaveWhenReopened(draft?.id, posting);
  const [groups, setGroups] = useState<SettleUpGroup[]>(edits.group ? [edits.group] : []);
  const [isLoadingGroups, setIsLoadingGroups] = useState(false);
  const [groupsError, setGroupsError] = useState<string | null>(null);
  const [isLoadingUsers, setIsLoadingUsers] = useState(false);
  const [rosterVerified, setRosterVerified] = useState(false);
  const [groupsFetchAttempts, setGroupsFetchAttempts] = useState(0);
  const [recalculating, setRecalculating] = useState(false);
  const [recalculationError, setRecalculationError] = useState<string | null>(null);
  const requests = useRef({ groups: 0, members: 0, allocation: 0 });
  const [sheet, setSheet] = useState<Sheet | null>(null);
  const closeSheet = () => setSheet(null);
  // A notification tap can open another receipt over this one at any moment, and this
  // screen stays underneath. React Native keeps a modal up while its screen is only
  // covered, so a sheet left open here would show over that other receipt. Whatever
  // sheet is open closes when this screen stops being the one on top.
  useFocusEffect(useCallback(() => () => setSheet(null), []));
  const [assignProgress] = useState(() => new Animated.Value(0));

  const changeEdits = useCallback(
    (patch: Partial<ReceiptEdits>) => {
      // A receipt on its way to Settle Up, or there already, is no longer edited.
      if (!mounted.current || submissionOf(submissionId)) return false;
      const next = { ...latest.current, ...patch };
      latest.current = next;
      setEdits(next);
      if (draft) {
        try {
          // Persist in the event that changed the draft, before navigation or suspension.
          saveDraft({ ...draft, receipt, edits: next });
          setSaveFailed(false);
        } catch {
          setSaveFailed(true);
          return false;
        }
      }
      return true;
    },
    [draft, receipt, submissionId],
  );

  const {
    costs: costInputs,
    assignments: userSelections,
    members: groupUsers,
    payer: paidByUserId,
  } = edits;
  const selectedGroupId = edits.group?.id ?? '';
  // The receipt with the latest recalculation of corrected deductions applied.
  const current = useMemo(
    () => (edits.allocation ? applyAllocation(receipt, edits.allocation) : receipt),
    [receipt, edits.allocation],
  );
  const adjustments = edits.adjustments ?? current.adjustments ?? [];
  // Deductions were corrected but not recalculated yet, so the costs are stale.
  const pending = edits.adjustments !== undefined && edits.allocation === undefined;
  // Until a person settles the deductions there are no costs to split.
  const reviewing = pending || needsReview(current);
  const editableItems = useMemo(
    () =>
      [...current.receipt_items]
        .sort((a, b) => a.item_order - b.item_order)
        .map((item) =>
          costInputs[item.item_order] === undefined
            ? item
            : { ...item, cost: parseReceiptAmount(costInputs[item.item_order]) },
        ),
    [current.receipt_items, costInputs],
  );
  const scrollRef = useRef<ComponentRef<typeof ScrollView>>(null);
  const reminderTarget = useRef<ComponentRef<typeof View>>(null);
  const handledReminder = useRef('');
  const firstUnassigned = reminder
    ? editableItems.find((item) => !userSelections[item.item_order])?.item_order
    : undefined;
  const scrollToReminder = useCallback(() => {
    if (!reminder || handledReminder.current === reminder) return;
    const target = reminderTarget.current;
    const content = scrollRef.current?.getInnerViewRef();
    if (!target || !content) return;
    target.measureLayout(content, (_, y) => {
      if (reminderTarget.current !== target || handledReminder.current === reminder) return;
      handledReminder.current = reminder;
      scrollRef.current?.scrollTo({ y: Math.max(0, y - insets.top - 12), animated: false });
    });
  }, [reminder, insets.top]);
  useEffect(scrollToReminder, [scrollToReminder]);
  const editableTaxPercentage = parseReceiptAmount(edits.tax);
  const shopInfo = { ...receipt, receipt_date: new Date(edits.date) };

  const fetchGroupUsers = useCallback(
    async (groupId: string) => {
      if (!apiBaseUrl) return;
      const request = ++requests.current.members;
      setIsLoadingUsers(true);
      setRosterVerified(false);
      try {
        const answer = await retryApiCall(() =>
          apiRequest(
            `${apiBaseUrl}/api/v1/settle-up/users/?group_id=${encodeURIComponent(groupId)}`,
            { headers: apiHeaders() },
            listTimeout,
          ),
        );
        if (!answer.ok) throw new Error(`HTTP ${answer.status}`);
        const { items: members } = usersSchema.parse(answer.body);
        if (request !== requests.current.members || latest.current.group?.id !== groupId) return;
        const ids = new Set(members.map((user) => user.id));
        const assignments = Object.fromEntries(
          Object.entries(latest.current.assignments).filter(([, assignment]) =>
            typeof assignment === 'string'
              ? assignment === 'shared' || ids.has(assignment)
              : assignment.portions.every((part) => ids.has(part.memberId)),
          ),
        );
        changeEdits({
          members,
          assignments,
          payer: ids.has(latest.current.payer) ? latest.current.payer : '',
        });
        setRosterVerified(true);
      } catch {
        if (request === requests.current.members) setGroupsError('Couldn’t refresh group members.');
      } finally {
        if (request === requests.current.members) setIsLoadingUsers(false);
      }
    },
    [apiBaseUrl, changeEdits],
  );

  const fetchSettleUpGroups = useCallback(
    async (isAutoRetry = false) => {
      if (!apiBaseUrl) return;
      const request = ++requests.current.groups;
      setIsLoadingGroups(true);
      setGroupsError(null);
      setGroupsFetchAttempts((p) => (isAutoRetry ? p + 1 : 1));
      try {
        const answer = await retryApiCall(() =>
          apiRequest(
            `${apiBaseUrl}/api/v1/settle-up/groups/`,
            { headers: apiHeaders() },
            listTimeout,
          ),
        );
        if (!answer.ok) throw new Error(`HTTP ${answer.status}`);
        const { items } = groupsSchema.parse(answer.body);
        if (request !== requests.current.groups) return;
        setGroups(items);
        setGroupsFetchAttempts(0);
        const saved = latest.current.group;
        // A new receipt starts in a group that keeps its currency, when one does.
        const group = saved
          ? (items.find((g) => g.id === saved.id) ?? saved)
          : (items.find((g) => receipt.currency && g.currency === receipt.currency) ?? items[0]);
        if (group) {
          changeEdits({ group });
          void fetchGroupUsers(group.id);
        }
      } catch {
        if (request === requests.current.groups) setGroupsError('Couldn’t load groups.');
      } finally {
        if (request === requests.current.groups) setIsLoadingGroups(false);
      }
    },
    [apiBaseUrl, changeEdits, fetchGroupUsers, receipt.currency],
  );

  useEffect(() => {
    const pending = requests.current;
    mounted.current = true;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void fetchSettleUpGroups();
    return () => {
      mounted.current = false;
      pending.groups++;
      pending.members++;
    };
  }, [fetchSettleUpGroups]);

  // Animate the assignment progress bar whenever selections change.
  useEffect(() => {
    const total = editableItems.length;
    const ratio = total > 0 ? Object.keys(userSelections).length / total : 0;
    Animated.timing(assignProgress, {
      toValue: ratio,
      duration: 360,
      easing: Easing.out((t) => Easing.cubic(t)),
      useNativeDriver: false,
    }).start();
  }, [userSelections, editableItems.length, assignProgress]);

  useEffect(() => {
    const MAX_AUTO_RETRIES = 2;
    if (groupsError && groupsFetchAttempts > 0 && groupsFetchAttempts <= MAX_AUTO_RETRIES) {
      const retryDelay = Math.min(1000 * Math.pow(2, groupsFetchAttempts - 1), 5000);
      const t = setTimeout(() => {
        void fetchSettleUpGroups(true);
      }, retryDelay);
      return () => clearTimeout(t);
    }
  }, [groupsError, groupsFetchAttempts, fetchSettleUpGroups]);

  // Index-based color map — guarantees each user in the current group gets a
  // distinct fill (up to palette size). Declared before the early return below
  // so hook order stays stable across renders.
  const userColorMap = useMemo(() => buildUserColorMap(groupUsers), [groupUsers]);

  const updateItemCost = (itemOrder: number, cost: string) =>
    changeEdits({ costs: { ...latest.current.costs, [itemOrder]: cost } });
  const getTotal = () => current.total_amount;
  const updateTaxPercentage = (value: string) => changeEdits({ tax: value });
  const editDate = () => {
    if (Platform.OS !== 'android') {
      setSheet({ kind: 'date', value: shopInfo.receipt_date });
      return;
    }

    DateTimePickerAndroid.open({
      mode: 'date',
      value: shopInfo.receipt_date,
      maximumDate: new Date(),
      onValueChange: (_, day) => {
        DateTimePickerAndroid.open({
          mode: 'time',
          value: day,
          onValueChange: (_, date) => {
            if (date.getTime() > Date.now()) {
              Alert.alert('Choose a past time', 'The receipt time cannot be in the future.');
              return;
            }
            changeEdits({ date: date.toISOString() });
          },
        });
      },
    });
  };
  const formatDate = (d: Date) =>
    d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  const formatTime = (d: Date) =>
    d.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: true });

  const recalculate = async (next: ReceiptAdjustment[]) => {
    if (!apiBaseUrl || next.some(({ status }) => status === 'unresolved')) return;
    const request = ++requests.current.allocation;
    setRecalculating(true);
    setRecalculationError(null);
    const result = await recalculateReceipt(apiBaseUrl, receipt, next);
    if (!mounted.current || request !== requests.current.allocation) return;
    setRecalculating(false);
    if ('error' in result) {
      setRecalculationError(result.error);
      return;
    }
    changeEdits({
      adjustments: result.allocation.adjustments,
      allocation: result.allocation,
      costs: {},
    });
  };
  const saveAdjustments = (next: ReceiptAdjustment[]) => {
    closeSheet();
    // Typed costs belonged to the old split; the recalculation replaces them.
    if (changeEdits({ adjustments: next, allocation: undefined, costs: {} })) {
      void recalculate(next);
    }
  };

  const assignItem = (itemOrder: number, assignment: ItemAssignment) => {
    changeEdits({ assignments: { ...latest.current.assignments, [itemOrder]: assignment } });
  };
  const getSelectedGroupName = () => edits.group?.name || 'Select group';

  const showGroupPicker = () => {
    if (groups.length > 0) setSheet({ kind: 'groups' });
  };
  const handleGroupSelection = (g: SettleUpGroup) => {
    closeSheet();
    if (g.id !== selectedGroupId) {
      setGroupsError(null);
      changeEdits({ group: g, members: [], payer: '', assignments: {} });
      void fetchGroupUsers(g.id);
    }
  };

  const syncTransaction = async () => {
    if (!apiBaseUrl || submissionOf(submissionId) || !rosterVerified) return;
    if (!selectedGroupId) return Alert.alert('Pick a group', 'Please select a settle-up group.');
    if (!paidByUserId) return Alert.alert('Who paid?', 'Please select who paid for this receipt.');
    const unassigned = editableItems.filter((item) => !userSelections[item.item_order]);
    if (unassigned.length > 0)
      return Alert.alert('Assign every item', 'Tap a person on each item, or mark it shared.');

    if (editableItems.length === 0) return Alert.alert('Nothing to split');
    if (!balance)
      return Alert.alert(
        'Check the receipt amounts',
        'The items and tax must add up to the scanned total.',
      );

    // A tap can open another receipt over this one while the transaction is being posted,
    // and the answer's alert then comes up over that receipt, so it names this one.
    const shop = shopInfo.en_shop_name || shopInfo.jp_shop_name;
    const named = shop ? `${shop} receipt` : `receipt of ${formatDate(shopInfo.receipt_date)}`;

    if (!startSubmission(submissionId)) return;
    setPosting(true);
    try {
      const payload = {
        purpose: shopInfo.en_shop_name || shopInfo.jp_shop_name || 'Receipt',
        paying_member_id: paidByUserId,
        tax_percentage: editableTaxPercentage,
        total_amount: getTotal(),
        ...splitReceipt(editableItems, userSelections, currency),
        group_id: selectedGroupId,
        receipt_date: shopInfo.receipt_date,
        receipt_image_url: shopInfo.receipt_image_url,
      };

      // The create endpoint has no idempotency key. A lost response may still have
      // created the transaction, so only send once per explicit submission. One that
      // gets no answer in time is as unconfirmed as one whose answer was lost.
      const answer = await apiRequest(
        `${apiBaseUrl}/api/v1/settle-up/transactions/`,
        {
          method: 'POST',
          headers: apiHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify(payload),
        },
        transactionTimeout,
      );
      if (answer.status >= 500 || answer.status === 408) throw new Error('Unconfirmed submission');
      if (!answer.ok) {
        releaseSubmission(submissionId);
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error).catch(() => {});
        Alert.alert('Sync failed', `Settle Up rejected your ${named}. Please try again.`);
        return;
      }
      confirmSubmission(submissionId);
      let message = `Your ${named} was sent to Settle Up.`;
      if (draft) {
        try {
          removeDraft(draft.id);
        } catch {
          message += ' Couldn’t remove the local draft. Discard it from the inbox.';
        }
        if (draft.scan) void dismissScanNotifications([draft.scan.id]);
      }
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
      // A tap can open another receipt over this one while the transaction is being posted
      // or the alert is up, and `router.back()` would then close that receipt, not this one.
      Alert.alert('Synced', message, [{ text: 'OK', onPress: leaveHistory }]);
    } catch {
      releaseSubmission(submissionId);
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error).catch(() => {});
      Alert.alert(
        'Couldn’t confirm sync',
        `Check your Settle Up group before sending your ${named} again. It may already have been posted.`,
      );
    } finally {
      setPosting(false);
    }
  };

  // -------- derived --------
  const { subtotal, taxAmount } = receiptTotals(editableItems, editableTaxPercentage);
  const amountsValid = Number.isFinite(subtotal) && Number.isFinite(editableTaxPercentage);
  const total = getTotal();
  const balance = reconcileReceipt(editableItems, editableTaxPercentage, total);
  const taxIncluded = balance?.taxAmount === 0 && editableTaxPercentage > 0;
  const receiptPhoto = photoUri || shopInfo.receipt_image_url;
  const currency = edits.group?.currency ?? null;
  // What the prices already hold, shown instead of the 0 that is added on top.
  const taxInside = taxIncluded ? includedTax(current, editableTaxPercentage, currency) : null;
  // Settle Up records the group's currency and nothing converts, so say when they differ.
  const otherCurrency =
    receipt.currency && currency && receipt.currency !== currency ? receipt.currency : null;
  const shopName = shopInfo.en_shop_name || shopInfo.jp_shop_name;
  const shopOriginal = shopInfo.en_shop_name
    ? secondaryName(shopInfo.en_shop_name, shopInfo.jp_shop_name)
    : undefined;
  const priceSymbol = currencySymbol(currency);
  // The receipt's own decimals, from backends that report them.
  const places = receipt.decimal_places ?? moneyDigits(currency);
  const splitItem =
    sheet?.kind === 'split'
      ? editableItems.find((item) => item.item_order === sheet.itemOrder)
      : undefined;
  const editingAdjustment = sheet?.kind === 'adjustment' ? sheet.index : null;
  const pendingDate = sheet?.kind === 'date' ? sheet.value : null;
  const splitAssignment = splitItem ? userSelections[splitItem.item_order] : undefined;
  const assignedCount = Object.keys(userSelections).length;
  const allAssigned = editableItems.length > 0 && assignedCount === editableItems.length;
  const canPreview =
    allAssigned &&
    !!balance &&
    !reviewing &&
    !recalculating &&
    !!selectedGroupId &&
    groupUsers.length > 0;
  // The preview shows a complete receipt only. An answer that arrives under an open
  // preview can leave the receipt incomplete (a refreshed roster drops a member, and
  // with them an assignment), and the preview then closes for good: hidden but still the
  // open sheet, it would come back by itself with the change that completes the receipt.
  if (sheet?.kind === 'shares' && !canPreview) setSheet(null);
  const readyToSync = canPreview && !!paidByUserId && rosterVerified && !submitted;

  // -------- render --------
  return (
    <KeyboardAvoidingView
      style={styles.root}
      behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      keyboardVerticalOffset={0}
    >
      <ScrollView
        ref={scrollRef}
        onContentSizeChange={reminder ? scrollToReminder : undefined}
        style={styles.scroll}
        contentContainerStyle={[styles.scrollContent, { paddingBottom: 180 + insets.bottom }]}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        {/* Header */}
        <Entrance style={[styles.header, { paddingTop: insets.top + 8 }]}>
          <View style={styles.headerTopRow}>
            <PressableScale
              style={styles.iconBtn}
              haptic="light"
              onPress={() => router.back()}
              accessibilityLabel="Back"
            >
              <Text style={styles.iconBtnText}>←</Text>
            </PressableScale>
            <Text style={styles.headerKicker}>RECEIPT</Text>
            {draft && !submitted ? (
              <PressableScale
                style={isSyncing && styles.disabled}
                disabled={isSyncing}
                onPress={() => {
                  // Saving the draft reschedules its reminders through the inbox.
                  if (changeEdits({})) router.dismissTo('/inbox');
                }}
              >
                <Text style={styles.summaryActionText}>Save for later</Text>
              </PressableScale>
            ) : (
              <View style={styles.iconBtnSpacer} />
            )}
          </View>

          <Text style={styles.shopName} numberOfLines={2}>
            {shopName || 'Untitled shop'}
          </Text>
          {shopOriginal ? <Text style={styles.shopNameJP}>{shopOriginal}</Text> : null}

          <PressableScale
            testID="receipt-date"
            style={styles.dateRow}
            scaleTo={0.99}
            onPress={editDate}
          >
            <Text style={styles.dateText}>
              {formatDate(shopInfo.receipt_date)} · {formatTime(shopInfo.receipt_date)}
            </Text>
            <Text style={styles.dateEdit}>Edit</Text>
          </PressableScale>
        </Entrance>

        {saveFailed && (
          <RetryBox
            style={styles.saveRetry}
            message="Couldn’t save your changes."
            action="Retry"
            onPress={() => changeEdits({})}
            testID="save-retry"
          />
        )}

        {/* Group — compact single-line pill card */}
        <Entrance delay={70} style={styles.groupCard}>
          <View style={styles.groupRow}>
            <Text style={styles.eyebrow}>GROUP</Text>
            {isLoadingGroups && !edits.group ? (
              <ActivityIndicator size="small" color={theme.ink} />
            ) : (
              <PressableScale
                style={styles.groupValue}
                testID="receipt-group"
                scaleTo={0.97}
                onPress={showGroupPicker}
                disabled={groups.length === 0}
              >
                <Text
                  style={[styles.groupValueText, groups.length === 0 && styles.fieldValueTextDim]}
                  numberOfLines={1}
                >
                  {edits.group ? getSelectedGroupName() : 'No groups'}
                </Text>
                {groups.length > 0 && <Text style={styles.chev}>↓</Text>}
              </PressableScale>
            )}
          </View>
          {/* Under the row, so the group's name keeps its room and the row never moves. */}
          {!apiBaseUrl && (
            <Text style={styles.groupNotice}>This build is missing its backend URL.</Text>
          )}
          {groupsError && (
            <RetryBox
              style={styles.groupRetry}
              message={groupsError}
              action="Retry"
              onPress={() => {
                void fetchSettleUpGroups(false);
              }}
              testID="groups-retry"
            />
          )}
          {otherCurrency && edits.group && (
            <Text testID="receipt-currency-warning" style={styles.currencyWarning}>
              This receipt is in {otherCurrency}, but {edits.group.name} records {currency}. Amounts
              are not converted.
            </Text>
          )}
        </Entrance>

        {/* Paid by — inline one-tap chips */}
        <Entrance delay={130} style={styles.paidByCard}>
          <Text style={[styles.eyebrow, { marginBottom: 8 }]}>PAID BY</Text>
          {isLoadingUsers && groupUsers.length === 0 ? (
            <ActivityIndicator size="small" color={theme.ink} style={{ alignSelf: 'flex-start' }} />
          ) : groupUsers.length === 0 ? (
            <Text style={styles.mutedHint}>Select a group to see members.</Text>
          ) : (
            <View style={styles.paidByRow}>
              {groupUsers.map((u) => {
                const selected = paidByUserId === u.id;
                const c = userColorMap[u.id];
                return (
                  <PressableScale
                    key={u.id}
                    style={[styles.paidByChip, selected && { backgroundColor: c, borderColor: c }]}
                    onPress={() => changeEdits({ payer: u.id })}
                    accessibilityLabel={`Paid by ${u.name}`}
                    testID={`paid-by-${u.id}`}
                  >
                    <View style={[styles.paidByAvatar, { backgroundColor: selected ? '#fff' : c }]}>
                      <Text style={[styles.paidByAvatarText, { color: selected ? c : '#fff' }]}>
                        {initialFor(u.name)}
                      </Text>
                    </View>
                    <Text
                      style={[styles.paidByChipText, selected && styles.paidByChipTextSelected]}
                      numberOfLines={1}
                    >
                      {u.name.split(' ')[0]}
                    </Text>
                  </PressableScale>
                );
              })}
            </View>
          )}
        </Entrance>

        {/* Items */}
        <Entrance delay={190}>
          <View style={styles.itemsHeader}>
            <Text style={styles.itemsHeaderTitle}>Items</Text>
            <Text style={styles.itemsHeaderMeta}>
              {assignedCount}/{editableItems.length} assigned
            </Text>
          </View>
          <View style={styles.progressTrackWrap}>
            <View style={styles.progressTrack}>
              <Animated.View
                style={[
                  styles.progressFill,
                  {
                    width: assignProgress.interpolate({
                      inputRange: [0, 1],
                      outputRange: ['0%', '100%'],
                    }),
                    backgroundColor: allAssigned ? theme.success : theme.accent,
                  },
                ]}
              />
            </View>
          </View>
        </Entrance>

        <Entrance delay={250} style={styles.itemsCard}>
          {editableItems.map((item, index) => {
            const assigned = userSelections[item.item_order];
            const split = typeof assigned === 'object' ? assigned : undefined;
            const original = item.english_name
              ? secondaryName(item.english_name, item.japanese_name)
              : undefined;
            const splitSummary = split?.portions
              .map(({ memberId, units }) => {
                const name = groupUsers.find((user) => user.id === memberId)?.name;
                return split.mode === 'quantity' ? `${name ?? ''} ×${units}` : name;
              })
              .join(' · ');
            return (
              <View
                key={item.item_order}
                ref={item.item_order === firstUnassigned ? reminderTarget : undefined}
                collapsable={item.item_order === firstUnassigned ? false : undefined}
                testID={`receipt-item-${item.item_order}`}
                style={[styles.itemRow, index > 0 && styles.itemRowDivider]}
              >
                {/* Name + JP secondary */}
                <View style={styles.itemNameWrap}>
                  <Text style={styles.itemName} numberOfLines={1}>
                    {item.english_name || item.japanese_name}
                  </Text>
                  {original ? (
                    <Text style={styles.itemNameJP} numberOfLines={1}>
                      {original}
                    </Text>
                  ) : null}
                </View>

                {/* Qty + price */}
                <View style={styles.itemMetaRow}>
                  <View style={styles.qtyTag}>
                    <Text style={styles.qtyTagText}>×{item.quantity}</Text>
                  </View>

                  {reviewing ? (
                    // No cost until the deductions are settled: show what is printed.
                    <Text
                      style={styles.printedPrice}
                      testID={`item-printed-price-${item.item_order}`}
                    >
                      {formatMoney(printedPrice(item), currency)}
                    </Text>
                  ) : (
                    <View style={styles.priceWrap}>
                      {priceSymbol && <Text style={styles.priceSymbol}>{priceSymbol}</Text>}
                      <TextInput
                        style={styles.priceInput}
                        testID={`item-cost-${item.item_order}`}
                        accessibilityLabel={`Cost of ${item.english_name || item.japanese_name}`}
                        value={costInputs[item.item_order] ?? amountInput(item.cost, places)}
                        onChangeText={(t) => updateItemCost(item.item_order, t)}
                        keyboardType="decimal-pad"
                        selectTextOnFocus
                        placeholder="0"
                        placeholderTextColor={theme.inkFaint}
                      />
                    </View>
                  )}
                </View>
                {item.discount > 0 && !reviewing && (
                  <Text style={styles.itemSavings}>
                    {formatMoney(item.cost, currency)} paid · {formatMoney(item.discount, currency)}{' '}
                    saved
                  </Text>
                )}

                {/* Assignment chips */}
                {groupUsers.length > 0 && (
                  <View style={styles.assignRow}>
                    {groupUsers.map((u) => {
                      const selected = assigned === u.id;
                      const c = userColorMap[u.id];
                      return (
                        <PressableScale
                          key={u.id}
                          scaleTo={0.92}
                          style={[
                            styles.assignChip,
                            selected && { backgroundColor: c, borderColor: c },
                          ]}
                          onPress={() => assignItem(item.item_order, u.id)}
                          accessibilityLabel={`Assign to ${u.name}`}
                          testID={`item-${item.item_order}-assign-${u.id}`}
                        >
                          <View
                            style={[
                              styles.assignDot,
                              { backgroundColor: c },
                              selected && { backgroundColor: '#fff' },
                            ]}
                          />
                          <Text
                            style={[
                              styles.assignChipText,
                              selected && styles.assignChipTextSelected,
                            ]}
                          >
                            {u.name.split(' ')[0]}
                          </Text>
                        </PressableScale>
                      );
                    })}
                    <PressableScale
                      scaleTo={0.92}
                      style={[
                        styles.assignChip,
                        styles.sharedChip,
                        assigned === 'shared' && styles.sharedChipSelected,
                      ]}
                      onPress={() => assignItem(item.item_order, 'shared')}
                      accessibilityLabel="Mark item as shared"
                      testID={`item-${item.item_order}-shared`}
                    >
                      <View style={styles.sharedGlyph}>
                        <View
                          style={[styles.sharedDot, assigned === 'shared' && styles.sharedDotOn]}
                        />
                        <View
                          style={[styles.sharedDot, assigned === 'shared' && styles.sharedDotOn]}
                        />
                        <View
                          style={[styles.sharedDot, assigned === 'shared' && styles.sharedDotOn]}
                        />
                      </View>
                      <Text
                        style={[
                          styles.assignChipText,
                          assigned === 'shared' && styles.sharedChipTextSelected,
                        ]}
                      >
                        Shared
                      </Text>
                    </PressableScale>
                    {groupUsers.length > 1 && (
                      <PressableScale
                        style={[styles.assignChip, split && styles.sharedChipSelected]}
                        onPress={() => setSheet({ kind: 'split', itemOrder: item.item_order })}
                        testID={`item-${item.item_order}-split`}
                        accessibilityLabel={`Split ${item.english_name || item.japanese_name}`}
                      >
                        <Text
                          style={[styles.assignChipText, split && styles.sharedChipTextSelected]}
                        >
                          Split…
                        </Text>
                      </PressableScale>
                    )}
                  </View>
                )}
                {splitSummary && <Text style={styles.splitSummary}>{splitSummary}</Text>}
              </View>
            );
          })}
        </Entrance>

        {/* Discounts and points, from backends that reconcile receipts */}
        {current.reconciliation !== undefined && (
          <Entrance delay={290}>
            <ReceiptAdjustments
              adjustments={adjustments}
              items={editableItems}
              currency={currency}
              reconciliation={current.reconciliation}
              pending={pending}
              recalculating={recalculating}
              error={
                recalculationError ??
                (pending && !recalculating && !adjustments.some((a) => a.status === 'unresolved')
                  ? 'Not recalculated yet.'
                  : null)
              }
              onEdit={(index) => setSheet({ kind: 'adjustment', index })}
              onAdd={() => setSheet({ kind: 'adjustment', index: 'new' })}
              onRetry={() => {
                void recalculate(adjustments);
              }}
            />
          </Entrance>
        )}

        {/* Summary */}
        <Entrance delay={320} style={styles.summaryCard}>
          <View
            testID="receipt-review-summary"
            ref={reminder && firstUnassigned === undefined ? reminderTarget : undefined}
            collapsable={reminder && firstUnassigned === undefined ? false : undefined}
            style={styles.summaryLine}
          >
            <Text style={styles.summaryLabel}>Subtotal</Text>
            <Text style={styles.summaryValue}>
              {reviewing ? '—' : formatMoney(balance?.subtotal ?? subtotal, currency)}
            </Text>
          </View>
          <View style={styles.summaryLine}>
            <Text style={styles.summaryLabel}>{taxIncluded ? 'Tax included' : 'Tax'}</Text>
            <View style={styles.taxRight}>
              <View style={styles.taxInputWrap}>
                <TextInput
                  style={styles.taxInput}
                  testID="receipt-tax"
                  accessibilityLabel="Tax percentage"
                  value={edits.tax}
                  onChangeText={updateTaxPercentage}
                  keyboardType="decimal-pad"
                  selectTextOnFocus
                  placeholder="0"
                  placeholderTextColor={theme.inkFaint}
                />
                <Text style={styles.taxInputSuffix}>%</Text>
              </View>
              <Text
                testID="receipt-tax-amount"
                style={[styles.taxAmount, taxIncluded && styles.taxAmountIncluded]}
              >
                {reviewing
                  ? '—'
                  : taxIncluded
                    ? taxInside === null
                      ? ''
                      : `incl. ${formatMoney(taxInside, currency)}`
                    : formatMoney(balance?.taxAmount ?? taxAmount, currency)}
              </Text>
            </View>
          </View>
          <View style={[styles.summaryLine, styles.summaryTotalLine]}>
            <Text style={styles.summaryTotalLabel}>Total</Text>
            <Text testID="receipt-total" style={styles.summaryTotal}>
              {formatMoney(total, currency)}
            </Text>
          </View>
          {editableItems.length > 0 && !balance && !reviewing && (
            <Text style={styles.balanceWarning}>
              {amountsValid
                ? 'The items and tax must match the scanned total.'
                : 'Enter amounts as numbers without grouping separators.'}
            </Text>
          )}
          <View style={styles.summaryActions}>
            {receiptPhoto ? (
              <PressableScale
                style={styles.summaryAction}
                onPress={() => setSheet({ kind: 'photo' })}
              >
                <Text style={styles.summaryActionText}>View receipt</Text>
              </PressableScale>
            ) : null}
            <PressableScale
              style={[styles.summaryAction, !canPreview && styles.disabled]}
              disabled={!canPreview}
              onPress={() => setSheet({ kind: 'shares' })}
              testID="show-my-share"
            >
              <Text style={styles.summaryActionText}>Show me my share</Text>
            </PressableScale>
          </View>
        </Entrance>
      </ScrollView>
      {/* The header is white under the status bar; keep scrolled content out of it. */}
      <View pointerEvents="none" style={[styles.statusBarBackdrop, { height: insets.top }]} />

      {/* Sticky sync footer */}
      <Entrance
        delay={380}
        distance={20}
        style={[styles.footer, { paddingBottom: Math.max(insets.bottom, 16) + 8 }]}
      >
        {draft &&
          Platform.OS === 'ios' &&
          Constants.expoConfig?.extra?.verifyReceiptReminders === true && (
            <VerifyReminderDelivery draftId={draft.id} />
          )}
        <Text style={styles.footerHint}>
          {submitted
            ? 'Synced to Settle Up.'
            : isSyncing
              ? 'Sending to Settle Up…'
              : readyToSync
                ? 'Ready to sync.'
                : reviewing || recalculating
                  ? 'Review the discounts and points.'
                  : !balance && editableItems.length > 0
                    ? 'Check the receipt amounts.'
                    : !selectedGroupId
                      ? 'Pick a group to continue.'
                      : !rosterVerified && allAssigned && paidByUserId
                        ? 'Refresh group members to sync.'
                        : !paidByUserId
                          ? 'Select who paid.'
                          : `${editableItems.length - assignedCount} item${editableItems.length - assignedCount === 1 ? '' : 's'} left to assign.`}
        </Text>
        <PressableScale
          scaleTo={0.98}
          haptic={readyToSync && !isSyncing ? 'medium' : 'none'}
          style={[styles.syncBtn, (!readyToSync || isSyncing) && styles.syncBtnDisabled]}
          onPress={() => {
            void syncTransaction();
          }}
          testID="sync-transaction"
          disabled={!readyToSync || isSyncing}
        >
          {isSyncing ? (
            <View style={styles.syncingInner}>
              <ActivityIndicator size="small" color="#fff" />
              <Text style={styles.syncBtnText}>Syncing…</Text>
            </View>
          ) : (
            <Text style={styles.syncBtnText}>
              Sync to Settle Up · {formatMoney(total, currency)}
            </Text>
          )}
        </PressableScale>
      </Entrance>

      {editingAdjustment !== null && (
        <ReceiptAdjustmentEditor
          key={String(editingAdjustment)}
          adjustment={editingAdjustment === 'new' ? null : adjustments[editingAdjustment]}
          items={editableItems}
          currency={currency}
          decimalPlaces={receipt.decimal_places ?? 0}
          onCancel={closeSheet}
          onSave={(adjustment) =>
            saveAdjustments(
              editingAdjustment === 'new'
                ? [...adjustments, adjustment]
                : adjustments.map((entry, index) =>
                    index === editingAdjustment ? adjustment : entry,
                  ),
            )
          }
          onDelete={
            editingAdjustment === 'new'
              ? undefined
              : () => saveAdjustments(adjustments.filter((_, index) => index !== editingAdjustment))
          }
        />
      )}

      {splitItem && (
        <ItemSplitEditor
          key={splitItem.item_order}
          item={splitItem}
          users={groupUsers}
          currency={currency}
          initial={typeof splitAssignment === 'object' ? splitAssignment : undefined}
          onCancel={closeSheet}
          onSave={(split) => {
            assignItem(splitItem.item_order, split);
            closeSheet();
          }}
        />
      )}

      {sheet?.kind === 'shares' && canPreview && balance && (
        <ReceiptSharePreview
          shares={previewReceipt(editableItems, userSelections, groupUsers, currency, balance)}
          total={total}
          currency={currency}
          title={shopInfo.en_shop_name || shopInfo.jp_shop_name || 'Receipt'}
          taxIncluded={taxIncluded}
          onClose={closeSheet}
        />
      )}

      {sheet?.kind === 'photo' && (
        <Modal transparent animationType="fade" onRequestClose={closeSheet}>
          <View style={styles.modalOverlay}>
            <View style={[styles.modalCard, styles.photoCard]}>
              <View style={styles.modalHeader}>
                <Text style={styles.modalTitle}>Receipt photo</Text>
                <PressableScale
                  style={styles.modalClose}
                  onPress={closeSheet}
                  accessibilityLabel="Close receipt photo"
                >
                  <Text style={styles.modalCloseText}>✕</Text>
                </PressableScale>
              </View>
              <Image
                accessibilityLabel="Original receipt photo"
                source={{ uri: receiptPhoto }}
                style={styles.receiptPhoto}
                resizeMode="contain"
              />
            </View>
          </View>
        </Modal>
      )}

      {/* Group picker modal */}
      <Modal
        visible={sheet?.kind === 'groups'}
        transparent
        animationType="fade"
        onRequestClose={closeSheet}
      >
        <TouchableOpacity
          style={styles.modalOverlay}
          accessible={false}
          activeOpacity={1}
          onPress={closeSheet}
        >
          <View style={styles.modalCard}>
            <View style={styles.modalHeader}>
              <Text style={styles.modalTitle}>Select group</Text>
              <PressableScale onPress={closeSheet} haptic="light" style={styles.modalClose}>
                <Text style={styles.modalCloseText}>✕</Text>
              </PressableScale>
            </View>
            <FlatList
              data={groups}
              keyExtractor={(i) => i.id}
              ItemSeparatorComponent={() => <View style={styles.hairline} />}
              renderItem={({ item }) => (
                <PressableScale
                  scaleTo={0.98}
                  style={[
                    styles.groupOption,
                    selectedGroupId === item.id && styles.groupOptionSelected,
                  ]}
                  onPress={() => handleGroupSelection(item)}
                  testID={`group-${item.id}`}
                >
                  <Text
                    style={[
                      styles.groupOptionText,
                      selectedGroupId === item.id && styles.groupOptionTextSelected,
                    ]}
                  >
                    {item.name}
                  </Text>
                  {selectedGroupId === item.id && <Text style={styles.checkmark}>✓</Text>}
                </PressableScale>
              )}
            />
          </View>
        </TouchableOpacity>
      </Modal>

      {/* Date picker modal */}
      {pendingDate && (
        <Modal transparent animationType="slide" onRequestClose={closeSheet}>
          <View style={styles.modalOverlay}>
            <View style={styles.datePickerModal}>
              <View style={styles.datePickerHeader}>
                <PressableScale
                  onPress={closeSheet}
                  haptic="light"
                  style={styles.datePickerHeaderBtn}
                >
                  <Text style={styles.datePickerHeaderText}>Cancel</Text>
                </PressableScale>
                <Text style={styles.datePickerTitle}>Receipt date</Text>
                <PressableScale
                  onPress={() => {
                    changeEdits({ date: pendingDate.toISOString() });
                    closeSheet();
                  }}
                  haptic="light"
                  style={styles.datePickerHeaderBtn}
                >
                  <Text style={[styles.datePickerHeaderText, styles.datePickerDone]}>Done</Text>
                </PressableScale>
              </View>
              <View style={styles.datePickerBody}>
                <DateTimePicker
                  testID="receipt-date-spinner"
                  value={pendingDate}
                  mode="datetime"
                  display="spinner"
                  onValueChange={(_, date) => setSheet({ kind: 'date', value: date })}
                  maximumDate={new Date()}
                  textColor={theme.ink}
                  accentColor={theme.accent}
                  themeVariant="light"
                  style={{ backgroundColor: theme.surface }}
                />
              </View>
            </View>
          </View>
        </Modal>
      )}
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: theme.bg },
  statusBarBackdrop: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    backgroundColor: theme.surface,
  },
  scroll: { flex: 1 },
  scrollContent: { flexGrow: 1 },

  errorContainer: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: theme.bg,
    padding: 24,
  },
  errorText: { fontSize: 16, color: theme.inkMuted, marginBottom: 16 },
  primaryBtn: {
    paddingHorizontal: 20,
    paddingVertical: 12,
    borderRadius: 999,
    backgroundColor: theme.ink,
  },
  primaryBtnText: { color: '#fff', fontSize: 15, fontWeight: '600' },

  // Header
  header: {
    backgroundColor: theme.surface,
    paddingHorizontal: 20,
    paddingBottom: 20,
    borderBottomWidth: 1,
    borderBottomColor: theme.border,
  },
  headerTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 20,
  },
  iconBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: theme.surfaceAlt,
    borderWidth: 1,
    borderColor: theme.border,
  },
  iconBtnText: { fontSize: 18, fontWeight: '500', color: theme.ink, marginTop: -2 },
  iconBtnSpacer: { width: 36, height: 36 },
  headerKicker: {
    fontSize: 11,
    letterSpacing: 2,
    fontWeight: '600',
    color: theme.inkFaint,
  },
  shopName: { ...type.display, color: theme.ink },
  shopNameJP: { fontSize: 14, color: theme.inkMuted, marginTop: 2 },
  dateRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: 14,
    paddingTop: 14,
    borderTopWidth: 1,
    borderTopColor: theme.border,
  },
  dateText: { fontSize: 14, color: theme.ink, fontWeight: '500' },
  dateEdit: { fontSize: 13, color: theme.accent, fontWeight: '600' },

  // Group + Paid-by cards
  eyebrow: {
    fontSize: 10,
    fontWeight: '600',
    color: theme.inkFaint,
    letterSpacing: 0.6,
  },
  groupCard: {
    backgroundColor: theme.surface,
    marginTop: 16,
    marginHorizontal: 16,
    borderRadius: theme.radius,
    borderWidth: 1,
    borderColor: theme.border,
    paddingHorizontal: 14,
    paddingVertical: 12,
    ...shadow.sm,
  },
  // The row's own height makes the card 48 tall, so a message under it adds to the card and
  // leaves the row where it is.
  groupRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    minHeight: 22,
  },
  // A name longer than the row ends in an ellipsis; the picker shows it whole.
  groupValue: { flexDirection: 'row', alignItems: 'center', gap: 4, flexShrink: 1, marginLeft: 12 },
  groupValueText: {
    flexShrink: 1,
    fontSize: 14,
    color: theme.ink,
    fontWeight: '600',
    letterSpacing: -0.2,
  },
  fieldValueTextDim: { color: theme.inkFaint, fontWeight: '400' },
  chev: { fontSize: 12, color: theme.inkFaint, marginLeft: 2 },
  mutedHint: { fontSize: 13, color: theme.inkFaint, marginTop: 4 },
  currencyWarning: { ...type.label, color: theme.warnText, marginTop: 8 },
  groupNotice: { fontSize: 12, color: theme.danger, fontWeight: '600', marginTop: 8 },
  groupRetry: { marginTop: 8 },
  saveRetry: { marginTop: 16, marginHorizontal: 16 },

  paidByCard: {
    backgroundColor: theme.surface,
    marginTop: 8,
    marginHorizontal: 16,
    borderRadius: theme.radius,
    borderWidth: 1,
    borderColor: theme.border,
    paddingHorizontal: 14,
    paddingTop: 10,
    paddingBottom: 12,
    ...shadow.sm,
  },
  paidByRow: { flexDirection: 'row', gap: 6 },
  paidByChip: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    height: 40,
    borderRadius: 10,
    backgroundColor: theme.surfaceAlt,
    borderWidth: 1,
    borderColor: theme.border,
    paddingHorizontal: 8,
  },
  paidByAvatar: {
    width: 20,
    height: 20,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  paidByAvatarText: { fontSize: 10, fontWeight: '700' },
  paidByChipText: {
    fontSize: 13,
    fontWeight: '600',
    color: theme.ink,
    letterSpacing: -0.1,
    flexShrink: 1,
  },
  paidByChipTextSelected: { color: '#fff' },

  hairline: { height: 1, backgroundColor: theme.border },

  // Items
  itemsHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: 28,
    marginBottom: 8,
    paddingHorizontal: 20,
  },
  itemsHeaderTitle: {
    fontSize: 13,
    color: theme.inkMuted,
    fontWeight: '600',
    letterSpacing: 0.3,
    textTransform: 'uppercase',
  },
  itemsHeaderMeta: {
    fontSize: 12,
    color: theme.inkFaint,
    fontWeight: '500',
    fontVariant: ['tabular-nums'],
  },

  progressTrackWrap: { paddingHorizontal: 20, marginBottom: 12 },
  progressTrack: {
    height: 3,
    borderRadius: 999,
    backgroundColor: theme.border,
    overflow: 'hidden',
  },
  progressFill: {
    height: '100%',
    borderRadius: 999,
    backgroundColor: theme.accent,
  },

  itemsCard: {
    backgroundColor: theme.surface,
    marginHorizontal: 16,
    borderRadius: theme.radius,
    borderWidth: 1,
    borderColor: theme.border,
    overflow: 'hidden',
    ...shadow.sm,
  },
  itemRow: { paddingVertical: 14, paddingHorizontal: 16 },
  itemRowDivider: { borderTopWidth: 1, borderTopColor: theme.border },
  itemNameWrap: { marginBottom: 10 },
  itemName: { fontSize: 16, color: theme.ink, fontWeight: '600', letterSpacing: -0.2 },
  itemNameJP: { fontSize: 12, color: theme.inkMuted, marginTop: 2 },

  itemMetaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  qtyTag: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
    backgroundColor: theme.surfaceAlt,
    borderWidth: 1,
    borderColor: theme.border,
  },
  qtyTagText: {
    fontSize: 13,
    color: theme.inkMuted,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
  },

  priceWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 10,
    backgroundColor: theme.surfaceAlt,
    borderRadius: theme.radiusSm,
    borderWidth: 1,
    borderColor: theme.border,
    minWidth: 132,
  },
  priceSymbol: { fontSize: 14, color: theme.inkMuted, fontWeight: '500', marginRight: 2 },
  printedPrice: {
    ...type.numeral,
    minWidth: 132,
    minHeight: 44,
    lineHeight: 44,
    fontSize: 15,
    color: theme.inkMuted,
    fontWeight: '600',
    textAlign: 'right',
    paddingHorizontal: 10,
  },
  priceInput: {
    flex: 1,
    minHeight: 44,
    fontSize: 15,
    color: theme.ink,
    fontWeight: '600',
    textAlign: 'right',
    padding: 0,
  },

  itemSavings: {
    ...type.label,
    ...type.numeral,
    color: theme.inkMuted,
    textAlign: 'right',
    marginTop: 4,
  },

  assignRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 12 },
  assignChip: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 6,
    paddingHorizontal: 10,
    borderRadius: 999,
    backgroundColor: theme.surface,
    borderWidth: 1,
    borderColor: theme.border,
    gap: 6,
  },
  assignDot: { width: 8, height: 8, borderRadius: 4 },
  assignChipText: { fontSize: 12, color: theme.ink, fontWeight: '500' },
  assignChipTextSelected: { color: '#fff', fontWeight: '600' },

  splitSummary: { ...type.label, color: theme.inkMuted, marginTop: 8 },
  sharedChip: { backgroundColor: theme.surfaceAlt, borderStyle: 'dashed' },
  sharedChipSelected: { backgroundColor: theme.ink, borderColor: theme.ink, borderStyle: 'solid' },
  sharedChipTextSelected: { color: '#fff', fontWeight: '600' },
  sharedGlyph: { flexDirection: 'row', gap: 2 },
  sharedDot: { width: 4, height: 4, borderRadius: 2, backgroundColor: theme.inkFaint },
  sharedDotOn: { backgroundColor: '#fff' },

  // Summary
  summaryCard: {
    backgroundColor: theme.surface,
    marginHorizontal: 16,
    marginTop: 16,
    borderRadius: theme.radius,
    borderWidth: 1,
    borderColor: theme.border,
    paddingHorizontal: 18,
    paddingVertical: 14,
    ...shadow.sm,
  },
  summaryLine: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 8,
  },
  summaryLabel: { fontSize: 14, color: theme.inkMuted, fontWeight: '500' },
  summaryValue: {
    fontSize: 15,
    color: theme.ink,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
  },
  taxRight: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  taxInputWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: theme.surfaceAlt,
    borderRadius: theme.radiusSm,
    borderWidth: 1,
    borderColor: theme.border,
    paddingHorizontal: 8,
    minWidth: 92,
  },
  taxInput: {
    flex: 1,
    minHeight: 44,
    fontSize: 14,
    color: theme.ink,
    fontWeight: '600',
    textAlign: 'right',
    padding: 0,
  },
  taxInputSuffix: { fontSize: 13, color: theme.inkMuted, marginLeft: 2 },
  taxAmount: {
    fontSize: 15,
    color: theme.ink,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
    minWidth: 56,
    textAlign: 'right',
  },
  balanceWarning: { ...type.label, color: theme.warnText, marginTop: 8 },
  // The tax inside the prices is part of the total, not added to it.
  taxAmountIncluded: { color: theme.inkMuted, fontWeight: '500' },
  summaryActions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 12 },
  summaryAction: {
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: 12,
    borderRadius: theme.radiusSm,
    backgroundColor: theme.accentBg,
  },
  summaryActionText: { ...type.label, color: theme.accentInk },
  // How a control that is disabled looks, as in the sheets' editors.
  disabled: { opacity: 0.4 },
  photoCard: { height: '78%', maxHeight: '82%' },
  receiptPhoto: { flex: 1, width: '100%', backgroundColor: theme.surfaceAlt },
  summaryTotalLine: {
    borderTopWidth: 1,
    borderTopColor: theme.border,
    marginTop: 6,
    paddingTop: 14,
  },
  summaryTotalLabel: { fontSize: 15, color: theme.ink, fontWeight: '600' },
  summaryTotal: {
    fontSize: 22,
    color: theme.ink,
    fontWeight: '700',
    letterSpacing: -0.5,
    fontVariant: ['tabular-nums'],
  },

  // Footer
  footer: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: theme.surface,
    borderTopWidth: 1,
    borderTopColor: theme.border,
    paddingHorizontal: 16,
    paddingTop: 12,
    // upward shadow lifts the footer off the scrolling content behind it
    shadowColor: '#0B0B0F',
    shadowOffset: { width: 0, height: -8 },
    shadowOpacity: 0.06,
    shadowRadius: 16,
    elevation: 16,
  },
  footerHint: {
    textAlign: 'center',
    fontSize: 12,
    color: theme.inkMuted,
    marginBottom: 10,
    fontWeight: '500',
  },
  syncBtn: {
    backgroundColor: theme.ink,
    borderRadius: 999,
    paddingVertical: 16,
    alignItems: 'center',
    justifyContent: 'center',
  },
  syncBtnDisabled: { backgroundColor: theme.inkFaint },
  syncBtnText: { color: '#fff', fontSize: 15, fontWeight: '600', letterSpacing: -0.2 },
  syncingInner: { flexDirection: 'row', alignItems: 'center', gap: 10 },

  // Modal
  modalOverlay: {
    flex: 1,
    backgroundColor: 'rgba(11,11,15,0.5)',
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: 24,
  },
  modalCard: {
    backgroundColor: theme.surface,
    borderRadius: theme.radiusLg,
    width: '100%',
    maxWidth: 420,
    maxHeight: '70%',
    overflow: 'hidden',
    ...shadow.lg,
  },
  modalHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 20,
    paddingVertical: 16,
    borderBottomWidth: 1,
    borderBottomColor: theme.border,
  },
  modalTitle: { fontSize: 17, fontWeight: '600', color: theme.ink, letterSpacing: -0.3 },
  modalClose: {
    width: 28,
    height: 28,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: theme.surfaceAlt,
  },
  modalCloseText: { fontSize: 13, color: theme.ink, fontWeight: '500' },
  // A name too long for the row wraps beside the check, which stays in the trailing column.
  groupOption: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    paddingHorizontal: 20,
    paddingVertical: 16,
  },
  groupOptionSelected: { backgroundColor: theme.accentBg },
  groupOptionText: { flexShrink: 1, fontSize: 15, color: theme.ink, fontWeight: '500' },
  groupOptionTextSelected: { color: theme.accent, fontWeight: '600' },
  checkmark: { fontSize: 15, color: theme.accent, fontWeight: '700' },

  // date picker modal
  datePickerModal: {
    backgroundColor: theme.surface,
    borderRadius: theme.radiusLg,
    width: '100%',
    maxWidth: 420,
    overflow: 'hidden',
    ...shadow.lg,
  },
  datePickerHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 14,
    borderBottomWidth: 1,
    borderBottomColor: theme.border,
  },
  datePickerHeaderBtn: { paddingHorizontal: 4, paddingVertical: 4 },
  datePickerHeaderText: { fontSize: 15, color: theme.inkMuted, fontWeight: '500' },
  datePickerDone: { color: theme.accent, fontWeight: '600' },
  datePickerTitle: { fontSize: 15, fontWeight: '600', color: theme.ink },
  datePickerBody: { padding: 8 },
});
