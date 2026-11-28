import { act, render, screen, userEvent } from '@testing-library/react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { pendingScan } from '@/utils/scan-request';
import { Alert, StyleSheet, type TextStyle } from 'react-native';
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
  jest.mocked(useLocalSearchParams).mockReturnValue({});
  jest.mocked(getReminderPermissionSnapshot).mockReturnValue('undetermined');
  jest.mocked(listDrafts).mockReturnValue([photo, split]);
});
afterEach(() => {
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
  await userEvent.setup().press(screen.getByRole('button', { name: 'Enable reminders' }));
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
    'Try again, Receipt photo',
    'Ready, Dinner',
    'Needs review, Dinner',
  ]);

  // Each status is 13 px text on the white card, so it needs 4.5:1 whatever its dot's color.
  const statuses = ['Uploading', 'Reading', 'Couldn’t read', 'Try again', 'Ready', 'Needs review'];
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
  expect(screen.getByRole('alert')).toHaveTextContent(message);
  await act(() => jest.advanceTimersByTime(5000));
  expect(screen.queryByText(message)).toBeNull();
});
