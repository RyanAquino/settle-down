import {
  allocateMoney,
  itemPortions,
  moneyDigits,
  readReceipt,
  receiptTotals,
  type GroupUser,
  type ItemAssignment,
  type ReceiptItem,
} from './receipt';

type ReceiptBalance = { subtotal: number; taxAmount: number; total: number };

export function reconcileReceipt(
  items: ReceiptItem[],
  taxPercentage: number,
  total: number,
): ReceiptBalance | null {
  const { subtotal, taxAmount } = receiptTotals(items, taxPercentage);
  if (
    !Number.isFinite(subtotal) ||
    !Number.isFinite(taxPercentage) ||
    subtotal <= 0 ||
    total <= 0 ||
    taxPercentage < 0 ||
    items.some(({ cost }) => cost < 0) ||
    new Set(items.map(({ item_order }) => item_order)).size !== items.length
  ) {
    return null;
  }

  const matchesTotal = (amount: number) => Math.abs(total - amount) < 1e-7;
  if (matchesTotal(subtotal)) return { subtotal: total, taxAmount: 0, total };

  // OCR returns numeric amounts without a currency. Use the visible amount precision
  // to recognize tax rounded up or down on the receipt, including whole yen.
  const visibleDigits = [total, ...items.map(({ cost }) => cost)].reduce((digits, amount) => {
    const fraction = amount.toString().split('.')[1];
    return Math.max(digits, fraction?.length ?? 0);
  }, 0);
  const printedDigits = visibleDigits === 0 ? 0 : Math.max(2, visibleDigits);
  const scale = 10 ** printedDigits;
  const scaledTax = taxAmount * scale;
  const lower = Math.floor(scaledTax + 1e-7) / scale;
  const upper = Math.ceil(scaledTax - 1e-7) / scale;

  if (!matchesTotal(subtotal + lower) && !matchesTotal(subtotal + upper)) return null;
  return { subtotal, taxAmount: Number((total - subtotal).toFixed(printedDigits)), total };
}

export async function scanReconciledReceipt(read: () => Promise<unknown>, onRetry: () => void) {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt === 1) onRetry();
    const receipt = readReceipt(await read());
    // A backend that reconciles receipts itself has already read the photo again
    // and says what a person must review, so another read would not help.
    if (receipt?.reconciliation) return receipt;
    if (
      receipt &&
      reconcileReceipt(receipt.receipt_items, receipt.tax_percentage, receipt.total_amount)
    ) {
      return receipt;
    }
  }
  return null;
}

type PreviewLine = { id: number; name: string; portion?: string; amount: number };

// Each person's lines at the prices their rows show, with their share of the
// receipt's charges (by item_order, see `chargeShares`) apart. The estimate
// itself weighs each person by what their lines cost, charges included.
export function previewReceipt(
  items: ReceiptItem[],
  assignments: Record<number, ItemAssignment>,
  users: GroupUser[],
  currency: string | null,
  balance: ReceiptBalance,
  charges = new Map<number, number>(),
) {
  const lines = new Map<string, PreviewLine[]>();
  const weights = new Map<string, number>();
  const memberCharges = new Map<string, number>();
  const add = (sums: Map<string, number>, memberId: string, amount: number) =>
    sums.set(memberId, (sums.get(memberId) ?? 0) + amount);
  const digits = moneyDigits(currency);
  const round = (amount: number) => Number(amount.toFixed(digits));

  for (const item of items) {
    const assignment = assignments[item.item_order];
    const share = charges.get(item.item_order) ?? 0;
    const portions = itemPortions(item, assignment, currency, users);
    const prices = itemPortions({ ...item, cost: item.cost - share }, assignment, currency, users);
    const shares = itemPortions({ ...item, cost: share }, assignment, currency, users);
    portions.forEach(({ memberId, cost, units }, index) => {
      const portion = units
        ? `×${units}`
        : portions.length > 1
          ? `1 of ${portions.length} shares`
          : undefined;
      const line = {
        id: item.item_order,
        name: item.english_name || item.japanese_name,
        portion,
        amount: prices[index].cost,
      };
      const memberLines = lines.get(memberId);
      if (memberLines) memberLines.push(line);
      else lines.set(memberId, [line]);
      add(weights, memberId, cost);
      add(memberCharges, memberId, shares[index].cost);
    });
  }

  const participants = users.flatMap((user) => {
    const memberLines = lines.get(user.id);
    return memberLines ? [{ user, lines: memberLines }] : [];
  });
  // Group-wide shared items retain their full-precision proportions. Round the
  // estimate against the scanned total, as Settle Up receives that total and weights.
  const totals = allocateMoney(
    balance.total,
    participants.map(({ user }) => weights.get(user.id) ?? 0),
    currency,
  );
  const taxes = allocateMoney(balance.taxAmount, totals, currency);

  return participants.map(({ user, lines }, index) => {
    const amounts = lines.map((line) => ({ ...line, amount: round(line.amount) }));
    const shownSubtotal = amounts.reduce((sum, line) => sum + line.amount, 0);
    const chargeShare = round(memberCharges.get(user.id) ?? 0);
    return {
      user,
      lines: amounts,
      charges: chargeShare,
      total: totals[index],
      taxAmount: taxes[index],
      rounding: round(totals[index] - taxes[index] - shownSubtotal - chargeShare),
    };
  });
}
