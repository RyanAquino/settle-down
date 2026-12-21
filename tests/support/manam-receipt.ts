// A Philippine restaurant receipt as the backend returns it: prices include 12%
// VAT and add up to the 1,700.00 printed, and a 129.02 service charge is added
// after the VAT, for 1,829.02 due. The backend spreads the charge over the
// items in proportion to their prices, so each cost is the printed price plus
// that item's share of it.

const names = ['House Tapa', 'HausBellyTclg', 'S-HOUSECRISPY', 'CALAMANSIJUIC', 'S-W. Rice'];
export const listPrices = [430, 655, 210, 290, 115];
const quantities = [1, 1, 1, 2, 1];
const chargeShares = [32.63, 49.71, 15.94, 22.01, 8.73];
const finalCosts = [462.63, 704.71, 225.94, 312.01, 123.73];

export const reconciledScan = {
  receipt_items: names.map((name, index) => ({
    english_name: name,
    japanese_name: name,
    item_order: index + 1,
    cost: finalCosts[index],
    quantity: quantities[index],
    discount: 0,
    list_price: listPrices[index],
  })),
  en_shop_name: 'Manam',
  jp_shop_name: 'Manam',
  tax_percentage: 12,
  total_amount: 1829.02,
  receipt_date: '2026-12-20T20:57:00',
  receipt_image_url: 'https://example.com/manam.jpg',
  decimal_places: 2,
  tax_lines: [{ rate: 12, taxable_amount: 1517.86, tax_amount: 182.14 }],
  adjustments: [
    {
      printed_label: 'Service Charge',
      kind: 'surcharge',
      amount: 129.02,
      percentage: null,
      eligible_subtotal: null,
      item_orders: [1, 2, 3, 4, 5],
      status: 'assumed',
      allocations: chargeShares.map((amount, index) => ({ item_order: index + 1, amount })),
    },
  ],
  reconciliation: { status: 'reconciled', difference: 0 },
};
