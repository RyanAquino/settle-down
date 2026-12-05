import {
  amountInput,
  currencySymbol,
  formatMoney,
  includedTax,
  parseReceiptAmount,
  receiptSchema,
  receiptTotals,
  secondaryName,
  splitReceipt,
  type ReceiptItem,
} from '../utils/receipt';

const items: ReceiptItem[] = [
  {
    english_name: 'Rice',
    japanese_name: 'ご飯',
    item_order: 8,
    cost: 240,
    quantity: 2,
    discount: 0,
  },
  {
    english_name: 'Tea',
    japanese_name: 'お茶',
    item_order: 2,
    cost: 100,
    quantity: 1,
    discount: 0,
  },
  {
    english_name: 'Water',
    japanese_name: '水',
    item_order: 20,
    cost: 60,
    quantity: 1,
    discount: 0,
  },
];

test('line totals already include quantity, and tax uses edited line costs', () => {
  expect(receiptTotals(items, 8)).toEqual({ subtotal: 400, taxAmount: 32 });
  expect(receiptTotals([{ ...items[0], cost: 200 }], 10)).toEqual({ subtotal: 200, taxAmount: 20 });
  expect(receiptTotals([], 8)).toEqual({ subtotal: 0, taxAmount: 0 });
});

test('assignments use item_order across reordered items and aggregate each member', () => {
  const assignments = { 8: 'alex', 2: 'shared', 20: 'alex' };
  const expected = {
    user_receipt_items: [{ member_id: 'alex', cost: 300 }],
    split_receipt_items: [100],
  };
  expect(splitReceipt(items, assignments)).toEqual(expected);
  expect(splitReceipt([...items].reverse(), assignments)).toEqual(expected);
});

test('shared-only receipts, zero costs, and missing assignments', () => {
  expect(
    splitReceipt(items, { 8: 'shared', 2: 'shared', 20: 'shared' }).user_receipt_items,
  ).toEqual([]);
  expect(splitReceipt([{ ...items[0], cost: 0 }], { 8: 'alex' }).user_receipt_items).toEqual([]);
  expect(() => splitReceipt(items, { 8: 'alex' })).toThrow('Every item must be assigned');
});

test.each([
  [100, 'JPY', '¥100'],
  [100, 'TWD', 'NT$100'],
  [100, 'HKD', 'HK$100'],
  [1.25, 'HKD', 'HK$1.25'],
  [100, null, '100'],
  [0.1 + 0.2 + 0.7, 'TWD', 'NT$1'],
])('formats %s in %s', (amount, currency, expected) => {
  expect(formatMoney(amount, currency)).toBe(expected);
});

test('currency prefix follows the selected group', () => {
  expect(currencySymbol('HKD')).toBe('HK$');
  expect(currencySymbol(null)).toBeNull();
});

const receipt = {
  receipt_items: items,
  en_shop_name: 'Shop',
  jp_shop_name: '店',
  tax_percentage: 8,
  total_amount: 432,
  receipt_date: '2026-11-16T00:00:00Z',
};

test('parses receipt data from the scan response', () => {
  const parsed = receiptSchema.parse(receipt);
  expect(parsed.receipt_date).toEqual(new Date('2026-11-16T00:00:00Z'));
  expect(parsed.receipt_items).toEqual(items);
});

test.each([
  undefined,
  ['{}'],
  'invalid',
  null,
  {},
  { ...receipt, receipt_date: 'bad' },
  { ...receipt, receipt_items: [{ cost: '240' }] },
])('rejects invalid receipt data %s', (value) => {
  expect(receiptSchema.safeParse(value).success).toBe(false);
});

test('a selected equal split uses group order to break ties and leaves legacy shared lines intact', () => {
  expect(
    splitReceipt(
      items,
      {
        8: 'alex',
        2: {
          mode: 'equal',
          portions: [
            { memberId: 'ren', units: 1 },
            { memberId: 'aya', units: 1 },
            { memberId: 'alex', units: 1 },
          ],
        },
        20: 'shared',
      },
      'JPY',
    ),
  ).toEqual({
    user_receipt_items: [
      { member_id: 'alex', cost: 273 },
      { member_id: 'ren', cost: 34 },
      { member_id: 'aya', cost: 33 },
    ],
    split_receipt_items: [60],
  });
});

test('a quantity split allocates an edited line cost by units, including discounted prices', () => {
  const item = { ...items[0], cost: 10, discount: 2, quantity: 3 };
  expect(
    splitReceipt(
      [item],
      {
        8: {
          mode: 'quantity',
          portions: [
            { memberId: 'aya', units: 1 },
            { memberId: 'ren', units: 2 },
          ],
        },
      },
      'USD',
    ).user_receipt_items,
  ).toEqual([
    { member_id: 'aya', cost: 3.33 },
    { member_id: 'ren', cost: 6.67 },
  ]);
});

test.each([
  ['10,50', 10.5],
  ['10.50', 10.5],
  [',75', 0.75],
  ['0.', 0],
  ['', 0],
  ['-5', NaN],
  ['10.5abc', NaN],
  ['1,50.00', NaN],
])('reads the entire decimal amount %j', (text, amount) => {
  expect(parseReceiptAmount(text)).toBe(amount);
});

test.each([
  ['Tea', 'お茶', 'お茶'],
  ['CI RECEIPT', 'CI RECEIPT', undefined],
  ["Men's Classic Tee", " men's classic tee ", undefined],
  // Japanese receipts often print Latin names in full-width letters.
  ['Juice', 'ＪＵＩＣＥ', undefined],
  ['CI RECEIPT', 'ＣＩ　ＲＥＣＥＩＰＴ', undefined],
  ['Juice', '', undefined],
  ['', 'お茶', undefined],
])('the original name under %j is %j only when it adds something', (primary, original, shown) => {
  expect(secondaryName(primary, original)).toBe(shown);
});

const lawson = receiptSchema.parse({
  receipt_items: [],
  en_shop_name: 'Lawson',
  jp_shop_name: 'ローソン',
  tax_percentage: 8,
  total_amount: 620,
  receipt_date: '2026-11-28T12:34:00+09:00',
  decimal_places: 0,
  tax_lines: [{ rate: 8, taxable_amount: 620, tax_amount: 45 }],
});

test('the tax inside a tax-included total is what the receipt printed, at the scanned rate', () => {
  expect(includedTax(lawson, 8, 'JPY')).toBe(45);
  // Several printed rates add up.
  const mixed = {
    ...lawson,
    tax_lines: [
      { rate: 8, taxable_amount: 324, tax_amount: 24 },
      { rate: 10, taxable_amount: 296, tax_amount: 26 },
      { rate: null, taxable_amount: null, tax_amount: null },
    ],
  };
  expect(includedTax(mixed, 8, 'JPY')).toBe(50);
});

// The Sugi Pharmacy receipt: a line for each rate, then 内消費税等 with the tax of both.
const sugi = { ...lawson, tax_percentage: 10, total_amount: 5809 };
const eachRate = [
  { rate: 8, taxable_amount: 236, tax_amount: 17 },
  { rate: 10, taxable_amount: 5573, tax_amount: 506 },
];
const bothRates = { rate: null, taxable_amount: null, tax_amount: 523 };

test('a tax total printed beside the lines for each rate is not added to them', () => {
  expect(includedTax({ ...sugi, tax_lines: [...eachRate, bothRates] }, 10, 'JPY')).toBe(523);
  expect(includedTax({ ...sugi, tax_lines: [bothRates, ...eachRate] }, 10, 'JPY')).toBe(523);
  // A 0% line has no tax to print, so the lines are complete without one.
  const zeroRated = [
    { rate: 0, taxable_amount: 5, tax_amount: null },
    { rate: 20, taxable_amount: 12, tax_amount: 2 },
    { rate: null, taxable_amount: null, tax_amount: 2 },
  ];
  const vat = { ...lawson, tax_percentage: 20, total_amount: 17, decimal_places: 2 };
  expect(includedTax({ ...vat, tax_lines: zeroRated }, 20, 'GBP')).toBe(2);
});

test('when a rate does not print its tax, the tax is the one printed for all of them', () => {
  const bases = eachRate.map((line) => ({ ...line, tax_amount: null }));
  expect(includedTax({ ...sugi, tax_lines: [...bases, bothRates] }, 10, 'JPY')).toBe(523);
  expect(includedTax({ ...sugi, tax_lines: [eachRate[0], bases[1], bothRates] }, 10, 'JPY')).toBe(
    523,
  );
  // With no total either, one rate's 17 is not the receipt's tax: 5809 × 10 / 110 = 528.
  expect(includedTax({ ...sugi, tax_lines: [eachRate[0], bases[1]] }, 10, 'JPY')).toBe(528);
});

test('without printed tax, or at an edited rate, the included tax is what the rate implies', () => {
  // 620 × 8 / 108 = 45.9, in whole yen.
  expect(includedTax({ ...lawson, tax_lines: [] }, 8, 'JPY')).toBe(46);
  expect(includedTax(lawson, 10, 'JPY')).toBe(56);
  // Without the receipt's own decimals, the group currency's are used.
  const cents = { ...lawson, total_amount: 10.8, tax_lines: undefined, decimal_places: undefined };
  expect(includedTax(cents, 8, 'USD')).toBe(0.8);
  expect(includedTax(cents, 8, null)).toBe(0.8);
});

test.each([
  // A total in cents is not exact in binary: 4.06 × 100 is 405.99999999999994.
  [4.06, 12, 0.44],
  [18.9, 12, 2.03],
  [39.62, 12, 4.25],
])('%d at %d%% included holds its tax rounded to the closest cent, %d', (total, rate, tax) => {
  const pesos = { ...lawson, total_amount: total, tax_lines: [], decimal_places: 2 };
  expect(includedTax(pesos, rate, 'PHP')).toBe(tax);
});

test.each([0, -1, NaN])('no rate (%d) means no included tax', (rate) => {
  expect(includedTax(lawson, rate, 'JPY')).toBeNull();
  expect(includedTax({ ...lawson, total_amount: 0 }, 8, 'JPY')).toBeNull();
});

test('a scan says which currency it is printed in, when the backend could tell', () => {
  const base = { ...lawson, receipt_date: '2026-11-28T12:34:00+09:00' };
  expect(receiptSchema.parse({ ...base, currency: 'JPY' }).currency).toBe('JPY');
  expect(receiptSchema.parse({ ...base, currency: null }).currency).toBeNull();
  expect(receiptSchema.parse({ ...base, currency: undefined }).currency).toBeUndefined();
});

test.each([
  [45.3, 2, '45.30'],
  [22.77, 2, '22.77'],
  [160, 0, '160'],
  [79, 2, '79'],
  // Never fewer digits than the amount has.
  [45.3, 0, '45.3'],
  [1.125, 2, '1.125'],
])('the amount %d with %d decimal places reads %j in its field', (amount, places, shown) => {
  expect(amountInput(amount, places)).toBe(shown);
});
