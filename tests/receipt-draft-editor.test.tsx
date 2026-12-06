import {
  act,
  fireEvent,
  render,
  screen,
  userEvent,
  waitFor,
  within,
} from '@testing-library/react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { uuid } from 'expo';
import { randomUUID } from 'node:crypto';
import { setActiveReceiptDraft } from '@/utils/receipt-reminder-lifecycle';
import { Alert, Platform, View, ScrollView } from 'react-native';
import { DateTimePickerAndroid } from '@react-native-community/datetimepicker';
import ReceiptDetailsScreen from '@/app/receipt-details';
import * as inbox from '@/utils/receipt-inbox';
import { createPhotoDraft, readDraft, saveDraft, subscribeToInbox } from '@/utils/receipt-inbox';
import { pendingScanDeletes } from '@/utils/scan-deletes';
import { dismissScanNotifications } from '@/utils/scan-notifications';
import { samplePhoto, setupInboxFiles } from './support/inbox-files';

jest.mock('expo-file-system', () =>
  jest.requireActual<typeof import('./support/inbox-files')>('./support/inbox-files'),
);
jest.mock('@/utils/scan-notifications', () => ({ dismissScanNotifications: jest.fn() }));
jest.mock('@/utils/receipt-reminder-lifecycle', () => ({
  setActiveReceiptDraft: jest.fn(),
}));
jest.mock('expo-router', () => ({
  useFocusEffect: (effect: () => void) => {
    const { useEffect } = jest.requireActual<typeof import('react')>('react');
    useEffect(effect, [effect]);
  },
  useLocalSearchParams: jest.fn(),
  // The details alone in their stack.
  useNavigation: () => ({
    addListener: () => () => {},
    getState: () => ({
      key: 'stack',
      index: 0,
      routes: [{ key: 'receipt-details', name: 'receipt-details' }],
    }),
  }),
  usePreventRemove: jest.fn(),
  useRoute: () => ({ key: 'receipt-details' }),
  router: { back: jest.fn(), dismissTo: jest.fn() },
}));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock('@react-native-community/datetimepicker', () => {
  const { createElement } = jest.requireActual<typeof import('react')>('react');
  const { Button } = jest.requireActual<typeof import('react-native')>('react-native');
  return {
    __esModule: true,
    DateTimePickerAndroid: { open: jest.fn() },
    default: ({ onValueChange }: { onValueChange: (event: unknown, date: Date) => void }) =>
      createElement(Button, {
        title: 'Choose July 1',
        onPress: () => onValueChange({}, new Date('2026-07-01T12:00:00Z')),
      }),
  };
});

const groups = [
  { id: 'home', name: 'House', currency: 'USD' },
  { id: 'trip', name: 'Trip', currency: 'JPY' },
];
const members = [
  { id: 'aya', name: 'Aya' },
  { id: 'ren', name: 'Ren' },
];
const receipt = {
  en_shop_name: 'Market',
  jp_shop_name: '市場',
  receipt_date: new Date('2026-06-20T12:00:00Z'),
  receipt_items: [
    {
      english_name: 'Tea',
      japanese_name: '茶',
      item_order: 8,
      cost: 110,
      quantity: 1,
      discount: 0,
    },
    {
      english_name: 'Soda',
      japanese_name: 'ソーダ',
      item_order: 12,
      cost: 190,
      quantity: 2,
      discount: 0,
    },
  ],
  tax_percentage: 0,
  total_amount: 330,
  receipt_image_url: 'https://example.com/scan.jpg',
};
const response = (items: unknown[]) =>
  ({ ok: true, json: () => Promise.resolve({ items }) }) as Response;

setupInboxFiles();
beforeEach(() => {
  jest.useFakeTimers();
  jest.spyOn(uuid, 'v4').mockImplementation(randomUUID);
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

test('edits, payer and quantity splits reopen from disk and only a confirmed sync clears the draft', async () => {
  const draft = { ...(await createPhotoDraft(samplePhoto().uri)), receipt };
  saveDraft(draft);
  jest.mocked(useLocalSearchParams).mockReturnValue({ draftId: draft.id });
  const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  let submitAttempts = 0;
  const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation((url) => {
    if (typeof url === 'string' && url.includes('groups/'))
      return Promise.resolve(response(groups));
    if (typeof url === 'string' && url.includes('users/'))
      return Promise.resolve(response(members));
    submitAttempts++;
    if (submitAttempts === 2) return Promise.reject(new TypeError('Network request failed'));
    return Promise.resolve(new Response(null, { status: submitAttempts === 3 ? 204 : 422 }));
  });
  const user = userEvent.setup();
  const first = await render(<ReceiptDetailsScreen />);
  await screen.findByTestId('paid-by-aya');
  await user.press(screen.getByTestId('receipt-group'));
  await user.press(screen.getByTestId('group-trip'));
  await user.press(await screen.findByTestId('paid-by-ren'));
  await fireEvent.changeText(screen.getByLabelText('Cost of Tea'), '100');
  await fireEvent.changeText(screen.getByLabelText('Cost of Soda'), '200');
  await fireEvent.changeText(screen.getByLabelText('Tax percentage'), '10');
  await user.press(screen.getByTestId('receipt-date'));
  await user.press(screen.getByText('Choose July 1'));
  await user.press(screen.getByText('Cancel'));
  expect(readDraft(draft.id)?.edits?.date).toBe(receipt.receipt_date.toISOString());
  await user.press(screen.getByTestId('receipt-date'));
  await user.press(screen.getByText('Choose July 1'));
  await user.press(screen.getByText('Done'));
  await user.press(screen.getByTestId('item-8-assign-aya'));
  await user.press(screen.getByTestId('item-12-split'));
  await user.press(screen.getByTestId('split-mode-quantity'));
  await user.press(screen.getByTestId('split-add-aya'));
  await user.press(screen.getByTestId('split-add-ren'));
  await user.press(screen.getByTestId('split-done'));
  // Saving tells the inbox, whose listener keeps the receipt's reminders in step.
  const inboxChanged = jest.fn();
  const unsubscribe = subscribeToInbox(inboxChanged);
  await user.press(screen.getByText('Save for later'));
  unsubscribe();
  expect(inboxChanged).toHaveBeenCalled();
  expect(router.dismissTo).toHaveBeenCalledWith('/inbox');
  expect(setActiveReceiptDraft).toHaveBeenCalledWith(draft.id);
  // Opening the receipt cleared its own scan-result notification.
  expect(dismissScanNotifications).toHaveBeenCalledWith([draft.scan?.id]);
  await first.unmount();

  const edited = readDraft(draft.id)?.edits;
  expect(edited).toMatchObject({
    group: groups[1],
    payer: 'ren',
    costs: { 8: '100', 12: '200' },
    tax: '10',
    date: '2026-07-01T12:00:00.000Z',
    assignments: {
      8: 'aya',
      12: {
        mode: 'quantity',
        portions: [
          { memberId: 'aya', units: 1 },
          { memberId: 'ren', units: 1 },
        ],
      },
    },
  });
  await render(<ReceiptDetailsScreen />);
  await waitFor(() => expect(screen.getByTestId('sync-transaction')).toBeEnabled());
  expect(screen.getByText('Trip')).toBeOnTheScreen();
  expect(screen.getByText('Aya ×1 · Ren ×1')).toBeOnTheScreen();
  expect(screen.getByLabelText('Cost of Soda')).toHaveDisplayValue('200');
  expect(screen.getByLabelText('Tax percentage')).toHaveDisplayValue('10');
  expect(submitAttempts).toBe(0);
  await user.press(screen.getByTestId('sync-transaction'));
  expect(alert).toHaveBeenCalledWith('Sync failed', expect.any(String));
  expect(readDraft(draft.id)?.edits).toEqual(edited);
  await user.press(screen.getByTestId('sync-transaction'));
  expect(alert).toHaveBeenCalledWith(
    'Couldn’t confirm sync',
    expect.stringContaining('Check your Settle Up group'),
  );
  expect(submitAttempts).toBe(2);
  expect(readDraft(draft.id)?.edits).toEqual(edited);
  await user.press(screen.getByTestId('sync-transaction'));
  const body = fetch.mock.calls.at(-1)?.[1]?.body;
  if (typeof body !== 'string') throw new Error('Expected a JSON transaction body');
  const payload: unknown = JSON.parse(body);
  expect(payload).toMatchObject({
    group_id: 'trip',
    paying_member_id: 'ren',
    tax_percentage: 10,
    total_amount: 330,
    receipt_date: '2026-07-01T12:00:00.000Z',
    receipt_image_url: receipt.receipt_image_url,
    user_receipt_items: [
      { member_id: 'aya', cost: 200 },
      { member_id: 'ren', cost: 100 },
    ],
  });
  expect(readDraft(draft.id)).toBeNull();
  expect(screen.getByTestId('sync-transaction')).toBeDisabled();
  // The server forgets the scan, and any notification about it goes too.
  expect(pendingScanDeletes()).toEqual([draft.scan?.id]);
  expect(dismissScanNotifications).toHaveBeenLastCalledWith([draft.scan?.id]);
});

// fetch resolves when the headers arrive. This answer's body never does.
const stalled = () =>
  Promise.resolve({ ok: true, status: 200, json: () => new Promise(() => {}) } as Response);

test.each([
  ['the group list', 'groups/', 'Couldn’t load groups.'],
  ['a group’s members', 'users/', 'Couldn’t refresh group members.'],
])('%s that never arrives is given up on and can be asked for again', async (_, path, message) => {
  const draft = { ...(await createPhotoDraft(samplePhoto().uri)), receipt };
  saveDraft(draft);
  jest.mocked(useLocalSearchParams).mockReturnValue({ draftId: draft.id });
  const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation((url) => {
    if (typeof url !== 'string') throw new Error('Expected a URL');
    if (url.includes(path)) return stalled();
    return Promise.resolve(response(url.includes('groups/') ? groups : members));
  });
  await render(<ReceiptDetailsScreen />);
  // Three tries of 15 seconds each, a second and then two apart.
  await act(() => jest.advanceTimersByTimeAsync(3 * 15_000 + 3000));
  // What failed, with Retry as a word of its own beside it, never appended to the sentence.
  const retry = screen.getByTestId('groups-retry');
  expect(within(retry).getByText(message)).toBeOnTheScreen();
  expect(within(retry).getByText('Retry')).toBeOnTheScreen();
  const asked = fetch.mock.calls.length;
  await userEvent.setup().press(retry);
  expect(fetch.mock.calls.length).toBeGreaterThan(asked);
});

test('an edit the phone cannot save says so beside Retry, which saves it again', async () => {
  const draft = { ...(await createPhotoDraft(samplePhoto().uri)), receipt };
  saveDraft(draft);
  jest.mocked(useLocalSearchParams).mockReturnValue({ draftId: draft.id });
  jest.spyOn(globalThis, 'fetch').mockImplementation((url) => {
    if (typeof url !== 'string') throw new Error('Expected a URL');
    return Promise.resolve(response(url.includes('groups/') ? groups : members));
  });
  const user = userEvent.setup();
  await render(<ReceiptDetailsScreen />);
  await user.press(await screen.findByTestId('paid-by-ren'));
  expect(screen.queryByTestId('save-retry')).toBeNull();
  jest.spyOn(inbox, 'saveDraft').mockImplementationOnce(() => {
    throw new Error('No space left on the device');
  });
  await user.press(screen.getByTestId('paid-by-aya'));
  const retry = screen.getByTestId('save-retry');
  expect(within(retry).getByText('Couldn’t save your changes.')).toBeOnTheScreen();
  expect(within(retry).getByText('Retry')).toBeOnTheScreen();
  expect(readDraft(draft.id)?.edits?.payer).toBe('ren');
  await user.press(retry);
  expect(readDraft(draft.id)?.edits?.payer).toBe('aya');
  expect(screen.queryByTestId('save-retry')).toBeNull();
});

// A saved draft with its group, payer and every item assigned, which the details open.
async function openReadyDraft(
  shop: Partial<Pick<typeof receipt, 'en_shop_name' | 'jp_shop_name'>> = {},
) {
  const draft = {
    ...(await createPhotoDraft(samplePhoto().uri)),
    receipt: { ...receipt, ...shop },
    edits: {
      costs: { 8: '100', 12: '200' },
      tax: '10',
      date: receipt.receipt_date.toISOString(),
      group: groups[1],
      members,
      payer: 'ren',
      assignments: { 8: 'aya', 12: 'ren' },
    },
  };
  saveDraft(draft);
  jest.mocked(useLocalSearchParams).mockReturnValue({ draftId: draft.id });
  return draft;
}

test('a sync that gets no answer says it could not be confirmed and keeps the draft', async () => {
  const draft = await openReadyDraft();
  const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation((url) => {
    if (typeof url !== 'string') throw new Error('Expected a URL');
    if (url.includes('groups/')) return Promise.resolve(response(groups));
    if (url.includes('users/')) return Promise.resolve(response(members));
    // The transaction is sent, and nothing ever comes back.
    return new Promise<Response>(() => {});
  });
  const user = userEvent.setup();
  await render(<ReceiptDetailsScreen />);
  await waitFor(() => expect(screen.getByTestId('sync-transaction')).toBeEnabled());
  await user.press(screen.getByTestId('sync-transaction'));
  // The backend may make four calls of up to 30 seconds to Settle Up before it answers.
  await act(() => jest.advanceTimersByTimeAsync(120_000));
  expect(alert).not.toHaveBeenCalled();
  await act(() => jest.advanceTimersByTimeAsync(11_000));
  expect(alert).toHaveBeenCalledWith(
    'Couldn’t confirm sync',
    expect.stringContaining('Check your Settle Up group'),
  );
  // Sent once: the transaction may have been created.
  const sent = fetch.mock.calls.filter(
    ([url]) => typeof url === 'string' && url.includes('transactions/'),
  );
  expect(sent).toHaveLength(1);
  expect(readDraft(draft.id)?.edits).toEqual(draft.edits);
  expect(screen.getByTestId('sync-transaction')).toBeEnabled();
});

test('Save for later looks disabled while the receipt is being sent, and only then', async () => {
  await openReadyDraft();
  jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  jest.spyOn(globalThis, 'fetch').mockImplementation((url) => {
    if (typeof url !== 'string') throw new Error('Expected a URL');
    if (url.includes('groups/')) return Promise.resolve(response(groups));
    if (url.includes('users/')) return Promise.resolve(response(members));
    return new Promise<Response>(() => {});
  });
  const user = userEvent.setup();
  await render(<ReceiptDetailsScreen />);
  await waitFor(() => expect(screen.getByTestId('sync-transaction')).toBeEnabled());
  const saveForLater = () => screen.getByRole('button', { name: 'Save for later' });
  expect(saveForLater()).toBeEnabled();
  expect(saveForLater()).not.toHaveStyle({ opacity: 0.4 });
  await user.press(screen.getByTestId('sync-transaction'));
  // Dimmed like the screen's other disabled controls, not a link that does nothing.
  expect(saveForLater()).toBeDisabled();
  expect(saveForLater()).toHaveStyle({ opacity: 0.4 });
  // Unconfirmed after 130 seconds, the receipt can be saved for later again.
  await act(() => jest.advanceTimersByTimeAsync(131_000));
  expect(saveForLater()).toBeEnabled();
  expect(saveForLater()).not.toHaveStyle({ opacity: 0.4 });
});

test('a receipt without a shop name is named by its date in the alert for its answer', async () => {
  await openReadyDraft({ en_shop_name: '', jp_shop_name: '' });
  const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  jest.spyOn(globalThis, 'fetch').mockImplementation((url) => {
    if (typeof url !== 'string') throw new Error('Expected a URL');
    if (url.includes('groups/')) return Promise.resolve(response(groups));
    if (url.includes('users/')) return Promise.resolve(response(members));
    return Promise.resolve(new Response(null, { status: 503 }));
  });
  await render(<ReceiptDetailsScreen />);
  await waitFor(() => expect(screen.getByTestId('sync-transaction')).toBeEnabled());
  await userEvent.setup().press(screen.getByTestId('sync-transaction'));
  expect(alert).toHaveBeenCalledWith(
    'Couldn’t confirm sync',
    'Check your Settle Up group before sending your receipt of Jun 20, 2026 again. It may already have been posted.',
  );
});

// Both presses arrive before the screen renders again, so the second still finds Sync
// enabled: only the press handler keeps it from sending a second transaction.
test('two presses of Sync before the screen renders again send one transaction', async () => {
  await openReadyDraft();
  const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  let answer!: (response: Response) => void;
  const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation((url) => {
    if (typeof url !== 'string') throw new Error('Expected a URL');
    if (url.includes('groups/')) return Promise.resolve(response(groups));
    if (url.includes('users/')) return Promise.resolve(response(members));
    return new Promise<Response>((resolve) => {
      answer = resolve;
    });
  });
  await render(<ReceiptDetailsScreen />);
  await waitFor(() => expect(screen.getByTestId('sync-transaction')).toBeEnabled());
  const sync = screen.getByTestId('sync-transaction');
  // React renders again only once the outermost act ends.
  await act(async () => {
    await fireEvent.press(sync);
    await fireEvent.press(sync);
  });
  const sent = fetch.mock.calls.filter(
    ([url]) => typeof url === 'string' && url.includes('transactions/'),
  );
  expect(sent).toHaveLength(1);
  await act(() => answer(new Response(null, { status: 201 })));
  expect(alert).toHaveBeenCalledTimes(1);
  expect(alert).toHaveBeenCalledWith('Synced', expect.any(String), expect.any(Array));
});

test('a missing saved group keeps its edits until the user selects another available group', async () => {
  const draft = {
    ...(await createPhotoDraft(samplePhoto().uri)),
    receipt,
    edits: {
      costs: { 8: '100' },
      tax: '10',
      date: receipt.receipt_date.toISOString(),
      group: groups[1],
      members,
      payer: 'ren',
      assignments: { 8: 'aya', 12: 'shared' },
    },
  };
  saveDraft(draft);
  jest.mocked(useLocalSearchParams).mockReturnValue({ draftId: draft.id });
  jest
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(response([groups[0]]))
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(response(members));
  const user = userEvent.setup();
  await render(<ReceiptDetailsScreen />);
  await screen.findByText('Couldn’t refresh group members.');
  expect(readDraft(draft.id)?.edits).toEqual(draft.edits);
  expect(screen.getByTestId('sync-transaction')).toBeDisabled();
  await user.press(screen.getByTestId('receipt-group'));
  await user.press(screen.getByTestId('group-home'));
  await waitFor(() =>
    expect(readDraft(draft.id)?.edits).toMatchObject({
      group: groups[0],
      members,
      payer: '',
      assignments: {},
      costs: { 8: '100' },
    }),
  );
});

test('a share preview that a refreshed roster closes stays closed once every item is assigned again', async () => {
  const draft = {
    ...(await createPhotoDraft(samplePhoto().uri)),
    receipt,
    edits: {
      costs: { 8: '100', 12: '200' },
      tax: '10',
      date: receipt.receipt_date.toISOString(),
      group: groups[1],
      members,
      payer: 'aya',
      assignments: { 8: 'aya', 12: 'ren' },
    },
  };
  saveDraft(draft);
  jest.mocked(useLocalSearchParams).mockReturnValue({ draftId: draft.id });
  // The members are asked for again on opening, and Ren has left the group meanwhile.
  let refreshRoster!: () => void;
  jest.spyOn(globalThis, 'fetch').mockImplementation((url) => {
    if (typeof url !== 'string') throw new Error('Expected a URL');
    if (url.includes('groups/')) return Promise.resolve(response(groups));
    return new Promise((resolve) => {
      refreshRoster = () => resolve(response([members[0]]));
    });
  });
  const user = userEvent.setup();
  await render(<ReceiptDetailsScreen />);
  const preview = () => screen.queryByTestId('share-receipt-breakdown');

  // The saved roster is enough to preview with, before the refreshed one arrives.
  await user.press(screen.getByTestId('show-my-share'));
  expect(preview()).toBeOnTheScreen();
  await waitFor(() => expect(refreshRoster).toBeDefined());
  await act(() => refreshRoster());
  // Ren's item is unassigned again, so there is nothing complete to preview.
  await waitFor(() => expect(readDraft(draft.id)?.edits?.assignments).toEqual({ 8: 'aya' }));
  expect(preview()).toBeNull();
  expect(screen.getByTestId('show-my-share')).toBeDisabled();

  // Assigning it completes the receipt, which does not open the preview by itself.
  await user.press(screen.getByTestId('item-12-assign-aya'));
  expect(screen.getByTestId('show-my-share')).toBeEnabled();
  expect(preview()).toBeNull();
  await user.press(screen.getByTestId('show-my-share'));
  expect(preview()).toBeOnTheScreen();
});

test.each([false, true])(
  'a reminder opens the first unassigned item or the summary (all assigned=%s)',
  async (allAssigned) => {
    const draft = {
      ...(await createPhotoDraft(samplePhoto().uri)),
      receipt,
      edits: {
        costs: {},
        tax: '0',
        date: receipt.receipt_date.toISOString(),
        group: groups[0],
        members,
        payer: 'ren',
        assignments: { 8: 'aya', ...(allAssigned && { 12: 'ren' }) },
      },
    };
    saveDraft(draft);
    jest.mocked(useLocalSearchParams).mockReturnValue({ draftId: draft.id, reminder: 'tap-a' });
    jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(response(groups))
      .mockResolvedValueOnce(response(members));
    const nativeView = View.prototype as {
      measureLayout: (content: unknown, callback: (x: number, y: number) => void) => void;
    };
    const measure = jest.spyOn(nativeView, 'measureLayout').mockImplementation(function (
      this: { props: { testID?: string } },
      _content: unknown,
      measured,
    ) {
      expect(this.props.testID).toBe(allAssigned ? 'receipt-review-summary' : 'receipt-item-12');
      measured(0, this.props.testID === 'receipt-item-12' ? 500 : 900);
    });
    jest.spyOn(ScrollView.prototype, 'getInnerViewRef').mockReturnValue({});
    const scroll = jest.spyOn(ScrollView.prototype, 'scrollTo');
    await render(<ReceiptDetailsScreen />);
    await screen.findByTestId('paid-by-ren');
    expect(measure).toHaveBeenCalledTimes(1);
    expect(scroll).toHaveBeenCalledWith({ y: allAssigned ? 888 : 488, animated: false });
  },
);

test('Android confirms the time before saving the date to the inbox', async () => {
  jest.setSystemTime(new Date('2026-07-02T00:00:00Z'));
  const os = jest.replaceProperty(Platform, 'OS', 'android');
  try {
    const draft = { ...(await createPhotoDraft(samplePhoto().uri)), receipt };
    saveDraft(draft);
    jest.mocked(useLocalSearchParams).mockReturnValue({ draftId: draft.id });
    jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(response(groups))
      .mockResolvedValueOnce(response(members));
    const open = jest.mocked(DateTimePickerAndroid.open);
    open.mockClear();
    const user = userEvent.setup();
    await render(<ReceiptDetailsScreen />);
    await screen.findByTestId('paid-by-aya');
    await user.press(screen.getByTestId('receipt-date'));
    const [datePicker] = open.mock.calls[0];
    expect(datePicker).toMatchObject({ mode: 'date', value: receipt.receipt_date });
    const day = new Date('2026-07-01T12:00:00Z');
    const event = { nativeEvent: { timestamp: day.getTime(), utcOffset: 0 } };
    datePicker.onValueChange?.(event, day);
    const [timePicker] = open.mock.calls[1];
    expect(timePicker).toMatchObject({ mode: 'time', value: day });
    expect(readDraft(draft.id)?.edits?.date).toBe(receipt.receipt_date.toISOString());

    const confirmed = new Date('2026-07-01T14:15:00Z');
    await act(() => timePicker.onValueChange?.(event, confirmed));
    expect(readDraft(draft.id)?.edits?.date).toBe(confirmed.toISOString());
  } finally {
    os.restore();
  }
});
