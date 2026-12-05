import { act, render, screen, userEvent } from '@testing-library/react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { pendingScan } from '@/utils/scan-request';
import Constants from 'expo-constants';
import { Alert, StyleSheet, type TextStyle, type ViewStyle } from 'react-native';
import ReceiptInboxScreen from '@/app/inbox';
import {
  listDrafts,
  removeDraft,
  subscribeToInbox,
  type DraftScan,
  type ReceiptDraft,
} from '@/utils/receipt-inbox';
import { dismissScanNotifications } from '@/utils/scan-notifications';
import { theme } from '@/utils/theme';
import { contrast, smallTextContrast } from './support/contrast';

import {
  getReminderPermissionSnapshot,
  openReminderSettings,
} from '@/utils/receipt-reminder-lifecycle';

jest.mock('@/utils/receipt-reminders', () => ({ scheduleVerificationReceiptReminder: jest.fn() }));
jest.mock('expo-constants', () => ({ __esModule: true, default: { expoConfig: null } }));
jest.mock('@/utils/receipt-reminder-lifecycle', () => ({
  subscribeReminderPermission: () => () => {},
  getReminderPermissionSnapshot: jest.fn(),
  openReminderSettings: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('expo-router', () => ({
  useLocalSearchParams: jest.fn(),
  router: { push: jest.fn() },
  useFocusEffect: (effect: () => void) => {
    const { useEffect } = jest.requireActual<typeof import('react')>('react');
    useEffect(effect, [effect]);
  },
}));
jest.mock('@/utils/receipt-inbox', () => ({
  listDrafts: jest.fn(),
  removeDraft: jest.fn(),
  subscribeToInbox: jest.fn(() => jest.fn()),
  draftPhotoUri: (draft: ReceiptDraft) => 'file:///' + draft.id,
  draftStatus:
    jest.requireActual<typeof import('@/utils/receipt-inbox')>('@/utils/receipt-inbox').draftStatus,
}));
jest.mock('@/utils/scan-notifications', () => ({ dismissScanNotifications: jest.fn() }));
const mockUploadWaits = { waiting: new Set<string>(), version: 0, listener: () => {} };
jest.mock('@/utils/scan-sync', () => ({
  subscribeToUploadWaits: (listener: () => void) => {
    mockUploadWaits.listener = listener;
    return () => {};
  },
  uploadWaitsVersion: () => mockUploadWaits.version,
  uploadWaiting: (scanId?: string) => scanId !== undefined && mockUploadWaits.waiting.has(scanId),
}));
const mockClock: { hour12?: boolean } = {};
jest.mock('@/utils/clock', () => ({ phoneClock: () => mockClock }));
jest.mock('react-native-safe-area-context', () => ({
  SafeAreaView: jest.requireActual<typeof import('react-native')>('react-native').View,
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 34, left: 0 }),
}));
const scan = (status: DraftScan['status']): DraftScan => ({
  id: `scan-${status}`,
  capturedAt: '2026-11-28T14:05:09+09:00',
  status,
});
const photo: ReceiptDraft = {
  id: 'a',
  createdAt: 1,
  photoName: 'photo.jpg',
  receipt: null,
  edits: null,
  scan: scan('uploading'),
};
const split: ReceiptDraft = {
  ...photo,
  id: 'b',
  // A finished scan keeps its ID, so its notification can still be cleared.
  scan: { ...scan('processing'), id: 'scan-of-dinner' },
  receipt: {
    receipt_items: [],
    en_shop_name: 'Dinner',
    jp_shop_name: '',
    tax_percentage: 0,
    total_amount: 0,
    receipt_date: new Date(),
  },
};
beforeEach(() => {
  jest.useFakeTimers();
  mockUploadWaits.waiting.clear();
  jest.mocked(useLocalSearchParams).mockReturnValue({});
  jest.mocked(getReminderPermissionSnapshot).mockReturnValue('undetermined');
  jest.mocked(listDrafts).mockReturnValue([photo, split]);
});
afterEach(() => {
  Constants.expoConfig = null;
  delete mockClock.hour12;
  jest.useRealTimers();
  jest.restoreAllMocks();
});

test('opening a queued receipt prepares a scan for its saved draft', async () => {
  const user = userEvent.setup();
  await render(<ReceiptInboxScreen />);
  await user.press(screen.getByRole('button', { name: 'Uploading, Receipt photo' }));
  const target = jest.mocked(router.push).mock.calls[0][0];
  expect(target).toHaveProperty('pathname', '/loading');
  if (typeof target === 'string') throw new Error('Expected a route with a request ID');
  expect(pendingScan(String(target.params?.request))).toEqual({ draftId: photo.id });
});

test('opening an edited receipt routes straight to its saved split', async () => {
  const user = userEvent.setup();
  await render(<ReceiptInboxScreen />);
  await user.press(screen.getByRole('button', { name: 'Ready, Dinner' }));
  expect(router.push).toHaveBeenCalledWith({
    pathname: '/receipt-details',
    params: { draftId: split.id },
  });
});

test('discard asks for confirmation and removes just the chosen draft', async () => {
  const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  const user = userEvent.setup();
  await render(<ReceiptInboxScreen />);
  await user.press(screen.getByRole('button', { name: 'Discard Dinner' }));
  expect(removeDraft).not.toHaveBeenCalled();
  jest.mocked(listDrafts).mockReturnValue([photo]);
  await act(() => {
    alert.mock.calls[0][2]?.find((button) => button.style === 'destructive')?.onPress?.();
  });
  expect(removeDraft).toHaveBeenCalledWith(split.id);
  expect(dismissScanNotifications).toHaveBeenCalledWith(['scan-of-dinner']);
  expect(screen.queryByText('Dinner')).toBeNull();
  expect(screen.getByText('Receipt photo')).toBeOnTheScreen();

  await user.press(screen.getByRole('button', { name: 'Discard Receipt photo' }));
  jest.mocked(listDrafts).mockReturnValue([]);
  await act(() => {
    alert.mock.lastCall?.[2]?.find((button) => button.style === 'destructive')?.onPress?.();
  });
  expect(removeDraft).toHaveBeenLastCalledWith(photo.id);
  // Only this receipt's scan notifications go.
  expect(dismissScanNotifications).toHaveBeenLastCalledWith([photo.scan?.id]);
  expect(screen.getByText('No saved receipts')).toBeOnTheScreen();
});

test('a stale reminder opens the inbox with a brief notice and denied permissions link to settings', async () => {
  jest.mocked(getReminderPermissionSnapshot).mockReturnValue('denied');
  jest.mocked(useLocalSearchParams).mockReturnValue({ missingReceipt: 'tap-a' });
  await render(<ReceiptInboxScreen />);
  const message = 'This receipt is no longer in your inbox.';
  expect(screen.getByText(message)).toBeOnTheScreen();
  await userEvent.setup().press(screen.getByRole('button', { name: 'Turn on notifications' }));
  expect(openReminderSettings).toHaveBeenCalledTimes(1);
  await act(() => jest.advanceTimersByTime(5000));
  expect(screen.queryByText(message)).toBeNull();
  expect(screen.getByText('Dinner')).toBeOnTheScreen();
});

test('each receipt shows where its scan stands, and updates while the inbox is open', async () => {
  const review = {
    ...split,
    id: 'review',
    receipt: { ...split.receipt!, reconciliation: { status: 'needs_review', difference: 0 } },
  } as ReceiptDraft;
  jest
    .mocked(listDrafts)
    .mockReturnValue([
      { ...photo, id: 'legacy', scan: undefined },
      { ...photo, id: 'queued', scan: scan('queued') },
      { ...photo, id: 'processing', scan: scan('processing') },
      { ...photo, id: 'unreadable', scan: scan('unreadable') },
      { ...photo, id: 'failed', scan: scan('failed') },
      { ...photo, id: 'rejected', scan: scan('rejected') },
      split,
      review,
    ]);
  await render(<ReceiptInboxScreen />);
  const labels = screen
    .getAllByRole('button')
    .map((button) => button.props.accessibilityLabel as string)
    .filter((label) => label && !label.startsWith('Discard') && label !== 'Back');
  expect(labels).toEqual([
    'Uploading, Receipt photo',
    'Reading, Receipt photo',
    'Reading, Receipt photo',
    'Couldn’t read, Receipt photo',
    'Couldn’t finish, Receipt photo',
    'Couldn’t use photo, Receipt photo',
    'Ready, Dinner',
    'Needs review, Dinner',
  ]);

  // Each status is 13 px text on the white card, so it needs 4.5:1 whatever its dot's color.
  const statuses = [
    'Uploading',
    'Reading',
    'Couldn’t read',
    'Couldn’t finish',
    'Couldn’t use photo',
    'Ready',
    'Needs review',
  ];
  const hardToRead = statuses.filter((label) => {
    const { color } = StyleSheet.flatten(screen.getAllByText(label)[0].props.style) as TextStyle;
    return contrast(String(color), theme.surface) < smallTextContrast;
  });
  expect(hardToRead).toEqual([]);

  jest.mocked(listDrafts).mockReturnValue([{ ...photo, scan: scan('processing') }]);
  await act(() => jest.mocked(subscribeToInbox).mock.lastCall?.[0]());
  expect(screen.getByRole('button', { name: 'Reading, Receipt photo' })).toBeOnTheScreen();
  expect(screen.queryByText('Dinner')).toBeNull();
});

test('a notification for a receipt that is gone explains why the inbox opened', async () => {
  jest.mocked(useLocalSearchParams).mockReturnValue({ staleScan: 'push-1' });
  await render(<ReceiptInboxScreen />);
  const message = 'This receipt has already been submitted or discarded.';
  const notice = screen.getByRole('alert');
  expect(notice).toHaveTextContent(message);
  // It floats over the list, so the receipts never move when it goes, and passes taps on.
  expect(StyleSheet.flatten(notice.props.style)).toMatchObject({ position: 'absolute' });
  expect(notice).toHaveProp('pointerEvents', 'none');
  await act(() => jest.advanceTimersByTime(4700));
  expect(screen.getByText(message)).toBeOnTheScreen();
  await act(() => jest.advanceTimersByTime(300));
  expect(screen.queryByText(message)).toBeNull();
});

test('a photo whose upload waits to be tried again says so, and goes back to Uploading', async () => {
  // The sync loop tells the inbox when a wait starts or ends. It writes no draft then.
  const uploadWaits = (waiting: boolean) =>
    act(() => {
      if (waiting) mockUploadWaits.waiting.add(photo.scan!.id);
      else mockUploadWaits.waiting.clear();
      mockUploadWaits.version++;
      mockUploadWaits.listener();
    });
  mockUploadWaits.waiting.add(photo.scan!.id);
  await render(<ReceiptInboxScreen />);
  expect(
    screen.getByRole('button', { name: 'Waiting to upload, Receipt photo' }),
  ).toBeOnTheScreen();
  await uploadWaits(false);
  expect(screen.getByRole('button', { name: 'Uploading, Receipt photo' })).toBeOnTheScreen();
  // A photo still on the phone is labelled in ink, apart from the gray date above it.
  const { color } = StyleSheet.flatten(screen.getByText('Uploading').props.style) as TextStyle;
  expect(color).toBe(theme.ink);
  // The upload failed, or the phone went offline, with the inbox still open.
  await uploadWaits(true);
  expect(
    screen.getByRole('button', { name: 'Waiting to upload, Receipt photo' }),
  ).toBeOnTheScreen();
});

test('every thumbnail has an edge, so a white receipt does not blend into its card', async () => {
  await render(<ReceiptInboxScreen />);
  const thumbnail = screen.getByTestId(`receipt-thumbnail-${photo.id}`);
  expect(StyleSheet.flatten(thumbnail.props.style)).toMatchObject({
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: theme.borderStrong,
  });
});

test('each receipt’s time is on the phone’s own clock, as its scan’s push words it', async () => {
  // An iPhone with 24-Hour Time on, whatever its locale's clock.
  mockClock.hour12 = false;
  jest.mocked(listDrafts).mockReturnValue([photo]);
  await render(<ReceiptInboxScreen />);
  const shown = new Date(photo.createdAt).toLocaleString(undefined, { hour12: false });
  expect(shown).not.toBe(new Date(photo.createdAt).toLocaleString(undefined, { hour12: true }));
  expect(screen.getByText(shown)).toBeOnTheScreen();
});

test('the test reminder is a link in the inbox margins, like the other verification controls', async () => {
  Constants.expoConfig = {
    name: 'Settle Down',
    slug: 'settle-down',
    extra: { verifyReceiptReminders: true },
  };
  jest.mocked(getReminderPermissionSnapshot).mockReturnValue('enabled');
  jest.mocked(listDrafts).mockReturnValue([photo]);
  await render(<ReceiptInboxScreen />);
  const style = (id: string) => StyleSheet.flatten(screen.getByTestId(id).props.style) as ViewStyle;
  // A card here would run past the screen's edge: the controls sit outside the list's padding.
  expect(style('verify-receipt-reminder').backgroundColor).toBeUndefined();
  expect(style('verify-receipt-reminder').paddingHorizontal).toBe(
    style('verify-age-receipt').paddingHorizontal,
  );
});
