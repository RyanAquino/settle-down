import { fireEvent, render, screen, userEvent, within } from '@testing-library/react-native';
import { useLocalSearchParams } from 'expo-router';
import { uuid } from 'expo';
import { randomUUID } from 'node:crypto';
import { Share, StyleSheet, type StyleProp, type ViewStyle } from 'react-native';
import * as api from '@/utils/api';
import { createPhotoDraft, saveDraft } from '@/utils/receipt-inbox';
import { receiptSchema } from '@/utils/receipt';
import ReceiptDetailsScreen from '../app/receipt-details';
import { samplePhoto, setupInboxFiles } from './support/inbox-files';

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
  router: { back: jest.fn() },
}));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
jest.mock('@react-native-community/datetimepicker', () => () => null);
jest.mock('expo-file-system', () =>
  jest.requireActual<typeof import('./support/inbox-files')>('./support/inbox-files'),
);

setupInboxFiles();
beforeEach(() => {
  jest.useFakeTimers();
  jest.spyOn(uuid, 'v4').mockImplementation(randomUUID);
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

const response = (items: unknown[]) =>
  ({ ok: true, json: () => Promise.resolve({ items }) }) as Response;

test('the itemized preview can be shared before choosing a payer and sync rejects mismatched edits', async () => {
  jest.mocked(useLocalSearchParams).mockReturnValue({ useMockData: 'true' });
  const fetch = jest
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(response([{ id: 'group', name: 'Dinner', currency: 'JPY' }]))
    .mockResolvedValueOnce(
      response([
        { id: 'aya', name: 'Aya' },
        { id: 'ren', name: 'Ren' },
      ]),
    );
  const share = jest
    .spyOn(Share, 'share')
    .mockResolvedValue({ action: Share.sharedAction, activityType: undefined });
  const user = userEvent.setup();

  await render(<ReceiptDetailsScreen />);
  await screen.findByTestId('paid-by-aya');
  expect(
    within(screen.getByTestId('receipt-item-4')).getByText('¥240 paid · ¥30 saved'),
  ).toBeOnTheScreen();
  expect(screen.getAllByText(/saved/)).toHaveLength(1);
  expect(screen.getByTestId('show-my-share')).toBeDisabled();

  await user.press(screen.getByTestId('item-1-assign-aya'));
  await user.press(screen.getByTestId('item-2-assign-ren'));
  await user.press(screen.getByTestId('item-3-shared'));
  await user.press(screen.getByTestId('item-4-split'));
  await user.press(screen.getByTestId('split-mode-quantity'));
  await user.press(screen.getByTestId('split-add-aya'));
  await user.press(screen.getByTestId('split-add-ren'));
  await user.press(screen.getByTestId('split-done'));

  expect(screen.getByTestId('sync-transaction')).toBeDisabled();
  await user.press(screen.getByTestId('show-my-share'));
  expect(screen.getByText('Receipt total · ¥756')).toBeOnTheScreen();
  await user.press(screen.getByTestId('share-member-aya'));
  expect(screen.getByText('Onigiri · ×1')).toBeOnTheScreen();
  await user.press(screen.getByTestId('share-receipt-breakdown'));
  expect(share).toHaveBeenCalledTimes(1);
  const [{ message }] = share.mock.calls[0];
  expect(message).toContain('Receipt total ¥756');
  expect(message).toContain('Aya · Estimated share');
  expect(message).toContain('Ren · Estimated share');
  expect(message).toContain('Onigiri · ×1 · ¥120');

  await user.press(screen.getByRole('button', { name: 'Close' }));
  await user.press(screen.getByTestId('paid-by-aya'));
  expect(screen.getByTestId('sync-transaction')).toBeEnabled();
  await fireEvent.changeText(screen.getByTestId('item-cost-1'), '100');
  expect(screen.getByTestId('sync-transaction')).toBeDisabled();
  expect(screen.getByText('The items and tax must match the scanned total.')).toBeOnTheScreen();
  await fireEvent.changeText(screen.getByTestId('item-cost-1'), '172,50');
  await fireEvent.changeText(screen.getByTestId('item-cost-2'), '158,50');
  expect(screen.getByTestId('sync-transaction')).toBeEnabled();
  await fireEvent.changeText(screen.getByTestId('receipt-tax'), '8junk');
  expect(screen.getByTestId('sync-transaction')).toBeDisabled();
  expect(
    screen.getByText('Enter amounts as numbers without grouping separators.'),
  ).toBeOnTheScreen();
  await fireEvent.changeText(screen.getByTestId('receipt-tax'), '8,0');
  expect(screen.getByTestId('sync-transaction')).toBeEnabled();
  expect(fetch).toHaveBeenCalledTimes(2);
});

test('scanned savings use plain amounts without a currency and follow edits to the paid price', async () => {
  const draft = await createPhotoDraft(samplePhoto().uri);
  saveDraft({
    ...draft,
    receipt: receiptSchema.parse({
      receipt_items: [
        {
          english_name: 'Rice',
          japanese_name: '米',
          item_order: 1,
          cost: 600,
          quantity: 2,
          discount: 100,
        },
        { english_name: 'Tea', japanese_name: 'お茶', item_order: 2, cost: 80, quantity: 1 },
      ],
      en_shop_name: 'Market',
      jp_shop_name: '市場',
      tax_percentage: 0,
      total_amount: 680,
      receipt_date: '2026-11-16T00:00:00Z',
    }),
  });
  jest.mocked(useLocalSearchParams).mockReturnValue({ draftId: draft.id });
  jest.spyOn(globalThis, 'fetch').mockResolvedValue(response([]));

  await render(<ReceiptDetailsScreen />);
  const rice = within(screen.getByTestId('receipt-item-1'));
  expect(rice.getByText('600 paid · 100 saved')).toBeOnTheScreen();
  expect(within(screen.getByTestId('receipt-item-2')).queryByText(/saved/)).toBeNull();

  await fireEvent.changeText(rice.getByLabelText('Cost of Rice'), '580');
  expect(rice.getByText('580 paid · 100 saved')).toBeOnTheScreen();
});

test('a build without a backend URL keeps receipt details local', async () => {
  jest.replaceProperty(api, 'apiBaseUrl', undefined);
  jest.mocked(useLocalSearchParams).mockReturnValue({ useMockData: 'true' });
  const fetch = jest.spyOn(globalThis, 'fetch').mockResolvedValue(response([]));

  await render(<ReceiptDetailsScreen />);

  expect(screen.getByText('This build is missing its backend URL.')).toBeOnTheScreen();
  expect(screen.getByTestId('sync-transaction')).toBeDisabled();
  expect(fetch).not.toHaveBeenCalled();
});

const lawson = {
  receipt_items: [
    { english_name: 'Juice', japanese_name: 'JUICE', item_order: 1, cost: 300, quantity: 1 },
    {
      english_name: 'Egg sandwich',
      japanese_name: 'たまごサンド',
      item_order: 2,
      cost: 320,
      quantity: 1,
    },
  ],
  en_shop_name: 'Lawson',
  jp_shop_name: 'ローソン',
  tax_percentage: 8,
  total_amount: 620,
  receipt_date: '2026-11-28T12:34:00+09:00',
  decimal_places: 0,
  tax_lines: [{ rate: 8, taxable_amount: 620, tax_amount: 45 }],
  reconciliation: { status: 'reconciled', difference: 0 },
  adjustments: [],
};
const jp = { id: 'jp', name: 'Nov JP 2026', currency: 'JPY' };
const ph = { id: 'ph', name: 'PH 2026', currency: 'PHP' };
async function openScanned(scanned: Record<string, unknown>, groups = [jp, ph]) {
  const draft = await createPhotoDraft(samplePhoto().uri);
  saveDraft({ ...draft, receipt: receiptSchema.parse(scanned) });
  jest.mocked(useLocalSearchParams).mockReturnValue({ draftId: draft.id });
  jest
    .spyOn(globalThis, 'fetch')
    .mockImplementation((input) =>
      Promise.resolve(
        (typeof input === 'string' ? input : 'url' in input ? input.url : input.href).includes(
          '/groups/',
        )
          ? response(groups)
          : response([{ id: 'a', name: 'A' }]),
      ),
    );
  await render(<ReceiptDetailsScreen />);
  await screen.findByTestId('paid-by-a');
}

test('a tax-included receipt shows the tax its prices hold, not the 0 added on top', async () => {
  await openScanned({ ...lawson, currency: 'JPY' });
  expect(screen.getByText('Tax included')).toBeOnTheScreen();
  expect(screen.getByTestId('receipt-tax-amount')).toHaveTextContent('incl. ¥45');
  // At an edited rate the printed amount no longer applies: 620 × 10 / 110 = 56.
  await fireEvent.changeText(screen.getByTestId('receipt-tax'), '10');
  expect(screen.getByTestId('receipt-tax-amount')).toHaveTextContent('incl. ¥56');
});

test('the tax a cents receipt holds is rounded to the cent it is closest to', async () => {
  // ₱18.90 at 12% included holds 1890 × 12 / 112 = 202.5 centavos, so ₱2.03.
  await openScanned(
    {
      ...lawson,
      receipt_items: [
        { english_name: 'Pandesal', japanese_name: '', item_order: 1, cost: 18.9, quantity: 1 },
      ],
      tax_percentage: 12,
      total_amount: 18.9,
      tax_lines: [],
      decimal_places: 2,
      currency: 'PHP',
    },
    [ph],
  );
  expect(screen.getByText('Tax included')).toBeOnTheScreen();
  expect(screen.getByTestId('receipt-tax-amount')).toHaveTextContent('incl. ₱2.03');
});

test('tax added on top still shows the amount added', async () => {
  // 620 + 8% is 669.6, rounded to 670 yen on the receipt.
  await openScanned({ ...lawson, total_amount: 670, tax_lines: [], currency: 'JPY' });
  expect(screen.getByText('Tax')).toBeOnTheScreen();
  expect(screen.getByTestId('receipt-tax-amount')).toHaveTextContent('¥50');
});

test('an original name shows under the English one only when it differs', async () => {
  await openScanned({ ...lawson, currency: 'JPY' });
  expect(screen.getByText('ローソン')).toBeOnTheScreen();
  expect(screen.getByText('たまごサンド')).toBeOnTheScreen();
  // "JUICE" only repeats "Juice", so it is not shown again.
  expect(within(screen.getByTestId('receipt-item-1')).getByText('Juice')).toBeOnTheScreen();
  expect(screen.queryByText('JUICE')).toBeNull();
});

test('a receipt opens in a group that keeps its currency, and warns in one that does not', async () => {
  await openScanned({ ...lawson, currency: 'JPY' }, [ph, jp]);
  expect(screen.getByTestId('receipt-group')).toHaveTextContent(/^Nov JP 2026/);
  expect(screen.queryByTestId('receipt-currency-warning')).toBeNull();

  await userEvent.setup().press(screen.getByTestId('receipt-group'));
  await userEvent.setup().press(screen.getByTestId('group-ph'));
  expect(screen.getByTestId('receipt-currency-warning')).toHaveTextContent(
    'This receipt is in JPY, but PH 2026 records PHP. Amounts are not converted.',
  );
});

test('a group name too long for the picker wraps beside its check, which keeps its column', async () => {
  const office = {
    id: 'office',
    name: 'CI Japan Weekend Trip With Everyone From The Office',
    currency: 'JPY',
  };
  await openScanned({ ...lawson, currency: 'JPY' }, [office, ph]);
  await userEvent.setup().press(screen.getByTestId('receipt-group'));
  const option = screen.getByTestId('group-office');
  const style = (element: ReturnType<typeof screen.getByText>): ViewStyle =>
    StyleSheet.flatten(element.props.style as StyleProp<ViewStyle>) ?? {};
  const name = style(within(option).getByText(office.name));
  const check = style(within(option).getByText('✓'));
  // A text in a row takes up to the row's whole width before what follows it is placed, so
  // the check of a name that wrapped went past the row's trailing padding, out of the column
  // the close button and a short name's check share. The name gives way to the check instead,
  // and keeps a gap from it.
  expect(Number(name.flexShrink ?? 0) > 0 || Number(name.flex ?? 0) > 0).toBe(true);
  expect(Number(check.flexShrink ?? 0)).toBe(0);
  expect(Number(style(option).gap ?? 0) + Number(name.marginRight ?? 0)).toBeGreaterThan(0);
});

test('a receipt with no known currency opens in the first group, with no warning', async () => {
  await openScanned(lawson, [ph, jp]);
  expect(screen.getByTestId('receipt-group')).toHaveTextContent(/^PH 2026/);
  expect(screen.queryByTestId('receipt-currency-warning')).toBeNull();
});

test('an item cost with cents shows every decimal place in its field', async () => {
  await openScanned({
    ...lawson,
    receipt_items: [
      { english_name: 'Tee', japanese_name: 'Tee', item_order: 1, cost: 45.3, quantity: 4 },
      { english_name: 'Cap', japanese_name: 'Cap', item_order: 2, cost: 34.1, quantity: 1 },
    ],
    total_amount: 79.4,
    tax_percentage: 0,
    tax_lines: [],
    decimal_places: 2,
    currency: 'USD',
  });
  expect(screen.getByTestId('item-cost-1')).toHaveProp('value', '45.30');
  expect(screen.getByTestId('item-cost-2')).toHaveProp('value', '34.10');
});

test('an item cost keeps every decimal it has, whatever the group currency assumes', async () => {
  // A result stored before backends reported decimal places, opened in a yen group.
  const { decimal_places: _, ...stored } = lawson;
  await openScanned(
    {
      ...stored,
      receipt_items: [
        { english_name: 'Tee', japanese_name: 'Tee', item_order: 1, cost: 45.3, quantity: 4 },
        { english_name: 'Cap', japanese_name: 'Cap', item_order: 2, cost: 34, quantity: 1 },
      ],
      total_amount: 79.3,
      tax_percentage: 0,
      tax_lines: [],
    },
    [jp],
  );
  // The field holds what is split, so it never reads 45 for 45.3.
  expect(screen.getByTestId('item-cost-1')).toHaveProp('value', '45.3');
  expect(screen.getByTestId('item-cost-2')).toHaveProp('value', '34');
});
